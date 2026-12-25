import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { confirmUser, type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { projectStore } from '../../../stores/projectStore';
import { approvedBranchLoss } from '../helpers/approvedBranchLoss';

type ConfirmBranchLossOptions = {
    shouldContinue?: () => boolean;
    /** The route leaves without saving, so the open branch returns to the last save. */
    discardsUnsavedWork?: boolean;
};

function listBranchNames(names: string[]): string {
    const quoted = names.map((name) => `"${name}"`);
    const last = quoted.pop() ?? '';
    if (quoted.length === 0) {
        return last;
    }
    return `${quoted.join(', ')} and ${last}`;
}

function describeUnsavedWorkLoss(keptName: string): string {
    return (
        `Anything in "${keptName}" that isn't in the project's last save will be lost too, ` +
        'and that save may be from another branch. To keep it, cancel and save.'
    );
}

function describeBranchLoss(
    { lost, kept }: ReturnType<typeof getBranchesLostOnReplacement>,
    discardsUnsavedWork: boolean
): ConfirmUserOptions {
    const projectName = projectStore.value?.name ?? 'this project';
    const single = lost.length === 1;
    const count = single ? '1 branch' : `${String(lost.length)} branches`;
    const names = listBranchNames(lost.map(({ name }) => name));
    let message =
        `${names} will be deleted. This can't be undone. ` +
        `To keep ${single ? 'it' : 'one'}, cancel, switch to it and use Export Project File.`;
    if (discardsUnsavedWork && kept) {
        message = `${message} ${describeUnsavedWorkLoss(kept.name)}`;
    }
    return {
        title: `Leave "${projectName}" and delete ${count}?`,
        message,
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
export async function confirmBranchLoss({
    shouldContinue = () => true,
    discardsUnsavedWork = false,
}: ConfirmBranchLossOptions = {}): Promise<'leave' | 'stay'> {
    const loss = getBranchesLostOnReplacement();
    if (loss.lost.length === 0) {
        return 'leave';
    }
    if (!shouldContinue()) {
        return 'stay';
    }
    const projectKey = approvedBranchLoss.captureProjectKey();
    const leave = await confirmUser(describeBranchLoss(loss, discardsUnsavedWork));
    if (!leave || !shouldContinue() || approvedBranchLoss.captureProjectKey() !== projectKey) {
        approvedBranchLoss.clear();
        return 'stay';
    }
    const askedAbout = new Set(loss.lost.map(({ branchId }) => branchId));
    if (getBranchesLostOnReplacement().lost.some(({ branchId }) => !askedAbout.has(branchId))) {
        return confirmBranchLoss({ shouldContinue, discardsUnsavedWork });
    }
    approvedBranchLoss.approve(projectKey, askedAbout);
    return 'leave';
}
