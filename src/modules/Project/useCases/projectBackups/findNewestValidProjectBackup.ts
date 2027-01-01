import { logger } from '#/infra/logger/appLogger';
import { inspectCheckpointRootMedia } from '#/modules/CrdtDocument/useCases';

import { listProjectBackups } from './listProjectBackups';
import { readProjectBackup } from './readProjectBackup';

import type { ProjectBackupMetadata } from '../../repositories/projectBackups/projectBackupTypes';

/**
 * Return the newest stored backup for `projectId` whose byte length, SHA-256
 * digest, and CRDT root media structure all verify, or `null` if none pass.
 */
export async function findNewestValidProjectBackup(projectId: string): Promise<ProjectBackupMetadata | null> {
    if (!projectId) {
        return null;
    }

    const backups = await listProjectBackups(projectId);
    for (const entry of backups) {
        try {
            const record = await readProjectBackup(entry.backupId);
            if (record === null || record.rootBytes.byteLength === 0) {
                logger.warn('[findNewestValidProjectBackup] Backup failed integrity verification:', entry.backupId);
                continue;
            }
            await inspectCheckpointRootMedia({ rootBytes: record.rootBytes });
            return entry;
        } catch (error) {
            logger.warn('[findNewestValidProjectBackup] Backup failed root verification:', entry.backupId, error);
        }
    }

    return null;
}
