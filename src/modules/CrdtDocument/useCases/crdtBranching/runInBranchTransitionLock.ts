import { notifyUser } from '#/utils/Notification/notifyUser';

import { BRANCH_TRANSITION_LOCK_NAME, withBranchStateLock } from '../../repositories/withBranchStateLock';

const BUSY_NOTICE_DELAY_MS = 2000;

/** This tab's one request for the transition lock, shared by every caller until the last leaves. */
type TransitionHold = { users: number; isGranted: boolean; granted: Promise<void>; release: () => void };

let currentHold: TransitionHold | null = null;

/** Request the lock now, settle `granted` with what came of it, and hold until `released`. */
async function holdTransitionLock(
    hold: TransitionHold,
    granted: PromiseWithResolvers<void>,
    released: Promise<void>
): Promise<void> {
    const busyNotice = setTimeout(() => {
        notifyUser('The project is busy in another tab. This tab will continue when it finishes.', 'info');
    }, BUSY_NOTICE_DELAY_MS);

    try {
        const outcome = await withBranchStateLock({
            name: BRANCH_TRANSITION_LOCK_NAME,
            run: async () => {
                clearTimeout(busyNotice);
                hold.isGranted = true;
                granted.resolve();
                await released;
            },
        });
        if (outcome.status === 'lock-unavailable') {
            // Nothing can be sequenced without a lock manager, so callers go ahead.
            clearTimeout(busyNotice);
            granted.resolve();
        }
    } catch (error) {
        clearTimeout(busyNotice);
        granted.reject(error);
    } finally {
        hold.isGranted = false;
    }
}

function requestTransitionLock(): TransitionHold {
    const granted = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const hold: TransitionHold = { users: 0, isGranted: false, granted: granted.promise, release: released.resolve };
    void holdTransitionLock(hold, granted, released.promise);
    return hold;
}

/** Whether this tab currently holds the exclusive branch transition lock. */
export function hasActiveBranchTransitionHold(): boolean {
    return currentHold !== null && currentHold.isGranted;
}

/**
 * Retain this tab's active exclusive transition hold while `operation` runs,
 * so the lock is not released before a re-entrant persistence operation settles.
 * When no exclusive hold is granted, runs `operation` immediately.
 */
export async function retainActiveBranchTransitionHold<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const hold = currentHold;
    if (hold === null || !hold.isGranted) {
        return operation();
    }
    hold.users += 1;
    try {
        return await operation();
    } finally {
        hold.users -= 1;
        if (hold.users === 0) {
            hold.isGranted = false;
            currentHold = null;
            hold.release();
        }
    }
}

/**
 * Run `operation` while holding a shared lock on the branch transition name,
 * so ordinary saves wait for another tab's in-flight switch or fork without
 * blocking each other. Re-enters immediately if this tab already holds exclusive.
 */
export async function runWithBranchPersistenceLock<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    if (hasActiveBranchTransitionHold()) {
        return retainActiveBranchTransitionHold(operation);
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

/**
 * Run `operation` while this tab holds the origin-wide branch transition lock.
 *
 * A caller joins the request or hold its own tab already has, so it never waits
 * on itself. Callers of one tab are therefore not excluded from each other.
 */
export async function runInBranchTransitionLock<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
    const hold = currentHold ?? requestTransitionLock();
    currentHold = hold;
    hold.users += 1;
    try {
        await hold.granted;
        return await operation();
    } finally {
        hold.users -= 1;
        if (hold.users === 0) {
            hold.isGranted = false;
            currentHold = null;
            hold.release();
        }
    }
}
