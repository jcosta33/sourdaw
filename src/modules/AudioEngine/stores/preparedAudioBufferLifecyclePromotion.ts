import {
    PreparedAudioStoragePhaseUnavailableError,
    failureReason,
    hasProjectReservation,
    isRuntimeSlotAvailable,
    publishPreparedRuntime,
    type PreparedAudioBufferLifecycleState,
    type PreparedPcmPublicationAuthority,
    type RunPreparedAudioStoragePhase,
} from './preparedAudioBufferLifecycleState';

import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import { finalizedOwner, preparedIdentityFailure, temporaryOwner } from './preparedAudioBufferOwnership';

import {
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export type ReopenPreparedAudioBufferInput = {
    context: Pick<BaseAudioContext, 'createBuffer'>;
    id: string;
    leaseId: string;
};

export async function rollbackPromotionIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    promotionRevision: string
): Promise<boolean> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readwrite');
    const tracked = state.transactions.track(id, 'reconciliation', transaction);
    let rolledBack = false;
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            metadata !== undefined &&
            owner !== 'invalid' &&
            owner?.status === 'project-owned' &&
            owner.leaseId === leaseId &&
            owner.promotionRevision === promotionRevision
        ) {
            metadataStore.put(
                {
                    ...metadata,
                    preparedOwner: temporaryOwner(owner),
                } satisfies PreparedAudioBufferMetadata,
                id
            );
            rolledBack = true;
        }
        await awaitPreparedTransaction(transaction);
        return rolledBack;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function finalizePromotionIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    leaseId: string,
    promotionRevision: string
): Promise<boolean> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(state.host.metadataStoreName, 'readwrite');
    const tracked = state.transactions.track(id, 'promotion', transaction);
    let finalized = false;
    try {
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const metadata = await awaitPreparedRequest(
            metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
        );
        const owner = readPreparedOwner(metadata);
        if (
            metadata !== undefined &&
            owner !== 'invalid' &&
            owner?.status === 'project-owned' &&
            owner.leaseId === leaseId &&
            owner.promotionRevision === promotionRevision
        ) {
            metadataStore.put(
                {
                    ...metadata,
                    preparedOwner: finalizedOwner(owner),
                } satisfies PreparedAudioBufferMetadata,
                id
            );
            finalized = true;
        }
        await awaitPreparedTransaction(transaction);
        return finalized;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function reopen(
    state: PreparedAudioBufferLifecycleState,
    { context, id, leaseId }: ReopenPreparedAudioBufferInput,
    runStoragePhase: RunPreparedAudioStoragePhase
) {
    let admittedProjectEpoch: number | undefined;
    let admittedToken: number | undefined;
    let publicationAuthority: PreparedPcmPublicationAuthority | undefined;
    let reopenToken: number | undefined;
    try {
        const invalidIdentity = preparedIdentityFailure(id, leaseId);
        if (invalidIdentity) {
            return { status: 'failed' as const, reason: invalidIdentity };
        }
        if (hasProjectReservation(state, id)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is reserved by the project.' };
        }
        if (!isRuntimeSlotAvailable(state, id, leaseId)) {
            return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
        }

        state.transactions.abort(id, 'reclamation');
        admittedToken = state.runtimeOwnerById.get(id)?.token;
        admittedProjectEpoch = state.projectEpoch;
        reopenToken = ++state.nextReopenToken;
        state.activeReopenTokenById.set(id, reopenToken);

        return await runStoragePhase(async () => {
            let trackedTransaction: PreparedTransaction | undefined;
            try {
                publicationAuthority = state.host.capturePcmPublicationAuthority(id);
                const database = await state.host.openDatabase();
                const transaction = database.transaction(
                    [state.host.bufferStoreName, state.host.metadataStoreName],
                    'readonly'
                );
                trackedTransaction = state.transactions.track(id, 'reopen', transaction);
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
                if (hasProjectReservation(state, id)) {
                    return {
                        status: 'failed' as const,
                        reason: 'Prepared audio buffer ID is reserved by the project.',
                    };
                }
                const currentOwner = state.runtimeOwnerById.get(id);
                if (
                    state.projectEpoch !== admittedProjectEpoch ||
                    currentOwner?.token !== admittedToken ||
                    state.activeReopenTokenById.get(id) !== reopenToken
                ) {
                    return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                }
                if (!data || !metadata) {
                    return { status: 'missing' as const };
                }
                let owner = readPreparedOwner(metadata);
                if (owner === 'invalid') {
                    return { status: 'failed' as const, reason: 'Prepared audio ownership metadata is invalid.' };
                }
                if (!owner || owner.leaseId !== leaseId) {
                    return { status: 'mismatched' as const };
                }
                if (!publicationAuthority.acceptsRead(owner.persistenceRevision)) {
                    return { status: 'mismatched' as const };
                }
                if (requiresPromotionReconciliation(owner)) {
                    const reconciled = await rollbackPromotionIfExact(state, id, leaseId, owner.promotionRevision);
                    if (!reconciled) {
                        return {
                            status: 'failed' as const,
                            reason: 'Prepared audio ownership reconciliation failed.',
                        };
                    }
                    owner = temporaryOwner(owner);
                }
                if (!state.host.isValidSerializedBuffer(data)) {
                    return { status: 'failed' as const, reason: 'Prepared audio PCM is invalid.' };
                }
                if (!Number.isFinite(metadata.lastAccessed) || metadata.sizeInBytes !== data.sizeInBytes) {
                    return { status: 'failed' as const, reason: 'Prepared audio metadata does not match its PCM.' };
                }
                if (hasProjectReservation(state, id)) {
                    return {
                        status: 'failed' as const,
                        reason: 'Prepared audio buffer ID is reserved by the project.',
                    };
                }
                if (!isRuntimeSlotAvailable(state, id, leaseId)) {
                    return { status: 'failed' as const, reason: 'Prepared audio buffer ID is already occupied.' };
                }
                if (
                    state.projectEpoch !== admittedProjectEpoch ||
                    state.runtimeOwnerById.get(id)?.token !== admittedToken ||
                    state.activeReopenTokenById.get(id) !== reopenToken
                ) {
                    return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                }
                const length = data.channelData[0]!.length;
                const buffer = context.createBuffer(data.numberOfChannels, length, data.sampleRate);
                for (let channel = 0; channel < data.numberOfChannels; channel++) {
                    buffer.getChannelData(channel).set(data.channelData[channel]!);
                }
                if (
                    !publishPreparedRuntime(
                        state,
                        publicationAuthority,
                        id,
                        leaseId,
                        owner.status,
                        buffer,
                        metadata.lastAccessed,
                        owner.persistenceRevision!,
                        'read'
                    )
                ) {
                    return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
                }
                return { status: 'reopened' as const, bufferId: id, ownership: owner.status };
            } finally {
                state.transactions.untrack(id, trackedTransaction);
            }
        });
    } catch (error) {
        if (error instanceof PreparedAudioStoragePhaseUnavailableError) {
            throw error.cause;
        }
        if (
            admittedProjectEpoch !== undefined &&
            (state.projectEpoch !== admittedProjectEpoch ||
                state.runtimeOwnerById.get(id)?.token !== admittedToken ||
                state.activeReopenTokenById.get(id) !== reopenToken)
        ) {
            return { status: 'failed' as const, reason: 'Prepared audio reopen was superseded.' };
        }
        return { status: 'failed' as const, reason: failureReason(error) };
    } finally {
        if (reopenToken !== undefined && state.activeReopenTokenById.get(id) === reopenToken) {
            state.activeReopenTokenById.delete(id);
        }
    }
}
