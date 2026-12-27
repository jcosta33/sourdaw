import { branchTransitionHold } from './branchTransitionHold';

/**
 * Run `operation` while this tab holds the origin-wide branch transition lock.
 *
 * A caller joins the request or hold its own tab already has, so it never waits
 * on itself. Callers of one tab are therefore not excluded from each other.
 */
export function runInBranchTransitionLock<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    return branchTransitionHold.acquireExclusive(operation);
}
