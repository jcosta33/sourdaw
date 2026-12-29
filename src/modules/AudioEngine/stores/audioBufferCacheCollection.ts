import { logger } from '#/infra/logger/appLogger';
import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';
import {
    runInProjectAudioStorageLock,
    type ProjectAudioStorageLockScope,
    withProjectAudioStorageLock,
} from '#/infra/storage/withProjectAudioStorageLock';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import { CHECKPOINT_RETENTION_STORE_NAME } from '../models/CheckpointAudioRetention';
import { isFolderPcmStageKey } from '../models/FolderPcmStorage';
import {
    readPreparedOwner,
    requiresPromotionReconciliation,
    type PreparedAudioBufferMetadata as BufferMeta,
} from '../transformers/audioBufferPersistenceIdentity';
import { readLegacyCollectionMetadata } from '../transformers/ordinaryStoredAudioPcm';

import { openAudioBufferCacheDatabase, RECOVERY_STORE_NAME } from './audioBufferCacheConnection';
import { getCachedAudioDurabilitySource, type CachedAudioDurabilitySource } from './audioBufferCacheDurability';
import { cancelAllImportCandidates } from './audioBufferCacheImport';
import { clearRuntimeCacheState, preparedAudioBufferLifecycle } from './audioBufferCacheLifecycle';
import { readCheckpointRetainedBufferIds } from './audioBufferCacheRemoval';
import { evictCachedBuffer, residentFreezeProjectIds } from './audioBufferCacheResidency';
import { clearPersistenceGenerations, hasActivePersistenceGeneration } from './audioBufferCacheStorageWrite';
import { isAudioBufferBeingRead } from './audioBufferReadHolds';
import {
    fetchDurableOwnedAudioBufferIds,
    type DurableAudioBufferOwnershipSnapshot,
} from './durableAudioBufferOwnership';

type FreezeFilesInput = {
    activeIds: Set<string>;
    projectId: number;
};

type CollectedSources = Map<string, CachedAudioDurabilitySource | undefined>;

/** How much PCM one `garbageCollectByAge` pass may read to migrate records that
 * predate the metadata store.
 *
 * A record's size cannot be learned without reading it — IndexedDB has no
 * partial read — so the migration of a legacy store costs one read per record,
 * once, and the only question is how much of it happens at a time. Budgeting
 * *bytes* rather than records is what makes that bound hold: a count budget is
 * meaningless when one record can be a 69 MB freeze bounce and the next 4 KB.
 * At most one record overshoots, because the budget is checked before each
 * read and a record's size is only known after it. */
const LEGACY_MIGRATION_BYTE_BUDGET = 64 * 1024 * 1024;

/** The durable owned-id set is fetched before any deletion decision in every
 * collection run (issue #3777). A rejected provider leaves the owned set
 * unknown, so no entry can be proven unowned and nothing is deleted. An
 * unfilled provider port throws, so the collection rejects before deleting. */
export type AudioBufferOwnershipCensus = {
    ids: ReadonlySet<string>;
    isCurrent: () => boolean;
};

type Census = AudioBufferOwnershipCensus;

function isProtectedFromCollection(metadata: BufferMeta): boolean {
    const owner = readPreparedOwner(metadata);
    return (
        owner === 'invalid' ||
        (owner !== null && (owner.status === 'temporary' || requiresPromotionReconciliation(owner)))
    );
}

function isOwnershipSnapshot(
    value: readonly string[] | DurableAudioBufferOwnershipSnapshot
): value is DurableAudioBufferOwnershipSnapshot {
    return !Array.isArray(value);
}

export function isAudioOwnershipCurrent(census: Census): boolean {
    try {
        return census.isCurrent() === true;
    } catch (error) {
        logger.warn('[audioBufferCache] Audio ownership currentness check failed; collection refused', { error });
        return false;
    }
}

export function requireCurrentAudioOwnership(census: Census, transaction?: IDBTransaction): void {
    if (isAudioOwnershipCurrent(census)) {
        return;
    }
    // The age sweep can already have queued deletes before its next legacy record read. Abort those too when the local owner census changes.
    transaction?.abort();
    throw new Error('Audio buffer ownership census is no longer current; collection refused.');
}

export async function readDurableOwnedIdsOrAbort(): Promise<Census | null> {
    const pending = fetchDurableOwnedAudioBufferIds();
    try {
        const value = await pending;
        const snapshot = isOwnershipSnapshot(value);
        const ids = snapshot ? value.ids : value;
        if (
            !Array.isArray(ids) ||
            ids.some((id) => typeof id !== 'string' || id.trim().length === 0) ||
            (snapshot && typeof value.isCurrent !== 'function')
        ) {
            throw new Error('Audio buffer ownership census is invalid.');
        }
        const census = {
            ids: new Set<string>(ids),
            isCurrent: snapshot ? () => value.isCurrent() : () => true,
        };
        requireCurrentAudioOwnership(census);
        return census;
    } catch (error) {
        logger.warn('[audioBufferCache] Durable ownership enumeration failed; collection aborted without deleting', {
            error,
        });
        return null;
    }
}

function evictCollectedSources(sources: ReadonlyMap<string, CachedAudioDurabilitySource | undefined>): void {
    for (const [key, source] of sources) {
        if (getCachedAudioDurabilitySource(key) === source) {
            evictCachedBuffer(key);
        }
    }
}

function isProtectedFreezeKey(
    key: IDBValidKey,
    metadata: BufferMeta | undefined,
    retainedIds: ReadonlySet<string>
): boolean {
    return (
        typeof key === 'string' &&
        (retainedIds.has(key) ||
            isAudioBufferBeingRead(key) ||
            preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) ||
            (metadata !== undefined && isProtectedFromCollection(metadata)))
    );
}

function readFreezeOwner(key: IDBValidKey, metadata: BufferMeta | undefined): number | undefined {
    let owner = metadata?.freezeProjectId;
    if (typeof key === 'string' && residentFreezeProjectIds.has(key)) {
        owner = residentFreezeProjectIds.get(key);
    }
    return owner;
}

type FreezeContext = Readonly<{
    durable: Census;
    activeIds: ReadonlySet<string>;
    retainedIds: ReadonlySet<string>;
    projectId: number;
}>;

function isFreezeCollectable(key: IDBValidKey, owner: number | undefined, context: FreezeContext): boolean {
    return (
        typeof key === 'string' &&
        key.startsWith('freeze-') &&
        !hasActivePersistenceGeneration(key) &&
        !context.durable.ids.has(key) &&
        !context.activeIds.has(key) &&
        owner === context.projectId
    );
}

function isResidentFreezeCollectable(
    key: string,
    owner: number | undefined,
    context: FreezeContext,
    protectedKeys: ReadonlySet<string>
): boolean {
    return (
        key.startsWith('freeze-') &&
        !hasActivePersistenceGeneration(key) &&
        !context.activeIds.has(key) &&
        !context.durable.ids.has(key) &&
        !protectedKeys.has(key) &&
        !isAudioBufferBeingRead(key) &&
        !context.retainedIds.has(key) &&
        !preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) &&
        owner === context.projectId
    );
}

function collectFreezeKeys(
    rows: readonly (BufferMeta | undefined)[],
    metaKeys: readonly IDBValidKey[],
    context: FreezeContext
): Set<string> {
    const collectedKeys = new Set<string>();
    const protectedKeys = new Set<string>();
    for (const [index, key] of metaKeys.entries()) {
        if (typeof key !== 'string') {
            continue;
        }
        const metadata = rows[index];
        if (isProtectedFreezeKey(key, metadata, context.retainedIds)) {
            protectedKeys.add(key);
            continue;
        }
        const owner = readFreezeOwner(key, metadata);
        if (isFreezeCollectable(key, owner, context)) {
            collectedKeys.add(key);
        }
    }
    for (const [key, owner] of residentFreezeProjectIds) {
        if (isResidentFreezeCollectable(key, owner, context, protectedKeys)) {
            collectedKeys.add(key);
        }
    }
    return collectedKeys;
}

export async function garbageCollectFreezeFiles({ activeIds, projectId }: FreezeFilesInput): Promise<void> {
    try {
        await withProjectAudioStorageLock(async () => {
            const durable = await readDurableOwnedIdsOrAbort();
            if (durable === null) {
                return;
            }
            const db = await openAudioBufferCacheDatabase();
            requireCurrentAudioOwnership(durable);
            const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const metaStore = tx.objectStore(META_STORE_NAME);
            const [rows, metaKeys, retainedIds] = await Promise.all([
                awaitRequest(metaStore.getAll()),
                awaitRequest(metaStore.getAllKeys()),
                readCheckpointRetainedBufferIds(tx),
            ]);
            requireCurrentAudioOwnership(durable, tx);
            const collectedKeys = collectFreezeKeys(rows, metaKeys, {
                durable,
                activeIds,
                retainedIds,
                projectId,
            });
            const sources: CollectedSources = new Map();
            for (const key of collectedKeys) {
                sources.set(key, getCachedAudioDurabilitySource(key));
                store.delete(key);
                metaStore.delete(key);
            }
            await awaitTransaction(tx);
            if (!isAudioOwnershipCurrent(durable)) {
                return;
            }
            evictCollectedSources(sources);
        });
    } catch (error) {
        logger.warn('[audioBufferCache] Freeze-file collection failed', { error });
    }
}

type AgeContext = Readonly<{
    durable: Census;
    retainedIds: ReadonlySet<string>;
    threshold: number;
    store: IDBObjectStore;
    metaStore: IDBObjectStore;
    sources: CollectedSources;
}>;

function collectAgedMetadata(metas: readonly BufferMeta[], keys: readonly IDBValidKey[], context: AgeContext): number {
    let pending = 0;
    for (const [index, metadata] of metas.entries()) {
        const key = keys[index];
        if (typeof key !== 'string') {
            continue;
        }
        if (
            context.durable.ids.has(key) ||
            context.retainedIds.has(key) ||
            hasActivePersistenceGeneration(key) ||
            isAudioBufferBeingRead(key) ||
            preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) ||
            isProtectedFromCollection(metadata)
        ) {
            continue;
        }
        if (typeof metadata.lastAccessed !== 'number') {
            continue;
        }
        if (metadata.lastAccessed < context.threshold) {
            context.sources.set(key, getCachedAudioDurabilitySource(key));
            context.store.delete(key);
            context.metaStore.delete(key);
            pending++;
        }
    }
    return pending;
}

function canMigrateLegacy(key: IDBValidKey, migrated: ReadonlySet<IDBValidKey>, context: AgeContext): key is string {
    return (
        typeof key === 'string' &&
        !migrated.has(key) &&
        !context.retainedIds.has(key) &&
        !hasActivePersistenceGeneration(key) &&
        !isAudioBufferBeingRead(key) &&
        !context.durable.ids.has(key)
    );
}

type LegacyMigrationResult = {
    bytes: number;
    deleted: boolean;
};

async function migrateLegacyRecord(
    key: string,
    transaction: IDBTransaction,
    context: AgeContext
): Promise<LegacyMigrationResult> {
    const value: unknown = await awaitRequest(context.store.get(key));
    requireCurrentAudioOwnership(context.durable, transaction);
    const metadata = readLegacyCollectionMetadata(value);
    if (!metadata) {
        return { bytes: 0, deleted: false };
    }
    const { lastAccessed, sizeInBytes } = metadata;
    if (lastAccessed === undefined) {
        // Neither the row nor the record carries a stamp. Records written before `lastAccessed` existed are real — the original `SerializedBuffer` was `{sampleRate, numberOfChannels, channelData}` and nothing else.
        //
        // The clock starts now. That cannot advance a collection: `Date.now()` is the furthest-future stamp available, so the record becomes collectable `maxAgeDays` from this pass and never sooner. The invariant is
        // that a record is never deleted on a stamp that was invented, and nothing here deletes.
        //
        // Leaving the row unwritten is what would be unsafe, and not for the obvious reason: the record would charge the byte budget on this pass, never retire from the sweep, and charge it again on every pass after —
        // starving every record behind it out of the migration for as long as it exists. Those records would then stay out of `garbageCollectBySize`'s total, which is the 2 GiB residual this sweep was written to close.
        context.metaStore.put({ lastAccessed: Date.now(), sizeInBytes } satisfies BufferMeta, key);
        return { bytes: sizeInBytes, deleted: false };
    }
    if (
        !hasActivePersistenceGeneration(key) &&
        !preparedAudioBufferLifecycle.hasProjectCollectionReservation(key) &&
        lastAccessed < context.threshold
    ) {
        context.sources.set(key, getCachedAudioDurabilitySource(key));
        context.store.delete(key);
        return { bytes: sizeInBytes, deleted: true };
    }
    context.metaStore.put({ lastAccessed, sizeInBytes } satisfies BufferMeta, key);
    return { bytes: sizeInBytes, deleted: false };
}

export async function garbageCollectByAge(maxAgeDays: number): Promise<number> {
    const threshold = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    let deletedCount = 0;
    try {
        await withProjectAudioStorageLock(async () => {
            const durable = await readDurableOwnedIdsOrAbort();
            if (durable === null) {
                return;
            }
            const recovery = await preparedAudioBufferLifecycle.collectRecoveries({
                staleBeforeMs: threshold,
            });
            deletedCount += recovery.count;
            requireCurrentAudioOwnership(durable);
            const db = await openAudioBufferCacheDatabase();
            requireCurrentAudioOwnership(durable);
            const tx = db.transaction([STORE_NAME, META_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const metaStore = tx.objectStore(META_STORE_NAME);
            // Reads the metadata store, not the records: the two numbers this loop wants are 16 bytes each, and `getAll()` on the records materialised every buffer in a store capped at 2 GiB to find them.
            //
            // The invariant is **never collect on a stamp we do not have** — not "never collect without a metadata row". The v1 code read `item.lastAccessed ?? 0`, which *invented* a stamp: an absent one read as the
            // epoch and the record was deleted on the spot. That fallback is gone rather than moved. What replaces it is reading the real value, from the row where there is one and from the record where there is not.
            const [metas, keys, records, retainedIds] = await Promise.all([
                awaitRequest(metaStore.getAll()),
                awaitRequest(metaStore.getAllKeys()),
                awaitRequest(store.getAllKeys()),
                readCheckpointRetainedBufferIds(tx),
            ]);
            requireCurrentAudioOwnership(durable, tx);

            // The named storage lock excludes current staging in this and other tabs. Remaining private keys are from interrupted attempts and carry no authority.
            for (const key of records) {
                if (isFolderPcmStageKey(key)) {
                    store.delete(key);
                }
            }
            const migrated = new Set<IDBValidKey>(keys);
            const sources: CollectedSources = new Map();
            const age: AgeContext = {
                durable,
                retainedIds,
                threshold,
                store,
                metaStore,
                sources,
            };
            let pending = collectAgedMetadata(metas, keys, age);

            // Records that predate the metadata store. This is the only place that reliably sees them: `set` and the import write a row with every new record, and `updateAccessTimeInIdb` seeds one for any id a read
            // touches — but a record whose clip was deleted without an explicit `remove` is referenced by no project, so nothing ever reads it.
            //
            // `restoreFromIdb` cannot be relied on either. It walks every key only when `ids` is undefined, and the two use-case callers always pass a list; the one caller that can omit it is `ExportDialog`, and only
            // when the project has no clips referencing a buffer at all. So the ids it sees are, in every case that matters, ones some project still holds — the exact complement of this set.
            //
            // Left unmigrated such a record would be immortal — never age-collectable, and invisible to `garbageCollectBySize`'s total, so the 2 GiB budget would be computed over a store arbitrarily larger than it. v1
            // reaped these after `maxAgeDays` and so must this. Reading the record is the only way to recover its stamp and size, so the pass reads within a byte budget and converges over successive cleanups rather than
            // doing it all at once. Same transaction as the reads above, so no window exists in which a row can outlive the record it describes.
            let bytes = 0;
            for (const key of records) {
                if (bytes >= LEGACY_MIGRATION_BYTE_BUDGET) {
                    break;
                }
                if (!canMigrateLegacy(key, migrated, age)) {
                    continue;
                }
                const migration = await migrateLegacyRecord(key, tx, age);
                bytes += migration.bytes;
                if (migration.deleted) {
                    pending++;
                }
            }

            // The count is reported only for deletes that committed.
            await awaitTransaction(tx);
            deletedCount += pending;
            if (!isAudioOwnershipCurrent(durable)) {
                return;
            }
            evictCollectedSources(sources);
        });
    } catch (error) {
        logger.warn('[audioBufferCache] Age-based collection failed', { error });
        return deletedCount;
    }
    return deletedCount;
}

type SizeEntry = {
    id: string;
    lastAccessed: number;
    protected: boolean;
    size: number;
};

function isSizeCollectable(entry: SizeEntry): boolean {
    return (
        !hasActivePersistenceGeneration(entry.id) &&
        !isAudioBufferBeingRead(entry.id) &&
        !preparedAudioBufferLifecycle.hasProjectCollectionReservation(entry.id) &&
        !entry.protected
    );
}

function collectSizeEntries(
    metas: readonly BufferMeta[],
    keys: readonly IDBValidKey[],
    durable: Census,
    retainedIds: ReadonlySet<string>
): SizeEntry[] {
    const entries: SizeEntry[] = [];
    for (const [index, metadata] of metas.entries()) {
        const id = keys[index];
        if (
            typeof id !== 'string' ||
            typeof metadata.lastAccessed !== 'number' ||
            typeof metadata.sizeInBytes !== 'number'
        ) {
            continue;
        }
        entries.push({
            id,
            lastAccessed: metadata.lastAccessed,
            protected: durable.ids.has(id) || retainedIds.has(id) || isProtectedFromCollection(metadata),
            size: metadata.sizeInBytes,
        });
    }
    entries.sort((alpha, b) => alpha.lastAccessed - b.lastAccessed);
    return entries;
}

export function garbageCollectAudioBufferCacheBySize(
    maxSizeBytes: number,
    scope: ProjectAudioStorageLockScope,
    retainedIds: ReadonlySet<string>
): Promise<number> {
    return runInProjectAudioStorageLock(scope, async () => {
        let deletedCount = 0;
        try {
            const durable = await readDurableOwnedIdsOrAbort();
            if (durable === null) {
                return deletedCount;
            }
            const recovery = await preparedAudioBufferLifecycle.collectRecoveries({ maxSizeBytes });
            deletedCount += recovery.count;
            requireCurrentAudioOwnership(durable);
            const budget = Math.max(0, maxSizeBytes - recovery.remainingBytes);
            const db = await openAudioBufferCacheDatabase();
            requireCurrentAudioOwnership(durable);
            const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
            const store = tx.objectStore(STORE_NAME);
            const metaStore = tx.objectStore(META_STORE_NAME);
            // Metadata rows, for the same reason as `garbageCollectByAge`, and with the same consequence: a record with no row is neither a deletion candidate nor part of `total`.
            //
            // This collector does not sweep for un-migrated records itself. `cleanupUnusedFreezeFiles` runs `garbageCollectByAge` immediately before it, and that pass seeds or reaps them, so by the time this runs the
            // rows exist for everything the budget reached. Doing the sweep in both would double the migration read for no gain.
            //
            // Until then those records are out of the total, so this collector evicts *less* than it should. That is the direction to be wrong in — the alternative is counting a record whose size is unknown as zero,
            // which under-reports the total just as badly *and* makes it a candidate that frees nothing when deleted, so the loop would walk the whole store deleting audio without the total ever falling.
            const [metas, keys] = await Promise.all([
                awaitRequest(metaStore.getAll()),
                awaitRequest(metaStore.getAllKeys()),
            ]);
            requireCurrentAudioOwnership(durable, tx);

            // Sort by access time ascending (oldest first)
            const entries = collectSizeEntries(metas, keys, durable, retainedIds);

            let total = 0;
            for (const entry of entries) {
                total += entry.size;
            }
            const sources: CollectedSources = new Map();
            let pending = 0;

            for (const entry of entries) {
                if (total <= budget) {
                    break;
                }
                if (!isSizeCollectable(entry)) {
                    continue;
                }
                sources.set(entry.id, getCachedAudioDurabilitySource(entry.id));
                store.delete(entry.id);
                metaStore.delete(entry.id);
                total -= entry.size;
                pending++;
            }
            // The count is reported only for deletes that committed.
            await awaitTransaction(tx);
            deletedCount += pending;
            if (!isAudioOwnershipCurrent(durable)) {
                return deletedCount;
            }
            evictCollectedSources(sources);
        } catch (error) {
            logger.warn('[audioBufferCache] Size-based collection failed', { error });
            return deletedCount;
        }
        return deletedCount;
    });
}

export function clearAudioBufferCache(): void {
    cancelAllImportCandidates();
    clearRuntimeCacheState();
    clearPersistenceGenerations();
    // Deliberately keeps the memoized connection (audit M-045). Clearing the object store does not invalidate the connection, so dropping the memo here would abandon the handle the clear is still running on: the clear
    // holds it alive to completion while every later caller opens a second one, and the orphan then blocks any `versionchange` for the life of the page. That leak is the whole reason, and it is sufficient on its own.
    //
    // The lock and census wait can let a later `set()` establish a new durability source before deletion starts. The transaction retains every current source, so clearing cannot erase that replacement.
    void withProjectAudioStorageLock(async () => {
        const durable = await readDurableOwnedIdsOrAbort();
        if (durable === null) {
            return;
        }
        const db = await openAudioBufferCacheDatabase();
        requireCurrentAudioOwnership(durable);
        const tx = db.transaction(
            [STORE_NAME, META_STORE_NAME, RECOVERY_STORE_NAME, CHECKPOINT_RETENTION_STORE_NAME],
            'readwrite'
        );
        const retainedIds = await readCheckpointRetainedBufferIds(tx);
        requireCurrentAudioOwnership(durable, tx);
        const bufferStore = tx.objectStore(STORE_NAME);
        const metadataStore = tx.objectStore(META_STORE_NAME);
        const [bufferKeys, metaKeys] = await Promise.all([
            awaitRequest(bufferStore.getAllKeys()),
            awaitRequest(metadataStore.getAllKeys()),
        ]);
        requireCurrentAudioOwnership(durable, tx);
        for (const key of new Set([...bufferKeys, ...metaKeys])) {
            if (
                typeof key === 'string' &&
                (getCachedAudioDurabilitySource(key) !== undefined || durable.ids.has(key) || retainedIds.has(key))
            ) {
                continue;
            }
            bufferStore.delete(key);
            metadataStore.delete(key);
        }
        tx.objectStore(RECOVERY_STORE_NAME).clear();
        await awaitTransaction(tx);
    }).catch((error: unknown) => {
        logger.warn('[audioBufferCache] Audio buffer store clear failed', { error });
    });
}
