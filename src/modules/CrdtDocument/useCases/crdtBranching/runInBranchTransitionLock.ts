import { notifyUser } from '#/utils/Notification/notifyUser';

import { BRANCH_TRANSITION_LOCK_NAME, withBranchStateLock } from '../../repositories/withBranchStateLock';

const BUSY_NOTICE_DELAY_MS = 2000;

/** This tab's one request for the transition lock, shared by every caller until the last leaves. */
type TransitionHold = { users: number; granted: Promise<void>; release: () => void };

let currentHold: TransitionHold | null = null;

/** Request the lock now, settle `granted` with what came of it, and hold until `released`. */
async function holdTransitionLock(granted: PromiseWithResolvers<void>, released: Promise<void>): Promise<void> {
    const busyNotice = setTimeout(() => {
        notifyUser('The project is busy in another tab. This tab will continue when it finishes.', 'info');
    }, BUSY_NOTICE_DELAY_MS);

    try {
        const outcome = await withBranchStateLock({
            name: BRANCH_TRANSITION_LOCK_NAME,
            run: async () => {
                clearTimeout(busyNotice);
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
    }
}

function requestTransitionLock(): TransitionHold {
    const granted = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    void holdTransitionLock(granted, released.promise);
    return { users: 0, granted: granted.promise, release: released.resolve };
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
            currentHold = null;
            hold.release();
        }
    }
}
