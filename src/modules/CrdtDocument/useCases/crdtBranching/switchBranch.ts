import { clone as cloneDoc, getHeads } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';
import { captureUndoHistory, clearUndoHistory, restoreUndoHistory } from '#/modules/Command/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { valuesEqual } from '#/utils/structuralEquality';

import { createBranchError } from '../../errors/BranchError';
import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStore, type BranchRecord, type BranchStoreState } from '../../stores/branchStore';
import { captureActiveBranchReference } from '../captureActiveBranchReference';
import { isUnreadableStoredDocument } from '../isUnreadableStoredDocument';
import { whenProjectLoadsSettled } from '../whenProjectLoadsSettled';

import { branchSwitchTransport } from './branchSwitchTransport';
import { getBranchBackingDocId } from './getBranchBackingDocId';
import { runBranchLineageTransition } from './runBranchLineageTransition';
import { runInBranchTransitionLock } from './runInBranchTransitionLock';
import { saveActiveBranchSnapshot } from './saveActiveBranchSnapshot';

function clearUndoHistoryAfterFailedTransition(): void {
    try {
        clearUndoHistory();
    } catch (error) {
        logger.error(new Error('[switchBranch] Failed to clear undo history after branch recovery', { cause: error }));
    }
}

function restoreUndoHistoryForRecoveredBranch(
    capturedReference: ReturnType<typeof captureActiveBranchReference>,
    undoSnapshot: ReturnType<typeof captureUndoHistory>
): void {
    try {
        const recoveredReference = captureActiveBranchReference();
        if (capturedReference && recoveredReference && valuesEqual(capturedReference, recoveredReference)) {
            restoreUndoHistory(undoSnapshot);
            return;
        }
    } catch (error) {
        logger.error(
            new Error('[switchBranch] Failed to reconcile undo history after branch recovery', { cause: error })
        );
    }

    clearUndoHistoryAfterFailedTransition();
}

function readRootHeads(): string[] {
    const root = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    return root ? getHeads(root).map(String) : [];
}

/**
 * A failed switch rolls the root back from the incoming branch to the outgoing
 * one, so the transport stops while the incoming document is still the root.
 * A take committed by that stop lands on the incoming root, which the restore
 * then replaces: it is not kept on either branch, and the user is told so.
 */
async function stopTransportBeforeSwitchRollback(): Promise<void> {
    const headsBeforeStop = readRootHeads();
    await branchSwitchTransport.read('stopTransportBeforeSwitchRollback').stop();
    if (!valuesEqual(headsBeforeStop, readRootHeads())) {
        logger.warn(
            '[switchBranch] The branch switch failed while a recording was running; ' +
                'the take committed during the rollback is discarded with the incoming branch root.'
        );
        notifyUser(
            'The branch switch failed, so the recording made while it was switching was discarded. ' +
                'The project is back on the previous branch.',
            'warning'
        );
    }
}

type BranchSwitchPlan = {
    state: BranchStoreState;
    branch: BranchRecord;
    activeBranch: BranchRecord;
};

/** `null` when there is nothing to switch: no branch state, or the target is already active. */
function planBranchSwitch(branchId: string): BranchSwitchPlan | null {
    const state = branchStore.value;
    if (!state) {
        return null;
    }

    if (branchId === state.activeBranchId) {
        return null;
    }
    const branch = state.branches.find((b) => b.branchId === branchId);
    if (!branch) {
        throw createBranchError(`Branch not found: ${branchId}`);
    }
    if (branch.rootDocId === DOC_PREFIX_ROOT) {
        throw createBranchError(`Branch has no independent backing document: ${branchId}`);
    }
    if (isUnreadableStoredDocument(branch.rootDocId)) {
        throw createBranchError(`Branch "${branch.name}" could not be read from storage and cannot be opened.`);
    }

    const activeBranch = state.branches.find(({ branchId: candidateId }) => candidateId === state.activeBranchId);
    if (!activeBranch) {
        throw createBranchError(`Active branch not found: ${state.activeBranchId}`);
    }
    return { state, branch, activeBranch };
}

/**
 * Switch to a different branch.
 *
 * The transport stops first, and a recording in flight commits its take, while
 * the outgoing branch's document is still the root: a take left running would
 * record into the incoming branch, and the replace below clears undo mid-take.
 * A failed stop aborts the switch. A failed switch stops the transport again
 * before its rollback restores the outgoing root, because the rollback crosses
 * lineages too. Fork, merge and their rollbacks stay on one lineage and keep
 * the runtime state.
 *
 * Slot model: `DOC_PREFIX_ROOT` always mirrors the *active* branch's working
 * document (all edits, persistence and projection target it), while each branch
 * keeps its own snapshot under `branch.rootDocId`. Switching therefore has two
 * halves:
 *   1. Flush the outgoing branch's live edits from the root slot back into its
 *      own snapshot, so they are not left aliased/stale behind the new active
 *      branch.
 *   2. Load the target branch's snapshot into the root slot.
 * Legacy root-backed main records are migrated to a distinct backing document
 * the first time main becomes inactive.
 *
 * From before its final plan until its save or rollback settles, the switch
 * holds the branch transition lock, so another tab's load waits for it.
 */
export async function switchBranch(branchId: string): Promise<void> {
    if (!planBranchSwitch(branchId)) {
        return;
    }

    await branchSwitchTransport.read('switchBranch').stop();

    const switched = await runInBranchTransitionLock(async () => {
        // This tab's load may still be replacing the documents and the list.
        await whenProjectLoadsSettled();
        return switchAsPlanned(branchId);
    });
    if (switched) {
        await branchSwitchTransport.read('switchBranch').reconcileAfterBranchSwitch?.();
    }
}

/** Plans and applies the switch; nothing is awaited between the idle check and the root replace. */
async function switchAsPlanned(branchId: string): Promise<boolean> {
    // The stop and the waits can let another switch, fork, delete or load move
    // the branch state since the first plan.
    const plan = planBranchSwitch(branchId);
    if (!plan) {
        return false;
    }
    const { state, branch, activeBranch } = plan;

    flushAutomergeStorageWrites();
    const liveDoc = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (!liveDoc) {
        throw createBranchError('Active root document not found');
    }
    const branchDoc = automergeRepository.getDoc(branch.rootDocId);
    if (!branchDoc) {
        throw createBranchError(`Branch document not found: ${branch.rootDocId}`);
    }

    const outgoingDocId = getBranchBackingDocId(activeBranch);
    // `apply()` below clears undo history. Recovery may restore these snapshots or
    // reload a different durable lineage, so retain both witnesses and reinstall
    // outgoing undo only when recovered branch/document truth matches exactly.
    // Keep this policy here (not in the undo-agnostic transition helper) so other
    // callers with narrower affected-document sets are not changed.
    const capturedReference = captureActiveBranchReference();
    const undoSnapshot = captureUndoHistory();
    // The stop published an idle transport at once and then awaited the
    // recording commit, so Record or Play pressed in that window is already
    // rolling. Nothing below awaits before `apply()` replaces the root, so this
    // check holds at the replace; a take or playback started now would run on
    // into the incoming branch. Refuse rather than stop again: the user's
    // newer gesture stands and the switch can be repeated.
    if (!branchSwitchTransport.read('switchBranch').isIdle()) {
        throw createBranchError('The transport started while switching branches. Stop it and switch again.');
    }
    const transition = { applyRan: false };
    try {
        await runBranchLineageTransition({
            affectedDocIds: [DOC_PREFIX_ROOT, outgoingDocId],
            from: state.activeBranchId,
            previousState: state,
            stopTransportBeforeRollback: stopTransportBeforeSwitchRollback,
            to: branchId,
            apply: () => {
                transition.applyRan = true;
                const stateWithOutgoingSnapshot = saveActiveBranchSnapshot({ state, liveRoot: liveDoc });
                automergeRepository.replaceDoc(DOC_PREFIX_ROOT, cloneDoc(branchDoc));
                // The root slot now holds a different branch's document, so undo
                // entries recorded against the outgoing branch's document would
                // replay an inverse against a document that is no longer active.
                // Same reasoning as switchArrangement clearing undo history on
                // snapshot load.
                clearUndoHistory();
                return {
                    nextState: { ...stateWithOutgoingSnapshot, activeBranchId: branchId },
                    result: undefined,
                };
            },
        });
        return true;
    } catch (error) {
        restoreUndoHistoryForRecoveredBranch(capturedReference, undoSnapshot);
        if (transition.applyRan) {
            void Promise.resolve(branchSwitchTransport.read('switchBranch').reconcileAfterBranchSwitch?.()).catch(
                (reconcileError) =>
                    logger.warn(
                        '[switchBranch] Failed to reconcile live audio strips after branch recovery:',
                        reconcileError
                    )
            );
        }
        throw error;
    }
}
