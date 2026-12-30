import { clone, view, type Doc, type Heads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { DOC_PREFIX_ROOT, removeCrdtDoc, replaceCrdtDocInLineage } from '#/modules/CrdtDocument/useCases';

import {
    type AutomergeSyncHooks,
    type AutomergeSyncPeerStatePort,
    type SanitationFailureInput,
} from './automergeSyncContracts';
import { MAX_SANITATION_FAILURES, automergeSyncRules } from './automergeSyncProtocolRules';

import type { PeerId } from '../models/CollaborationTypes';

export type AutomergeSyncSanitationDeps = {
    hooks: AutomergeSyncHooks;
    peerState: AutomergeSyncPeerStatePort;
    runWithRemoteApplication(callback: () => void): void;
    forgetDocument(docId: string): void;
    queueDocSyncToPeer(input: { peerId: PeerId; docId: string }): void;
};

/**
 * The failure-recovery half of one peer/document sync channel: failed
 * delivery rollback, the consecutive-failure bound, quarantine and the peer
 * forget that lifts it. It owns only failure/quarantine state; peer agreement
 * and send ordering live elsewhere.
 */
export class AutomergeSyncSanitation {
    private quarantinedChannels = new Set<string>();
    private refusedPeers = new Set<PeerId>();
    private sanitationFailures = new Map<string, number>();
    private deps: AutomergeSyncSanitationDeps;

    constructor(deps: AutomergeSyncSanitationDeps) {
        this.deps = deps;
    }

    isQuarantined(peerId: PeerId, docId: string): boolean {
        return this.quarantinedChannels.has(automergeSyncRules.channelKey(peerId, docId));
    }

    /** Close every channel for a peer whose project cannot be related to this one. */
    refusePeer(peerId: PeerId): void {
        this.refusedPeers.add(peerId);
    }

    isChannelClosed(peerId: PeerId, docId: string): boolean {
        return this.refusedPeers.has(peerId) || this.isQuarantined(peerId, docId);
    }

    /** A delivery that sanitizes ends the streak. */
    clearFailures(peerId: PeerId, docId: string): void {
        this.sanitationFailures.delete(automergeSyncRules.channelKey(peerId, docId));
    }

    clear(): void {
        this.quarantinedChannels.clear();
        this.refusedPeers.clear();
        this.sanitationFailures.clear();
    }

    /**
     * Forget everything held for a peer that is really gone.
     *
     * Rejoining is the way out of a quarantine, so the channel has to reopen
     * when the peer actually leaves — but only then, which is why this is a
     * separate entry point from `removePeer`.
     * A refusal for an unrelated project is not lifted: rejoining cannot
     * relate the two projects.
     */
    forgetPeer(peerId: PeerId): void {
        let lifted_any = false;
        for (const key of this.quarantinedChannels) {
            if (key.startsWith(`${peerId} `)) {
                this.quarantinedChannels.delete(key);
                lifted_any = true;
            }
        }
        for (const key of this.sanitationFailures.keys()) {
            if (key.startsWith(`${peerId} `)) {
                this.sanitationFailures.delete(key);
            }
        }

        if (lifted_any) {
            this.deps.hooks.onSyncQuarantineLifted?.({ peerId });
        }
    }

    /**
     * Handle a merged document that failed sanitation.
     *
     * By the time sanitation runs, `receiveSyncMessage` has already merged
     * the peer's changes into the document's underlying handle and marked the
     * document it was handed as outdated — so returning early is not a
     * rejection. It leaves the repository holding an outdated document, and
     * every later sync for that document, from any peer, then dies in the
     * malformed-message catch with `RangeError: Attempting to change an
     * outdated document`. One failed message stops that document syncing for
     * the rest of the session, silently.
     *
     * So every failed delivery, retried or final, does two things:
     *
     *  - Roll the document back to its pre-sync state, so the content that
     *    failed never reaches project truth, the store projections or
     *    persistence, and the repository stops holding an outdated handle.
     *  - Drop the channel's SyncState. It describes an exchange whose result
     *    was thrown away, so keeping it would leave this node claiming to
     *    hold changes it discarded. The reply generated afterwards
     *    re-advertises the rolled-back heads, which is what tells the peer
     *    those changes are still owed.
     *
     * Only once {@link MAX_SANITATION_FAILURES} deliveries in a row have
     * failed every attempt is the channel closed. A rollback that itself
     * fails skips the count and closes immediately: the repository is still
     * holding the outdated handle, nothing here can repair that, and it must
     * not pass as a clean rejection.
     */
    handleFailure({ peerId, docId, peerStates, mergedDoc, beforeHeads, error }: SanitationFailureInput): void {
        logger.warn('[AutomergeSync] Remote document sanitation failed', peerId, docId, error);

        peerStates.delete(docId);
        this.deps.peerState.set(peerId, peerStates);

        const rollback = this.rollBackSyncedDocument({ docId, mergedDoc, beforeHeads });
        if (rollback.status === 'failed') {
            logger.warn('[AutomergeSync] Could not roll back a failed document', peerId, docId, rollback.error);
            this.closeSyncChannel({ peerId, docId, error: rollback.error });
            return;
        }

        const key = automergeSyncRules.channelKey(peerId, docId);
        const failures = (this.sanitationFailures.get(key) ?? 0) + 1;
        this.sanitationFailures.set(key, failures);

        if (failures >= MAX_SANITATION_FAILURES) {
            this.closeSyncChannel({ peerId, docId, error });
            return;
        }

        // Tell the peer where this node actually stands. Without it the peer
        // is left believing the discarded changes landed, and nothing in the
        // protocol would ever offer them again.
        this.deps.queueDocSyncToPeer({ peerId, docId });
    }

    /**
     * Put the document back the way it was before this sync merged into it.
     *
     * A document with no pre-sync heads held nothing, and the honest
     * restoration of nothing is *absence*, not an empty document: this sync
     * path mints a document for a known-but-absent id (a branch or metadata
     * doc a peer is ahead of us on), and `clone(view(mergedDoc, []))` would
     * install a real empty one under that id. That document shows up in
     * `getCrdtDocIds()`, is swept out to every other peer, and is written to
     * IndexedDB and the saved bundle by the next persist — so a branch whose
     * content document fails on its first message would exist in the branch
     * list, open empty, and be saved that way.
     *
     * The root document is excluded because it is structural: this node
     * always holds one, so its pre-sync state is the empty document it had,
     * never absence.
     */
    private rollBackSyncedDocument({
        docId,
        mergedDoc,
        beforeHeads,
    }: {
        docId: string;
        mergedDoc: Doc<unknown>;
        beforeHeads: Heads;
    }): { status: 'rolled-back' } | { status: 'failed'; error: unknown } {
        const restore_to_absence = beforeHeads.length === 0 && docId !== DOC_PREFIX_ROOT;

        try {
            const restored_doc = restore_to_absence ? null : clone(view(mergedDoc, beforeHeads));
            // Same guard as a normal apply: installing the rollback must not
            // echo a sync back to every peer.
            this.deps.runWithRemoteApplication(() => {
                if (restored_doc === null) {
                    removeCrdtDoc(docId);
                } else {
                    replaceCrdtDocInLineage({ id: docId, doc: restored_doc });
                }
            });
            if (restored_doc === null) {
                this.deps.forgetDocument(docId);
            }
            return { status: 'rolled-back' };
        } catch (rollbackError) {
            return { status: 'failed', error: rollbackError };
        }
    }

    /**
     * Close one (peer, document) sync channel for good.
     *
     * Automerge's sync protocol has no way to say "I refuse these changes":
     * any truthful reply advertises heads that still lack them, which invites
     * the peer to send them again. Once the bound is spent, staying in the
     * exchange can only repeat the failure, so this peer and this document
     * stop exchanging in both directions — and the divergence is reported,
     * because a divergence nobody is told about is the outcome this whole
     * path exists to prevent.
     *
     * The quarantine is per (peer, document): the peer keeps syncing every
     * other document, and every other peer keeps syncing this one. Only
     * `forgetPeer` lifts it, so the peer really going away and rejoining is
     * the recovery path.
     */
    private closeSyncChannel({ peerId, docId, error }: { peerId: PeerId; docId: string; error: unknown }): void {
        const key = automergeSyncRules.channelKey(peerId, docId);
        logger.warn('[AutomergeSync] Quarantining a peer sync channel', peerId, docId, error);
        this.quarantinedChannels.add(key);
        this.sanitationFailures.delete(key);
        this.deps.hooks.onSyncQuarantine?.({ peerId, docId, error });
    }
}
