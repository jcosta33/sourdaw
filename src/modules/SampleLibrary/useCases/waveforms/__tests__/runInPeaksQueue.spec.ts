import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runInPeaksQueue } from '../runInPeaksQueue';

type Job = {
    started: () => boolean;
    finish: () => void;
    done: Promise<void>;
};

function queueJob(): Job {
    const work = Promise.withResolvers<void>();
    const run = vi.fn(() => work.promise);
    const done = runInPeaksQueue(run);
    return { started: () => run.mock.calls.length > 0, finish: () => work.resolve(), done };
}

describe('runInPeaksQueue', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('starts the newest waiting job when a slot comes free', async () => {
        const first = queueJob();
        const second = queueJob();
        const older = queueJob();
        const newer = queueJob();
        expect([first.started(), second.started(), older.started(), newer.started()]).toEqual([
            true,
            true,
            false,
            false,
        ]);

        first.finish();
        await first.done;
        await vi.advanceTimersByTimeAsync(0);

        expect(newer.started()).toBe(true);
        expect(older.started()).toBe(false);

        second.finish();
        newer.finish();
        await vi.advanceTimersByTimeAsync(0);
        older.finish();
        await Promise.all([second.done, newer.done, older.done]);
    });

    it('takes back the slot of a job that never settles once its time is up', async () => {
        const stuck = queueJob();
        const alsoStuck = queueJob();
        const next = queueJob();

        await vi.advanceTimersByTimeAsync(59_999);
        expect(next.started()).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(next.started()).toBe(true);
        next.finish();
        await Promise.all([stuck.done, alsoStuck.done, next.done]);
    });
});
