import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import {
    projectDirectoryBinding,
    type ProjectDirectoryBinding,
} from '../../../repositories/project/projectDirectoryBinding';
import { pinnedProjectBackups } from '../../projectBackups/pinnedProjectBackups';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

import { pausedProjectDirectoryWrites } from './pausedProjectDirectoryWrites';
import { pendingStartupFolderBinding } from './pendingStartupFolderBinding';

const { detachProjectDirectoryLinks, forgetProjectDirectoryRootForSession, rememberProjectDirectoryRoot } =
    projectDirectoryBinding;

function resolveDetachTarget(
    bootBinding: ProjectDirectoryBinding | null,
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined
): { projectId: string; recentKey: string } | null {
    if (bootBinding) {
        return { projectId: bootBinding.projectId, recentKey: bootBinding.recentKey };
    }
    if (browserFallbackDirectory) {
        return {
            projectId: browserFallbackDirectory.projectId,
            recentKey: getProjectSnapshotKey(browserFallbackDirectory.createdAt),
        };
    }
    return null;
}

function notifyBrowserCopyDecision({ backupFailed, detached }: { backupFailed: boolean; detached: boolean }): void {
    if (backupFailed && !detached) {
        notifyUser(
            'Could not back up the browser copy, so the browser copy was opened instead, and this browser could not clear its saved folder link. The folder was unlinked for this session so its edits are preserved.',
            'warning'
        );
        return;
    }
    if (backupFailed) {
        notifyUser(
            'Could not back up the browser copy, so the browser copy was opened instead and the project folder was left untouched and unlinked.',
            'warning'
        );
        return;
    }
    if (!detached) {
        notifyUser(
            'Opened the browser copy, but this browser could not clear its saved folder link. The folder was unlinked for this session so its edits are preserved.',
            'warning'
        );
        return;
    }
    notifyUser(
        'Opened the browser copy. The project folder was left untouched and unlinked so its edits are preserved.',
        'info'
    );
}

/** Finalize folder-link retention/detachment and backup pinning once a boot folder reopen succeeds. */
export async function settleBootFolderLink({
    detachFolderLink,
    backupFailed,
    bootBinding,
    browserFallbackDirectory,
    preservedBrowserBackupId,
    isTransactionCurrent,
}: {
    detachFolderLink: boolean;
    backupFailed: boolean;
    bootBinding: ProjectDirectoryBinding | null;
    browserFallbackDirectory: PreparedProjectDirectoryRead | undefined;
    preservedBrowserBackupId: string | undefined;
    isTransactionCurrent: () => boolean;
}): Promise<boolean> {
    const detachTarget = detachFolderLink ? resolveDetachTarget(bootBinding, browserFallbackDirectory) : null;
    if (detachTarget) {
        let detached = true;
        try {
            await detachProjectDirectoryLinks(detachTarget.projectId, detachTarget.recentKey);
        } catch (detachError) {
            detached = false;
            forgetProjectDirectoryRootForSession(detachTarget.projectId);
            logger.warn('[loadProject] Failed to detach divergent project folder link:', detachError);
        }
        pausedProjectDirectoryWrites.resume(detachTarget.projectId);
        pendingStartupFolderBinding.clear();
        if (!isTransactionCurrent()) {
            return false;
        }
        notifyBrowserCopyDecision({ backupFailed, detached });
    } else if (bootBinding) {
        // The durable bookmark already owns this folder; a later Save uses it
        // instead of asking for the folder again.
        rememberProjectDirectoryRoot(bootBinding.projectId, bootBinding.root);
        pausedProjectDirectoryWrites.resume(bootBinding.projectId);
        pendingStartupFolderBinding.clear();
    }

    if (preservedBrowserBackupId) {
        pinnedProjectBackups.pin(preservedBrowserBackupId);
        notifyUser(
            'Opened the folder copy. The browser copy was saved in Project Backups so you can open it as a copy.',
            'info'
        );
    }
    return true;
}
