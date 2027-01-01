import { logger } from '#/infra/logger/appLogger';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { preJoinBackup, type PreJoinBackupOpenResult } from '../../ports/preJoinBackupPort';
import { preJoinRecoveryStore } from '../../stores/preJoinRecoveryStore';

export type OpenRemovedPeerPreJoinCopyResult = PreJoinBackupOpenResult | { status: 'unavailable' };

/**
 * Open a new project copy from the snapshot captured before the removed peer
 * joined, keeping the current project intact (saved first by Project).
 */
export async function openRemovedPeerPreJoinCopy(peerId: string): Promise<OpenRemovedPeerPreJoinCopyResult> {
    const entry = preJoinRecoveryStore.value.find((item) => item.peerId === peerId);
    if (!entry || entry.status !== 'available') {
        return { status: 'unavailable' };
    }

    let result: PreJoinBackupOpenResult;
    try {
        result = await preJoinBackup.openPreJoinBackupAsCopy({
            backupId: entry.backupId,
            copyLabel: `Before ${entry.peerName} joined`,
        });
    } catch (error) {
        logger.warn('[Collaboration] Failed to open pre-join recovery copy:', error);
        notifyUser(`Could not open the pre-join copy for ${entry.peerName}.`, 'error');
        return { status: 'failed' };
    }

    if (result.status === 'committed') {
        const stillPresent = preJoinRecoveryStore.value.some(
            (item) => item.peerId === peerId && item.status === 'available' && item.backupId === entry.backupId
        );
        if (stillPresent) {
            preJoinRecoveryStore.set(preJoinRecoveryStore.value.filter((item) => item.peerId !== peerId));
            preJoinBackup.releasePreJoinBackupPin(entry.backupId);
        }
        notifyUser(`Opened "${result.projectName}" as a separate copy.`, 'info');
        return result;
    }

    if (result.status === 'unverified') {
        notifyUser(`The pre-join snapshot for ${entry.peerName} could not be verified.`, 'error');
    } else if (result.status === 'failed') {
        notifyUser(`Could not open the pre-join copy for ${entry.peerName}.`, 'error');
    }

    return result;
}
