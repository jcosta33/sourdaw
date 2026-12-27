import { BRANCH_TRANSITION_LOCK_NAME, withBranchStateLock } from '../../repositories/withBranchStateLock';

import { branchTransitionHold } from './branchTransitionHold';

/**
 * Run `operation` while holding a shared lock on the branch transition name,
 * so ordinary saves wait for another tab's in-flight switch or fork without
 * blocking each other. Re-enters immediately if this tab already holds exclusive.
 */
export async function runWithBranchPersistenceLock<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    if (branchTransitionHold.hasActiveHold()) {
        return branchTransitionHold.retainActiveHold(operation);
    }
    const outcome = await withBranchStateLock({
        name: BRANCH_TRANSITION_LOCK_NAME,
        mode: 'shared',
        run: () => operation(),
    });
    if (outcome.status === 'lock-unavailable') {
        return operation();
    }
    return outcome.value;
}
