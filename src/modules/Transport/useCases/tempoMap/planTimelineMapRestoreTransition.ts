import {
    timelineMapSegmentGuards,
    type EncodedTempoChange,
    type EncodedTimeSignatureChange,
    type MapRow,
    type MapView,
    type PairedRow,
    type TimelineMapTimeStateSnapshot,
    type ValidatedRestorePlan,
} from './timelineMapSegmentGuards';
import { timelineMapTimeStateCodec } from './timelineMapTimeStateCodec';

import type { TempoChange, TempoMapStoreState } from '../../stores/tempoMapStore';
import type { TimeSignatureChange, TimeSignatureMapStoreState } from '../../stores/timeSignatureMapStore';

const { buildMapView, normalizeBeatKey, tempoRampGuardsHold, timeSignaturePredecessorGuardsHold } =
    timelineMapSegmentGuards;

type ClassifiedWriteSet = {
    removedIds: Set<string>;
    addedIds: Set<string>;
    modifiedIds: Set<string>;
    touchedIds: Set<string>;
    touchedBeats: Set<number>;
};
type MapTransitionInput<TRuntime extends MapRow, TEncoded> = {
    capturedState: { changes: TRuntime[] };
    currentEncoded: readonly TEncoded[];
    expectedRuntime: readonly TRuntime[];
    expectedEncoded: readonly TEncoded[];
    replacementRuntime: readonly TRuntime[];
    replacementEncoded: readonly TEncoded[];
    snapshotsEqual: (left: { changes: TEncoded[] }, right: { changes: TEncoded[] }) => boolean;
    rowsEqual: (left: TEncoded, right: TEncoded) => boolean;
    cloneRow: (row: TRuntime) => TRuntime;
};
type MapTransitionResult<TRuntime extends MapRow> = {
    hasChanges: boolean;
    state: { changes: TRuntime[] };
    writeSet?: ClassifiedWriteSet;
};
type PlanTimelineMapRestoreTransitionInput = {
    capturedTempoState: TempoMapStoreState;
    capturedTimeSignatureState: TimeSignatureMapStoreState;
    capturedSnapshot: TimelineMapTimeStateSnapshot;
    validatedPlan: ValidatedRestorePlan;
};
type PlannedTimelineMapRestoreTransition = {
    tempoHasChanges: boolean;
    timeSignatureHasChanges: boolean;
    replacementTempoState: TempoMapStoreState;
    replacementTimeSignatureState: TimeSignatureMapStoreState;
    replacementSnapshot: TimelineMapTimeStateSnapshot;
};

function isUniqueAndBeatSorted(rows: readonly MapRow[]): boolean {
    const seenIds = new Set<string>();
    let previousBeat = Number.NEGATIVE_INFINITY;
    for (const row of rows) {
        if (seenIds.has(row.id) || row.beat < previousBeat) {
            return false;
        }
        seenIds.add(row.id);
        previousBeat = row.beat;
    }
    return true;
}

function cohortsHaveSameIdOrder<TRuntime extends MapRow, TEncoded>(
    left: readonly PairedRow<TRuntime, TEncoded>[] | undefined,
    right: readonly PairedRow<TRuntime, TEncoded>[] | undefined
): boolean {
    const leftList = left ?? [];
    const rightList = right ?? [];
    if (leftList.length !== rightList.length) {
        return false;
    }
    for (let index = 0; index < leftList.length; index += 1) {
        const leftPair = leftList[index];
        const rightPair = rightList[index];
        if (!leftPair || !rightPair || leftPair.runtime.id !== rightPair.runtime.id) {
            return false;
        }
    }
    return true;
}

function classifyWriteSet<TRuntime extends MapRow, TEncoded>(
    expected: MapView<TRuntime, TEncoded>,
    replacement: MapView<TRuntime, TEncoded>,
    rowsEqual: (left: TEncoded, right: TEncoded) => boolean
): ClassifiedWriteSet | null {
    const removedIds = new Set<string>();
    const addedIds = new Set<string>();
    const modifiedIds = new Set<string>();
    const touchedIds = new Set<string>();
    const touchedBeats = new Set<number>();

    for (const pair of expected.rows) {
        const replacementPair = replacement.byId.get(pair.runtime.id);
        if (!replacementPair) {
            removedIds.add(pair.runtime.id);
            touchedIds.add(pair.runtime.id);
            touchedBeats.add(normalizeBeatKey(pair.runtime.beat));
        } else if (!rowsEqual(pair.encoded, replacementPair.encoded)) {
            modifiedIds.add(pair.runtime.id);
            touchedIds.add(pair.runtime.id);
            touchedBeats.add(normalizeBeatKey(pair.runtime.beat));
            touchedBeats.add(normalizeBeatKey(replacementPair.runtime.beat));
        }
    }

    for (const pair of replacement.rows) {
        if (!expected.byId.has(pair.runtime.id)) {
            addedIds.add(pair.runtime.id);
            touchedIds.add(pair.runtime.id);
            touchedBeats.add(normalizeBeatKey(pair.runtime.beat));
        }
    }

    const allPlanBeats = new Set([...expected.byBeat.keys(), ...replacement.byBeat.keys()]);
    for (const beat of allPlanBeats) {
        if (!cohortsHaveSameIdOrder(expected.byBeat.get(beat), replacement.byBeat.get(beat))) {
            touchedBeats.add(beat);
        }
    }

    if (touchedIds.size === 0 && touchedBeats.size === 0) {
        return null;
    }

    return { removedIds, addedIds, modifiedIds, touchedIds, touchedBeats };
}

function cohortsMatchExactly<TRuntime extends MapRow, TEncoded>(
    current: readonly PairedRow<TRuntime, TEncoded>[] | undefined,
    expected: readonly PairedRow<TRuntime, TEncoded>[] | undefined,
    rowsEqual: (left: TEncoded, right: TEncoded) => boolean
): boolean {
    const currentList = current ?? [];
    const expectedList = expected ?? [];
    if (currentList.length !== expectedList.length) {
        return false;
    }
    for (let index = 0; index < currentList.length; index += 1) {
        const currentPair = currentList[index];
        const expectedPair = expectedList[index];
        if (
            !currentPair ||
            !expectedPair ||
            currentPair.runtime.id !== expectedPair.runtime.id ||
            !rowsEqual(currentPair.encoded, expectedPair.encoded)
        ) {
            return false;
        }
    }
    return true;
}

function expectedRowsMatchCurrent<TRuntime extends MapRow, TEncoded>(
    ids: ReadonlySet<string>,
    current: MapView<TRuntime, TEncoded>,
    expected: MapView<TRuntime, TEncoded>,
    rowsEqual: (left: TEncoded, right: TEncoded) => boolean
): boolean {
    for (const id of ids) {
        const currentPair = current.byId.get(id);
        const expectedPair = expected.byId.get(id);
        if (!currentPair || !expectedPair || !rowsEqual(currentPair.encoded, expectedPair.encoded)) {
            return false;
        }
    }
    return true;
}

function currentMatchesWriteGuards<TRuntime extends MapRow, TEncoded>(
    current: MapView<TRuntime, TEncoded>,
    expected: MapView<TRuntime, TEncoded>,
    writeSet: ClassifiedWriteSet,
    rowsEqual: (left: TEncoded, right: TEncoded) => boolean
): boolean {
    if (
        !expectedRowsMatchCurrent(writeSet.removedIds, current, expected, rowsEqual) ||
        !expectedRowsMatchCurrent(writeSet.modifiedIds, current, expected, rowsEqual)
    ) {
        return false;
    }

    for (const id of writeSet.addedIds) {
        if (current.byId.has(id)) {
            return false;
        }
    }

    for (const beat of writeSet.touchedBeats) {
        if (!cohortsMatchExactly(current.byBeat.get(beat), expected.byBeat.get(beat), rowsEqual)) {
            return false;
        }
    }

    return true;
}

function reorderTouchedBeatSlice<TRuntime extends MapRow>(
    merged: TRuntime[],
    beatKey: number,
    desiredIds: readonly string[]
): boolean {
    const startIndex = merged.findIndex((row) => normalizeBeatKey(row.beat) === beatKey);
    if (desiredIds.length === 0) {
        return startIndex === -1;
    }
    if (startIndex === -1) {
        return false;
    }

    let endIndex = startIndex;
    while (endIndex < merged.length) {
        const row = merged[endIndex];
        if (!row || normalizeBeatKey(row.beat) !== beatKey) {
            break;
        }
        endIndex += 1;
    }
    if (endIndex - startIndex !== desiredIds.length) {
        return false;
    }

    const sliceById = new Map<string, TRuntime>();
    for (let index = startIndex; index < endIndex; index += 1) {
        const row = merged[index];
        if (!row) {
            return false;
        }
        sliceById.set(row.id, row);
    }

    for (let offset = 0; offset < desiredIds.length; offset += 1) {
        const desiredId = desiredIds[offset];
        const row = desiredId === undefined ? undefined : sliceById.get(desiredId);
        if (!row) {
            return false;
        }
        merged[startIndex + offset] = row;
    }

    return true;
}

function buildMergedChanges<TRuntime extends MapRow, TEncoded>(
    currentRuntime: readonly TRuntime[],
    replacement: MapView<TRuntime, TEncoded>,
    writeSet: ClassifiedWriteSet,
    cloneRow: (row: TRuntime) => TRuntime
): TRuntime[] | null {
    const preserved = currentRuntime
        .filter((row) => !writeSet.removedIds.has(row.id) && !writeSet.modifiedIds.has(row.id))
        .map(cloneRow);
    const written = replacement.rows
        .filter((pair) => writeSet.addedIds.has(pair.runtime.id) || writeSet.modifiedIds.has(pair.runtime.id))
        .map((pair) => cloneRow(pair.runtime));

    const merged = [...preserved, ...written].sort((left, right) => left.beat - right.beat);

    for (const beatKey of writeSet.touchedBeats) {
        const desiredIds = (replacement.byBeat.get(beatKey) ?? []).map((pair) => pair.runtime.id);
        if (!reorderTouchedBeatSlice(merged, beatKey, desiredIds)) {
            return null;
        }
    }

    return merged;
}

function planSingleMapTransition<TRuntime extends MapRow, TEncoded>(
    input: MapTransitionInput<TRuntime, TEncoded>
): MapTransitionResult<TRuntime> | null {
    if (input.snapshotsEqual({ changes: [...input.expectedEncoded] }, { changes: [...input.replacementEncoded] })) {
        return { hasChanges: false, state: input.capturedState };
    }

    if (input.snapshotsEqual({ changes: [...input.currentEncoded] }, { changes: [...input.expectedEncoded] })) {
        return { hasChanges: true, state: { changes: input.replacementRuntime.map(input.cloneRow) } };
    }

    const currentRuntime = input.capturedState.changes;
    if (
        !isUniqueAndBeatSorted(currentRuntime) ||
        !isUniqueAndBeatSorted(input.expectedRuntime) ||
        !isUniqueAndBeatSorted(input.replacementRuntime)
    ) {
        return null;
    }

    const current = buildMapView(currentRuntime, input.currentEncoded);
    const expected = buildMapView(input.expectedRuntime, input.expectedEncoded);
    const replacement = buildMapView(input.replacementRuntime, input.replacementEncoded);
    const writeSet = classifyWriteSet(expected, replacement, input.rowsEqual);
    if (!writeSet || !currentMatchesWriteGuards(current, expected, writeSet, input.rowsEqual)) {
        return null;
    }

    const mergedChanges = buildMergedChanges(currentRuntime, replacement, writeSet, input.cloneRow);
    if (!mergedChanges) {
        return null;
    }

    return { hasChanges: true, state: { changes: mergedChanges }, writeSet };
}

function cloneTempoChange(row: TempoChange): TempoChange {
    return { id: row.id, beat: row.beat, tempo: row.tempo, curve: row.curve };
}

function cloneTimeSignatureChange(row: TimeSignatureChange): TimeSignatureChange {
    return { id: row.id, beat: row.beat, numerator: row.numerator, denominator: row.denominator };
}

export function planTimelineMapRestoreTransition({
    capturedTempoState,
    capturedTimeSignatureState,
    capturedSnapshot,
    validatedPlan,
}: PlanTimelineMapRestoreTransitionInput): PlannedTimelineMapRestoreTransition | null {
    const tempoTransition = planSingleMapTransition<TempoChange, EncodedTempoChange>({
        capturedState: capturedTempoState,
        currentEncoded: capturedSnapshot.tempo.changes,
        expectedRuntime: validatedPlan.expectedState.tempoState.changes,
        expectedEncoded: validatedPlan.plan.expected.tempo.changes,
        replacementRuntime: validatedPlan.replacementState.tempoState.changes,
        replacementEncoded: validatedPlan.plan.replacement.tempo.changes,
        snapshotsEqual: timelineMapTimeStateCodec.tempoSnapshotsEqual,
        rowsEqual: timelineMapTimeStateCodec.tempoChangesEqual,
        cloneRow: cloneTempoChange,
    });
    if (!tempoTransition) {
        return null;
    }

    if (
        tempoTransition.writeSet &&
        !tempoRampGuardsHold({
            capturedTempoState,
            nextTempoState: tempoTransition.state,
            capturedSnapshot,
            validatedPlan,
            touchedIds: tempoTransition.writeSet.touchedIds,
        })
    ) {
        return null;
    }

    const timeSignatureTransition = planSingleMapTransition<TimeSignatureChange, EncodedTimeSignatureChange>({
        capturedState: capturedTimeSignatureState,
        currentEncoded: capturedSnapshot.timeSignature.changes,
        expectedRuntime: validatedPlan.expectedState.timeSignatureState.changes,
        expectedEncoded: validatedPlan.plan.expected.timeSignature.changes,
        replacementRuntime: validatedPlan.replacementState.timeSignatureState.changes,
        replacementEncoded: validatedPlan.plan.replacement.timeSignature.changes,
        snapshotsEqual: timelineMapTimeStateCodec.timeSignatureSnapshotsEqual,
        rowsEqual: timelineMapTimeStateCodec.timeSignatureChangesEqual,
        cloneRow: cloneTimeSignatureChange,
    });
    if (!timeSignatureTransition) {
        return null;
    }

    const replacementSnapshot = timelineMapTimeStateCodec.encodeState({
        tempoState: tempoTransition.state,
        timeSignatureState: timeSignatureTransition.state,
    });
    if (!replacementSnapshot) {
        return null;
    }

    const meterWriteSet = timeSignatureTransition.writeSet;
    if (
        meterWriteSet &&
        (meterWriteSet.removedIds.size > 0 || meterWriteSet.addedIds.size > 0) &&
        !timeSignaturePredecessorGuardsHold({
            capturedTimeSignatureState,
            nextTimeSignatureState: timeSignatureTransition.state,
            capturedSnapshot,
            replacementSnapshot,
            validatedPlan,
            removedIds: meterWriteSet.removedIds,
            addedIds: meterWriteSet.addedIds,
        })
    ) {
        return null;
    }

    return {
        tempoHasChanges: tempoTransition.hasChanges,
        timeSignatureHasChanges: timeSignatureTransition.hasChanges,
        replacementTempoState: tempoTransition.state,
        replacementTimeSignatureState: timeSignatureTransition.state,
        replacementSnapshot,
    };
}
