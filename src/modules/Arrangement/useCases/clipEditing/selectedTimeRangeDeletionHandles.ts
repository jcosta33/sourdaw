import { batchStoreUpdates } from '#/infra/store/createStore';
import { valuesEqual } from '#/utils/structuralEquality';

import { getTrackState, type TrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { removeClipSatelliteData } from '../clip/removeClipSatelliteData';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { removeTakesForClips } from '../comping/removeTakesForClips';
import { type TakeReKeyLaneTransition } from '../comping/takeReKeyTransition';
import { type prepareClipSatelliteStateRestore } from '../timeOperations/prepareClipSatelliteStateRestore';
import { type TimeOperationDependencies } from '../timeOperations/timeOperationDependencies';
import { timeOperationStateCodec } from '../timeOperations/timeOperationStateCodec';

import { type MidiPreparation } from './selectedTimeRangeDeletionInput';

type AutomationPreparation = ReturnType<TimeOperationDependencies['prepareAutomationTimeOperation']>;
type ClipSatellitePreparation = ReturnType<typeof prepareClipSatelliteStateRestore>;

export type PreparedHandle = {
    name: string;
    hasChanges: boolean;
    apply: () => boolean;
    revert: () => boolean;
    restoreApplied: () => boolean;
};

type LocalTransactionPhase = 'prepared' | 'publishing' | 'applied' | 'closed';

type TrackHandleInput = {
    capturedState: TrackState;
    nextState: TrackState;
};

type HandlePhaseState = {
    phase: LocalTransactionPhase;
};

class UnrecoveredSelectedTimeRangeDeletionError extends Error {
    readonly originalFailure: unknown;
    readonly compensationFailures: readonly unknown[];

    constructor(originalFailure: unknown, compensationFailures: readonly unknown[]) {
        super('Selected time range deletion left unrecovered partial state', {
            cause: new AggregateError(
                [originalFailure, ...compensationFailures],
                'Selected time range publication and compensation both failed'
            ),
        });
        this.name = 'UnrecoveredSelectedTimeRangeDeletionError';
        this.originalFailure = originalFailure;
        this.compensationFailures = compensationFailures;
    }
}

/**
 * A prepared batch of track states may be published through a scoped store
 * transaction, which can hand back a value-equal object under a new reference
 * after settling and reconciling the pending write. The store also omits
 * undefined-valued optional fields, so a prepared state may carry an explicit
 * `undefined` where the published state has no key at all. Compare the project
 * values both forms denote so the phase machine still refuses any real
 * divergence without depending on object identity or optional-key encoding.
 */
function withoutUndefinedObjectKeys(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(withoutUndefinedObjectKeys);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const normalized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
            normalized[key] = withoutUndefinedObjectKeys(entry);
        }
    }
    return normalized;
}

function trackStateProjectValuesEqual(actual: TrackState | null, expected: TrackState | null): boolean {
    return valuesEqual(withoutUndefinedObjectKeys(actual), withoutUndefinedObjectKeys(expected));
}

function compensateExact(expectedState: TrackState, restoredState: TrackState): unknown[] {
    const failures: unknown[] = [];
    if (!trackStateProjectValuesEqual(getTrackState(), expectedState)) {
        failures.push(new Error('Arrangement compensation found an unexpected track state'));
        return failures;
    }
    try {
        setTrackState(restoredState);
    } catch (error) {
        failures.push(error);
        return failures;
    }
    if (!trackStateProjectValuesEqual(getTrackState(), restoredState)) {
        failures.push(new Error('Arrangement compensation did not restore the captured track state'));
    }
    return failures;
}

function applyLocalHandle(input: TrackHandleInput, state: HandlePhaseState): boolean {
    if (state.phase === 'publishing') {
        return false;
    }
    if (state.phase !== 'prepared') {
        state.phase = 'closed';
        return false;
    }
    if (!trackStateProjectValuesEqual(getTrackState(), input.capturedState)) {
        state.phase = 'closed';
        return false;
    }

    state.phase = 'publishing';
    try {
        setTrackState(input.nextState);
    } catch (error) {
        const publishedState = getTrackState();
        if (trackStateProjectValuesEqual(publishedState, input.nextState)) {
            const compensationFailures = compensateExact(input.nextState, input.capturedState);
            state.phase = 'closed';
            if (compensationFailures.length > 0) {
                throw new UnrecoveredSelectedTimeRangeDeletionError(error, compensationFailures);
            }
            throw error;
        }
        state.phase = 'closed';
        if (!trackStateProjectValuesEqual(publishedState, input.capturedState)) {
            throw new UnrecoveredSelectedTimeRangeDeletionError(error, [
                new Error('Arrangement cannot safely compensate an unexpected published track state'),
            ]);
        }
        throw error;
    }

    const publishedState = getTrackState();
    if (!trackStateProjectValuesEqual(publishedState, input.nextState)) {
        if (trackStateProjectValuesEqual(publishedState, input.capturedState)) {
            state.phase = 'closed';
            return false;
        }
        state.phase = 'closed';
        throw new UnrecoveredSelectedTimeRangeDeletionError(
            new Error('Arrangement did not publish the prepared track state'),
            [new Error('Arrangement cannot safely compensate an unexpected published track state')]
        );
    }
    state.phase = 'applied';
    return true;
}

function revertLocalHandle(input: TrackHandleInput, state: HandlePhaseState): boolean {
    if (state.phase === 'publishing') {
        return false;
    }
    if (state.phase !== 'applied') {
        state.phase = 'closed';
        return false;
    }
    if (!trackStateProjectValuesEqual(getTrackState(), input.nextState)) {
        state.phase = 'closed';
        return false;
    }

    state.phase = 'publishing';
    try {
        setTrackState(input.capturedState);
    } catch (error) {
        const restoredState = getTrackState();
        if (trackStateProjectValuesEqual(restoredState, input.capturedState)) {
            const compensationFailures = compensateExact(input.capturedState, input.nextState);
            if (compensationFailures.length > 0) {
                state.phase = 'closed';
                throw new UnrecoveredSelectedTimeRangeDeletionError(error, compensationFailures);
            }
            state.phase = 'applied';
            throw error;
        }
        if (trackStateProjectValuesEqual(restoredState, input.nextState)) {
            state.phase = 'applied';
            throw error;
        }
        state.phase = 'closed';
        throw new UnrecoveredSelectedTimeRangeDeletionError(error, [
            new Error('Arrangement undo found an unexpected published track state'),
        ]);
    }
    const restoredState = getTrackState();
    if (trackStateProjectValuesEqual(restoredState, input.capturedState)) {
        state.phase = 'closed';
        return true;
    }
    if (trackStateProjectValuesEqual(restoredState, input.nextState)) {
        state.phase = 'applied';
        return false;
    }
    state.phase = 'closed';
    throw new UnrecoveredSelectedTimeRangeDeletionError(
        new Error('Arrangement undo did not restore the captured track state'),
        [new Error('Arrangement undo cannot safely compensate an unexpected track state')]
    );
}

function restoreAppliedLocalHandle(input: TrackHandleInput, state: HandlePhaseState): boolean {
    if (!trackStateProjectValuesEqual(getTrackState(), input.capturedState)) {
        return false;
    }
    try {
        setTrackState(input.nextState);
    } catch (error) {
        if (trackStateProjectValuesEqual(getTrackState(), input.nextState)) {
            state.phase = 'applied';
        }
        throw error;
    }
    if (!trackStateProjectValuesEqual(getTrackState(), input.nextState)) {
        return false;
    }
    state.phase = 'applied';
    return true;
}

function createLocalHandle(input: TrackHandleInput): PreparedHandle {
    const hasChanges = !trackStateProjectValuesEqual(input.capturedState, input.nextState);
    const state: HandlePhaseState = {
        phase: hasChanges ? 'prepared' : 'closed',
    };
    return {
        name: 'Arrangement',
        hasChanges,
        apply: () => applyLocalHandle(input, state),
        revert: () => revertLocalHandle(input, state),
        restoreApplied: () => restoreAppliedLocalHandle(input, state),
    };
}

function asMidiHandle(preparation: MidiPreparation): PreparedHandle {
    return {
        name: 'MIDI',
        hasChanges: preparation.hasChanges,
        apply: preparation.apply,
        revert: preparation.revert,
        restoreApplied: () => false,
    };
}

function asOwnerHandle(name: string, preparation: AutomationPreparation | ClipSatellitePreparation): PreparedHandle {
    return {
        name,
        hasChanges: preparation.hasChanges,
        apply: preparation.apply,
        revert: preparation.revert,
        restoreApplied: () => false,
    };
}

function cloneOwnerInversePlan(preparation: {
    hasChanges: boolean;
    inversePlan: Record<string, unknown> | null;
}): Record<string, unknown> | null | false {
    if (!preparation.hasChanges) {
        return preparation.inversePlan === null ? null : false;
    }
    if (preparation.inversePlan === null) {
        return false;
    }
    const cloned = timeOperationStateCodec.cloneJsonPlan(preparation.inversePlan);
    if (cloned) {
        return cloned;
    }
    return timeOperationStateCodec.encodeOpaqueJsonPlan(preparation.inversePlan) ?? false;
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
            if (error instanceof UnrecoveredSelectedTimeRangeDeletionError) {
                failures.push(error.originalFailure, ...error.compensationFailures);
            } else {
                failures.push(error);
            }
        }
    }
    return failures;
}

function publishHandles(
    handles: readonly PreparedHandle[],
    removedClipIds: readonly string[],
    reKeyedTakeLanes: readonly TakeReKeyLaneTransition[]
): boolean {
    return batchStoreUpdates(() => {
        const applied: PreparedHandle[] = [];
        for (const handle of handles) {
            let appliedSuccessfully: boolean;
            try {
                appliedSuccessfully = handle.apply();
            } catch (error) {
                const crossHandleFailures = compensateAppliedHandles(applied);
                if (error instanceof UnrecoveredSelectedTimeRangeDeletionError) {
                    if (crossHandleFailures.length === 0) {
                        throw error;
                    }
                    throw new UnrecoveredSelectedTimeRangeDeletionError(error.originalFailure, [
                        ...error.compensationFailures,
                        ...crossHandleFailures,
                    ]);
                }
                if (crossHandleFailures.length > 0) {
                    throw new UnrecoveredSelectedTimeRangeDeletionError(error, crossHandleFailures);
                }
                throw error;
            }
            if (!appliedSuccessfully) {
                const failure = new Error(`${handle.name} publication returned false`);
                const compensationFailures = compensateAppliedHandles(applied);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredSelectedTimeRangeDeletionError(failure, compensationFailures);
                }
                return false;
            }
            applied.push(handle);
        }

        // Undoable satellites (clip-scoped automation lanes, gain envelopes,
        // warp states) were retired by the handles above; this sweep clears the
        // rest of the per-clip records — clipboard entries and the ephemeral
        // drag-preview and active-recording refs, none of which participate in
        // undo. Every removal is a no-op for an id already dropped.
        removeClipSatelliteData(removedClipIds);
        // Take-lane state is keyed by clip id too (#4520): a take whose clip the
        // range fully removed is a comp no resolver can play, and its orphan
        // region keeps advancing the comp cursor over the freed span. Takes
        // whose clips survive trimmed or split follow those fragments instead
        // of retiring (#4841) — the other half of the same sweep.
        removeTakesForClips(removedClipIds);
        applyTakeReKeyTransitions(reKeyedTakeLanes);
        return true;
    });
}

function compensateRestoredHandles(restored: readonly PreparedHandle[]): unknown[] {
    const failures: unknown[] = [];
    for (let index = restored.length - 1; index >= 0; index--) {
        const handle = restored[index];
        if (!handle) {
            continue;
        }
        try {
            if (!handle.restoreApplied()) {
                failures.push(new Error(`${handle.name} undo compensation returned false`));
            }
        } catch (error) {
            failures.push(error);
        }
    }
    return failures;
}

function undoAppliedHandles(handles: readonly PreparedHandle[]): boolean {
    return batchStoreUpdates(() => {
        const restored: PreparedHandle[] = [];
        for (let index = handles.length - 1; index >= 0; index--) {
            const handle = handles[index];
            if (!handle) {
                continue;
            }
            let restoredSuccessfully: boolean;
            try {
                restoredSuccessfully = handle.revert();
            } catch (error) {
                const crossHandleFailures = compensateRestoredHandles(restored);
                if (error instanceof UnrecoveredSelectedTimeRangeDeletionError) {
                    if (crossHandleFailures.length === 0) {
                        throw error;
                    }
                    throw new UnrecoveredSelectedTimeRangeDeletionError(error.originalFailure, [
                        ...error.compensationFailures,
                        ...crossHandleFailures,
                    ]);
                }
                if (crossHandleFailures.length > 0) {
                    throw new UnrecoveredSelectedTimeRangeDeletionError(error, crossHandleFailures);
                }
                throw error;
            }
            if (!restoredSuccessfully) {
                const failure = new Error(`${handle.name} undo returned false`);
                const compensationFailures = compensateRestoredHandles(restored);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredSelectedTimeRangeDeletionError(failure, compensationFailures);
                }
                throw failure;
            }
            restored.push(handle);
        }
        return true;
    });
}

function createCombinedInversePlan(input: {
    expectedTrackState: TrackState;
    replacementTrackState: TrackState;
    midiPreparation: MidiPreparation;
    automationPreparation: AutomationPreparation;
    clipSatellitePreparation: { hasChanges: boolean; inversePlan: Record<string, unknown> | null };
    takeLanes: Record<string, unknown> | null;
}): Record<string, unknown> | null {
    const expectedTrackState = timeOperationStateCodec.encodeTrackState(input.expectedTrackState);
    const replacementTrackState = timeOperationStateCodec.encodeTrackState(input.replacementTrackState);
    if (!expectedTrackState || !replacementTrackState) {
        return null;
    }

    const midi = cloneOwnerInversePlan(input.midiPreparation);
    const automation = cloneOwnerInversePlan(input.automationPreparation);
    const clipSatellites = cloneOwnerInversePlan(input.clipSatellitePreparation);
    if (midi === false || automation === false || clipSatellites === false) {
        return null;
    }

    return {
        version: 1,
        scope: 'selected-range',
        local: {
            version: 1,
            expected: {
                trackState: expectedTrackState,
                markerState: null,
            },
            replacement: {
                trackState: replacementTrackState,
                markerState: null,
            },
        },
        automation,
        midi,
        timelineMap: null,
        clipSatellites,
        takeLanes: input.takeLanes,
    };
}

export const selectedTimeRangeDeletionHandles = {
    createLocalHandle,
    asMidiHandle,
    asOwnerHandle,
    compensateAppliedHandles,
    publishHandles,
    undoAppliedHandles,
    createCombinedInversePlan,
};
