import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';

const STORE_NAME = 'backups';

/** Delete a project backup record by its backupId, resolving when committed. */
export async function deleteProjectBackupRecord(backupId: string): Promise<void> {
    const database = await openProjectBackupsDatabase();

    await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readwrite');
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Backup delete transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('Backup delete transaction aborted'));

        try {
            tx.objectStore(STORE_NAME).delete(backupId);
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
