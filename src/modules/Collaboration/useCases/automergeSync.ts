import { subscribeToCrdtChanges } from '#/modules/CrdtDocument/useCases';

import { type AutomergeSyncHooks, type PeerSyncTransport } from './automergeSyncContracts';
import { AutomergeSyncInbound } from './automergeSyncInbound';
import { AutomergeSyncOutbound } from './automergeSyncOutbound';
import { AutomergeSyncPeerState } from './automergeSyncPeerState';
import { AutomergeSyncPersistence } from './automergeSyncPersistence';
import { AutomergeSyncSanitation } from './automergeSyncSanitation';

import type { PeerId, PeerMessage } from '../models/CollaborationTypes';
import type { Doc, SyncState } from '@automerge/automerge';

export type { AutomergeSyncHooks } from './automergeSyncContracts';

/**
 * Manages the Automerge sync protocol for all connected peers.
 *
 * Each peer has its own SyncState per document that tracks what they've seen.
 * When any local document changes, we generate sync messages for each peer.
 * When we receive a sync message, we apply it and hydrate stores.
 *
 * Documents synced:
 *  - `root` — the primary project document
 *  - `__branches__` — session-scoped branch metadata (created/removed by sessionManagement)
 *  - `branch_*` — branch content documents (created by crdtBranching)
 *
 * This class is the public entry and lifecycle owner. Agreement state, send
 * ordering, sanitation recovery, durable handoff and inbound acceptance are
 * separate owners composed here; none of them imports this module back.
 */
export class AutomergeSync {
    private peerState: AutomergeSyncPeerState;
    private outbound: AutomergeSyncOutbound;
    private sanitation: AutomergeSyncSanitation;
    private persistence: AutomergeSyncPersistence;
    private inbound: AutomergeSyncInbound;
    private unsubscribeFromChanges: (() => void) | null = null;
    /**
     * Guard set while a received remote sync is being written into the
     * repository. The change subscription checks it and skips re-broadcasting
     * so a received sync doesn't bounce straight back to every peer. Safe as a
     * flag here because the write it brackets is synchronous.
     */
    private isApplyingRemoteSync = false;
    private lifecycleGeneration = 0;

    constructor(peerManager: PeerSyncTransport, hooks: AutomergeSyncHooks = {}) {
        this.peerState = new AutomergeSyncPeerState();
        this.outbound = new AutomergeSyncOutbound({
            transport: peerManager,
            peerState: this.peerState,
            hooks,
            isChannelClosed: (peerId, docId) => this.sanitation.isChannelClosed(peerId, docId),
            getGeneration: () => this.lifecycleGeneration,
        });
        this.persistence = new AutomergeSyncPersistence({
            hooks,
            getGeneration: () => this.lifecycleGeneration,
            scheduleAcceptedSyncProgress: (input) => this.outbound.scheduleAcceptedSyncProgress(input),
        });
        this.sanitation = new AutomergeSyncSanitation({
            hooks,
            peerState: this.peerState,
            runWithRemoteApplication: (callback) => this.runWithRemoteApplication(callback),
            forgetDocument: (docId) => {
                this.peerState.forgetDocument(docId);
                this.outbound.forgetDocument(docId);
            },
            queueDocSyncToPeer: (input) => this.outbound.queueDocSyncToPeer(input),
        });
        this.inbound = new AutomergeSyncInbound({
            hooks,
            peerState: this.peerState,
            outbound: this.outbound,
            sanitation: this.sanitation,
            persistence: this.persistence,
            getGeneration: () => this.lifecycleGeneration,
            runWithRemoteApplication: (callback) => this.runWithRemoteApplication(callback),
        });
    }

    /** Start syncing: subscribe to local document changes. */
    start(): void {
        // Idempotent: a second start() must not leak the prior subscription.
        // Tear the existing one down before re-subscribing.
        if (this.unsubscribeFromChanges) {
            this.unsubscribeFromChanges();
            this.unsubscribeFromChanges = null;
        }
        this.unsubscribeFromChanges = subscribeToCrdtChanges((docId) => {
            // While applying a received remote sync, the resulting repository
            // change must not be re-broadcast — that would echo every received
            // message back to all peers and form a sync loop.
            if (this.isApplyingRemoteSync) {
                return;
            }
            // §138.1 — If the repository tells us which doc changed,
            // skip the per-peer generateSyncMessage for every other
            // doc and only sync the one that actually moved. Bulk
            // operations (no hint) still fall back to the full sweep.
            if (docId !== undefined) {
                this.outbound.sendDocSyncToAllPeers(docId);
            } else {
                this.outbound.sendSyncToAllPeers();
            }
        });
    }

    /** Stop syncing and clean up. */
    stop(): void {
        this.lifecycleGeneration += 1;
        if (this.unsubscribeFromChanges) {
            this.unsubscribeFromChanges();
            this.unsubscribeFromChanges = null;
        }
        this.peerState.clear();
        this.outbound.clear();
        this.sanitation.clear();
    }

    /** Wait for every received persistence attempt and report its durable outcome. */
    flushPersistence(): Promise<{ status: 'settled' } | { status: 'retry-required'; error: unknown }> {
        return this.persistence.flushPersistence();
    }

    /** Retry unresolved persistence and handoff work against the current outgoing root. */
    settleDurableTeardown(): Promise<void> {
        return this.persistence.settleDurableTeardown();
    }

    /** Initialize sync state for a new peer and send initial sync. */
    addPeer(peerId: PeerId): void {
        this.peerState.set(peerId, new Map());
        this.outbound.sendSyncToPeer(peerId);
    }

    /**
     * Drop the protocol state held for a peer that has stopped responding.
     *
     * Deliberately does **not** touch the quarantine. This runs from the
     * immediate disconnect path, which also fires on
     * `connectionState === 'disconnected'` — a state W3C WebRTC defines as
     * transient and ICE recovers from without the data channel ever closing.
     * Lifting a quarantine here meant a Wi-Fi flap replayed the whole failing
     * exchange — a full document merge plus a project-sized save/load on the
     * main thread — and re-armed the quarantine, on every flap. In a DAW that
     * stall is audible. `forgetPeer` is the durable decision.
     */
    removePeer(peerId: PeerId): void {
        this.peerState.delete(peerId);
        this.outbound.removePeer(peerId);
    }

    /**
     * Forget everything held for a peer that is really gone.
     *
     * Rejoining is the way out of a quarantine, so the channel has to reopen
     * when the peer actually leaves — but only then, which is why this is a
     * separate entry point from `removePeer`.
     */
    forgetPeer(peerId: PeerId): void {
        this.removePeer(peerId);
        this.sanitation.forgetPeer(peerId);
    }

    /** Permanently stop syncing with a peer and discard its protocol state. */
    refusePeer(peerId: PeerId): void {
        this.sanitation.refusePeer(peerId);
        this.removePeer(peerId);
    }

    /** Handle an incoming CRDT sync message from a peer. */
    receiveSync({
        peerId,
        docId,
        syncMessageBase64,
    }: {
        peerId: PeerId;
        docId: string;
        syncMessageBase64: string;
    }): void {
        this.inbound.receiveSync({ peerId, docId, syncMessageBase64 });
    }

    /**
     * Take over a peer whose root arrived before this session was live. The root
     * is merged in like any delivery, because the peer's SyncState counts those
     * changes as delivered and never sends them again. The reply that follows
     * carries whatever only this side holds.
     */
    adoptPeer({
        peerId,
        syncState,
        receivedRoot,
    }: {
        peerId: PeerId;
        syncState: SyncState;
        receivedRoot: Doc<unknown>;
    }): void {
        this.inbound.adoptPeer({ peerId, syncState, receivedRoot });
    }

    /** Handle an incoming peer message. */
    handlePeerMessage({ peerId, message }: { peerId: PeerId; message: PeerMessage }): void {
        if (message.type === 'crdt-sync') {
            this.receiveSync({ peerId, docId: message.docId, syncMessageBase64: message.data });
        }
    }

    private runWithRemoteApplication(callback: () => void): void {
        this.isApplyingRemoteSync = true;
        try {
            callback();
        } finally {
            this.isApplyingRemoteSync = false;
        }
    }
}
