import { type TrackState } from '../../repositories/track/getTrackState';
import { type MarkerStoreState } from '../../stores/markerStore';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';

import { globalTimeOperationClipIdentity } from './globalTimeOperationClipIdentity';
import { type ClipReplayIdentity, type GlobalTimeOperation, type NormalizedOwner } from './globalTimeOperationInput';
import { insertAudioSplitHelpers, type SplitAudioInsertRecord } from './insertAudioSplitHelpers';
import { type TimeOperationDependencies } from './timeOperationDependencies';
import { timeOperationStateCodec } from './timeOperationStateCodec';

export type PreparedHandle = {
    name: string;
    hasChanges: boolean;
    apply: () => boolean;
    revert: () => boolean;
};

type TransactionPhase = 'prepared' | 'publishing' | 'applied' | 'closed';

type LocalHandleInput<TState> = {
    name: string;
    capturedState: TState;
    nextState: TState;
    read: () => TState | null;
    write: (state: TState) => void;
};

type LocalHandleState = {
    phase: TransactionPhase;
};

export class UnrecoveredGlobalTimeStateError extends Error {
    readonly originalFailure: unknown;
    readonly compensationFailures: readonly unknown[];

    constructor(originalFailure: unknown, compensationFailures: readonly unknown[]) {
        super('Global time operation left unrecovered partial state', {
            cause: new AggregateError(
                [originalFailure, ...compensationFailures],
                'Global time publication and compensation both failed'
            ),
        });
        this.name = 'UnrecoveredGlobalTimeStateError';
        this.originalFailure = originalFailure;
        this.compensationFailures = compensationFailures;
    }
}

function applyLocalHandle<TState>(input: LocalHandleInput<TState>, state: LocalHandleState): boolean {
    if (state.phase === 'publishing') {
        return false;
    }
    if (state.phase !== 'prepared') {
        state.phase = 'closed';
        return false;
    }
    if (input.read() !== input.capturedState) {
        state.phase = 'closed';
        return false;
    }

    state.phase = 'publishing';
    try {
        input.write(input.nextState);
    } catch (error) {
        const publishedState = input.read();
        if (publishedState === input.nextState) {
            state.phase = 'applied';
            const compensationFailures: unknown[] = [];
            try {
                if (!revertLocalHandle(input, state)) {
                    compensationFailures.push(new Error(`${input.name} compensation returned false`));
                }
            } catch (compensationError) {
                compensationFailures.push(compensationError);
            }
            if (compensationFailures.length > 0) {
                throw new UnrecoveredGlobalTimeStateError(error, compensationFailures);
            }
            throw error;
        }
        state.phase = 'closed';
        if (publishedState !== input.capturedState) {
            const unsafeCompensation = new Error(
                `${input.name} cannot safely compensate an unexpected published reference`
            );
            throw new UnrecoveredGlobalTimeStateError(error, [unsafeCompensation]);
        }
        throw error;
    }
    const publishedState = input.read();
    if (publishedState !== input.nextState) {
        state.phase = 'closed';
        if (publishedState !== input.capturedState) {
            const verificationFailure = new Error(`${input.name} did not publish the prepared state`);
            const unsafeCompensation = new Error(
                `${input.name} cannot safely compensate an unexpected published reference`
            );
            throw new UnrecoveredGlobalTimeStateError(verificationFailure, [unsafeCompensation]);
        }
        return false;
    }
    state.phase = 'applied';
    return true;
}

function revertLocalHandle<TState>(input: LocalHandleInput<TState>, state: LocalHandleState): boolean {
    if (state.phase !== 'applied') {
        state.phase = 'closed';
        return false;
    }
    if (input.read() !== input.nextState) {
        state.phase = 'closed';
        return false;
    }

    state.phase = 'publishing';
    try {
        input.write(input.capturedState);
    } catch (error) {
        state.phase = 'closed';
        throw error;
    }
    state.phase = 'closed';
    return input.read() === input.capturedState;
}

function createLocalHandle<TState>(input: LocalHandleInput<TState>): PreparedHandle {
    const hasChanges = input.capturedState !== input.nextState;
    const state: LocalHandleState = {
        phase: hasChanges ? 'prepared' : 'closed',
    };
    return {
        name: input.name,
        hasChanges,
        apply: () => applyLocalHandle(input, state),
        revert: () => revertLocalHandle(input, state),
    };
}

function asPreparedHandle(
    name: string,
    preparation: { hasChanges: boolean; apply: () => boolean; revert: () => boolean }
) {
    return {
        name,
        hasChanges: preparation.hasChanges,
        apply: preparation.apply,
        revert: preparation.revert,
    };
}

function compensateAppliedHandles(applied: readonly PreparedHandle[]): unknown[] {
    const failures: unknown[] = [];
    for (let index = applied.length - 1; index >= 0; index--) {
        const handle = applied[index];
        if (!handle) {
            continue;
        }
        try {
            if (!handle.revert()) {
                failures.push(new Error(`${handle.name} compensation returned false`));
            }
        } catch (error) {
            failures.push(error);
        }
    }
    return failures;
}

function cloneOwnerInversePlan(preparation: {
    hasChanges: boolean;
    inversePlan: Record<string, unknown> | null;
}): Record<string, unknown> | null | false {
    if (!preparation.hasChanges) {
        if (preparation.inversePlan !== null) {
            return false;
        }
        return null;
    }
    if (preparation.inversePlan === null) {
        return false;
    }

    const cloned = timeOperationStateCodec.cloneJsonPlan(preparation.inversePlan);
    if (cloned) {
        return cloned;
    }
    const encoded = timeOperationStateCodec.encodeOpaqueJsonPlan(preparation.inversePlan);
    if (!encoded) {
        return false;
    }
    return encoded;
}

function createCombinedInversePlan(input: {
    expectedTrackState: TrackState;
    replacementTrackState: TrackState;
    expectedMarkerState: MarkerStoreState;
    replacementMarkerState: MarkerStoreState;
    automationPreparation: ReturnType<TimeOperationDependencies['prepareAutomationTimeOperation']>;
    midiPreparation: ReturnType<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>;
    timelineMapPreparation: ReturnType<TimeOperationDependencies['prepareTimelineMapTimeOperation']>;
    clipSatellitePreparation: { hasChanges: boolean; inversePlan: Record<string, unknown> | null };
    takeLanes: Record<string, unknown> | null;
}): Record<string, unknown> | null {
    const expectedTrackState = timeOperationStateCodec.encodeTrackState(input.expectedTrackState);
    const replacementTrackState = timeOperationStateCodec.encodeTrackState(input.replacementTrackState);
    const expectedMarkerState = timeOperationStateCodec.encodeMarkerState(input.expectedMarkerState);
    const replacementMarkerState = timeOperationStateCodec.encodeMarkerState(input.replacementMarkerState);
    if (!expectedTrackState || !replacementTrackState || !expectedMarkerState || !replacementMarkerState) {
        return null;
    }

    const automation = cloneOwnerInversePlan(input.automationPreparation);
    const midi = cloneOwnerInversePlan(input.midiPreparation);
    const timelineMap = cloneOwnerInversePlan(input.timelineMapPreparation);
    const clipSatellites = cloneOwnerInversePlan(input.clipSatellitePreparation);
    if (automation === false || midi === false || timelineMap === false || clipSatellites === false) {
        return null;
    }

    return {
        version: 1,
        scope: 'global',
        local: {
            version: 1,
            expected: {
                trackState: expectedTrackState,
                markerState: expectedMarkerState,
            },
            replacement: {
                trackState: replacementTrackState,
                markerState: replacementMarkerState,
            },
        },
        automation,
        midi,
        timelineMap,
        clipSatellites,
        takeLanes: input.takeLanes,
    };
}

function collectOperationTakeReKeyTransitions(input: {
    operation: GlobalTimeOperation;
    owners: readonly NormalizedOwner[];
    nextTrackState: TrackState;
    identities: readonly ClipReplayIdentity[];
    removedClipIds: readonly string[];
    splitAudioClips: readonly SplitAudioInsertRecord[];
}): readonly TakeReKeyLaneTransition[] {
    if (input.operation.type === 'delete') {
        return globalTimeOperationClipIdentity.captureDeleteTakeReKeyTransitions({
            owners: input.owners,
            operation: input.operation,
            nextTrackState: input.nextTrackState,
            identities: input.identities,
            removedClipIds: input.removedClipIds,
        });
    }
    if (input.operation.type === 'insert') {
        return insertAudioSplitHelpers.captureInsertTakeReKeyTransitions(
            input.owners,
            input.splitAudioClips,
            input.operation
        );
    }
    return [];
}

export const globalTimeOperationHandles = {
    createLocalHandle,
    asPreparedHandle,
    compensateAppliedHandles,
    createCombinedInversePlan,
    collectOperationTakeReKeyTransitions,
};
