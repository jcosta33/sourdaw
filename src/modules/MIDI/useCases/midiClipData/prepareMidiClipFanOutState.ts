import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';
import { DEFAULT_NOTE_PROBABILITY } from '#/utils/midiData';
import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { type MidiClipDataActionSnapshot, type MidiTakeSourceSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { SAME_BEAT_TOLERANCE } from '../../models/SameBeatTolerance';
import { projectMidiClipWindow } from '../../services/projectMidiClipWindow';
import {
    isRegisteredParameterController,
    reconcileRegisteredParameterMessages,
} from '../../services/registeredParameterState';
import { sliceMidiNoteExtent } from '../../services/sliceMidiNoteExtent';
import { isFrozenMidiTakeSource } from '../../stores/isFrozenMidiTakeSource';
import { midiStore, type MidiStoreState } from '../../stores/midiStore';
import { selectMidiNotesForRecordingPass } from '../../stores/selectMidiNotesForRecordingPass';

import { snapshotMidiClipData } from './snapshotMidiClipData';

type MidiClipFanOutCopy = {
    sourceClipId: string;
    targetClipId: string;
    /** Selected loop-recording pass for this fragment; absent keeps all notes. */
    recordingPassIndex?: number;
    /** Frozen MIDI take source for this fragment; materialized instead of live store rows. */
    frozenSource?: MidiTakeSourceSnapshot;
    /** Fragment timeline span, used alongside `frozenSource` when source read bounds apply. */
    fragmentStartBeat?: number;
    fragmentEndBeat?: number;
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
    if (copy.fragmentStartBeat !== undefined || copy.fragmentEndBeat !== undefined) {
        return (
            typeof copy.fragmentStartBeat === 'number' &&
            Number.isFinite(copy.fragmentStartBeat) &&
            typeof copy.fragmentEndBeat === 'number' &&
            Number.isFinite(copy.fragmentEndBeat) &&
            copy.fragmentStartBeat < copy.fragmentEndBeat
        );
    }
    return true;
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

function clipNoteToReadBounds(note: MidiNote, readStart: number, readEnd: number): MidiNote | null {
    if (note.duration === 0) {
        return note.startBeat >= readStart && note.startBeat < readEnd ? note : null;
    }
    const clippedStart = Math.max(note.startBeat, readStart);
    const clippedEnd = Math.min(note.startBeat + note.duration, readEnd);
    if (clippedEnd <= clippedStart) {
        return null;
    }
    return {
        ...sliceMidiNoteExtent(note, {
            fromOffset: clippedStart - note.startBeat,
            duration: clippedEnd - clippedStart,
        }),
        startBeat: clippedStart,
    };
}

function filterBoundedControlAndBendRows(
    source: MidiTakeSourceSnapshot,
    copy: MidiClipFanOutCopy
): { controlChanges: readonly MidiCC[]; pitchBends: readonly MidiPitchBend[] } {
    const beatOffset = source.phaseHeadBeat - source.sourceEntryBeat;
    const fragmentStartInSource =
        copy.fragmentStartBeat !== undefined ? copy.fragmentStartBeat - beatOffset : undefined;
    const fragmentEndInSource = copy.fragmentEndBeat !== undefined ? copy.fragmentEndBeat - beatOffset : undefined;
    const readEnd = source.readEndBeat ?? Number.POSITIVE_INFINITY;
    const closingLineAtReadEnd =
        source.readEndBeat !== undefined &&
        fragmentEndInSource !== undefined &&
        Math.abs(source.readEndBeat - fragmentEndInSource) <= SAME_BEAT_TOLERANCE;

    const endFilteredCcs = source.rows.controlChanges.value.filter((row) => {
        if (row.beat < readEnd - SAME_BEAT_TOLERANCE) {
            return true;
        }
        return (
            closingLineAtReadEnd &&
            Math.abs(row.beat - readEnd) <= SAME_BEAT_TOLERANCE &&
            isPedalControllerLift(row.controller, row.value)
        );
    });
    const endFilteredBends = source.rows.pitchBends.value.filter((row) => row.beat < readEnd - SAME_BEAT_TOLERANCE);

    if (
        source.readStartBeat === undefined ||
        fragmentStartInSource === undefined ||
        fragmentStartInSource >= source.readStartBeat - SAME_BEAT_TOLERANCE
    ) {
        return { controlChanges: endFilteredCcs, pitchBends: endFilteredBends };
    }

    const readStart = source.readStartBeat;
    const projected = projectMidiClipWindow({
        notes: [],
        controlChanges: endFilteredCcs,
        pitchBends: endFilteredBends,
        window: {
            beatOffset: 0,
            timelineStartBeat: readStart,
            visibleStartBeat: readStart,
            visibleEndBeat: readEnd,
            closingLineBeat: closingLineAtReadEnd ? readEnd : undefined,
        },
        carriesRegisteredParameterLanes: false,
    });
    const rpnBefore = endFilteredCcs
        .filter((row) => row.beat < readStart && isRegisteredParameterController(row.controller))
        .toSorted((left, right) => left.beat - right.beat);
    const syntheticRpns: MidiCC[] = reconcileRegisteredParameterMessages({ current: [], target: rpnBefore }).map(
        (message) => ({
            ...message,
            id: `cc-dup-${crypto.randomUUID()}`,
            beat: readStart,
        })
    );
    return {
        controlChanges: [...syntheticRpns, ...projected.controlChanges, ...projected.closingControlChanges],
        pitchBends: projected.pitchBends,
    };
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

function materializeCopyData(state: MidiStoreState, copy: MidiClipFanOutCopy): MidiClipDataActionSnapshot | null {
    const source = copy.frozenSource ? copy.frozenSource.rows : snapshotMidiClipData(state, copy.sourceClipId);
    if (hasMalformedSourceRows(source)) {
        return null;
    }

    let notes = selectMidiNotesForRecordingPass(source.notes.value, copy.recordingPassIndex);
    let controlChanges: readonly MidiCC[] = source.controlChanges.value;
    let pitchBends: readonly MidiPitchBend[] = source.pitchBends.value;

    if (
        copy.frozenSource &&
        (copy.frozenSource.readStartBeat !== undefined || copy.frozenSource.readEndBeat !== undefined)
    ) {
        const readStart = copy.frozenSource.readStartBeat ?? Number.NEGATIVE_INFINITY;
        const readEnd = copy.frozenSource.readEndBeat ?? Number.POSITIVE_INFINITY;
        notes = notes.flatMap((note) => {
            const clipped = clipNoteToReadBounds(note, readStart, readEnd);
            return clipped ? [clipped] : [];
        });
        ({ controlChanges, pitchBends } = filterBoundedControlAndBendRows(copy.frozenSource, copy));
    }

    if (hasIdentityDependentNotes(notes)) {
        return null;
    }

    return {
        notes: {
            present: source.notes.present,
            value: notes.map(duplicateNote),
        },
        controlChanges: {
            present: source.controlChanges.present || controlChanges.length > 0,
            value: controlChanges.map(duplicateCc),
        },
        pitchBends: {
            present: source.pitchBends.present,
            value: pitchBends.map(duplicatePitchBend),
        },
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

    const materializedCopies: { clipId: string; data: MidiClipDataActionSnapshot }[] = [];
    for (const copy of copies) {
        const data = materializeCopyData(state, copy);
        if (!data) {
            return null;
        }
        materializedCopies.push({ clipId: copy.targetClipId, data });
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
