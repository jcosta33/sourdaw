import { automergeRepository } from '../../repositories/automergeRepository';
import { branchStateAuthority } from '../../repositories/branchStateAuthority';
import { type BranchRecord, type BranchStoreState } from '../../stores/branchStore';
import { getBranchBackingDocId } from '../crdtBranching/getBranchBackingDocId';
import { isUnreadableStoredDocument } from '../isUnreadableStoredDocument';

import { findDisagreeingList } from './findDisagreeingList';

function findBranch(state: BranchStoreState, branchId: string): BranchRecord | undefined {
    return state.branches.find((branch) => branch.branchId === branchId);
}

/** A branch without a snapshot document has nothing the next switch could overwrite. */
function hasSnapshot(branch: BranchRecord): boolean {
    const backingDocId = getBranchBackingDocId(branch);
    return automergeRepository.getDoc(backingDocId) !== undefined || isUnreadableStoredDocument(backingDocId);
}

/**
 * The branch the loaded root belongs to, or `null` when the branch list already
 * agrees with the stored lineage. Changes nothing.
 */
export function decideLoadedRootOwner(rootLineage: string, rollbackRootOwnerId?: string): string | null {
    const state = findDisagreeingList(rootLineage);
    if (!state) {
        return null;
    }
    if (branchStateAuthority.isListOwnedElsewhere()) {
        // This tab's switches are refused, so it overwrites no snapshot, and nothing is stored.
        return rootLineage;
    }

    const lineageBranch = findBranch(state, rootLineage);
    if (!lineageBranch || !hasSnapshot(lineageBranch)) {
        return rootLineage;
    }
    // A rollback names the branch this tab held the root for, which without a
    // snapshot is one this tab had already given the root to. The list cannot
    // say which that is: a refused commit may have projected another tab's
    // unfinished fork into it.
    const heldBranch = rollbackRootOwnerId === undefined ? undefined : findBranch(state, rollbackRootOwnerId);
    if (heldBranch && !hasSnapshot(heldBranch)) {
        return heldBranch.branchId;
    }
    // The next switch from the lineage's branch would overwrite its snapshot, and
    // nothing stored proves the root is the listed active branch's, even when
    // that is a fork that never saved a snapshot of its own.
    return crypto.randomUUID();
}
