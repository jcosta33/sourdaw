import { timelineMapTimeStateCodec } from './timelineMapTimeStateCodec';

import type { TempoChange, TempoMapStoreState } from '../../stores/tempoMapStore';
import type { TimeSignatureChange, TimeSignatureMapStoreState } from '../../stores/timeSignatureMapStore';

export type TimelineMapTimeStateSnapshot = NonNullable<ReturnType<typeof timelineMapTimeStateCodec.encodeState>>;
export type EncodedTempoChange = TimelineMapTimeStateSnapshot['tempo']['changes'][number];
export type EncodedTimeSignatureChange = TimelineMapTimeStateSnapshot['timeSignature']['changes'][number];
export type ValidatedRestorePlan = NonNullable<ReturnType<typeof timelineMapTimeStateCodec.decodeRestorePlan>>;
export type MapRow = { id: string; beat: number };
export type PairedRow<TRuntime extends MapRow, TEncoded> = { runtime: TRuntime; encoded: TEncoded };
export type MapView<TRuntime extends MapRow, TEncoded> = {
    rows: readonly PairedRow<TRuntime, TEncoded>[];
    byId: Map<string, PairedRow<TRuntime, TEncoded>>;
    byBeat: Map<number, PairedRow<TRuntime, TEncoded>[]>;
};

type TempoRampIndex = {
    governingById: Map<string, TempoChange>;
    targetByBeat: Map<number, TempoChange | undefined>;
};

type TempoRampIndexes = {
    current: TempoRampIndex;
    expected: TempoRampIndex;
    replacement: TempoRampIndex;
    next: TempoRampIndex;
};

function normalizeBeatKey(beat: number): number {
    return beat === 0 ? 0 : beat;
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
    indexes: TempoRampIndexes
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
    indexes: TempoRampIndexes,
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

function checkTouchedLinearRamps(indexes: TempoRampIndexes, touchedIds: ReadonlySet<string>): boolean {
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
    const indexes: TempoRampIndexes = {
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

function governingPredecessorBefore(
    view: MapView<TimeSignatureChange, EncodedTimeSignatureChange>,
    beatKey: number
): PairedRow<TimeSignatureChange, EncodedTimeSignatureChange> | undefined {
    let predecessor: PairedRow<TimeSignatureChange, EncodedTimeSignatureChange> | undefined;
    for (const pair of view.rows) {
        if (normalizeBeatKey(pair.runtime.beat) >= beatKey) {
            break;
        }
        predecessor = pair;
    }
    return predecessor;
}

function meterPredecessorsMatch(
    left: PairedRow<TimeSignatureChange, EncodedTimeSignatureChange> | undefined,
    right: PairedRow<TimeSignatureChange, EncodedTimeSignatureChange> | undefined
): boolean {
    if (left === undefined && right === undefined) {
        return true;
    }
    if (left === undefined || right === undefined) {
        return false;
    }
    return timelineMapTimeStateCodec.timeSignatureChangesEqual(left.encoded, right.encoded);
}

function collectAddedOrRemovedMeterBeats(
    expected: MapView<TimeSignatureChange, EncodedTimeSignatureChange>,
    replacement: MapView<TimeSignatureChange, EncodedTimeSignatureChange>,
    removedIds: ReadonlySet<string>,
    addedIds: ReadonlySet<string>
): Set<number> {
    const beats = new Set<number>();
    for (const id of removedIds) {
        const pair = expected.byId.get(id);
        if (pair) {
            beats.add(normalizeBeatKey(pair.runtime.beat));
        }
    }
    for (const id of addedIds) {
        const pair = replacement.byId.get(id);
        if (pair) {
            beats.add(normalizeBeatKey(pair.runtime.beat));
        }
    }
    return beats;
}

function timeSignaturePredecessorGuardsHold({
    capturedTimeSignatureState,
    nextTimeSignatureState,
    capturedSnapshot,
    replacementSnapshot,
    validatedPlan,
    removedIds,
    addedIds,
}: {
    capturedTimeSignatureState: TimeSignatureMapStoreState;
    nextTimeSignatureState: TimeSignatureMapStoreState;
    capturedSnapshot: TimelineMapTimeStateSnapshot;
    replacementSnapshot: TimelineMapTimeStateSnapshot;
    validatedPlan: ValidatedRestorePlan;
    removedIds: ReadonlySet<string>;
    addedIds: ReadonlySet<string>;
}): boolean {
    const current = buildMapView(capturedTimeSignatureState.changes, capturedSnapshot.timeSignature.changes);
    const expected = buildMapView(
        validatedPlan.expectedState.timeSignatureState.changes,
        validatedPlan.plan.expected.timeSignature.changes
    );
    const replacement = buildMapView(
        validatedPlan.replacementState.timeSignatureState.changes,
        validatedPlan.plan.replacement.timeSignature.changes
    );
    const next = buildMapView(nextTimeSignatureState.changes, replacementSnapshot.timeSignature.changes);
    const addedOrRemovedBeats = collectAddedOrRemovedMeterBeats(expected, replacement, removedIds, addedIds);

    for (const beatKey of addedOrRemovedBeats) {
        if (
            !meterPredecessorsMatch(
                governingPredecessorBefore(current, beatKey),
                governingPredecessorBefore(expected, beatKey)
            ) ||
            !meterPredecessorsMatch(
                governingPredecessorBefore(next, beatKey),
                governingPredecessorBefore(replacement, beatKey)
            )
        ) {
            return false;
        }
    }

    return true;
}

export const timelineMapSegmentGuards = {
    buildMapView,
    normalizeBeatKey,
    tempoRampGuardsHold,
    timeSignaturePredecessorGuardsHold,
};
