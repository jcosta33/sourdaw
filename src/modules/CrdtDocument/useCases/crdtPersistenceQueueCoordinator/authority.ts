import {
    createCrdtPersistenceRootLineageConflictError,
    type CrdtPersistenceRootLineageConflictError,
} from '../../errors/CrdtPersistenceRootLineageConflictError';
import { type DocId, type DocumentBundle } from '../../models/CrdtDocumentTypes';
import { DEFAULT_CRDT_ROOT_LINEAGE, parseCrdtRootLineage } from '../../models/CrdtRootLineage';
import { type CrdtPersistenceSnapshot } from '../../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../../repositories/crdtPersistence/persistenceAuthorityModel';
import { DOC_PREFIX_ROOT } from '../crdtDocumentTypes';
import { crdtProjectCompactionState } from '../crdtProjectCompactionState';
import { getDurableDocumentIds } from '../getDurableDocumentIds';
import { getPersistenceMembershipConflict } from '../getPersistenceMembershipConflict';
import {
    crdtPersistenceLoadStateReconciler,
    type RollbackPersistenceContext,
} from '../reconcileCrdtPersistenceLoadState';
import { unreadableQueueState } from '../unreadableQueueState';

import { persistenceState } from './state';
import { type RootLineageTransitionOperation } from './types';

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
function beginPersistenceReplacement({
    epoch,
    old,
    rootLineage = DEFAULT_CRDT_ROOT_LINEAGE,
}: {
    epoch: string;
    old: CrdtPersistenceAuthority | null;
    rootLineage?: string;
}): void {
    beginPersistenceGeneration();
    persistenceState.replacementCount += 1;
    persistenceState.persistedBaseDocIds.add(DOC_PREFIX_ROOT);
    persistenceState.activeRootLineage = rootLineage;
    persistenceState.nextRootLineage = rootLineage;
    // A project reset intentionally publishes a new epoch, but it still reads
    // and claims the current durable revision before replacing the bundle. A
    // concurrent realm can therefore never be cleared by an unseen reset.
    persistenceState.replacementEpoch = epoch;
    persistenceState.authority = old;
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

function assertSamePersistenceEpoch(expected: CrdtPersistenceAuthority, actual: CrdtPersistenceAuthority): void {
    if (expected.epoch !== actual.epoch) {
        throw new Error('[CrdtPersistence] Project authority changed; reload is required before saving');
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

export const queueAuthority = Object.freeze({
    setCrdtPersistenceAuthority,
    beginPersistenceReplacement,
    committedPersistenceAuthority,
    currentPersistenceGeneration,
    currentPersistenceReplacement,
    revokePersistenceGeneration,
    beginRootLineageTransition,
    adoptPersistenceSnapshot,
    dropPreservedUnreadableDocument,
    relabelLoadedRoot,
    hasPendingRootLineage,
    captureRollbackPersistenceContext,
    restoreRollbackPersistenceContext,
    isDetachedFromDurableRoot,
    heldRootLineage,
    isForeignDurableLineage,
    assertNoPendingPersistenceConflicts,
    poisonRootLineageConflict,
    assertSameRootLineage,
    assertSamePersistenceEpoch,
    assertPersistenceConflictCanMerge,
    assertSamePersistenceMembership,
});
