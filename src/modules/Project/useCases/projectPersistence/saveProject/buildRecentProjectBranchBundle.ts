import { branchStore } from '#/modules/CrdtDocument/stores';
import { exportSdawFile } from '#/modules/CrdtDocument/useCases';

import {
    MAX_RECENT_PROJECT_BRANCHES_BYTES,
    RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
    type StoredRecentProjectBranchesV1,
} from '../../../models/RecentProjectBranches';

type BuildRecentProjectBranchBundleInput = {
    projectId: string;
    updatedAt: number;
    assertSnapshotContinuation: () => void;
};

export async function buildRecentProjectBranchBundle({
    projectId,
    updatedAt,
    assertSnapshotContinuation,
}: BuildRecentProjectBranchBundleInput): Promise<StoredRecentProjectBranchesV1 | null> {
    const branchState = branchStore.value;
    if (branchState === null || (branchState.branches.length <= 1 && branchState.activeBranchId === 'main')) {
        return null;
    }

    const sdaw = new Uint8Array(await exportSdawFile().arrayBuffer());
    assertSnapshotContinuation();
    if (sdaw.byteLength === 0 || sdaw.byteLength > MAX_RECENT_PROJECT_BRANCHES_BYTES) {
        throw new Error('[saveProject] Multi-branch project snapshot exceeds maximum browser storage size');
    }

    return {
        formatVersion: RECENT_PROJECT_BRANCHES_FORMAT_VERSION,
        projectId,
        updatedAt,
        sdaw,
        branchState,
    };
}
