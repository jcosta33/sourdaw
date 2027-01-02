import { branchStore } from '#/modules/CrdtDocument/stores';
import { captureProjectIdentity, getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../stores/projectStore';
import { isOpenProjectKey } from '../../recentProjects/isOpenProjectKey';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';
import { approvedBranchLoss } from '../helpers/approvedBranchLoss';
import { type OutgoingProjectDisposition } from '../helpers/resetCrdtProjectWithTransportStopped';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';

import { confirmBranchLoss } from './confirmBranchLoss';
import { saveProject } from './saveProject';

/** What a project-replacing route does next: replace with this disposition, or stay. */
type PreReplacementDisposition = OutgoingProjectDisposition | 'stay';

type SaveProjectBeforeReplacementOptions = {
    shouldContinue?: () => boolean;
    targetRecentKey?: string;
    targetRecentProjectId?: string;
    /**
     * True when the route already asked about leaving the open project's branches before calling
     * this pre-save. A branch added since is still asked about before the reset switches.
     */
    branchLossAlreadyApproved?: boolean;
};

/**
 * Whether the user is in a project they could choose to leave. A load in flight
 * has not settled which project is open, and after a failed load the store
 * still names a project whose session is gone; discarding there would replace
 * the copy a reload restores.
 */
function hasLeavableProject(): boolean {
    const project = projectStore.value;
    return project !== null && !project.loading && projectLoadFailureStore.value === null;
}

function defaultShouldContinue(): boolean {
    return true;
}

/**
 * Ask whether to leave a project with changes that could not be saved, as
 * every DAW does when a save before closing fails: Don't Save drops them and
 * Cancel stays. A choice made about one project never applies to another, so a
 * project switch, load or load failure while the dialog is open (the native
 * menu can start one) answers `stay`.
 */
async function confirmLeavingUnsavedProject(
    shouldContinue: () => boolean = defaultShouldContinue
): Promise<PreReplacementDisposition> {
    if (!shouldContinue()) {
        return 'stay';
    }
    const project = projectStore.value;
    const projectIdentity = captureProjectIdentity();
    const projectName = project?.name ?? 'this project';
    const leave = await confirmUser({
        title: `Leave “${projectName}” without saving?`,
        fate: { removes: { what: 'Your unsaved changes' }, undo: 'Not possible' },
        confirmLabel: 'Don’t save',
        cancelLabel: 'Cancel',
        variant: 'danger',
    });
    if (!leave || !shouldContinue()) {
        return 'stay';
    }
    const stillSameProject =
        hasLeavableProject() &&
        projectStore.value?.createdAt === project?.createdAt &&
        captureProjectIdentity() === projectIdentity;
    return stillSameProject ? 'discard' : 'stay';
}

/**
 * Run the pre-switch save a project-replacing route owes the open project, and
 * decide what the replacement owes it.
 *
 * A clean save persists every branch to Recent (and any bound project folder)
 * and records those branches in `approvedBranchLoss`, so the switch does not
 * ask about losing them unless a late branch is forked afterward.
 *
 * A save that keeps the project clean answers `save-closed-takes`, the
 * replacement's default. A failed save, one that resolved while the project is
 * still dirty (#3694), or a `createdAt` collision where saving is skipped
 * cannot preserve branches or unsaved work, so the user is asked once before
 * leaving: if other branches exist, `confirmBranchLoss` asks with
 * `discardsUnsavedWork: true`; otherwise `confirmLeavingUnsavedProject` asks.
 * Don't Save answers `discard`, so the replacement neither saves the outgoing
 * project again nor reports a closed take as lost; Cancel answers `stay`, and
 * the project stays open. Without a project the user could leave (a load in
 * flight or failed), it answers `stay` without asking.
 */
function isCollidingDistinctRecent(
    targetRecentKey: string | undefined,
    targetRecentProjectId: string | undefined
): boolean {
    return (
        targetRecentKey !== undefined &&
        projectStore.value !== null &&
        getProjectSnapshotKey(projectStore.value.createdAt) === targetRecentKey &&
        !isOpenProjectKey(targetRecentKey, targetRecentProjectId)
    );
}

async function settleCollidingRecentProject(
    branchLossAlreadyApproved: boolean,
    shouldContinue: (() => boolean) | undefined
): Promise<PreReplacementDisposition> {
    if ((shouldContinue && !shouldContinue()) || !hasLeavableProject()) {
        return 'stay';
    }
    if (!branchLossAlreadyApproved && getBranchesLostOnReplacement().lost.length > 0) {
        const answer = await confirmBranchLoss({ shouldContinue, discardsUnsavedWork: true });
        return answer === 'leave' && hasLeavableProject() ? 'discard' : 'stay';
    }
    if (projectStore.value?.dirty !== true && !unsavedClosedTakes.hasUnsaved()) {
        return 'discard';
    }
    return confirmLeavingUnsavedProject(shouldContinue);
}

function approveSavedBranches(): void {
    const savedBranchIds = new Set((branchStore.value?.branches ?? []).map(({ branchId }) => branchId));
    const savedLost = getBranchesLostOnReplacement().lost.filter(({ branchId }) => savedBranchIds.has(branchId));
    if (savedLost.length > 0) {
        approvedBranchLoss.approve(
            approvedBranchLoss.captureProjectKey(),
            new Set(savedLost.map(({ branchId }) => branchId))
        );
    }
}

async function confirmUnsavedOrBranchLoss(
    branchLossAlreadyApproved: boolean,
    shouldContinue: (() => boolean) | undefined
): Promise<PreReplacementDisposition> {
    if (!branchLossAlreadyApproved && getBranchesLostOnReplacement().lost.length > 0) {
        const answer = await confirmBranchLoss({ shouldContinue, discardsUnsavedWork: true });
        return answer === 'leave' && hasLeavableProject() ? 'discard' : 'stay';
    }
    return confirmLeavingUnsavedProject(shouldContinue);
}

export async function saveProjectBeforeReplacement({
    shouldContinue,
    targetRecentKey,
    targetRecentProjectId,
    branchLossAlreadyApproved = false,
}: SaveProjectBeforeReplacementOptions = {}): Promise<PreReplacementDisposition> {
    if (isCollidingDistinctRecent(targetRecentKey, targetRecentProjectId)) {
        return settleCollidingRecentProject(branchLossAlreadyApproved, shouldContinue);
    }

    const saved = await saveProject(shouldContinue ? { outgoingProject: { shouldContinue } } : undefined);
    if (shouldContinue && !shouldContinue()) {
        return 'stay';
    }
    if (saved && projectStore.value?.dirty !== true) {
        approveSavedBranches();
        return 'save-closed-takes';
    }
    if (!hasLeavableProject()) {
        return 'stay';
    }
    return confirmUnsavedOrBranchLoss(branchLossAlreadyApproved, shouldContinue);
}
