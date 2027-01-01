import { preJoinBackup } from '../../ports/preJoinBackupPort';
import { preJoinRecoveryStore } from '../../stores/preJoinRecoveryStore';

/** Clear all removed-peer pre-join recovery entries and release their backup pins. */
export function clearRemovedPeerRecoveries(): void {
    const current = preJoinRecoveryStore.value ?? [];
    if (current.length === 0) {
        return;
    }
    preJoinRecoveryStore.set([]);
    for (const entry of current) {
        if (entry.status === 'available') {
            preJoinBackup.releasePreJoinBackupPin(entry.backupId);
        }
    }
}
