import { logger } from '#/infra/logger/appLogger';
import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { PEAKS_ROOT_INDEX, PEAKS_STORE, openPeaksDatabase } from './openPeaksDatabase';

/** Answers false, after logging, when the peaks could not be deleted: a disconnect must not fail on them. */
export async function deleteStoredPeaksForRoot(libraryRootId: string): Promise<boolean> {
    let database: IDBDatabase | undefined;
    try {
        database = await openPeaksDatabase();
        const transaction = database.transaction(PEAKS_STORE, 'readwrite');
        const store = transaction.objectStore(PEAKS_STORE);
        const keys = await awaitRequest(store.index(PEAKS_ROOT_INDEX).getAllKeys(libraryRootId));
        for (const key of keys) {
            store.delete(key);
        }
        await awaitTransaction(transaction);
        return true;
    } catch (error) {
        logger.error(new Error('Stored waveforms could not be deleted', { cause: error }));
        return false;
    } finally {
        database?.close();
    }
}
