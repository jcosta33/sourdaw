import { logger } from '#/infra/logger/appLogger';
import { releaseCheckpointAudioRetention } from '#/modules/AudioEngine/useCases';

import { deleteProjectBackupRecord } from '../../repositories/projectBackups/deleteProjectBackupRecord';
import { deleteProjectFolderBackup } from '../../repositories/projectBackups/deleteProjectFolderBackup';
import { listProjectBackupMetadata } from '../../repositories/projectBackups/listProjectBackupMetadata';
import { pausedProjectDirectoryWrites } from '../projectPersistence/helpers/pausedProjectDirectoryWrites';

import { pinnedProjectBackups } from './pinnedProjectBackups';

import type { ProjectBackupMetadata } from '../../repositories/projectBackups/projectBackupTypes';

type PendingRetentionRelease = {
    checkpointId: string;
    projectOwnerId: string;
    ownershipToken: string;
};

const pendingRetentionReleases: PendingRetentionRelease[] = [];

async function pruneSingleExcessBackup(old: ProjectBackupMetadata): Promise<void> {
    if (pinnedProjectBackups.isPinned(old.backupId)) {
        return;
    }
    try {
        await deleteProjectBackupRecord(old.backupId);
    } catch (deleteError) {
        logger.warn('[createProjectBackup] Failed to delete pruned backup record:', old.backupId, deleteError);
        return;
    }

    if (old.folderFileName && !pausedProjectDirectoryWrites.isPaused(old.projectId)) {
        try {
            await deleteProjectFolderBackup({ projectId: old.projectId, fileName: old.folderFileName });
        } catch (folderError) {
            logger.warn('[createProjectBackup] Failed to delete pruned folder backup:', folderError);
        }
    }

    const releaseInput: PendingRetentionRelease = {
        checkpointId: old.backupId,
        projectOwnerId: old.projectId,
        ownershipToken: old.audioOwnershipToken,
    };
    try {
        await releaseCheckpointAudioRetention(releaseInput);
    } catch (releaseError) {
        logger.warn(
            '[createProjectBackup] Failed to release pruned audio retention; queued retry:',
            old.backupId,
            releaseError
        );
        pendingRetentionReleases.push(releaseInput);
    }
}

export const backupRetentionPruner = {
    async drainPendingReleases(): Promise<void> {
        if (pendingRetentionReleases.length === 0) {
            return;
        }
        const snapshot = pendingRetentionReleases.splice(0, pendingRetentionReleases.length);
        for (const entry of snapshot) {
            try {
                await releaseCheckpointAudioRetention(entry);
            } catch (error) {
                logger.warn(
                    '[createProjectBackup] Retry release of pruned retention failed:',
                    entry.checkpointId,
                    error
                );
                pendingRetentionReleases.push(entry);
            }
        }
    },

    async pruneExcessBackups(projectId: string, newestBackupId: string, maxCount: number): Promise<void> {
        const keepCount = Math.max(1, Math.floor(maxCount));
        const all = await listProjectBackupMetadata(projectId);
        const retainedIds = new Set<string>([newestBackupId]);
        let unpinnedKept = pinnedProjectBackups.isPinned(newestBackupId) ? 0 : 1;
        for (const entry of all) {
            if (pinnedProjectBackups.isPinned(entry.backupId)) {
                retainedIds.add(entry.backupId);
            } else if (entry.backupId !== newestBackupId && unpinnedKept < keepCount) {
                retainedIds.add(entry.backupId);
                unpinnedKept += 1;
            }
        }

        for (const old of all) {
            if (!retainedIds.has(old.backupId)) {
                await pruneSingleExcessBackup(old);
            }
        }
    },
};
