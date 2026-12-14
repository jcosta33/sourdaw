import { logger } from '#/infra/logger/appLogger';
import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { libraryStore } from '../../stores/libraryStore';

import { HANDLES_STORE, ROOTS_STORE, SAMPLES_STORE, openDb } from './helpers';

/**
 * localStorage key under which the session's focused root id is persisted, so a
 * reload can restore the user's last-browsed root instead of resetting focus.
 * Shared with {@link restoreLibrary}.
 */
export const ACTIVE_ROOT_KEY = 'wd:library-active-root';

/**
 * Read every key currently stored in an object store.
 */
function getAllKeys(store: IDBObjectStore): Promise<IDBValidKey[]> {
    return new Promise((resolve, reject) => {
        const request = store.getAllKeys();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IDB getAllKeys failed'));
    });
}

async function pruneStaleRows(store: IDBObjectStore, liveIds: ReadonlySet<IDBValidKey>): Promise<void> {
    const keys = await getAllKeys(store);
    for (const key of keys) {
        if (!liveIds.has(key)) {
            store.delete(key);
        }
    }
}

/**
 * Persist sample records and reconcile IndexedDB against the in-memory store.
 *
 * This is a reconcile, not a put-only write: every persisted row whose id is no
 * longer present in the store is deleted. That evicts samples whose backing
 * files disappeared on rescan, the sample rows of a disconnected root, and the
 * root/handle rows of a removed root — none of which a put-only loop could ever
 * clear, so they previously lingered forever and a removed root reappeared on
 * the next launch.
 */
export async function persistSamples(): Promise<boolean> {
    const state = libraryStore.value;
    if (!state) {
        return false;
    }

    let db: IDBDatabase | undefined;
    let tx: IDBTransaction | undefined;
    try {
        db = await openDb();
        tx = db.transaction([SAMPLES_STORE, ROOTS_STORE, HANDLES_STORE], 'readwrite');
        const completion = awaitTransaction(tx);
        // Request errors can reject before the transaction's abort event.
        void completion.catch(() => {});
        const sampleStore = tx.objectStore(SAMPLES_STORE);
        const rootStore = tx.objectStore(ROOTS_STORE);
        const handleStore = tx.objectStore(HANDLES_STORE);

        // Samples: upsert the current set, then prune any persisted id that is
        // no longer in memory.
        const liveSampleIds = new Set<IDBValidKey>(state.samples.map((s) => s.id));
        for (const sample of state.samples) {
            sampleStore.put(sample);
        }
        await pruneStaleRows(sampleStore, liveSampleIds);

        // Roots / handles: prune rows for roots that no longer exist. The roots
        // themselves are upserted by persistLibraryRoots; here we only delete
        // the orphans it cannot, so a disconnected root stays disconnected
        // instead of reappearing on the next launch.
        const liveRootIds = new Set<IDBValidKey>(state.roots.map((r) => r.id));
        await pruneStaleRows(rootStore, liveRootIds);
        await pruneStaleRows(handleStore, liveRootIds);

        await completion;

        // Persist focused root so a reload can restore session focus.
        if (typeof localStorage !== 'undefined') {
            if (state.activeRootId) {
                localStorage.setItem(ACTIVE_ROOT_KEY, state.activeRootId);
            } else {
                localStorage.removeItem(ACTIVE_ROOT_KEY);
            }
        }
        return true;
    } catch (error) {
        try {
            tx?.abort();
        } catch {
            /* Already settled. */
        }
        logger.error(error instanceof Error ? error : new Error(String(error)));
        const isQuota = error instanceof DOMException && error.name === 'QuotaExceededError';
        notifyUser(
            isQuota
                ? 'Storage is full — the sample library could not be saved. Free up disk space and try again.'
                : 'Could not save the sample library; your latest changes may be lost on reload.',
            'error'
        );
        return false;
    } finally {
        db?.close();
    }
}
