import {
    clone,
    getHeads,
    initSyncState,
    merge,
    receiveSyncMessage,
    type Doc,
    type Heads,
    type SyncState,
} from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { syncActionReplayMetadata } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    DOC_PREFIX_ROOT,
    createCrdtDoc,
    getCrdtDoc,
    getCrdtDocIds,
    persistCrdtProject,
    readDocumentOrigins,
    replaceCrdtDocInLineage,
    sanitizeIncomingCrdtDocument,
    waitForCrdtDocumentTransition,
} from '#/modules/CrdtDocument/useCases';
import { readSettledProjectId } from '#/modules/Project/stores';
import { base64ToBytes } from '#/utils/base64';

import {
    type AutomergeSyncHooks,
    type AutomergeSyncInboundDeps,
    type PerDocSyncStateMap,
    type SyncAcceptance,
} from './automergeSyncContracts';
import { DOC_PREFIX_BRANCH, SANITATION_ATTEMPTS_PER_DELIVERY, automergeSyncRules } from './automergeSyncProtocolRules';
import { peerSyncChannel } from './peerSyncChannel';

import type { PeerId } from '../models/CollaborationTypes';

type AcceptedDelivery = {
    peerId: PeerId;
    docId: string;
    generation: number;
    acceptance: SyncAcceptance;
    decode: (doc: Doc<unknown>, syncState: SyncState) => [Doc<unknown>, SyncState];
};

type AcceptedSyncMerge = {
    beforeHeads: Heads;
    peerStates: PerDocSyncStateMap;
    syncState: SyncState;
    sanitizedDoc: Doc<unknown>;
};

type AcceptedSyncPublication = {
    input: AcceptedDelivery;
    sanitizedDoc: Doc<unknown>;
    beforeHeads: Heads;
    peerStates: PerDocSyncStateMap;
    syncState: SyncState;
    reconcilesReplayAuthority: boolean;
    documentChanged: boolean;
    converged: boolean;
    rootHeads: string[];
    projectId: string | undefined;
};

/**
 * The receiving half of the sync protocol: acceptance gating, Automerge merge,
 * sanitation decision, repository publication and the handoff to durable
 * persistence. It owns no agreement state of its own and reaches outbound,
 * sanitation and persistence only through injected ports, so those owners
 * never import the protocol class.
 */
export class AutomergeSyncInbound {
    private deps: AutomergeSyncInboundDeps;

    constructor(deps: AutomergeSyncInboundDeps) {
        this.deps = deps;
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
        if (!automergeSyncRules.isKnownDocId(docId)) {
            logger.warn('[AutomergeSync] Dropping sync for unknown docId from peer', peerId, docId);
            return;
        }
        if (this.deps.sanitation.isChannelClosed(peerId, docId)) {
            return;
        }
        const captured = this.deps.hooks.captureSyncAcceptance?.({ peerId, docId });
        if (!this.isSyncAccepted(captured, peerId, docId)) {
            logger.warn('[AutomergeSync] Dropping sync rejected by canApplySync', peerId, docId);
            return;
        }
        this.receiveAcceptedSync({
            peerId,
            docId,
            generation: this.deps.getGeneration(),
            acceptance: this.resolveSyncAcceptance(captured, peerId, docId),
            decode: (doc, syncState) => {
                const [nextDoc, nextState] = receiveSyncMessage(
                    clone(doc),
                    syncState,
                    base64ToBytes(syncMessageBase64)
                );
                return [nextDoc, nextState];
            },
        });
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
        const docId = DOC_PREFIX_ROOT;
        const peerStates: PerDocSyncStateMap = new Map([[docId, { syncState }]]);
        this.deps.peerState.set(peerId, peerStates);
        const captured = this.deps.hooks.captureSyncAcceptance?.({ peerId, docId });
        if (captured && !captured.accepted) {
            return;
        }
        this.receiveAcceptedSync({
            peerId,
            docId,
            generation: this.deps.getGeneration(),
            acceptance: { senderIsHost: captured?.senderIsHost ?? false },
            decode: (doc, currentState) => [merge(clone(doc), receivedRoot), currentState],
        });
        for (const branchDocId of getCrdtDocIds()) {
            if (branchDocId.startsWith(DOC_PREFIX_BRANCH)) {
                this.deps.outbound.queueDocSyncToPeer({ peerId, docId: branchDocId });
            }
        }
    }

    private isSyncAccepted(
        captured: ReturnType<NonNullable<AutomergeSyncHooks['captureSyncAcceptance']>> | undefined,
        peerId: PeerId,
        docId: string
    ): boolean {
        if (captured?.accepted !== undefined) {
            return captured.accepted;
        }
        return !(this.deps.hooks.canApplySync && !this.deps.hooks.canApplySync(peerId, docId));
    }

    private resolveSyncAcceptance(
        captured: ReturnType<NonNullable<AutomergeSyncHooks['captureSyncAcceptance']>> | undefined,
        peerId: PeerId,
        docId: string
    ): SyncAcceptance {
        const senderIsHost = captured?.senderIsHost ?? false;
        let protectedProjectIdentity = captured?.protectedProjectIdentity;
        if (protectedProjectIdentity === undefined && docId === DOC_PREFIX_ROOT) {
            const projectId = this.deps.hooks.getProtectedProjectId?.({ peerId, docId });
            if (projectId) {
                protectedProjectIdentity = { projectId };
            }
        }
        return { senderIsHost, protectedProjectIdentity };
    }

    private receiveAcceptedSync(input: AcceptedDelivery): void {
        const { peerId, docId, generation } = input;
        if (input.generation !== this.deps.getGeneration()) {
            return;
        }
        // A delivery deferred behind a barrier or transition was admitted
        // before its channel may have closed.
        if (this.deps.sanitation.isChannelClosed(peerId, docId)) {
            return;
        }
        if (this.deps.persistence.isReceiveBlocked()) {
            void this.deps.persistence.whenReceiveBarrierDrained().then(() => {
                this.receiveAcceptedSync(input);
                return undefined;
            });
            return;
        }

        const transition = waitForCrdtDocumentTransition(input.docId);
        if (transition) {
            void transition.then((outcome) => {
                if (outcome === 'committed' && input.generation === this.deps.getGeneration()) {
                    this.receiveAcceptedSync(input);
                }
                return undefined;
            });
            return;
        }

        const merged = this.mergeAcceptedSync(input);
        if (merged === null) {
            return;
        }

        const { beforeHeads, peerStates, syncState } = merged;
        const sanitizedDoc = automergeSyncRules.protectProjectIdentity(
            merged.sanitizedDoc,
            input.docId === DOC_PREFIX_ROOT ? input.acceptance.protectedProjectIdentity : undefined
        );

        // A delivery that sanitizes ends the streak. The bound exists for
        // isolated allocation faults, so faults separated by working traffic
        // must never accumulate into a close.
        this.deps.sanitation.clearFailures(input.peerId, input.docId);

        // CC-3 — decide what this sync is allowed to invalidate *before* the
        // repository moves, while `doc` still holds the pre-sync heads.
        const reconcilesReplayAuthority = automergeSyncRules.touchesActionHistory({
            docId: input.docId,
            beforeHeads,
            syncedDoc: sanitizedDoc,
        });
        const documentChanged = !automergeSyncRules.haveSameHeads(beforeHeads, getHeads(sanitizedDoc));
        const converged = Boolean(
            syncState.theirHeads && automergeSyncRules.haveSameHeads(getHeads(sanitizedDoc), syncState.theirHeads)
        );
        // The peer's sync state counts these changes as delivered and never
        // sends them again. Hold the whole document beside that state, even
        // when this delivery also moved a head or converged: the live document
        // must not gain either until every dependency is here.
        if (peerSyncChannel.awaitsDependencies(sanitizedDoc)) {
            peerStates.set(docId, { syncState, waiting: { document: sanitizedDoc, liveHeads: beforeHeads } });
            this.deps.peerState.set(peerId, peerStates);
            // Nothing reached the live document, so only this peer needs the
            // reply that asks for what is still missing.
            this.deps.outbound.scheduleAcceptedSyncProgress({ peerId, docId, documentChanged: false, generation });
            return;
        }
        let rootHeads: string[] = [];
        let projectId: string | undefined;
        if (input.docId === DOC_PREFIX_ROOT) {
            rootHeads = getHeads(sanitizedDoc).map(String).toSorted();
            projectId = readSettledProjectId((sanitizedDoc as Doc<Record<string, unknown>>).projectMeta);
        }

        this.publishAcceptedSync({
            input,
            sanitizedDoc,
            beforeHeads,
            peerStates,
            syncState,
            reconcilesReplayAuthority,
            documentChanged,
            converged,
            rootHeads,
            projectId,
        });
    }

    private getOrCreateDocument(docId: string): Doc<Record<string, unknown>> {
        const existing = getCrdtDoc(docId);
        if (existing) {
            return existing;
        }
        // Known-but-absent doc — peer is syncing a branch or metadata doc
        // we don't have yet. Initialize empty and let the sync fill it in.
        createCrdtDoc(docId);
        const created = getCrdtDoc(docId);
        if (!created) {
            throw new Error(`CRDT document '${docId}' is unavailable after creation`);
        }
        return created;
    }

    private mergeAcceptedSync(input: AcceptedDelivery): AcceptedSyncMerge | null {
        const doc = this.getOrCreateDocument(input.docId);
        const peerStates: PerDocSyncStateMap = this.deps.peerState.get(input.peerId) ?? new Map();
        const channel = peerStates.get(input.docId);
        const syncState = channel?.syncState ?? initSyncState();
        // Captured before the merge so the applied change set can be measured.
        const before_heads = getHeads(doc);

        let newDoc: Doc<unknown>;
        let newSyncState: SyncState;
        try {
            [newDoc, newSyncState] = input.decode(peerSyncChannel.channelDocument(doc, channel), syncState);
        } catch (error) {
            logger.warn('[AutomergeSync] Malformed sync message from peer', input.peerId, error);
            return null;
        }

        // Merging two separately created projects keeps one `tracks` object and
        // drops the other, so a second origin may only reach an empty root.
        // `newDoc` is a clone: returning here leaves the live document as it was.
        if (
            input.docId === DOC_PREFIX_ROOT &&
            before_heads.length > 0 &&
            (readDocumentOrigins(newDoc, before_heads).length > 0 ||
                automergeSyncRules.bringsAnotherProjectId(doc, newDoc, input.acceptance.protectedProjectIdentity))
        ) {
            this.refuseUnrelatedProject({ peerId: input.peerId, docId: input.docId, peerStates });
            return null;
        }

        // A failed `sanitizeIncomingCrdtDocument` leaves `newDoc` untouched —
        // it throws out of `save`, out of `load`, or out of a `change` against
        // the freshly loaded copy — so the merged document in hand is still
        // the right input for a second attempt.
        let sanitized_doc: Doc<unknown> | null = null;
        let sanitation_error: unknown = null;
        for (let attempt = 0; attempt < SANITATION_ATTEMPTS_PER_DELIVERY; attempt++) {
            try {
                sanitized_doc = sanitizeIncomingCrdtDocument(newDoc);
                break;
            } catch (error) {
                sanitation_error = error;
            }
        }

        if (sanitized_doc === null) {
            this.deps.sanitation.handleFailure({
                peerId: input.peerId,
                docId: input.docId,
                peerStates,
                mergedDoc: newDoc,
                beforeHeads: before_heads,
                error: sanitation_error,
            });
            return null;
        }

        return {
            beforeHeads: before_heads,
            peerStates,
            syncState: newSyncState,
            sanitizedDoc: sanitized_doc,
        };
    }

    private publishAcceptedSync(sync: AcceptedSyncPublication): void {
        const { input, beforeHeads, documentChanged, rootHeads, projectId } = sync;
        const { peerId, docId, generation, acceptance } = input;

        if (
            !documentChanged &&
            docId === DOC_PREFIX_ROOT &&
            projectId !== undefined &&
            acceptance.senderIsHost &&
            this.deps.hooks.prepareSyncPersistence !== undefined
        ) {
            this.queueUnchangedRootSync(sync, projectId);
            return;
        }
        if (!documentChanged && this.deps.hooks.prepareSyncPersistence !== undefined) {
            this.recordAcceptedPeerState(sync);
            this.notifyAcceptedSyncConverged(sync);
            this.deps.outbound.scheduleAcceptedSyncProgress({ peerId, docId, documentChanged, generation });
            return;
        }

        const holdsRootPersistenceBarrier =
            docId === DOC_PREFIX_ROOT && this.deps.hooks.prepareSyncPersistence !== undefined;
        if (holdsRootPersistenceBarrier) {
            this.deps.persistence.queueRootPersistence({
                peerId,
                docId,
                projectId,
                rootHeads,
                generation,
                senderIsHost: acceptance.senderIsHost,
                validateBeforePublication: () => {
                    if (this.deps.sanitation.isChannelClosed(peerId, docId)) {
                        return false;
                    }
                    const currentHeads = getCrdtDoc(DOC_PREFIX_ROOT);
                    return Boolean(
                        currentHeads && automergeSyncRules.haveSameHeads(beforeHeads, getHeads(currentHeads))
                    );
                },
                publish: () => {
                    this.publishAcceptedDocument(sync);
                },
                publishBeforePersistence: true,
                documentChanged,
                failureLabel: '[AutomergeSync] Failed to persist after receiving sync:',
                retryAgainstNewerRoot: () => {
                    this.receiveAcceptedSync(input);
                },
            });
            return;
        }

        this.publishAcceptedDocument(sync);
        this.deps.outbound.scheduleAcceptedSyncProgress({ peerId, docId, documentChanged, generation });
        this.deps.persistence.persistAfterTail(async () => {
            try {
                await persistCrdtProject(docId === DOC_PREFIX_ROOT ? rootHeads : undefined);
                this.deps.persistence.clearFailure();
            } catch (error) {
                logger.warn('[AutomergeSync] Failed to persist after receiving sync:', error);
                this.deps.persistence.retainFailure(error, { write: 'none' });
                this.deps.hooks.onPersistError?.(error);
            }
        });
    }

    private queueUnchangedRootSync(sync: AcceptedSyncPublication, projectId: string): void {
        const { input, rootHeads, documentChanged } = sync;
        const { peerId, docId, generation, acceptance } = input;
        this.deps.persistence.queueRootPersistence({
            peerId,
            docId,
            projectId,
            rootHeads,
            generation,
            senderIsHost: acceptance.senderIsHost,
            validateBeforePublication: () => {
                if (this.deps.sanitation.isChannelClosed(peerId, docId)) {
                    return false;
                }
                const currentRoot = getCrdtDoc(DOC_PREFIX_ROOT);
                return Boolean(currentRoot && automergeSyncRules.haveSameHeads(rootHeads, getHeads(currentRoot)));
            },
            publish: () => {
                this.recordAcceptedPeerState(sync);
                this.notifyAcceptedSyncConverged(sync);
            },
            publishBeforePersistence: false,
            documentChanged,
            failureLabel: '[AutomergeSync] No-op root owner adoption failed:',
        });
    }

    private recordAcceptedPeerState(sync: AcceptedSyncPublication): void {
        const { peerId, docId } = sync.input;
        sync.peerStates.set(docId, { syncState: sync.syncState });
        this.deps.peerState.set(peerId, sync.peerStates);
    }

    private notifyAcceptedSyncConverged(sync: AcceptedSyncPublication): void {
        if (sync.converged) {
            this.deps.hooks.onSyncConverged?.({ peerId: sync.input.peerId, docId: sync.input.docId });
        }
    }

    private publishAcceptedDocument(sync: AcceptedSyncPublication): void {
        const { peerId, docId } = sync.input;
        this.deps.runWithRemoteApplication(() => {
            replaceCrdtDocInLineage({ id: docId, doc: sync.sanitizedDoc });
        });
        // After the replace, so a refused one leaves the sync state where it was.
        this.recordAcceptedPeerState(sync);
        if (sync.documentChanged) {
            this.deps.hooks.onSyncApplied?.({ peerId, docId });
        }
        this.notifyAcceptedSyncConverged(sync);
        if (sync.reconcilesReplayAuthority) {
            syncActionReplayMetadata(actionHistoryStore.value?.entries ?? []);
        }
    }

    /**
     * Refuse a peer whose separately created project arrived. Not a quarantine
     * report: that tells people to rejoin, which cannot relate the two projects.
     */
    private refuseUnrelatedProject({
        peerId,
        docId,
        peerStates,
    }: {
        peerId: PeerId;
        docId: string;
        peerStates: PerDocSyncStateMap;
    }): void {
        logger.warn('[AutomergeSync] Refusing a separately created project from peer', peerId, docId);
        peerStates.delete(docId);
        this.deps.sanitation.refusePeer(peerId);
        this.deps.hooks.onUnrelatedProject?.({ peerId });
    }
}
