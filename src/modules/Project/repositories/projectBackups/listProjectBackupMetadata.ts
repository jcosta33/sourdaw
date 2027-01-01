import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';
import { parseProjectBackupRecord } from './parseProjectBackupRecord';

import type { ProjectBackupMetadata } from './projectBackupTypes';

const STORE_NAME = 'backups';
const PROJECT_INDEX_NAME = 'byProjectId';

/** List validated backup metadata for a project sorted newest-first. */
export async function listProjectBackupMetadata(projectId: string): Promise<ProjectBackupMetadata[]> {
    const database = await openProjectBackupsDatabase();

    const rows = await new Promise<unknown[]>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readonly');
        const request = tx.objectStore(STORE_NAME).index(PROJECT_INDEX_NAME).getAll(projectId);
        tx.oncomplete = () => resolve(Array.isArray(request.result) ? request.result : []);
        tx.onerror = () => reject(tx.error ?? new Error('Backup list transaction failed'));
        tx.onabort = () => reject(tx.error ?? new Error('Backup list transaction aborted'));
    });

    const entries: ProjectBackupMetadata[] = [];
    for (const row of rows) {
        const parsed = parseProjectBackupRecord(row);
        if (parsed === null || parsed.projectId !== projectId) {
            continue;
        }
        const { rootBytes: _rootBytes, ...metadata } = parsed;
        entries.push(metadata);
    }

    return entries.toSorted((a, b) => b.createdAt - a.createdAt || b.backupId.localeCompare(a.backupId));
}
