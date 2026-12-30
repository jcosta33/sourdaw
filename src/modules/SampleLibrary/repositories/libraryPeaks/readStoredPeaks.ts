import { awaitRequest } from '#/infra/storage/awaitIndexedDb';

import { type StoredSamplePeaks } from '../../models/SamplePeaks';

import { PEAKS_STORE, openPeaksDatabase } from './openPeaksDatabase';

function isStoredPeaks(value: unknown): value is StoredSamplePeaks {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (!('fingerprint' in value) || typeof value.fingerprint !== 'string') {
        return false;
    }
    return 'peaks' in value && Array.isArray(value.peaks) && value.peaks.every((peak) => typeof peak === 'number');
}

export async function readStoredPeaks(sampleId: string): Promise<StoredSamplePeaks | undefined> {
    const database = await openPeaksDatabase();
    try {
        const store = database.transaction(PEAKS_STORE, 'readonly').objectStore(PEAKS_STORE);
        const record: unknown = await awaitRequest(store.get(sampleId));
        if (!isStoredPeaks(record)) {
            return undefined;
        }
        return record;
    } finally {
        database.close();
    }
}
