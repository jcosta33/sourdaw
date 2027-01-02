import { preJoinBackup } from '../../ports/preJoinBackupPort';
import { preJoinRecoveryStore } from '../../stores/preJoinRecoveryStore';

/** Dismiss a single removed-peer pre-join recovery entry and release its backup pin. */
export function dismissRemovedPeerRecovery(peerId: string): void {
    const current = preJoinRecoveryStore.value ?? [];
    const entry = current.find((item) => item.peerId === peerId);
    if (!entry) {
        return;
    }
    preJoinRecoveryStore.set(current.filter((item) => item.peerId !== peerId));
    if (entry.status === 'available') {
        preJoinBackup.releasePreJoinBackupPin(entry.backupId);
    }
}
