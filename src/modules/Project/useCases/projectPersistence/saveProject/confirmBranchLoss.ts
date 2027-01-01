import { getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { confirmUser, type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { projectStore } from '../../../stores/projectStore';
import { approvedBranchLoss } from '../helpers/approvedBranchLoss';

type ConfirmBranchLossOptions = {
    shouldContinue?: () => boolean;
    /** The route leaves without saving, so the open branch returns to the last save. */
    discardsUnsavedWork?: boolean;
};

function describeUnsavedWorkLoss(keptName: string): { what: string; detail: string } {
    return {
        what: `Unsaved work in “${keptName}”`,
        detail: 'Anything not in the project’s last save, which may be from another branch. To keep it, cancel and save',
    };
}

function describeBranchLoss(
    { lost, kept }: ReturnType<typeof getBranchesLostOnReplacement>,
    discardsUnsavedWork: boolean
): ConfirmUserOptions {
    const projectName = projectStore.value?.name ?? 'this project';
    const single = lost.length === 1;
    const count = single ? '1 branch' : `${String(lost.length)} branches`;
    const howToKeep = single
        ? 'To keep it, switch to it and export its project file first'
        : 'To keep them, switch to each and export its project file first';
    return {
        title: `Leave “${projectName}” and delete ${count}?`,
        fate: {
            removes: {
                names: lost.map(({ branchId, name }) => ({ id: branchId, name: `“${name}”` })),
                detail: howToKeep,
            },
            alsoRemoves: discardsUnsavedWork && kept ? describeUnsavedWorkLoss(kept.name) : undefined,
            undo: 'Not possible',
        },
        confirmLabel: single ? 'Delete branch' : 'Delete branches',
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
