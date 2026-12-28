import { logger } from '#/infra/logger/appLogger';
import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import {
    CHECKPOINT_RETENTION_STORE_NAME,
    readCheckpointAudioRetention,
    readCheckpointAudioVersionKey,
} from '../models/CheckpointAudioRetention';

export type RemovalOwnershipCensus = {
    ids: ReadonlySet<string>;
    isCurrent: () => boolean;
};

export type RemoveAudioBufferFromIdbDeps<TSource> = {
    isBeingRead: (id: string) => boolean;
    whenReadsReleased: (id: string) => Promise<void>;
    withStorageLock: (operation: () => Promise<'settled' | 'being-read'>) => Promise<'settled' | 'being-read'>;
    claimPersistenceGeneration: (id: string) => number;
    isPersistenceGenerationCurrent: (id: string, generation: number) => boolean;
    releasePersistenceGeneration: (id: string, generation: number) => void;
    readDurableOwnedIds: () => Promise<RemovalOwnershipCensus | null>;
    openDb: () => Promise<IDBDatabase>;
    requireCurrentOwnership: (census: RemovalOwnershipCensus, transaction?: IDBTransaction) => void;
    isOwnershipCurrent: (census: RemovalOwnershipCensus) => boolean;
    isDurabilitySourceCurrent: (id: string, source: TSource | undefined) => boolean;
    invalidateDurabilitySource: (id: string) => void;
};

export async function readCheckpointRetainedBufferIds(transaction: IDBTransaction): Promise<Set<string>> {
    const retentionStore = transaction.objectStore(CHECKPOINT_RETENTION_STORE_NAME);
    const [values, keys] = await Promise.all([
        awaitRequest(retentionStore.getAll() as IDBRequest<unknown[]>),
        awaitRequest(retentionStore.getAllKeys()),
    ]);
    if (values.length !== keys.length) {
        throw new Error('Checkpoint audio retention ownership is unreadable.');
    }
    const retainedIds = new Set<string>();
    for (let index = 0; index < keys.length; index++) {
        const retention = readCheckpointAudioRetention(values[index], keys[index] ?? '');
        if (retention === null) {
            throw new Error('Checkpoint audio retention ownership is invalid.');
        }
        for (const versionKey of retention.versionKeys) {
            const identity = readCheckpointAudioVersionKey(versionKey);
            if (identity === null) {
                throw new Error('Checkpoint audio retention ownership is invalid.');
            }
            retainedIds.add(identity[0]);
        }
    }
    return retainedIds;
}

/** Delete a removed buffer's stored rows, under the storage lock the caller
 * holds. `being-read` when a read opened while this waited for the lock. */
async function deleteRemovedAudioRows<TSource>(
    id: string,
    generation: number,
    sourceAtRemoval: TSource | undefined,
    deps: RemoveAudioBufferFromIdbDeps<TSource>
): Promise<'settled' | 'being-read'> {
    const {
        isBeingRead,
        readDurableOwnedIds,
        openDb,
        requireCurrentOwnership,
        isPersistenceGenerationCurrent,
        isOwnershipCurrent,
        isDurabilitySourceCurrent,
        invalidateDurabilitySource,
    } = deps;
    if (isBeingRead(id)) {
        return 'being-read';
    }
    const durableOwnedIds = await readDurableOwnedIds();
    if (durableOwnedIds === null) {
        return 'settled';
    }
    const db = await openDb();
    requireCurrentOwnership(durableOwnedIds);
    if (!isPersistenceGenerationCurrent(id, generation)) {
        return 'settled';
    }
    // Both rows under one transaction: a metadata row that outlived
    // its record keeps counting bytes that are no longer there.
    const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
    const retainedIds = await readCheckpointRetainedBufferIds(tx);
    requireCurrentOwnership(durableOwnedIds, tx);
    let removed = false;
    if (isPersistenceGenerationCurrent(id, generation) && !durableOwnedIds.ids.has(id) && !retainedIds.has(id)) {
        tx.objectStore(STORE_NAME).delete(id);
        tx.objectStore(META_STORE_NAME).delete(id);
        removed = true;
    }
    await awaitTransaction(tx);
    if (
        removed &&
        isOwnershipCurrent(durableOwnedIds) &&
        isPersistenceGenerationCurrent(id, generation) &&
        isDurabilitySourceCurrent(id, sourceAtRemoval)
    ) {
        invalidateDurabilitySource(id);
    }
    return 'settled';
}

export async function removeAudioBufferFromIdb<TSource>(
    id: string,
    sourceAtRemoval: TSource | undefined,
    deps: RemoveAudioBufferFromIdbDeps<TSource>
): Promise<void> {
    const generation = deps.claimPersistenceGeneration(id);
    try {
        let outcome: 'settled' | 'being-read';
        do {
            // Wait outside the storage lock, which Save needs. Awaiting only
            // an open read keeps the lock requests in removal order.
            if (deps.isBeingRead(id)) {
                await deps.whenReadsReleased(id);
            }
            outcome = await deps.withStorageLock(() => deleteRemovedAudioRows(id, generation, sourceAtRemoval, deps));
        } while (outcome === 'being-read');
    } catch (error) {
        logger.warn('[audioBufferCache] Audio buffer removal failed', { id, error });
    } finally {
        deps.releasePersistenceGeneration(id, generation);
    }
}
