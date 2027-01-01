import { describe, expect, it } from 'vitest';

import {
    cancelCrumbsProjectRetirementPending,
    isCrumbsProjectRetirementPending,
    markCrumbsProjectRetirementPending,
    readCrumbsProjectRetirementGeneration,
    releaseCrumbsProjectRetirementPending,
    waitForCrumbsProjectRetirementChange,
} from '../crumbsProjectRetirement';

describe('crumbsProjectRetirement', () => {
    it('advances the generation on every mark, including a repeat, and not on release', () => {
        const owner = Symbol('mark and release');
        const start = readCrumbsProjectRetirementGeneration();

        markCrumbsProjectRetirementPending(owner);
        const afterFirstMark = readCrumbsProjectRetirementGeneration();
        markCrumbsProjectRetirementPending(owner);
        const afterRepeatMark = readCrumbsProjectRetirementGeneration();
        releaseCrumbsProjectRetirementPending(owner);
        const afterRelease = readCrumbsProjectRetirementGeneration();

        expect(afterFirstMark - start).toBe(1);
        expect(afterRepeatMark - afterFirstMark).toBe(1);
        expect(afterRelease - afterRepeatMark).toBe(0);
        expect(isCrumbsProjectRetirementPending()).toBe(false);
    });

    it('ignores cancellation of an owner that is not pending', () => {
        const owner = Symbol('absent');
        const start = readCrumbsProjectRetirementGeneration();

        cancelCrumbsProjectRetirementPending(owner);

        expect(readCrumbsProjectRetirementGeneration() - start).toBe(0);
        expect(isCrumbsProjectRetirementPending()).toBe(false);
    });

    it('keeps retirement pending when cancelling one owner and drains on the last', () => {
        const first = Symbol('first');
        const second = Symbol('second');
        markCrumbsProjectRetirementPending(first);
        markCrumbsProjectRetirementPending(second);

        const beforeFirstCancel = readCrumbsProjectRetirementGeneration();
        cancelCrumbsProjectRetirementPending(first);
        expect(isCrumbsProjectRetirementPending()).toBe(true);
        expect(readCrumbsProjectRetirementGeneration() - beforeFirstCancel).toBe(0);

        const beforeLastCancel = readCrumbsProjectRetirementGeneration();
        cancelCrumbsProjectRetirementPending(second);
        expect(isCrumbsProjectRetirementPending()).toBe(false);
        expect(readCrumbsProjectRetirementGeneration() - beforeLastCancel).toBe(1);
    });

    it('wakes waiters on mark, release, and cancellation of the last pending owner', async () => {
        const owner = Symbol('mark and release waiter');
        const marked = waitForCrumbsProjectRetirementChange();
        markCrumbsProjectRetirementPending(owner);
        await marked;
        expect(isCrumbsProjectRetirementPending()).toBe(true);

        const released = waitForCrumbsProjectRetirementChange();
        releaseCrumbsProjectRetirementPending(owner);
        await released;
        expect(isCrumbsProjectRetirementPending()).toBe(false);

        const cancelOwner = Symbol('cancel waiter');
        markCrumbsProjectRetirementPending(cancelOwner);
        const cancelled = waitForCrumbsProjectRetirementChange();
        cancelCrumbsProjectRetirementPending(cancelOwner);
        await cancelled;
        expect(isCrumbsProjectRetirementPending()).toBe(false);
    });
});
