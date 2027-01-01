import { logger } from '#/infra/logger/appLogger';

import { createCollaborationError } from '../../errors/CollaborationError';
import { type CollaborationState, type PeerId } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';

import { type InstalledSessionOwner } from './sessionContracts';
import { sessionRuntimePrimitives as runtime } from './sessionManagement';

const PEER_REMOVED_SEND_TIMEOUT_MS = 500;

function assertHostCanRemovePeer(
    owner: InstalledSessionOwner | null,
    state: CollaborationState | null,
    peerId: PeerId
): owner is InstalledSessionOwner {
    if (!owner || !runtime.canWrite(owner) || !state?.isEnabled) {
        throw createCollaborationError('No active session');
    }
    if (!state.isHost) {
        throw createCollaborationError('Only the host can remove peers from the session');
    }
    const listedPeer = state.peers.find((peer) => peer.id === peerId);
    if (peerId === state.localPeerId || listedPeer?.isHost) {
        throw createCollaborationError('Cannot remove the session host');
    }
    if (owner.revokedPeerIds.has(peerId)) {
        return false;
    }
    const transportPeer = owner.peerManager?.getPeer(peerId);
    return Boolean(listedPeer || transportPeer);
}

async function notifyPeerRemoved(
    peerManager: InstalledSessionOwner['peerManager'],
    peerId: PeerId
): Promise<void> {
    if (!peerManager) {
        return;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const sendPromise = peerManager
        .sendCrdtSyncBuffered({ peerId, message: { type: 'peer-removed', peerId } })
        .catch((error: unknown) => {
            logger.warn('[Collaboration] Failed to notify removed peer before closing connection:', error);
        });
    const timeoutPromise = new Promise<void>((resolve) => {
        timeoutId = setTimeout(resolve, PEER_REMOVED_SEND_TIMEOUT_MS);
    });
    try {
        await Promise.race([sendPromise, timeoutPromise]);
    } finally {
        if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
        }
    }
}

/**
 * Remove a non-host peer from the active collaboration session.
 *
 * Revokes the peer and its invite ID immediately so in-flight and future
 * messages or re-answers from them are dropped, cancels in-flight asset
 * transfers in both directions, notifies the peer before closing its
 * connection, and updates host connection status when no peers remain.
 */
export async function removePeerFromSession(peerId: PeerId): Promise<void> {
    const owner = runtime.captureOwner();
    if (!assertHostCanRemovePeer(owner, collaborationStore.value, peerId)) {
        return;
    }

    owner.revokedPeerIds.add(peerId);
    const inviteId = owner.peerInviteIds.get(peerId);
    if (inviteId) {
        owner.revokedPendingInviteIds.add(inviteId);
        owner.peerInviteIds.delete(peerId);
    }
    if (runtime.state.pendingInviteId === peerId) {
        runtime.state.pendingInviteId = null;
    }
    owner.automergeSync?.refusePeer(peerId);
    owner.assetTransfer?.cancelPeerTransfers(peerId);
    runtime.cancelPeerCleanupTimer(peerId);

    await notifyPeerRemoved(owner.peerManager, peerId);

    if (!runtime.canWrite(owner)) {
        return;
    }

    runtime.removePeer(owner, peerId);

    const current = collaborationStore.value;
    if (current?.isEnabled && current.isHost && !current.peers.some((peer) => peer.isConnected)) {
        collaborationStore.set({ ...current, connectionStatus: 'disconnected' });
    }
}
