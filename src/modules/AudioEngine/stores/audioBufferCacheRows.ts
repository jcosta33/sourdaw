import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE_NAME,
    AUDIO_BUFFER_PCM_STORE as STORE_NAME,
} from '../models/AudioBufferStorageSchema';
import { requireCurrentImport, type ImportedPcmRow } from '../models/FolderPcmStorage';
import { type PreparedAudioBufferMetadata as BufferMeta } from '../transformers/audioBufferPersistenceIdentity';
import { readOrdinaryStoredBuffer, recordSizeInBytes } from '../transformers/ordinaryStoredAudioPcm';

export function readOrdinaryPcmAndMetadata(
    transaction: IDBTransaction,
    id: string
): Promise<[unknown, BufferMeta | undefined]> {
    return Promise.all([
        awaitRequest(transaction.objectStore(STORE_NAME).get(id) as IDBRequest<unknown>),
        awaitRequest(transaction.objectStore(META_STORE_NAME).get(id) as IDBRequest<BufferMeta | undefined>),
    ]);
}

/** Refresh a buffer's last-access stamp. The age-based collector deletes on
 * this field, so a silently failed refresh eventually deletes audio a project
 * still references — the reason it is observed rather than fire-and-forget.
 *
 * The write lands on the metadata row, so it costs 62 bytes rather than the
 * whole record. The transaction is scoped to both stores even though the steady
 * state only touches one, because whether the record has to be read is not
 * known until the metadata row has been read, and an IndexedDB transaction's
 * scope is fixed at creation (IDB 3.0 §3.1.7). Scope is not payload: the extra
 * store in scope blocks overlapping writers for the microseconds this takes,
 * while reading the record would move megabytes.
 *
 * The `else` branch is the v1 -> v2 migration, one id at a time on the path
 * that proves the id is in use. It reads the record once — the only PCM read on
 * this path, and it happens at most once per id per record lifetime — to
 * recover the `sizeInBytes` the size collector needs, then never again.
 *
 * Holding both stores in one transaction is also what stops this seeding a row
 * for a record that is being deleted. Overlapping-scope "readwrite"
 * transactions are ordered by creation across the database (IDB 3.0 §2.7.2), so
 * a `removeFromIdb` either commits first — and then both the row and the record
 * read back absent here, and nothing is written — or commits after, and takes
 * the row with it. No orphan row can exist in the gap, because there is no gap:
 * every read and write on this path is in the transaction below. The same is
 * true of the migration sweep in `garbageCollectByAge`. */
export async function updateAccessTimeInIdb(openDb: () => Promise<IDBDatabase>, id: string): Promise<void> {
    const db = await openDb();
    const tx = db.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const metaStore = tx.objectStore(META_STORE_NAME);
    const meta = await awaitRequest(metaStore.get(id) as IDBRequest<BufferMeta | undefined>);
    if (meta) {
        metaStore.put({ ...meta, lastAccessed: Date.now() } satisfies BufferMeta, id);
    } else {
        const value = await awaitRequest(tx.objectStore(STORE_NAME).get(id) as IDBRequest<unknown>);
        const record = readOrdinaryStoredBuffer(value);
        if (record && 'channelData' in record) {
            metaStore.put(
                { lastAccessed: Date.now(), sizeInBytes: recordSizeInBytes(record) } satisfies BufferMeta,
                id
            );
        }
    }
    await awaitTransaction(tx);
}

export function enqueueImportedPcmRows(
    transaction: IDBTransaction,
    rows: readonly ImportedPcmRow[],
    check?: () => void
): void {
    const store = transaction.objectStore(STORE_NAME);
    const metadata = transaction.objectStore(META_STORE_NAME);
    for (const row of rows) {
        const pcmPut = store.put(row.data, row.id);
        const metadataPut = metadata.put(row.metadata, row.id);
        if (check) {
            pcmPut.onsuccess = check;
            metadataPut.onsuccess = check;
        }
    }
}

export async function commitOrdinaryImportedPcmRows({
    database,
    rows,
    isCurrent,
    registerCommit,
    abortTransaction,
}: {
    database: IDBDatabase;
    rows: readonly ImportedPcmRow[];
    isCurrent: () => boolean;
    registerCommit: (transaction: IDBTransaction) => (() => void) | undefined;
    abortTransaction: (transaction: IDBTransaction) => void;
}): Promise<void> {
    const transaction = database.transaction([STORE_NAME, META_STORE_NAME], 'readwrite');
    const settlement = awaitTransaction(transaction);
    const unregister = registerCommit(transaction);
    try {
        try {
            requireCurrentImport(isCurrent);
            enqueueImportedPcmRows(transaction, rows);
        } catch (error) {
            abortTransaction(transaction);
            await Promise.allSettled([settlement]);
            throw error;
        }
        await settlement;
    } finally {
        unregister?.();
    }
}
