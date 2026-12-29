import type { runCrdtPersistenceBarrier } from '#/modules/CrdtDocument/useCases';
import type { SettledProjectIdentity } from '#/modules/Project/stores';
import type { PeerId, PeerMessage } from '../models/CollaborationTypes';
import type { Doc, Heads, SyncState } from '@automerge/automerge';
import type { PeerSyncChannel } from './peerSyncChannel';

/** Transport surface the sync protocol drives; it never owns the transport. */
export type PeerSyncTransport = {
    getConnectedPeerIds: () => PeerId[];
    /**
     * Hand a message to the transport. The returned promise settles when the
     * transport has actually taken every byte — `send()` returning is not the
     * same as the peer having the changes, so this is the only signal a
     * SyncState may advance on.
     */
    sendCrdtSync: (input: { peerId: PeerId; message: PeerMessage }) => Promise<void> | void;
};

/** One peer's exchange of each document: its SyncState and any delivery awaiting dependencies. */
export type PerDocSyncStateMap = Map<string, PeerSyncChannel>;
export type SyncStateMap = Map<PeerId, PerDocSyncStateMap>;

export type SyncTransitionSettlement =
    | void
    | { status: 'committed' | 'aborted'; phase: 'commit' | 'abort' }
    | { status: 'retry-required'; phase: 'commit' | 'abort'; error: unknown };

export type SyncPersistenceTransition = {
    status?: 'prepared' | 'retry-required';
    phase?: 'pending' | 'abort';
    error?: unknown;
    commit: () => Promise<SyncTransitionSettlement>;
    abort: () => Promise<SyncTransitionSettlement>;
};

export type SyncPersistencePreparation = SyncPersistenceTransition | { status: 'failed'; reason: string };

export type RootPersistenceRequest = {
    peerId: PeerId;
    docId: string;
    projectId?: string;
    rootHeads: readonly string[];
    generation: number;
    senderIsHost: boolean;
    validateBeforePublication: () => boolean;
    publish: () => void;
    publishBeforePersistence: boolean;
    documentChanged: boolean;
    failureLabel: string;
    retryAgainstNewerRoot?: () => void;
};

export type RootPersistencePreparationResult =
    | { status: 'ready'; transition?: SyncPersistenceTransition }
    | { status: 'declined'; retryAgainstNewerRoot: boolean }
    | {
          status: 'failed';
          error: Error;
          transition?: SyncPersistenceTransition;
          retainAbort: boolean;
      };

export type RootPersistenceExecutionEvidence = {
    transition?: SyncPersistenceTransition;
    publicationStarted: boolean;
    persistenceStarted: boolean;
    retryAgainstNewerRoot: boolean;
    failureStage: 'persist' | 'post-persist';
};

export type RootPersistenceExecutionResult = RootPersistenceExecutionEvidence &
    ({ status: 'settled' | 'declined' } | { status: 'failed'; error: Error });

export type RootPersistenceExecutionHolder = { value?: RootPersistenceExecutionResult };
export type PersistenceBarrierResult = Awaited<ReturnType<typeof runCrdtPersistenceBarrier>>;
export type PersistCurrentProject = (expectedRootHeads?: readonly string[]) => Promise<PersistenceBarrierResult>;

export type TransitionSettlementResult = { status: 'settled' } | { status: 'failed'; error: Error };
export type ExactRootPersistenceResult =
    | { status: 'settled'; durable: PersistenceBarrierResult['durable'] }
    | { status: 'failed'; error: Error; durable: PersistenceBarrierResult['durable'] };

export type RetainedSyncTransition = {
    projectId: string;
    settlement: 'abort' | 'commit';
};

export type SyncAcceptance = {
    senderIsHost: boolean;
    protectedProjectIdentity?: SettledProjectIdentity;
};

export type SanitationFailureInput = {
    peerId: PeerId;
    docId: string;
    peerStates: PerDocSyncStateMap;
    mergedDoc: Doc<unknown>;
    beforeHeads: Heads;
    error: unknown;
};

export type AcceptedSyncProgress = {
    peerId: PeerId;
    docId: string;
    documentChanged: boolean;
    generation: number;
};

/**
 * Optional hooks supplied by the session layer so AutomergeSync can enforce
 * an edit boundary and surface persistence failures without importing the
 * collaboration store or permission manager directly.
 */
export type AutomergeSyncHooks = {
    /** Bind structural host authority and canonical identity at delivery acceptance time. */
    captureSyncAcceptance?: (input: { peerId: PeerId; docId: string }) => {
        accepted: boolean;
        senderIsHost: boolean;
        protectedProjectIdentity?: SettledProjectIdentity;
    };
    /**
     * Gate applied before a received project sync is written into the
     * repository. Return `false` to drop the sync. When omitted, all syncs
     * are applied.
     *
     * This is a per-document routing gate, not a permission system: the only
     * production caller uses it to keep `__branches__` host-authoritative.
     * Peers otherwise have unconditional write access — see `generateInvite`.
     */
    canApplySync?: (peerId: PeerId, docId: string) => boolean;
    /** Called after a received sync has replaced the authoritative document. */
    onSyncApplied?: (input: { peerId: PeerId; docId: string }) => void;
    /** Called once the installed document heads equal the heads advertised by this peer. */
    onSyncConverged?: (input: { peerId: PeerId; docId: string }) => void;
    /** Return the host-owned project identity a non-host root delivery may not replace. */
    getProtectedProjectId?: (input: { peerId: PeerId; docId: string }) => string | undefined;
    /** Prepare durable side effects against the exact root revision before it is persisted. */
    prepareSyncPersistence?: (input: {
        peerId: PeerId;
        docId: string;
        projectId?: string;
        rootHeads: readonly string[];
        senderIsHost: boolean;
    }) => Promise<SyncPersistencePreparation | undefined> | SyncPersistencePreparation | undefined;
    /** Called when a prepared side effect fails after document persistence. */
    onPostPersistError?: (error: unknown) => void;
    /** Called when an async persist after a received sync fails. */
    onPersistError?: (error: unknown) => void;
    /**
     * Called when a generated sync message could not be delivered. The peer's
     * SyncState is left untouched so the message will be regenerated, but the
     * session is out of sync until it is — silence here is the difference
     * between a retryable fault and "connected but permanently unsynced".
     */
    onSendError?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
    /**
     * Called when one peer's sync channel for a document is quarantined after
     * repeated sanitation failures. The channel is knowingly divergent from
     * that point on and nothing short of that peer going away reopens it, so
     * this is a session-level fault the musician has to be told about — not a
     * log line, and not a message in a slot that routine traffic overwrites.
     */
    onSyncQuarantine?: (input: { peerId: PeerId; docId: string; error: unknown }) => void;
    /**
     * Called when the quarantines held against a peer are lifted because the
     * peer is really gone. Pairs with `onSyncQuarantine`: whatever the session
     * layer put up to describe the divergence has to come down with it.
     */
    onSyncQuarantineLifted?: (input: { peerId: PeerId }) => void;
    /**
     * Called when a peer delivers a separately created project root. The two
     * projects cannot be related, so the session must disconnect that peer and
     * surface the refusal; it is not a quarantine to rejoin from.
     */
    onUnrelatedProject?: (input: { peerId: PeerId }) => void;
};

/** Agreement state the protocol owns: one Automerge SyncState per peer and document. */
export type AutomergeSyncPeerStatePort = {
    get(peerId: PeerId): PerDocSyncStateMap | undefined;
    set(peerId: PeerId, states: PerDocSyncStateMap): void;
    delete(peerId: PeerId): void;
    forgetDocument(docId: string): void;
    clear(): void;
};

export type AutomergeSyncOutboundPort = {
    scheduleAcceptedSyncProgress(input: AcceptedSyncProgress): void;
    queueDocSyncToPeer(input: { peerId: PeerId; docId: string; generation?: number; requireConnected?: boolean }): void;
};

export type AutomergeSyncSanitationPort = {
    isQuarantined(peerId: PeerId, docId: string): boolean;
    isChannelClosed(peerId: PeerId, docId: string): boolean;
    refusePeer(peerId: PeerId): void;
    clearFailures(peerId: PeerId, docId: string): void;
    handleFailure(input: SanitationFailureInput): void;
};

export type AutomergeSyncPersistencePort = {
    isReceiveBlocked(): boolean;
    whenReceiveBarrierDrained(): Promise<void>;
    queueRootPersistence(request: RootPersistenceRequest): void;
    persistAfterTail(task: () => Promise<void>): void;
    retainFailure(error: unknown, durable: unknown): void;
    clearFailure(): void;
};

export type AutomergeSyncInboundDeps = {
    hooks: AutomergeSyncHooks;
    peerState: AutomergeSyncPeerStatePort;
    outbound: AutomergeSyncOutboundPort;
    sanitation: AutomergeSyncSanitationPort;
    persistence: AutomergeSyncPersistencePort;
    getGeneration(): number;
    runWithRemoteApplication(callback: () => void): void;
};
