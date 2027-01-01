import { logger } from '#/infra/logger/appLogger';
import { inspectCheckpointRootMedia } from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { type ProjectBackupRecord } from '../../../repositories/projectBackups/projectBackupTypes';
import { writeProjectBackupRecord } from '../../../repositories/projectBackups/writeProjectBackupRecord';
import { hashBackupBytes } from '../../projectBackups/hashBackupBytes';
import { readProjectBackup } from '../../projectBackups/readProjectBackup';
import { type PreparedProjectDirectoryRead } from '../projectDirectoryRead';

export type BootDirectorySourceDecision =
    | { mode: 'aborted' }
    | { mode: 'folder'; preservedBrowserBackupId?: string }
    | { mode: 'browser'; markDirty: boolean; detachFolderLink: boolean; backupFailed?: boolean };

async function preserveDivergentBrowserBackup({
    directory,
    storedRootBytes,
    storedProjectName,
    canProceedBeforeSwitch,
}: {
    directory: PreparedProjectDirectoryRead;
    storedRootBytes: Uint8Array;
    storedProjectName: string;
    canProceedBeforeSwitch: () => boolean;
}): Promise<BootDirectorySourceDecision> {
    try {
        const sha256 = await hashBackupBytes(storedRootBytes);
        const { audioBufferIds } = await inspectCheckpointRootMedia({ rootBytes: storedRootBytes });
        if (!canProceedBeforeSwitch()) {
            return { mode: 'aborted' };
        }

        const backupId = crypto.randomUUID();
        const record: ProjectBackupRecord = {
            backupId,
            projectId: directory.projectId,
            projectName: storedProjectName,
            createdAt: Date.now(),
            projectRevision: '',
            byteLength: storedRootBytes.byteLength,
            sha256,
            audioBufferIds,
            audioOwnershipToken: '',
            storageLocation: 'browser',
            rootBytes: storedRootBytes,
        };
        await writeProjectBackupRecord(record);
        const verified = await readProjectBackup(backupId);
        if (!verified) {
            throw new Error('Stored project backup could not be verified');
        }
        if (!canProceedBeforeSwitch()) {
            return { mode: 'aborted' };
        }
        return { mode: 'folder', preservedBrowserBackupId: backupId };
    } catch (error) {
        if (!canProceedBeforeSwitch()) {
            return { mode: 'aborted' };
        }
        logger.warn('[resolveBootDirectorySource] Failed to preserve browser copy before opening folder:', error);
        return { mode: 'browser', markDirty: true, detachFolderLink: true, backupFailed: true };
    }
}

async function resolveDivergentBootDirectorySource({
    directory,
    contentDiffers,
    storedRootBytes,
    storedProjectName,
    canProceedBeforeSwitch,
}: {
    directory: PreparedProjectDirectoryRead;
    contentDiffers: boolean;
    storedRootBytes: Uint8Array;
    storedProjectName: string;
    canProceedBeforeSwitch: () => boolean;
}): Promise<BootDirectorySourceDecision> {
    if (!contentDiffers) {
        return { mode: 'browser', markDirty: false, detachFolderLink: false };
    }

    const openFolderCopy = await confirmUser({
        title: `Two different copies of “${directory.projectName}”`,
        message:
            'The copy in this browser and the copy in the project folder have different edits that cannot be combined automatically. If you open the folder copy, the browser copy is saved in Project Backups so you can open it as a copy. If you open the browser copy, the folder stays untouched and unlinked.',
        confirmLabel: 'Open folder copy',
        cancelLabel: 'Open browser copy',
    });
    if (!canProceedBeforeSwitch()) {
        return { mode: 'aborted' };
    }
    if (!openFolderCopy) {
        return { mode: 'browser', markDirty: true, detachFolderLink: true };
    }
    return preserveDivergentBrowserBackup({
        directory,
        storedRootBytes,
        storedProjectName,
        canProceedBeforeSwitch,
    });
}

/** Decide whether boot directory reopen should use the folder copy, keep the browser copy, or prompt on divergence. */
export async function resolveBootDirectorySource({
    directory,
    explicit,
    canProceedBeforeSwitch,
}: {
    directory: PreparedProjectDirectoryRead;
    explicit: boolean;
    canProceedBeforeSwitch: () => boolean;
}): Promise<BootDirectorySourceDecision> {
    if (explicit || !directory.compareWithStored) {
        return { mode: 'folder' };
    }

    const comparison = await directory.compareWithStored();
    if (!canProceedBeforeSwitch()) {
        return { mode: 'aborted' };
    }

    switch (comparison.status) {
        case 'no-stored-project':
        case 'different-project':
        case 'external-ahead':
            return { mode: 'folder' };
        case 'equal':
            return { mode: 'browser', markDirty: false, detachFolderLink: false };
        case 'stored-ahead':
            return { mode: 'browser', markDirty: comparison.contentDiffers, detachFolderLink: false };
        case 'divergent':
            return resolveDivergentBootDirectorySource({
                directory,
                contentDiffers: comparison.contentDiffers,
                storedRootBytes: comparison.storedRootBytes,
                storedProjectName: comparison.storedProjectName,
                canProceedBeforeSwitch,
            });
    }
}
