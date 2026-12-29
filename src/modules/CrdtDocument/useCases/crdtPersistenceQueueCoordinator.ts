import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';

import {
    createCrdtPersistenceRootLineageConflictError,
    type CrdtPersistenceRootLineageConflictError,
} from '../errors/CrdtPersistenceRootLineageConflictError';
import { type DocId, type DocumentBundle } from '../models/CrdtDocumentTypes';
import { DEFAULT_CRDT_ROOT_LINEAGE, parseCrdtRootLineage } from '../models/CrdtRootLineage';
import { automergeRepository } from '../repositories/automergeRepository';
import {
    loadPersistenceSnapshotFromIdb,
    type CrdtPersistenceSnapshot,
} from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import {
    EMPTY_PERSISTENCE_AUTHORITY,
    type CrdtPersistenceAuthority,
} from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { type SaveAllToIdbResult } from '../repositories/crdtPersistence/saveAllToIdb';
import { type SaveIncrementalsToIdbResult } from '../repositories/crdtPersistence/saveIncrementalsToIdb';
import { isBranchStateLockAvailable } from '../repositories/isBranchStateLockAvailable';

import { branchTransitionHold } from './crdtBranching/branchTransitionHold';
import { runWithBranchPersistenceLock } from './crdtBranching/runWithBranchPersistenceLock';
import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import {
    type AuthorityCheckResult,
    type CrdtPersistenceDurableDisposition,
    type CrdtPersistenceQueueState,
    type FlushOutcome,
    type PendingFullSnapshot,
    type PersistenceAttempt,
    type PersistStepOptions,
} from './crdtPersistenceQueueTypes';
import { CRDT_PROJECT_COMPACTION_THRESHOLD, crdtProjectCompactionState } from './crdtProjectCompactionState';
import { crdtPendingChunkFlush } from './flushCrdtPendingChunks';
import { getDurableDocumentIds } from './getDurableDocumentIds';
import { getPersistenceMembershipConflict } from './getPersistenceMembershipConflict';
import { getSortedDocumentIds } from './getSortedDocumentIds';
import { inFlightProjectLoads } from './inFlightProjectLoads';
import { crdtFullSnapshotPersistence } from './persistCrdtFullSnapshot';
import { persistDetachedCrdtRoot } from './persistDetachedCrdtRoot';
import {
    reconcileConflictUnreadableRecords,
    type ConflictSnapshotWithUnreadable,
} from './reconcileConflictUnreadableRecords';
import {
    crdtPersistenceLoadStateReconciler,
    type LoadCrdtPersistenceOperationResult,
    type RollbackPersistenceContext,
} from './reconcileCrdtPersistenceLoadState';
import { sessionUndoWitnessStampPort } from './sessionUndoWitnessStampPort';
import { unreadableQueueState } from './unreadableQueueState';
import { whenProjectLoadsSettled } from './whenProjectLoadsSettled';

export type { RollbackPersistenceContext };

const CRDT_PERSISTENCE_QUEUE_STATE_KEY = 'crdtDocument.persistenceQueue';
const CRDT_PERSISTENCE_QUEUE_STATE_VERSION = 7;

function createInitialPersistenceQueueState(): CrdtPersistenceQueueState {
    return {
        version: CRDT_PERSISTENCE_QUEUE_STATE_VERSION,
        persistenceGeneration: 0,
        replacementCount: 0,
        persistenceAbortController: new AbortController(),
        operationTail: Promise.resolve(),
        pendingChunks: [],
        pendingFullSnapshot: null,
        exportFrontiers: new Map(),
        persistedBaseDocIds: new Set<DocId>([DOC_PREFIX_ROOT]),
        preservedUnreadableRecords: new Map(),
        unreadableStoredDocuments: [],
        persistedPreservedRecordKeys: new Set(),
        pendingDeletedUnreadableDocIds: new Set(),
        authority: null,
        activeRootLineage: DEFAULT_CRDT_ROOT_LINEAGE,
        nextRootLineage: null,
        rootLineageTransitionFrom: null,
        pendingRelabelFrom: null,
        detachedTarget: null,
        rootLineageConflict: null,
        replacementEpoch: null,
        lastCommittedSave: null,
        migrationReconciliationRequired: false,
        migrationMembershipConflict: null,
    };
}

const persistenceState = createHmrPersistentState<CrdtPersistenceQueueState>(
    CRDT_PERSISTENCE_QUEUE_STATE_KEY,
    createInitialPersistenceQueueState
);

if (persistenceState.version !== CRDT_PERSISTENCE_QUEUE_STATE_VERSION) {
    const previousOperationTail = getPreviousOperationTail(persistenceState);
    const previousGeneration =
        typeof persistenceState.persistenceGeneration === 'number' ? persistenceState.persistenceGeneration : 0;
    const previousReplacementCount =
        typeof persistenceState.replacementCount === 'number' ? persistenceState.replacementCount : 0;
    persistenceState.version = CRDT_PERSISTENCE_QUEUE_STATE_VERSION;
    persistenceState.persistenceGeneration = previousGeneration + 1;
    // A reload replaces no project: the count carries over unchanged so a
    // transition spanning the migration still sees its own project.
    persistenceState.replacementCount = previousReplacementCount;
    persistenceState.persistenceAbortController = new AbortController();
    persistenceState.pendingChunks = [];
    persistenceState.pendingFullSnapshot = null;
    persistenceState.exportFrontiers = new Map();
    persistenceState.persistedBaseDocIds = new Set<DocId>([DOC_PREFIX_ROOT]);
    unreadableQueueState.reset(persistenceState);
    persistenceState.authority = null;
    persistenceState.activeRootLineage = DEFAULT_CRDT_ROOT_LINEAGE;
    persistenceState.nextRootLineage = null;
    persistenceState.rootLineageTransitionFrom = null;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.detachedTarget = null;
    persistenceState.rootLineageConflict = null;
    persistenceState.replacementEpoch = null;
    persistenceState.lastCommittedSave = null;
    persistenceState.migrationReconciliationRequired = true;
    persistenceState.migrationMembershipConflict = null;

    const migrationGeneration = persistenceState.persistenceGeneration;
    const migrationRecovery = previousOperationTail.then(async () => {
        await reconcileMigrationPersistenceSnapshot(migrationGeneration);
        return compactCrdtProject({
            generation: migrationGeneration,
            settlePendingWrites: true,
            attempt: createPersistenceAttempt(),
            allowDetached: true,
        });
    });
    // Keep the tail usable after recovery failure. Snapshot reconciliation
    // remains required, while a failed full write retains its captured bytes.
    persistenceState.operationTail = migrationRecovery.then(
        () => undefined,
        () => undefined
    );
}

// Version-seven queue bytes and its in-flight tail remain valid. Older captures
// have no trustworthy frontier metadata, so their first capture is conservative.
if (!(persistenceState.exportFrontiers instanceof Map)) {
    persistenceState.exportFrontiers = new Map();
}
if (!Reflect.has(persistenceState, 'pendingRelabelFrom')) {
    persistenceState.pendingRelabelFrom = null;
}
if (!Reflect.has(persistenceState, 'detachedTarget')) {
    persistenceState.detachedTarget = null;
}
unreadableQueueState.ensureInitialized(persistenceState);

type RootLineageTransitionOperation = {
    type: 'root-lineage-transition';
    from: string;
    to: string;
};

export type CrdtPersistenceOperation = 'incremental' | 'compact' | RootLineageTransitionOperation;

export type AdoptInstalledSnapshotInput = {
    snapshot: CrdtPersistenceSnapshot;
    durableHeadsByDoc?: Map<DocId, string[]>;
};

export type LoadCrdtPersistenceOperation = (input: {
    shouldCommit: () => boolean;
    adoptInstalledSnapshot: (input: AdoptInstalledSnapshotInput) => void;
}) => Promise<LoadCrdtPersistenceOperationResult>;

export type CrdtPersistenceBarrierResult =
    | {
          status: 'settled';
          mode: 'ordinary';
          durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
      }
    | {
          status: 'settled';
          mode: 'exact';
          expectedRootHeads: readonly string[];
          durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
      }
    | { status: 'skipped'; reason: 'operation-declined'; durable: { write: 'none' } }
    | { status: 'superseded'; durable: CrdtPersistenceDurableDisposition }
    | { status: 'failed'; durable: CrdtPersistenceDurableDisposition; error: unknown };

export type CrdtPersistenceBarrierOperation = (input: {
    persistCurrentProject: (expectedRootHeads?: readonly string[]) => Promise<CrdtPersistenceBarrierResult>;
}) => Promise<void>;

function createPersistenceAttempt(): PersistenceAttempt {
    return { durable: { write: 'none' } };
}

function recordPersistenceNoop(attempt: PersistenceAttempt, authority: CrdtPersistenceAuthority): void {
    if (attempt.durable.write === 'none') {
        attempt.durable = { write: 'noop', authority };
    }
}

function recordPersistenceCommit(
    attempt: PersistenceAttempt,
    authority: CrdtPersistenceAuthority,
    generation: number
): void {
    attempt.durable = { write: 'committed', authority };
    persistenceState.lastCommittedSave = { generation, authority };
}

function getSuccessfulBarrierResult(
    attempt: PersistenceAttempt,
    expectedRootHeads?: readonly string[]
): CrdtPersistenceBarrierResult {
    let durable: Exclude<CrdtPersistenceDurableDisposition, { write: 'none' }>;
    if (attempt.durable.write === 'none') {
        durable = { write: 'noop', authority: persistenceState.authority ?? EMPTY_PERSISTENCE_AUTHORITY };
    } else {
        durable = attempt.durable;
    }
    if (expectedRootHeads) {
        return {
            status: 'settled',
            mode: 'exact',
            expectedRootHeads: [...expectedRootHeads],
            durable,
        };
    }
    return { status: 'settled', mode: 'ordinary', durable };
}

async function runWithQueueLock<TResult>(
    generation: number,
    runQueued: () => Promise<TResult>,
    onSuperseded: () => TResult
): Promise<TResult> {
    if (inFlightProjectLoads.size > 0) {
        await whenProjectLoadsSettled();
        if (generation !== persistenceState.persistenceGeneration) {
            return onSuperseded();
        }
    }
    return runWithBranchPersistenceLock(async () => {
        if (generation !== persistenceState.persistenceGeneration) {
            return onSuperseded();
        }
        return runQueued();
    });
}

/**
 * Run a cross-store lifecycle on the same tail as autosave and explicit CRDT
 * persistence. The caller may publish one exact repository revision and then
 * persist it without an autosave entering between those two steps.
 */
function runCrdtPersistenceBarrier(operation: CrdtPersistenceBarrierOperation): Promise<CrdtPersistenceBarrierResult> {
    const generation = persistenceState.persistenceGeneration;
    const attempt = createPersistenceAttempt();
    function enqueue(): Promise<CrdtPersistenceBarrierResult> {
        const run = persistenceState.operationTail
            .then(async () => {
                if (generation !== persistenceState.persistenceGeneration) {
                    return { status: 'superseded', durable: attempt.durable } satisfies CrdtPersistenceBarrierResult;
                }
                let invoked = false;
                let result: CrdtPersistenceBarrierResult | null = null;
                await operation({
                    persistCurrentProject: async (expectedRootHeads) => {
                        invoked = true;
                        try {
                            if (!expectedRootHeads) {
                                await persistIncrementalCrdtProject({
                                    generation,
                                    settlePendingWrites: true,
                                    attempt,
                                    allowDetached: true,
                                });
                            } else {
                                await automergeRepository.transactSnapshot(async (snapshotTransaction) => {
                                    automergeRepository.reserveSnapshotTransactionDocuments(snapshotTransaction, [
                                        DOC_PREFIX_ROOT,
                                    ]);
                                    assertExpectedRootHeads(expectedRootHeads);
                                    // The caller demands the root's exact heads survive this
                                    // persist unmoved, so this call must not force this
                                    // generation's own deferred writes to land: doing so could
                                    // move the root heads the assert below re-checks.
                                    await persistIncrementalCrdtProject({
                                        generation,
                                        settlePendingWrites: false,
                                        attempt,
                                        allowDetached: false,
                                    });
                                    assertExpectedRootHeads(expectedRootHeads);
                                });
                            }
                        } catch (error) {
                            result = { status: 'failed', durable: attempt.durable, error };
                            return result;
                        }
                        if (generation === persistenceState.persistenceGeneration) {
                            result = getSuccessfulBarrierResult(attempt, expectedRootHeads);
                        } else {
                            result = { status: 'superseded', durable: attempt.durable };
                        }
                        return result;
                    },
                });
                if (!invoked) {
                    return {
                        status: 'skipped',
                        reason: 'operation-declined',
                        durable: { write: 'none' },
                    } satisfies CrdtPersistenceBarrierResult;
                }
                return result ?? getSuccessfulBarrierResult(attempt);
            })
            .catch((error: unknown) => {
                return { status: 'failed', durable: attempt.durable, error } satisfies CrdtPersistenceBarrierResult;
            });
        persistenceState.operationTail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    if (!isBranchStateLockAvailable()) {
        return enqueue();
    }
    if (branchTransitionHold.hasActiveHold()) {
        return branchTransitionHold.retainActiveHold(enqueue);
    }
    return runWithQueueLock(
        generation,
        enqueue,
        () => ({ status: 'superseded', durable: attempt.durable }) satisfies CrdtPersistenceBarrierResult
    );
}

/** Serialize persistence operations and reset private lifecycle state. */
function runCrdtPersistenceOperation(
    operation: CrdtPersistenceOperation,
    expectedRootHeads?: readonly string[]
): Promise<void> {
    if (typeof operation === 'object') {
        beginRootLineageTransition(operation);
        return Promise.resolve();
    }
    const generation = persistenceState.persistenceGeneration;
    const attempt = createPersistenceAttempt();
    function enqueue(): Promise<void> {
        const run = persistenceState.operationTail.then(async () => {
            if (generation !== persistenceState.persistenceGeneration) {
                await noOpPersistenceOperation();
                return;
            }
            assertExpectedRootHeads(expectedRootHeads);
            // An exact-heads caller (collaboration) must not have this generation's
            // own deferred writes forced to land here: that could move the root
            // heads the assert below re-checks.
            const settlePendingWrites = expectedRootHeads === undefined;
            if (operation === 'compact') {
                await compactCrdtProject({
                    generation,
                    settlePendingWrites,
                    attempt,
                    allowDetached: settlePendingWrites,
                });
            } else {
                await persistIncrementalCrdtProject({
                    generation,
                    settlePendingWrites,
                    attempt,
                    allowDetached: settlePendingWrites,
                });
            }
            assertExpectedRootHeads(expectedRootHeads);
        });
        persistenceState.operationTail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    if (!isBranchStateLockAvailable()) {
        return enqueue();
    }
    if (branchTransitionHold.hasActiveHold()) {
        return branchTransitionHold.retainActiveHold(enqueue);
    }
    return runWithQueueLock(generation, enqueue, () => undefined);
}

function assertExpectedRootHeads(expectedRootHeads?: readonly string[]): void {
    if (!expectedRootHeads) {
        return;
    }
    const current = [...(automergeRepository.getHeads(DOC_PREFIX_ROOT) ?? [])].map(String).toSorted();
    const expected = [...expectedRootHeads].map(String).toSorted();
    if (current.length !== expected.length || current.some((head, index) => head !== expected[index])) {
        throw new Error('[CrdtPersistence] Root revision changed before exact collaboration persistence completed');
    }
}

/** Revoke old writes, then load and adopt one persistence snapshot behind their settled tail. */
function runCrdtPersistenceLoad(operation: LoadCrdtPersistenceOperation): Promise<boolean> {
    const previousOperationTail = persistenceState.operationTail;
    const generation = revokePersistenceGeneration();
    function shouldCommit(): boolean {
        return generation === persistenceState.persistenceGeneration;
    }
    function adoptInstalledSnapshot({ snapshot, durableHeadsByDoc }: AdoptInstalledSnapshotInput): void {
        if (!shouldCommit()) {
            return;
        }
        adoptPersistenceSnapshot(snapshot);
        if (durableHeadsByDoc) {
            persistenceState.exportFrontiers = new Map(durableHeadsByDoc);
        }
    }
    const run = previousOperationTail.then(async () => {
        if (!shouldCommit()) {
            return false;
        }

        let result: LoadCrdtPersistenceOperationResult;
        try {
            result = await operation({ shouldCommit, adoptInstalledSnapshot });
        } catch (error) {
            if (!shouldCommit()) {
                return false;
            }
            throw error;
        }
        if (!shouldCommit()) {
            return false;
        }
        if (result.snapshot) {
            if (!result.loaded && result.snapshot.bundle === null) {
                crdtPersistenceLoadStateReconciler.adoptEmptyPersistenceSnapshot(
                    persistenceState,
                    result.snapshot,
                    setCrdtPersistenceAuthority
                );
            } else {
                crdtPersistenceLoadStateReconciler.adoptLoadedPersistenceSnapshot(
                    persistenceState,
                    result,
                    result.snapshot,
                    {
                        adoptSnapshot: adoptPersistenceSnapshot,
                        relabelLoadedRoot,
                    }
                );
            }
        }
        return result.loaded;
    });
    persistenceState.operationTail = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

/** Adopt the authority read with the project bundle that this realm loaded. */
function setCrdtPersistenceAuthority(authority: CrdtPersistenceAuthority): void {
    persistenceState.authority = authority;
    persistenceState.activeRootLineage = authority.rootLineage;
    persistenceState.nextRootLineage = null;
    persistenceState.rootLineageTransitionFrom = null;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.detachedTarget = null;
    persistenceState.rootLineageConflict = null;
    persistenceState.replacementEpoch = null;
    persistenceState.migrationReconciliationRequired = false;
    persistenceState.migrationMembershipConflict = null;
}

/**
 * Point the queue at a replacement project.
 *
 * `old` is the authority the replacement's first full save compare-and-swaps
 * against, adopted here so the CAS claims exactly the revision the caller read
 * durably. `null` leaves the authority to be read lazily on first save, which
 * is what a caller that has no durable reading of its own gets.
 *
 * The epoch is the caller's: the same value has to reach the durable reset
 * marker, and an epoch minted in here would be invisible to it.
 */
function beginPersistenceReplacement({ epoch, old }: { epoch: string; old: CrdtPersistenceAuthority | null }): void {
    beginPersistenceGeneration();
    persistenceState.replacementCount += 1;
    persistenceState.persistedBaseDocIds.add(DOC_PREFIX_ROOT);
    persistenceState.activeRootLineage = DEFAULT_CRDT_ROOT_LINEAGE;
    persistenceState.nextRootLineage = DEFAULT_CRDT_ROOT_LINEAGE;
    // A project reset intentionally publishes a new epoch, but it still reads
    // and claims the current durable revision before replacing the bundle. A
    // concurrent realm can therefore never be cleared by an unseen reset.
    persistenceState.replacementEpoch = epoch;
    persistenceState.authority = old;
}

/**
 * The durable authority as storage holds it right now, read behind the queue.
 *
 * Queued on `operationTail` so a save still in flight cannot land between the
 * read and the caller acting on it, and never the cached `authority`: the point
 * of the read is to learn what another realm may have written.
 */
function readDurablePersistenceAuthority(): Promise<CrdtPersistenceAuthority> {
    const run = persistenceState.operationTail.then(async () => {
        settlePendingWritesBestEffort();
        const snapshot = await loadPersistenceSnapshotFromIdb();
        return snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    });
    persistenceState.operationTail = run.then(
        () => undefined,
        () => undefined
    );
    return run;
}

/** The authority the newest committed save of the live generation wrote. */
function committedPersistenceAuthority(): CrdtPersistenceAuthority | null {
    const record = persistenceState.lastCommittedSave;
    return record?.generation === persistenceState.persistenceGeneration ? record.authority : null;
}

function currentPersistenceGeneration(): number {
    return persistenceState.persistenceGeneration;
}

function currentPersistenceReplacement(): number {
    return persistenceState.replacementCount;
}

function beginPersistenceGeneration(): number {
    const generation = revokePersistenceGeneration();
    persistenceState.persistedBaseDocIds.clear();
    unreadableQueueState.reset(persistenceState, true);
    persistenceState.authority = null;
    persistenceState.activeRootLineage = DEFAULT_CRDT_ROOT_LINEAGE;
    persistenceState.nextRootLineage = null;
    persistenceState.rootLineageTransitionFrom = null;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.detachedTarget = null;
    persistenceState.rootLineageConflict = null;
    persistenceState.replacementEpoch = null;
    persistenceState.migrationReconciliationRequired = false;
    persistenceState.migrationMembershipConflict = null;
    return generation;
}

function revokePersistenceGeneration(): number {
    const previousAbortController = persistenceState.persistenceAbortController;
    persistenceState.persistenceGeneration++;
    persistenceState.persistenceAbortController = new AbortController();
    previousAbortController.abort();
    persistenceState.pendingChunks = [];
    persistenceState.pendingFullSnapshot = null;
    persistenceState.exportFrontiers.clear();
    crdtProjectCompactionState.incrementalSaveCount = 0;
    return persistenceState.persistenceGeneration;
}

function beginRootLineageTransition({ from, to }: RootLineageTransitionOperation): void {
    const sourceRootLineage = parseCrdtRootLineage(from);
    const targetRootLineage = parseCrdtRootLineage(to);
    if (!sourceRootLineage || !targetRootLineage) {
        throw new TypeError('[CrdtPersistence] Invalid root lineage transition');
    }
    if (persistenceState.rootLineageConflict) {
        throw persistenceState.rootLineageConflict;
    }
    if (persistenceState.migrationReconciliationRequired || persistenceState.migrationMembershipConflict) {
        throw new Error('[CrdtPersistence] Persistence migration is incomplete; reload is required before branching');
    }
    if (persistenceState.detachedTarget !== null) {
        // Throw without poisoning so runBranchTransition rolls back via
        // loadCrdtProject({ rollbackLocalRoot }), saving unsaved detached edits.
        throw createCrdtPersistenceRootLineageConflictError({
            localRootLineage: persistenceState.activeRootLineage,
            durableRootLineage: persistenceState.authority?.rootLineage ?? '',
        });
    }
    if (sourceRootLineage !== persistenceState.activeRootLineage) {
        throw poisonRootLineageConflict(sourceRootLineage, persistenceState.activeRootLineage);
    }
    if (sourceRootLineage === targetRootLineage) {
        return;
    }

    revokePersistenceGeneration();
    persistenceState.activeRootLineage = targetRootLineage;
    persistenceState.nextRootLineage = targetRootLineage;
    persistenceState.rootLineageTransitionFrom = sourceRootLineage;
}

function adoptPersistenceSnapshot(snapshot: CrdtPersistenceSnapshot): void {
    setCrdtPersistenceAuthority(snapshot.authority);
    persistenceState.persistedBaseDocIds.clear();
    unreadableQueueState.adoptFromSnapshot(persistenceState, snapshot);
    if (!snapshot.bundle) {
        return;
    }
    for (const id of getDurableDocumentIds(snapshot.bundle)) {
        persistenceState.persistedBaseDocIds.add(id);
    }
}

function dropPreservedUnreadableDocument(docId: DocId): boolean {
    return unreadableQueueState.dropDoc(persistenceState, docId);
}

/** When the load could not store the root's lineage, leave it pending for the next compaction. */
function relabelLoadedRoot(rootLineage: string): void {
    if (rootLineage === persistenceState.activeRootLineage) {
        return;
    }
    persistenceState.pendingRelabelFrom = persistenceState.activeRootLineage;
    persistenceState.activeRootLineage = rootLineage;
    persistenceState.nextRootLineage = rootLineage;
}

/** Whether a root lineage change has not yet been written to durable persistence. */
function hasPendingRootLineage(): boolean {
    return (
        persistenceState.nextRootLineage !== null &&
        persistenceState.nextRootLineage !== persistenceState.authority?.rootLineage
    );
}

/** Capture the queue's lineage context before a branch transition mutates it. */
function captureRollbackPersistenceContext(): RollbackPersistenceContext {
    return {
        rootOwnerId: persistenceState.activeRootLineage,
        pendingRelabelFrom: persistenceState.pendingRelabelFrom,
        detachedTarget: persistenceState.detachedTarget,
    };
}

/** Restore the pre-transition lineage context when a rollback reload fails or returns false. */
function restoreRollbackPersistenceContext(context: RollbackPersistenceContext, expectedGeneration?: number): void {
    crdtPersistenceLoadStateReconciler.restoreRollbackPersistenceContextState(
        persistenceState,
        context,
        expectedGeneration,
        revokePersistenceGeneration
    );
}

/** Whether this tab is saving its root to a detached branch instead of durable `root`. */
function isDetachedFromDurableRoot(): boolean {
    return persistenceState.detachedTarget !== null;
}

/** The lineage this tab's root holds, stored yet or not. */
function heldRootLineage(): string {
    return persistenceState.activeRootLineage;
}

function noOpPersistenceOperation(): Promise<void> {
    return Promise.resolve();
}

function isForeignDurableLineage(durableRootLineage: string): boolean {
    if (durableRootLineage === persistenceState.activeRootLineage) {
        return false;
    }
    return durableRootLineage !== persistenceState.pendingRelabelFrom;
}

function assertNoPendingPersistenceConflicts(): void {
    if (persistenceState.rootLineageConflict) {
        throw persistenceState.rootLineageConflict;
    }
    if (persistenceState.migrationMembershipConflict) {
        throw persistenceState.migrationMembershipConflict;
    }
}

async function ensureAuthorityOrDetached(generation: number, allowDetached: boolean): Promise<AuthorityCheckResult> {
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }
    assertNoPendingPersistenceConflicts();
    if (persistenceState.migrationReconciliationRequired) {
        await reconcileMigrationPersistenceSnapshot(generation);
    }
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }
    if (persistenceState.authority) {
        return { kind: 'ready', authority: persistenceState.authority };
    }

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'superseded' };
    }

    const durableAuthority = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    if (persistenceState.replacementEpoch === null && isForeignDurableLineage(durableAuthority.rootLineage)) {
        if (persistenceState.rootLineageTransitionFrom !== null || !allowDetached) {
            throw poisonRootLineageConflict(persistenceState.activeRootLineage, durableAuthority.rootLineage);
        }
        return { kind: 'detached', snapshot };
    }
    persistenceState.authority = durableAuthority;
    return { kind: 'ready', authority: durableAuthority };
}

const detachedRootCallbacks = {
    recordPersistenceCommit,
    recordPersistenceNoop,
    poisonRootLineageConflict,
    settlePendingWritesBestEffort,
};

function persistDetachedRoot(
    options: PersistStepOptions,
    initialSnapshot?: CrdtPersistenceSnapshot | null
): Promise<void> {
    return persistDetachedCrdtRoot({
        state: persistenceState,
        options,
        initialSnapshot,
        callbacks: detachedRootCallbacks,
    });
}

async function reconcileMigrationDurableBundle(
    generation: number,
    snapshot: CrdtPersistenceSnapshot | null,
    durableAuthority: CrdtPersistenceAuthority
): Promise<boolean> {
    const durableBundle = getMigrationDurableBundle(snapshot);
    if (!durableBundle) {
        return true;
    }
    const { readableBundle, applyUnreadableState } = reconcileConflictUnreadableRecords({
        state: persistenceState,
        localDocumentIds: getActiveDocIds(),
        conflict: {
            authority: durableAuthority,
            bundle: durableBundle,
            unreadableRecords: snapshot?.unreadableRecords,
            unreadableDocuments: snapshot?.unreadableDocuments,
        },
    });
    const membershipConflict = getPersistenceMembershipConflict(getActiveDocIds(), readableBundle);
    if (membershipConflict) {
        persistenceState.migrationMembershipConflict = membershipConflict;
        throw membershipConflict;
    }
    applyUnreadableState();
    if (readableBundle.size === 0) {
        return true;
    }
    await automergeRepository.mergeBundle(readableBundle, {
        shouldCommit: () => shouldCommitMigrationReconciliation(generation),
    });
    return shouldCommitMigrationReconciliation(generation);
}

async function reconcileMigrationPersistenceSnapshot(generation: number): Promise<void> {
    if (generation !== persistenceState.persistenceGeneration || !persistenceState.migrationReconciliationRequired) {
        return;
    }
    assertNoPendingPersistenceConflicts();

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (generation !== persistenceState.persistenceGeneration) {
        return;
    }

    const durableAuthority = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    assertSameRootLineage(persistenceState.activeRootLineage, durableAuthority.rootLineage);
    if (!(await reconcileMigrationDurableBundle(generation, snapshot, durableAuthority))) {
        return;
    }
    setCrdtPersistenceAuthority(durableAuthority);
}

function shouldCommitMigrationReconciliation(generation: number): boolean {
    return (
        generation === persistenceState.persistenceGeneration &&
        persistenceState.migrationReconciliationRequired &&
        persistenceState.migrationMembershipConflict === null &&
        persistenceState.rootLineageConflict === null
    );
}

function getMigrationDurableBundle(
    snapshot: Awaited<ReturnType<typeof loadPersistenceSnapshotFromIdb>>
): DocumentBundle | null {
    if (snapshot?.bundle) {
        return snapshot.bundle;
    }
    if (
        snapshot &&
        (snapshot.authority.epoch !== EMPTY_PERSISTENCE_AUTHORITY.epoch ||
            snapshot.authority.revision !== EMPTY_PERSISTENCE_AUTHORITY.revision)
    ) {
        return new Map<DocId, Uint8Array>();
    }
    return null;
}

function assertSamePersistenceEpoch(expected: CrdtPersistenceAuthority, actual: CrdtPersistenceAuthority): void {
    if (expected.epoch !== actual.epoch) {
        throw new Error('[CrdtPersistence] Project authority changed; reload is required before saving');
    }
}

function poisonRootLineageConflict(
    localRootLineage: string,
    durableRootLineage: string
): CrdtPersistenceRootLineageConflictError {
    const conflict = createCrdtPersistenceRootLineageConflictError({
        localRootLineage,
        durableRootLineage,
    });
    persistenceState.rootLineageConflict = conflict;
    return conflict;
}

function assertSameRootLineage(localRootLineage: string, durableRootLineage: string): void {
    if (localRootLineage !== durableRootLineage) {
        throw poisonRootLineageConflict(localRootLineage, durableRootLineage);
    }
}

function assertPersistenceConflictCanMerge(expected: CrdtPersistenceAuthority, actual: CrdtPersistenceAuthority): void {
    assertSamePersistenceEpoch(expected, actual);
    assertSameRootLineage(expected.rootLineage, actual.rootLineage);
    if (persistenceState.rootLineageTransitionFrom !== null) {
        throw poisonRootLineageConflict(persistenceState.activeRootLineage, actual.rootLineage);
    }
}

function assertSamePersistenceMembership(localDocumentIds: Iterable<DocId>, durableBundle: DocumentBundle): void {
    const conflict = getPersistenceMembershipConflict(localDocumentIds, durableBundle);
    if (conflict) {
        throw conflict;
    }
}

function getPreviousOperationTail(state: unknown): Promise<void> {
    if (typeof state !== 'object' || state === null || !('operationTail' in state)) {
        return Promise.resolve();
    }

    const operationTail = state.operationTail;
    if (!isPromiseLike(operationTail)) {
        return Promise.resolve();
    }

    return Promise.resolve(operationTail).then(
        () => undefined,
        () => undefined
    );
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    if (typeof value !== 'object' || value === null || !('then' in value)) {
        return false;
    }
    return typeof value.then === 'function';
}

/**
 * `flushAutomergeStorageWrites()` can throw `AutomergeStorageFlushError` when
 * a matched write group rolls back. The rAF-scheduled flush the same write
 * would otherwise land under already tolerates that failure (it warns and
 * leaves in-memory state as-is), so this call site tolerates it too rather
 * than aborting the persist before it stamps and serializes whatever is
 * already settled.
 */
function settlePendingWritesBestEffort(): void {
    try {
        flushAutomergeStorageWrites();
    } catch (error) {
        logger.warn('[CrdtPersistence] Failed to settle pending Automerge storage writes before persisting:', error);
    }
}

/**
 * @param settlePendingWrites Force whatever rAF-deferred, unscoped CRDT
 * writes are currently pending (e.g. the action-history entry
 * `executeAppAction` just recorded) to land before anything below reads
 * document bytes — otherwise a debounced save that happens to run before
 * that animation frame would persist stale bytes. The flush this triggers is
 * global, not scoped to this generation. An exact-heads caller (collaboration)
 * passes `false`: forcing a landing here could move the root heads it
 * re-checks once this call returns, so it accepts whatever is already settled
 * instead.
 */
function requiresCompactionForIncremental(authority: CrdtPersistenceAuthority, activeDocIds: DocId[]): boolean {
    if (persistenceState.nextRootLineage !== null && persistenceState.nextRootLineage !== authority.rootLineage) {
        return true;
    }
    if (activeDocIds.length === 0) {
        return persistenceState.persistedBaseDocIds.size > 0;
    }
    return hasPersistedDocumentShapeChanged(activeDocIds);
}

async function prepareIncrementalAuthority(options: PersistStepOptions): Promise<CrdtPersistenceAuthority | null> {
    const pendingSnapshotResult = await flushPendingFullSnapshot(
        options.generation,
        options.attempt,
        options.allowDetached
    );
    if (pendingSnapshotResult.kind === 'detached') {
        await persistDetachedRoot(options, pendingSnapshotResult.snapshot);
        return null;
    }
    const authorityCheck = await ensureAuthorityOrDetached(options.generation, options.allowDetached);
    if (authorityCheck.kind === 'superseded') {
        return null;
    }
    if (authorityCheck.kind === 'detached') {
        await persistDetachedRoot(options, authorityCheck.snapshot);
        return null;
    }
    recordPersistenceNoop(options.attempt, authorityCheck.authority);
    const pendingChunksResult = await flushPendingChunks(options.generation, options.attempt, options.allowDetached);
    if (pendingChunksResult.kind === 'detached') {
        await persistDetachedRoot(options, pendingChunksResult.snapshot);
        return null;
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return null;
    }
    return authorityCheck.authority;
}

async function persistIncrementalCrdtProject(options: PersistStepOptions): Promise<void> {
    if (persistenceState.replacementEpoch !== null) {
        await compactCrdtProject(options);
        return;
    }
    if (persistenceState.detachedTarget !== null) {
        await persistDetachedRoot(options);
        return;
    }

    const authority = await prepareIncrementalAuthority(options);
    if (!authority) {
        return;
    }

    const activeDocIds = getActiveDocIds();
    if (requiresCompactionForIncremental(authority, activeDocIds)) {
        if (activeDocIds.length > 0 || persistenceState.persistedBaseDocIds.size > 0) {
            await compactCrdtProject(options);
        }
        return;
    }
    if (activeDocIds.length === 0) {
        return;
    }

    if (options.settlePendingWrites) {
        settlePendingWritesBestEffort();
    }
    sessionUndoWitnessStampPort.stamp();

    const captureResult = await crdtPendingChunkFlush.captureAndFlush({
        state: persistenceState,
        generation: options.generation,
        identityEpoch: automergeRepository.getDocumentIdentityEpoch(),
        signal: persistenceState.persistenceAbortController.signal,
        attempt: options.attempt,
        allowDetached: options.allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
    if (captureResult.kind === 'detached') {
        await persistDetachedRoot(options, captureResult.snapshot);
        return;
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return;
    }

    if (crdtProjectCompactionState.incrementalSaveCount >= CRDT_PROJECT_COMPACTION_THRESHOLD) {
        await compactCrdtProject(options);
    }
}

async function flushBeforeCompaction(options: PersistStepOptions): Promise<{ ready: boolean; hadFailed: boolean }> {
    const chunkFlush = await flushPendingChunks(options.generation, options.attempt, options.allowDetached);
    if (chunkFlush.kind === 'detached') {
        await persistDetachedRoot(options, chunkFlush.snapshot);
        return { ready: false, hadFailed: false };
    }
    if (options.generation !== persistenceState.persistenceGeneration) {
        return { ready: false, hadFailed: false };
    }

    const hadFailed = persistenceState.pendingFullSnapshot?.generation === options.generation;
    const snapshotFlush = await flushPendingFullSnapshot(options.generation, options.attempt, options.allowDetached);
    if (snapshotFlush.kind === 'detached') {
        await persistDetachedRoot(options, snapshotFlush.snapshot);
        return { ready: false, hadFailed };
    }
    return { ready: options.generation === persistenceState.persistenceGeneration, hadFailed };
}

/** See `persistIncrementalCrdtProject`'s `settlePendingWrites` doc. */
async function compactCrdtProject(options: PersistStepOptions): Promise<void> {
    if (persistenceState.detachedTarget !== null) {
        await persistDetachedRoot(options);
        return;
    }
    if (options.settlePendingWrites) {
        settlePendingWritesBestEffort();
    }

    const failedSnapshot =
        persistenceState.pendingFullSnapshot?.generation === options.generation
            ? persistenceState.pendingFullSnapshot
            : null;
    const preFlush = await flushBeforeCompaction(options);
    if (!preFlush.ready) {
        return;
    }

    // Captures the heads this compaction is about to encode, ahead of the
    // encode and persist below. A persist failure past this point leaves the
    // witness ahead of durable state; `reconcileSessionUndoForProject` clears it on the next boot.
    sessionUndoWitnessStampPort.stamp();

    const captured = await automergeRepository.capturePersistenceBundle();
    if (options.generation !== persistenceState.persistenceGeneration) {
        return;
    }
    if (failedSnapshot && crdtFullSnapshotPersistence.areBundlesEqual(failedSnapshot.bundle, captured.bundle)) {
        return;
    }

    const result = await persistFullSnapshot(
        { generation: options.generation, ...captured },
        options.attempt,
        options.allowDetached
    );
    if (result.kind === 'detached') {
        await persistDetachedRoot(options, result.snapshot);
    }
}

function checkConflictDetachedOrMerge({
    expectedAuthority,
    conflict,
    allowDetached,
}: {
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: ConflictSnapshotWithUnreadable;
    allowDetached: boolean;
}): FlushOutcome | null {
    assertSamePersistenceEpoch(expectedAuthority, conflict.authority);
    if (isForeignDurableLineage(conflict.authority.rootLineage)) {
        if (persistenceState.rootLineageTransitionFrom !== null || !allowDetached) {
            throw poisonRootLineageConflict(persistenceState.activeRootLineage, conflict.authority.rootLineage);
        }
        return { kind: 'detached', snapshot: conflict };
    }
    assertPersistenceConflictCanMerge(expectedAuthority, conflict.authority);
    return null;
}

function detachedOutcomeFromCheck(authorityCheck: AuthorityCheckResult): FlushOutcome | null {
    if (authorityCheck.kind === 'superseded') {
        return { kind: 'done' };
    }
    if (authorityCheck.kind === 'detached') {
        return {
            kind: 'detached',
            snapshot: authorityCheck.snapshot ?? {
                authority: EMPTY_PERSISTENCE_AUTHORITY,
                bundle: null,
            },
        };
    }
    return null;
}

const persistenceFlushCallbacks = {
    ensureAuthorityOrDetached,
    checkConflictDetachedOrMerge,
    detachedOutcomeFromCheck,
    assertSamePersistenceMembership,
    recordPersistenceCommit,
    setCrdtPersistenceAuthority,
    observeSupersededPersistenceCommit,
    getActiveDocIds,
};

function flushPendingFullSnapshot(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtFullSnapshotPersistence.flushPending({
        state: persistenceState,
        generation,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function persistFullSnapshot(
    pending: PendingFullSnapshot,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtFullSnapshotPersistence.persist({
        state: persistenceState,
        pending,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function flushPendingChunks(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    return crdtPendingChunkFlush.flush({
        state: persistenceState,
        generation,
        attempt,
        allowDetached,
        callbacks: persistenceFlushCallbacks,
    });
}

function observeSupersededPersistenceCommit(result: SaveIncrementalsToIdbResult | SaveAllToIdbResult): void {
    crdtPersistenceLoadStateReconciler.observeSupersededPersistenceCommitState(persistenceState, result);
}

function getActiveDocIds(): DocId[] {
    return getSortedDocumentIds(automergeRepository.getDocIds());
}

function hasPersistedDocumentShapeChanged(activeDocIds: DocId[]): boolean {
    if (
        activeDocIds.length !== persistenceState.persistedBaseDocIds.size ||
        activeDocIds.some((id) => !persistenceState.persistedBaseDocIds.has(id))
    ) {
        return true;
    }
    return unreadableQueueState.hasKeyDrift(persistenceState);
}

export const crdtPersistenceQueueCoordinator = Object.freeze({
    runBarrier: runCrdtPersistenceBarrier,
    runOperation: runCrdtPersistenceOperation,
    runLoad: runCrdtPersistenceLoad,
    readDurableAuthority: readDurablePersistenceAuthority,
    beginReplacement: beginPersistenceReplacement,
    committedAuthority: committedPersistenceAuthority,
    currentGeneration: currentPersistenceGeneration,
    currentReplacement: currentPersistenceReplacement,
    heldRootLineage,
    captureRollbackPersistenceContext,
    restoreRollbackPersistenceContext,
    hasPendingRootLineage,
    isDetachedFromDurableRoot,
    dropPreservedUnreadableDocument,
});
