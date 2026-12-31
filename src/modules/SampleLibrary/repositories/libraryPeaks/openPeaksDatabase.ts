export const PEAKS_STORE = 'peaks';
export const PEAKS_ROOT_INDEX = 'libraryRootId';

/** A database of its own, so waveforms never move the library's database version. */
export function openPeaksDatabase(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('sourdaw-library-peaks', 1);
        request.onupgradeneeded = () => {
            const store = request.result.createObjectStore(PEAKS_STORE, { keyPath: 'sampleId' });
            store.createIndex(PEAKS_ROOT_INDEX, PEAKS_ROOT_INDEX);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('Waveform database failed to open'));
    });
}
