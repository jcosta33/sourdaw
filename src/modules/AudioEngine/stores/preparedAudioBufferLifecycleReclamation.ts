import {
    evictPreparedRuntimeIfOwned,
    failureReason,
    hasProjectCollectionReservation,
    type PreparedAudioBufferLifecycleState,
} from './preparedAudioBufferLifecycleState';

import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    isValidPreparedAudioBufferPair,
    PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY,
    readPreparedAudioRecoveryRecord,
} from './preparedAudioBufferOwnership';

import {
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

import {
    deletePreparedRecoveryIfExact,
    restorePreparedRecoveryIfExact,
    stagePreparedRecovery,
} from './preparedAudioBufferLifecycleRecovery';

export type ReclaimPreparedAudioBufferOrphansInput = {
    createdBeforeMs: number;
    liveLeaseIds: readonly string[];
};

export type CollectPreparedAudioBufferRecoveriesInput = {
    maxSizeBytes?: number;
    staleBeforeMs?: number;
};

export function estimateStoredRecoveryBytes(value: unknown, visited = new WeakSet<object>()): number {
    if (value === null || value === undefined) {
        return 0;
    }
    if (typeof value === 'boolean') {
        return 1;
    }
    if (ArrayBuffer.isView(value)) {
        return Math.max(1, value.byteLength);
    }
    if (typeof value === 'number') {
        return 8;
    }
    if (typeof value === 'bigint') {
        return Math.max(8, value.toString().length * 2);
    }
    if (typeof value === 'string') {
        return value.length * 2;
    }
    if (typeof value !== 'object' || visited.has(value)) {
        return 0;
    }
    visited.add(value);
    const cloneTag = Object.prototype.toString.call(value);
    if (cloneTag === '[object ArrayBuffer]' || cloneTag === '[object SharedArrayBuffer]') {
        return Math.max(1, (value as ArrayBufferLike).byteLength);
    }
    if (cloneTag === '[object Blob]') {
        return Math.max(1, (value as Blob).size);
    }
    if (cloneTag === '[object Date]') {
        return 8;
    }
    if (cloneTag === '[object RegExp]') {
        const expression = value as RegExp;
        return Math.max(1, (expression.source.length + expression.flags.length) * 2);
    }
    if (cloneTag === '[object Map]') {
        let total = 1;
        for (const [key, entry] of value as Map<unknown, unknown>) {
            total += estimateStoredRecoveryBytes(key, visited) + estimateStoredRecoveryBytes(entry, visited);
        }
        return total;
    }
    if (cloneTag === '[object Set]') {
        let total = 1;
        for (const entry of value as Set<unknown>) {
            total += estimateStoredRecoveryBytes(entry, visited);
        }
        return total;
    }
    if (Array.isArray(value)) {
        const entries: unknown[] = value;
        return entries.reduce<number>((total, entry) => total + estimateStoredRecoveryBytes(entry, visited), 1);
    }
    return Object.entries(value).reduce(
        (total, [key, entry]) => total + key.length * 2 + estimateStoredRecoveryBytes(entry, visited),
        1
    );
}

export async function collectRecoveries(
    state: PreparedAudioBufferLifecycleState,
    { maxSizeBytes, staleBeforeMs }: CollectPreparedAudioBufferRecoveriesInput
) {
    const database = await state.host.openDatabase();
    const presenceTransaction = database.transaction(state.host.recoveryStoreName, 'readonly');
    const recoveryKeys = await awaitPreparedRequest(
        presenceTransaction.objectStore(state.host.recoveryStoreName).getAllKeys()
    );
    await awaitPreparedTransaction(presenceTransaction);
    if (recoveryKeys.length === 0) {
        return { status: 'collected' as const, count: 0, remainingBytes: 0 };
    }
    const transaction = database.transaction(state.host.recoveryStoreName, 'readwrite');
    const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
    const [values, keys] = await Promise.all([
        awaitPreparedRequest(recoveryStore.getAll() as IDBRequest<unknown[]>),
        awaitPreparedRequest(recoveryStore.getAllKeys()),
    ]);
    const tracked: Array<{ id: string; transaction: PreparedTransaction }> = [];
    const entries = keys.flatMap((key, index) => {
        const value = values[index];
        if (key === PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY) {
            return [];
        }
        const candidate =
            value !== null && typeof value === 'object' && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : undefined;
        const recovery = readPreparedAudioRecoveryRecord(value);
        const id = typeof key === 'string' && key.trim().length > 0 ? key : undefined;
        const stagedAtMs =
            typeof candidate?.stagedAtMs === 'number' && Number.isFinite(candidate.stagedAtMs)
                ? candidate.stagedAtMs
                : Number.NEGATIVE_INFINITY;
        const valid = id !== undefined && recovery !== null && recovery.id === id;
        if (id !== undefined) {
            tracked.push({ id, transaction: state.transactions.track(id, 'recovery-cleanup', transaction) });
        }
        return [
            {
                id,
                admittedReservationEpoch: id === undefined ? undefined : state.projectReservationEpochById.get(id),
                key,
                protected:
                    id !== undefined &&
                    (hasProjectCollectionReservation(state, id) ||
                        state.activeDiscardCountById.has(id) ||
                        state.persistenceAttempts.hasActiveLeases(id)),
                sizeInBytes: estimateStoredRecoveryBytes(value),
                stagedAtMs,
                valid,
                value,
            },
        ];
    });
    let remainingBytes = entries.reduce((total, entry) => total + entry.sizeInBytes, 0);
    let deletedCount = 0;
    try {
        const deletions = new Set<IDBValidKey>();
        if (staleBeforeMs !== undefined) {
            for (const entry of entries) {
                if (!entry.protected && (!entry.valid || entry.stagedAtMs < staleBeforeMs)) {
                    deletions.add(entry.key);
                }
            }
        }
        if (maxSizeBytes !== undefined) {
            const candidates = entries
                .filter((entry) => !entry.protected && !deletions.has(entry.key))
                .sort((alpha, beta) => alpha.stagedAtMs - beta.stagedAtMs);
            const pendingDeletionBytes = entries
                .filter((entry) => deletions.has(entry.key))
                .reduce((total, entry) => total + entry.sizeInBytes, 0);
            let projectedBytes = remainingBytes - pendingDeletionBytes;
            for (const entry of candidates) {
                if (projectedBytes <= maxSizeBytes) {
                    break;
                }
                deletions.add(entry.key);
                projectedBytes -= entry.sizeInBytes;
            }
        }
        for (const entry of entries) {
            if (!deletions.has(entry.key)) {
                continue;
            }
            recoveryStore.delete(entry.key);
            remainingBytes -= entry.sizeInBytes;
            deletedCount++;
        }
        await awaitPreparedTransaction(transaction);
        const atRisk = entries.filter(
            (entry) =>
                deletions.has(entry.key) &&
                entry.id !== undefined &&
                (hasProjectCollectionReservation(state, entry.id) ||
                    state.projectReservationEpochById.get(entry.id) !== entry.admittedReservationEpoch)
        );
        if (atRisk.length > 0) {
            const reconciliation = database.transaction(state.host.recoveryStoreName, 'readwrite');
            const reconciliationStore = reconciliation.objectStore(state.host.recoveryStoreName);
            for (const entry of atRisk) {
                const current = await awaitPreparedRequest(reconciliationStore.get(entry.key) as IDBRequest<unknown>);
                if (current === undefined) {
                    reconciliationStore.put(entry.value, entry.key);
                    remainingBytes += entry.sizeInBytes;
                    deletedCount--;
                } else {
                    remainingBytes += estimateStoredRecoveryBytes(current);
                }
            }
            await awaitPreparedTransaction(reconciliation);
        }
        return { status: 'collected' as const, count: deletedCount, remainingBytes };
    } finally {
        for (const { id, transaction: trackedTransaction } of tracked) {
            state.transactions.untrack(id, trackedTransaction);
        }
    }
}

export async function reclaimOrphans(
    state: PreparedAudioBufferLifecycleState,
    { createdBeforeMs, liveLeaseIds }: ReclaimPreparedAudioBufferOrphansInput
) {
    if (!Number.isFinite(createdBeforeMs)) {
        return { status: 'failed' as const, reason: 'Prepared audio orphan cutoff is invalid.' };
    }
    const liveLeases = new Set(liveLeaseIds);
    const trackedTransactions: Array<{ id: string; tracked: PreparedTransaction }> = [];
    try {
        const database = await state.host.openDatabase();
        const transaction = database.transaction(
            [state.host.bufferStoreName, state.host.metadataStoreName, state.host.recoveryStoreName],
            'readwrite'
        );
        const bufferStore = transaction.objectStore(state.host.bufferStoreName);
        const metadataStore = transaction.objectStore(state.host.metadataStoreName);
        const recoveryStore = transaction.objectStore(state.host.recoveryStoreName);
        const [metadataRows, keys] = await Promise.all([
            awaitPreparedRequest(metadataStore.getAll() as IDBRequest<PreparedAudioBufferMetadata[]>),
            awaitPreparedRequest(metadataStore.getAllKeys()),
        ]);
        const reclaimed: Array<{
            admittedReservationEpoch?: number;
            id: string;
            leaseId: string;
            persistenceRevision: string;
            recoveryRevision: string;
        }> = [];
        for (let index = 0; index < keys.length; index++) {
            const id = keys[index];
            const owner = readPreparedOwner(metadataRows[index]);
            if (
                typeof id !== 'string' ||
                owner === 'invalid' ||
                (owner?.status !== 'temporary' && !(owner !== null && requiresPromotionReconciliation(owner))) ||
                owner.createdAtMs === undefined ||
                owner.createdAtMs >= createdBeforeMs ||
                liveLeases.has(owner.leaseId) ||
                hasProjectCollectionReservation(state, id) ||
                state.runtimeOwnerById.has(id)
            ) {
                continue;
            }
            trackedTransactions.push({
                id,
                tracked: state.transactions.track(id, 'reclamation', transaction),
            });
            const data = await awaitPreparedRequest(
                bufferStore.get(id) as IDBRequest<PreparedSerializedAudioBuffer | undefined>
            );
            const metadata = metadataRows[index];
            if (!data || !metadata || !isValidPreparedAudioBufferPair(data, metadata)) {
                continue;
            }
            const recoveryRevision = crypto.randomUUID();
            const persistenceRevision = owner.persistenceRevision ?? crypto.randomUUID();
            const recoveryMetadata: PreparedAudioBufferMetadata =
                owner.persistenceRevision === undefined
                    ? { ...metadata, preparedOwner: { ...owner, persistenceRevision } }
                    : metadata;
            stagePreparedRecovery(recoveryStore, id, recoveryRevision, 'reclamation', data, recoveryMetadata);
            bufferStore.delete(id);
            metadataStore.delete(id);
            reclaimed.push({
                admittedReservationEpoch: state.projectReservationEpochById.get(id),
                id,
                leaseId: owner.leaseId,
                persistenceRevision,
                recoveryRevision,
            });
        }
        await awaitPreparedTransaction(transaction);
        let reclaimedCount = 0;
        for (const { admittedReservationEpoch, id, leaseId, persistenceRevision, recoveryRevision } of reclaimed) {
            if (
                hasProjectCollectionReservation(state, id) ||
                state.projectReservationEpochById.get(id) !== admittedReservationEpoch
            ) {
                await restorePreparedRecoveryIfExact(state, id, recoveryRevision);
                continue;
            }
            const recoveryCleanup = await deletePreparedRecoveryIfExact(
                state,
                id,
                recoveryRevision,
                persistenceRevision
            );
            if (recoveryCleanup !== 'deleted') {
                if (hasProjectCollectionReservation(state, id)) {
                    await restorePreparedRecoveryIfExact(state, id, recoveryRevision);
                }
                continue;
            }
            evictPreparedRuntimeIfOwned(state, id, leaseId);
            reclaimedCount++;
        }
        return { status: 'reclaimed' as const, count: reclaimedCount };
    } catch (error) {
        return { status: 'failed' as const, reason: failureReason(error) };
    } finally {
        for (const { id, tracked } of trackedTransactions) {
            state.transactions.untrack(id, tracked);
        }
    }
}
