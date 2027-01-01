import { notifyUser } from '#/utils/Notification/notifyUser';

import { type CrdtPersistenceRootLineageConflictError } from '../errors/CrdtPersistenceRootLineageConflictError';
import { automergeRepository } from '../repositories/automergeRepository';
import { type CrdtPersistenceSnapshot } from '../repositories/crdtPersistence/loadPersistenceSnapshotFromIdb';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';

import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';
import {
    type CrdtPersistenceQueueState,
    type PersistenceAttempt,
    type PersistStepOptions,
} from './crdtPersistenceQueueTypes';
import { saveDetachedBranchRoot, type DetachedRootTarget } from './saveDetachedBranchRoot';
import { unreadableQueueState } from './unreadableQueueState';

type DetachedSaveOutcome = Extract<
    Awaited<ReturnType<typeof saveDetachedBranchRoot>>,
    { status: 'reunited' | 'saved' }
>;

type PersistDetachedCrdtRootCallbacks = {
    recordPersistenceCommit: (
        attempt: PersistenceAttempt,
        authority: CrdtPersistenceAuthority,
        generation: number
    ) => void;
    recordPersistenceNoop: (attempt: PersistenceAttempt, authority: CrdtPersistenceAuthority) => void;
    poisonRootLineageConflict: (
        localRootLineage: string,
        durableRootLineage: string
    ) => CrdtPersistenceRootLineageConflictError;
    settlePendingWritesBestEffort: () => void;
};

function nextDetachedTargetForOutcome(
    state: CrdtPersistenceQueueState,
    result: DetachedSaveOutcome
): DetachedRootTarget {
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
    if (state.detachedTarget !== null) {
        return {
            ...state.detachedTarget,
            notifiedDurableLineage: result.authority.rootLineage,
        };
    }
    return {
        branchId: state.activeRootLineage,
        docId: `branch_${state.activeRootLineage}`,
        branchName: state.activeRootLineage,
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

async function applyDetachedSaveOutcome({
    state,
    options,
    result,
    previousNotified,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    options: PersistStepOptions;
    result: DetachedSaveOutcome;
    previousNotified: string | null;
    callbacks: PersistDetachedCrdtRootCallbacks;
}): Promise<void> {
    state.authority = result.authority;
    state.detachedTarget = nextDetachedTargetForOutcome(state, result);
    state.nextRootLineage = null;
    state.pendingRelabelFrom = null;
    state.pendingChunks = [];
    state.pendingFullSnapshot = null;
    state.exportFrontiers.set(DOC_PREFIX_ROOT, result.mergedHeads);
    unreadableQueueState.syncExcludingPendingDeletes(state, result.unreadableRecords, result.unreadableDocuments);
    if (result.wrote) {
        callbacks.recordPersistenceCommit(options.attempt, result.authority, options.generation);
    } else {
        callbacks.recordPersistenceNoop(options.attempt, result.authority);
    }
    if (result.remoteBytesToMerge && options.generation === state.persistenceGeneration) {
        await automergeRepository.mergeBundle(new Map([[DOC_PREFIX_ROOT, result.remoteBytesToMerge]]), {
            shouldCommit: () => options.generation === state.persistenceGeneration,
        });
    }
    if (result.status === 'saved') {
        notifyDetachedSave(result, previousNotified);
    }
}

function getLocalRootForDetachedSave({
    state,
    options,
    initialSnapshot,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    options: PersistStepOptions;
    initialSnapshot?: CrdtPersistenceSnapshot | null;
    callbacks: PersistDetachedCrdtRootCallbacks;
}) {
    const durableLineage = initialSnapshot?.authority.rootLineage ?? state.authority?.rootLineage ?? '';
    if (state.rootLineageTransitionFrom !== null || !options.allowDetached) {
        throw callbacks.poisonRootLineageConflict(state.activeRootLineage, durableLineage);
    }
    if (options.settlePendingWrites) {
        callbacks.settlePendingWritesBestEffort();
    }
    return automergeRepository.getDoc(DOC_PREFIX_ROOT);
}

export async function persistDetachedCrdtRoot({
    state,
    options,
    initialSnapshot,
    callbacks,
}: {
    state: CrdtPersistenceQueueState;
    options: PersistStepOptions;
    initialSnapshot?: CrdtPersistenceSnapshot | null;
    callbacks: PersistDetachedCrdtRootCallbacks;
}): Promise<void> {
    const localRoot = getLocalRootForDetachedSave({ state, options, initialSnapshot, callbacks });
    if (!localRoot) {
        return;
    }

    const previousNotified = state.detachedTarget?.notifiedDurableLineage ?? null;
    const result = await saveDetachedBranchRoot({
        localRoot,
        localBranchId: state.activeRootLineage,
        expectedEpoch: state.authority?.epoch,
        existingTarget: state.detachedTarget,
        initialSnapshot,
        signal: state.persistenceAbortController.signal,
        shouldCommit: () => options.generation === state.persistenceGeneration,
        onTargetResolved: (target) => {
            if (options.generation === state.persistenceGeneration) {
                state.detachedTarget = target;
            }
        },
    });
    if (result.status === 'superseded' || options.generation !== state.persistenceGeneration) {
        return;
    }
    if (result.status === 'unrecoverable-lineage-conflict') {
        throw callbacks.poisonRootLineageConflict(result.localRootLineage, result.durableRootLineage);
    }
    await applyDetachedSaveOutcome({
        state,
        options,
        result,
        previousNotified,
        callbacks,
    });
}
