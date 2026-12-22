import {
    type Doc,
    type Heads,
    type Patch,
    type SyncState,
    change,
    clone,
    diff,
    getConflicts,
    getHeads,
    initSyncState,
    generateSyncMessage,
    merge,
    receiveSyncMessage,
    view,
} from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { syncActionReplayMetadata } from '#/modules/Command/useCases';
import { actionHistoryStore } from '#/modules/CrdtDocument/stores';
import {
    subscribeToCrdtChanges,
    getCrdtDoc,
    createCrdtDoc,
    replaceCrdtDocInLineage,
    removeCrdtDoc,
    hasCrdtDoc,
    getCrdtDocIds,
    readDocumentOrigins,
    persistCrdtProject,
    runCrdtPersistenceBarrier,
    sanitizeIncomingCrdtDocument,
    waitForCrdtDocumentTransition,
    DOC_PREFIX_ROOT,
    DOC_BRANCHES,
} from '#/modules/CrdtDocument/useCases';
import { readSettledProjectId, type SettledProjectIdentity } from '#/modules/Project/stores';
import { base64ToBytes, bytesToBase64 } from '#/utils/base64';

import { type PeerId, type PeerMessage } from '../models/CollaborationTypes';

type PeerSyncTransport = {
    getConnectedPeerIds: () => PeerId[];
    /**
     * Hand a message to the transport. The returned promise settles when the
     * transport has actually taken every byte — `send()` returning is not the
     * same as the peer having the changes, so this is the only signal a
     * SyncState may advance on.
     */
    sendCrdtSync: (input: { peerId: PeerId; message: PeerMessage }) => Promise<void> | void;
};

// Branch-content docs share a `branch_<id>` id scheme minted by CrdtDocument's
// crdtBranching (forkProjectBranch). CrdtDocument exposes no constant for the
// prefix, so the routing predicate keeps a local one.
const DOC_PREFIX_BRANCH = 'branch_';

/**
 * Top-level slot of the root document that backs the action-replay capability
 * table. `actionHistoryStore` is built with
 * `createAutomergeStorage(DOC_PREFIX_ROOT, 'actionHistory')`, and
 * `createAutomergeStorage` writes each slot as a top-level document key — so no
 * other document and no other slot can invalidate a replay capability.
 */
const ACTION_HISTORY_SLOT = 'actionHistory';

/**
 * Why sanitation gets retried at all.
 *
 * Sanitation failure is a property of the *moment*, not of the content.
 * `sanitizeIncomingCrdtDocument` can only throw out of Automerge's `save`,
 * `load` and `change`: the shape check it wraps,
 * `sanitize_action_history_state`, contains no `throw` at all and returns a
 * value for every hostile shape it is handed. So what fails here is a wasm
 * allocation during a full serialize-plus-deserialize of the entire project
 * document — a fault whose likelihood rises with project size and memory
 * pressure, and which the same bytes can survive on a later try. Closing the
 * channel on the first one let one allocation spike cost a peer for the rest
 * of the session.
 *
 * The two bounds below cover the two shapes that has:
 *
 * Attempts per delivery — the merged document is already in hand, so the
 * cheapest retry is right here. `save()` claims a buffer the size of the
 * whole document; when that claim fails the partial work is released, so a
 * second attempt runs against a heap the first one just freed. A third
 * against the same bytes in the same tick buys nothing, so two.
 */
const SANITATION_ATTEMPTS_PER_DELIVERY = 2;

/**
 * Deliveries in a row that failed every attempt, before the channel is
 * closed. Any delivery that sanitizes clears the streak, so faults separated
 * by working traffic — an isolated one now and another an hour later — never
 * add up to a close.
 *
 * Three, because sustained memory pressure outlives a single tick: a channel
 * that has failed three separate merges has failed at three separate moments,
 * which is enough to tell a spike from a document this node cannot read, and
 * low enough that the unreadable case costs a bounded number of
 * project-sized save/load attempts before the exchange stops.
 */
const MAX_SANITATION_FAILURES = 3;

function haveSameHeads(left: readonly string[], right: readonly string[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const sorted_left = [...left].sort();
    const sorted_right = [...right].sort();
    return sorted_left.every((hash, index) => hash === sorted_right[index]);
}

type TouchesActionHistoryInput = {
    docId: string;
    beforeHeads: Heads;
    syncedDoc: Doc<unknown>;
};

/**
 * CC-3 — how much replay authority a received sync is allowed to invalidate.
 *
 * The previous behaviour cleared every capability and tombstone on every
 * inbound message, so a peer's unrelated edit (or an empty sync round) made
 * every history-panel revert inert for the rest of the session. Replay
 * authority can only be affected by a change to the root document's
 * `actionHistory` slot, so that is the only thing worth reacting to.
 */
function touchesActionHistory({ docId, beforeHeads, syncedDoc }: TouchesActionHistoryInput): boolean {
    if (docId !== DOC_PREFIX_ROOT) {
        return false;
    }

    const after_heads = getHeads(syncedDoc);
    if (haveSameHeads(beforeHeads, after_heads)) {
        // A no-op sync round moved nothing.
        return false;
    }

    let patches: Patch[];
    try {
        patches = diff(syncedDoc, beforeHeads, after_heads);
    } catch (error) {
        // The document cannot span both head sets (a peer replaced the
        // lineage wholesale). No slot evidence is available, so reconcile
        // conservatively against whatever history the sync leaves behind.
        logger.warn('[AutomergeSync] Could not diff a received root sync; reconciling all replay entries', error);
        return true;
    }

    return patches.some((patch) => patch.path[0] === ACTION_HISTORY_SLOT);
}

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
     * Called when a peer's root delivery was refused because it belongs to a
     * separately created project. Nothing from that delivery was applied, and
     * nothing more is exchanged with this peer on any document until the
     * session stops: `forgetPeer` does not reopen it.
     */
    onUnrelatedProject?: (input: { peerId: PeerId }) => void;
};

type SyncTransitionSettlement =
    | void
    | { status: 'committed' | 'aborted'; phase: 'commit' | 'abort' }
    | { status: 'retry-required'; phase: 'commit' | 'abort'; error: unknown };

type SyncPersistenceTransition = {
    status?: 'prepared' | 'retry-required';
    phase?: 'pending' | 'abort';
    error?: unknown;
    commit: () => Promise<SyncTransitionSettlement>;
    abort: () => Promise<SyncTransitionSettlement>;
};

type SyncPersistencePreparation = SyncPersistenceTransition | { status: 'failed'; reason: string };

/** What the sending peer was, fixed when its delivery was accepted. */
type SyncAcceptance = { senderIsHost: boolean; protectedProjectIdentity?: SettledProjectIdentity };

/** One accepted change set for one document, however it arrived. */
type AcceptedDelivery = {
    peerId: PeerId;
    docId: string;
    generation: number;
    acceptance: SyncAcceptance;
    /** Merge the delivery into a copy of `doc`; the live document is never touched here. */
    decode: (doc: Doc<unknown>, syncState: SyncState) => [Doc<unknown>, SyncState];
};

type RootPersistenceRequest = {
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

type RootPersistencePreparationResult =
    | { status: 'ready'; transition?: SyncPersistenceTransition }
    | { status: 'declined'; retryAgainstNewerRoot: boolean }
    | {
          status: 'failed';
          error: Error;
          transition?: SyncPersistenceTransition;
          retainAbort: boolean;
      };

type RootPersistenceExecutionEvidence = {
    transition?: SyncPersistenceTransition;
    publicationStarted: boolean;
    persistenceStarted: boolean;
    retryAgainstNewerRoot: boolean;
    failureStage: 'persist' | 'post-persist';
};

type RootPersistenceExecutionResult = RootPersistenceExecutionEvidence &
    ({ status: 'settled' | 'declined' } | { status: 'failed'; error: Error });

type RootPersistenceExecutionHolder = { value?: RootPersistenceExecutionResult };
type PersistenceBarrierResult = Awaited<ReturnType<typeof runCrdtPersistenceBarrier>>;
type PersistCurrentProject = (expectedRootHeads?: readonly string[]) => Promise<PersistenceBarrierResult>;

type TransitionSettlementResult = { status: 'settled' } | { status: 'failed'; error: Error };
type ExactRootPersistenceResult =
    | { status: 'settled'; durable: PersistenceBarrierResult['durable'] }
    | { status: 'failed'; error: Error; durable: PersistenceBarrierResult['durable'] };

type RetainedSyncTransition = {
    projectId: string;
    settlement: 'abort' | 'commit';
};

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

function protectProjectIdentity(document: Doc<unknown>, identity: SettledProjectIdentity | undefined): Doc<unknown> {
    if (!identity) {
        return document;
    }
    const projectMeta = (document as Doc<Record<string, unknown>>).projectMeta;
    if (readSettledProjectId(projectMeta) === identity.projectId) {
        return document;
    }
    return change(document as Doc<Record<string, unknown>>, 'Preserve host project identity', (draft) => {
        const current = draft.projectMeta;
        if (typeof current === 'object' && current !== null && !Array.isArray(current)) {
            (current as Record<string, unknown>).projectId = identity.projectId;
            delete (current as Record<string, unknown>).identityMigrationPending;
        } else {
            draft.projectMeta = { projectId: identity.projectId };
        }
    });
}

/** Every project ID the root holds, including the ones that lost a concurrent write. */
function readProjectIdValues(document: Doc<unknown>): Set<string> {
    const root = document as Doc<Record<string, unknown>>;
    const winner = root.projectMeta;
    const values = new Set<string>();
    for (const projectMeta of [winner, ...Object.values(getConflicts(root, 'projectMeta') ?? {})]) {
        if (typeof projectMeta !== 'object' || projectMeta === null) {
            continue;
        }
        const projectId = (projectMeta as Record<string, unknown>).projectId;
        if (typeof projectId === 'string') {
            values.add(projectId);
        }
    }
    if (typeof winner === 'object' && winner !== null) {
        const conflicts = getConflicts(winner as Doc<Record<string, unknown>>, 'projectId') ?? {};
        for (const projectId of Object.values(conflicts)) {
            if (typeof projectId === 'string') {
                values.add(projectId);
            }
        }
    }
    return values;
}

/**
 * Whether a delivery adds a project ID this node's project has never held.
 * Two projects can share their first change — a duplicate, or two built from
 * one document — and still be different songs.
 */
function bringsAnotherProjectId(
    before: Doc<unknown>,
    after: Doc<unknown>,
    identity: SettledProjectIdentity | undefined
): boolean {
    if (!identity) {
        return false;
    }
    const held = readProjectIdValues(before);
    if (held.size === 0) {
        return false;
    }
    held.add(identity.projectId);
    return [...readProjectIdValues(after)].some((projectId) => !held.has(projectId));
}

/**
 * Whether `docId` names a document this node is willing to host. We only
 * accept syncs for the root project doc, the session branch-metadata doc,
 * and branch content docs — never an arbitrary doc minted by a remote peer.
 */
function isKnownDocId(docId: string): boolean {
    return docId === DOC_PREFIX_ROOT || docId === DOC_BRANCHES || docId.startsWith(DOC_PREFIX_BRANCH);
}

// Sync state is per-peer per-doc: each document requires its own Automerge SyncState.
type PerDocSyncStateMap = Map<string, SyncState>;
type SyncStateMap = Map<PeerId, PerDocSyncStateMap>;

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
 */
export class AutomergeSync {
    private syncStates: SyncStateMap = new Map();
    /** Tail of the in-flight sync generation per `${peerId} ${docId}`. */
    private sendQueues = new Map<string, Promise<void>>();
    private peerManager: PeerSyncTransport;
    private unsubscribeFromChanges: (() => void) | null = null;
    private hooks: AutomergeSyncHooks;
    /**
     * Guard set while a received remote sync is being written into the
     * repository. The change subscription checks it and skips re-broadcasting
     * so a received sync doesn't bounce straight back to every peer. Safe as a
     * flag here because the write it brackets is synchronous.
     */
    private isApplyingRemoteSync = false;
    /**
     * Sync channels closed after repeated sanitation failures, keyed
     * `${peerId} ${docId}` — see `closeSyncChannel`.
     */
    private quarantinedChannels = new Set<string>();
    /**
     * Peers refused for having a separately created project. Kept apart from
     * the quarantine, which `forgetPeer` lifts while deliveries the peer sent
     * before the refusal may still be waiting. A rejoin needs a new invite,
     * which mints a new peer ID.
     */
    private refusedPeerIds = new Set<PeerId>();
    /**
     * Consecutive sanitation failures per `${peerId} ${docId}`. An entry only
     * exists while a channel is mid-streak: any delivery that sanitizes
     * deletes it, so faults separated by successful traffic never add up.
     */
    private sanitationFailures = new Map<string, number>();
    private persistenceTail = Promise.resolve();
    private persistenceBarrierCount = 0;
    private lifecycleGeneration = 0;
    private pendingPersistenceTasks = new Set<Promise<void>>();
    private retainedTransitions = new Map<SyncPersistenceTransition, RetainedSyncTransition>();
    private lastPersistenceFailure: { error: Error; durable: unknown } | null = null;
    private teardownSettlement: Promise<void> | null = null;

    constructor(peerManager: PeerSyncTransport, hooks: AutomergeSyncHooks = {}) {
        this.peerManager = peerManager;
        this.hooks = hooks;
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
                this.sendDocSyncToAllPeers(docId);
            } else {
                this.sendSyncToAllPeers();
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
        this.syncStates.clear();
        this.sendQueues.clear();
        this.quarantinedChannels.clear();
        this.refusedPeerIds.clear();
        this.sanitationFailures.clear();
    }

    /** Wait for every received persistence attempt and report its durable outcome. */
    async flushPersistence(): Promise<{ status: 'settled' } | { status: 'retry-required'; error: unknown }> {
        for (;;) {
            const tasks = [...this.pendingPersistenceTasks];
            await Promise.all(tasks.map((task) => task.catch(() => undefined)));
            await Promise.resolve();
            if (this.pendingPersistenceTasks.size === 0) {
                break;
            }
        }
        if (this.lastPersistenceFailure || this.retainedTransitions.size > 0) {
            return {
                status: 'retry-required',
                error: this.lastPersistenceFailure?.error ?? new Error('Durable collaboration handoff requires retry'),
            };
        }
        return { status: 'settled' };
    }

    /** Retry unresolved persistence and handoff work against the current outgoing root. */
    settleDurableTeardown(): Promise<void> {
        if (this.teardownSettlement) {
            return this.teardownSettlement;
        }
        const settlement = this.settlePersistenceForTeardown();
        this.teardownSettlement = settlement;
        void settlement.then(
            () => {
                if (this.teardownSettlement === settlement) {
                    this.teardownSettlement = null;
                }
            },
            () => {
                if (this.teardownSettlement === settlement) {
                    this.teardownSettlement = null;
                }
            }
        );
        return settlement;
    }

    private async settlePersistenceForTeardown(): Promise<void> {
        const drained = await this.flushPersistence();
        if (drained.status === 'settled') {
            return;
        }
        await this.retryDurableObligations();
    }

    private trackPersistenceTask(task: Promise<void>): void {
        this.pendingPersistenceTasks.add(task);
        void task.then(
            () => this.pendingPersistenceTasks.delete(task),
            () => this.pendingPersistenceTasks.delete(task)
        );
        this.persistenceTail = task.then(
            () => undefined,
            () => undefined
        );
    }

    private retainPersistenceFailure(error: unknown, durable: unknown): void {
        this.lastPersistenceFailure = { error: toError(error), durable };
    }

    private retainTransition(
        transition: SyncPersistenceTransition,
        projectId: string,
        settlement: RetainedSyncTransition['settlement']
    ): void {
        if (!this.retainedTransitions.has(transition)) {
            this.retainedTransitions.set(transition, { projectId, settlement });
        }
    }

    private static getTransitionFailure(result: SyncTransitionSettlement): Error | null {
        if (!result || result.status !== 'retry-required') {
            return null;
        }
        return toError(result.error);
    }

    private static getPersistenceFailure(result: Awaited<ReturnType<typeof runCrdtPersistenceBarrier>>): Error | null {
        if (result.status === 'failed') {
            return toError(result.error);
        }
        if (result.status === 'superseded') {
            return new Error('CRDT persistence was superseded before durable teardown completed');
        }
        if (result.status === 'skipped') {
            return new Error('CRDT persistence was declined before durable teardown completed');
        }
        return null;
    }

    private async retryDurableObligations(): Promise<void> {
        const failures: unknown[] = [];
        for (const [transition, retained] of [...this.retainedTransitions]) {
            if (retained.settlement !== 'abort') {
                continue;
            }
            try {
                const result = await transition.abort();
                const failure = AutomergeSync.getTransitionFailure(result);
                if (failure) {
                    failures.push(failure);
                    continue;
                }
                this.retainedTransitions.delete(transition);
            } catch (error) {
                failures.push(error);
            }
        }

        const commitTransitions = [...this.retainedTransitions].filter(
            ([, retained]) => retained.settlement === 'commit'
        );
        if (commitTransitions.length === 0 && !this.lastPersistenceFailure) {
            if (failures.length === 1) {
                throw failures[0];
            }
            if (failures.length > 1) {
                throw new AggregateError(failures, 'Durable collaboration handoff rollback failed');
            }
            return;
        }
        const root = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
        if (!root) {
            failures.push(
                this.lastPersistenceFailure?.error ?? new Error('Current project root is unavailable for teardown')
            );
            throw failures.length === 1
                ? failures[0]
                : new AggregateError(failures, 'Durable collaboration teardown failed');
        }
        const expectedRootHeads = [...getHeads(root)].map(String).toSorted();
        const projectId = readSettledProjectId(root.projectMeta);
        const persistence = await runCrdtPersistenceBarrier(async ({ persistCurrentProject }) => {
            await persistCurrentProject(expectedRootHeads);
        });
        const persistenceFailure = AutomergeSync.getPersistenceFailure(persistence);
        if (persistenceFailure) {
            this.retainPersistenceFailure(persistenceFailure, persistence.durable);
            failures.push(persistenceFailure);
            throw failures.length === 1
                ? failures[0]
                : new AggregateError(failures, 'Durable collaboration teardown failed');
        }
        if (
            persistence.status !== 'settled' ||
            persistence.mode !== 'exact' ||
            !haveSameHeads(persistence.expectedRootHeads, expectedRootHeads)
        ) {
            failures.push(new Error('Exact CRDT persistence did not reserve the outgoing project root'));
            throw failures.length === 1
                ? failures[0]
                : new AggregateError(failures, 'Durable collaboration teardown failed');
        }

        for (const [transition, retained] of commitTransitions) {
            const currentRoot = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
            const currentProjectId = currentRoot ? readSettledProjectId(currentRoot.projectMeta) : undefined;
            if (
                !projectId ||
                retained.projectId !== projectId ||
                currentProjectId !== projectId ||
                !currentRoot ||
                !haveSameHeads(expectedRootHeads, getHeads(currentRoot))
            ) {
                failures.push(new Error('Prepared asset owner handoff no longer matches the outgoing project owner'));
                continue;
            }
            try {
                const result = await transition.commit();
                const failure = AutomergeSync.getTransitionFailure(result);
                if (failure) {
                    failures.push(failure);
                    continue;
                }
                this.retainedTransitions.delete(transition);
            } catch (error) {
                failures.push(error);
            }
        }
        this.lastPersistenceFailure = null;
        if (failures.length > 0) {
            const error =
                failures.length === 1
                    ? failures[0]
                    : new AggregateError(failures, 'Durable collaboration handoff failed');
            throw error;
        }
    }

    private static channelKey(peerId: PeerId, docId: string): string {
        return `${peerId} ${docId}`;
    }

    /** Initialize sync state for a new peer and send initial sync. */
    addPeer(peerId: PeerId): void {
        this.syncStates.set(peerId, new Map());
        this.sendSyncToPeer(peerId);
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
        this.syncStates.delete(peerId);
        for (const key of this.sendQueues.keys()) {
            if (key.startsWith(`${peerId} `)) {
                this.sendQueues.delete(key);
            }
        }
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
            this.hooks.onSyncQuarantineLifted?.({ peerId });
        }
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
        if (!isKnownDocId(docId)) {
            logger.warn('[AutomergeSync] Dropping sync for unknown docId from peer', peerId, docId);
            return;
        }
        if (this.isChannelClosed(peerId, docId)) {
            return;
        }
        const captured = this.hooks.captureSyncAcceptance?.({ peerId, docId });
        const accepted = captured?.accepted ?? !(this.hooks.canApplySync && !this.hooks.canApplySync(peerId, docId));
        if (!accepted) {
            logger.warn('[AutomergeSync] Dropping sync rejected by canApplySync', peerId, docId);
            return;
        }
        this.receiveAcceptedSync({
            peerId,
            docId,
            generation: this.lifecycleGeneration,
            decode: (doc, syncState) => {
                const [nextDoc, nextState] = receiveSyncMessage(
                    clone(doc),
                    syncState,
                    base64ToBytes(syncMessageBase64)
                );
                return [nextDoc, nextState];
            },
            acceptance: {
                senderIsHost: captured?.senderIsHost ?? false,
                protectedProjectIdentity:
                    captured?.protectedProjectIdentity ??
                    (docId === DOC_PREFIX_ROOT
                        ? (() => {
                              const projectId = this.hooks.getProtectedProjectId?.({ peerId, docId });
                              return projectId ? { projectId } : undefined;
                          })()
                        : undefined),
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
        this.syncStates.set(peerId, new Map([[docId, syncState]]));
        const captured = this.hooks.captureSyncAcceptance?.({ peerId, docId });
        if (captured && !captured.accepted) {
            return;
        }
        this.receiveAcceptedSync({
            peerId,
            docId,
            generation: this.lifecycleGeneration,
            acceptance: { senderIsHost: captured?.senderIsHost ?? false },
            decode: (doc, currentState) => [merge(clone(doc), receivedRoot), currentState],
        });
        for (const branchDocId of getCrdtDocIds()) {
            if (branchDocId.startsWith(DOC_PREFIX_BRANCH)) {
                this.queueDocSyncToPeer({ peerId, docId: branchDocId });
            }
        }
    }

    private receiveAcceptedSync(delivery: AcceptedDelivery): void {
        const { peerId, docId, generation, acceptance, decode } = delivery;
        if (generation !== this.lifecycleGeneration) {
            return;
        }
        // A delivery deferred behind a barrier or transition was admitted
        // before its channel may have closed.
        if (this.isChannelClosed(peerId, docId)) {
            return;
        }
        if (this.persistenceBarrierCount > 0) {
            const barrier = this.persistenceTail;
            void barrier.then(() => {
                this.receiveAcceptedSync(delivery);
            });
            return;
        }

        const transition = waitForCrdtDocumentTransition(docId);
        if (transition) {
            void transition.then((outcome) => {
                if (outcome === 'committed' && generation === this.lifecycleGeneration) {
                    this.receiveAcceptedSync(delivery);
                }
                return undefined;
            });
            return;
        }

        let doc = getCrdtDoc(docId);
        if (!doc) {
            // Known-but-absent doc — peer is syncing a branch or metadata doc
            // we don't have yet. Initialize empty and let the sync fill it in.
            createCrdtDoc(docId);
            doc = getCrdtDoc(docId)!;
        }

        const peerStates = this.syncStates.get(peerId) ?? new Map<string, SyncState>();
        const syncState = peerStates.get(docId) ?? initSyncState();
        // Captured before the merge so the applied change set can be measured.
        const before_heads = getHeads(doc);

        let newDoc: Doc<unknown>;
        let newSyncState: SyncState;
        try {
            [newDoc, newSyncState] = decode(doc, syncState);
        } catch (error) {
            logger.warn('[AutomergeSync] Malformed sync message from peer', peerId, error);
            return;
        }

        // Merging two separately created projects keeps one `tracks` object and
        // drops the other, so a second origin may only reach an empty root.
        // `newDoc` is a clone: returning here leaves the live document as it was.
        if (
            docId === DOC_PREFIX_ROOT &&
            before_heads.length > 0 &&
            (readDocumentOrigins(newDoc, before_heads).length > 0 ||
                bringsAnotherProjectId(doc, newDoc, acceptance.protectedProjectIdentity))
        ) {
            this.refuseUnrelatedProject({ peerId, docId, peerStates });
            return;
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
            this.handleSanitationFailure({
                peerId,
                docId,
                peerStates,
                mergedDoc: newDoc,
                beforeHeads: before_heads,
                error: sanitation_error,
            });
            return;
        }
        sanitized_doc = protectProjectIdentity(
            sanitized_doc,
            docId === DOC_PREFIX_ROOT ? acceptance.protectedProjectIdentity : undefined
        );

        // A delivery that sanitizes ends the streak. The bound exists for
        // isolated allocation faults, so faults separated by working traffic
        // must never accumulate into a close.
        this.sanitationFailures.delete(AutomergeSync.channelKey(peerId, docId));

        // CC-3 — decide what this sync is allowed to invalidate *before* the
        // repository moves, while `doc` still holds the pre-sync heads.
        const reconciles_replay_authority = touchesActionHistory({
            docId,
            beforeHeads: before_heads,
            syncedDoc: sanitized_doc,
        });

        const documentChanged = !haveSameHeads(before_heads, getHeads(sanitized_doc));
        const converged = Boolean(
            newSyncState.theirHeads && haveSameHeads(getHeads(sanitized_doc), newSyncState.theirHeads)
        );
        const rootHeads =
            docId === DOC_PREFIX_ROOT ? [...getHeads(sanitized_doc)].map(String).toSorted() : ([] as string[]);
        const projectId =
            docId === DOC_PREFIX_ROOT
                ? readSettledProjectId((sanitized_doc as Doc<Record<string, unknown>>).projectMeta)
                : undefined;
        if (
            !documentChanged &&
            docId === DOC_PREFIX_ROOT &&
            projectId !== undefined &&
            acceptance.senderIsHost &&
            this.hooks.prepareSyncPersistence !== undefined
        ) {
            this.queueRootPersistence({
                peerId,
                docId,
                projectId,
                rootHeads,
                generation,
                senderIsHost: acceptance.senderIsHost,
                validateBeforePublication: () => {
                    const currentRoot = getCrdtDoc(DOC_PREFIX_ROOT);
                    return Boolean(currentRoot && haveSameHeads(rootHeads, getHeads(currentRoot)));
                },
                publish: () => {
                    peerStates.set(docId, newSyncState);
                    this.syncStates.set(peerId, peerStates);
                    if (converged) {
                        this.hooks.onSyncConverged?.({ peerId, docId });
                    }
                },
                publishBeforePersistence: false,
                documentChanged,
                failureLabel: '[AutomergeSync] No-op root owner adoption failed:',
            });
            return;
        }
        if (!documentChanged && this.hooks.prepareSyncPersistence !== undefined) {
            peerStates.set(docId, newSyncState);
            this.syncStates.set(peerId, peerStates);
            if (converged) {
                this.hooks.onSyncConverged?.({ peerId, docId });
            }
            this.scheduleAcceptedSyncProgress({ peerId, docId, documentChanged, generation });
            return;
        }

        const publish = () => {
            peerStates.set(docId, newSyncState);
            this.syncStates.set(peerId, peerStates);
            this.isApplyingRemoteSync = true;
            try {
                replaceCrdtDocInLineage({ id: docId, doc: sanitized_doc });
            } finally {
                this.isApplyingRemoteSync = false;
            }
            if (documentChanged) {
                this.hooks.onSyncApplied?.({ peerId, docId });
            }
            if (converged) {
                this.hooks.onSyncConverged?.({ peerId, docId });
            }
            if (reconciles_replay_authority) {
                syncActionReplayMetadata(actionHistoryStore.value?.entries ?? []);
            }
        };

        const holdsRootPersistenceBarrier =
            docId === DOC_PREFIX_ROOT && this.hooks.prepareSyncPersistence !== undefined;
        if (holdsRootPersistenceBarrier) {
            this.queueRootPersistence({
                peerId,
                docId,
                projectId,
                rootHeads,
                generation,
                senderIsHost: acceptance.senderIsHost,
                validateBeforePublication: () => {
                    const currentHeads = getCrdtDoc(DOC_PREFIX_ROOT);
                    return Boolean(currentHeads && haveSameHeads(before_heads, getHeads(currentHeads)));
                },
                publish: () => {
                    publish();
                },
                publishBeforePersistence: true,
                documentChanged,
                failureLabel: '[AutomergeSync] Failed to persist after receiving sync:',
                retryAgainstNewerRoot: () => {
                    this.receiveAcceptedSync(delivery);
                },
            });
            return;
        }

        publish();
        this.scheduleAcceptedSyncProgress({ peerId, docId, documentChanged, generation });
        const persistence = this.persistenceTail.then(async () => {
            try {
                await persistCrdtProject(docId === DOC_PREFIX_ROOT ? rootHeads : undefined);
                this.lastPersistenceFailure = null;
            } catch (error) {
                logger.warn('[AutomergeSync] Failed to persist after receiving sync:', error);
                this.retainPersistenceFailure(error, { write: 'none' });
                this.hooks.onPersistError?.(error);
            }
        });
        this.trackPersistenceTask(persistence);
    }

    private async settleTransitionAbort(
        transition: SyncPersistenceTransition | undefined
    ): Promise<TransitionSettlementResult> {
        if (!transition) {
            return { status: 'settled' };
        }
        try {
            const failure = AutomergeSync.getTransitionFailure(await transition.abort());
            return failure ? { status: 'failed', error: failure } : { status: 'settled' };
        } catch (error) {
            return { status: 'failed', error: toError(error) };
        }
    }

    private async prepareRootPersistence(request: RootPersistenceRequest): Promise<RootPersistencePreparationResult> {
        if (request.generation !== this.lifecycleGeneration) {
            return { status: 'declined', retryAgainstNewerRoot: false };
        }
        let prepared: SyncPersistencePreparation | undefined;
        try {
            prepared = await this.hooks.prepareSyncPersistence?.({
                peerId: request.peerId,
                docId: request.docId,
                projectId: request.projectId,
                rootHeads: request.rootHeads,
                senderIsHost: request.senderIsHost,
            });
        } catch (error) {
            return { status: 'failed', error: toError(error), retainAbort: false };
        }
        if (prepared?.status === 'failed') {
            return {
                status: 'failed',
                error: new Error(`Durable asset owner handoff preparation failed: ${prepared.reason}`),
                retainAbort: false,
            };
        }
        const transition = prepared;
        if (transition?.status === 'retry-required' && transition.phase === 'abort') {
            const abort = await this.settleTransitionAbort(transition);
            return {
                status: 'failed',
                error: toError(
                    transition.error ??
                        (abort.status === 'failed' ? abort.error : undefined) ??
                        new Error('Durable asset owner handoff preparation failed')
                ),
                transition,
                retainAbort: abort.status === 'failed',
            };
        }
        if (request.generation === this.lifecycleGeneration && request.validateBeforePublication()) {
            return { status: 'ready', transition };
        }
        const abort = await this.settleTransitionAbort(transition);
        if (abort.status === 'failed') {
            return { status: 'failed', error: abort.error, transition, retainAbort: true };
        }
        return {
            status: 'declined',
            retryAgainstNewerRoot: request.generation === this.lifecycleGeneration,
        };
    }

    private async persistExactRoot(
        request: RootPersistenceRequest,
        persistCurrentProject: PersistCurrentProject
    ): Promise<ExactRootPersistenceResult> {
        const persisted = await persistCurrentProject(request.rootHeads);
        const failure = AutomergeSync.getPersistenceFailure(persisted);
        if (failure) {
            return { status: 'failed', error: failure, durable: persisted.durable };
        }
        if (
            persisted.status !== 'settled' ||
            persisted.mode !== 'exact' ||
            !haveSameHeads(persisted.expectedRootHeads, request.rootHeads)
        ) {
            return {
                status: 'failed',
                error: new Error('Exact CRDT persistence did not reserve the synchronized project root'),
                durable: persisted.durable,
            };
        }
        const currentRoot = getCrdtDoc<Record<string, unknown>>(DOC_PREFIX_ROOT);
        const currentProjectId = currentRoot ? readSettledProjectId(currentRoot.projectMeta) : undefined;
        if (
            request.generation !== this.lifecycleGeneration ||
            !currentRoot ||
            !haveSameHeads(request.rootHeads, getHeads(currentRoot)) ||
            currentProjectId !== request.projectId
        ) {
            return {
                status: 'failed',
                error: new Error('Collaboration root persistence was superseded before owner handoff'),
                durable: persisted.durable,
            };
        }
        return { status: 'settled', durable: persisted.durable };
    }

    private async settleTransitionCommit(
        transition: SyncPersistenceTransition | undefined
    ): Promise<TransitionSettlementResult> {
        if (!transition) {
            return { status: 'settled' };
        }
        try {
            const failure = AutomergeSync.getTransitionFailure(await transition.commit());
            return failure ? { status: 'failed', error: failure } : { status: 'settled' };
        } catch (error) {
            return { status: 'failed', error: toError(error) };
        }
    }

    private async executeRootPersistence(
        request: RootPersistenceRequest,
        persistCurrentProject: PersistCurrentProject
    ): Promise<RootPersistenceExecutionResult> {
        const preparation = await this.prepareRootPersistence(request);
        if (preparation.status === 'declined') {
            return {
                status: 'declined',
                publicationStarted: false,
                persistenceStarted: false,
                retryAgainstNewerRoot: preparation.retryAgainstNewerRoot,
                failureStage: 'persist',
            };
        }
        if (preparation.status === 'failed') {
            if (preparation.transition && preparation.retainAbort && request.projectId) {
                this.retainTransition(preparation.transition, request.projectId, 'abort');
            }
            return {
                status: 'failed',
                error: preparation.error,
                transition: preparation.transition,
                publicationStarted: false,
                persistenceStarted: false,
                retryAgainstNewerRoot: false,
                failureStage: 'persist',
            };
        }
        const transition = preparation.transition;
        let publicationStarted = false;
        let persistenceStarted = false;
        try {
            if (request.publishBeforePersistence) {
                request.publish();
                publicationStarted = true;
            }
            persistenceStarted = true;
            const persistence = await this.persistExactRoot(request, persistCurrentProject);
            if (persistence.status === 'failed') {
                this.retainPersistenceFailure(persistence.error, persistence.durable);
                if (transition && request.projectId) {
                    this.retainTransition(transition, request.projectId, 'commit');
                }
                return {
                    status: 'failed',
                    error: persistence.error,
                    transition,
                    publicationStarted,
                    persistenceStarted,
                    retryAgainstNewerRoot: false,
                    failureStage: 'persist',
                };
            }
            if (!request.publishBeforePersistence) {
                request.publish();
                publicationStarted = true;
            }
            const commit = await this.settleTransitionCommit(transition);
            if (commit.status === 'failed') {
                if (transition && request.projectId) {
                    this.retainTransition(transition, request.projectId, 'commit');
                }
                return {
                    status: 'failed',
                    error: commit.error,
                    transition,
                    publicationStarted,
                    persistenceStarted,
                    retryAgainstNewerRoot: false,
                    failureStage: 'post-persist',
                };
            }
            this.lastPersistenceFailure = null;
            this.scheduleAcceptedSyncProgress({
                peerId: request.peerId,
                docId: request.docId,
                documentChanged: request.documentChanged,
                generation: request.generation,
            });
            return {
                status: 'settled',
                transition,
                publicationStarted,
                persistenceStarted,
                retryAgainstNewerRoot: false,
                failureStage: 'post-persist',
            };
        } catch (error) {
            if (transition && request.projectId && (publicationStarted || persistenceStarted)) {
                this.retainTransition(transition, request.projectId, 'commit');
            }
            return {
                status: 'failed',
                error: toError(error),
                transition,
                publicationStarted,
                persistenceStarted,
                retryAgainstNewerRoot: false,
                failureStage: 'persist',
            };
        }
    }

    private reportRootPersistenceResult(
        request: RootPersistenceRequest,
        barrier: PersistenceBarrierResult,
        execution: RootPersistenceExecutionResult | undefined
    ): void {
        if (barrier.status === 'skipped' && execution?.status === 'declined') {
            return;
        }
        const failure = AutomergeSync.getPersistenceFailure(barrier);
        if (!failure) {
            return;
        }
        if (
            execution?.transition &&
            request.projectId &&
            (execution.publicationStarted || execution.persistenceStarted)
        ) {
            this.retainTransition(execution.transition, request.projectId, 'commit');
        }
        if (barrier.status === 'superseded' || (barrier.status === 'skipped' && execution?.status !== 'declined')) {
            this.retainPersistenceFailure(failure, barrier.durable);
        }
        logger.warn(request.failureLabel, failure);
        if (execution?.failureStage === 'post-persist') {
            this.hooks.onPostPersistError?.(failure);
        } else {
            this.hooks.onPersistError?.(failure);
        }
    }

    private async runRootPersistence(
        request: RootPersistenceRequest,
        execution: RootPersistenceExecutionHolder
    ): Promise<void> {
        const barrier = await runCrdtPersistenceBarrier(async ({ persistCurrentProject }) => {
            const result = await this.executeRootPersistence(request, persistCurrentProject);
            execution.value = result;
            if (result.status === 'failed') {
                throw result.error;
            }
        });
        this.reportRootPersistenceResult(request, barrier, execution.value);
    }

    private queueRootPersistence(request: RootPersistenceRequest): void {
        this.persistenceBarrierCount += 1;
        const execution: RootPersistenceExecutionHolder = {};
        const task = this.runRootPersistence(request, execution).finally(() => {
            this.persistenceBarrierCount -= 1;
            if (execution.value?.retryAgainstNewerRoot && request.generation === this.lifecycleGeneration) {
                request.retryAgainstNewerRoot?.();
            }
        });
        this.trackPersistenceTask(task);
    }

    /**
     * Continue a successful Automerge exchange after the accepted document and
     * its per-peer state are committed. Repository publication deliberately
     * suppresses its own change notification while applying remote state, so
     * the protocol reply and relay have to be scheduled here instead.
     */
    private scheduleAcceptedSyncProgress({
        peerId,
        docId,
        documentChanged,
        generation,
    }: {
        peerId: PeerId;
        docId: string;
        documentChanged: boolean;
        generation: number;
    }): void {
        if (generation !== this.lifecycleGeneration) {
            return;
        }
        if (documentChanged) {
            this.sendDocSyncToAllPeers(docId, generation);
            return;
        }
        if (!this.peerManager.getConnectedPeerIds().includes(peerId)) {
            return;
        }
        this.queueDocSyncToPeer({ peerId, docId, generation, requireConnected: true });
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
    private handleSanitationFailure({
        peerId,
        docId,
        peerStates,
        mergedDoc,
        beforeHeads,
        error,
    }: {
        peerId: PeerId;
        docId: string;
        peerStates: PerDocSyncStateMap;
        mergedDoc: Doc<unknown>;
        beforeHeads: Heads;
        error: unknown;
    }): void {
        logger.warn('[AutomergeSync] Remote document sanitation failed', peerId, docId, error);

        peerStates.delete(docId);
        this.syncStates.set(peerId, peerStates);

        const rollback = this.rollBackSyncedDocument({ docId, mergedDoc, beforeHeads });
        if (rollback.status === 'failed') {
            logger.warn('[AutomergeSync] Could not roll back a failed document', peerId, docId, rollback.error);
            this.closeSyncChannel({ peerId, docId, error: rollback.error });
            return;
        }

        const key = AutomergeSync.channelKey(peerId, docId);
        const failures = (this.sanitationFailures.get(key) ?? 0) + 1;
        this.sanitationFailures.set(key, failures);

        if (failures >= MAX_SANITATION_FAILURES) {
            this.closeSyncChannel({ peerId, docId, error });
            return;
        }

        // Tell the peer where this node actually stands. Without it the peer
        // is left believing the discarded changes landed, and nothing in the
        // protocol would ever offer them again.
        this.queueDocSyncToPeer({ peerId, docId });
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
            this.isApplyingRemoteSync = true;
            try {
                if (restored_doc === null) {
                    removeCrdtDoc(docId);
                } else {
                    replaceCrdtDocInLineage({ id: docId, doc: restored_doc });
                }
            } finally {
                this.isApplyingRemoteSync = false;
            }
            if (restored_doc === null) {
                this.forgetDocumentSyncState(docId);
            }
            return { status: 'rolled-back' };
        } catch (rollbackError) {
            return { status: 'failed', error: rollbackError };
        }
    }

    /**
     * Drop every peer's protocol state for a document that no longer exists.
     *
     * A SyncState asserts that both sides already agreed on changes; keeping
     * one for an id that has been rolled back to absence would let a later
     * re-creation of that id skip exactly the changes it needs to be filled
     * with. A queued generation for it would run against the same stale
     * agreement.
     */
    private forgetDocumentSyncState(docId: string): void {
        for (const peerStates of this.syncStates.values()) {
            peerStates.delete(docId);
        }
        for (const key of this.sendQueues.keys()) {
            if (key.endsWith(` ${docId}`)) {
                this.sendQueues.delete(key);
            }
        }
    }

    private isChannelClosed(peerId: PeerId, docId: string): boolean {
        return this.refusedPeerIds.has(peerId) || this.quarantinedChannels.has(AutomergeSync.channelKey(peerId, docId));
    }

    /**
     * Refuse a peer whose separately created project arrived. Not a quarantine
     * report: that tells people to rejoin, which cannot relate the two
     * projects.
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
        this.refusedPeerIds.add(peerId);
        this.hooks.onUnrelatedProject?.({ peerId });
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
        const key = AutomergeSync.channelKey(peerId, docId);
        logger.warn('[AutomergeSync] Quarantining a peer sync channel', peerId, docId, error);
        this.quarantinedChannels.add(key);
        this.sanitationFailures.delete(key);
        this.hooks.onSyncQuarantine?.({ peerId, docId, error });
    }

    /** Handle an incoming peer message. */
    handlePeerMessage({ peerId, message }: { peerId: PeerId; message: PeerMessage }): void {
        if (message.type === 'crdt-sync') {
            this.receiveSync({ peerId, docId: message.docId, syncMessageBase64: message.data });
        }
    }

    /** Generate and send sync messages to a specific peer for all known documents. */
    private sendSyncToPeer(peerId: PeerId): void {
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

    /**
     * Serialize sync generation per (peer, document).
     *
     * A SyncState now advances only after its message is on the wire, so a
     * second generation started while the first is still sending would run
     * against a state that is about to move — producing a duplicate message and
     * committing the two results out of order.
     */
    private queueDocSyncToPeer({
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
        const key = AutomergeSync.channelKey(peerId, docId);
        // Nothing is generated for a closed channel: this peer and this
        // document can no longer converge, so continuing to send is waste.
        if (this.isChannelClosed(peerId, docId)) {
            return;
        }
        const previous = this.sendQueues.get(key) ?? Promise.resolve();
        const next = previous.then(async () => {
            if (generation !== undefined && generation !== this.lifecycleGeneration) {
                return;
            }
            if (requireConnected && !this.peerManager.getConnectedPeerIds().includes(peerId)) {
                return;
            }
            await this.sendDocSyncToPeer({ peerId, docId });
        });
        const settled = next.catch((error: unknown) => {
            logger.warn('[AutomergeSync] Sync generation failed', peerId, docId, error);
        });
        this.sendQueues.set(key, settled);
        void settled.then(() => {
            // Only the tail may be dropped; a newer queue entry must survive.
            if (this.sendQueues.get(key) === settled) {
                this.sendQueues.delete(key);
            }
        });
    }

    /** Generate and send a sync message for one document to one peer. */
    private async sendDocSyncToPeer({ peerId, docId }: { peerId: PeerId; docId: string }): Promise<void> {
        // Re-checked here, not only at queue time: a generation queued while
        // the channel was open runs a turn later, and the channel can close in
        // between — the last failed delivery queues a reply and the next one
        // quarantines. A closed channel must not emit that reply.
        if (this.isChannelClosed(peerId, docId)) {
            return;
        }

        const doc = getCrdtDoc(docId);
        if (!doc) {
            return;
        }

        const peerStates = this.syncStates.get(peerId) ?? new Map<string, SyncState>();
        const syncState = peerStates.get(docId) ?? initSyncState();

        const [newSyncState, syncMessage] = generateSyncMessage(doc, syncState);

        if (!syncMessage) {
            // Nothing to deliver, so there is no delivery to order against.
            peerStates.set(docId, newSyncState);
            this.syncStates.set(peerId, peerStates);
            return;
        }

        const message: PeerMessage = {
            type: 'crdt-sync',
            docId,
            data: bytesToBase64(syncMessage),
        };

        try {
            await this.peerManager.sendCrdtSync({ peerId, message });
        } catch (error) {
            // The peer never received these changes. Leaving its SyncState
            // where it was is what makes the failure retryable: the next
            // generation reproduces this exact message instead of skipping it
            // as already delivered.
            logger.warn('[AutomergeSync] Failed to send a sync message to peer', peerId, docId, error);
            this.hooks.onSendError?.({ peerId, docId, error });
            return;
        }

        peerStates.set(docId, newSyncState);
        this.syncStates.set(peerId, peerStates);
    }

    /** Generate and send sync messages to all connected peers. */
    private sendSyncToAllPeers(): void {
        for (const peerId of this.peerManager.getConnectedPeerIds()) {
            this.sendSyncToPeer(peerId);
        }
    }

    /**
     * §138.1 — Fast path for single-doc mutations: only invoke
     * generateSyncMessage for the doc that actually changed, across all
     * connected peers. Cuts per-edit work from O(peers × docs) to
     * O(peers × 1).
     */
    private sendDocSyncToAllPeers(docId: string, generation?: number): void {
        for (const peerId of this.peerManager.getConnectedPeerIds()) {
            this.queueDocSyncToPeer({ peerId, docId, generation, requireConnected: generation !== undefined });
        }
    }
}
