import { type DocumentBundle } from '../models/CrdtDocumentTypes';
import { parseCrdtRootLineage } from '../models/CrdtRootLineage';
import {
    createDefaultBranchStoreState,
    MAIN_BRANCH_DOC_ID,
    MAIN_BRANCH_ID,
    type BranchRecord,
    type BranchStoreState,
} from '../stores/branchStore';

import { getBranchBackingDocId } from './crdtBranching/getBranchBackingDocId';
import { DOC_PREFIX_ROOT } from './crdtDocumentTypes';

type ReconcileExternalBranchStateInput = {
    bundle: DocumentBundle;
    folderBranchState: BranchStoreState | null;
    sameProjectStoredBranchState: BranchStoreState | null;
};

function validateCandidateBranches(
    bundle: DocumentBundle,
    candidate: BranchStoreState,
    allowActiveWithoutBackingDoc: boolean
): BranchStoreState {
    const keptBranches = candidate.branches.filter((branch) => {
        if (branch.branchId === MAIN_BRANCH_ID) {
            return candidate.activeBranchId === MAIN_BRANCH_ID || bundle.has(MAIN_BRANCH_DOC_ID);
        }
        return (
            (allowActiveWithoutBackingDoc && branch.branchId === candidate.activeBranchId) ||
            bundle.has(getBranchBackingDocId(branch))
        );
    });

    if (!keptBranches.some((branch) => branch.branchId === MAIN_BRANCH_ID)) {
        return createDefaultBranchStoreState();
    }

    const activeBranchId = keptBranches.some((branch) => branch.branchId === candidate.activeBranchId)
        ? candidate.activeBranchId
        : MAIN_BRANCH_ID;

    return {
        branches: keptBranches,
        activeBranchId,
    };
}

/**
 * Reconcile an external bundle's branch list against folder metadata or
 * same-project stored state, then surface any unlisted `branch_*` documents.
 */
export function reconcileExternalBranchState({
    bundle,
    folderBranchState,
    sameProjectStoredBranchState,
}: ReconcileExternalBranchStateInput): BranchStoreState {
    let base: BranchStoreState;
    if (folderBranchState !== null) {
        base = validateCandidateBranches(bundle, folderBranchState, true);
    } else if (sameProjectStoredBranchState !== null) {
        base = validateCandidateBranches(bundle, sameProjectStoredBranchState, false);
    } else {
        base = createDefaultBranchStoreState();
    }

    const activeBranchId = base.activeBranchId;
    const branches: BranchRecord[] = base.branches.map((branch) => {
        if (branch.branchId !== activeBranchId && branch.rootDocId === DOC_PREFIX_ROOT) {
            return { ...branch, rootDocId: getBranchBackingDocId(branch) };
        }
        return branch;
    });

    const coveredDocIds = new Set(branches.map(getBranchBackingDocId));
    const knownBranchIds = new Set(branches.map((branch) => branch.branchId));
    let recoveredCount = 0;

    for (const docId of [...bundle.keys()].sort()) {
        if (!docId.startsWith('branch_') || coveredDocIds.has(docId)) {
            continue;
        }
        const branchId = parseCrdtRootLineage(docId.slice('branch_'.length));
        if (!branchId || knownBranchIds.has(branchId)) {
            continue;
        }
        branches.push({
            branchId,
            name: recoveredCount === 0 ? 'Recovered branch' : `Recovered branch ${recoveredCount + 1}`,
            rootDocId: docId,
            sourceBranchId: null,
            createdAt: Date.now(),
            createdFromHeads: [],
            note: '',
        });
        coveredDocIds.add(docId);
        knownBranchIds.add(branchId);
        recoveredCount += 1;
    }

    return {
        branches,
        activeBranchId,
    };
}
