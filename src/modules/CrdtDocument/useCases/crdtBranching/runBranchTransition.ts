import { clone as cloneDoc, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import {
    captureAutomergeStorageTransactionScope,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';

import { createBranchError } from '../../errors/BranchError';
import { DOC_PREFIX_ROOT, type DocId } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStateAuthority } from '../../repositories/branchStateAuthority';
import { branchStore, type BranchStoreState } from '../../stores/branchStore';
import { captureRollbackPersistenceContext } from '../captureRollbackPersistenceContext';
import { compactProject } from '../compactProject';
import { type RollbackPersistenceContext } from '../crdtPersistenceQueueCoordinator';
import { currentPersistenceGeneration } from '../currentPersistenceGeneration';
import { currentPersistenceReplacement } from '../currentPersistenceReplacement';
import { hasPendingRootLineage } from '../hasPendingRootLineage';
import { isDetachedFromDurableRoot } from '../isDetachedFromDurableRoot';
import { loadCrdtProject } from '../loadCrdtProject';
import { projectCrdtToStores } from '../projection/projectProjection';
import { restoreRollbackPersistenceContext } from '../restoreRollbackPersistenceContext';

import { branchDocumentTransitionFence } from './branchDocumentTransitionFence';

type DocumentSnapshot = {
    id: DocId;
    doc: Doc<unknown> | null;
};

export type RunBranchTransitionInput<TResult> = {
    affectedDocIds: DocId[];
    apply: () => { nextState?: BranchStoreState; result: TResult };
    persistenceOperation: () => Promise<void>;
    /** The transition replaces the root with continuity copy content, as a fork does. */
    preservesLivePlayback?: boolean;
    previousState: BranchStoreState;
    /**
     * Supplied by a transition whose rollback moves the root across lineages.
     * It runs before the snapshots are restored, and a failure is logged without
     * abandoning the restore.
     */
    stopTransportBeforeRollback?: () => Promise<void>;
    transitionOwnerId?: string;
};

let branchTransitionInProgress = false;

function createDocumentSnapshot(id: DocId): DocumentSnapshot {
    const doc = automergeRepository.getDoc(id);
    return { id, doc: doc ? cloneDoc(doc) : null };
}

function restoreDocumentSnapshot(
    { id, doc }: DocumentSnapshot,
    capturedRootIdentity: number,
    preservesLivePlayback: boolean
): void {
    if (!doc) {
        automergeRepository.removeDoc(id);
        return;
    }
    if (automergeRepository.hasDoc(id)) {
        if (
            id === automergeRepository.getRootId() &&
            automergeRepository.getRootIdentityEpoch() === capturedRootIdentity
        ) {
            automergeRepository.replaceRootContentPreservingIdentity(cloneDoc(doc));
            return;
        }
        if (preservesLivePlayback && id === automergeRepository.getRootId()) {
            automergeRepository.replaceRootPreservingLivePlayback(cloneDoc(doc));
        } else {
            automergeRepository.replaceDoc(id, cloneDoc(doc));
        }
        return;
    }
    automergeRepository.insertDoc(id, cloneDoc(doc));
}

function wasProjectReplaced(capturedReplacement: number): boolean {
    if (currentPersistenceReplacement() === capturedReplacement) {
        return false;
    }
    // The project was replaced under this transition. The documents these
    // snapshots describe belong to a repository that no longer exists, and
    // the branch list the rollback would restore describes that repository
    // too — writing either back would put the replaced project's branches
    // over the replacement's.
    logger.warn('[CrdtDocument] Skipped branch transition rollback: the project was replaced mid-transition.');
    return true;
}

async function stopTransportForRollback(stopTransport: () => Promise<void>): Promise<void> {
    try {
        await stopTransport();
    } catch (stopError) {
        // The outgoing root still has to come back; a transport left running
        // is the lesser failure than a root left on the incoming branch.
        logger.warn('[CrdtDocument] Failed to stop the transport before the branch rollback:', stopError);
    }
}

async function reloadRecoveredBranch({
    previousState,
    committedRevision,
    capturedReplacement,
    capturedPersistenceContext,
    capturedPreTransitionRoot,
    preservesLivePlayback,
}: {
    previousState: BranchStoreState;
    committedRevision: number | null;
    capturedReplacement: number;
    capturedPersistenceContext: RollbackPersistenceContext;
    capturedPreTransitionRoot: Doc<unknown> | null;
    preservesLivePlayback: boolean;
}): Promise<BranchStoreState> {
    const capturedRootOwnerId = capturedPersistenceContext.rootOwnerId;
    const capturedRootBranchName = previousState.branches.find(
        (branch) => branch.branchId === capturedRootOwnerId
    )?.name;
    let rollbackLocalRoot: NonNullable<Parameters<typeof loadCrdtProject>[0]>['rollbackLocalRoot'];
    if (capturedPreTransitionRoot) {
        rollbackLocalRoot = {
            branchId: capturedRootOwnerId,
            branchName: capturedRootBranchName,
            doc: capturedPreTransitionRoot,
            pendingRelabelFrom: capturedPersistenceContext.pendingRelabelFrom,
            existingDetachedTarget: capturedPersistenceContext.detachedTarget,
            preservesLivePlayback,
        };
    }

    const preReloadDocIdentity = automergeRepository.getDocumentIdentityEpoch();
    let rollbackGeneration = currentPersistenceGeneration();
    try {
        // A refused commit left the stored list in memory, so that load settles
        // ownership as any other does.
        const loading = loadCrdtProject({
            rollbackRootOwnerId: committedRevision !== null ? capturedRootOwnerId : undefined,
            rollbackLocalRoot,
            preservesLivePlayback,
        });
        rollbackGeneration = currentPersistenceGeneration();
        const loaded = await loading;
        if (loaded) {
            return branchStore.value ?? previousState;
        }
    } catch (recoveryError) {
        logger.warn('[CrdtDocument] Failed to reload persistence after branch rollback:', recoveryError);
    }
    if (
        !wasProjectReplaced(capturedReplacement) &&
        automergeRepository.getDocumentIdentityEpoch() === preReloadDocIdentity
    ) {
        restoreRollbackPersistenceContext(capturedPersistenceContext, rollbackGeneration);
    }
    return previousState;
}

async function commitRolledBackBranchList({
    committedRevision,
    displacedDurableState,
    recoveredState,
}: {
    committedRevision: number;
    displacedDurableState: BranchStoreState;
    recoveredState: BranchStoreState;
}): Promise<void> {
    // Only the transition's own commit can be rolled back, and only against
    // the revision it produced. A refusal means a successor committed in
    // the meantime, and that successor's list is the newer truth — the
    // transaction leaves the store holding it.
    //
    // When the root lineage could not be stored (or stayed detached), keep
    // the displaced durable list in storage so an unstored recovered branch
    // is not persisted durably while memory stays usable.
    const keepDurableList = hasPendingRootLineage() || isDetachedFromDurableRoot();
    const rollbackCommitState = keepDurableList ? displacedDurableState : recoveredState;
    // Keep recoveredState in memory before commit so a non-hydrating refusal
    // (write-failed/storage-unavailable/lock-unavailable) never leaves memory
    // showing displacedDurableState without the recovered branch.
    branchStore.set(recoveredState);
    const rolledBack = await branchStateAuthority.commit({
        expectedRevision: committedRevision,
        next: rollbackCommitState,
    });
    if (rolledBack.status === 'refused') {
        logger.warn(
            `[CrdtDocument] Rolled-back branch state was not persisted (${rolledBack.reason}); ` +
                'durable branch state holds a later revision.'
        );
    } else if (keepDurableList) {
        branchStore.set(recoveredState);
    }
}

async function recoverFailedTransition({
    previousState,
    displacedDurableState,
    capturedRootIdentity,
    capturedPreTransitionRoot,
    snapshots,
    committedRevision,
    capturedReplacement,
    capturedPersistenceContext,
    stopTransportBeforeRollback,
    preservesLivePlayback,
}: {
    previousState: BranchStoreState;
    displacedDurableState: BranchStoreState;
    capturedRootIdentity: number;
    capturedPreTransitionRoot: Doc<unknown> | null;
    capturedPersistenceContext: RollbackPersistenceContext;
    snapshots: DocumentSnapshot[];
    committedRevision: number | null;
    capturedReplacement: number;
    stopTransportBeforeRollback?: () => Promise<void>;
    preservesLivePlayback: boolean;
}): Promise<void> {
    if (wasProjectReplaced(capturedReplacement)) {
        return;
    }

    if (stopTransportBeforeRollback) {
        await stopTransportForRollback(stopTransportBeforeRollback);
        // The stop awaits a recording commit, and the project can be replaced
        // while it does.
        if (wasProjectReplaced(capturedReplacement)) {
            return;
        }
    }

    for (const snapshot of snapshots) {
        restoreDocumentSnapshot(snapshot, capturedRootIdentity, preservesLivePlayback);
    }

    // The reload attributes the stored root against this list, so a commit that
    // landed has to be undone in memory before it, not after.
    if (committedRevision !== null) {
        branchStore.set(previousState);
    }
    const recoveredState = await reloadRecoveredBranch({
        previousState,
        committedRevision,
        capturedReplacement,
        capturedPersistenceContext,
        capturedPreTransitionRoot,
        preservesLivePlayback,
    });

    if (committedRevision !== null) {
        await commitRolledBackBranchList({ committedRevision, displacedDurableState, recoveredState });
    }

    projectCrdtToStores();
}

function capturePreTransitionRoot(snapshots: DocumentSnapshot[]): Doc<unknown> | null {
    const rootSnapshot = snapshots.find((snapshot) => snapshot.id === DOC_PREFIX_ROOT);
    if (rootSnapshot) {
        return rootSnapshot.doc ? cloneDoc(rootSnapshot.doc) : null;
    }
    const rootDoc = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    return rootDoc ? cloneDoc(rootDoc) : null;
}

export async function runBranchTransition<TResult>({
    affectedDocIds,
    apply,
    persistenceOperation,
    preservesLivePlayback = false,
    previousState,
    stopTransportBeforeRollback,
    transitionOwnerId,
}: RunBranchTransitionInput<TResult>): Promise<TResult> {
    if (branchTransitionInProgress || branchDocumentTransitionFence.isBlockedFor(transitionOwnerId)) {
        throw createBranchError('A branch transition is already in progress');
    }

    // A rollback rests on what this tab knows, never on the stored list, so this
    // is read from the queue's memory before the transition moves it.
    const capturedPersistenceContext = captureRollbackPersistenceContext();
    flushAutomergeStorageWrites();
    const capturedRootIdentity = automergeRepository.getRootIdentityEpoch();
    const expectedRevision = branchStateAuthority.captureRevision();
    // Captured here, synchronously, because the commit below takes a Web Lock
    // and an app action's ambient storage transaction ends at the handler's
    // first await. The branch-list projection has to stay inside the action
    // that asked for it: unattributed, it and the document writes its
    // subscribers make count as an outside writer, and a batch that detects one
    // revokes its own execution authority (Audit CC-10).
    const projectionScope = captureAutomergeStorageTransactionScope();
    const capturedReplacement = currentPersistenceReplacement();
    const displacedDurableState = branchStateAuthority.readDurableState() ?? previousState;
    const snapshots = [...new Set(affectedDocIds)].map(createDocumentSnapshot);
    const capturedPreTransitionRoot = capturePreTransitionRoot(snapshots);
    branchTransitionInProgress = true;

    let persistence: Promise<void> | null = null;
    let committedRevision: number | null = null;
    try {
        persistence = persistenceOperation();
        const { nextState, result } = apply();
        if (nextState) {
            // The last durable branch write before the document work is
            // awaited, as the store write it replaces was: a refused commit has
            // to unwind through the same rollback a thrown persistence error
            // does, and the rollback needs the documents still restorable.
            const committed = await branchStateAuthority.commit({
                expectedRevision,
                next: nextState,
                projectionScope,
            });
            if (committed.status === 'refused') {
                throw createBranchError(`Branch state could not be persisted (${committed.reason})`);
            }
            committedRevision = committed.revision;
        }
        projectCrdtToStores();

        await persistence;
        await compactProject();
        return result;
    } catch (error) {
        // Nothing awaits the persistence once the transition is unwinding, and
        // an unobserved rejection here would be reported as an unhandled one.
        void persistence?.catch(() => undefined);
        await recoverFailedTransition({
            previousState,
            displacedDurableState,
            capturedRootIdentity,
            capturedPreTransitionRoot,
            snapshots,
            committedRevision,
            capturedReplacement,
            capturedPersistenceContext,
            stopTransportBeforeRollback,
            preservesLivePlayback,
        });
        throw error;
    } finally {
        branchTransitionInProgress = false;
    }
}
