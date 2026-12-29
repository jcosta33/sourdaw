import { getHeads, clone as cloneDoc } from '@automerge/automerge';

import { flushAutomergeStorageWrites } from '#/infra/store/storage/createAutomergeStorage';

import { createBranchError } from '../../errors/BranchError';
import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStore, type BranchRecord } from '../../stores/branchStore';
import { whenProjectLoadsSettled } from '../whenProjectLoadsSettled';

import { branchSwitchTransport } from './branchSwitchTransport';
import { getBranchBackingDocId } from './getBranchBackingDocId';
import { runBranchLineageTransition } from './runBranchLineageTransition';
import { runInBranchTransitionLock } from './runInBranchTransitionLock';
import { saveActiveBranchSnapshot } from './saveActiveBranchSnapshot';

let forkSettlementInProgress = false;

function planFork(): { state: NonNullable<typeof branchStore.value>; activeBranch: BranchRecord } {
    const state = branchStore.value;
    if (!state) {
        throw createBranchError('Branch store not initialized');
    }
    const activeBranch = state.branches.find(({ branchId: candidateId }) => candidateId === state.activeBranchId);
    if (!activeBranch) {
        throw createBranchError(`Active branch not found: ${state.activeBranchId}`);
    }
    return { state, activeBranch };
}

/**
 * Fork the current project into a new branch.
 * Uses Automerge.clone() for a fast copy that shares history with the source.
 */
export async function forkProjectBranch(name: string, note = ''): Promise<string> {
    if (forkSettlementInProgress) {
        throw createBranchError('A branch transition is already in progress');
    }
    planFork();
    const transport = branchSwitchTransport.read('forkProjectBranch');
    forkSettlementInProgress = true;
    try {
        if (transport.hasActiveRecording()) {
            if (!automergeRepository.getDoc(DOC_PREFIX_ROOT)) {
                throw createBranchError('No root document to fork');
            }
            await transport.stopRecording();
        }
        return await runInBranchTransitionLock(async () => {
            // This tab's load may still be replacing the documents and the list.
            await whenProjectLoadsSettled();
            return forkActiveBranch(name, note);
        });
    } finally {
        forkSettlementInProgress = false;
    }
}

function forkActiveBranch(name: string, note: string): Promise<string> {
    const { state, activeBranch } = planFork();

    flushAutomergeStorageWrites();
    const sourceDoc = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (!sourceDoc) {
        throw createBranchError('No root document to fork');
    }

    const branchId = crypto.randomUUID();
    const branchDocId = `branch_${branchId}`;
    const heads = getHeads(sourceDoc).map(String);
    const sourceBackingDocId = getBranchBackingDocId(activeBranch);

    if (branchSwitchTransport.read('forkProjectBranch').hasActiveRecording()) {
        throw createBranchError('Recording started while creating a branch. Stop recording and fork again.');
    }

    const forkedDoc = cloneDoc(sourceDoc);
    return runBranchLineageTransition({
        affectedDocIds: [DOC_PREFIX_ROOT, sourceBackingDocId, branchDocId],
        from: state.activeBranchId,
        preservesLivePlayback: true,
        previousState: state,
        to: branchId,
        apply: () => {
            const stateWithSourceSnapshot = saveActiveBranchSnapshot({ state, liveRoot: sourceDoc });
            automergeRepository.insertDoc(branchDocId, forkedDoc);
            automergeRepository.replaceDoc(DOC_PREFIX_ROOT, cloneDoc(forkedDoc), undefined, {
                preservesLivePlayback: true,
            });

            const record: BranchRecord = {
                branchId,
                name,
                rootDocId: branchDocId,
                sourceBranchId: state.activeBranchId,
                createdAt: Date.now(),
                createdFromHeads: heads,
                note,
            };

            return {
                nextState: {
                    branches: [...stateWithSourceSnapshot.branches, record],
                    activeBranchId: branchId,
                },
                result: branchId,
            };
        },
    });
}
