import { logger } from '#/infra/logger/appLogger';

import { openProjectBackupsDatabase } from './openProjectBackupsDatabase';

const STORE_NAME = 'backups';

/** Delete a project backup record by its backupId, resolving when committed. */
export async function deleteProjectBackupRecord(backupId: string): Promise<void> {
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
            rejectOnce(tx.error ?? requestError ?? new Error('Backup delete transaction aborted'));
        };
        tx.onerror = () => {
            const immediateError = tx.error ?? requestError;
            if (immediateError !== null) {
                rejectOnce(immediateError);
            }
        };

        try {
            const request = tx.objectStore(STORE_NAME).delete(backupId);
            request.onerror = () => {
                requestError = request.error;
            };
        } catch (error) {
            try {
                tx.abort();
            } catch (abortError) {
                logger.warn('[deleteProjectBackupRecord] Failed to abort transaction after delete error:', abortError);
            }
            rejectOnce(error);
        }
    });
}
