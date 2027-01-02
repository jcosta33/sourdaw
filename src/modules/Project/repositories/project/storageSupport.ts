/**
 * Shared IndexedDB state for project storage operations. This module holds the
 * cache, connection, constants, and low-level storage helpers shared by the
 * project's public repository operations.
 *
 * Durability contract: every write resolves on `transaction.oncomplete` and
 * rejects on `onerror`/`onabort`. An IndexedDB request's `success` event fires
 * before the transaction commits and is not a durability signal (IndexedDB 3.0),
 * so no write path may resolve on it. Writes await the database handle rather
 * than null-checking it — a write issued during the page-load window is queued
 * behind the open, never dropped — and reject outright when the database cannot
 * be opened at all.
 */

import { ACTIVE_PROJECT_KEY, LEGACY_PROJECT_STORAGE_KEY } from '../../models/ProjectData';

const DB_NAME = 'sourdaw-projects';
const STORE_NAME = 'projects';
const DB_VERSION = 1;

type IndexedDbRecord = {
    key: IDBValidKey;
    value: unknown;
};

// In-memory cache for synchronous reads. Populated from IndexedDB on
// init or from in-process writes. Independent of the IDB connection — the
// cache may be set before or after the DB is open and can serve reads even if
// IDB is unavailable on this platform.
let cachedJson: string | null = null;

// The single in-flight-or-settled open. A rejected open is discarded so a later
// attempt can retry rather than inheriting a permanent failure.
let databasePromise: Promise<IDBDatabase> | null = null;

// The single in-flight-or-settled cache warm.
let initPromise: Promise<void> | null = null;

function createUnavailableError(cause: unknown): Error {
    const normalizedCause = cause ?? new Error('IndexedDB open request failed without an error cause');
    return new Error('Project storage is unavailable: IndexedDB could not be opened', { cause: normalizedCause });
}

function openDatabase(): Promise<IDBDatabase> {
    if (databasePromise) {
        return databasePromise;
    }

    const promise = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof globalThis.indexedDB === 'undefined') {
            reject(createUnavailableError(new Error('This environment has no IndexedDB')));
            return;
        }

        let request: IDBOpenDBRequest;
        try {
            request = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (error) {
            reject(createUnavailableError(error));
            return;
        }

        request.onupgradeneeded = () => {
            const database = request.result;
            if (!database.objectStoreNames.contains(STORE_NAME)) {
                database.createObjectStore(STORE_NAME);
            }
        };
        request.onsuccess = () => {
            const database = request.result;
            // A connection can die after a successful open — another tab
            // upgrading the schema, a UA-forced close, storage eviction. The
            // handle then throws InvalidStateError on every `transaction()`.
            // Caching it forever would turn a transient event into permanent
            // save failure until reload, so drop it and let the next call
            // reopen.
            database.onversionchange = () => {
                database.close();
                invalidate(promise);
            };
            database.onclose = () => invalidate(promise);
            resolve(database);
        };
        request.onerror = () => reject(createUnavailableError(request.error));
    });

    databasePromise = promise;
    promise.catch(() => invalidate(promise));

    return promise;
}

function invalidate(promise: Promise<IDBDatabase>): void {
    if (databasePromise === promise) {
        databasePromise = null;
    }
}

async function runTransaction<Result>(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => () => Result
): Promise<Result> {
    const database = await openDatabase();

    return new Promise<Result>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, mode);
        const readResult = run(tx.objectStore(STORE_NAME));

        // Resolve on commit, never on request success: a success event precedes the commit.
        tx.oncomplete = () => resolve(readResult());
        tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'));
    });
}

function idbReadValue(key: string): Promise<unknown> {
    return runTransaction<unknown>('readonly', (store) => {
        const request = store.get(key);
        return (): unknown => request.result as unknown;
    });
}

function idbRead(key: string): Promise<string | null> {
    return runTransaction<string | null>('readonly', (store) => {
        const request = store.get(key);
        return () => (request.result as string | undefined) ?? null;
    });
}

async function idbGet(key: string): Promise<string | null> {
    try {
        return await idbRead(key);
    } catch {
        // A read cannot distinguish "absent" from "unreadable" for its callers,
        // and every caller already treats null as absent. Writes do not get this
        // treatment: they reject.
        return null;
    }
}

function idbPut(key: string, value: string): Promise<void> {
    return runTransaction<void>('readwrite', (store) => {
        store.put(value, key);
        return () => undefined;
    });
}

function idbPutBatch(
    writes: readonly { key: string; value: unknown }[],
    deletes: readonly string[] = []
): Promise<void> {
    return runTransaction<void>('readwrite', (store) => {
        for (const write of writes) {
            store.put(write.value, write.key);
        }
        for (const key of deletes) {
            store.delete(key);
        }
        return () => undefined;
    });
}

function idbDelete(key: string): Promise<void> {
    return runTransaction<void>('readwrite', (store) => {
        store.delete(key);
        return () => undefined;
    });
}

function idbListRecords(): Promise<readonly IndexedDbRecord[]> {
    return runTransaction<readonly IndexedDbRecord[]>('readonly', (store) => {
        const records: IndexedDbRecord[] = [];
        const request = store.openCursor();
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) {
                return;
            }
            records.push({ key: cursor.key, value: cursor.value });
            cursor.continue();
        };
        return () => records;
    });
}

async function warmCache(): Promise<void> {
    const stored = await idbGet(ACTIVE_PROJECT_KEY);
    if (stored && !cachedJson) {
        cachedJson = stored;
    }
}

function initDB(): Promise<void> {
    if (!initPromise) {
        initPromise = warmCache();
    }
    return initPromise;
}

function getCachedJson(): string | null {
    return cachedJson;
}

function setCachedJson(value: string | null): void {
    cachedJson = value;
}

const storageSupport = {
    deleteIndexedDb: idbDelete,
    getCachedJson,
    getIndexedDb: idbGet,
    initializeIndexedDb: initDB,
    legacyProjectStorageKey: LEGACY_PROJECT_STORAGE_KEY,
    listIndexedDbRecords: idbListRecords,
    primaryKey: ACTIVE_PROJECT_KEY,
    putIndexedDb: idbPut,
    putIndexedDbBatch: idbPutBatch,
    readIndexedDbOrThrow: idbRead,
    readIndexedDbValueOrThrow: idbReadValue,
    setCachedJson,
};

// Start loading IndexedDB immediately: warming a read cache is best-effort, so
// an unavailable database is swallowed here, while writes issued later still
// reject rather than no-op.
void initDB();

export { storageSupport };
