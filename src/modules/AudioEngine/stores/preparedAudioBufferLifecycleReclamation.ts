import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata,
    type PreparedAudioBufferOwner,
    type PreparedSerializedAudioBuffer,
} from '../transformers/audioBufferPersistenceIdentity';

import {
    deletePreparedRecoveryIfExact,
    restorePreparedRecoveryIfExact,
    stagePreparedRecovery,
} from './preparedAudioBufferLifecycleRecovery';
import {
    evictPreparedRuntimeIfOwned,
    failureReason,
    hasProjectCollectionReservation,
    type PreparedAudioBufferLifecycleState,
} from './preparedAudioBufferLifecycleState';
import {
    isValidPreparedAudioBufferPair,
    PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY,
    readPreparedAudioRecoveryRecord,
    type PreparedAudioBufferRecoveryRecord,
} from './preparedAudioBufferOwnership';
import {
    awaitPreparedRequest,
    awaitPreparedTransaction,
    type PreparedTransaction,
} from './preparedAudioBufferTransactions';

export type ReclaimPreparedAudioBufferOrphansInput = {
    createdBeforeMs: number;
    liveLeaseIds: readonly string[];
};

export type CollectPreparedAudioBufferRecoveriesInput = {
    maxSizeBytes?: number;
    staleBeforeMs?: number;
};

export function estimateStoredRecoveryBytes(value: unknown, visited = new WeakSet<object>()): number {
    const primitive = estimatePrimitiveRecoveryBytes(value);
    if (primitive !== undefined) {
        return primitive;
    }
    if (value === null || typeof value !== 'object' || visited.has(value)) {
        return 0;
    }
    visited.add(value);
    const cloneTag = Object.prototype.toString.call(value);
    const tagged = estimateTaggedRecoveryBytes(value, cloneTag, visited);
    if (tagged !== undefined) {
        return tagged;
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

function estimatePrimitiveRecoveryBytes(value: unknown): number | undefined {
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
    return undefined;
}

function estimateTaggedRecoveryBytes(value: object, cloneTag: string, visited: WeakSet<object>): number | undefined {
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
    return undefined;
}

type PreparedRecoveryCollectionEntry = {
    id: string | undefined;
    admittedReservationEpoch: number | undefined;
    key: IDBValidKey;
    protected: boolean;
    sizeInBytes: number;
    stagedAtMs: number;
    valid: boolean;
    value: unknown;
};

type PreparedRecoveryCollectionContext = {
    state: PreparedAudioBufferLifecycleState;
    transaction: IDBTransaction;
    tracked: Array<{ id: string; transaction: PreparedTransaction }>;
};

function isProtectedPreparedRecovery(state: PreparedAudioBufferLifecycleState, id: string): boolean {
    return (
        hasProjectCollectionReservation(state, id) ||
        state.activeDiscardCountById.has(id) ||
        state.persistenceAttempts.hasActiveLeases(id)
    );
}

function preparedRecoveryEntryId(key: IDBValidKey): string | undefined {
    if (typeof key !== 'string') {
        return undefined;
    }
    if (key.trim().length === 0) {
        return undefined;
    }
    return key;
}

function preparedRecoveryStagedAtMs(value: unknown): number {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return Number.NEGATIVE_INFINITY;
    }
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.stagedAtMs !== 'number') {
        return Number.NEGATIVE_INFINITY;
    }
    if (!Number.isFinite(candidate.stagedAtMs)) {
        return Number.NEGATIVE_INFINITY;
    }
    return candidate.stagedAtMs;
}

function isValidPreparedRecoveryEntry(
    id: string | undefined,
    recovery: PreparedAudioBufferRecoveryRecord | null
): boolean {
    if (id === undefined) {
        return false;
    }
    if (recovery === null) {
        return false;
    }
    return recovery.id === id;
}

function isProtectedPreparedRecoveryEntry(state: PreparedAudioBufferLifecycleState, id: string | undefined): boolean {
    return id !== undefined && isProtectedPreparedRecovery(state, id);
}

function preparedRecoveryReservationEpoch(
    state: PreparedAudioBufferLifecycleState,
    id: string | undefined
): number | undefined {
    if (id === undefined) {
        return undefined;
    }
    return state.projectReservationEpochById.get(id);
}

function buildPreparedRecoveryEntries(
    context: PreparedRecoveryCollectionContext,
    values: readonly unknown[],
    keys: readonly IDBValidKey[]
): PreparedRecoveryCollectionEntry[] {
    const { state, transaction, tracked } = context;
    const entries: PreparedRecoveryCollectionEntry[] = [];
    for (const [index, key] of keys.entries()) {
        const value = values[index];
        if (key === PREPARED_AUDIO_RECOVERY_MIGRATION_MARKER_KEY) {
            continue;
        }
        const recovery = readPreparedAudioRecoveryRecord(value);
        const id = preparedRecoveryEntryId(key);
        const stagedAtMs = preparedRecoveryStagedAtMs(value);
        const valid = isValidPreparedRecoveryEntry(id, recovery);
        if (id !== undefined) {
            tracked.push({ id, transaction: state.transactions.track(id, 'recovery-cleanup', transaction) });
        }
        entries.push({
            id,
            admittedReservationEpoch: preparedRecoveryReservationEpoch(state, id),
            key,
            protected: isProtectedPreparedRecoveryEntry(state, id),
            sizeInBytes: estimateStoredRecoveryBytes(value),
            stagedAtMs,
            valid,
            value,
        });
    }
    return entries;
}

function selectPreparedRecoveryDeletions(
    entries: readonly PreparedRecoveryCollectionEntry[],
    maxSizeBytes: number | undefined,
    staleBeforeMs: number | undefined
): Set<IDBValidKey> {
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
        let projectedBytes = entries.reduce((total, entry) => total + entry.sizeInBytes, 0) - pendingDeletionBytes;
        for (const entry of candidates) {
            if (projectedBytes <= maxSizeBytes) {
                break;
            }
            deletions.add(entry.key);
            projectedBytes -= entry.sizeInBytes;
        }
    }
    return deletions;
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
    const entries = buildPreparedRecoveryEntries({ state, transaction, tracked }, values, keys);
    let remainingBytes = entries.reduce((total, entry) => total + entry.sizeInBytes, 0);
    let deletedCount = 0;
    try {
        const deletions = selectPreparedRecoveryDeletions(entries, maxSizeBytes, staleBeforeMs);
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

type OrphanReclaimRecord = {
    admittedReservationEpoch?: number;
    id: string;
    leaseId: string;
    persistenceRevision: string;
    recoveryRevision: string;
};

type OrphanReclaimContext = {
    state: PreparedAudioBufferLifecycleState;
    transaction: IDBTransaction;
    bufferStore: IDBObjectStore;
    metadataStore: IDBObjectStore;
    recoveryStore: IDBObjectStore;
    createdBeforeMs: number;
    liveLeases: ReadonlySet<string>;
    trackedTransactions: Array<{ id: string; tracked: PreparedTransaction }>;
};

function isReclaimablePreparedOwner(
    state: PreparedAudioBufferLifecycleState,
    id: string,
    owner: PreparedAudioBufferOwner | 'invalid' | null,
    context: Pick<OrphanReclaimContext, 'createdBeforeMs' | 'liveLeases'>
): owner is PreparedAudioBufferOwner {
    if (owner === null || owner === 'invalid') {
        return false;
    }
    if (owner.status !== 'temporary' && !requiresPromotionReconciliation(owner)) {
        return false;
    }
    if (owner.createdAtMs === undefined || owner.createdAtMs >= context.createdBeforeMs) {
        return false;
    }
    if (context.liveLeases.has(owner.leaseId)) {
        return false;
    }
    if (hasProjectCollectionReservation(state, id) || state.runtimeOwnerById.has(id)) {
        return false;
    }
    return true;
}

async function stageReclaimablePreparedOrphans(
    context: OrphanReclaimContext,
    metadataRows: readonly PreparedAudioBufferMetadata[],
    keys: readonly IDBValidKey[]
): Promise<OrphanReclaimRecord[]> {
    const { state, transaction, bufferStore, metadataStore, recoveryStore, trackedTransactions } = context;
    const reclaimed: OrphanReclaimRecord[] = [];
    for (const [index, id] of keys.entries()) {
        if (typeof id !== 'string') {
            continue;
        }
        const owner = readPreparedOwner(metadataRows[index]);
        if (!isReclaimablePreparedOwner(state, id, owner, context)) {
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
        let recoveryMetadata: PreparedAudioBufferMetadata;
        if (owner.persistenceRevision === undefined) {
            recoveryMetadata = { ...metadata, preparedOwner: { ...owner, persistenceRevision } };
        } else {
            recoveryMetadata = metadata;
        }
        stagePreparedRecovery({
            recoveryStore,
            id,
            revision: recoveryRevision,
            operation: 'reclamation',
            data,
            metadata: recoveryMetadata,
        });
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
    return reclaimed;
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
        const reclaimed = await stageReclaimablePreparedOrphans(
            {
                state,
                transaction,
                bufferStore,
                metadataStore,
                recoveryStore,
                createdBeforeMs,
                liveLeases,
                trackedTransactions,
            },
            metadataRows,
            keys
        );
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
