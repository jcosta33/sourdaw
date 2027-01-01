import { logger } from '#/infra/logger/appLogger';
import { DOC_BRANCHES, DOC_PREFIX_ROOT } from '#/modules/CrdtDocument/useCases';
import { getSettledProjectId, getSettledProjectIdentity } from '#/modules/Project/stores';

import { type PeerId } from '../../models/CollaborationTypes';
import { collaborationStore } from '../../stores/collaborationStore';
import { type AutomergeSyncHooks } from '../automergeSync';

import { type InstalledSessionOwner, type SessionOwnerLiveness } from './sessionContracts';

/** Surface an error to the user via the collaboration store. */
function setCollaborationError(message: string): void {
    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({ ...state, error: message });
    }
}

/**
 * Record or retire a peer whose sync channel this node has closed.
 *
 * Deliberately not the `error` field. That slot holds one string, every
 * writer overwrites it without severity, and `clearCollaborationFailure`
 * nulls it from routine paths — a delivered audio asset, a new joiner being
 * admitted. A closed sync channel is the one condition here that never
 * resolves itself, and it stays true while the peer sits in the list looking
 * connected, so it lives in its own field that routine traffic cannot erase.
 */
function setPeerSyncQuarantined(peerId: PeerId, isQuarantined: boolean): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        const alreadyListed = state.quarantinedPeerIds.includes(peerId);
        const syncHealth = isQuarantined ? 'diverged' : 'converging';
        const peerNeedsUpdate = state.peers.some((peer) => peer.id === peerId && peer.syncHealth !== syncHealth);
        if (alreadyListed === isQuarantined && !peerNeedsUpdate) {
            return state;
        }
        let quarantinedPeerIds = state.quarantinedPeerIds;
        if (alreadyListed !== isQuarantined) {
            if (isQuarantined) {
                quarantinedPeerIds = [...state.quarantinedPeerIds, peerId];
            } else {
                quarantinedPeerIds = state.quarantinedPeerIds.filter((param) => param !== peerId);
            }
        }
        return {
            ...state,
            peers: state.peers.map((peer) => (peer.id === peerId ? { ...peer, syncHealth } : peer)),
            quarantinedPeerIds,
        };
    });
}

function reportSyncChannelQuarantine(owner: InstalledSessionOwner, quarantinedPeerId: PeerId): void {
    const peerManager = owner.peerManager;
    if (!peerManager) {
        return;
    }

    for (const peerId of peerManager.getConnectedPeerIds()) {
        void peerManager
            .sendCrdtSync({
                peerId,
                message: { type: 'sync-channel-quarantined', peerId: quarantinedPeerId },
            })
            .catch((error: unknown) => {
                logger.warn('[Collaboration] Failed to report quarantined sync channel to', peerId, error);
            });
    }
}

function buildSyncAcceptanceHooks(
    owner: InstalledSessionOwner,
    liveness: SessionOwnerLiveness
): Pick<AutomergeSyncHooks, 'captureSyncAcceptance' | 'canApplySync' | 'getProtectedProjectId'> {
    return {
        captureSyncAcceptance: ({ peerId, docId }) => {
            if (!liveness.canWrite(owner) || owner.revokedPeerIds.has(peerId)) {
                return { accepted: false, senderIsHost: false };
            }
            const state = collaborationStore.value;
            const senderIsHost = state?.peers.some((peer) => peer.id === peerId && peer.isHost) ?? false;
            return {
                accepted: senderIsHost || docId !== DOC_BRANCHES,
                senderIsHost,
                protectedProjectIdentity:
                    state && docId === DOC_PREFIX_ROOT && !senderIsHost ? getSettledProjectIdentity() : undefined,
            };
        },
        canApplySync: (peerId: PeerId, docId: string) => {
            if (!liveness.canWrite(owner) || owner.revokedPeerIds.has(peerId)) {
                return false;
            }
            // The host is the session authority: its syncs always apply.
            const senderIsHost =
                collaborationStore.value?.peers.some((param) => param.id === peerId && param.isHost) ?? false;
            if (senderIsHost) {
                return true;
            }
            // Branch metadata is host-authoritative. A non-host sender may never
            // rewrite every joiner's branch list. This is a structural
            // single-writer rule for one document, not a per-peer permission:
            // every other document stays open to write.
            if (docId === DOC_BRANCHES) {
                return false;
            }
            return true;
        },
        getProtectedProjectId: ({ peerId, docId }) => {
            if (!liveness.canWrite(owner)) {
                return undefined;
            }
            const state = collaborationStore.value;
            if (!state || docId !== DOC_PREFIX_ROOT) {
                return undefined;
            }
            const senderIsHost = state.peers.some((peer) => peer.id === peerId && peer.isHost);
            return senderIsHost ? undefined : getSettledProjectId();
        },
    };
}

/**
 * Build the hooks AutomergeSync uses to (1) keep branch metadata
 * host-authoritative and (2) surface persistence failures.
 *
 * There is deliberately no per-peer permission check here. An invite string
 * (`generateInvite`) grants unconditional write access to the project: any
 * peer that completes the WebRTC handshake may mutate the root document and
 * any branch content document, with no role, capability or approval step in
 * between. A role scaffold with `viewer` and `transport-controller` tiers used
 * to sit at this call site, was never reachable (`editor` was the only state
 * ever granted), and was deleted rather than left implying an enforcement that
 * did not exist. Restricting what a peer may do requires building and
 * enforcing a real permission model, not re-reading a role off the sync path.
 */
function buildAutomergeSyncHooks(
    owner: InstalledSessionOwner,
    liveness: SessionOwnerLiveness,
    disconnectUnrelatedPeer: (owner: InstalledSessionOwner, peerId: PeerId) => void
): AutomergeSyncHooks {
    return {
        ...buildSyncAcceptanceHooks(owner, liveness),
        onPersistError: () => {
            if (liveness.canWrite(owner)) {
                setCollaborationError('Failed to save received changes locally.');
            }
        },
        prepareSyncPersistence: ({ docId, projectId, senderIsHost }) => {
            if (!liveness.canWrite(owner)) {
                return Promise.reject(new Error('Collaboration session was superseded'));
            }
            if (senderIsHost && docId === DOC_PREFIX_ROOT && projectId) {
                return owner.synchronizeAssetOwner?.(projectId);
            }
            return undefined;
        },
        onPostPersistError: () => {
            if (liveness.canWrite(owner)) {
                setCollaborationError('Could not update ownership of shared audio. Restarting safely retries it.');
            }
        },
        onSendError: ({ peerId }) => {
            // The peer is still connected but has not received these changes.
            // Saying so is the whole point: the alternative is a session that
            // looks healthy while the other side silently falls behind.
            // A send cut off by refusing or removing a peer must not replace that message.
            if (liveness.canWrite(owner) && !owner.refusedPeerIds.has(peerId) && !owner.revokedPeerIds.has(peerId)) {
                setCollaborationError('Could not send project changes to a peer — they may be out of date.');
            }
        },
        onSyncQuarantine: ({ peerId }) => {
            if (!liveness.canWrite(owner)) {
                return;
            }
            setPeerSyncQuarantined(peerId, true);
            reportSyncChannelQuarantine(owner, peerId);
        },
        onSyncQuarantineLifted: ({ peerId }) => {
            if (liveness.canWrite(owner)) {
                setPeerSyncQuarantined(peerId, false);
            }
        },
        onUnrelatedProject: ({ peerId }) => {
            if (liveness.canWrite(owner)) {
                disconnectUnrelatedPeer(owner, peerId);
            }
        },
    };
}

/** Automerge sync authority hooks plus the store-backed sync health fields. */
export const sessionSyncHooks = {
    buildAutomergeSyncHooks,
    setCollaborationError,
    setPeerSyncQuarantined,
};
