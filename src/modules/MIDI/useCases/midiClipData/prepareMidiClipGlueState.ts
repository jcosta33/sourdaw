import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';
import { DEFAULT_NOTE_PROBABILITY } from '#/utils/midiData';

import { type MidiClipDataActionSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { projectMidiClipWindow } from '../../services/projectMidiClipWindow';
import { midiStore, type MidiStoreState } from '../../stores/midiStore';

import { declareGluedRegisteredParameters } from './declareGluedRegisteredParameters';
import { snapshotMidiClipData } from './snapshotMidiClipData';

type MidiGlueSource = {
    beatOffset: number;
    clipId: string;
    timelineEndBeat?: number;
    timelineStartBeat?: number;
    visibleEndBeat: number;
    visibleStartBeat: number;
};

type PrepareMidiClipGlueStateInput = {
    sources: readonly MidiGlueSource[];
    targetClipId: string;
};

function snapshotState(state: MidiStoreState, clipIds: readonly string[]): MidiClipGlueActionSnapshot {
    return {
        clips: clipIds.map((clipId) => ({ clipId, data: snapshotMidiClipData(state, clipId) })),
        migratedAbsoluteNoteClipIds: {
            present: state.migratedAbsoluteNoteClipIds !== undefined,
            value: structuredClone(state.migratedAbsoluteNoteClipIds ?? []),
        },
    };
}

function hasDuplicateIds(rows: readonly { id: string }[]): boolean {
    return new Set(rows.map((row) => row.id)).size !== rows.length;
}

function compareCodeUnits(left: string, right: string): number {
    if (left < right) {
        return -1;
    }
    if (left > right) {
        return 1;
    }
    return 0;
}

/**
 * Where a source's closing-line pedal releases land in the glued clip, so the glued clip
 * plays what the sources played: a source's closing line plays on its end, ahead of the
 * next source's head (the sources abut, and its end and that head differ by a rounding
 * step at most, so the earlier of the two keeps the closing row first in beat order and
 * the head row the last word), and the last source's closing line is the glued clip's.
 */
function closingLineBeatOf(sources: readonly MidiGlueSource[], index: number): number {
    const source = sources[index]!;
    const ownEnd = source.timelineEndBeat ?? source.visibleEndBeat + source.beatOffset;
    const next = sources[index + 1];
    const nextStart = next ? (next.timelineStartBeat ?? next.visibleStartBeat + next.beatOffset) : undefined;
    return nextStart !== undefined ? Math.min(ownEnd, nextStart) : ownEnd;
}

function hasIdentityDependentProbability(note: MidiNote): boolean {
    const probability = note.probability ?? DEFAULT_NOTE_PROBABILITY;
    return probability > 0 && probability < 100;
}

function isValidTimelineBound(bound: number | undefined): boolean {
    return bound === undefined || Number.isFinite(bound);
}

function glueStartBeatOf(source: MidiGlueSource): number {
    return source.timelineStartBeat ?? source.visibleStartBeat + source.beatOffset;
}

function isValidGlueSource(source: MidiGlueSource): boolean {
    if (
        !Number.isFinite(source.beatOffset) ||
        !Number.isFinite(source.visibleStartBeat) ||
        !Number.isFinite(source.visibleEndBeat) ||
        source.visibleEndBeat <= source.visibleStartBeat
    ) {
        return false;
    }
    if (!isValidTimelineBound(source.timelineStartBeat) || !isValidTimelineBound(source.timelineEndBeat)) {
        return false;
    }
    if (source.timelineStartBeat === undefined && source.timelineEndBeat === undefined) {
        return true;
    }
    const timelineStart = glueStartBeatOf(source);
    const timelineEnd = source.timelineEndBeat ?? source.visibleEndBeat + source.beatOffset;
    return timelineEnd > timelineStart;
}

function hasInvalidMergedRows(
    mergedNotes: readonly MidiNote[],
    mergedControlChanges: readonly MidiCC[],
    mergedPitchBends: readonly MidiPitchBend[]
): boolean {
    return (
        mergedNotes.some((row) => !Number.isFinite(row.startBeat) || !Number.isFinite(row.duration)) ||
        mergedControlChanges.some((row) => !Number.isFinite(row.beat)) ||
        mergedPitchBends.some((row) => !Number.isFinite(row.beat)) ||
        hasDuplicateIds(mergedNotes) ||
        hasDuplicateIds(mergedControlChanges) ||
        hasDuplicateIds(mergedPitchBends)
    );
}

export function prepareMidiClipGlueState({
    sources,
    targetClipId,
}: PrepareMidiClipGlueStateInput): { previous: MidiClipGlueActionSnapshot; next: MidiClipGlueActionSnapshot } | null {
    const state = midiStore.value;
    const sourceIds = sources.map((source) => source.clipId);
    if (
        !state ||
        targetClipId.length === 0 ||
        sources.length < 2 ||
        new Set([...sourceIds, targetClipId]).size !== sources.length + 1 ||
        !sources.every(isValidGlueSource)
    ) {
        return null;
    }
    const migrationIds = state.migratedAbsoluteNoteClipIds ?? [];
    if (new Set(migrationIds).size !== migrationIds.length) {
        return null;
    }
    const clipIds = [...sourceIds, targetClipId];
    const previous = snapshotState(state, clipIds);
    const targetSnapshot = previous.clips.at(-1)!.data;
    if (
        targetSnapshot.notes.present ||
        targetSnapshot.controlChanges.present ||
        targetSnapshot.pitchBends.present ||
        previous.migratedAbsoluteNoteClipIds.value.includes(targetClipId)
    ) {
        return null;
    }

    const mergedNotes: MidiNote[] = [];
    const mergedControlChanges: MidiCC[] = [];
    const mergedPitchBends: MidiPitchBend[] = [];
    for (const [sourceIndex, source] of sources.entries()) {
        const sourceNotes = state.notesByClipId[source.clipId] ?? [];
        if (
            sourceNotes.some(
                (note) =>
                    !Number.isFinite(note.startBeat) ||
                    !Number.isFinite(note.duration) ||
                    note.duration < 0 ||
                    hasIdentityDependentProbability(note)
            )
        ) {
            return null;
        }
        const controlChanges = state.ccByClipId[source.clipId] ?? [];
        const pitchBends = state.pitchBendByClipId[source.clipId] ?? [];
        if (
            controlChanges.some((row) => !Number.isFinite(row.beat)) ||
            pitchBends.some((row) => !Number.isFinite(row.beat))
        ) {
            return null;
        }
        const closingLineBeat = closingLineBeatOf(sources, sourceIndex);
        const glueBeat = glueStartBeatOf(source);
        const projected = projectMidiClipWindow({
            notes: sourceNotes,
            controlChanges,
            // The carry moves a row to the window start, so each row takes the beat it was recorded at along.
            pitchBends: pitchBends.map((bend) => ({ ...bend, recordedBeat: bend.beat })),
            window: { ...source, timelineStartBeat: glueBeat, closingLineBeat },
            carriesRegisteredParameterLanes: false,
        });
        const registeredParameters = declareGluedRegisteredParameters({
            gluedSoFar: mergedControlChanges,
            sourceControlChanges: controlChanges,
            visibleStartBeat: source.visibleStartBeat,
            glueBeat,
            closingLineBeat,
            carriedBends: projected.pitchBends.filter(({ recordedBeat }) => recordedBeat < source.visibleStartBeat),
            windowBends: projected.pitchBends.filter(({ recordedBeat }) => recordedBeat >= source.visibleStartBeat),
            windowControlChanges: projected.controlChanges,
            createId: (key) => `cc-glue:${targetClipId}:${sourceIndex}:${key}`,
        });
        mergedNotes.push(...projected.notes);
        // Ahead of the window's own rows, so a declaration on a beat they share is read first.
        mergedControlChanges.push(
            ...registeredParameters,
            ...projected.controlChanges,
            ...projected.closingControlChanges
        );
        mergedPitchBends.push(...projected.pitchBends.map(({ recordedBeat: _recordedBeat, ...bend }) => bend));
    }
    if (hasInvalidMergedRows(mergedNotes, mergedControlChanges, mergedPitchBends)) {
        return null;
    }
    mergedNotes.sort((left, right) => left.startBeat - right.startBeat || compareCodeUnits(left.id, right.id));
    // Controller rows tie-break by source order (the sort is stable), never by id:
    // ids are random, and a same-tick re-pedal must keep its order.
    mergedControlChanges.sort((left, right) => left.beat - right.beat);
    mergedPitchBends.sort((left, right) => left.beat - right.beat);

    const firstMigratedSourceIndex = previous.migratedAbsoluteNoteClipIds.value.findIndex((clipId) =>
        sourceIds.includes(clipId)
    );
    const migratedIds = previous.migratedAbsoluteNoteClipIds.value.filter(
        (clipId) => !sourceIds.includes(clipId) && clipId !== targetClipId
    );
    if (mergedNotes.length > 0) {
        const targetIndex = firstMigratedSourceIndex < 0 ? migratedIds.length : firstMigratedSourceIndex;
        migratedIds.splice(targetIndex, 0, targetClipId);
    }
    const absentData: MidiClipDataActionSnapshot = {
        notes: { present: false, value: [] },
        controlChanges: { present: false, value: [] },
        pitchBends: { present: false, value: [] },
    };
    const next: MidiClipGlueActionSnapshot = {
        clips: [
            ...sourceIds.map((clipId) => ({ clipId, data: structuredClone(absentData) })),
            {
                clipId: targetClipId,
                data: {
                    notes: { present: mergedNotes.length > 0, value: mergedNotes },
                    controlChanges: { present: mergedControlChanges.length > 0, value: mergedControlChanges },
                    pitchBends: { present: mergedPitchBends.length > 0, value: mergedPitchBends },
                },
            },
        ],
        migratedAbsoluteNoteClipIds: {
            present: previous.migratedAbsoluteNoteClipIds.present || migratedIds.length > 0,
            value: migratedIds,
        },
    };
    return { previous, next };
}
