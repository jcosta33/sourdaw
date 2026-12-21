import { readPreparedOwner } from '../transformers/audioBufferPersistenceIdentity';

import {
    beginProjectTransition,
    captureTemporaryPublications,
    createPreparedAudioBufferLifecycleState,
    evictCapturedTemporaryPublication,
    hasProjectCollectionReservation,
    hasProjectReservation,
    recordOrdinaryRuntimeMutation,
    recordRuntimeVacated,
    shouldSuppressNonLeaseRead,
    type PreparedAudioBufferLifecycleHost,
    type PreparedAudioBufferLifecycleState,
} from './preparedAudioBufferLifecycleState';
import {
    beginProjectDurabilityReservations,
    beginProjectReservations,
    captureProjectDurabilityWitness,
    hasPendingProjectDurabilitySettlements,
    isProjectDurabilityWitnessCurrent,
    recordProjectReservations,
    waitForProjectDurabilityWitness,
} from './preparedAudioBufferLifecycleReservations';
import { persist } from './preparedAudioBufferLifecyclePersistence';
import { reopen } from './preparedAudioBufferLifecyclePromotion';
import { release } from './preparedAudioBufferLifecycleRelease';
import {
    captureProjectRecoveryRevisions,
    recoverCapturedProjectReservations,
    recoverProjectReservations,
} from './preparedAudioBufferLifecycleRecovery';
import { collectRecoveries, reclaimOrphans } from './preparedAudioBufferLifecycleReclamation';

export { PreparedAudioStoragePhaseUnavailableError } from './preparedAudioBufferLifecycleState';

/**
 * Owns the prepared-PCM state machine across IndexedDB and the synchronous
 * playback cache. The host exposes ordinary cache mechanics; only this
 * coordinator may classify a prepared row or publish, promote, discard, and
 * reclaim its lease.
 */
export function createPreparedAudioBufferLifecycle(host: PreparedAudioBufferLifecycleHost) {
    const state = createPreparedAudioBufferLifecycleState(host);
    const bindState =
        <TArgs extends unknown[], TResult>(
            run: (state: PreparedAudioBufferLifecycleState, ...args: TArgs) => TResult
        ) =>
        (...args: TArgs): TResult =>
            run(state, ...args);

    return {
        beginProjectDurabilityReservations: bindState(beginProjectDurabilityReservations),
        beginProjectTransition: bindState(beginProjectTransition),
        beginProjectReservations: bindState(beginProjectReservations),
        captureProjectDurabilityWitness: bindState(captureProjectDurabilityWitness),
        captureProjectRecoveryRevisions: bindState(captureProjectRecoveryRevisions),
        captureTemporaryPublications: bindState(captureTemporaryPublications),
        collectRecoveries: bindState(collectRecoveries),
        evictCapturedTemporaryPublication: bindState(evictCapturedTemporaryPublication),
        persist: bindState(persist),
        readPreparedOwner,
        recoverCapturedProjectReservations: bindState(recoverCapturedProjectReservations),
        recoverProjectReservations: bindState(recoverProjectReservations),
        reclaimOrphans: bindState(reclaimOrphans),
        recordOrdinaryRuntimeMutation: bindState(recordOrdinaryRuntimeMutation),
        recordProjectReservations: bindState(recordProjectReservations),
        recordRuntimeVacated: bindState(recordRuntimeVacated),
        release: bindState(release),
        reopen: bindState(reopen),
        shouldSuppressNonLeaseRead: bindState(shouldSuppressNonLeaseRead),
        isProjectDurabilityWitnessCurrent: bindState(isProjectDurabilityWitnessCurrent),
        hasProjectCollectionReservation: bindState(hasProjectCollectionReservation),
        hasProjectReservation: bindState(hasProjectReservation),
        hasPendingProjectDurabilitySettlements,
        waitForProjectDurabilityWitness: bindState(waitForProjectDurabilityWitness),
    };
}
