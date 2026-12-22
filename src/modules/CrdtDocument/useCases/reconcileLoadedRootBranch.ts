import { logger } from '#/infra/logger/appLogger';
import { valuesEqual } from '#/utils/structuralEquality';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { branchStateAuthority } from '../repositories/branchStateAuthority';
import { branchStore, type BranchRecord, type BranchStoreState } from '../stores/branchStore';

import { getBranchBackingDocId } from './crdtBranching/getBranchBackingDocId';

function findBranch(state: BranchStoreState, branchId: string): BranchRecord | undefined {
    return state.branches.find((branch) => branch.branchId === branchId);
}

/** A branch without a snapshot document has nothing the next switch could overwrite. */
function hasSnapshot(branch: BranchRecord): boolean {
    return automergeRepository.getDoc(getBranchBackingDocId(branch)) !== undefined;
}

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
    if (findBranch(state, ownerId)) {
        return { branches, activeBranchId: ownerId };
    }
    return { branches: [...branches, createRecoveredBranch(ownerId)], activeBranchId: ownerId };
}

/** The list that disagrees with the stored lineage about the loaded root, or `null`. */
function findDisagreeingList(rootLineage: string): BranchStoreState | null {
    const state = branchStore.value;
    if (!state || !automergeRepository.getDoc(DOC_PREFIX_ROOT) || state.activeBranchId === rootLineage) {
        return null;
    }
    return state;
}

/**
 * A disagreement another tab's switch could be in the middle of. While another
 * instance owns the list no switch can run, so there is nothing to wait for.
 */
export function isRootOwnerDisputed(rootLineage: string): boolean {
    return findDisagreeingList(rootLineage) !== null && !branchStateAuthority.isListOwnedElsewhere();
}

/**
 * The branch the loaded root belongs to, or `null` when the branch list already
 * agrees with the stored lineage. Changes nothing.
 */
export function decideLoadedRootOwner(rootLineage: string): string | null {
    const state = findDisagreeingList(rootLineage);
    if (!state) {
        return null;
    }
    if (branchStateAuthority.isListOwnedElsewhere()) {
        // Switches are refused, so no snapshot can be overwritten and nothing is stored.
        return rootLineage;
    }

    const lineageBranch = findBranch(state, rootLineage);
    if (!lineageBranch || !hasSnapshot(lineageBranch)) {
        return rootLineage;
    }
    const activeBranch = findBranch(state, state.activeBranchId);
    if (activeBranch && !hasSnapshot(activeBranch)) {
        return activeBranch.branchId;
    }
    // Both branches hold a snapshot the next switch would overwrite, and nothing
    // stored proves which of them the root continues.
    return crypto.randomUUID();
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
