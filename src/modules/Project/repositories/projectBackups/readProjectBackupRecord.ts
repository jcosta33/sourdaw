import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';
import { parseProjectBackupRecord } from './parseProjectBackupRecord';

import type { ProjectBackupRecord } from './projectBackupTypes';

const STORE_NAME = 'backups';

/** Read and validate a single project backup record by its backupId. */
export async function readProjectBackupRecord(backupId: string): Promise<ProjectBackupRecord | null> {
    const database = await openProjectBackupsDatabase();

    const raw = await new Promise<unknown>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly');
        const request = tx.objectStore(STORE_NAME).get(backupId);
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error ?? new Error('Backup read transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('Backup read transaction aborted'));
    });

    return parseProjectBackupRecord(raw);
}
