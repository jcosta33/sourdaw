import { notifyUser } from '#/utils/Notification/notifyUser';

import { BRANCH_TRANSITION_LOCK_NAME, withBranchStateLock } from '../../repositories/withBranchStateLock';

const BUSY_NOTICE_DELAY_MS = 2000;

/** This tab's one request for the transition lock, shared by every caller until the last leaves. */
type TransitionHold = { users: number; isGranted: boolean; granted: Promise<void>; release: () => void };

let currentHold: TransitionHold | null = null;
const settlementWaiters: Array<() => void> = [];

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

function releaseHoldUser(hold: TransitionHold): void {
    hold.users -= 1;
    if (hold.users === 0) {
        hold.isGranted = false;
        currentHold = null;
        hold.release();
        for (const resolve of settlementWaiters.splice(0)) {
            resolve();
        }
    }
}

/** Shared state for this tab's origin-wide branch transition lock hold. */
export const branchTransitionHold = Object.freeze({
    /** Whether this tab currently holds the exclusive branch transition lock. */
    hasActiveHold(): boolean {
        return currentHold !== null && currentHold.isGranted;
    },

    /**
     * Settle once this tab's branch transition hold is released, or `null` when none is held.
     * A waiter must recheck after settling: another transition may start before it resumes.
     */
    whenSettled(): Promise<void> | null {
        if (currentHold === null) {
            return null;
        }
        return new Promise<void>((resolve) => {
            settlementWaiters.push(resolve);
        });
    },

    /**
     * Retain this tab's active exclusive transition hold while `operation` runs,
     * so the lock is not released before a re-entrant persistence operation settles.
     * When no exclusive hold is granted, runs `operation` immediately.
     */
    async retainActiveHold<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
        const hold = currentHold;
        if (hold === null || !hold.isGranted) {
            return operation();
        }
        hold.users += 1;
        try {
            return await operation();
        } finally {
            releaseHoldUser(hold);
        }
    },

    /**
     * Run `operation` while this tab holds the origin-wide branch transition lock,
     * joining the request or hold this tab already owns.
     */
    async acquireExclusive<TResult>(operation: () => Promise<TResult>): Promise<TResult> {
        const hold = currentHold ?? requestTransitionLock();
        currentHold = hold;
        hold.users += 1;
        try {
            await hold.granted;
            return await operation();
        } finally {
            releaseHoldUser(hold);
        }
    },
});
