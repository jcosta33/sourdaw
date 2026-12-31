import { logger } from '#/infra/logger/appLogger';
import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { type StoredSamplePeaks } from '../../models/SamplePeaks';

import { PEAKS_STORE, openPeaksDatabase } from './openPeaksDatabase';

/** A waveform that cannot be stored is logged and taken again another session. */
export async function writeStoredPeaks(entry: StoredSamplePeaks): Promise<void> {
    let database: IDBDatabase | undefined;
    try {
        database = await openPeaksDatabase();
        const transaction = database.transaction(PEAKS_STORE, 'readwrite');
        transaction.objectStore(PEAKS_STORE).put(entry);
        await awaitTransaction(transaction);
    } catch (error) {
        logger.warn(new Error('A waveform could not be stored', { cause: error }));
    } finally {
        database?.close();
    }
}
