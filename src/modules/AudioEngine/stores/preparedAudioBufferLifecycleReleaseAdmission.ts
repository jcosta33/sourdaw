import {
    releaseFailure,
    type PreparedReleaseProgress,
    type PreparedReleaseStart,
    type ReleasePreparedAudioBufferInput,
} from './preparedAudioBufferLifecycleReleasePhase';
import {
    beginDiscardAttempt,
    beginMutationSettlement,
    beginPromotionSettlement,
    captureActivePersistenceRevisions,
    hasProjectReservation,
    hasPromotionBlockingProjectReservation,
    isRuntimeSlotAvailable,
    type PreparedAudioBufferLifecycleState,
    type PromotionSettlement,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';
import { preparedIdentityFailure } from './preparedAudioBufferOwnership';

function isPreparedReleaseReserved(
    state: PreparedAudioBufferLifecycleState,
    disposition: ReleasePreparedAudioBufferInput['disposition'],
    id: string
): boolean {
    if (disposition === 'discard') {
        return hasProjectReservation(state, id);
    }
    return hasPromotionBlockingProjectReservation(state, id);
}

function isProjectOwnedPreparedReleaseOccupied(
    state: PreparedAudioBufferLifecycleState,
    disposition: ReleasePreparedAudioBufferInput['disposition'],
    id: string,
    leaseId: string
): boolean {
    return disposition === 'project-owned' && !isRuntimeSlotAvailable(state, id, leaseId);
}

function isDiscardOfOrdinaryPreparedRuntime(
    state: PreparedAudioBufferLifecycleState,
    disposition: ReleasePreparedAudioBufferInput['disposition'],
    id: string
): boolean {
    return disposition === 'discard' && state.runtimeOwnerById.get(id)?.kind === 'ordinary';
}

function isAdmittedPreparedRuntimeOwner(
    runtimeOwner: RuntimeOwner | undefined,
    leaseId: string
): runtimeOwner is Extract<RuntimeOwner, { kind: 'prepared' }> {
    return runtimeOwner?.kind === 'prepared' && runtimeOwner.leaseId === leaseId;
}

export function beginPreparedRelease(
    state: PreparedAudioBufferLifecycleState,
    { disposition, id, leaseId }: ReleasePreparedAudioBufferInput,
    progress: PreparedReleaseProgress
): PreparedReleaseStart {
    const invalidIdentity = preparedIdentityFailure(id, leaseId);
    if (invalidIdentity) {
        return { kind: 'failed', result: releaseFailure(invalidIdentity) };
    }
    if (isPreparedReleaseReserved(state, disposition, id)) {
        return {
            kind: 'failed',
            result: releaseFailure('Prepared audio buffer ID is reserved by the project.'),
        };
    }
    if (isProjectOwnedPreparedReleaseOccupied(state, disposition, id, leaseId)) {
        return { kind: 'failed', result: releaseFailure('Prepared audio buffer ID is already occupied.') };
    }
    if (isDiscardOfOrdinaryPreparedRuntime(state, disposition, id)) {
        return { kind: 'failed', result: { status: 'mismatched' } };
    }

    const mutationSettlement = beginMutationSettlement(state, id);
    progress.mutationSettlement = mutationSettlement;
    if (disposition === 'discard') {
        beginDiscardAttempt(state, id);
    }
    const admittedProjectEpoch = state.projectEpoch;
    progress.admittedProjectEpoch = admittedProjectEpoch;
    const admittedReservationEpoch = state.projectReservationEpochById.get(id);
    progress.admittedReservationEpoch = admittedReservationEpoch;
    const admittedRuntimeOwner = state.runtimeOwnerById.get(id);
    const admittedRuntimeToken = admittedRuntimeOwner?.token;
    progress.admittedRuntimeToken = admittedRuntimeToken;
    let admittedPreparedRuntimeOwner: Extract<RuntimeOwner, { kind: 'prepared' }> | undefined;
    if (isAdmittedPreparedRuntimeOwner(admittedRuntimeOwner, leaseId)) {
        admittedPreparedRuntimeOwner = admittedRuntimeOwner;
    }
    progress.admittedPreparedRuntimeOwner = admittedPreparedRuntimeOwner;
    // Release claims the next durable generation before the queued persist settles. Carry only that
    // admitted lease's exact commit tokens across the handoff so its own row remains promotable.
    const admittedPersistenceRevisions = captureActivePersistenceRevisions(state, id, leaseId);
    const promotionRevision = crypto.randomUUID();
    const recoveryRevision = crypto.randomUUID();
    let promotionSettlement: PromotionSettlement | undefined;
    if (disposition === 'project-owned') {
        promotionSettlement = beginPromotionSettlement(state, id);
    }
    const publicationAuthority = state.host.capturePcmPublicationAuthority(id);
    const generation = state.host.claimDurableMutation(id);
    progress.admittedPersistenceRevisions = admittedPersistenceRevisions;
    progress.promotionRevision = promotionRevision;
    progress.recoveryRevision = recoveryRevision;
    progress.promotionSettlement = promotionSettlement;
    progress.generation = generation;
    return {
        kind: 'admitted',
        operation: {
            state,
            disposition,
            id,
            leaseId,
            admittedProjectEpoch,
            admittedReservationEpoch,
            admittedPreparedRuntimeOwner,
            admittedRuntimeToken,
            admittedPersistenceRevisions,
            generation,
            mutationSettlement,
            promotionRevision,
            recoveryRevision,
            promotionSettlement,
            publicationAuthority,
            progress,
        },
    };
}
