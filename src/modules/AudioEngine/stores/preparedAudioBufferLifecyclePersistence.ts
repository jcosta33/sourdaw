import {
    PreparedAudioStoragePhaseUnavailableError,
    abortRejectedPreparedTransition,
    beginMutationSettlement,
    captureMutationSequence,
    failureReason,
    finishMutationSettlement,
    hasProjectReservation,
    isMutationSequenceCurrent,
    isRuntimeSlotAvailableForPersist,
    nextToken,
    publishPreparedRuntime,
    recordActivePersistenceRevision,
    removeActivePersistenceRevision,
    waitForLaterMutationSettlements,
    waitForPromotionSettlements,
    type PreparedAudioBufferLifecycleState,
    type PreparedMutationSettlement,
    type PreparedPcmInvalidationWitness,
    type RunPreparedAudioStoragePhase,
    type RuntimeOwner,
} from './preparedAudioBufferLifecycleState';

import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    isValidPreparedAudioBufferPair,
    preparedIdentityFailure,
    serializedBuffersEqual,
} from './preparedAudioBufferOwnership';

import { type PreparedPersistenceAttempt } from './preparedAudioBufferPersistenceAttempts';

import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export type PreparedRuntimeSnapshot = {
    buffer: AudioBuffer;
    lastAccessed: number;
    owner: PreparedAudioBufferOwner;
};

export type PersistPreparedAudioBufferInput = {
    data: PreparedSerializedAudioBuffer;
    id: string;
    leaseId: string;
};

export async function readDurableOwner(
    state: PreparedAudioBufferLifecycleState,
    id: string
): Promise<PreparedAudioBufferOwner | null | 'invalid'> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readonly');
    const metadata = await awaitPreparedRequest(
        transaction.objectStore(state.host.metadataStoreName).get(id) as IDBRequest<
            PreparedAudioBufferMetadata | undefined
        >
    );
    await awaitPreparedTransaction(transaction);
    return readPreparedOwner(metadata);
}

export async function discardTemporaryLeaseIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    persistenceRevision: string
): Promise<void> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction([state.host.bufferStoreName, state.host.metadataStoreName], 'readwrite');
    const tracked = state.transactions.track(id, 'reconciliation', transaction);
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            owner !== 'invalid' &&
            owner?.status === 'temporary' &&
            owner.leaseId === leaseId &&
            owner.persistenceRevision === persistenceRevision
        ) {
            transaction.objectStore(state.host.bufferStoreName).delete(id);
            metadataStore.delete(id);
        }
        await awaitPreparedTransaction(transaction);
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function readPreparedRuntimeSnapshot(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string
): Promise<PreparedRuntimeSnapshot | undefined> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction([state.host.bufferStoreName, state.host.metadataStoreName], 'readonly');
    const [data, metadata] = await Promise.all([
        awaitPreparedRequest(
            transaction.objectStore(state.host.bufferStoreName).get(id) as IDBRequest<
                PreparedSerializedAudioBuffer | undefined
            >
        ),
        awaitPreparedRequest(
            transaction.objectStore(state.host.metadataStoreName).get(id) as IDBRequest<
                PreparedAudioBufferMetadata | undefined
            >
        ),
    ]);
    await awaitPreparedTransaction(transaction);
    if (!data || !metadata || !isValidPreparedAudioBufferPair(data, metadata)) {
        return undefined;
    }
    const owner = readPreparedOwner(metadata);
    if (owner === null || owner === 'invalid' || owner.leaseId !== leaseId) {
        return undefined;
    }
    return {
        buffer: state.host.createRuntimeBuffer(data),
        lastAccessed: metadata.lastAccessed,
        owner,
    };
}

export async function persist(
    state: PreparedAudioBufferLifecycleState,
    { data, id, leaseId }: PersistPreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
) {
    let admittedOwner: RuntimeOwner | undefined;
    let admittedProjectEpoch: number | undefined;
    let admittedReservationEpoch: number | undefined;
    let admittedToken: number | undefined;
    let attempt: PreparedPersistenceAttempt | undefined;
    let generation: number | undefined;
    let mutationSettlement: PreparedMutationSettlement | undefined;
    let activePersistenceRevision: string | undefined;
    let persistenceRevision: string | undefined;
    try {
        const invalidIdentity = preparedIdentityFailure(id, leaseId);
        if (invalidIdentity) {
            return { status: 'failed' as const, reason: invalidIdentity };
        }
        if (hasProjectReservation(state, id)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        if (!isRuntimeSlotAvailableForPersist(state, id, leaseId)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
        }

        mutationSettlement = beginMutationSettlement(state, id);
        state.transactions.abort(id, 'promotion');
        state.transactions.abort(id, 'reclamation');
        const publicationAuthority = state.host.capturePcmPublicationAuthority(id);
        admittedOwner = state.runtimeOwnerById.get(id);
        admittedToken = nextToken(state);
        if (admittedOwner?.kind === 'prepared') {
            state.runtimeOwnerById.set(id, { ...admittedOwner, reservationLeaseId: leaseId, token: admittedToken });
        } else {
            state.runtimeOwnerById.set(id, { kind: 'reservation', leaseId, token: admittedToken });
        }
        admittedProjectEpoch = state.projectEpoch;
        admittedReservationEpoch = state.projectReservationEpochById.get(id);
        generation = state.host.claimDurableMutation(id);
        attempt = state.persistenceAttempts.register(id, generation, leaseId);
        persistenceRevision = crypto.randomUUID();
        activePersistenceRevision = persistenceRevision;
        recordActivePersistenceRevision(state, id, leaseId, activePersistenceRevision);

        let committedData = data;
        let committedPersistenceRevision = persistenceRevision;
        const primary = await runStoragePhase(async () => {
            let trackedTransaction: PreparedTransaction | undefined;
            let wroteTemporaryRow = false;
            try {
                const database = await state.host.openDatabase();
                if (!state.host.isDurableMutationCurrent(id, generation!)) {
                    return { kind: 'superseded' as const };
                }
                const transaction = database.transaction(
                    [state.host.bufferStoreName, state.host.metadataStoreName],
                    'readwrite'
                );
                trackedTransaction = state.transactions.track(id, 'persistence', transaction);
                const bufferStore = transaction.objectStore(state.host.bufferStoreName);
                const metadataStore = transaction.objectStore(state.host.metadataStoreName);
                const [existingData, existingMetadata] = await Promise.all([
                    awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
                    awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
                ]);
                if (
                    state.projectEpoch !== admittedProjectEpoch ||
                    hasProjectReservation(state, id) ||
                    state.projectReservationEpochById.get(id) !== admittedReservationEpoch
                ) {
                    await abortPreparedTransaction(transaction);
                }
                const existingOwner = readPreparedOwner(existingMetadata);
                const retryingExactLease =
                    existingOwner !== 'invalid' &&
                    existingOwner?.status === 'temporary' &&
                    existingOwner.leaseId === leaseId;
                if (retryingExactLease) {
                    if (
                        existingData === undefined ||
                        existingMetadata === undefined ||
                        !isValidPreparedAudioBufferPair(existingData, existingMetadata)
                    ) {
                        await awaitPreparedTransaction(transaction);
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio PCM metadata is invalid.',
                            },
                        };
                    }
                    if (!serializedBuffersEqual(existingData, data)) {
                        await awaitPreparedTransaction(transaction);
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio retry does not match its durable PCM.',
                            },
                        };
                    }
                    const invalidationWitness: PreparedPcmInvalidationWitness =
                        existingOwner.persistenceRevision !== undefined &&
                        publicationAuthority.acceptsRead(existingOwner.persistenceRevision)
                            ? { kind: 'read', persistenceRevision: existingOwner.persistenceRevision }
                            : { kind: 'preserve' };
                    if (
                        !state.host.isDurableMutationCurrent(id, generation!) ||
                        !publicationAuthority.invalidate(invalidationWitness)
                    ) {
                        await abortRejectedPreparedTransition(transaction);
                        return { kind: 'superseded' as const };
                    }
                    committedData = existingData;
                    if (existingOwner.persistenceRevision === undefined) {
                        metadataStore.put(
                            {
                                ...existingMetadata,
                                preparedOwner: { ...existingOwner, persistenceRevision },
                            } satisfies PreparedAudioBufferMetadata,
                            id
                        );
                    } else {
                        committedPersistenceRevision = existingOwner.persistenceRevision;
                        if (activePersistenceRevision !== committedPersistenceRevision) {
                            if (activePersistenceRevision !== undefined) {
                                removeActivePersistenceRevision(state, id, leaseId, activePersistenceRevision);
                            }
                            activePersistenceRevision = committedPersistenceRevision;
                            recordActivePersistenceRevision(state, id, leaseId, activePersistenceRevision);
                        }
                    }
                    await awaitPreparedTransaction(transaction);
                } else {
                    const occupied = existingData !== undefined || existingMetadata !== undefined;
                    const replaceableActiveOwner =
                        existingOwner !== 'invalid' &&
                        existingOwner?.status === 'temporary' &&
                        (state.persistenceAttempts.isLeaseActive(id, existingOwner.leaseId) ||
                            (admittedOwner?.kind === 'prepared' &&
                                admittedOwner.status === 'temporary' &&
                                admittedOwner.leaseId === existingOwner.leaseId));
                    if (
                        !isRuntimeSlotAvailableForPersist(state, id, leaseId) ||
                        (occupied && !replaceableActiveOwner)
                    ) {
                        await awaitPreparedTransaction(transaction);
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio buffer ID is already occupied.',
                            },
                        };
                    }
                    if (
                        !state.host.isDurableMutationCurrent(id, generation!) ||
                        !publicationAuthority.invalidate({ kind: 'preserve' })
                    ) {
                        await abortRejectedPreparedTransition(transaction);
                        return { kind: 'superseded' as const };
                    }
                    bufferStore.put(data, id);
                    metadataStore.put(
                        {
                            lastAccessed: data.lastAccessed,
                            preparedOwner: {
                                schemaVersion: 1,
                                createdAtMs: Date.now(),
                                leaseId,
                                persistenceRevision,
                                status: 'temporary',
                            },
                            sizeInBytes: data.sizeInBytes,
                        } satisfies PreparedAudioBufferMetadata,
                        id
                    );
                    wroteTemporaryRow = true;
                    await awaitPreparedTransaction(transaction);
                }
                if (
                    hasProjectReservation(state, id) ||
                    state.projectReservationEpochById.get(id) !== admittedReservationEpoch
                ) {
                    if (wroteTemporaryRow) {
                        await discardTemporaryLeaseIfExact(state, id, leaseId, persistenceRevision!);
                    }
                    return {
                        kind: 'complete' as const,
                        result: {
                            status: 'failed' as const,
                            reason: 'Prepared audio buffer ID is reserved by the project.',
                        },
                    };
                }
                if (!state.host.isDurableMutationCurrent(id, generation!)) {
                    return { kind: 'reconcile' as const };
                }
                const currentOwner = state.runtimeOwnerById.get(id);
                if (
                    state.projectEpoch === admittedProjectEpoch &&
                    !hasProjectReservation(state, id) &&
                    state.projectReservationEpochById.get(id) === admittedReservationEpoch &&
                    currentOwner?.token === admittedToken &&
                    isRuntimeSlotAvailableForPersist(state, id, leaseId)
                ) {
                    if (
                        !publishPreparedRuntime(
                            state,
                            publicationAuthority,
                            id,
                            leaseId,
                            'temporary',
                            state.host.createRuntimeBuffer(committedData),
                            committedData.lastAccessed,
                            committedPersistenceRevision,
                            'commit'
                        )
                    ) {
                        return { kind: 'superseded' as const };
                    }
                }
                return {
                    kind: 'complete' as const,
                    result: { status: 'persisted' as const, bufferId: id, leaseId },
                };
            } finally {
                state.transactions.untrack(id, trackedTransaction);
            }
        });

        if (primary.kind === 'superseded') {
            return { status: 'failed' as const, reason: 'Prepared audio persistence was superseded.' };
        }
        if (primary.kind === 'complete') {
            return primary.result;
        }

        for (;;) {
            await state.persistenceAttempts.waitForSuperseding(id, generation);
            await waitForLaterMutationSettlements(state, id, mutationSettlement.sequence);
            const sequenceWitness = captureMutationSequence(state, id);
            const reconciliation = await runStoragePhase(async () => {
                if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
                    return { kind: 'retry' as const };
                }
                const owner = await readDurableOwner(state, id);
                if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
                    return { kind: 'retry' as const };
                }
                if (
                    owner === 'invalid' ||
                    owner?.leaseId !== leaseId ||
                    owner.persistenceRevision !== committedPersistenceRevision
                ) {
                    return {
                        kind: 'complete' as const,
                        result: {
                            status: 'failed' as const,
                            reason: 'Prepared audio persistence was superseded.',
                        },
                    };
                }
                if (requiresPromotionReconciliation(owner)) {
                    if ((state.activePromotionSettlementsById.get(id)?.size ?? 0) > 0) {
                        return { kind: 'wait-for-promotions' as const };
                    }
                    return {
                        kind: 'complete' as const,
                        result: {
                            status: 'failed' as const,
                            reason: 'Prepared audio ownership requires reconciliation.',
                        },
                    };
                }
                const reconciliationPublicationAuthority = state.host.capturePcmPublicationAuthority(id);
                const snapshot = await readPreparedRuntimeSnapshot(state, id, leaseId);
                if (!isMutationSequenceCurrent(state, id, sequenceWitness)) {
                    return { kind: 'retry' as const };
                }
                if (snapshot !== undefined && snapshot.owner.persistenceRevision !== committedPersistenceRevision) {
                    return {
                        kind: 'complete' as const,
                        result: {
                            status: 'failed' as const,
                            reason: 'Prepared audio persistence was superseded.',
                        },
                    };
                }
                committedPersistenceRevision = owner.persistenceRevision ?? committedPersistenceRevision;
                const currentOwner = state.runtimeOwnerById.get(id);
                if (
                    snapshot !== undefined &&
                    state.projectEpoch === admittedProjectEpoch &&
                    !hasProjectReservation(state, id) &&
                    state.projectReservationEpochById.get(id) === admittedReservationEpoch &&
                    ((currentOwner?.token === admittedToken && isRuntimeSlotAvailableForPersist(state, id, leaseId)) ||
                        (currentOwner === undefined && !state.host.hasRuntime(id)))
                ) {
                    if (
                        !publishPreparedRuntime(
                            state,
                            reconciliationPublicationAuthority,
                            id,
                            leaseId,
                            snapshot.owner.status,
                            snapshot.buffer,
                            snapshot.lastAccessed,
                            snapshot.owner.persistenceRevision ?? committedPersistenceRevision,
                            'commit'
                        )
                    ) {
                        return {
                            kind: 'complete' as const,
                            result: {
                                status: 'failed' as const,
                                reason: 'Prepared audio persistence was superseded.',
                            },
                        };
                    }
                }
                return {
                    kind: 'complete' as const,
                    result: { status: 'persisted' as const, bufferId: id, leaseId },
                };
            });
            if (reconciliation.kind === 'retry') {
                continue;
            }
            if (reconciliation.kind === 'wait-for-promotions') {
                await waitForPromotionSettlements(state, id);
                continue;
            }
            return reconciliation.result;
        }
    } catch (error) {
        if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
            throw error.cause;
        }
        if (
            admittedProjectEpoch !== undefined &&
            (hasProjectReservation(state, id) || state.projectReservationEpochById.get(id) !== admittedReservationEpoch)
        ) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        return { status: 'failed' as const, reason: failureReason(error) };
    } finally {
        if (admittedToken !== undefined) {
            const runtimeOwner = state.runtimeOwnerById.get(id);
            if (
                runtimeOwner?.kind === 'prepared' &&
                runtimeOwner.reservationLeaseId === leaseId &&
                runtimeOwner.token === admittedToken
            ) {
                state.runtimeOwnerById.set(id, {
                    kind: 'prepared',
                    leaseId: runtimeOwner.leaseId,
                    persistenceRevision: runtimeOwner.persistenceRevision,
                    status: runtimeOwner.status,
                    token: runtimeOwner.token,
                });
            } else if (
                runtimeOwner?.kind === 'reservation' &&
                runtimeOwner.leaseId === leaseId &&
                runtimeOwner.token === admittedToken
            ) {
                state.runtimeOwnerById.delete(id);
            }
        }
        if (attempt !== undefined) {
            state.persistenceAttempts.unregister(id, leaseId, attempt);
        }
        if (activePersistenceRevision !== undefined) {
            removeActivePersistenceRevision(state, id, leaseId, activePersistenceRevision);
        }
        if (generation !== undefined) {
            state.host.finishDurableMutation(id, generation);
        }
        finishMutationSettlement(state, id, mutationSettlement);
    }
}
