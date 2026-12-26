import { logger } from '#/infra/logger/appLogger';
import { valuesEqual } from '#/utils/structuralEquality';

import { DOC_PREFIX_ROOT } from '../../models/CrdtDocumentTypes';
import { branchStore, type BranchRecord, type BranchStoreState } from '../../stores/branchStore';
import { getBranchBackingDocId } from '../crdtBranching/getBranchBackingDocId';

function createRecoveredBranch(branchId: string): BranchRecord {
    return {
        branchId,
        name: 'Recovered branch',
        rootDocId: `branch_${branchId}`,
        sourceBranchId: null,
        createdAt: Date.now(),
        createdFromHeads: [],
        note: '',
    };
}

/** Only the owner may stay backed by the root slot; any other record keeps its own snapshot. */
function assignRootToBranch(state: BranchStoreState, ownerId: string): BranchStoreState {
    const branches = state.branches.map((branch) => {
        if (branch.branchId === ownerId || branch.rootDocId !== DOC_PREFIX_ROOT) {
            return branch;
        }
        return { ...branch, rootDocId: getBranchBackingDocId(branch) };
    });
    if (state.branches.some((branch) => branch.branchId === ownerId)) {
        return { branches, activeBranchId: ownerId };
    }
    return { branches: [...branches, createRecoveredBranch(ownerId)], activeBranchId: ownerId };
}

/** Make the root's owner active in memory, listing it as recovered when unlisted. */
export function applyLoadedRootOwner(ownerId: string): void {
    const state = branchStore.value;
    if (!state) {
        return;
    }

    logger.warn(
        `[CrdtDocument] The stored root and the branch list disagreed; the loaded project is branch ${ownerId}.`
    );
    const next = assignRootToBranch(state, ownerId);
    if (!valuesEqual(state, next)) {
        branchStore.set(next);
    }
}
