import { beforeEach, describe, expect, it } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { BRANCH_TRANSITION_LOCK_NAME, withBranchStateLock } from '../../../repositories/withBranchStateLock';
import { branchTransitionHold } from '../branchTransitionHold';
import { runInBranchTransitionLock } from '../runInBranchTransitionLock';

describe('branchTransitionHold.retainActiveHold', () => {
    let manager: ReturnType<typeof createControlledLockManager>;

    beforeEach(() => {
        manager = createControlledLockManager();
        injectDependencies(withBranchStateLock, {
            resolveLockManager: () => manager.locks,
        });
    });

    it('keeps the exclusive lock held until a re-entrant operation settles', async () => {
        const releaseInner = Promise.withResolvers<void>();
        let innerPromise: Promise<string> | null = null;
        let outerDone = false;

        const outer = runInBranchTransitionLock(async () => {
            expect(branchTransitionHold.hasActiveHold()).toBe(true);
            innerPromise = branchTransitionHold.retainActiveHold(async () => {
                await releaseInner.promise;
                return 'persisted';
            });
            outerDone = true;
        });

        await outer;
        expect(outerDone).toBe(true);
        expect(branchTransitionHold.hasActiveHold()).toBe(true);

        let waiterEntered = false;
        const waiter = manager.locks.request(BRANCH_TRANSITION_LOCK_NAME, { mode: 'shared' }, () => {
            waiterEntered = true;
        });
        await new Promise((resolve) => setImmediate(resolve));
        expect(waiterEntered).toBe(false);

        releaseInner.resolve();
        await expect(innerPromise).resolves.toBe('persisted');
        await waiter;
        expect(waiterEntered).toBe(true);
        expect(branchTransitionHold.hasActiveHold()).toBe(false);
    });

    it('runs immediately when no exclusive hold is granted', async () => {
        expect(branchTransitionHold.hasActiveHold()).toBe(false);
        const result = await branchTransitionHold.retainActiveHold(() => Promise.resolve('direct'));
        expect(result).toBe('direct');
    });
});
