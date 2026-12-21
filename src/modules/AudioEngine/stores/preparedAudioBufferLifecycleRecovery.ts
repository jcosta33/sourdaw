import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    isProjectDurabilityWitnessCurrent,
    type ProjectDurabilityWitness,
    type ProjectReservations,
} from './preparedAudioBufferLifecycleReservations';
import {
    hasProjectReservation,
    type PreparedAudioBufferLifecycleState,
    type PreparedPcmPublicationAuthority,
} from './preparedAudioBufferLifecycleState';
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

export type PreparedRecoveryStageInput = {
    recoveryStore: IDBObjectStore;
    id: string;
    revision: string;
    operation: PreparedAudioBufferRecoveryMetadata['operation'];
    data: PreparedSerializedAudioBuffer;
    metadata: PreparedAudioBufferMetadata;
};

export function stagePreparedRecovery({
    recoveryStore,
    id,
    revision,
    operation,
    data,
    metadata,
}: PreparedRecoveryStageInput): void {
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

export type PreparedRecoveryRestoreInput = {
    bufferStore: IDBObjectStore;
    metadataStore: IDBObjectStore;
    recoveryStore: IDBObjectStore;
    id: string;
    revision: string;
    publicationAuthority: PreparedPcmPublicationAuthority;
};

export async function restorePreparedRecoveryInTransaction({
    bufferStore,
    metadataStore,
    recoveryStore,
    id,
    revision,
    publicationAuthority,
}: PreparedRecoveryRestoreInput): Promise<boolean> {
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
        const restored = await restorePreparedRecoveryInTransaction({
            bufferStore: transaction.objectStore(state.host.bufferStoreName),
            metadataStore: transaction.objectStore(state.host.metadataStoreName),
            recoveryStore: transaction.objectStore(state.host.recoveryStoreName),
            id,
            revision,
            publicationAuthority,
        });
        await awaitPreparedTransaction(transaction);
        return restored;
    } finally {
        state.transactions.untrack(id, tracked);
    }
}

export { deletePreparedRecoveryIfExact } from './preparedAudioBufferLifecycleRecoveryCleanup';

type PreparedRecoveryStores = {
    bufferStore: IDBObjectStore;
    metadataStore: IDBObjectStore;
    recoveryStore: IDBObjectStore;
};

type PreparedRecoveryReadRows = {
    recoveryValues: unknown[];
    legacyRecoveryValues: unknown[];
    legacyDataValues: Array<PreparedSerializedAudioBuffer | undefined>;
};

function awaitPreparedRequests<Result>(
    ids: readonly string[],
    read: (id: string) => IDBRequest<Result>
): Promise<Result[]> {
    return Promise.all(ids.map((id) => awaitPreparedRequest(read(id))));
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
    if (!(await hasPreparedRecoveryPresence(state, database, uniqueIds))) {
        return;
    }
    await recoverPreparedReservationsInTransaction(state, database, uniqueIds, publicationAuthorityById);
}

async function hasPreparedRecoveryPresence(
    state: PreparedAudioBufferLifecycleState,
    database: IDBDatabase,
    uniqueIds: readonly string[]
): Promise<boolean> {
    const presenceTransaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readonly'
    );
    const presenceStore = presenceTransaction.objectStore(state.host.recoveryStoreName);
    const presenceMetadataStore = presenceTransaction.objectStore(state.host.metadataStoreName);
    const [presenceValues, legacyPresenceValues] = await Promise.all([
        awaitPreparedRequests(uniqueIds, (id) => presenceStore.get(id) as IDBRequest<unknown>),
        awaitPreparedRequests(
            uniqueIds,
            (id) => presenceMetadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>
        ),
    ]);
    await awaitPreparedTransaction(presenceTransaction);
    return uniqueIds.some((id, index) => {
        const recovery = readPreparedAudioRecoveryRecord(presenceValues[index]);
        const legacyRecovery = readPreparedAudioRecoveryMetadata(legacyPresenceValues[index]);
        return recovery?.id === id || legacyRecovery?.id === id;
    });
}

async function recoverPreparedReservationsInTransaction(
    state: PreparedAudioBufferLifecycleState,
    database: IDBDatabase,
    uniqueIds: readonly string[],
    publicationAuthorityById: ReadonlyMap<string, PreparedPcmPublicationAuthority>
): Promise<void> {
    const transaction = database.transaction(
        [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
        'readwrite'
    );
    const stores: PreparedRecoveryStores = {
        bufferStore: transaction.objectStore(state.host.bufferStoreName),
        metadataStore: transaction.objectStore(state.host.metadataStoreName),
        recoveryStore: transaction.objectStore(state.host.recoveryStoreName),
    };
    const [recoveryValues, legacyRecoveryValues, legacyDataValues] = await Promise.all([
        awaitPreparedRequests(uniqueIds, (id) => stores.recoveryStore.get(id) as IDBRequest<unknown>),
        awaitPreparedRequests(
            uniqueIds,
            (id) => stores.metadataStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<unknown>
        ),
        awaitPreparedRequests(
            uniqueIds,
            (id) =>
                stores.bufferStore.get(preparedAudioRecoveryKey(id)) as IDBRequest<
                    PreparedSerializedAudioBuffer | undefined
                >
        ),
    ]);
    const recoveryById = collectPreparedRecoveryRevisions(stores, uniqueIds, {
        recoveryValues,
        legacyRecoveryValues,
        legacyDataValues,
    });
    const tracked = Array.from(recoveryById.keys(), (id) => ({
        id,
        transaction: state.transactions.track(id, 'reconciliation', transaction),
    }));
    try {
        for (const [id, revision] of recoveryById) {
            const publicationAuthority = publicationAuthorityById.get(id);
            if (publicationAuthority === undefined) {
                throw new Error('Prepared audio recovery publication authority is missing.');
            }
            await restorePreparedRecoveryInTransaction({
                ...stores,
                id,
                revision,
                publicationAuthority,
            });
        }
        await awaitPreparedTransaction(transaction);
    } finally {
        for (const { id, transaction: trackedTransaction } of tracked) {
            state.transactions.untrack(id, trackedTransaction);
        }
    }
}

function collectPreparedRecoveryRevisions(
    stores: PreparedRecoveryStores,
    uniqueIds: readonly string[],
    rows: PreparedRecoveryReadRows
): Map<string, string> {
    const recoveryById = new Map<string, string>();
    for (const [index, id] of uniqueIds.entries()) {
        const recovery = readPreparedAudioRecoveryRecord(rows.recoveryValues[index]);
        if (recovery?.id === id) {
            recoveryById.set(id, recovery.revision);
            continue;
        }
        const legacyRecovery = readPreparedAudioRecoveryMetadata(rows.legacyRecoveryValues[index]);
        const legacyData = rows.legacyDataValues[index];
        if (
            legacyRecovery?.id === id &&
            legacyData !== undefined &&
            isValidPreparedAudioBufferPair(legacyData, legacyRecovery.metadata)
        ) {
            stagePreparedRecovery({
                recoveryStore: stores.recoveryStore,
                id,
                revision: legacyRecovery.revision,
                operation: legacyRecovery.operation,
                data: legacyData,
                metadata: legacyRecovery.metadata,
            });
            stores.bufferStore.delete(preparedAudioRecoveryKey(id));
            stores.metadataStore.delete(preparedAudioRecoveryKey(id));
            recoveryById.set(id, legacyRecovery.revision);
        }
    }
    return recoveryById;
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

type CapturedRecoveryRun = {
    recoveryRevisions: ReadonlyMap<string, string | null>;
    witness: ProjectDurabilityWitness;
    reservations: Pick<ProjectReservations, 'isCurrent'>;
    publicationAuthorityById: ReadonlyMap<string, PreparedPcmPublicationAuthority>;
    recoveryIds: readonly string[];
};

type CapturedRecoveryStores = PreparedRecoveryStores & {
    transaction: IDBTransaction;
};

type CapturedRecoverySnapshot = {
    data: PreparedSerializedAudioBuffer | undefined;
    id: string;
    metadata: PreparedAudioBufferMetadata | undefined;
    recoveryValue: unknown;
};

function isCapturedRecoveryCurrent(
    state: PreparedAudioBufferLifecycleState,
    witness: ProjectDurabilityWitness,
    reservations: Pick<ProjectReservations, 'isCurrent'>
): boolean {
    return isProjectDurabilityWitnessCurrent(state, witness) && reservations.isCurrent();
}

async function abortCapturedRecoveryTransaction(transaction: IDBTransaction): Promise<void> {
    try {
        await abortPreparedTransaction(transaction);
    } catch (error) {
        void error;
    }
}

export async function recoverCapturedProjectReservations(
    state: PreparedAudioBufferLifecycleState,
    recoveryRevisions: ReadonlyMap<string, string | null>,
    witness: ProjectDurabilityWitness,
    reservations: Pick<ProjectReservations, 'isCurrent'>
): Promise<'failed' | 'recovered' | 'superseded'> {
    if (!isCapturedRecoveryCurrent(state, witness, reservations)) {
        return 'superseded';
    }
    const recoveryIds = witness.ids.filter((id) => recoveryRevisions.get(id) !== null);
    if (recoveryIds.length === 0) {
        return 'recovered';
    }
    const publicationAuthorityById = new Map(
        recoveryIds.map((id) => [id, state.host.capturePcmPublicationAuthority(id)] as const)
    );
    const run: CapturedRecoveryRun = {
        recoveryRevisions,
        witness,
        reservations,
        publicationAuthorityById,
        recoveryIds,
    };
    let tracked: Array<{ id: string; transaction: PreparedTransaction }> = [];
    try {
        const database = await state.host.openDatabase();
        if (!isCapturedRecoveryCurrent(state, witness, reservations)) {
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
        const stores: CapturedRecoveryStores = {
            transaction,
            bufferStore: transaction.objectStore(state.host.bufferStoreName),
            metadataStore: transaction.objectStore(state.host.metadataStoreName),
            recoveryStore: transaction.objectStore(state.host.recoveryStoreName),
        };
        const snapshots = await readCapturedRecoverySnapshots(stores, recoveryIds);
        if (!isCapturedRecoveryCurrent(state, witness, reservations)) {
            await abortCapturedRecoveryTransaction(transaction);
            return 'superseded';
        }
        const outcome = await applyCapturedRecoverySnapshots(run, stores, snapshots);
        if (outcome !== 'continue') {
            return outcome;
        }
        await awaitPreparedTransaction(transaction);
        if (isCapturedRecoveryCurrent(state, witness, reservations)) {
            return 'recovered';
        }
        return 'superseded';
    } catch (error) {
        void error;
        if (isCapturedRecoveryCurrent(state, witness, reservations)) {
            return 'failed';
        }
        return 'superseded';
    } finally {
        for (const entry of tracked) {
            state.transactions.untrack(entry.id, entry.transaction);
        }
    }
}

async function readCapturedRecoverySnapshots(
    stores: CapturedRecoveryStores,
    recoveryIds: readonly string[]
): Promise<CapturedRecoverySnapshot[]> {
    return Promise.all(
        recoveryIds.map(async (id) => {
            const [data, metadata, recoveryValue] = await Promise.all([
                awaitPreparedRequest(
                    stores.bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
                ),
                awaitPreparedRequest(
                    stores.metadataStore.get(id) as IDBRequest<PreparedAudioBufferMetadata | undefined>
                ),
                awaitPreparedRequest(stores.recoveryStore.get(id) as IDBRequest<unknown>),
            ]);
            return { data, id, metadata, recoveryValue };
        })
    );
}

async function applyCapturedRecoverySnapshots(
    run: CapturedRecoveryRun,
    stores: CapturedRecoveryStores,
    snapshots: readonly CapturedRecoverySnapshot[]
): Promise<'continue' | 'superseded'> {
    for (const snapshot of snapshots) {
        const recovery = readPreparedAudioRecoveryRecord(snapshot.recoveryValue);
        const actualRevision = capturedRecoveryActualRevision(snapshot.id, recovery);
        if (actualRevision !== run.recoveryRevisions.get(snapshot.id)) {
            await abortCapturedRecoveryTransaction(stores.transaction);
            return 'superseded';
        }
        if (capturedRecoverySnapshotSkipped(snapshot, recovery, actualRevision)) {
            continue;
        }
        if (recovery === null) {
            continue;
        }
        const owner = readPreparedOwner(recovery.metadata);
        if (!isCapturedRecoveryOwnerApplicable(owner)) {
            continue;
        }
        const publicationAuthority = run.publicationAuthorityById.get(snapshot.id);
        if (publicationAuthority === undefined) {
            throw new Error('Prepared audio recovery publication authority is missing.');
        }
        if (!publicationAuthority.acceptsRead(owner.persistenceRevision)) {
            await abortCapturedRecoveryTransaction(stores.transaction);
            return 'superseded';
        }
        stores.bufferStore.put(recovery.data, snapshot.id);
        stores.metadataStore.put(recovery.metadata, snapshot.id);
        stores.recoveryStore.delete(snapshot.id);
    }
    return 'continue';
}

function capturedRecoveryActualRevision(
    snapshotId: string,
    recovery: PreparedAudioBufferRecoveryRecord | null
): string | null {
    if (recovery?.id !== snapshotId) {
        return null;
    }
    return recovery.revision;
}

function capturedRecoverySnapshotSkipped(
    snapshot: CapturedRecoverySnapshot,
    recovery: PreparedAudioBufferRecoveryRecord | null,
    actualRevision: string | null
): boolean {
    if (snapshot.data !== undefined) {
        return true;
    }
    if (snapshot.metadata !== undefined) {
        return true;
    }
    if (recovery === null) {
        return true;
    }
    return actualRevision === null;
}

function isCapturedRecoveryOwnerApplicable(
    owner: PreparedAudioBufferOwner | 'invalid' | null
): owner is PreparedAudioBufferOwner {
    if (owner === null || owner === 'invalid') {
        return false;
    }
    if (owner.status !== 'project-owned') {
        return false;
    }
    return !requiresPromotionReconciliation(owner);
}
