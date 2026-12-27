import { clone as cloneDoc, type Doc } from '@automerge/automerge';

import { createBranchError } from '../../errors/BranchError';
import { automergeRepository } from '../../repositories/automergeRepository';
import { type BranchStoreState } from '../../stores/branchStore';

import { getBranchBackingDocId } from './getBranchBackingDocId';

type SaveActiveBranchSnapshotInput = {
    state: BranchStoreState;
    liveRoot: Doc<unknown>;
};

/** Snapshot the active root into a branch-owned document before replacing it. */
export function saveActiveBranchSnapshot({ state, liveRoot }: SaveActiveBranchSnapshotInput): BranchStoreState {
    const activeBranch = state.branches.find(({ branchId }) => branchId === state.activeBranchId);
    if (!activeBranch) {
        throw createBranchError(`Active branch not found: ${state.activeBranchId}`);
    }

    const backingDocId = getBranchBackingDocId(activeBranch);
    const snapshot = cloneDoc(liveRoot);
    if (automergeRepository.hasDoc(backingDocId)) {
        automergeRepository.replaceDoc(backingDocId, snapshot);
    } else {
        automergeRepository.insertDoc(backingDocId, snapshot);
    }

    if (backingDocId === activeBranch.rootDocId) {
        return state;
    }

    return {
        ...state,
        branches: state.branches.map((branch) =>
            branch.branchId === activeBranch.branchId ? { ...branch, rootDocId: backingDocId } : branch
        ),
    };
}
