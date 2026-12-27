import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';
import { DEFAULT_NOTE_PROBABILITY } from '#/utils/midiData';

import { type MidiClipDataActionSnapshot, type MidiTakeSourceSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { frozenMidiTakeSourceBeat } from '../../stores/frozenMidiTakeRepeats';
import { isFrozenMidiTakeSource } from '../../stores/isFrozenMidiTakeSource';
import { midiStore, type MidiStoreState } from '../../stores/midiStore';
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

import { hasFrozenMidiBendOwnerInversion } from './hasFrozenMidiBendOwnerInversion';
import { materializeFrozenMidiTakeRows } from './materializeFrozenMidiTakeRows';
import { projectClipPitchBendEvents } from './projectClipPitchBendEvents';
import { snapshotMidiClipData } from './snapshotMidiClipData';

type PrecedingTimelineBend = Parameters<typeof hasFrozenMidiBendOwnerInversion>[0]['prePrecedingPitchBends'][number];

type PrecedingPitchBendHistory = {
    readonly pre: readonly PrecedingTimelineBend[];
    readonly post: readonly PrecedingTimelineBend[];
};

type MaterializedCopyEntry = {
    readonly index: number;
    readonly clipOrder: number;
    readonly copy: MidiClipFanOutCopy;
    readonly data: MidiClipDataActionSnapshot;
    readonly rawNotes: readonly MidiNote[];
    readonly rawPitchBends: readonly MidiPitchBend[];
    readonly frozenMeta: Pick<
        NonNullable<ReturnType<typeof materializeFrozenMidiTakeRows>>,
        'fragmentStartInSource' | 'repeats'
    > | null;
    readonly preBends: readonly PrecedingTimelineBend[];
    readonly postBends: readonly PrecedingTimelineBend[];
};

type MidiClipFanOutCopy = {
    sourceClipId: string;
    targetClipId: string;
    /** Selected loop-recording pass for this fragment; absent keeps all notes. */
    recordingPassIndex?: number;
    /** Frozen MIDI take source for this fragment; materialized instead of live store rows. */
    frozenSource?: MidiTakeSourceSnapshot;
    /** Fragment timeline span, used for frozen read-bound/RPN projection and cross-clip bend carry. */
    fragmentStartBeat?: number;
    fragmentEndBeat?: number;
    /** Content offset of a non-frozen MIDI fragment, used when projecting its channel bends forward. */
    midiOffsetBeats?: number;
    /** Fragment loop geometry, used alongside `frozenSource` and cross-clip bend carry. */
    loopEnabled?: boolean;
    loopLength?: number;
    loopOriginBeat?: number;
    /** Muted fragments do not emit channel pitch bends onto later fragments. */
    muted?: boolean;
};

type PrepareMidiClipFanOutStateInput = {
    /**
     * Every clip whose MIDI data this transition retires, in the order the
     * caller wants the snapshots to list them. A source without a copy is
     * retired outright — the clip stops existing, so nothing can read its rows.
     */
    sourceClipIds: readonly string[];
    /** Which target receives a copy of which source's rows. */
    copies: readonly MidiClipFanOutCopy[];
};

const ABSENT_CLIP_DATA: MidiClipDataActionSnapshot = {
    notes: { present: false, value: [] },
    controlChanges: { present: false, value: [] },
    pitchBends: { present: false, value: [] },
};

function isValidRecordingPassIndex(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function hasIdentityDependentProbability(probability: number | undefined): boolean {
    const resolved = probability ?? DEFAULT_NOTE_PROBABILITY;
    return resolved > 0 && resolved < 100;
}

function isOptionalFiniteNumber(value: unknown): boolean {
    return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isValidFragmentLoopFields(copy: MidiClipFanOutCopy): boolean {
    if (copy.loopEnabled !== undefined && typeof copy.loopEnabled !== 'boolean') {
        return false;
    }
    if (copy.loopLength !== undefined && (!isOptionalFiniteNumber(copy.loopLength) || copy.loopLength <= 0)) {
        return false;
    }
    if (!isOptionalFiniteNumber(copy.midiOffsetBeats) || !isOptionalFiniteNumber(copy.loopOriginBeat)) {
        return false;
    }
    return copy.muted === undefined || typeof copy.muted === 'boolean';
}

function isValidFragmentSpan(copy: MidiClipFanOutCopy): boolean {
    if (copy.fragmentStartBeat === undefined && copy.fragmentEndBeat === undefined) {
        return true;
    }
    return (
        typeof copy.fragmentStartBeat === 'number' &&
        Number.isFinite(copy.fragmentStartBeat) &&
        typeof copy.fragmentEndBeat === 'number' &&
        Number.isFinite(copy.fragmentEndBeat) &&
        copy.fragmentStartBeat < copy.fragmentEndBeat
    );
}

function isValidCopyDescriptor(copy: MidiClipFanOutCopy, sourceClipIds: readonly string[]): boolean {
    if (!sourceClipIds.includes(copy.sourceClipId)) {
        return false;
    }
    if (copy.recordingPassIndex !== undefined && !isValidRecordingPassIndex(copy.recordingPassIndex)) {
        return false;
    }
    if (copy.frozenSource !== undefined && !isFrozenMidiTakeSource(copy.frozenSource)) {
        return false;
    }
    return isValidFragmentLoopFields(copy) && isValidFragmentSpan(copy);
}

function hasMalformedSourceRows(source: MidiClipDataActionSnapshot): boolean {
    const invalidNote = source.notes.value.some(
        (note) =>
            !Number.isFinite(note.startBeat) ||
            !Number.isFinite(note.duration) ||
            note.duration < 0 ||
            (Object.hasOwn(note, 'recordingPassIndex') && !isValidRecordingPassIndex(note.recordingPassIndex))
    );
    if (invalidNote) {
        return true;
    }
    return (
        source.controlChanges.value.some((row) => !Number.isFinite(row.beat)) ||
        source.pitchBends.value.some((row) => !Number.isFinite(row.beat))
    );
}

/** Whether any selected note would roll differently under a fresh clip id. */
function hasIdentityDependentNotes(notes: readonly MidiNote[]): boolean {
    return notes.some((note) => hasIdentityDependentProbability(note.probability));
}

function duplicateNote(note: MidiNote): MidiNote {
    const cloned = structuredClone(note);
    delete cloned.recordingPassIndex;
    cloned.id = `note-dup-${crypto.randomUUID()}`;
    return cloned;
}

function duplicateCc(row: MidiCC): MidiCC {
    return { ...row, id: `cc-dup-${crypto.randomUUID()}` };
}

function duplicatePitchBend(row: MidiPitchBend): MidiPitchBend {
    return { ...row, id: `pb-dup-${crypto.randomUUID()}` };
}

function projectCopyPitchBends(
    copy: MidiClipFanOutCopy,
    pitchBends: readonly MidiPitchBend[],
    clipOrder: number
): PrecedingTimelineBend[] {
    if (
        copy.muted ||
        pitchBends.length === 0 ||
        copy.fragmentStartBeat === undefined ||
        copy.fragmentEndBeat === undefined
    ) {
        return [];
    }
    let midiOffsetBeats = copy.midiOffsetBeats ?? 0;
    if (copy.frozenSource) {
        midiOffsetBeats = frozenMidiTakeSourceBeat(copy.frozenSource, copy.fragmentStartBeat);
    }
    return projectClipPitchBendEvents({
        pitchBends,
        clip: {
            startBeat: copy.fragmentStartBeat,
            endBeat: copy.fragmentEndBeat,
            midiOffsetBeats,
            loopEnabled: copy.loopEnabled,
            loopLength: copy.loopLength,
            loopOriginBeat: copy.frozenSource ? undefined : copy.loopOriginBeat,
        },
        fromBeat: Number.NEGATIVE_INFINITY,
        toBeat: copy.fragmentEndBeat,
    }).map((bend) => ({
        beat: bend.beat,
        recordedBeat: bend.recordedBeat,
        channel: bend.channel,
        channelScoped: bend.channelScoped === true,
        clipOrder,
    }));
}

function hasCopyBendOwnerInversion(entry: MaterializedCopyEntry, otherBends: PrecedingPitchBendHistory): boolean {
    const { copy, clipOrder, rawNotes, rawPitchBends, frozenMeta } = entry;
    if (copy.fragmentStartBeat === undefined || copy.fragmentEndBeat === undefined) {
        return false;
    }
    if (copy.frozenSource && frozenMeta) {
        return hasFrozenMidiBendOwnerInversion({
            kind: 'frozen',
            clipOrder,
            source: copy.frozenSource,
            recordingPassIndex: copy.recordingPassIndex,
            fragment: {
                startBeat: copy.fragmentStartBeat,
                endBeat: copy.fragmentEndBeat,
                loopEnabled: copy.loopEnabled,
                loopLength: copy.loopLength,
            },
            fragmentStartInSource: frozenMeta.fragmentStartInSource,
            repeats: frozenMeta.repeats,
            nextNotes: rawNotes,
            nextPitchBends: rawPitchBends,
            prePrecedingPitchBends: otherBends.pre,
            postPrecedingPitchBends: otherBends.post,
        });
    }
    return hasFrozenMidiBendOwnerInversion({
        kind: 'clip',
        clipOrder,
        clipId: copy.targetClipId,
        startBeat: copy.fragmentStartBeat,
        endBeat: copy.fragmentEndBeat,
        midiOffsetBeats: copy.midiOffsetBeats ?? 0,
        loopEnabled: copy.loopEnabled ?? false,
        loopLength: copy.loopLength,
        loopOriginBeat: copy.loopOriginBeat,
        notes: rawNotes,
        pitchBends: rawPitchBends,
        prePrecedingPitchBends: otherBends.pre,
        postPrecedingPitchBends: otherBends.post,
    });
}

function materializeCopyEntry({
    state,
    copy,
    index,
    clipOrder,
}: {
    state: MidiStoreState;
    copy: MidiClipFanOutCopy;
    index: number;
    clipOrder: number;
}): MaterializedCopyEntry | null {
    const source = copy.frozenSource ? copy.frozenSource.rows : snapshotMidiClipData(state, copy.sourceClipId);
    if (hasMalformedSourceRows(source)) {
        return null;
    }

    let rawNotes: readonly MidiNote[];
    let controlChanges: readonly MidiCC[];
    let rawPitchBends: readonly MidiPitchBend[];
    let frozenMeta: MaterializedCopyEntry['frozenMeta'] = null;
    let preFlattenBends: readonly PrecedingTimelineBend[] = [];

    if (copy.frozenSource) {
        const materialized = materializeFrozenMidiTakeRows({
            source: copy.frozenSource,
            recordingPassIndex: copy.recordingPassIndex,
            fragmentStartBeat: copy.fragmentStartBeat,
            fragmentEndBeat: copy.fragmentEndBeat,
            loopEnabled: copy.loopEnabled,
            loopLength: copy.loopLength,
            clipOrder,
        });
        if (!materialized) {
            return null;
        }
        rawNotes = materialized.notes;
        ({ controlChanges } = materialized);
        rawPitchBends = materialized.pitchBends;
        frozenMeta = {
            fragmentStartInSource: materialized.fragmentStartInSource,
            repeats: materialized.repeats,
        };
        preFlattenBends = copy.muted ? [] : materialized.preFlattenPitchBends;
    } else {
        rawNotes = selectMidiNotesForRecordingPass(source.notes.value, copy.recordingPassIndex);
        controlChanges = source.controlChanges.value;
        rawPitchBends = source.pitchBends.value;
    }

    if (hasIdentityDependentNotes(rawNotes)) {
        return null;
    }

    const data: MidiClipDataActionSnapshot = {
        notes: {
            present: source.notes.present,
            value: rawNotes.map(duplicateNote),
        },
        controlChanges: {
            present: source.controlChanges.present || controlChanges.length > 0,
            value: controlChanges.map(duplicateCc),
        },
        pitchBends: {
            present: source.pitchBends.present,
            value: rawPitchBends.map(duplicatePitchBend),
        },
    };
    const postBends = projectCopyPitchBends(copy, data.pitchBends.value, clipOrder);
    return {
        index,
        clipOrder,
        copy,
        data,
        rawNotes,
        rawPitchBends,
        frozenMeta,
        preBends: copy.frozenSource ? preFlattenBends : postBends,
        postBends,
    };
}

/**
 * Where the absolute-note migration markers land once each source's rows live
 * on its targets instead: the live list with every source removed and each
 * target inserted in its source's place, so a target inherits the marker
 * exactly when its source carried one. A marker names data that has already
 * been converted, and the copies carry that same converted data.
 */
function projectMigrationMarkers({
    liveMarkers,
    sourceClipIds,
    copies,
}: {
    liveMarkers: readonly string[];
    sourceClipIds: readonly string[];
    copies: readonly MidiClipFanOutCopy[];
}): string[] {
    const sourceIdSet = new Set(sourceClipIds);
    const targetIdSet = new Set(copies.map((copy) => copy.targetClipId));
    return liveMarkers.flatMap((clipId) => {
        if (targetIdSet.has(clipId)) {
            return [];
        }
        if (!sourceIdSet.has(clipId)) {
            return [clipId];
        }
        return copies.filter((copy) => copy.sourceClipId === clipId).map((copy) => copy.targetClipId);
    });
}

function hasOccupiedTarget(
    previous: MidiClipGlueActionSnapshot,
    targetClipIds: readonly string[],
    liveMarkers: readonly string[]
): boolean {
    return previous.clips
        .filter((clip) => targetClipIds.includes(clip.clipId))
        .some(
            (clip) =>
                clip.data.notes.present ||
                clip.data.controlChanges.present ||
                clip.data.pitchBends.present ||
                liveMarkers.includes(clip.clipId)
        );
}

function sortCopiesInTimelineOrder(
    copies: readonly MidiClipFanOutCopy[]
): { copy: MidiClipFanOutCopy; index: number }[] {
    return copies
        .map((copy, index) => ({ copy, index }))
        .toSorted((left, right) => {
            const leftStart = left.copy.fragmentStartBeat ?? Number.POSITIVE_INFINITY;
            const rightStart = right.copy.fragmentStartBeat ?? Number.POSITIVE_INFINITY;
            if (leftStart !== rightStart) {
                return leftStart - rightStart;
            }
            return left.index - right.index;
        });
}

function collectOtherCopyBends(
    timelineEntries: readonly MaterializedCopyEntry[],
    excludedIndex: number
): PrecedingPitchBendHistory {
    const pre: PrecedingTimelineBend[] = [];
    const post: PrecedingTimelineBend[] = [];
    for (const entry of timelineEntries) {
        if (entry.index === excludedIndex) {
            continue;
        }
        pre.push(...entry.preBends);
        post.push(...entry.postBends);
    }
    pre.sort((left, right) => left.beat - right.beat || left.clipOrder - right.clipOrder);
    post.sort((left, right) => left.beat - right.beat || left.clipOrder - right.clipOrder);
    return { pre, post };
}

function materializeAllCopies(
    state: MidiStoreState,
    copies: readonly MidiClipFanOutCopy[]
): { clipId: string; data: MidiClipDataActionSnapshot }[] | null {
    // Pass 1: materialize every copy's rows and collect full-track pre/post channel bends.
    const timelineEntries: MaterializedCopyEntry[] = [];
    for (const [clipOrder, { copy, index }] of sortCopiesInTimelineOrder(copies).entries()) {
        const entry = materializeCopyEntry({ state, copy, index, clipOrder });
        if (!entry) {
            return null;
        }
        timelineEntries.push(entry);
    }
    // Pass 2: check every copy against all other copies' bends (including overlapping clips).
    for (const entry of timelineEntries) {
        const otherBends = collectOtherCopyBends(timelineEntries, entry.index);
        if (hasCopyBendOwnerInversion(entry, otherBends)) {
            return null;
        }
    }
    const byIndex = new Map(timelineEntries.map((entry) => [entry.index, entry]));
    const ordered: { clipId: string; data: MidiClipDataActionSnapshot }[] = [];
    for (let index = 0; index < copies.length; index++) {
        const entry = byIndex.get(index);
        if (!entry) {
            return null;
        }
        ordered.push({ clipId: entry.copy.targetClipId, data: entry.data });
    }
    return ordered;
}

/**
 * The MIDI half of a transition that replaces a set of clips with a set of
 * copies cut from them — Flatten comp materialising the take programme, where
 * one recorded clip can fan out into several fragments.
 *
 * Both snapshots list exactly the same clip ids in the same order, which is
 * what `clipGlueStateRestorable` and `midiClipGlueStateMatches` require of the
 * transition they guard, and what lets one `restoreClipGlueState` call replay
 * the whole thing in either direction.
 *
 * Returns `null` rather than a partial plan whenever the copy could not
 * reproduce what the sources sound like, or a target is already occupied.
 */
export function prepareMidiClipFanOutState({ sourceClipIds, copies }: PrepareMidiClipFanOutStateInput): {
    previous: MidiClipGlueActionSnapshot;
    next: MidiClipGlueActionSnapshot;
} | null {
    const state = midiStore.value;
    if (!state || sourceClipIds.length === 0) {
        return null;
    }
    const targetClipIds = copies.map((copy) => copy.targetClipId);
    const clipIds = [...sourceClipIds, ...targetClipIds];
    if (
        new Set(clipIds).size !== clipIds.length ||
        clipIds.some((clipId) => clipId.length === 0) ||
        copies.some((copy) => !isValidCopyDescriptor(copy, sourceClipIds))
    ) {
        return null;
    }
    const liveMarkers = state.migratedAbsoluteNoteClipIds ?? [];
    if (new Set(liveMarkers).size !== liveMarkers.length) {
        return null;
    }

    const materializedCopies = materializeAllCopies(state, copies);
    if (!materializedCopies) {
        return null;
    }

    const previous: MidiClipGlueActionSnapshot = {
        clips: clipIds.map((clipId) => ({ clipId, data: snapshotMidiClipData(state, clipId) })),
        migratedAbsoluteNoteClipIds: {
            present: state.migratedAbsoluteNoteClipIds !== undefined,
            value: structuredClone(liveMarkers),
        },
    };
    if (hasOccupiedTarget(previous, targetClipIds, liveMarkers)) {
        return null;
    }

    const migratedIds = projectMigrationMarkers({ liveMarkers, sourceClipIds, copies });
    const next: MidiClipGlueActionSnapshot = {
        clips: [
            ...sourceClipIds.map((clipId) => ({ clipId, data: structuredClone(ABSENT_CLIP_DATA) })),
            ...materializedCopies,
        ],
        migratedAbsoluteNoteClipIds: {
            present: previous.migratedAbsoluteNoteClipIds.present || migratedIds.length > 0,
            value: migratedIds,
        },
    };
    return { previous, next };
}
