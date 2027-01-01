import { generateSyncMessage, initSyncState } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { DOC_BRANCHES, DOC_PREFIX_ROOT, getCrdtDoc, getCrdtDocIds, hasCrdtDoc } from '#/modules/CrdtDocument/useCases';
import { bytesToBase64 } from '#/utils/base64';

import {
    type AcceptedSyncProgress,
    type AutomergeSyncHooks,
    type AutomergeSyncPeerStatePort,
    type PerDocSyncStateMap,
    type PeerSyncTransport,
} from './automergeSyncContracts';
import { DOC_PREFIX_BRANCH, automergeSyncRules } from './automergeSyncProtocolRules';
import { peerSyncChannel } from './peerSyncChannel';

import type { PeerId, PeerMessage } from '../models/CollaborationTypes';

export type AutomergeSyncOutboundDeps = {
    transport: PeerSyncTransport;
    peerState: AutomergeSyncPeerStatePort;
    hooks: AutomergeSyncHooks;
    isChannelClosed(peerId: PeerId, docId: string): boolean;
    getGeneration(): number;
};

/**
 * The sending half of the sync protocol. It owns the per-(peer, document)
 * generation serialization and the rule that a peer's `SyncState` advances
 * only after the transport actually took the bytes; it never decides what a
 * received message means or whether a channel is healthy.
 */
export class AutomergeSyncOutbound {
    private sendQueues = new Map<string, Promise<void>>();
    private deps: AutomergeSyncOutboundDeps;

    constructor(deps: AutomergeSyncOutboundDeps) {
        this.deps = deps;
    }

    /** Drop queued sends for a peer that is gone; queued generations cannot outlive it. */
    removePeer(peerId: PeerId): void {
        for (const key of this.sendQueues.keys()) {
            if (key.startsWith(`${peerId} `)) {
                this.sendQueues.delete(key);
            }
        }
    }

    /** Drop every queued generation for a document that no longer exists. */
    forgetDocument(docId: string): void {
        for (const key of this.sendQueues.keys()) {
            if (key.endsWith(` ${docId}`)) {
                this.sendQueues.delete(key);
            }
        }
    }

    clear(): void {
        this.sendQueues.clear();
    }

    /** Generate and send sync messages to a specific peer for all known documents. */
    sendSyncToPeer(peerId: PeerId): void {
        // Always sync the root project doc
        this.queueDocSyncToPeer({ peerId, docId: DOC_PREFIX_ROOT });

        // Sync branch metadata doc if it exists (session-scoped)
        if (hasCrdtDoc(DOC_BRANCHES)) {
            this.queueDocSyncToPeer({ peerId, docId: DOC_BRANCHES });
        }

        // Sync branch content docs
        for (const docId of getCrdtDocIds()) {
            if (docId.startsWith(DOC_PREFIX_BRANCH)) {
                this.queueDocSyncToPeer({ peerId, docId });
            }
        }
    }

    /** Generate and send sync messages to all connected peers. */
    sendSyncToAllPeers(): void {
        for (const peerId of this.deps.transport.getConnectedPeerIds()) {
            this.sendSyncToPeer(peerId);
        }
    }

    /**
     * §138.1 — Fast path for single-doc mutations: only invoke
     * generateSyncMessage for the doc that actually changed, across all
     * connected peers. Cuts per-edit work from O(peers × docs) to
     * O(peers × 1).
     */
    sendDocSyncToAllPeers(docId: string, generation?: number): void {
        for (const peerId of this.deps.transport.getConnectedPeerIds()) {
            this.queueDocSyncToPeer({ peerId, docId, generation, requireConnected: generation !== undefined });
        }
    }

    /**
     * Continue a successful Automerge exchange after the accepted document and
     * its per-peer state are committed. Repository publication deliberately
     * suppresses its own change notification while applying remote state, so
     * the protocol reply and relay have to be scheduled here instead.
     */
    scheduleAcceptedSyncProgress({ peerId, docId, documentChanged, generation }: AcceptedSyncProgress): void {
        if (generation !== this.deps.getGeneration()) {
            return;
        }
        if (documentChanged) {
            this.sendDocSyncToAllPeers(docId, generation);
            return;
        }
        if (!this.deps.transport.getConnectedPeerIds().includes(peerId)) {
            return;
        }
        this.queueDocSyncToPeer({ peerId, docId, generation, requireConnected: true });
    }

    /**
     * Serialize sync generation per (peer, document).
     *
     * A SyncState now advances only after its message is on the wire, so a
     * second generation started while the first is still sending would run
     * against a state that is about to move — producing a duplicate message and
     * committing the two results out of order.
     */
    queueDocSyncToPeer({
        peerId,
        docId,
        generation,
        requireConnected = false,
    }: {
        peerId: PeerId;
        docId: string;
        generation?: number;
        requireConnected?: boolean;
    }): void {
        const key = automergeSyncRules.channelKey(peerId, docId);
        // Nothing is generated for a closed channel: this peer and this
        // document can no longer converge, so continuing to send is waste.
        if (this.deps.isChannelClosed(peerId, docId)) {
            return;
        }
        const previous = this.sendQueues.get(key) ?? Promise.resolve();
        const next = previous.then(() => this.runQueuedDocSync({ peerId, docId, generation, requireConnected }));
        const settled = next.catch((error: unknown) => {
            logger.warn('[AutomergeSync] Sync generation failed', peerId, docId, error);
        });
        this.sendQueues.set(key, settled);
        void settled.then(() => {
            // Only the tail may be dropped; a newer queue entry must survive.
            if (this.sendQueues.get(key) === settled) {
                this.sendQueues.delete(key);
            }
            return undefined;
        });
    }

    private async runQueuedDocSync(input: {
        peerId: PeerId;
        docId: string;
        generation: number | undefined;
        requireConnected: boolean;
    }): Promise<void> {
        if (input.generation !== undefined && input.generation !== this.deps.getGeneration()) {
            return;
        }
        if (input.requireConnected && !this.deps.transport.getConnectedPeerIds().includes(input.peerId)) {
            return;
        }
        await this.sendDocSyncToPeer({ peerId: input.peerId, docId: input.docId });
    }

    /** Generate and send a sync message for one document to one peer. */
    private async sendDocSyncToPeer({ peerId, docId }: { peerId: PeerId; docId: string }): Promise<void> {
        // Re-checked here, not only at queue time: a generation queued while
        // the channel was open runs a turn later, and the channel can close in
        // between — the last failed delivery queues a reply and the next one
        // quarantines. A closed channel must not emit that reply.
        if (this.deps.isChannelClosed(peerId, docId)) {
            return;
        }

        const doc = getCrdtDoc(docId);
        if (!doc) {
            return;
        }

        const peerStates: PerDocSyncStateMap = this.deps.peerState.get(peerId) ?? new Map();
        const channel = peerStates.get(docId);
        const syncState = channel?.syncState ?? initSyncState();

        const [newSyncState, syncMessage] = generateSyncMessage(
            peerSyncChannel.channelDocument(doc, channel),
            syncState
        );

        if (!syncMessage) {
            // Nothing to deliver, so there is no delivery to order against.
            peerStates.set(docId, { ...peerStates.get(docId), syncState: newSyncState });
            this.deps.peerState.set(peerId, peerStates);
            return;
        }

        const message: PeerMessage = {
            type: 'crdt-sync',
            docId,
            data: bytesToBase64(syncMessage),
        };

        try {
            await this.deps.transport.sendCrdtSync({ peerId, message });
        } catch (error) {
            // The peer never received these changes. Leaving its SyncState
            // where it was is what makes the failure retryable: the next
            // generation reproduces this exact message instead of skipping it
            // as already delivered.
            logger.warn('[AutomergeSync] Failed to send a sync message to peer', peerId, docId, error);
            this.deps.hooks.onSendError?.({ peerId, docId, error });
            return;
        }

        // Whatever waits now is kept: a delivery may have held more during the send.
        peerStates.set(docId, { ...peerStates.get(docId), syncState: newSyncState });
        this.deps.peerState.set(peerId, peerStates);
    }
}
