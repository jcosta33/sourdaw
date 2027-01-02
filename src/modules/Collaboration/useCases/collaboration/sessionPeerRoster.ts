import { logger } from '#/infra/logger/appLogger';

import {
    isAcceptablePeerId,
    type PeerId,
    type PeerMessage,
    sanitizePeerColor,
    sanitizePeerName,
} from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';
import { preJoinBackup } from '../../ports/preJoinBackupPort';
import { collaborationStore } from '../../stores/collaborationStore';
import { type CollaborationPeer } from '../collaborationQueries';

import { type InstalledSessionOwner, type SessionOwnerLiveness, type SessionState } from './sessionContracts';
import { sessionIdentity } from './sessionIdentity';
import { sessionPresence } from './sessionPresence';
import { sessionSyncHooks } from './sessionSyncHooks';

/** Shown to a joiner once the host has really gone — by peer-leave or the cleanup timer. */
const HOST_DEPARTED_MESSAGE =
    'The session host disconnected — this session has ended. Your local copy of the project is intact; leave the session to continue working on it.';

/** Shown to a joiner when the host explicitly removes them from the session. */
export const HOST_REMOVED_MESSAGE =
    'The host ended your access to this session. You kept your local copy of the project and can continue working alone.';

const HOST_UNRELATED_PROJECT_MESSAGE =
    'Could not join: the host has a different project open. Your project was not changed.';

/** Cleanup timers for peers that disconnected without sending peer-leave. */
const peerCleanupTimers = new Map<PeerId, ReturnType<typeof setTimeout>>();

const PEER_CLEANUP_DELAY_MS = 15_000;

// -- Internal handlers --

type HandlePeerMessageInput = { peerId: PeerId; message: PeerMessage };
function handlePeerMessage(
    owner: InstalledSessionOwner,
    sessionState: SessionState,
    { peerId, message }: HandlePeerMessageInput,
    onRemovedByHost?: (owner: InstalledSessionOwner) => Promise<void> | void
): void {
    if (owner.revokedPeerIds.has(peerId)) {
        return;
    }
    switch (message.type) {
        case 'crdt-sync':
            handleCrdtSyncPeerMessage(owner, peerId, message);
            return;
        case 'presence':
            handlePresencePeerMessage(peerId, message);
            return;
        case 'peer-info':
            addOrUpdatePeer({ senderPeerId: peerId, peer: message.peer });
            return;
        case 'sync-channel-quarantined':
            handleQuarantinePeerMessage(peerId, message);
            return;
        case 'peer-leave':
            handlePeerLeave(owner, sessionState, peerId, message);
            return;
        case 'peer-removed':
            handlePeerRemoved(owner, peerId, message, onRemovedByHost);
            return;
    }
}

function handlePeerRemoved(
    owner: InstalledSessionOwner,
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'peer-removed' }>,
    onRemovedByHost?: (owner: InstalledSessionOwner) => Promise<void> | void
): void {
    const localPeerId = collaborationStore.value?.localPeerId;
    if (!isHostPeerOfJoinedSession(peerId) || !localPeerId || message.peerId !== localPeerId) {
        return;
    }
    void Promise.resolve(onRemovedByHost?.(owner)).catch((error: unknown) => {
        logger.warn('[Collaboration] Failed to settle teardown after host removal:', error);
    });
}

function handleCrdtSyncPeerMessage(
    owner: InstalledSessionOwner,
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'crdt-sync' }>
): void {
    if (owner.receiver) {
        owner.receiver.receive({ peerId, message });
        return;
    }
    if (message.docId === DOC_ID_ASSET) {
        void owner.assetTransfer?.handleMessage(peerId, message);
        return;
    }
    // A `__permissions__` doc used to be routed to a role manager here. That
    // scaffold is gone; AutomergeSync drops the docId as unknown, so a stale
    // peer's role grant has no effect.
    owner.automergeSync?.handlePeerMessage({ peerId, message });
}

function handlePresencePeerMessage(peerId: PeerId, message: Extract<PeerMessage, { type: 'presence' }>): void {
    // Only surface presence from a peer the store already knows, and bound
    // the sender-supplied display fields so a hostile peer can't blow up
    // overlay rendering with megabyte names/colors.
    const known = collaborationStore.value?.peers.some((param) => param.id === message.data.peerId);
    if (message.data.peerId === peerId && known) {
        const sanitized = sessionPresence.sanitizePresence(message.data);
        for (const listener of sessionPresence.listeners) {
            listener(sanitized);
        }
    }
    updatePeerLastSeen(peerId);
}

function handleQuarantinePeerMessage(
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'sync-channel-quarantined' }>
): void {
    const state = collaborationStore.value;
    if (
        !state ||
        typeof message.peerId !== 'string' ||
        message.peerId.length === 0 ||
        !isAcceptablePeerId(message.peerId)
    ) {
        return;
    }
    const senderIsConnected = state.peers.some((peer) => peer.id === peerId && peer.isConnected);
    if (!senderIsConnected) {
        return;
    }
    const quarantinedPeerId = message.peerId === state.localPeerId ? peerId : message.peerId;
    sessionSyncHooks.setPeerSyncQuarantined(quarantinedPeerId, true);
}

/**
 * As host, tell the joiner the color we assigned it (chosen in acceptAnswer)
 * so it can reconcile its locally-picked color. The joiner recognises a
 * peer-info whose id matches its own localPeerId as its host-assigned record.
 */
function sendAssignedPeerInfo(owner: InstalledSessionOwner, peerId: PeerId): void {
    const hostState = collaborationStore.value;
    if (!hostState?.isHost) {
        return;
    }
    const assigned = hostState.peers.find((param) => param.id === peerId);
    if (!assigned) {
        return;
    }
    void owner.peerManager
        ?.sendCrdtSync({
            peerId,
            message: { type: 'peer-info', peer: { ...assigned, isConnected: true, lastSeen: Date.now() } },
        })
        .catch((error: unknown) => {
            logger.warn('[Collaboration] Failed to send assigned peer-info to', peerId, error);
        });
}

function handlePeerConnected(
    owner: InstalledSessionOwner,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness,
    peerId: PeerId
): void {
    if (owner.revokedPeerIds.has(peerId)) {
        return;
    }
    // Cancel any pending cleanup from a prior disconnect.
    cancelPeerCleanupTimer(peerId);

    // While receiving, `addPeer` would reset the SyncState that go-live adopts.
    if (!owner.receiver) {
        owner.automergeSync?.addPeer(peerId);
    }

    void owner.peerManager
        ?.sendCrdtSync({
            peerId,
            message: { type: 'peer-info', peer: sessionIdentity.getLocalPeerInfo() },
        })
        .catch((error: unknown) => {
            logger.warn('[Collaboration] Failed to send peer-info to', peerId, error);
        });

    sendAssignedPeerInfo(owner, peerId);

    // No role or capability is assigned on connect. Completing the handshake
    // *is* the grant: this peer now has unconditional write access to the
    // project. The host previously auto-granted an `editor` role here, which
    // made the permission machinery look meaningful while never denying
    // anyone — deleted.
    updatePeerConnectionState(peerId, true);

    if (owner.receiver) {
        owner.receiver.hostConnected(peerId);
        return;
    }

    // A reconnect must undo the session-ended state, not just paint over it:
    // the error tells the user the session is finished, and the joiner's
    // playhead is missing from every other peer until its broadcast is
    // restarted. `stopPlayheadBroadcast` first so a live interval can never be
    // orphaned by overwriting its handle.
    const recovered = sessionState.sessionEndedByHostDeparture;
    if (recovered) {
        sessionState.sessionEndedByHostDeparture = false;
        sessionPresence.stopPlayheadBroadcast(sessionState);
        sessionPresence.startPlayheadBroadcast(owner, sessionState, liveness);
    }

    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({
            ...state,
            connectionStatus: 'connected',
            error: recovered && state.error === HOST_DEPARTED_MESSAGE ? null : state.error,
        });
    }
}

/**
 * True when `peerId` is the host of the session this node joined. A host has
 * no host record in its own roster, so this is always false for its session.
 */
function isHostPeerOfJoinedSession(peerId: PeerId): boolean {
    const state = collaborationStore.value;
    return state !== null && !state.isHost && state.peers.some((param) => param.id === peerId && param.isHost);
}

/**
 * Remove a peer that is gone for good, and end the session when it was the
 * host of the session we joined. The host flag must be read before removePeer
 * drops the peer's roster entry.
 */
function removeDepartedPeer(owner: InstalledSessionOwner, sessionState: SessionState, peerId: PeerId): void {
    const hostDeparted = isHostPeerOfJoinedSession(peerId);
    removePeer(owner, peerId);
    if (hostDeparted) {
        endSessionAfterHostDeparture(sessionState);
    }
}

function handlePeerLeave(
    owner: InstalledSessionOwner,
    sessionState: SessionState,
    peerId: PeerId,
    message: Extract<PeerMessage, { type: 'peer-leave' }>
): void {
    // Only honor a self-leave: a peer may remove itself, never a third
    // party. Without this a hostile joiner could eject any other peer by
    // id (closing the underlying connection).
    if (message.peerId !== peerId) {
        return;
    }
    if (isHostPeerOfJoinedSession(peerId)) {
        handleHostDeparture(owner, sessionState, peerId);
        return;
    }
    removePeer(owner, peerId);
}

/** The host is gone for good: it left, or its cleanup timer elapsed. */
function handleHostDeparture(owner: InstalledSessionOwner, sessionState: SessionState, hostPeerId: PeerId): void {
    if (owner.receiver) {
        owner.receiver.hostLost(() => removePeer(owner, hostPeerId));
        return;
    }
    removeDepartedPeer(owner, sessionState, hostPeerId);
}

/**
 * Declare the session over for a joiner whose host has gone for good.
 *
 * Host departure on a joiner ends the session as a matter of fact, not policy:
 * the topology is host-relayed — every joiner's only connection is to the
 * host, so with the host gone no data, presence, or sync can flow and manual
 * SDP signaling offers no rejoin path. Host-relayed collaboration tools
 * surface this as an explicit session-ended state rather than continuing
 * masterless (that is Ableton-Link-style topology, which this is not).
 * Deliberately NOT an auto-leave: the local CRDT copy of the project stays
 * intact (non-destructive) and the user gets an explicit signal instead of a
 * session that silently looks alive.
 */
function endSessionAfterHostDeparture(sessionState: SessionState): void {
    sessionState.sessionEndedByHostDeparture = true;
    sessionPresence.stopPlayheadBroadcast(sessionState);
    const state = collaborationStore.value;
    if (state) {
        collaborationStore.set({ ...state, connectionStatus: 'disconnected', error: HOST_DEPARTED_MESSAGE });
    }
}

function handlePeerDisconnected(
    owner: InstalledSessionOwner,
    sessionState: SessionState,
    liveness: SessionOwnerLiveness,
    peerId: PeerId
): void {
    if (owner.revokedPeerIds.has(peerId)) {
        return;
    }
    owner.automergeSync?.removePeer(peerId);
    updatePeerConnectionState(peerId, false);

    // Schedule removal in case the peer never sends peer-leave (tab crash, etc.).
    //
    // Everything that treats the peer as permanently gone belongs in this
    // callback, not in the immediate path. `onDisconnected` also fires on
    // `connectionState === 'disconnected'`, which W3C WebRTC defines as
    // transient — ICE recovers from it without the data channel ever closing.
    // This timer is what encodes "the peer really went away": it is cancelled
    // in handlePeerConnected the moment the peer comes back.
    const timer = setTimeout(() => {
        peerCleanupTimers.delete(peerId);
        if (!liveness.canWrite(owner)) {
            return;
        }
        if (isHostPeerOfJoinedSession(peerId)) {
            handleHostDeparture(owner, sessionState, peerId);
            return;
        }
        removePeer(owner, peerId);
    }, PEER_CLEANUP_DELAY_MS);
    peerCleanupTimers.set(peerId, timer);

    const state = collaborationStore.value;
    // A joiner still receiving stays `connecting` until it goes live or gives up.
    if (!state || owner.receiver) {
        return;
    }

    const anyConnected = state.peers.some((param) => param.isConnected && param.id !== peerId);
    if (!anyConnected && state.peers.length > 0) {
        collaborationStore.set({ ...state, connectionStatus: 'disconnected' });
    }
}

type AddOrUpdatePeerInput = { senderPeerId: PeerId; peer: CollaborationPeer };

function addOrUpdatePeer({ senderPeerId, peer }: AddOrUpdatePeerInput): void {
    const current = collaborationStore.value;
    if (!current) {
        return;
    }

    // The id is sender-controlled and is stored, keyed on, and rendered
    // downstream. Refuse an over-length one outright rather than truncating
    // it: an id is an identity key, and a cut id would collide with another
    // peer's record. See isAcceptablePeerId.
    if (!isAcceptablePeerId(peer.id)) {
        logger.warn('[Collaboration] Ignoring a peer-info with an over-length peer id from', senderPeerId);
        return;
    }

    // A peer-info describing *us* is the host's color assignment for this node.
    // Adopt the assigned color so we render the same color others see, instead
    // of the one we picked locally on join. Don't add ourselves to the peer
    // list.
    if (peer.id === current.localPeerId) {
        const senderIsHost = current.peers.some((param) => param.id === senderPeerId && param.isHost);
        if (!current.isHost && senderIsHost && peer.color) {
            const assignedColor = sanitizePeerColor(peer.color);
            if (assignedColor !== current.localColor) {
                collaborationStore.set({ ...current, localColor: assignedColor });
            }
        }
        return;
    }

    // A peer may not promote itself (or anyone) to host via peer-info. Host
    // authority is established locally at join/accept time; an incoming
    // peer-info can confirm an existing host flag but never grant a new one.
    // Functional update so concurrent peer-list writes compose rather than
    // clobber.
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        const existingIndex = state.peers.findIndex((param) => param.id === peer.id);
        const trustedIsHost = state.peers[existingIndex]?.isHost === true;
        let syncHealth: CollaborationPeer['syncHealth'] = 'converging';
        if (state.quarantinedPeerIds.includes(peer.id) || peer.syncHealth === 'diverged') {
            syncHealth = 'diverged';
        }
        // Bound the sender-controlled display fields with the same limits
        // presence uses — peer-info is just another identity ingress, and this
        // record renders in the peer list and presence overlay.
        const merged: CollaborationPeer = {
            ...peer,
            name: sanitizePeerName(peer.name),
            color: sanitizePeerColor(peer.color),
            isHost: trustedIsHost,
            isConnected: true,
            lastSeen: Date.now(),
            syncHealth,
        };
        if (existingIndex >= 0) {
            const peers = state.peers.map((param) => (param.id === peer.id ? merged : param));
            return { ...state, peers };
        }
        return { ...state, peers: [...state.peers, merged] };
    });
}

/**
 * Remove a peer that is durably gone — it left, or its cleanup timer elapsed.
 *
 * `automergeSync.forgetPeer`, not `removePeer`: this is the only place that
 * decides a peer really went away, so it is the only place allowed to reopen
 * a sync channel that was closed against it. The immediate disconnect path
 * also fires on the transient ICE `disconnected` state.
 */
function removePeer(owner: InstalledSessionOwner, peerId: PeerId): void {
    const preJoinRecord = owner.peerPreJoinBackups.get(peerId);
    if (preJoinRecord) {
        owner.peerPreJoinBackups.delete(peerId);
        if (preJoinRecord.status === 'captured') {
            preJoinBackup.releasePreJoinBackupPin(preJoinRecord.backupId);
        }
    }
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.filter((param) => param.id !== peerId),
            quarantinedPeerIds: state.quarantinedPeerIds.filter((param) => param !== peerId),
        };
    });
    owner.automergeSync?.forgetPeer(peerId);
    owner.peerManager?.removePeer(peerId);
}

/**
 * Disconnect a peer whose project was refused. The message is set after the
 * removal so nothing on that path can erase it.
 */
function disconnectUnrelatedPeer(owner: InstalledSessionOwner, peerId: PeerId): void {
    if (owner.refusedPeerIds.has(peerId)) {
        return;
    }
    owner.refusedPeerIds.add(peerId);

    const state = collaborationStore.value;
    const peer = state?.peers.find((param) => param.id === peerId);
    const refusedHost = state?.isHost === false && peer?.isHost === true;
    const name = sanitizePeerName(peer?.name ?? 'a peer');

    removePeer(owner, peerId);

    if (refusedHost) {
        collaborationStore.update((current) =>
            current ? { ...current, connectionStatus: 'disconnected', error: HOST_UNRELATED_PROJECT_MESSAGE } : current
        );
        return;
    }
    sessionSyncHooks.setCollaborationError(
        `Disconnected ${name}: they have a different project open, so their changes were not added. Your project was not changed.`
    );
}

function updatePeerLastSeen(peerId: PeerId): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.map((param) => (param.id === peerId ? { ...param, lastSeen: Date.now() } : param)),
        };
    });
}

function updatePeerConnectionState(peerId: PeerId, isConnected: boolean): void {
    collaborationStore.update((state) => {
        if (!state) {
            return state;
        }
        return {
            ...state,
            peers: state.peers.map((param) =>
                param.id === peerId ? { ...param, isConnected, lastSeen: Date.now() } : param
            ),
        };
    });
}

function cancelPeerCleanupTimer(peerId: PeerId): void {
    const timer = peerCleanupTimers.get(peerId);
    if (timer !== undefined) {
        clearTimeout(timer);
        peerCleanupTimers.delete(peerId);
    }
}

function clearPeerCleanupTimers(): void {
    for (const timer of peerCleanupTimers.values()) {
        clearTimeout(timer);
    }
    peerCleanupTimers.clear();
}

/** Peer transport callbacks, roster bookkeeping and host-departure session ending. */
export const sessionPeerRoster = {
    handlePeerMessage,
    handlePeerConnected,
    handlePeerDisconnected,
    disconnectUnrelatedPeer,
    isHostPeerOfJoinedSession,
    removeDepartedPeer,
    endSessionAfterHostDeparture,
    addOrUpdatePeer,
    removePeer,
    updatePeerLastSeen,
    updatePeerConnectionState,
    cancelPeerCleanupTimer,
    clearPeerCleanupTimers,
};
