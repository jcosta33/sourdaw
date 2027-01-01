import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';
import type { ProjectBackupRecord } from './projectBackupTypes';

const STORE_NAME = 'backups';

/** Persist a project backup record, resolving only when the IndexedDB transaction commits. */
export async function writeProjectBackupRecord(record: ProjectBackupRecord): Promise<void> {
    const database = await openProjectBackupsDatabase();

    await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Backup write transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('Backup write transaction aborted'));

        try {
            tx.objectStore(STORE_NAME).put(record);
        } catch (error) {
            try {
                tx.abort();
            } catch {
                // Transaction already settled.
            }
            reject(error);
        }
    });
}
