import { type DocumentBundle } from '../../models/CrdtDocumentTypes';
import { type UnreadableStoredDocument } from '../../models/UnreadableStoredDocument';

import { decodePersistenceRecords } from './decodePersistenceRecords';
import { STORE_NAME, openDatabase } from './helpers';
import { type CrdtPersistenceAuthority } from './persistenceAuthorityModel';

export type CrdtPersistenceSnapshot = {
    readonly authority: CrdtPersistenceAuthority;
    readonly bundle: DocumentBundle | null;
    readonly unreadableRecords?: ReadonlyMap<string, unknown>;
    readonly unreadableDocuments?: readonly UnreadableStoredDocument[];
};

/** Read the durable authority and document bundle from one IndexedDB snapshot. */
export async function loadPersistenceSnapshotFromIdb(): Promise<CrdtPersistenceSnapshot | null> {
    const database = await openDatabase();
    if (!database) {
        return null;
    }

    return new Promise((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const keysRequest = store.getAllKeys();
        const valuesRequest = store.getAll();

        tx.oncomplete = () => {
            try {
                const decoded = decodePersistenceRecords(keysRequest.result, valuesRequest.result as unknown[]);
                const bundle =
                    decoded.bundle.size === 0 && decoded.unreadableRecords.size === 0 ? null : decoded.bundle;
                const snapshot: CrdtPersistenceSnapshot =
                    decoded.unreadableRecords.size > 0
                        ? {
                              authority: decoded.authority,
                              bundle,
                              unreadableRecords: decoded.unreadableRecords,
                              unreadableDocuments: decoded.unreadableDocuments,
                          }
                        : {
                              authority: decoded.authority,
                              bundle,
                          };
                resolve(snapshot);
            } catch (error: unknown) {
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        };

        tx.onerror = () => reject(tx.error ?? new Error('IDB transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IDB transaction aborted'));
    });
}
