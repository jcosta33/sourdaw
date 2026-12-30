import { awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import { type StoredSamplePeaks } from '../../models/SamplePeaks';

import { PEAKS_STORE, openPeaksDatabase } from './openPeaksDatabase';

export async function writeStoredPeaks(entry: StoredSamplePeaks): Promise<void> {
    const database = await openPeaksDatabase();
    try {
        const transaction = database.transaction(PEAKS_STORE, 'readwrite');
        transaction.objectStore(PEAKS_STORE).put(entry);
        await awaitTransaction(transaction);
    } finally {
        database.close();
    }
}
