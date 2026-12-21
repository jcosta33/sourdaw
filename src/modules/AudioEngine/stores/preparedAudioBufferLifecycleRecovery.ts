import {
    hasProjectReservation,
    type PreparedAudioBufferLifecycleState,
    type PreparedPcmPublicationAuthority,
} from './preparedAudioBufferLifecycleState';

import {
    readDurableAudioBufferRevision,
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    finalizedOwner,
    isValidPreparedAudioBufferPair,
    preparedAudioRecoveryKey,
    readPreparedAudioRecoveryMetadata,
    readPreparedAudioRecoveryRecord,
    type PreparedAudioBufferRecoveryMetadata,
    type PreparedAudioBufferRecoveryRecord,
} from './preparedAudioBufferOwnership';

import {
    abortPreparedTransaction,
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

import {
    isProjectDurabilityWitnessCurrent,
    type ProjectDurabilityWitness,
    type ProjectReservations,
} from './preparedAudioBufferLifecycleReservations';

export function stagePreparedRecovery(
    recoveryStore: IDBObjectStore,
    id: string,
    revision: string,
    operation: PreparedAudioBufferRecoveryMetadata['operation'],
    data: PreparedSerializedAudioBuffer,
    metadata: PreparedAudioBufferMetadata
): void {
    recoveryStore.put(
        {
            data,
            id,
            metadata,
            operation,
            revision,
            schemaVersion: 1,
            stagedAtMs: Date.now(),
        } satisfies PreparedAudioBufferRecoveryRecord,
        id
    );
}

export async function restorePreparedRecoveryInTransaction(
    bufferStore: IDBObjectStore,
    metadataStore: IDBObjectStore,
    recoveryStore: IDBObjectStore,
    id: string,
    revision: string,
    publicationAuthority: PreparedPcmPublicationAuthority
): Promise<boolean> {
    const [recoveryValue, currentData, currentMetadata] = await Promise.all([
        awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
        awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
        awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
    ]);
    const recovery = readPreparedAudioRecoveryRecord(recoveryValue);
    if (
        recovery?.id !== id ||
        recovery.revision !== revision ||
        currentData !== undefined ||
        currentMetadata !== undefined
    ) {
        return false;
    }
    const owner = readPreparedOwner(recovery.metadata);
    if (owner === null || owner === 'invalid' || !publicationAuthority.acceptsRead(owner.persistenceRevision)) {
        return false;
    }
    bufferStore.put(recovery.data, id);
    metadataStore.put(
        { ...recovery.metadata, preparedOwner: finalizedOwner(owner) } satisfies PreparedAudioBufferMetadata,
        id
    );
    recoveryStore.delete(id);
    return true;
}

export async function restorePreparedRecoveryIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    revision: string,
    publicationAuthority = state.host.capturePcmPublicationAuthority(id)
): Promise<boolean> {
    const database = await state.host.openDatabase();
    const transaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readwrite'
    );
    const tracked = state.transactions.track(id, 'reconciliation', transaction);
    try {
        const restored = await restorePreparedRecoveryInTransaction(
            transaction.objectStore(state.host.bufferStoreName),
            transaction.objectStore(state.host.metadataStoreName),
            transaction.objectStore(state.host.recoveryStoreName),
            id,
            revision,
            publicationAuthority
        );
        await awaitPreparedTransaction(transaction);
        return restored;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function deletePreparedRecoveryIfExact(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    revision: string,
    persistenceRevision: string
): Promise<'deleted' | 'failed' | 'superseded'> {
    const admittedReservationEpoch = state.projectReservationEpochById.get(id);
    const database = await state.host.openDatabase();
    if (hasProjectReservation(state, id)) {
        return 'failed';
    }
    const transaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readwrite'
    );
    const tracked = state.transactions.track(id, 'recovery-cleanup', transaction);
    try {
        const bufferStore = transaction.objectStore(state.host.bufferStoreName);
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
        const [recoveryValue, currentData, currentMetadata] = await Promise.all([
            awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
            awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
            awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
        ]);
        const recovery = readPreparedAudioRecoveryRecord(recoveryValue);
        let deletedFinalRecovery: PreparedAudioBufferRecoveryRecord | undefined;
        let result: 'deleted' | 'failed' | 'superseded' = 'failed';
        if (recovery?.id === id && recovery.revision === revision) {
            if (currentData === undefined && currentMetadata === undefined) {
                recoveryStore.delete(id);
                deletedFinalRecovery = recovery;
                result = 'deleted';
            } else if (
                currentData !== undefined &&
                currentMetadata !== undefined &&
                ((state.host.isValidSerializedBuffer(currentData) &&
                    Number.isFinite(currentMetadata.lastAccessed) &&
                    currentMetadata.sizeInBytes === currentData.sizeInBytes) ||
                    readDurableAudioBufferRevision(currentData, currentMetadata) !== null)
            ) {
                const currentOwner = readPreparedOwner(currentMetadata);
                if (currentOwner === null) {
                    recoveryStore.delete(id);
                    result = 'deleted';
                } else if (currentOwner !== 'invalid' && currentOwner.persistenceRevision !== persistenceRevision) {
                    recoveryStore.delete(id);
                    result = 'superseded';
                }
            }
        }
        await awaitPreparedTransaction(transaction);
        if (
            result === 'deleted' &&
            deletedFinalRecovery !== undefined &&
            (hasProjectReservation(state, id) || state.projectReservationEpochById.get(id) !== admittedReservationEpoch)
        ) {
            const reconciliation = database.transaction(state.host.recoveryStoreName, 'readwrite');
            const reconciliationStore = reconciliation.objectStore(state.host.recoveryStoreName);
            const currentRecovery = await awaitPreparedRequest(reconciliationStore.get(id) as IDBRequest<unknown>);
            if (currentRecovery === undefined) {
                reconciliationStore.put(deletedFinalRecovery, id);
            }
            await awaitPreparedTransaction(reconciliation);
            return 'failed';
        }
        return result;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export async function recoverProjectReservations(
    state: PreparedAudioBufferLifecycleState,
    ids: readonly string[],
    reservations?: ProjectReservations
): Promise<void> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) {
        return;
    }
    if (uniqueIds.some((id) => hasProjectReservation(state, id)) && reservations?.isCurrent() !== true) {
        return;
    }
    const publicationAuthorityById = new Map(
        uniqueIds.map((id) => [id, state.host.capturePcmPublicationAuthority(id)] as const)
    );
    const database = await state.host.openDatabase();
    const presenceTransaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readonly'
    );
    const presenceStore = presenceTransaction.objectStore(state.host.recoveryStoreName);
    const presenceMetadataStore = presenceTransaction.objectStore(state.host.metadataStoreName);
    const [presenceValues, legacyPresenceValues] = await Promise.all([
        Promise.all(uniqueIds.map((id) => awaitPreparedRequest(presenceStore.get(id) as IDBRequest<unknown>))),
        Promise.all(
            uniqueIds.map((id) =>
                awaitPreparedRequest(presenceMetadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>)
            )
        ),
    ]);
    await awaitPreparedTransaction(presenceTransaction);
    const hasRecovery = uniqueIds.some((id, index) => {
        const recovery = readPreparedAudioRecoveryRecord(presenceValues[index]);
        const legacyRecovery = readPreparedAudioRecoveryMetadata(legacyPresenceValues[index]);
        return recovery?.id === id || legacyRecovery?.id === id;
    });
    if (!hasRecovery) {
        return;
    }
    const transaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readwrite'
    );
    const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
    const bufferStore = transaction.objectStore(state.host.bufferStoreName);
    const metadataStore = transaction.objectStore(state.host.metadataStoreName);
    const [recoveryValues, legacyRecoveryValues, legacyDataValues] = await Promise.all([
        Promise.all(uniqueIds.map((id) => awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>))),
        Promise.all(
            uniqueIds.map((id) =>
                awaitPreparedRequest(metadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>)
            )
        ),
        Promise.all(
            uniqueIds.map((id) =>
                awaitPreparedRequest(
                    bufferStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<
                        PreparedSerializedAudioBuffer | undefined
                    >
                )
            )
        ),
    ]);
    const recoveryById = new Map<string, string>();
    for (let index = 0; index < uniqueIds.length; index++) {
        const id = uniqueIds[index]!;
        const recovery = readPreparedAudioRecoveryRecord(recoveryValues[index]);
        if (recovery?.id === id) {
            recoveryById.set(id, recovery.revision);
            continue;
        }
        const legacyRecovery = readPreparedAudioRecoveryMetadata(legacyRecoveryValues[index]);
        const legacyData = legacyDataValues[index];
        if (
            legacyRecovery?.id === id &&
            legacyData !== undefined &&
            isValidPreparedAudioBufferPair(legacyData, legacyRecovery.metadata)
        ) {
            stagePreparedRecovery(
                recoveryStore,
                id,
                legacyRecovery.revision,
                legacyRecovery.operation,
                legacyData,
                legacyRecovery.metadata
            );
            bufferStore.delete(preparedAudioRecoveryKey(id));
            metadataStore.delete(preparedAudioRecoveryKey(id));
            recoveryById.set(id, legacyRecovery.revision);
        }
    }
    const tracked = [...recoveryById].map(([id]) => ({
        id,
        transaction: state.transactions.track(id, 'reconciliation', transaction),
    }));
    try {
        for (const [id, revision] of recoveryById) {
            await restorePreparedRecoveryInTransaction(
                bufferStore,
                metadataStore,
                recoveryStore,
                id,
                revision,
                publicationAuthorityById.get(id)!
            );
        }
        await awaitPreparedTransaction(transaction);
    } finally {
        for (const { id, transaction: trackedTransaction } of tracked) {
            state.transactions.untrack(id, trackedTransaction);
        }
    }
}

export async function captureProjectRecoveryRevisions(
    state: PreparedAudioBufferLifecycleState,
    witness: ProjectDurabilityWitness
): Promise<ReadonlyMap<string, string | null> | null> {
    if (!isProjectDurabilityWitnessCurrent(state, witness)) {
        return null;
    }
    if (witness.ids.length === 0) {
        return new Map();
    }
    const database = await state.host.openDatabase();
    if (!isProjectDurabilityWitnessCurrent(state, witness)) {
        return null;
    }
    const transaction = database.transaction(state.host.recoveryStoreName, 'readonly');
    const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
    const values = await Promise.all(
        witness.ids.map((id) => awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>))
    );
    await awaitPreparedTransaction(transaction);
    if (!isProjectDurabilityWitnessCurrent(state, witness)) {
        return null;
    }
    return new Map(
        witness.ids.map((id, index) => {
            const recovery = readPreparedAudioRecoveryRecord(values[index]);
            return [id, recovery?.id === id ? recovery.revision : null] as const;
        })
    );
}

export async function recoverCapturedProjectReservations(
    state: PreparedAudioBufferLifecycleState,
    recoveryRevisions: ReadonlyMap<string, string | null>,
    witness: ProjectDurabilityWitness,
    reservations: Pick<ProjectReservations, 'isCurrent'>
): Promise<'failed' | 'recovered' | 'superseded'> {
    if (!isProjectDurabilityWitnessCurrent(state, witness) || !reservations.isCurrent()) {
        return 'superseded';
    }
    const recoveryIds = witness.ids.filter((id) => recoveryRevisions.get(id) !== null);
    if (recoveryIds.length === 0) {
        return 'recovered';
    }
    const publicationAuthorityById = new Map(
        recoveryIds.map((id) => [id, state.host.capturePcmPublicationAuthority(id)] as const)
    );
    let tracked: Array<{ id: string; transaction: PreparedTransaction }> = [];
    try {
        const database = await state.host.openDatabase();
        if (!isProjectDurabilityWitnessCurrent(state, witness) || !reservations.isCurrent()) {
            return 'superseded';
        }
        const transaction = database.transaction(
            [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
            'readwrite'
        );
        tracked = recoveryIds.map((id) => ({
            id,
            transaction: state.transactions.track(id, 'reconciliation', transaction),
        }));
        const bufferStore = transaction.objectStore(state.host.bufferStoreName);
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
        const snapshots = await Promise.all(
            recoveryIds.map(async (id) => {
                const [data, metadata, recoveryValue] = await Promise.all([
                    awaitPreparedRequest(bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>),
                    awaitPreparedRequest(metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>),
                    awaitPreparedRequest(recoveryStore.get(id) as IDBRequest<unknown>),
                ]);
                return { data, id, metadata, recoveryValue };
            })
        );
        if (!isProjectDurabilityWitnessCurrent(state, witness) || !reservations.isCurrent()) {
            try {
                await abortPreparedTransaction(transaction);
            } catch {
                // Expected abort after a project/source reservation supersedes this recovery.
            }
            return 'superseded';
        }
        for (const snapshot of snapshots) {
            const recovery = readPreparedAudioRecoveryRecord(snapshot.recoveryValue);
            const actualRevision = recovery?.id === snapshot.id ? recovery.revision : null;
            if (actualRevision !== recoveryRevisions.get(snapshot.id)) {
                try {
                    await abortPreparedTransaction(transaction);
                } catch {
                    // The recovery source changed after admission.
                }
                return 'superseded';
            }
            if (
                snapshot.data !== undefined ||
                snapshot.metadata !== undefined ||
                recovery === null ||
                actualRevision === null
            ) {
                continue;
            }
            const owner = readPreparedOwner(recovery.metadata);
            if (
                owner === null ||
                owner === 'invalid' ||
                owner.status !== 'project-owned' ||
                requiresPromotionReconciliation(owner)
            ) {
                continue;
            }
            if (!publicationAuthorityById.get(snapshot.id)!.acceptsRead(owner.persistenceRevision)) {
                try {
                    await abortPreparedTransaction(transaction);
                } catch {
                    // A known source cannot be replaced from a mismatched recovery record.
                }
                return 'superseded';
            }
            bufferStore.put(recovery.data, snapshot.id);
            metadataStore.put(recovery.metadata, snapshot.id);
            recoveryStore.delete(snapshot.id);
        }
        await awaitPreparedTransaction(transaction);
        return isProjectDurabilityWitnessCurrent(state, witness) && reservations.isCurrent()
            ? 'recovered'
            : 'superseded';
    } catch {
        return isProjectDurabilityWitnessCurrent(state, witness) && reservations.isCurrent() ? 'failed' : 'superseded';
    } finally {
        for (const entry of tracked) {
            state.transactions.untrack(entry.id, entry.transaction);
        }
    }
}
