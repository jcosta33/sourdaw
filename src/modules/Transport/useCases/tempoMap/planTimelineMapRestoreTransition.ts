import { timelineMapTimeStateCodec } from './timelineMapTimeStateCodec';

import type { TempoChange, TempoMapStoreState } from '../../stores/tempoMapStore';
import type { TimeSignatureChange, TimeSignatureMapStoreState } from '../../stores/timeSignatureMapStore';

type TimelineMapTimeStateSnapshot = NonNullable<ReturnType<typeof timelineMapTimeStateCodec.encodeState>>;
type EncodedTempoChange = TimelineMapTimeStateSnapshot['tempo']['changes'][number];
type EncodedTimeSignatureChange = TimelineMapTimeStateSnapshot['timeSignature']['changes'][number];
type ValidatedRestorePlan = NonNullable<ReturnType<typeof timelineMapTimeStateCodec.decodeRestorePlan>>;
type MapRow = { id: string; beat: number };
type PairedRow<TRuntime extends MapRow, TEncoded> = { runtime: TRuntime; encoded: TEncoded };
type MapView<TRuntime extends MapRow, TEncoded> = {
    rows: readonly PairedRow<TRuntime, TEncoded>[];
    byId: Map<string, PairedRow<TRuntime, TEncoded>>;
    byBeat: Map<number, PairedRow<TRuntime, TEncoded>[]>;
};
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
    touchedIds?: Set<string>;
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
type TempoRampIndex = {
    governingById: Map<string, TempoChange>;
    targetByBeat: Map<number, TempoChange | undefined>;
};

function normalizeBeatKey(beat: number): number {
    return beat === 0 ? 0 : beat;
}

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

function buildMapView<TRuntime extends MapRow, TEncoded>(
    runtimeRows: readonly TRuntime[],
    encodedRows: readonly TEncoded[]
): MapView<TRuntime, TEncoded> {
    const rows: PairedRow<TRuntime, TEncoded>[] = [];
    const byId = new Map<string, PairedRow<TRuntime, TEncoded>>();
    const byBeat = new Map<number, PairedRow<TRuntime, TEncoded>[]>();

    for (let index = 0; index < runtimeRows.length; index += 1) {
        const runtime = runtimeRows[index];
        const encoded = encodedRows[index];
        if (!runtime || encoded === undefined) {
            continue;
        }
        const pair: PairedRow<TRuntime, TEncoded> = { runtime, encoded };
        rows.push(pair);
        byId.set(pair.runtime.id, pair);
        const beatKey = normalizeBeatKey(pair.runtime.beat);
        const cohort = byBeat.get(beatKey);
        if (cohort) {
            cohort.push(pair);
        } else {
            byBeat.set(beatKey, [pair]);
        }
    }

    return { rows, byId, byBeat };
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

    return { hasChanges: true, state: { changes: mergedChanges }, touchedIds: writeSet.touchedIds };
}

function buildTempoRampIndex(rows: readonly TempoChange[]): TempoRampIndex {
    const governingById = new Map<string, TempoChange>();
    const beatKeys: number[] = [];
    const firstAtBeat: TempoChange[] = [];

    for (const row of rows) {
        const beatKey = normalizeBeatKey(row.beat);
        const previousBeatKey = beatKeys[beatKeys.length - 1];
        if (previousBeatKey !== beatKey) {
            beatKeys.push(beatKey);
            firstAtBeat.push(row);
        }
    }

    const lastByBeat = new Map<number, TempoChange>();
    for (const row of rows) {
        lastByBeat.set(normalizeBeatKey(row.beat), row);
    }
    for (const row of lastByBeat.values()) {
        governingById.set(row.id, row);
    }

    const targetByBeat = new Map<number, TempoChange | undefined>();
    for (let index = 0; index < beatKeys.length; index += 1) {
        const beatKey = beatKeys[index];
        if (beatKey !== undefined) {
            targetByBeat.set(beatKey, firstAtBeat[index + 1]);
        }
    }

    return { governingById, targetByBeat };
}

function rampTargetsMatch(left: TempoChange | undefined, right: TempoChange | undefined): boolean {
    if (left === undefined && right === undefined) {
        return true;
    }
    if (left === undefined || right === undefined) {
        return false;
    }
    return left.id === right.id && Object.is(left.beat, right.beat) && Object.is(left.tempo, right.tempo);
}

function targetFor(index: TempoRampIndex, row: TempoChange): TempoChange | undefined {
    return index.targetByBeat.get(normalizeBeatKey(row.beat));
}

function isGoverningLinear(index: TempoRampIndex, id: string): TempoChange | undefined {
    const row = index.governingById.get(id);
    if (!row || row.curve !== 'linear') {
        return undefined;
    }
    return row;
}

function reaimedRampHolds(
    id: string,
    current: MapView<TempoChange, EncodedTempoChange>,
    expected: MapView<TempoChange, EncodedTempoChange>,
    indexes: { current: TempoRampIndex; expected: TempoRampIndex; replacement: TempoRampIndex; next: TempoRampIndex }
): boolean {
    const currentPair = current.byId.get(id);
    const expectedPair = expected.byId.get(id);
    if (
        !currentPair ||
        !expectedPair ||
        !timelineMapTimeStateCodec.tempoChangesEqual(currentPair.encoded, expectedPair.encoded)
    ) {
        return false;
    }

    const expectedLinear = isGoverningLinear(indexes.expected, id);
    if (
        expectedLinear &&
        (!isGoverningLinear(indexes.current, id) ||
            !rampTargetsMatch(targetFor(indexes.current, expectedLinear), targetFor(indexes.expected, expectedLinear)))
    ) {
        return false;
    }

    const replacementLinear = isGoverningLinear(indexes.replacement, id);
    return (
        !replacementLinear ||
        (isGoverningLinear(indexes.next, id) !== undefined &&
            rampTargetsMatch(
                targetFor(indexes.next, replacementLinear),
                targetFor(indexes.replacement, replacementLinear)
            ))
    );
}

function checkPlanReaimedRamps(
    current: MapView<TempoChange, EncodedTempoChange>,
    expected: MapView<TempoChange, EncodedTempoChange>,
    indexes: { current: TempoRampIndex; expected: TempoRampIndex; replacement: TempoRampIndex; next: TempoRampIndex },
    touchedIds: ReadonlySet<string>
): Set<string> | null {
    const checkedIds = new Set<string>();
    const candidateIds = new Set([
        ...indexes.expected.governingById.keys(),
        ...indexes.replacement.governingById.keys(),
    ]);

    for (const id of candidateIds) {
        if (touchedIds.has(id)) {
            continue;
        }
        const expectedLinear = isGoverningLinear(indexes.expected, id);
        const replacementLinear = isGoverningLinear(indexes.replacement, id);
        const referenceRow = expectedLinear ?? replacementLinear;
        if (!referenceRow) {
            continue;
        }
        const governingChanged = (expectedLinear !== undefined) !== (replacementLinear !== undefined);
        if (
            !governingChanged &&
            rampTargetsMatch(targetFor(indexes.expected, referenceRow), targetFor(indexes.replacement, referenceRow))
        ) {
            continue;
        }
        checkedIds.add(id);
        if (!reaimedRampHolds(id, current, expected, indexes)) {
            return null;
        }
    }

    return checkedIds;
}

function checkTouchedLinearRamps(
    indexes: { current: TempoRampIndex; expected: TempoRampIndex; replacement: TempoRampIndex; next: TempoRampIndex },
    touchedIds: ReadonlySet<string>
): boolean {
    for (const id of touchedIds) {
        const expectedLinear = isGoverningLinear(indexes.expected, id);
        if (
            expectedLinear &&
            !rampTargetsMatch(targetFor(indexes.current, expectedLinear), targetFor(indexes.expected, expectedLinear))
        ) {
            return false;
        }
        const replacementLinear = isGoverningLinear(indexes.replacement, id);
        if (
            replacementLinear &&
            !rampTargetsMatch(
                targetFor(indexes.next, replacementLinear),
                targetFor(indexes.replacement, replacementLinear)
            )
        ) {
            return false;
        }
    }
    return true;
}

function checkUntouchedLinearRamps(
    indexes: { current: TempoRampIndex; next: TempoRampIndex },
    touchedIds: ReadonlySet<string>,
    checkedPlanIds: ReadonlySet<string>
): boolean {
    const candidateIds = new Set([...indexes.current.governingById.keys(), ...indexes.next.governingById.keys()]);
    for (const id of candidateIds) {
        if (touchedIds.has(id) || checkedPlanIds.has(id)) {
            continue;
        }
        const referenceRow = isGoverningLinear(indexes.current, id) ?? isGoverningLinear(indexes.next, id);
        if (!referenceRow) {
            continue;
        }
        if (!rampTargetsMatch(targetFor(indexes.current, referenceRow), targetFor(indexes.next, referenceRow))) {
            return false;
        }
    }
    return true;
}

function cloneTempoChange(row: TempoChange): TempoChange {
    return { id: row.id, beat: row.beat, tempo: row.tempo, curve: row.curve };
}

function cloneTimeSignatureChange(row: TimeSignatureChange): TimeSignatureChange {
    return { id: row.id, beat: row.beat, numerator: row.numerator, denominator: row.denominator };
}

function tempoRampGuardsHold({
    capturedTempoState,
    nextTempoState,
    capturedSnapshot,
    validatedPlan,
    touchedIds,
}: {
    capturedTempoState: TempoMapStoreState;
    nextTempoState: TempoMapStoreState;
    capturedSnapshot: TimelineMapTimeStateSnapshot;
    validatedPlan: ValidatedRestorePlan;
    touchedIds: ReadonlySet<string>;
}): boolean {
    const current = buildMapView(capturedTempoState.changes, capturedSnapshot.tempo.changes);
    const expected = buildMapView(
        validatedPlan.expectedState.tempoState.changes,
        validatedPlan.plan.expected.tempo.changes
    );
    const indexes = {
        current: buildTempoRampIndex(capturedTempoState.changes),
        expected: buildTempoRampIndex(validatedPlan.expectedState.tempoState.changes),
        replacement: buildTempoRampIndex(validatedPlan.replacementState.tempoState.changes),
        next: buildTempoRampIndex(nextTempoState.changes),
    };

    const checkedPlanIds = checkPlanReaimedRamps(current, expected, indexes, touchedIds);
    if (!checkedPlanIds) {
        return false;
    }
    if (!checkTouchedLinearRamps(indexes, touchedIds)) {
        return false;
    }
    return checkUntouchedLinearRamps(indexes, touchedIds, checkedPlanIds);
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
        tempoTransition.touchedIds &&
        !tempoRampGuardsHold({
            capturedTempoState,
            nextTempoState: tempoTransition.state,
            capturedSnapshot,
            validatedPlan,
            touchedIds: tempoTransition.touchedIds,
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

    return {
        tempoHasChanges: tempoTransition.hasChanges,
        timeSignatureHasChanges: timeSignatureTransition.hasChanges,
        replacementTempoState: tempoTransition.state,
        replacementTimeSignatureState: timeSignatureTransition.state,
        replacementSnapshot,
    };
}
