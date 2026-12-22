import { DEFAULT_CRDT_ROOT_LINEAGE } from '../models/CrdtRootLineage';
import { drumPreviewBranchNote } from '../models/drumPreviewBranchNote';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { branchStore, MAIN_BRANCH_ID } from '../stores/branchStore';

import { heldRootLineage } from './heldRootLineage';

type BranchesLostOnReplacement = {
    lost: { branchId: string; name: string }[];
};

/**
 * The branch whose content the root holds, or `null` when that cannot be told.
 *
 * Every load resets the held lineage to the default before it adopts a stored
 * one, and a withdrawn or failed load leaves it there. The default is therefore
 * believed only while the list shows Main open too.
 */
function findSurvivingBranchId(visibleActiveBranchId: string): string | null {
    const held = heldRootLineage();
    if (held !== DEFAULT_CRDT_ROOT_LINEAGE) {
        return held;
    }
    if (visibleActiveBranchId === MAIN_BRANCH_ID) {
        return held;
    }
    return null;
}

/**
 * The branches a project replacement would delete: every one but the branch the
 * root holds. Stored branches belong to the one open project, so none of them
 * outlives it.
 */
export function getBranchesLostOnReplacement(): BranchesLostOnReplacement {
    const visible = branchStore.value;
    if (!visible) {
        return { lost: [] };
    }

    // A collaboration session shows its own list. A replacement leaves it first,
    // which puts the user's pre-session list back.
    const backup = branchStateAuthority.readOwnSessionBackup();
    const visibleIds = new Set(visible.branches.map(({ branchId }) => branchId));
    const heldAside = backup?.branches.filter(({ branchId }) => !visibleIds.has(branchId)) ?? [];
    const survivingBranchId = findSurvivingBranchId(visible.activeBranchId);

    const lost = visible.branches
        .concat(heldAside)
        .filter(({ branchId }) => branchId !== survivingBranchId)
        .filter(({ note }) => !drumPreviewBranchNote.marksPreview(note))
        .map(({ branchId, name }) => ({ branchId, name }));

    return { lost };
}
