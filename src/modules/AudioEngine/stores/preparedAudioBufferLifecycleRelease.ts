import { readDurableOwner } from './preparedAudioBufferLifecyclePersistence';
import { rollbackPromotionIfExact } from './preparedAudioBufferLifecyclePromotion';
import { deletePreparedRecoveryIfExact, restorePreparedRecoveryIfExact } from './preparedAudioBufferLifecycleRecovery';
import { beginPreparedRelease } from './preparedAudioBufferLifecycleReleaseAdmission';
import {
    releaseFailure,
    writePreparedReleasePrimaryPhase,
    type PreparedReleaseOperation,
    type PreparedReleaseProgress,
    type PreparedReleaseReconciliationStep,
    type PreparedReleaseResult,
} from './preparedAudioBufferLifecycleReleasePhase';
import {
    PreparedAudioStoragePhaseUnavailableError,
    captureMutationSequence,
    evictPreparedRuntimeIfOwned,
    failureReason,
    finishDiscardAttempt,
    finishMutationSettlement,
    finishPromotionSettlement,
    isDiscardSuperseded,
    isMutationSequenceCurrent,
    isPromotionCurrent,
    isRuntimeSlotAvailable,
    waitForLaterMutationSettlements,
    type PreparedAudioBufferLifecycleState,
    type RunPreparedAudioStoragePhase,
} from './preparedAudioBufferLifecycleState';

export type ReleasePreparedAudioBufferInput = {
    disposition: 'discard' | 'project-owned';
    id: string;
    leaseId: string;
};

export async function release(
    state: PreparedAudioBufferLifecycleState,
    input: ReleasePreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
): Promise<PreparedReleaseResult> {
    const progress: PreparedReleaseProgress = {
        runStoragePhase,
        admittedPersistenceRevisions: new Set(),
        discardCommitted: false,
        discardRecoveryAttempted: false,
        promotionCommitted: false,
    };
    try {
        const start = beginPreparedRelease(state, input, progress);
        if (start.kind === 'failed') {
            return start.result;
        }
        const operation = start.operation;
        const primary = await runStoragePhase(() => writePreparedReleasePrimaryPhase(operation));
        if (!('kind' in primary)) {
            return primary;
        }
        return await reconcilePreparedRelease(operation, runStoragePhase);
    } catch (error) {
        return handlePreparedReleaseFailure(state, input, progress, error);
    } finally {
        finishPreparedRelease(state, input, progress);
    }
}

async function reconcilePreparedRelease(
    operation: PreparedReleaseOperation,
    runStoragePhase: RunPreparedAudioStoragePhase
): Promise<PreparedReleaseResult> {
    const { state, id, generation, mutationSettlement } = operation;
    await state.persistenceAttempts.waitForSuperseding(id, generation);
    await waitForLaterMutationSettlements(state, id, mutationSettlement.sequence);
    for (;;) {
        const sequenceWitness = captureMutationSequence(state, id);
        const step = await runStoragePhase(() => reconcilePreparedReleasePhase(operation, sequenceWitness));
        if (step === 'retry') {
            await waitForLaterMutationSettlements(state, id, mutationSettlement.sequence);
            continue;
        }
        if (operation.disposition === 'discard' && step === 'deleted') {
            evictPreparedRuntimeIfOwned(state, id, operation.leaseId, operation.admittedRuntimeToken);
            return { status: 'released', disposition: 'discarded' };
        }
        if (operation.disposition === 'discard') {
            return releaseFailure('Prepared audio discard was superseded.');
        }
        return releaseFailure('Prepared audio promotion was superseded.');
    }
}

async function reconcilePreparedReleasePhase(
    operation: PreparedReleaseOperation,
    sequenceWitness: number
): Promise<PreparedReleaseReconciliationStep> {
    const { state, disposition, id, leaseId, recoveryRevision, progress } = operation;
    if (disposition === 'project-owned' && progress.promotionCommitted) {
        await rollbackPromotionIfExact(state, id, leaseId, operation.promotionRevision);
        if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
            return 'retry';
        }
        return 'other';
    }
    if (disposition === 'discard' && progress.discardCommitted && progress.discardedPersistenceRevision !== undefined) {
        const cleanup = await deletePreparedRecoveryIfExact(
            state,
            id,
            recoveryRevision,
            progress.discardedPersistenceRevision
        );
        if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
            return 'retry';
        }
        if (cleanup === 'deleted') {
            return 'deleted';
        }
        return 'other';
    }
    await readDurableOwner(state, id);
    if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
        return 'retry';
    }
    return 'other';
}

async function handlePreparedReleaseFailure(
    state: PreparedAudioBufferLifecycleState,
    input: ReleasePreparedAudioBufferInput,
    progress: PreparedReleaseProgress,
    error: unknown
): Promise<PreparedReleaseResult> {
    const { disposition, id, leaseId } = input;
    if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
        throw error.cause;
    }
    if (isDiscardReleaseFailureSuperseded(state, input, progress)) {
        if (progress.discardCommitted && !progress.discardRecoveryAttempted) {
            const recoveryFailure = await restorePreparedReleaseRecoveryForFailure(state, id, progress);
            if (recoveryFailure !== undefined) {
                return recoveryFailure;
            }
        }
        return releaseFailure('Prepared audio buffer ID is reserved by the project.');
    }
    if (isPromotionReleaseFailureSuperseded(state, input, progress)) {
        if (progress.promotionCommitted) {
            await rollbackPreparedReleasePromotionForFailure(state, id, leaseId, progress);
        }
        return releaseFailure('Prepared audio promotion was superseded.');
    }
    if (disposition === 'project-owned' && !isRuntimeSlotAvailable(state, id, leaseId)) {
        return releaseFailure('Prepared audio buffer ID is already occupied.');
    }
    return releaseFailure(failureReason(error));
}

function isDiscardReleaseFailureSuperseded(
    state: PreparedAudioBufferLifecycleState,
    input: ReleasePreparedAudioBufferInput,
    progress: PreparedReleaseProgress
): boolean {
    if (input.disposition !== 'discard') {
        return false;
    }
    if (progress.admittedProjectEpoch === undefined) {
        return false;
    }
    return isDiscardSuperseded(state, input.id, progress.admittedProjectEpoch, progress.admittedReservationEpoch);
}

function isPromotionReleaseFailureSuperseded(
    state: PreparedAudioBufferLifecycleState,
    input: ReleasePreparedAudioBufferInput,
    progress: PreparedReleaseProgress
): boolean {
    if (input.disposition !== 'project-owned') {
        return false;
    }
    if (progress.admittedProjectEpoch === undefined) {
        return false;
    }
    return !isPromotionCurrent(state, input.id, input.leaseId, {
        epoch: progress.admittedProjectEpoch,
        token: progress.admittedRuntimeToken,
    });
}

async function restorePreparedReleaseRecoveryForFailure(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    progress: PreparedReleaseProgress
): Promise<PreparedReleaseResult | undefined> {
    const recoveryRevision = progress.recoveryRevision;
    if (recoveryRevision === undefined) {
        return undefined;
    }
    try {
        await progress.runStoragePhase(() => restorePreparedRecoveryIfExact(state, id, recoveryRevision));
        return undefined;
    } catch (reconciliationError) {
        return releaseFailure(failureReason(reconciliationError));
    }
}

async function rollbackPreparedReleasePromotionForFailure(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    progress: PreparedReleaseProgress
): Promise<void> {
    const promotionRevision = progress.promotionRevision;
    if (promotionRevision === undefined) {
        return;
    }
    try {
        await progress.runStoragePhase(() => rollbackPromotionIfExact(state, id, leaseId, promotionRevision));
    } catch (rollbackError) {
        void rollbackError;
        // The typed failure remains authoritative; durable recovery can retry.
    }
}

function finishPreparedRelease(
    state: PreparedAudioBufferLifecycleState,
    { disposition, id }: ReleasePreparedAudioBufferInput,
    progress: PreparedReleaseProgress
): void {
    state.transactions.untrack(id, progress.trackedTransaction);
    if (disposition === 'discard' && progress.mutationSettlement !== undefined) {
        finishDiscardAttempt(state, id);
    }
    finishPromotionSettlement(state, id, progress.promotionSettlement);
    if (progress.generation !== undefined) {
        state.host.finishDurableMutation(id, progress.generation);
    }
    finishMutationSettlement(state, id, progress.mutationSettlement);
}
