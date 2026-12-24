import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

const mocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn<() => Promise<void>>(),
    /** Whether the next gesture ends away from where the project rests. */
    moves: false,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({ updateDeviceParam: vi.fn() }));

vi.mock('#/modules/Arrangement/useCases', () => ({
    planStoredLinkedParameterWrites: () => ({
        writes: [{ paramId: 'threshold', saved: -12, engine: -12 }],
        changesProject: mocks.moves,
    }),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: (deviceId: string) => ({ status: 'eligible', trackId: 't1', deviceId }),
}));

vi.mock('../../../stores/glutenStore', () => ({ setGlutenParam: vi.fn() }));

/** Releases a drag that moves Amount, with its commit left for the test to settle. */
function releaseWithPendingCommit(deviceId: string) {
    const commit = Promise.withResolvers<void>();
    const failures: unknown[] = [];
    const observed = commit.promise.finally.bind(commit.promise);
    // Watches what the caller's `finally` chain rejects with, so a failure is seen to surface.
    commit.promise.finally = (onFinally) => {
        const chained = observed(onFinally);
        chained.catch((error: unknown) => failures.push(error));
        return chained;
    };
    mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);
    mocks.moves = true;
    setGlutenParamWithAudio(deviceId, 'amount', 90);
    mocks.moves = false;
    return { commit, failures };
}

/** Whether releasing a drag that ends where the project rests sends a commit. */
function restingReleaseSends(deviceId: string): boolean {
    mocks.executeUserAppAction.mockClear();
    mocks.executeUserAppAction.mockResolvedValueOnce();
    setGlutenParamWithAudio(deviceId, 'amount', 80);
    return mocks.executeUserAppAction.mock.calls.length === 1;
}

async function settled(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('a gesture released while an earlier commit is saving', () => {
    beforeEach(() => {
        mocks.executeUserAppAction.mockReset();
        mocks.moves = false;
    });

    it('writes nothing when no commit is under way', () => {
        expect(restingReleaseSends('idle')).toBe(false);
    });

    it('sends, for that device alone, until the commit is saved', async () => {
        const { commit } = releaseWithPendingCommit('saved');

        expect(restingReleaseSends('other')).toBe(false);
        expect(restingReleaseSends('saved')).toBe(true);
        await settled();
        expect(restingReleaseSends('saved')).toBe(true);

        commit.resolve();
        await settled();

        expect(restingReleaseSends('saved')).toBe(false);
    });

    it('stops sending after a commit fails, and lets the failure surface', async () => {
        const { commit, failures } = releaseWithPendingCommit('failed');
        const failure = new Error('commit failed');

        commit.reject(failure);
        await settled();

        expect(failures).toEqual([failure]);
        expect(restingReleaseSends('failed')).toBe(false);
    });
});
