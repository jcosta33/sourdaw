import { logger } from '#/infra/logger/appLogger';
import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { PEAKS_STORE, openPeaksDatabase } from './openPeaksDatabase';

/** A failure is logged and no more: a rescan must not fail on the waveforms it could not drop. */
export async function deleteStoredPeaks(sampleIds: Iterable<string>): Promise<void> {
    let database: IDBDatabase | undefined;
    try {
        database = await openPeaksDatabase();
        const transaction = database.transaction(PEAKS_STORE, 'readwrite');
        const store = transaction.objectStore(PEAKS_STORE);
        for (const sampleId of sampleIds) {
            store.delete(sampleId);
        }
        await awaitTransaction(transaction);
    } catch (error) {
        logger.error(new Error('Stored waveforms could not be deleted', { cause: error }));
    } finally {
        database?.close();
    }
}
