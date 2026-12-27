import { tempoMapStore, type TempoMapStoreState } from '../../stores/tempoMapStore';
import { timeSignatureMapStore, type TimeSignatureMapStoreState } from '../../stores/timeSignatureMapStore';

import {
    type DuplicateTimelineMapTimeOperation,
    type PreparedChanges,
    type TimelineChange,
    duplicateTimelineMapShared,
} from './duplicateTimelineMapShared';
import { duplicatedTimelineMapChanges } from './prepareDuplicatedTimelineMapChanges';
import { timelineMapCarries, type CarryAcrossDeletion, type CarryAcrossInsertion } from './timelineMapCarries';
import { timelineMapTimeStateCodec } from './timelineMapTimeStateCodec';

const { isBeforeInsertPoint, isFiniteNonNegative } = duplicateTimelineMapShared;
const {
    isBeforeCut,
    isPastCut,
    shiftPastCut,
    carryTempoAcrossDeletion,
    carryTempoAcrossInsertion,
    carryTimeSignatureAcrossDeletion,
    carryTimeSignatureAcrossInsertion,
} = timelineMapCarries;
const { prepareDuplicatedTempoChanges, prepareDuplicatedTimeSignatureChanges } = duplicatedTimelineMapChanges;

export type InsertTimelineMapTimeOperation = {
    type: 'insert';
    atBeat: number;
    durationBeats: number;
};

export type DeleteTimelineMapTimeOperation = {
    type: 'delete';
    startBeat: number;
    endBeat: number;
};

export type TimelineMapTimeOperation =
    InsertTimelineMapTimeOperation | DeleteTimelineMapTimeOperation | DuplicateTimelineMapTimeOperation;

export type PrepareTimelineMapTimeOperationInput = {
    operation: TimelineMapTimeOperation;
};

type CarryAcrossTimeOperation<TChange extends TimelineChange> = {
    deletion: CarryAcrossDeletion<TChange>;
    insertion: CarryAcrossInsertion<TChange>;
    duplication: (
        changes: readonly TChange[],
        operation: DuplicateTimelineMapTimeOperation
    ) => PreparedChanges<TChange>;
};

export type TimelineMapTimeStateSnapshot = NonNullable<ReturnType<typeof timelineMapTimeStateCodec.encodeState>>;

export type ReadyTimelineMapStates = {
    status: 'ready';
    hasChanges: boolean;
    tempoHasChanges: boolean;
    timeSignatureHasChanges: boolean;
    tempoState: TempoMapStoreState;
    timeSignatureState: TimeSignatureMapStoreState;
    capturedSnapshot: TimelineMapTimeStateSnapshot;
    nextTempoState: TempoMapStoreState;
    nextTimeSignatureState: TimeSignatureMapStoreState;
};

export type PreparedTimelineMapStates = { status: 'rejected' } | ReadyTimelineMapStates;

function isValidOperation(operation: TimelineMapTimeOperation): boolean {
    if (operation.type === 'insert') {
        if (
            !isFiniteNonNegative(operation.atBeat) ||
            !Number.isFinite(operation.durationBeats) ||
            operation.durationBeats <= 0
        ) {
            return false;
        }

        const endBeat = operation.atBeat + operation.durationBeats;
        return Number.isFinite(endBeat);
    }

    if (operation.type === 'duplicate') {
        if (
            !isFiniteNonNegative(operation.startBeat) ||
            !Number.isFinite(operation.endBeat) ||
            operation.endBeat <= operation.startBeat
        ) {
            return false;
        }

        const durationBeats = operation.endBeat - operation.startBeat;
        return Number.isFinite(durationBeats) && Number.isFinite(operation.endBeat + durationBeats);
    }

    return (
        isFiniteNonNegative(operation.startBeat) &&
        Number.isFinite(operation.endBeat) &&
        operation.endBeat > operation.startBeat
    );
}

function insertAtBeatOrder<TChange extends TimelineChange>(changes: TChange[], inserted: TChange): TChange[] {
    const followingIndex = changes.findIndex((change) => change.beat > inserted.beat);
    if (followingIndex === -1) {
        return [...changes, inserted];
    }
    return [...changes.slice(0, followingIndex), inserted, ...changes.slice(followingIndex)];
}

function insertBeforeBeatOrder<TChange extends TimelineChange>(changes: TChange[], inserted: TChange): TChange[] {
    const sameOrFollowingIndex = changes.findIndex((change) => change.beat >= inserted.beat);
    if (sameOrFollowingIndex === -1) {
        return [...changes, inserted];
    }
    return [...changes.slice(0, sameOrFollowingIndex), inserted, ...changes.slice(sameOrFollowingIndex)];
}

function placeCarriedChanges<TChange extends TimelineChange>(
    changes: TChange[],
    hasChanges: boolean,
    { arrivals, carried }: { arrivals: readonly TChange[]; carried: readonly TChange[] }
): PreparedChanges<TChange> {
    if (arrivals.length === 0 && carried.length === 0) {
        return { status: 'valid', hasChanges, changes };
    }

    const withArrivals = arrivals.reduce((ordered, change) => insertBeforeBeatOrder(ordered, change), changes);
    return {
        status: 'valid',
        hasChanges: true,
        changes: carried.reduce((ordered, change) => insertAtBeatOrder(ordered, change), withArrivals),
    };
}

function prepareDeletedChanges<TChange extends TimelineChange>(
    changes: readonly TChange[],
    operation: DeleteTimelineMapTimeOperation,
    carryAcrossDeletion: CarryAcrossDeletion<TChange>
): PreparedChanges<TChange> {
    const { startBeat, endBeat } = operation;
    if (endBeat <= startBeat) {
        return { status: 'valid', hasChanges: false, changes: [...changes] };
    }
    let hasChanges = false;
    const remainingChanges: TChange[] = [];

    for (const change of changes) {
        if (isBeforeCut(change.beat, startBeat)) {
            remainingChanges.push(change);
            continue;
        }
        if (!isPastCut(change.beat, endBeat)) {
            hasChanges = true;
            continue;
        }

        const shiftedBeat = shiftPastCut(change.beat, startBeat, endBeat);
        if (!isFiniteNonNegative(shiftedBeat)) {
            return { status: 'invalid' };
        }
        if (shiftedBeat === change.beat) {
            remainingChanges.push(change);
            continue;
        }

        hasChanges = true;
        remainingChanges.push({ ...change, beat: shiftedBeat });
    }

    const carriedChanges = carryAcrossDeletion({
        original: changes,
        remaining: remainingChanges,
        startBeat,
        endBeat,
    });
    return placeCarriedChanges(remainingChanges, hasChanges, carriedChanges);
}

function prepareInsertedChanges<TChange extends TimelineChange>(
    changes: readonly TChange[],
    operation: InsertTimelineMapTimeOperation,
    carryAcrossInsertion: CarryAcrossInsertion<TChange>
): PreparedChanges<TChange> {
    let hasChanges = false;
    const nextChanges: TChange[] = [];

    for (const change of changes) {
        if (isBeforeInsertPoint(change.beat, operation.atBeat)) {
            nextChanges.push(change);
            continue;
        }

        const shiftedBeat = change.beat + operation.durationBeats;
        if (!isFiniteNonNegative(shiftedBeat)) {
            return { status: 'invalid' };
        }
        if (shiftedBeat === change.beat) {
            nextChanges.push(change);
            continue;
        }

        hasChanges = true;
        nextChanges.push({ ...change, beat: shiftedBeat });
    }

    const carriedChanges = carryAcrossInsertion({ original: changes, ...operation });
    return placeCarriedChanges(nextChanges, hasChanges, carriedChanges);
}

function prepareChanges<TChange extends TimelineChange>(
    changes: readonly TChange[],
    operation: TimelineMapTimeOperation,
    carryAcross: CarryAcrossTimeOperation<TChange>
): PreparedChanges<TChange> {
    if (operation.type === 'insert') {
        return prepareInsertedChanges(changes, operation, carryAcross.insertion);
    }
    if (operation.type === 'duplicate') {
        return carryAcross.duplication(changes, operation);
    }
    return prepareDeletedChanges(changes, operation, carryAcross.deletion);
}

function prepareTimelineMapStates(operation: TimelineMapTimeOperation): PreparedTimelineMapStates {
    const tempoState = tempoMapStore.value;
    const timeSignatureState = timeSignatureMapStore.value;
    if (!tempoState || !timeSignatureState || !isValidOperation(operation)) {
        return { status: 'rejected' };
    }

    const capturedSnapshot = timelineMapTimeStateCodec.encodeState({ tempoState, timeSignatureState });
    if (!capturedSnapshot) {
        return { status: 'rejected' };
    }

    const preparedTempoChanges = prepareChanges(tempoState.changes, operation, {
        deletion: carryTempoAcrossDeletion,
        insertion: carryTempoAcrossInsertion,
        duplication: prepareDuplicatedTempoChanges,
    });
    if (preparedTempoChanges.status === 'invalid') {
        return { status: 'rejected' };
    }

    const preparedTimeSignatureChanges = prepareChanges(timeSignatureState.changes, operation, {
        deletion: carryTimeSignatureAcrossDeletion,
        insertion: carryTimeSignatureAcrossInsertion,
        duplication: (changes, dupOp) =>
            prepareDuplicatedTimeSignatureChanges(changes, dupOp, (items, atBeat, durationBeats) =>
                prepareInsertedChanges(
                    items,
                    { type: 'insert', atBeat, durationBeats },
                    carryTimeSignatureAcrossInsertion
                )
            ),
    });
    if (preparedTimeSignatureChanges.status === 'invalid') {
        return { status: 'rejected' };
    }

    let nextTempoState = tempoState;
    if (preparedTempoChanges.hasChanges) {
        nextTempoState = {
            ...tempoState,
            changes: preparedTempoChanges.changes,
        };
    }

    let nextTimeSignatureState = timeSignatureState;
    if (preparedTimeSignatureChanges.hasChanges) {
        nextTimeSignatureState = {
            ...timeSignatureState,
            changes: preparedTimeSignatureChanges.changes,
        };
    }

    return {
        status: 'ready',
        hasChanges: preparedTempoChanges.hasChanges || preparedTimeSignatureChanges.hasChanges,
        tempoHasChanges: preparedTempoChanges.hasChanges,
        timeSignatureHasChanges: preparedTimeSignatureChanges.hasChanges,
        tempoState,
        timeSignatureState,
        capturedSnapshot,
        nextTempoState,
        nextTimeSignatureState,
    };
}

export const prepareTimelineMapTimeChanges = {
    prepareTimelineMapStates,
};
