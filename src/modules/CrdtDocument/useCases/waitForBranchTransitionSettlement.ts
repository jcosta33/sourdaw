import { branchTransitionHold } from './crdtBranching/branchTransitionHold';

/**
 * Wait for this tab's branch transition hold to be released, or `null` when no transition is in
 * flight. A waiter must recheck after settling: another transition may start before it resumes.
 */
export function waitForBranchTransitionSettlement(): Promise<void> | null {
    return branchTransitionHold.whenSettled();
}
