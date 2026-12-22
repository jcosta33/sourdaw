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
 * A disagreement worth waiting out under the transition lock. While another
 * instance's session or a pending reset holds the list, or the list cannot be
 * read, this tab's switches are refused and its load names the owner in memory
 * without storing it, so it does not wait, although a session's owner can
 * still switch.
 */
export function isRootOwnerDisputed(rootLineage: string): boolean {
    return findDisagreeingList(rootLineage) !== null && !branchStateAuthority.isListOwnedElsewhere();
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

/**
 * Store the list in memory, against the revision its root's owner was decided on,
 * so a later projection of the durable list keeps that owner. `false` when
 * nothing was stored: the refusal may have projected the durable list over memory.
 */
export async function storeLoadedRootList(decidedRevision: number): Promise<boolean> {
    const state = branchStore.value;
    if (!state || branchStateAuthority.isListOwnedElsewhere()) {
        return false;
    }

    const committed = await branchStateAuthority.commit({ expectedRevision: decidedRevision, next: state });
    if (committed.status === 'refused') {
        logger.warn(
            `[CrdtDocument] Could not store the list naming the loaded root branch (${committed.reason}); ` +
                'the next load will.'
        );
        return false;
    }
    return true;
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
