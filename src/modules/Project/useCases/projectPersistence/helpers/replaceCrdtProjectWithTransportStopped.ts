import { resetAudioGraph } from '#/modules/AudioEngine/useCases';
import { type resetCrdtProject } from '#/modules/CrdtDocument/useCases';
import { settleProjectSwitchPluginTeardown, unloadPluginsBeforeProjectSwitch } from '#/modules/PluginHost/useCases';
import { countSettledTakes, isTransportIdle, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { confirmBranchLoss } from '../saveProject/confirmBranchLoss';
import { saveProject } from '../saveProject/saveProject';

import { approvedBranchLoss } from './approvedBranchLoss';
import { commitProjectAuthority } from './committedProjectAuthority';
import { retainedProjectTransition } from './retainedProjectTransition';
import { unsavedClosedTakes } from './unsavedClosedTakes';

export type CrdtProjectReplacementAttempt = (
    onAuthorityReplaced: () => void,
    isQuietAtSwitch: () => boolean
) => ReturnType<typeof resetCrdtProject>;

export type SettledProjectReset =
    | Exclude<Awaited<ReturnType<typeof resetCrdtProject>>, { status: 'transport-active' }>
    | { status: 'refused'; reason: 'superseded' | 'declined' };

function branchLossRefusal(shouldContinue: () => boolean): SettledProjectReset {
    return { status: 'refused', reason: shouldContinue() ? 'declined' : 'superseded' };
}

/** The replacement branch of the reset contract, derived from its callable shape. */
export type ReplacedProject = Extract<SettledProjectReset, { status: 'replaced' }>;

/**
 * What a replacement owes the project it leaves.
 *
 * `save-closed-takes` is the default: opening something else must not lose a
 * take that closed meanwhile. `discard` is for a replacement that exists to
 * throw the outgoing project's unsaved state away (Don't Save): saving there
 * would persist every edit the user chose to drop, so a closed take is
 * acknowledged unsaved and the user is not told it was lost.
 */
export type OutgoingProjectDisposition = 'save-closed-takes' | 'discard';

const takeDiscardedNotice = 'Recording discarded — the take could not be saved to the project you are leaving.';

type ReplaceCrdtProjectWithTransportStoppedInput = {
    replaceProject: CrdtProjectReplacementAttempt;
    onAuthorityReplaced: () => void;
    shouldContinue: () => boolean;
    outgoingProject?: OutgoingProjectDisposition;
    /** `reload-open-project` is the start-up folder load, which leaves no project to ask about. */
    branchLoss?: 'confirm' | 'reload-open-project';
};

/**
 * Replace the active CRDT project durably, stopping transport whenever the
 * switch finds it rolling, saving the outgoing project whenever a take closed
 * into it that has not been saved yet, and asking before it deletes a branch
 * the user has not approved losing.
 */
export async function replaceCrdtProjectWithTransportStopped({
    replaceProject,
    onAuthorityReplaced,
    shouldContinue,
    outgoingProject = 'save-closed-takes',
    branchLoss = 'confirm',
}: ReplaceCrdtProjectWithTransportStoppedInput): Promise<SettledProjectReset> {
    // The settled-take count before this replacement's latest save: the takes up
    // to it are saved, or reported if that save failed, so they never hold the
    // switch again.
    const state = { attemptedThrough: 0, takeUnsaved: false };

    function owesClosedTake(): boolean {
        return unsavedClosedTakes.hasUnsaved() && countSettledTakes() > state.attemptedThrough;
    }

    function owesBranchApproval(): boolean {
        return branchLoss === 'confirm' && !approvedBranchLoss.coversLoss();
    }

    function isQuietAtSwitch(): boolean {
        return shouldContinue() && isTransportIdle() && !owesClosedTake() && !owesBranchApproval();
    }

    function replaceAuthority(): void {
        approvedBranchLoss.clear();
        unsavedClosedTakes.acknowledgeAll();
        commitProjectAuthority();
        retainedProjectTransition.commitAuthority();
        // The outgoing project's carries end here, in the switch's own turn:
        // persisted instance ids return with the incoming project.
        settleProjectSwitchPluginTeardown('switched');
        onAuthorityReplaced();
    }

    async function settleClosedTakes(): Promise<void> {
        if (!owesClosedTake() || !isTransportIdle()) {
            return;
        }
        if (outgoingProject === 'discard') {
            unsavedClosedTakes.acknowledgeAll();
            return;
        }
        state.attemptedThrough = countSettledTakes();
        state.takeUnsaved = !(await saveProject({ outgoingProject: { shouldContinue } }));
    }

    // Asks only when an approval is owed, so a replacement with nothing to lose
    // starts its reset without another turn of the event loop.
    async function attemptFirstSwitch(): Promise<Awaited<ReturnType<typeof resetCrdtProject>> | SettledProjectReset> {
        if (owesBranchApproval() && (await confirmBranchLoss({ shouldContinue })) === 'stay') {
            return branchLossRefusal(shouldContinue);
        }
        return replaceProject(replaceAuthority, isQuietAtSwitch);
    }

    await settleClosedTakes();
    if (!shouldContinue()) {
        return { status: 'refused', reason: 'superseded' };
    }
    let reset = await attemptFirstSwitch();
    while (reset.status === 'transport-active') {
        // The replacement also refuses when the caller gave up during its awaits,
        // and then there is nothing to stop: the user stays in the open project.
        if (!shouldContinue()) {
            return { status: 'refused', reason: 'superseded' };
        }
        // A branch that appeared since the approval refuses the switch too, and
        // is asked about before anything is stopped.
        if (owesBranchApproval() && (await confirmBranchLoss({ shouldContinue })) === 'stay') {
            return branchLossRefusal(shouldContinue);
        }
        await stopPlayback();
        if (!shouldContinue()) {
            return { status: 'refused', reason: 'superseded' };
        }
        await settleClosedTakes();
        retainedProjectTransition.runWithoutOutgoingEditTracking(resetAudioGraph);
        await unloadPluginsBeforeProjectSwitch();
        if (!shouldContinue()) {
            return { status: 'refused', reason: 'superseded' };
        }
        reset = await replaceProject(replaceAuthority, isQuietAtSwitch);
    }
    if (reset.status === 'replaced' && state.takeUnsaved) {
        notifyUser(takeDiscardedNotice, 'warning');
    }
    return reset;
}
