import { getHeads, hasHeads, type Doc } from '@automerge/automerge';

import { logger } from '#/infra/logger/appLogger';
import { valuesEqual } from '#/utils/structuralEquality';

import { DOC_PREFIX_ROOT } from '../models/CrdtDocumentTypes';
import { automergeRepository } from '../repositories/automergeRepository';
import { type CrdtPersistenceAuthority } from '../repositories/crdtPersistence/persistenceAuthorityModel';
import { branchStore, type BranchRecord, type BranchStoreState } from '../stores/branchStore';

import { getBranchBackingDocId } from './crdtBranching/getBranchBackingDocId';

type LoadedRootAuthority = Pick<CrdtPersistenceAuthority, 'rootLineage' | 'revision'>;

function findBranch(state: BranchStoreState, branchId: string): BranchRecord | undefined {
    return state.branches.find((branch) => branch.branchId === branchId);
}

/** A branch without a snapshot document has nothing the next switch could overwrite. */
function isSnapshotInRoot(branch: BranchRecord, root: Doc<unknown>): boolean {
    const snapshot = automergeRepository.getDoc(getBranchBackingDocId(branch));
    return !snapshot || hasHeads(root, getHeads(snapshot));
}

function chooseRootOwner(state: BranchStoreState, root: Doc<unknown>, authority: LoadedRootAuthority): string {
    const { rootLineage, revision } = authority;
    if (!findBranch(state, rootLineage)) {
        return rootLineage;
    }
    // At revision 0 no lineage was ever stored, so `rootLineage` is only the
    // decoder's default and the branch list is the better evidence.
    const candidates = revision > 0 ? [rootLineage, state.activeBranchId] : [state.activeBranchId, rootLineage];
    const owner = candidates.find((branchId) => {
        const branch = findBranch(state, branchId);
        return branch !== undefined && isSnapshotInRoot(branch, root);
    });
    return owner ?? crypto.randomUUID();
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

/**
 * Decide which branch the loaded root document belongs to and make that branch
 * active in memory. The root itself is never replaced. Returns its lineage.
 */
export function reconcileLoadedRootBranch(authority: LoadedRootAuthority): string {
    const state = branchStore.value;
    const root = automergeRepository.getDoc(DOC_PREFIX_ROOT);
    if (!state || !root || state.activeBranchId === authority.rootLineage) {
        return authority.rootLineage;
    }

    const ownerId = chooseRootOwner(state, root, authority);
    const next = assignRootToBranch(state, ownerId);
    if (!valuesEqual(state, next)) {
        logger.warn(
            `[CrdtDocument] The loaded project belongs to branch ${ownerId}, not the listed active branch ${state.activeBranchId}.`
        );
        branchStore.set(next);
    }
    return ownerId;
}
