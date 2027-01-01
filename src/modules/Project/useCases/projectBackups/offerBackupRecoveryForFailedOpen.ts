import { logger } from '#/infra/logger/appLogger';
import { formatBackupSize, formatBackupTimestamp } from '#/utils/formatBackupDetails';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { findNewestValidProjectBackup } from './findNewestValidProjectBackup';
import { openProjectBackupAsCopy } from './openProjectBackupAsCopy';

type OfferBackupRecoveryInput = {
    projectId?: string;
    projectName: string;
    mode?: 'normal' | 'recovery';
    shouldContinue?: () => boolean;
};

async function findRecoverableBackup(
    projectId: string
): Promise<Awaited<ReturnType<typeof findNewestValidProjectBackup>>> {
    try {
        return await findNewestValidProjectBackup(projectId);
    } catch (error) {
        logger.warn('[offerBackupRecoveryForFailedOpen] Could not inspect automatic backups:', error);
        return null;
    }
}

function openRecoveredBackup(backupId: string, mode: 'normal' | 'recovery' | undefined) {
    if (mode) {
        return openProjectBackupAsCopy(backupId, { mode });
    }
    return openProjectBackupAsCopy(backupId);
}

function mapRecoveryOutcome(
    outcome: Awaited<ReturnType<typeof openProjectBackupAsCopy>>
): 'recovered' | 'cancelled' | 'failed' {
    if (outcome.status === 'committed') {
        return 'recovered';
    }
    if (outcome.status === 'cancelled' || outcome.status === 'aborted') {
        return 'cancelled';
    }
    return 'failed';
}

/**
 * When opening a stored project fails without destroying the current session,
 * check for a verified backup and ask whether to open it as a copy.
 */
export async function offerBackupRecoveryForFailedOpen(
    input: OfferBackupRecoveryInput
): Promise<'recovered' | 'cancelled' | 'unavailable' | 'failed'> {
    if (!input.projectId) {
        return 'unavailable';
    }

    const backup = await findRecoverableBackup(input.projectId);
    if (input.shouldContinue?.() === false) {
        return 'cancelled';
    }
    if (backup === null) {
        return 'unavailable';
    }

    const timestamp = formatBackupTimestamp(backup.createdAt);
    const size = formatBackupSize(backup.byteLength);
    const confirmed = await confirmUser({
        title: `Could not open “${input.projectName}”`,
        message: `A verified automatic backup from ${timestamp} (${size}) is available. Open it as a copy?`,
        confirmLabel: 'Open as Copy',
        cancelLabel: 'Cancel',
    });
    if (!confirmed || input.shouldContinue?.() === false) {
        return 'cancelled';
    }

    const outcome = await openRecoveredBackup(backup.backupId, input.mode);
    return mapRecoveryOutcome(outcome);
}
