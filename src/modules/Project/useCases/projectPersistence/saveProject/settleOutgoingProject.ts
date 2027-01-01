import { confirmBranchLoss } from './confirmBranchLoss';
import { owesSaveBeforeReplacement } from './owesSaveBeforeReplacement';
import { saveProjectBeforeReplacement } from './saveProjectBeforeReplacement';

type SettleOutgoingProjectInput = {
    shouldContinue: () => boolean;
};

/**
 * Settle the open project before a chosen file or folder replaces it.
 *
 * Unsaved edits since the last save would be lost without a pre-save (audit
 * #568 F3). A failed save, or one that resolved with the project still dirty (a
 * plugin capture rejected before commit), asks whether to leave without saving.
 * A project that owes no save (none open, still loading, or failed to load) is
 * still asked about its other branches.
 *
 * Every answer is truthy, `'stay'` included, so only an explicit comparison can
 * honor Cancel in either leave dialog.
 */
export async function settleOutgoingProject({
    shouldContinue,
}: SettleOutgoingProjectInput): Promise<Awaited<ReturnType<typeof saveProjectBeforeReplacement>>> {
    if (owesSaveBeforeReplacement()) {
        return saveProjectBeforeReplacement({ shouldContinue });
    }
    if ((await confirmBranchLoss({ shouldContinue })) === 'stay') {
        return 'stay';
    }
    return 'save-closed-takes';
}
