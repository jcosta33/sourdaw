import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { createHmrPersistentState } from '#/utils/HMR/createHmrPersistentState';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CrdtPersistenceMembershipConflictError } from '../errors/CrdtPersistenceMembershipConflictError';
import { createCrdtPersistenceReplacementConflictError } from '../errors/CrdtPersistenceReplacementConflictError';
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
import { saveAllToIdb } from '../repositories/crdtPersistence/saveAllToIdb';
import {
    saveIncrementalsToIdb,
    type SaveIncrementalsToIdbResult,
} from '../repositories/crdtPersistence/saveIncrementalsToIdb';
import { isBranchStateLockAvailable } from '../repositories/isBranchStateLockAvailable';

import { branchTransitionHold } from './crdtBranching/branchTransitionHold';
import { runWithBranchPersistenceLock } from './crdtBranching/runWithBranchPersistenceLock';
import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import { CRDT_PROJECT_COMPACTION_THRESHOLD, crdtProjectCompactionState } from './crdtProjectCompactionState';
import { getDurableDocumentIds } from './getDurableDocumentIds';
import { getPersistenceMembershipConflict } from './getPersistenceMembershipConflict';
import { getSortedDocumentIds } from './getSortedDocumentIds';
import { inFlightProjectLoads } from './inFlightProjectLoads';
import { saveDetachedBranchRoot, type DetachedRootTarget } from './saveDetachedBranchRoot';
import { sessionUndoWitnessStampPort } from './sessionUndoWitnessStampPort';
import { whenProjectLoadsSettled } from './whenProjectLoadsSettled';

type PendingIncrementalChunk = {
    generation: number;
    id: DocId;
    chunk: Uint8Array;
    inFlight: boolean;
};

type PendingFullSnapshot = {
    generation: number;
    bundle: DocumentBundle;
    /** Absent on compatible HMR snapshots captured before explicit export frontiers. */
    headsByDoc?: Map<DocId, string[]>;
};

const CRDT_PERSISTENCE_QUEUE_STATE_KEY = 'crdtDocument.persistenceQueue';
const CRDT_PERSISTENCE_QUEUE_STATE_VERSION = 7;

type CrdtPersistenceQueueState = {
    version: number;
    persistenceGeneration: number;
    /**
     * How many times the live project has been replaced by another one.
     *
     * Separate from the generation, which a load, a lineage transition or an
     * HMR migration also bumps: a caller that has to tell "my project is gone"
     * from "my queue moved on" can only read this.
     */
    replacementCount: number;
    persistenceAbortController: AbortController;
    operationTail: Promise<void>;
    pendingChunks: PendingIncrementalChunk[];
    pendingFullSnapshot: PendingFullSnapshot | null;
    /** Progress of bytes retained by this queue, independent of native document handles and durable commit. */
    exportFrontiers: Map<DocId, string[]>;
    persistedBaseDocIds: Set<DocId>;
    authority: CrdtPersistenceAuthority | null;
    activeRootLineage: string;
    nextRootLineage: string | null;
    rootLineageTransitionFrom: string | null;
    pendingRelabelFrom: string | null;
    detachedTarget: DetachedRootTarget | null;
    rootLineageConflict: CrdtPersistenceRootLineageConflictError | null;
    replacementEpoch: string | null;
    /**
     * The authority the last committed save wrote, with the generation it
     * belonged to. A project replacement has to know the exact authority its
     * own bundle reached storage with, and the generation is what keeps a
     * commit from a superseded generation out of that answer.
     */
    lastCommittedSave: { generation: number; authority: CrdtPersistenceAuthority } | null;
    migrationReconciliationRequired: boolean;
    migrationMembershipConflict: CrdtPersistenceMembershipConflictError | null;
};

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

type RootLineageTransitionOperation = {
    type: 'root-lineage-transition';
    from: string;
    to: string;
};

export type CrdtPersistenceOperation = 'incremental' | 'compact' | RootLineageTransitionOperation;

type LoadCrdtPersistenceOperationResult = {
    loaded: boolean;
    snapshot: CrdtPersistenceSnapshot | null;
    /** Only heads captured while installing this exact durable bundle, before observers run. */
    durableHeadsByDoc?: Map<DocId, string[]>;
    /** The branch the installed root belongs to, which can differ from the stored lineage. */
    rootLineage?: string;
    /** Set when a rollback could not persist unsaved edits on a moved durable root and kept them detached in memory. */
    detachedRecovery?: DetachedRootTarget;
};

export type AdoptInstalledSnapshotInput = {
    snapshot: CrdtPersistenceSnapshot;
    durableHeadsByDoc?: Map<DocId, string[]>;
};

export type LoadCrdtPersistenceOperation = (input: {
    shouldCommit: () => boolean;
    adoptInstalledSnapshot: (input: AdoptInstalledSnapshotInput) => void;
}) => Promise<LoadCrdtPersistenceOperationResult>;

type CrdtPersistenceDurableDisposition =
    | { write: 'none' }
    | { write: 'noop'; authority: CrdtPersistenceAuthority }
    | { write: 'committed'; authority: CrdtPersistenceAuthority };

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

type PersistenceAttempt = {
    durable: CrdtPersistenceDurableDisposition;
};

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
                adoptEmptyPersistenceSnapshot(result.snapshot);
            } else {
                adoptLoadedPersistenceSnapshot(result, result.snapshot);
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

function canAdoptEmptyPersistenceSnapshot(authority: CrdtPersistenceAuthority): boolean {
    if (
        persistenceState.detachedTarget !== null ||
        persistenceState.replacementEpoch !== null ||
        persistenceState.rootLineageConflict !== null ||
        persistenceState.migrationReconciliationRequired ||
        persistenceState.migrationMembershipConflict !== null ||
        persistenceState.rootLineageTransitionFrom !== null
    ) {
        return false;
    }
    if (
        authority.epoch === EMPTY_PERSISTENCE_AUTHORITY.epoch &&
        authority.revision === EMPTY_PERSISTENCE_AUTHORITY.revision
    ) {
        return true;
    }
    return persistenceState.authority === null && authority.rootLineage === persistenceState.activeRootLineage;
}

function adoptEmptyPersistenceSnapshot(snapshot: CrdtPersistenceSnapshot): void {
    if (!canAdoptEmptyPersistenceSnapshot(snapshot.authority)) {
        return;
    }
    const preservedLineage = persistenceState.activeRootLineage;
    setCrdtPersistenceAuthority(snapshot.authority);
    persistenceState.persistedBaseDocIds.clear();
    if (preservedLineage !== snapshot.authority.rootLineage) {
        persistenceState.pendingRelabelFrom = snapshot.authority.rootLineage;
        persistenceState.activeRootLineage = preservedLineage;
        persistenceState.nextRootLineage = preservedLineage;
    }
}

function adoptLoadedPersistenceSnapshot(
    result: LoadCrdtPersistenceOperationResult,
    snapshot: CrdtPersistenceSnapshot
): void {
    adoptPersistenceSnapshot(snapshot);
    if (result.loaded && result.durableHeadsByDoc) {
        persistenceState.exportFrontiers = new Map(result.durableHeadsByDoc);
    }
    if (result.loaded && result.detachedRecovery) {
        persistenceState.activeRootLineage = result.detachedRecovery.branchId;
        persistenceState.detachedTarget = result.detachedRecovery;
        persistenceState.nextRootLineage = null;
        persistenceState.rootLineageTransitionFrom = null;
        persistenceState.pendingRelabelFrom = null;
        persistenceState.exportFrontiers.delete(DOC_PREFIX_ROOT);
    } else if (result.loaded && result.rootLineage !== undefined) {
        relabelLoadedRoot(result.rootLineage);
    }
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
    if (!snapshot.bundle) {
        return;
    }
    for (const id of getDurableDocumentIds(snapshot.bundle)) {
        persistenceState.persistedBaseDocIds.add(id);
    }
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

export type RollbackPersistenceContext = {
    rootOwnerId: string;
    pendingRelabelFrom: string | null;
    detachedTarget: DetachedRootTarget | null;
};

/** Capture the queue's lineage context before a branch transition mutates it. */
function captureRollbackPersistenceContext(): RollbackPersistenceContext {
    return {
        rootOwnerId: persistenceState.activeRootLineage,
        pendingRelabelFrom: persistenceState.pendingRelabelFrom,
        detachedTarget: persistenceState.detachedTarget,
    };
}

function isEmptyDurableAuthority(authority: CrdtPersistenceAuthority | null): boolean {
    return (
        authority !== null &&
        authority.epoch === EMPTY_PERSISTENCE_AUTHORITY.epoch &&
        authority.revision === EMPTY_PERSISTENCE_AUTHORITY.revision &&
        persistenceState.persistedBaseDocIds.size === 0
    );
}

function resolveRestoredPendingRelabelFrom(context: RollbackPersistenceContext): string | null {
    if (context.pendingRelabelFrom !== null) {
        return context.pendingRelabelFrom;
    }
    if (
        context.detachedTarget === null &&
        persistenceState.replacementEpoch === null &&
        isEmptyDurableAuthority(persistenceState.authority) &&
        persistenceState.authority !== null &&
        persistenceState.authority.rootLineage !== context.rootOwnerId
    ) {
        return persistenceState.authority.rootLineage;
    }
    return null;
}

function nextRootLineageForRollback(
    context: RollbackPersistenceContext,
    pendingRelabelFrom: string | null
): string | null {
    if (pendingRelabelFrom !== null || persistenceState.replacementEpoch !== null) {
        return context.rootOwnerId;
    }
    return null;
}

/** Restore the pre-transition lineage context when a rollback reload fails or returns false. */
function restoreRollbackPersistenceContext(context: RollbackPersistenceContext, expectedGeneration?: number): void {
    if (expectedGeneration !== undefined && persistenceState.persistenceGeneration !== expectedGeneration) {
        return;
    }
    const pendingRelabelFrom = resolveRestoredPendingRelabelFrom(context);
    const nextRootLineage = nextRootLineageForRollback(context, pendingRelabelFrom);
    revokePersistenceGeneration();
    persistenceState.activeRootLineage = context.rootOwnerId;
    persistenceState.pendingRelabelFrom = pendingRelabelFrom;
    persistenceState.detachedTarget = context.detachedTarget;
    persistenceState.nextRootLineage = nextRootLineage;
    persistenceState.rootLineageTransitionFrom = null;
    persistenceState.rootLineageConflict = null;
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

type AuthorityCheckResult =
    | { kind: 'ready'; authority: CrdtPersistenceAuthority }
    | { kind: 'detached'; snapshot: CrdtPersistenceSnapshot | null }
    | { kind: 'superseded' };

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

type PersistStepOptions = {
    generation: number;
    settlePendingWrites: boolean;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
};

type DetachedSaveOutcome = Extract<
    Awaited<ReturnType<typeof saveDetachedBranchRoot>>,
    { status: 'reunited' | 'saved' }
>;

function nextDetachedTargetForOutcome(result: DetachedSaveOutcome): DetachedRootTarget {
    if (result.status === 'saved') {
        return {
            ...result.target,
            notifiedDurableLineage: result.authority.rootLineage,
        };
    }
    // Always keep detachedTarget set (even on a direct reunion where it was
    // previously null): non-root docs in memory may be stale or missing
    // compared to durable storage, so subsequent saves must keep merging only
    // DOC_PREFIX_ROOT until this tab reloads or resets.
    if (persistenceState.detachedTarget !== null) {
        return {
            ...persistenceState.detachedTarget,
            notifiedDurableLineage: result.authority.rootLineage,
        };
    }
    return {
        branchId: persistenceState.activeRootLineage,
        docId: `branch_${persistenceState.activeRootLineage}`,
        branchName: persistenceState.activeRootLineage,
        needsListRegistration: false,
        wasCreated: false,
        notifiedDurableLineage: result.authority.rootLineage,
    };
}

function notifyDetachedSave(
    result: Extract<DetachedSaveOutcome, { status: 'saved' }>,
    previousNotified: string | null
): void {
    if (previousNotified === result.authority.rootLineage) {
        return;
    }
    const message = result.target.wasCreated
        ? `Another tab changed the active branch and removed this branch. Your edits here are being saved to "${result.target.branchName}".`
        : `Another tab changed the active branch. Your edits here are being saved to "${result.target.branchName}".`;
    notifyUser(message, 'warning');
}

async function applyDetachedSaveOutcome(
    options: PersistStepOptions,
    result: DetachedSaveOutcome,
    previousNotified: string | null
): Promise<void> {
    persistenceState.authority = result.authority;
    persistenceState.detachedTarget = nextDetachedTargetForOutcome(result);
    persistenceState.nextRootLineage = null;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.pendingChunks = [];
    persistenceState.pendingFullSnapshot = null;
    persistenceState.exportFrontiers.set(DOC_PREFIX_ROOT, result.mergedHeads);
    if (result.wrote) {
        recordPersistenceCommit(options.attempt, result.authority, options.generation);
    } else {
        recordPersistenceNoop(options.attempt, result.authority);
    }
    if (result.remoteBytesToMerge && options.generation === persistenceState.persistenceGeneration) {
        await automergeRepository.mergeBundle(new Map([[DOC_PREFIX_ROOT, result.remoteBytesToMerge]]), {
            shouldCommit: () => options.generation === persistenceState.persistenceGeneration,
        });
    }
    if (result.status === 'saved') {
        notifyDetachedSave(result, previousNotified);
    }
}

async function persistDetachedRoot(
    options: PersistStepOptions,
    initialSnapshot?: CrdtPersistenceSnapshot | null
): Promise<void> {
    const durableLineage = initialSnapshot?.authority.rootLineage ?? persistenceState.authority?.rootLineage ?? '';
    if (persistenceState.rootLineageTransitionFrom !== null || !options.allowDetached) {
        throw poisonRootLineageConflict(persistenceState.activeRootLineage, durableLineage);
    }
    if (options.settlePendingWrites) {
        settlePendingWritesBestEffort();
    }
    const localRoot = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (!localRoot) {
        return;
    }

    const previousNotified = persistenceState.detachedTarget?.notifiedDurableLineage ?? null;
    const result = await saveDetachedBranchRoot({
        localRoot,
        localBranchId: persistenceState.activeRootLineage,
        expectedEpoch: persistenceState.authority?.epoch,
        existingTarget: persistenceState.detachedTarget,
        initialSnapshot,
        signal: persistenceState.persistenceAbortController.signal,
        shouldCommit: () => options.generation === persistenceState.persistenceGeneration,
        onTargetResolved: (target) => {
            if (options.generation === persistenceState.persistenceGeneration) {
                persistenceState.detachedTarget = target;
            }
        },
    });
    if (result.status === 'superseded' || options.generation !== persistenceState.persistenceGeneration) {
        return;
    }
    if (result.status === 'unrecoverable-lineage-conflict') {
        throw poisonRootLineageConflict(result.localRootLineage, result.durableRootLineage);
    }
    await applyDetachedSaveOutcome(options, result, previousNotified);
}

async function reconcileMigrationPersistenceSnapshot(generation: number): Promise<void> {
    if (generation !== persistenceState.persistenceGeneration) {
        return;
    }
    if (persistenceState.rootLineageConflict) {
        throw persistenceState.rootLineageConflict;
    }
    if (persistenceState.migrationMembershipConflict) {
        throw persistenceState.migrationMembershipConflict;
    }
    if (!persistenceState.migrationReconciliationRequired) {
        return;
    }

    const snapshot = await loadPersistenceSnapshotFromIdb();
    if (generation !== persistenceState.persistenceGeneration) {
        return;
    }

    const durableAuthority = snapshot?.authority ?? EMPTY_PERSISTENCE_AUTHORITY;
    assertSameRootLineage(persistenceState.activeRootLineage, durableAuthority.rootLineage);

    const durableBundle = getMigrationDurableBundle(snapshot);
    if (durableBundle) {
        const membershipConflict = getPersistenceMembershipConflict(getActiveDocIds(), durableBundle);
        if (membershipConflict) {
            persistenceState.migrationMembershipConflict = membershipConflict;
            throw membershipConflict;
        }
        if (durableBundle.size > 0) {
            await automergeRepository.mergeBundle(durableBundle, {
                shouldCommit: () => shouldCommitMigrationReconciliation(generation),
            });
            if (!shouldCommitMigrationReconciliation(generation)) {
                return;
            }
        }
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

    const captureResult = await captureAndFlushIncrementalChunks({
        generation: options.generation,
        identityEpoch: automergeRepository.getDocumentIdentityEpoch(),
        signal: persistenceState.persistenceAbortController.signal,
        attempt: options.attempt,
        allowDetached: options.allowDetached,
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

type FlushOutcome = { kind: 'done' } | { kind: 'detached'; snapshot: CrdtPersistenceSnapshot };

async function captureAndFlushIncrementalChunks({
    generation,
    identityEpoch,
    signal,
    attempt,
    allowDetached,
}: {
    generation: number;
    identityEpoch: number;
    signal: AbortSignal;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
}): Promise<FlushOutcome> {
    const { exportFrontiers, pendingChunks } = persistenceState;
    const captured = await automergeRepository
        .capturePersistenceIncrementals(exportFrontiers, signal)
        .catch((error: unknown) => {
            if (signal.aborted || identityEpoch !== automergeRepository.getDocumentIdentityEpoch()) {
                return [];
            }
            throw error;
        });
    const superseded = signal.aborted || generation !== persistenceState.persistenceGeneration;
    if (superseded || identityEpoch !== automergeRepository.getDocumentIdentityEpoch()) {
        if (attempt.durable.write === 'noop') {
            attempt.durable = { write: 'none' };
        }
        if (superseded) {
            return { kind: 'done' };
        }
        throw new Error('[CrdtPersistence] Document identity changed during incremental capture');
    }
    for (const { id, heads, chunk } of captured) {
        if (chunk.length > 0) {
            pendingChunks.push({ generation, id, chunk, inFlight: false });
        }
        exportFrontiers.set(id, heads);
    }
    return flushPendingChunks(generation, attempt, allowDetached);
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
    if (failedSnapshot && areDocumentBundlesEqual(failedSnapshot.bundle, captured.bundle)) {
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

async function flushPendingFullSnapshot(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    const pending = persistenceState.pendingFullSnapshot;
    if (!pending || pending.generation !== generation) {
        return { kind: 'done' };
    }

    if (!hasSameDocumentIds(pending.bundle, getActiveDocIds())) {
        // An obsolete full bundle can contain a document removed since the
        // failed attempt. Supersede it before retrying so a crash cannot leave
        // the deleted document as the latest durable state.
        persistenceState.exportFrontiers.clear();
        persistenceState.pendingFullSnapshot = null;
        return { kind: 'done' };
    }

    return persistFullSnapshot(pending, attempt, allowDetached);
}

function retainPendingFullSnapshot(pending: PendingFullSnapshot): void {
    persistenceState.pendingFullSnapshot = pending;
    if (pending.headsByDoc) {
        persistenceState.exportFrontiers = new Map(pending.headsByDoc);
    }
}

function checkConflictDetachedOrMerge({
    expectedAuthority,
    conflict,
    allowDetached,
}: {
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: { authority: CrdtPersistenceAuthority; bundle: DocumentBundle };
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

async function mergeFullSnapshotConflict({
    expectedAuthority,
    conflict,
    currentPending,
    allowDetached,
}: {
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: { authority: CrdtPersistenceAuthority; bundle: DocumentBundle };
    currentPending: PendingFullSnapshot;
    allowDetached: boolean;
}): Promise<{ kind: 'outcome'; outcome: FlushOutcome } | { kind: 'retry'; pending: PendingFullSnapshot }> {
    if (persistenceState.replacementEpoch !== null) {
        throw createCrdtPersistenceReplacementConflictError({
            expected: expectedAuthority,
            actual: conflict.authority,
        });
    }
    const detached = checkConflictDetachedOrMerge({ expectedAuthority, conflict, allowDetached });
    if (detached) {
        return { kind: 'outcome', outcome: detached };
    }
    assertSamePersistenceMembership(getActiveDocIds(), conflict.bundle);
    await automergeRepository.mergeBundle(conflict.bundle, {
        shouldCommit: () => currentPending.generation === persistenceState.persistenceGeneration,
    });
    if (currentPending.generation !== persistenceState.persistenceGeneration) {
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    const captured = await automergeRepository.capturePersistenceBundle();
    if (currentPending.generation !== persistenceState.persistenceGeneration) {
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    persistenceState.authority = conflict.authority;
    const updated = { ...currentPending, ...captured };
    retainPendingFullSnapshot(updated);
    return { kind: 'retry', pending: updated };
}

type FullSnapshotStepResult =
    | { kind: 'committed' }
    | { kind: 'outcome'; outcome: FlushOutcome }
    | { kind: 'retry'; pending: PendingFullSnapshot };

async function attemptPersistFullSnapshotStep({
    currentPending,
    attempt,
    allowDetached,
    generationSignal,
}: {
    currentPending: PendingFullSnapshot;
    attempt: PersistenceAttempt;
    allowDetached: boolean;
    generationSignal: AbortSignal;
}): Promise<FullSnapshotStepResult> {
    const authorityCheck = await ensureAuthorityOrDetached(currentPending.generation, allowDetached);
    const earlyOutcome = detachedOutcomeFromCheck(authorityCheck);
    if (earlyOutcome || authorityCheck.kind !== 'ready') {
        return { kind: 'outcome', outcome: earlyOutcome ?? { kind: 'done' } };
    }
    const expectedAuthority = authorityCheck.authority;
    const result = await saveAllToIdb(currentPending.bundle, {
        expectedAuthority,
        nextEpoch: persistenceState.replacementEpoch ?? expectedAuthority.epoch,
        nextRootLineage: persistenceState.nextRootLineage ?? expectedAuthority.rootLineage,
        signal: generationSignal,
    });
    if (result.status === 'committed') {
        recordPersistenceCommit(attempt, result.authority, currentPending.generation);
    }
    if (currentPending.generation !== persistenceState.persistenceGeneration) {
        observeSupersededPersistenceCommit(result);
        return { kind: 'outcome', outcome: { kind: 'done' } };
    }
    if (result.status === 'committed') {
        setCrdtPersistenceAuthority(result.authority);
        return { kind: 'committed' };
    }
    return mergeFullSnapshotConflict({
        expectedAuthority,
        conflict: result,
        currentPending,
        allowDetached,
    });
}

/** Keep a serialized full bundle pending until its replace transaction commits. */
async function persistFullSnapshot(
    pending: PendingFullSnapshot,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    if (pending.generation !== persistenceState.persistenceGeneration) {
        return { kind: 'done' };
    }

    const generationSignal = persistenceState.persistenceAbortController.signal;
    let currentPending = pending;
    retainPendingFullSnapshot(currentPending);

    try {
        while (currentPending.generation === persistenceState.persistenceGeneration) {
            const step = await attemptPersistFullSnapshotStep({
                currentPending,
                attempt,
                allowDetached,
                generationSignal,
            });
            if (step.kind === 'outcome') {
                return step.outcome;
            }
            if (step.kind === 'committed') {
                break;
            }
            currentPending = step.pending;
        }
    } catch (error: unknown) {
        if (pending.generation !== persistenceState.persistenceGeneration && generationSignal.aborted) {
            return { kind: 'done' };
        }
        if (pending.generation === persistenceState.persistenceGeneration) {
            persistenceState.pendingFullSnapshot = currentPending;
        }
        throw error;
    }

    completePendingFullSnapshot(currentPending);
    return { kind: 'done' };
}

function completePendingFullSnapshot(currentPending: PendingFullSnapshot): void {
    if (
        currentPending.generation === persistenceState.persistenceGeneration &&
        persistenceState.pendingFullSnapshot === currentPending
    ) {
        persistenceState.pendingFullSnapshot = null;
        persistenceState.persistedBaseDocIds.clear();
        for (const id of currentPending.bundle.keys()) {
            persistenceState.persistedBaseDocIds.add(id);
        }
        crdtProjectCompactionState.incrementalSaveCount = 0;
    }
}

function areDocumentBundlesEqual(left: DocumentBundle, right: DocumentBundle): boolean {
    if (left.size !== right.size) {
        return false;
    }

    for (const [id, leftBytes] of left) {
        const rightBytes = right.get(id);
        if (!rightBytes || leftBytes.length !== rightBytes.length) {
            return false;
        }
        for (let index = 0; index < leftBytes.length; index++) {
            if (leftBytes[index] !== rightBytes[index]) {
                return false;
            }
        }
    }

    return true;
}

async function mergeChunkFlushConflict({
    generation,
    chunks,
    expectedAuthority,
    conflict,
    allowDetached,
}: {
    generation: number;
    chunks: readonly PendingIncrementalChunk[];
    expectedAuthority: CrdtPersistenceAuthority;
    conflict: Extract<SaveIncrementalsToIdbResult, { status: 'conflict' }>;
    allowDetached: boolean;
}): Promise<FlushOutcome | null> {
    const detached = checkConflictDetachedOrMerge({ expectedAuthority, conflict, allowDetached });
    if (detached) {
        return detached;
    }
    const localDocumentIds = new Set(getActiveDocIds());
    for (const { id } of chunks) {
        localDocumentIds.add(id);
    }
    assertSamePersistenceMembership(localDocumentIds, conflict.bundle);
    await automergeRepository.mergeBundle(conflict.bundle, {
        shouldCommit: () => generation === persistenceState.persistenceGeneration,
    });
    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'done' };
    }
    persistenceState.authority = conflict.authority;
    return null;
}

async function runChunkFlushLoop({
    generation,
    chunks,
    attempt,
    allowDetached,
}: {
    generation: number;
    chunks: readonly PendingIncrementalChunk[];
    attempt: PersistenceAttempt;
    allowDetached: boolean;
}): Promise<FlushOutcome | 'committed'> {
    const generationSignal = persistenceState.persistenceAbortController.signal;
    while (generation === persistenceState.persistenceGeneration) {
        const authorityCheck = await ensureAuthorityOrDetached(generation, allowDetached);
        const earlyOutcome = detachedOutcomeFromCheck(authorityCheck);
        if (earlyOutcome || authorityCheck.kind !== 'ready') {
            return earlyOutcome ?? { kind: 'done' };
        }
        const expectedAuthority = authorityCheck.authority;
        const result: SaveIncrementalsToIdbResult = await saveIncrementalsToIdb(
            chunks.map(({ id, chunk }) => ({ id, chunk })),
            { expectedAuthority, signal: generationSignal }
        );
        if (result.status === 'committed') {
            recordPersistenceCommit(attempt, result.authority, generation);
        }
        if (generation !== persistenceState.persistenceGeneration) {
            observeSupersededPersistenceCommit(result);
            return { kind: 'done' };
        }
        if (result.status === 'committed') {
            setCrdtPersistenceAuthority(result.authority);
            return 'committed';
        }
        const conflictOutcome = await mergeChunkFlushConflict({
            generation,
            chunks,
            expectedAuthority,
            conflict: result,
            allowDetached,
        });
        if (conflictOutcome) {
            return conflictOutcome;
        }
    }
    return { kind: 'done' };
}

async function flushPendingChunks(
    generation: number,
    attempt: PersistenceAttempt,
    allowDetached: boolean
): Promise<FlushOutcome> {
    prunePendingChunks(generation);
    const chunks = persistenceState.pendingChunks.filter(
        (pending) => pending.generation === generation && !pending.inFlight
    );
    if (chunks.length === 0) {
        return { kind: 'done' };
    }
    for (const pending of chunks) {
        pending.inFlight = true;
    }

    const generationSignal = persistenceState.persistenceAbortController.signal;
    try {
        const outcome = await runChunkFlushLoop({ generation, chunks, attempt, allowDetached });
        if (outcome !== 'committed') {
            return outcome;
        }
    } catch (error) {
        if (generation !== persistenceState.persistenceGeneration && generationSignal.aborted) {
            return { kind: 'done' };
        }
        throw error;
    } finally {
        for (const pending of chunks) {
            pending.inFlight = false;
            if (pending.generation !== persistenceState.persistenceGeneration) {
                removePendingChunk(pending);
            }
        }
    }

    if (generation !== persistenceState.persistenceGeneration) {
        return { kind: 'done' };
    }
    for (const pending of chunks) {
        removePendingChunk(pending);
    }
    // Every chunk in the atomic transaction is non-empty and committed here.
    crdtProjectCompactionState.incrementalSaveCount += chunks.length;
    return { kind: 'done' };
}

function observeSupersededTransitionCommit(authority: CrdtPersistenceAuthority): void {
    const currentAuthority = persistenceState.authority;
    const committedCurrentTransitionSource = authority.rootLineage === persistenceState.rootLineageTransitionFrom;
    const advancesKnownAuthority =
        currentAuthority !== null &&
        currentAuthority.epoch === authority.epoch &&
        currentAuthority.rootLineage === authority.rootLineage &&
        currentAuthority.revision < authority.revision;
    if (committedCurrentTransitionSource || advancesKnownAuthority) {
        persistenceState.authority = authority;
    }
}

function observeSupersededReplacementCommit(authority: CrdtPersistenceAuthority): boolean {
    if (
        persistenceState.replacementEpoch === null ||
        authority.epoch !== persistenceState.replacementEpoch ||
        authority.rootLineage !== persistenceState.activeRootLineage
    ) {
        return false;
    }
    const advancesAuthority =
        persistenceState.authority === null ||
        persistenceState.authority.epoch !== authority.epoch ||
        persistenceState.authority.revision < authority.revision;
    if (!advancesAuthority) {
        return false;
    }
    persistenceState.authority = authority;
    persistenceState.replacementEpoch = null;
    persistenceState.nextRootLineage = null;
    return true;
}

function observeSupersededRelabelCommit(authority: CrdtPersistenceAuthority): void {
    const current = persistenceState.authority;
    if (
        persistenceState.pendingRelabelFrom === null ||
        current === null ||
        authority.epoch !== current.epoch ||
        current.rootLineage !== persistenceState.pendingRelabelFrom ||
        authority.rootLineage !== persistenceState.activeRootLineage ||
        current.revision >= authority.revision
    ) {
        return;
    }
    persistenceState.authority = authority;
    persistenceState.pendingRelabelFrom = null;
    persistenceState.nextRootLineage = null;
}

function observeSupersededPendingCommit(authority: CrdtPersistenceAuthority): void {
    if (
        persistenceState.rootLineageConflict !== null ||
        persistenceState.detachedTarget !== null ||
        persistenceState.migrationReconciliationRequired ||
        persistenceState.migrationMembershipConflict !== null
    ) {
        return;
    }
    if (observeSupersededReplacementCommit(authority)) {
        return;
    }
    observeSupersededRelabelCommit(authority);
}

function observeSupersededPersistenceCommit(
    result: SaveIncrementalsToIdbResult | Awaited<ReturnType<typeof saveAllToIdb>>
): void {
    if (result.status !== 'committed') {
        return;
    }
    if (persistenceState.rootLineageTransitionFrom !== null) {
        observeSupersededTransitionCommit(result.authority);
        return;
    }
    observeSupersededPendingCommit(result.authority);
}

function prunePendingChunks(generation: number): void {
    const activeDocIds = new Set(automergeRepository.getDocIds());
    for (let index = persistenceState.pendingChunks.length - 1; index >= 0; index--) {
        const pending = persistenceState.pendingChunks[index];
        if (pending && pending.generation === generation && !pending.inFlight && !activeDocIds.has(pending.id)) {
            persistenceState.pendingChunks.splice(index, 1);
            persistenceState.exportFrontiers.delete(pending.id);
        }
    }
}

function getActiveDocIds(): DocId[] {
    return getSortedDocumentIds(automergeRepository.getDocIds());
}

function hasPersistedDocumentShapeChanged(activeDocIds: DocId[]): boolean {
    if (activeDocIds.length !== persistenceState.persistedBaseDocIds.size) {
        return true;
    }

    return activeDocIds.some((id) => !persistenceState.persistedBaseDocIds.has(id));
}

function hasSameDocumentIds(bundle: DocumentBundle, docIds: DocId[]): boolean {
    if (bundle.size !== docIds.length) {
        return false;
    }

    return docIds.every((id) => bundle.has(id));
}

function removePendingChunk(pending: PendingIncrementalChunk): void {
    const index = persistenceState.pendingChunks.indexOf(pending);
    if (index >= 0) {
        persistenceState.pendingChunks.splice(index, 1);
    }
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
});
