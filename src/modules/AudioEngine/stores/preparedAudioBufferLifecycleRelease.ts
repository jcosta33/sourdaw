import {
    PreparedAudioStoragePhaseUnavailableError,
    abortRejectedPreparedTransition,
    beginDiscardAttempt,
    beginMutationSettlement,
    beginPromotionSettlement,
    captureActivePersistenceRevisions,
    captureMutationSequence,
    evictPreparedRuntimeIfOwned,
    failureReason,
    finishDiscardAttempt,
    finishMutationSettlement,
    finishPromotionSettlement,
    hasProjectReservation,
    hasPromotionBlockingProjectReservation,
    isDiscardSuperseded,
    isMutationSequenceCurrent,
    isPromotionCurrent,
    isRuntimeSlotAvailable,
    nextToken,
    publishPreparedRuntime,
    waitForLaterMutationSettlements,
    type PreparedAudioBufferLifecycleState,
    type PreparedMutationSettlement,
    type PreparedPcmInvalidationWitness,
    type PromotionSettlement,
    type RunPreparedAudioStoragePhase,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';

import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    isValidPreparedAudioBufferPair,
    preparedIdentityFailure,
    promotedOwner,
    temporaryOwner,
} from './preparedAudioBufferOwnership';

import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

import { readDurableOwner } from './preparedAudioBufferLifecyclePersistence';

import { finalizePromotionIfExact, rollbackPromotionIfExact } from './preparedAudioBufferLifecyclePromotion';

import {
    deletePreparedRecoveryIfExact,
    restorePreparedRecoveryIfExact,
    stagePreparedRecovery,
} from './preparedAudioBufferLifecycleRecovery';

export type ReleasePreparedAudioBufferInput = {
    disposition: 'discard' | 'project-owned';
    id: string;
    leaseId: string;
};

export async function release(
    state: PreparedAudioBufferLifecycleState,
    { disposition, id, leaseId }: ReleasePreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
) {
    let admittedProjectEpoch: number | undefined;
    let admittedReservationEpoch: number | undefined;
    let admittedPreparedRuntimeOwner: Extract<RuntimeOwner, { kind: 'prepared' }> | undefined;
    let admittedRuntimeToken: number | undefined;
    let admittedPersistenceRevisions: ReadonlySet<string> = new Set();
    let generation: number | undefined;
    let mutationSettlement: PreparedMutationSettlement | undefined;
    let promotionRevision: string | undefined;
    let recoveryRevision: string | undefined;
    let promotionSettlement: PromotionSettlement | undefined;
    let discardCommitted = false;
    let discardedPersistenceRevision: string | undefined;
    let discardRecoveryAttempted = false;
    let promotionCommitted = false;
    let trackedTransaction: PreparedTransaction | undefined;
    try {
        const invalidIdentity = preparedIdentityFailure(id, leaseId);
        if (invalidIdentity) {
            return { status: 'failed' as const, reason: invalidIdentity };
        }
        if (
            (disposition === 'discard' && hasProjectReservation(state, id)) ||
            (disposition === 'project-owned' && hasPromotionBlockingProjectReservation(state, id))
        ) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        if (disposition === 'project-owned' && !isRuntimeSlotAvailable(state, id, leaseId)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
        }
        if (disposition === 'discard' && state.runtimeOwnerById.get(id)?.kind === 'ordinary') {
            return { status: 'mismatched' as const };
        }

        mutationSettlement = beginMutationSettlement(state, id);
        if (disposition === 'discard') {
            beginDiscardAttempt(state, id);
        }
        admittedProjectEpoch = state.projectEpoch;
        admittedReservationEpoch = state.projectReservationEpochById.get(id);
        const admittedRuntimeOwner = state.runtimeOwnerById.get(id);
        admittedRuntimeToken = admittedRuntimeOwner?.token;
        admittedPreparedRuntimeOwner =
            admittedRuntimeOwner?.kind === 'prepared' && admittedRuntimeOwner.leaseId === leaseId
                ? admittedRuntimeOwner
                : undefined;
        // Release claims the next durable generation before the queued persist settles. Carry only that
        // admitted lease's exact commit tokens across the handoff so its own row remains promotable.
        admittedPersistenceRevisions = captureActivePersistenceRevisions(state, id, leaseId);
        promotionRevision = crypto.randomUUID();
        recoveryRevision = crypto.randomUUID();
        promotionSettlement = disposition === 'project-owned' ? beginPromotionSettlement(state, id) : undefined;
        const publicationAuthority = state.host.capturePcmPublicationAuthority(id);
        generation = state.host.claimDurableMutation(id);
        const primary = await runStoragePhase(async () => {
            const database = await state.host.openDatabase();
            const transaction = database.transaction(
                disposition === 'discard'
                    ? [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName]
                    : [state.host.bufferStoreName, state.host.metadataStoreName],
                'readwrite'
            );
            if (disposition === 'project-owned') {
                trackedTransaction = state.transactions.track(id, 'promotion', transaction);
            } else {
                trackedTransaction = state.transactions.track(id, 'discard', transaction);
            }
            const bufferStore = transaction.objectStore(state.host.bufferStoreName);
            const metadataStore = transaction.objectStore(state.host.metadataStoreName);
            const [data, metadata] = await Promise.all([
                awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
                awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
            ]);
            if (
                disposition === 'discard' &&
                isDiscardSuperseded(state, id, admittedProjectEpoch!, admittedReservationEpoch)
            ) {
                await abortPreparedTransaction(transaction);
            }
            if (!data || !metadata) {
                await awaitPreparedTransaction(transaction);
                if (!data && !metadata) {
                    evictPreparedRuntimeIfOwned(state, id, leaseId);
                }
                return { status: 'missing' as const };
            }
            let owner = readPreparedOwner(metadata);
            if (owner === 'invalid') {
                await awaitPreparedTransaction(transaction);
                return { status: 'failed' as const, reason: 'Prepared audio ownership metadata is invalid.' };
            }
            if (!owner || owner.leaseId !== leaseId) {
                await awaitPreparedTransaction(transaction);
                return { status: 'mismatched' as const };
            }
            if (!isValidPreparedAudioBufferPair(data, metadata)) {
                await awaitPreparedTransaction(transaction);
                return { status: 'failed' as const, reason: 'Prepared audio PCM metadata is invalid.' };
            }
            if (
                disposition === 'project-owned' &&
                !isPromotionCurrent(state, id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)
            ) {
                await abortPreparedTransaction(transaction);
                return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
            }
            const acceptsCommittedPersistence =
                owner.persistenceRevision !== undefined &&
                admittedPersistenceRevisions.has(owner.persistenceRevision) &&
                publicationAuthority.isCurrent();
            if (!acceptsCommittedPersistence && !publicationAuthority.acceptsRead(owner.persistenceRevision)) {
                await awaitPreparedTransaction(transaction);
                return { status: 'mismatched' as const };
            }
            const publicationOrigin = acceptsCommittedPersistence ? 'commit' : 'read';
            const invalidationWitness: PreparedPcmInvalidationWitness = acceptsCommittedPersistence
                ? { kind: 'committed', persistenceRevision: owner.persistenceRevision }
                : { kind: 'read', persistenceRevision: owner.persistenceRevision };
            if (
                admittedPreparedRuntimeOwner !== undefined &&
                admittedPreparedRuntimeOwner.persistenceRevision !== owner.persistenceRevision
            ) {
                await awaitPreparedTransaction(transaction);
                return { status: 'mismatched' as const };
            }
            if (!state.host.isDurableMutationCurrent(id, generation!)) {
                await abortPreparedTransaction(transaction);
                return { kind: 'reconcile' as const };
            }
            if (requiresPromotionReconciliation(owner)) {
                owner = temporaryOwner(owner);
                metadataStore.put(
                    {
                        ...metadata,
                        preparedOwner: owner,
                    } satisfies PreparedAudioBufferMetadata,
                    id
                );
            }
            if (owner.status === 'temporary') {
                const runtimeOwner = state.runtimeOwnerById.get(id);
                if (runtimeOwner?.kind === 'ordinary') {
                    await awaitPreparedTransaction(transaction);
                    return { status: 'mismatched' as const };
                }
            }
            if (owner.status === 'project-owned') {
                await awaitPreparedTransaction(transaction);
                if (
                    disposition === 'project-owned' &&
                    !isPromotionCurrent(state, id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)
                ) {
                    return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
                }
                if (
                    disposition === 'project-owned' &&
                    state.runtimeOwnerById.get(id) === undefined &&
                    !state.host.hasRuntime(id)
                ) {
                    if (
                        !publishPreparedRuntime(
                            state,
                            publicationAuthority,
                            id,
                            leaseId,
                            'project-owned',
                            state.host.createRuntimeBuffer(data),
                            metadata.lastAccessed,
                            owner.persistenceRevision!,
                            publicationOrigin
                        )
                    ) {
                        return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
                    }
                }
                return { status: 'already-settled' as const, disposition: 'project-owned' as const };
            }
            if (disposition === 'project-owned') {
                if (!isRuntimeSlotAvailable(state, id, leaseId)) {
                    await abortPreparedTransaction(transaction);
                }
                const admittedRuntimeOwner = state.runtimeOwnerById.get(id);
                const reconstructedBuffer =
                    admittedRuntimeOwner === undefined && !state.host.hasRuntime(id)
                        ? state.host.createRuntimeBuffer(data)
                        : undefined;
                metadataStore.put(
                    {
                        ...metadata,
                        preparedOwner: promotedOwner(owner, promotionRevision!),
                    } satisfies PreparedAudioBufferMetadata,
                    id
                );
                await awaitPreparedTransaction(transaction);
                promotionCommitted = true;
                if (!isPromotionCurrent(state, id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)) {
                    return { kind: 'reconcile' as const };
                }
                const finalized = await finalizePromotionIfExact(state, id, leaseId, promotionRevision!);
                if (!finalized) {
                    return {
                        status: 'failed' as const,
                        reason: 'Prepared audio promotion could not be finalized.',
                    };
                }
                if (isPromotionCurrent(state, id, leaseId, admittedProjectEpoch!, admittedRuntimeToken)) {
                    const runtimeOwner = state.runtimeOwnerById.get(id);
                    if (runtimeOwner?.kind === 'prepared' && runtimeOwner.leaseId === leaseId) {
                        state.runtimeOwnerById.set(id, {
                            kind: 'prepared',
                            leaseId,
                            persistenceRevision: owner.persistenceRevision,
                            status: 'project-owned',
                            token: nextToken(state),
                        });
                    } else if (
                        runtimeOwner === undefined &&
                        reconstructedBuffer !== undefined &&
                        !state.host.hasRuntime(id)
                    ) {
                        if (
                            !publishPreparedRuntime(
                                state,
                                publicationAuthority,
                                id,
                                leaseId,
                                'project-owned',
                                reconstructedBuffer,
                                metadata.lastAccessed,
                                owner.persistenceRevision!,
                                publicationOrigin
                            )
                        ) {
                            return {
                                status: 'failed' as const,
                                reason: 'Prepared audio promotion was superseded.',
                            };
                        }
                    }
                }
                return { status: 'released' as const, disposition: 'project-owned' as const };
            }
            if (
                isDiscardSuperseded(state, id, admittedProjectEpoch!, admittedReservationEpoch) ||
                !state.host.isDurableMutationCurrent(id, generation!) ||
                !publicationAuthority.invalidate(invalidationWitness)
            ) {
                await abortRejectedPreparedTransition(transaction);
                return { status: 'failed' as const, reason: 'Prepared audio discard was superseded.' };
            }
            discardedPersistenceRevision = owner.persistenceRevision ?? crypto.randomUUID();
            const recoveryMetadata: PreparedAudioBufferMetadata =
                owner.persistenceRevision === undefined
                    ? {
                          ...metadata,
                          preparedOwner: { ...owner, persistenceRevision: discardedPersistenceRevision },
                      }
                    : metadata;
            stagePreparedRecovery(
                transaction.objectStore(state.host.recoveryStoreName),
                id,
                recoveryRevision!,
                'discard',
                data,
                recoveryMetadata
            );
            bufferStore.delete(id);
            metadataStore.delete(id);
            await awaitPreparedTransaction(transaction);
            discardCommitted = true;
            if (!state.host.isDurableMutationCurrent(id, generation!)) {
                return { kind: 'reconcile' as const };
            }
            if (isDiscardSuperseded(state, id, admittedProjectEpoch!, admittedReservationEpoch)) {
                discardRecoveryAttempted = true;
                try {
                    await restorePreparedRecoveryIfExact(state, id, recoveryRevision!);
                } catch (reconciliationError) {
                    return { status: 'failed' as const, reason: failureReason(reconciliationError) };
                }
                return {
                    status: 'failed' as const,
                    reason: 'Prepared audio buffer ID is reserved by the project.',
                };
            }
            const recoveryCleanup = await deletePreparedRecoveryIfExact(
                state,
                id,
                recoveryRevision!,
                discardedPersistenceRevision
            );
            if (
                recoveryCleanup !== 'deleted' &&
                isDiscardSuperseded(state, id, admittedProjectEpoch!, admittedReservationEpoch)
            ) {
                await restorePreparedRecoveryIfExact(state, id, recoveryRevision!);
                return {
                    status: 'failed' as const,
                    reason: 'Prepared audio buffer ID is reserved by the project.',
                };
            }
            if (recoveryCleanup === 'superseded') {
                return { status: 'failed' as const, reason: 'Prepared audio discard was superseded.' };
            }
            if (recoveryCleanup !== 'deleted') {
                return { status: 'failed' as const, reason: 'Prepared audio discard recovery cleanup failed.' };
            }
            evictPreparedRuntimeIfOwned(state, id, leaseId, admittedRuntimeToken);
            return { status: 'released' as const, disposition: 'discarded' as const };
        });
        if (!('kind' in primary)) {
            return primary;
        }

        await state.persistenceAttempts.waitForSuperseding(id, generation);
        await waitForLaterMutationSettlements(state, id, mutationSettlement.sequence);
        for (;;) {
            const sequenceWitness = captureMutationSequence(state, id);
            const current = await runStoragePhase(async () => {
                if (disposition === 'project-owned' && promotionCommitted) {
                    const rolledBack = await rollbackPromotionIfExact(state, id, leaseId, promotionRevision!);
                    return isMutationSequenceCurrent(state, id, sequenceWitness) ? rolledBack : 'retry';
                }
                if (
                    disposition === 'discard' &&
                    discardCommitted &&
                    recoveryRevision !== undefined &&
                    discardedPersistenceRevision !== undefined
                ) {
                    const cleanup = await deletePreparedRecoveryIfExact(
                        state,
                        id,
                        recoveryRevision,
                        discardedPersistenceRevision
                    );
                    return isMutationSequenceCurrent(state, id, sequenceWitness) ? cleanup : 'retry';
                }
                const owner = await readDurableOwner(state, id);
                return isMutationSequenceCurrent(state, id, sequenceWitness) ? owner : 'retry';
            });
            if (current === 'retry') {
                await waitForLaterMutationSettlements(state, id, mutationSettlement.sequence);
                continue;
            }
            if (disposition === 'discard' && current === 'deleted') {
                evictPreparedRuntimeIfOwned(state, id, leaseId, admittedRuntimeToken);
                return { status: 'released' as const, disposition: 'discarded' as const };
            }
            return {
                status: 'failed' as const,
                reason:
                    disposition === 'discard'
                        ? 'Prepared audio discard was superseded.'
                        : 'Prepared audio promotion was superseded.',
            };
        }
    } catch (error) {
        if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
            throw error.cause;
        }
        if (
            admittedProjectEpoch !== undefined &&
            disposition === 'discard' &&
            isDiscardSuperseded(state, id, admittedProjectEpoch, admittedReservationEpoch)
        ) {
            if (discardCommitted && !discardRecoveryAttempted) {
                try {
                    await runStoragePhase(() => restorePreparedRecoveryIfExact(state, id, recoveryRevision!));
                } catch (reconciliationError) {
                    return { status: 'failed' as const, reason: failureReason(reconciliationError) };
                }
            }
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        if (
            disposition === 'project-owned' &&
            admittedProjectEpoch !== undefined &&
            !isPromotionCurrent(state, id, leaseId, admittedProjectEpoch, admittedRuntimeToken)
        ) {
            if (promotionCommitted) {
                try {
                    await runStoragePhase(() => rollbackPromotionIfExact(state, id, leaseId, promotionRevision!));
                } catch {
                    // The typed failure remains authoritative; durable recovery can retry.
                }
            }
            return { status: 'failed' as const, reason: 'Prepared audio promotion was superseded.' };
        }
        if (disposition === 'project-owned' && !isRuntimeSlotAvailable(state, id, leaseId)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
        }
        return { status: 'failed' as const, reason: failureReason(error) };
    } finally {
        state.transactions.untrack(id, trackedTransaction);
        if (disposition === 'discard' && mutationSettlement !== undefined) {
            finishDiscardAttempt(state, id);
        }
        finishPromotionSettlement(state, id, promotionSettlement);
        if (generation !== undefined) {
            state.host.finishDurableMutation(id, generation);
        }
        finishMutationSettlement(state, id, mutationSettlement);
    }
}
