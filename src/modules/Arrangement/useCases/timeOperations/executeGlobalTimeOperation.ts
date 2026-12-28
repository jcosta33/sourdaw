import { batchStoreUpdates } from '#/infra/store/createStore';

import { getTrackState } from '../../repositories/track/getTrackState';
import { setTrackState } from '../../repositories/track/setTrackState';
import { markerStore } from '../../stores/markerStore';
import { removeClipSatelliteData } from '../clip/removeClipSatelliteData';
import { applyTakeReKeyTransitions } from '../comping/applyTakeReKeyTransitions';
import { captureRetiredTakeLanes } from '../comping/captureRetiredTakeLanes';
import { removeTakesForClips } from '../comping/removeTakesForClips';

import { createTakeLaneTransitionPlan } from './createTakeLaneTransitionPlan';
import { globalTimeOperationClipIdentity } from './globalTimeOperationClipIdentity';
import {
    type PreparedHandle,
    globalTimeOperationHandles,
    UnrecoveredGlobalTimeStateError,
} from './globalTimeOperationHandles';
import {
    type ClipReplayIdentity,
    type ExecuteGlobalTimeOperationInput,
    type GlobalTimeOperation,
    type GlobalTimeReplayPlan,
    type GlobalTimeResult,
    type RejectedGlobalTimeResult,
    globalTimeOperationInput,
} from './globalTimeOperationInput';
import { insertAudioSplitHelpers } from './insertAudioSplitHelpers';
import { prepareClipSatelliteStateRestore } from './prepareClipSatelliteStateRestore';
import { prepareGlobalTimeOperationState } from './prepareGlobalTimeOperationState';
import { timeOperationAlternativeOwners } from './timeOperationAlternativeOwners';
import { type TimeOperationDependencies, timeOperationDependencies } from './timeOperationDependencies';

export { UnrecoveredGlobalTimeStateError };

type GlobalTimeOperationPhase = 'execute' | 'prepare';

function rejectResult(): RejectedGlobalTimeResult {
    return {
        status: 'rejected',
        hasChanges: false,
        replayPlan: null,
        inversePlan: null,
    };
}

function runGlobalTimeOperation(
    input: ExecuteGlobalTimeOperationInput,
    phase: GlobalTimeOperationPhase
): GlobalTimeResult {
    const deps = timeOperationDependencies.read('executeGlobalTimeOperation');

    const validatedInput = globalTimeOperationInput.validateInput(input);
    if (!validatedInput) {
        return rejectResult();
    }

    const trackState = getTrackState();
    if (!trackState) {
        return rejectResult();
    }
    const owners = globalTimeOperationInput.validateOwners(trackState);
    const markerState = markerStore.value;
    if (!owners || !globalTimeOperationInput.validateMarkerState(markerState)) {
        return rejectResult();
    }
    if (!globalTimeOperationInput.hasValidComputedTimes(owners, markerState, validatedInput.operation)) {
        return rejectResult();
    }

    const ownerOperation = globalTimeOperationInput.toOwnerTimeOperation(validatedInput.operation);
    const transportPreparation = deps.prepareTimelineMapTimeOperation({
        operation: validatedInput.operation,
    });
    if (transportPreparation.status !== 'ready') {
        return rejectResult();
    }

    const existingClipIds = timeOperationAlternativeOwners.collectExistingClipIds(owners);
    const clipRequests = globalTimeOperationClipIdentity.createClipIdentityRequests(owners, validatedInput.operation);
    let clipIdentities: readonly ClipReplayIdentity[];
    let suppliedReplayPlan: GlobalTimeReplayPlan | null = null;
    if (validatedInput.suppliedReplayPlan === undefined) {
        const allocated = globalTimeOperationClipIdentity.allocateClipReplayPlan(clipRequests, existingClipIds);
        if (!allocated) {
            return rejectResult();
        }
        clipIdentities = allocated;
    } else {
        if (
            !globalTimeOperationClipIdentity.isValidSuppliedReplayPlan(
                validatedInput.suppliedReplayPlan,
                validatedInput.operation,
                clipRequests,
                existingClipIds
            )
        ) {
            return rejectResult();
        }
        suppliedReplayPlan = validatedInput.suppliedReplayPlan;
        clipIdentities = suppliedReplayPlan.clips;
    }

    const local = prepareGlobalTimeOperationState.prepareLocalState({
        trackState,
        markerState,
        owners,
        operation: validatedInput.operation,
        clipIdentities,
    });
    if (!local) {
        return rejectResult();
    }
    const clipIdentityTransition = globalTimeOperationClipIdentity.collectClipIdentityTransition(
        owners,
        validatedInput.operation,
        clipIdentities
    );
    if (
        !clipIdentityTransition ||
        !globalTimeOperationClipIdentity.clipIdentityTransitionMatchesPreparedState(
            clipIdentityTransition,
            existingClipIds,
            local.trackState
        )
    ) {
        return rejectResult();
    }
    const retiredClipIds = globalTimeOperationClipIdentity.collectRetiredClipIds(clipIdentityTransition);

    const preparedSatellites = insertAudioSplitHelpers.prepareOperationAutomationAndSatellites({
        operation: validatedInput.operation,
        ownerOperation,
        automationOwners: prepareGlobalTimeOperationState.createAutomationOwners(owners),
        splitAudioClips: local.splitAudioClips,
        clipIdentityTransition,
        prepareAutomationTimeOperation: deps.prepareAutomationTimeOperation,
    });
    if (!preparedSatellites) {
        return rejectResult();
    }
    const { automationPreparation, clipSatellitePlan } = preparedSatellites;
    const clipSatellitePreparation = prepareClipSatelliteStateRestore(clipSatellitePlan);
    if (clipSatellitePreparation.status !== 'ready') {
        return rejectResult();
    }
    const midiOwners = prepareGlobalTimeOperationState.createMidiOwners(owners);
    let midiPreparationInput: Parameters<TimeOperationDependencies['prepareMidiGlobalTimeTransaction']>[0] = {
        operation: local.midiOperation,
        owners: midiOwners,
    };
    if (suppliedReplayPlan) {
        midiPreparationInput = {
            ...midiPreparationInput,
            replayPlan: suppliedReplayPlan.midi,
        };
    }
    const midiPreparation = deps.prepareMidiGlobalTimeTransaction(midiPreparationInput);
    if (midiPreparation.status !== 'ready') {
        return rejectResult();
    }

    let replayPlan: GlobalTimeReplayPlan;
    if (suppliedReplayPlan) {
        if (midiPreparation.replayPlan !== suppliedReplayPlan.midi) {
            return rejectResult();
        }
        replayPlan = suppliedReplayPlan;
    } else {
        replayPlan = {
            version: 1,
            operation: validatedInput.operation,
            clips: local.clipIdentities,
            midi: midiPreparation.replayPlan,
        };
    }

    if (phase === 'prepare') {
        return { status: 'no-change', hasChanges: false, replayPlan, inversePlan: null };
    }

    const handles: PreparedHandle[] = [
        globalTimeOperationHandles.createLocalHandle({
            name: 'Arrangement',
            capturedState: trackState,
            nextState: local.trackState,
            read: getTrackState,
            write: setTrackState,
        }),
        globalTimeOperationHandles.createLocalHandle({
            name: 'markers',
            capturedState: markerState,
            nextState: local.markerState,
            read: () => markerStore.value,
            write: (state) => markerStore.set(state),
        }),
        globalTimeOperationHandles.asPreparedHandle('Automation', automationPreparation),
        globalTimeOperationHandles.asPreparedHandle('Transport', transportPreparation),
        globalTimeOperationHandles.asPreparedHandle('MIDI', midiPreparation),
        globalTimeOperationHandles.asPreparedHandle('Clip satellites', clipSatellitePreparation),
    ];
    const changedHandles = handles.filter((handle) => handle.hasChanges);
    if (changedHandles.length === 0) {
        return {
            status: 'no-change',
            hasChanges: false,
            replayPlan,
            inversePlan: null,
        };
    }

    // The clips a delete fully removes take their takes and comp regions with
    // them (#4520). Captured here, before any handle publishes, so the inverse
    // plan restores exactly what the sweep below retires.
    const retiredTakeLanes = captureRetiredTakeLanes(clipIdentityTransition.removedClipIds);
    // A clip the delete re-keys, splits, trims, or shifts keeps its material,
    // so its takes and comp regions follow the surviving fragments instead of
    // retiring (#4841) — the other half of the same sweep.
    const reKeyedTakeLanes = globalTimeOperationHandles.collectOperationTakeReKeyTransitions({
        operation: validatedInput.operation,
        owners,
        nextTrackState: local.trackState,
        identities: clipIdentities,
        removedClipIds: clipIdentityTransition.removedClipIds,
        splitAudioClips: local.splitAudioClips,
    });

    let clipSatelliteInversePlan: Record<string, unknown> | null = null;
    if (clipSatellitePreparation.hasChanges) {
        clipSatelliteInversePlan = {
            version: 1,
            expected: clipSatellitePlan.replacement,
            replacement: clipSatellitePlan.expected,
        };
    }

    const inversePlan = globalTimeOperationHandles.createCombinedInversePlan({
        expectedTrackState: local.trackState,
        replacementTrackState: trackState,
        expectedMarkerState: local.markerState,
        replacementMarkerState: markerState,
        automationPreparation,
        midiPreparation,
        timelineMapPreparation: transportPreparation,
        clipSatellitePreparation: {
            hasChanges: clipSatellitePreparation.hasChanges,
            inversePlan: clipSatelliteInversePlan,
        },
        takeLanes: createTakeLaneTransitionPlan(
            clipIdentityTransition.removedClipIds,
            retiredTakeLanes,
            reKeyedTakeLanes
        ),
    });
    if (!inversePlan) {
        return rejectResult();
    }

    const appliedAll = batchStoreUpdates(() => {
        const applied: PreparedHandle[] = [];
        for (const handle of changedHandles) {
            let appliedSuccessfully: boolean;
            try {
                appliedSuccessfully = handle.apply();
            } catch (error) {
                const compensationFailures = globalTimeOperationHandles.compensateAppliedHandles(applied);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredGlobalTimeStateError(error, compensationFailures);
                }
                throw error;
            }

            if (!appliedSuccessfully) {
                const failure = new Error(`${handle.name} publication returned false`);
                const compensationFailures = globalTimeOperationHandles.compensateAppliedHandles(applied);
                if (compensationFailures.length > 0) {
                    throw new UnrecoveredGlobalTimeStateError(failure, compensationFailures);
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
        removeClipSatelliteData(retiredClipIds);
        // Take-lane state is keyed by clip id too (#4520): a take whose clip
        // the span fully removed is a comp no resolver can play, and its orphan
        // region keeps advancing the comp cursor over the freed span, silencing
        // whatever clip shifts into it. Only the fully-removed ids retire — a
        // re-keyed clip's material is still in the arrangement, so those takes
        // and regions follow their clips' surviving fragments instead (#4841).
        removeTakesForClips(clipIdentityTransition.removedClipIds);
        applyTakeReKeyTransitions(reKeyedTakeLanes);
        return true;
    });

    if (!appliedAll) {
        return rejectResult();
    }
    return {
        status: 'applied',
        hasChanges: true,
        replayPlan,
        inversePlan,
    };
}

export function executeGlobalTimeOperation(input: ExecuteGlobalTimeOperationInput): GlobalTimeResult {
    return runGlobalTimeOperation(input, 'execute');
}

/** Plans the identities a time edit would mint without writing project state. */
export function prepareGlobalTimeOperationReplayPlan(operation: GlobalTimeOperation): GlobalTimeReplayPlan | null {
    return runGlobalTimeOperation({ operation }, 'prepare').replayPlan;
}
