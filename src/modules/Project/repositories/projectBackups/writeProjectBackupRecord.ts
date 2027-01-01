import { logger } from '#/infra/logger/appLogger';

import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';

import type { ProjectBackupRecord } from './projectBackupTypes';

const STORE_NAME = 'backups';

/** Persist a project backup record, resolving only when the IndexedDB transaction commits. */
export async function writeProjectBackupRecord(record: ProjectBackupRecord): Promise<void> {
    const database = await openProjectBackupsDatabase();

    await new Promise<void>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, 'readwrite');
        let settled = false;
        let requestError: DOMException | null = null;

        function rejectOnce(error: unknown): void {
            if (!settled) {
                settled = true;
                reject(error instanceof Error ? error : new Error(String(error)));
            }
        }

        tx.oncomplete = () => {
            if (!settled) {
                settled = true;
                resolve();
            }
        };
        tx.onabort = () => {
            rejectOnce(tx.error ?? requestError ?? new Error('Backup write transaction aborted'));
        };
        tx.onerror = () => {
            const immediateError = tx.error ?? requestError;
            if (immediateError !== null) {
                rejectOnce(immediateError);
            }
        };

        try {
            const request = tx.objectStore(STORE_NAME).put(record);
            request.onerror = () => {
                requestError = request.error;
            };
        } catch (error) {
            try {
                tx.abort();
            } catch (abortError) {
                logger.warn('[writeProjectBackupRecord] Failed to abort transaction after write error:', abortError);
            }
            rejectOnce(error);
        }
    });
}
