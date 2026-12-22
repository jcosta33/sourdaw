import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { confirmUser, type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { projectStore } from '../../../stores/projectStore';
import { approvedBranchLoss } from '../helpers/approvedBranchLoss';

const NAMED_BRANCH_LIMIT = 5;

type ConfirmBranchLossOptions = {
    shouldContinue?: () => boolean;
};

function listBranchNames(names: string[]): string {
    const quoted = names.slice(0, NAMED_BRANCH_LIMIT).map((name) => `"${name}"`);
    const unnamed = names.length - quoted.length;
    if (unnamed > 0) {
        return `${quoted.join(', ')} and ${String(unnamed)} more`;
    }
    const last = quoted.pop() ?? '';
    if (quoted.length === 0) {
        return last;
    }
    return `${quoted.join(', ')} and ${last}`;
}

function describeBranchLoss({
    openBranchName,
    lost,
}: ReturnType<typeof getBranchesLostOnReplacement>): ConfirmUserOptions {
    const projectName = projectStore.value?.name ?? 'this project';
    const single = lost.length === 1;
    const count = single ? '1 branch' : `${String(lost.length)} branches`;
    const names = listBranchNames(lost.map(({ name }) => name));
    return {
        title: `Leave "${projectName}" and delete ${count}?`,
        message:
            `Sourdaw keeps only the open branch, "${openBranchName}", when you leave a project. ` +
            `${names} will be deleted. This can't be undone. ` +
            `To keep ${single ? 'it' : 'one'}, cancel, switch to it and use Export Project File.`,
        confirmLabel: single ? 'Delete Branch' : 'Delete Branches',
        cancelLabel: 'Cancel',
        variant: 'danger',
    };
}

/**
 * Ask before leaving the open project deletes its other branches; answers
 * `leave` at once when there are none. The choice is about the project and
 * branches the dialog named: another project opened meanwhile answers `stay`,
 * and a branch added meanwhile is asked about again.
 */
export async function confirmBranchLoss({ shouldContinue = () => true }: ConfirmBranchLossOptions = {}): Promise<
    'leave' | 'stay'
> {
    const loss = getBranchesLostOnReplacement();
    if (loss.lost.length === 0) {
        return 'leave';
    }
    if (!shouldContinue()) {
        return 'stay';
    }
    const projectKey = approvedBranchLoss.captureProjectKey();
    const leave = await confirmUser(describeBranchLoss(loss));
    if (!leave || !shouldContinue() || approvedBranchLoss.captureProjectKey() !== projectKey) {
        approvedBranchLoss.clear();
        return 'stay';
    }
    const askedAbout = new Set(loss.lost.map(({ branchId }) => branchId));
    if (getBranchesLostOnReplacement().lost.some(({ branchId }) => !askedAbout.has(branchId))) {
        return confirmBranchLoss({ shouldContinue });
    }
    approvedBranchLoss.approve(projectKey, askedAbout);
    return 'leave';
}
