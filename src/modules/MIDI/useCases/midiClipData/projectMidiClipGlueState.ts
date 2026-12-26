import { type MidiClipGlueActionSnapshot } from '#/modules/Arrangement/events';
import { DEFAULT_NOTE_PROBABILITY } from '#/utils/midiData';

import { type MidiClipDataActionSnapshot } from '../../events/midiClipDataSnapshots';
import { type MidiCC, type MidiNote, type MidiPitchBend } from '../../models/MidiNote';
import { projectMidiClipWindow } from '../../services/projectMidiClipWindow';
import { type MidiStoreState } from '../../stores/midiStore';

import { declareGluedRegisteredParameters } from './declareGluedRegisteredParameters';
import { snapshotMidiClipData } from './snapshotMidiClipData';

export type MidiGlueSource = {
    beatOffset: number;
    clipId: string;
    timelineEndBeat?: number;
    timelineStartBeat?: number;
    visibleEndBeat: number;
    visibleStartBeat: number;
};

export type PrepareMidiClipGlueStateInput = {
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

function closingLineBeatOf(sources: readonly MidiGlueSource[], index: number): number {
    const source = sources[index];
    if (!source) {
        return Number.NaN;
    }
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

function hasInvalidSourceRows(
    sourceNotes: readonly MidiNote[],
    controlChanges: readonly MidiCC[],
    pitchBends: readonly MidiPitchBend[]
): boolean {
    return (
        sourceNotes.some(
            (note) =>
                !Number.isFinite(note.startBeat) ||
                !Number.isFinite(note.duration) ||
                note.duration < 0 ||
                hasIdentityDependentProbability(note)
        ) ||
        controlChanges.some((row) => !Number.isFinite(row.beat)) ||
        pitchBends.some((row) => !Number.isFinite(row.beat))
    );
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

type MergedRows = {
    mergedNotes: MidiNote[];
    mergedControlChanges: MidiCC[];
    mergedPitchBends: MidiPitchBend[];
};

function mergeSourceWindows(
    state: MidiStoreState,
    sources: readonly MidiGlueSource[],
    targetClipId: string
): MergedRows | null {
    const mergedNotes: MidiNote[] = [];
    const mergedControlChanges: MidiCC[] = [];
    const mergedPitchBends: MidiPitchBend[] = [];
    for (const [sourceIndex, source] of sources.entries()) {
        const sourceNotes = state.notesByClipId[source.clipId] ?? [];
        const controlChanges = state.ccByClipId[source.clipId] ?? [];
        const pitchBends = state.pitchBendByClipId[source.clipId] ?? [];
        if (hasInvalidSourceRows(sourceNotes, controlChanges, pitchBends)) {
            return null;
        }
        const closingLineBeat = closingLineBeatOf(sources, sourceIndex);
        const glueBeat = glueStartBeatOf(source);
        const projected = projectMidiClipWindow({
            notes: sourceNotes,
            controlChanges,
            pitchBends: pitchBends.map((bend) => ({ ...bend, recordedBeat: bend.beat })),
            window: { ...source, timelineStartBeat: glueBeat, closingLineBeat },
            carriesRegisteredParameterLanes: false,
        });
        const carriedBends = projected.pitchBends.filter(({ recordedBeat }) => recordedBeat < source.visibleStartBeat);
        const registeredParameters = declareGluedRegisteredParameters({
            gluedSoFar: mergedControlChanges,
            sourceControlChanges: controlChanges,
            visibleStartBeat: source.visibleStartBeat,
            glueBeat,
            closingLineBeat,
            carriedBends,
            windowBends: projected.pitchBends.filter(({ recordedBeat }) => recordedBeat >= source.visibleStartBeat),
            windowControlChanges: projected.controlChanges,
            createId: (key) => `cc-glue:${targetClipId}:${sourceIndex}:${key}`,
        });
        mergedNotes.push(...projected.notes);
        mergedControlChanges.push(
            ...registeredParameters.controlChanges,
            ...projected.controlChanges,
            ...projected.closingControlChanges
        );
        let carriedIndex = 0;
        for (const { recordedBeat, ...bend } of projected.pitchBends) {
            if (recordedBeat < source.visibleStartBeat) {
                const placedBeat = registeredParameters.carriedBendBeats[carriedIndex];
                carriedIndex += 1;
                mergedPitchBends.push(placedBeat !== undefined ? { ...bend, beat: placedBeat } : bend);
            } else {
                mergedPitchBends.push(bend);
            }
        }
    }
    if (hasInvalidMergedRows(mergedNotes, mergedControlChanges, mergedPitchBends)) {
        return null;
    }
    mergedNotes.sort((left, right) => left.startBeat - right.startBeat || compareCodeUnits(left.id, right.id));
    mergedControlChanges.sort((left, right) => left.beat - right.beat);
    mergedPitchBends.sort((left, right) => left.beat - right.beat);
    return { mergedNotes, mergedControlChanges, mergedPitchBends };
}

function buildNextGlueSnapshot(
    previous: MidiClipGlueActionSnapshot,
    sourceIds: readonly string[],
    targetClipId: string,
    merged: MergedRows
): MidiClipGlueActionSnapshot {
    const firstMigratedSourceIndex = previous.migratedAbsoluteNoteClipIds.value.findIndex((clipId) =>
        sourceIds.includes(clipId)
    );
    const migratedIds = previous.migratedAbsoluteNoteClipIds.value.filter(
        (clipId) => !sourceIds.includes(clipId) && clipId !== targetClipId
    );
    if (merged.mergedNotes.length > 0) {
        const targetIndex = firstMigratedSourceIndex < 0 ? migratedIds.length : firstMigratedSourceIndex;
        migratedIds.splice(targetIndex, 0, targetClipId);
    }
    const absentData: MidiClipDataActionSnapshot = {
        notes: { present: false, value: [] },
        controlChanges: { present: false, value: [] },
        pitchBends: { present: false, value: [] },
    };
    return {
        clips: [
            ...sourceIds.map((clipId) => ({ clipId, data: structuredClone(absentData) })),
            {
                clipId: targetClipId,
                data: {
                    notes: { present: merged.mergedNotes.length > 0, value: merged.mergedNotes },
                    controlChanges: {
                        present: merged.mergedControlChanges.length > 0,
                        value: merged.mergedControlChanges,
                    },
                    pitchBends: { present: merged.mergedPitchBends.length > 0, value: merged.mergedPitchBends },
                },
            },
        ],
        migratedAbsoluteNoteClipIds: {
            present: previous.migratedAbsoluteNoteClipIds.present || migratedIds.length > 0,
            value: migratedIds,
        },
    };
}

function hasValidPreconditions(
    state: MidiStoreState,
    sources: readonly MidiGlueSource[],
    targetClipId: string
): boolean {
    const sourceIds = sources.map((source) => source.clipId);
    const migrationIds = state.migratedAbsoluteNoteClipIds ?? [];
    return (
        targetClipId.length > 0 &&
        sources.length >= 2 &&
        new Set([...sourceIds, targetClipId]).size === sources.length + 1 &&
        sources.every(isValidGlueSource) &&
        new Set(migrationIds).size === migrationIds.length
    );
}

export function projectMidiClipGlueState(
    state: MidiStoreState,
    { sources, targetClipId }: PrepareMidiClipGlueStateInput
): { previous: MidiClipGlueActionSnapshot; next: MidiClipGlueActionSnapshot } | null {
    if (!hasValidPreconditions(state, sources, targetClipId)) {
        return null;
    }
    const sourceIds = sources.map((source) => source.clipId);
    const previous = snapshotState(state, [...sourceIds, targetClipId]);
    const targetSnapshot = previous.clips.at(-1)?.data;
    if (
        !targetSnapshot ||
        targetSnapshot.notes.present ||
        targetSnapshot.controlChanges.present ||
        targetSnapshot.pitchBends.present ||
        previous.migratedAbsoluteNoteClipIds.value.includes(targetClipId)
    ) {
        return null;
    }
    const merged = mergeSourceWindows(state, sources, targetClipId);
    if (!merged) {
        return null;
    }
    return { previous, next: buildNextGlueSnapshot(previous, sourceIds, targetClipId, merged) };
}
