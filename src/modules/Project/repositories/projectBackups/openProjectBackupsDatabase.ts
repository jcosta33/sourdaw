import { logger } from '#/infra/logger/appLogger';

const DB_NAME = 'sourdaw-project-backups';
const STORE_NAME = 'backups';
const PROJECT_INDEX_NAME = 'byProjectId';
const DB_VERSION = 1;

let databasePromise: Promise<IDBDatabase> | null = null;
let openedFactory: IDBFactory | undefined;

function createUnavailableError(cause: unknown): Error {
    const normalizedCause = cause ?? new Error('IndexedDB open request failed without an error cause');
    return new Error('Project backup storage is unavailable: IndexedDB could not be opened', {
        cause: normalizedCause,
    });
}

function invalidate(promise: Promise<IDBDatabase>): void {
    if (databasePromise === promise) {
        databasePromise = null;
    }
}

export function openProjectBackupsDatabase(): Promise<IDBDatabase> {
    const currentFactory = globalThis.indexedDB;
    if (databasePromise !== null && openedFactory !== currentFactory) {
        const stalePromise = databasePromise;
        databasePromise = null;
        void stalePromise.then(
            (db) => db.close(),
            (closeError: unknown) => {
                logger.warn('[openProjectBackupsDatabase] Failed to close stale backup database:', closeError);
            }
        );
    }

    if (databasePromise !== null) {
        return databasePromise;
    }

    openedFactory = currentFactory;
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
        if (typeof currentFactory === 'undefined') {
            reject(createUnavailableError(new Error('This environment has no IndexedDB')));
            return;
        }

        let request: IDBOpenDBRequest;
        try {
            request = currentFactory.open(DB_NAME, DB_VERSION);
        } catch (error) {
            reject(createUnavailableError(error));
            return;
        }

        request.onupgradeneeded = () => {
            const database = request.result;
            let store: IDBObjectStore | undefined;
            if (database.objectStoreNames.contains(STORE_NAME)) {
                store = request.transaction?.objectStore(STORE_NAME);
            } else {
                store = database.createObjectStore(STORE_NAME, { keyPath: 'backupId' });
            }
            if (store && !store.indexNames.contains(PROJECT_INDEX_NAME)) {
                store.createIndex(PROJECT_INDEX_NAME, 'projectId', { unique: false });
            }
        };

        request.onsuccess = () => {
            const database = request.result;
            database.onversionchange = () => {
                database.close();
                invalidate(promise);
            };
            database.onclose = () => invalidate(promise);
            resolve(database);
        };

        request.onerror = () => reject(createUnavailableError(request.error));
        request.onblocked = () =>
            reject(createUnavailableError(new Error('Project backup storage upgrade was blocked')));
    });

    databasePromise = promise;
    promise.catch(() => invalidate(promise));

    return promise;
}
