import { captureProjectRootIdentity, getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';

import { projectStore } from '../../../stores/projectStore';

type Approval = { projectKey: string; branchIds: ReadonlySet<string> };

/** The branches the user agreed to delete when leaving one project. */
let approval: Approval | null = null;

/**
 * Which project is open. The root document's identity, not the whole document
 * set's: a branch a peer adds, or a collaboration session left on the way out,
 * changes the set without changing the project the user was asked about.
 */
function captureProjectKey(): string {
    return JSON.stringify([projectStore.value?.createdAt, captureProjectRootIdentity()]);
}

export const approvedBranchLoss = {
    captureProjectKey,
    approve: (projectKey: string, branchIds: ReadonlySet<string>): void => {
        approval = { projectKey, branchIds };
    },
    clear: (): void => {
        approval = null;
    },
    /** True when a replacement now would delete no branch the user has not agreed to. */
    coversLoss: (): boolean => {
        const { lost } = getBranchesLostOnReplacement();
        if (lost.length === 0) {
            return true;
        }
        if (approval === null || approval.projectKey !== captureProjectKey()) {
            return false;
        }
        const { branchIds } = approval;
        return lost.every(({ branchId }) => branchIds.has(branchId));
    },
};
