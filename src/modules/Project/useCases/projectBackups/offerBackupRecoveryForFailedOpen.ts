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

    let backup: Awaited<ReturnType<typeof findNewestValidProjectBackup>>;
    try {
        backup = await findNewestValidProjectBackup(input.projectId);
    } catch (error) {
        logger.warn('[offerBackupRecoveryForFailedOpen] Could not inspect automatic backups:', error);
        return 'unavailable';
    }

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

    const outcome = await openProjectBackupAsCopy(backup.backupId, input.mode ? { mode: input.mode } : undefined);
    if (outcome.status === 'committed') {
        return 'recovered';
    }
    if (outcome.status === 'cancelled' || outcome.status === 'aborted') {
        return 'cancelled';
    }
    return 'failed';
}
