import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getGlutenState, glutenStore } from '../../../stores/glutenStore';
import { setGlutenParamWithAudio } from '../setGlutenParamWithAudio';

const mocks = vi.hoisted(() => ({
    executeUserAppAction: vi.fn<() => Promise<void>>(),
    updateDeviceParam: vi.fn(),
    /** Whether the next gesture ends away from where the project rests. */
    moves: false,
}));

vi.mock('#/modules/Command/useCases', () => ({
    executeUserAppAction: mocks.executeUserAppAction,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({ updateDeviceParam: mocks.updateDeviceParam }));

vi.mock('#/modules/Arrangement/useCases', () => ({
    derivedDeviceParameterValue: () => undefined,
    planStoredLinkedParameterWrites: (_deviceId: string, paramId: string) => ({
        writes: paramId === 'amount' ? [{ paramId: 'threshold', saved: -12, engine: -12 }] : [],
        changesProject: mocks.moves && paramId === 'amount',
    }),
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Arrangement/stores')>()),
    resolveEligibleDeviceWriteTarget: (deviceId: string) => ({ status: 'eligible', trackId: 't1', deviceId }),
}));

/**
 * A commit for the test to settle. `released` waits for what the code under test
 * hung on it with `finally`, and reports how that ended.
 */
function watchedCommit() {
    const commit = Promise.withResolvers<void>();
    const chains: Promise<void>[] = [];
    const observed = commit.promise.finally.bind(commit.promise);
    commit.promise.finally = (onFinally) => {
        const chained = observed(onFinally);
        chains.push(chained);
        return chained;
    };
    return { ...commit, released: () => Promise.allSettled(chains) };
}

/** Releases a drag that moves Amount, with its commit left for the test to settle. */
function releaseWithPendingCommit(deviceId: string) {
    const commit = watchedCommit();
    mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);
    mocks.moves = true;
    setGlutenParamWithAudio(deviceId, 'amount', 90);
    mocks.moves = false;
    return commit;
}

async function flushFrame(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
}

/** Whether releasing a drag that ends where the project rests sends a commit, once that commit is saved. */
async function restingReleaseSends(deviceId: string): Promise<boolean> {
    const commit = watchedCommit();
    commit.resolve();
    mocks.executeUserAppAction.mockClear();
    mocks.executeUserAppAction.mockReturnValue(commit.promise);
    setGlutenParamWithAudio(deviceId, 'amount', 80);
    await commit.released();
    return mocks.executeUserAppAction.mock.calls.length === 1;
}

describe('a gesture released while an earlier commit is saving', () => {
    beforeEach(() => {
        mocks.executeUserAppAction.mockReset();
        mocks.updateDeviceParam.mockReset();
        mocks.moves = false;
        glutenStore.set({});
    });

    it('writes nothing when no commit is under way', async () => {
        expect(await restingReleaseSends('idle')).toBe(false);
    });

    it('sends, for that device alone, until the commit is saved', async () => {
        const commit = releaseWithPendingCommit('saved');

        expect(await restingReleaseSends('other')).toBe(false);
        expect(await restingReleaseSends('saved')).toBe(true);
        // The resting commit above is saved by now, so only the first one keeps this sending.
        expect(await restingReleaseSends('saved')).toBe(true);

        commit.resolve();
        await commit.released();

        expect(await restingReleaseSends('saved')).toBe(false);
    });

    it('stops sending after a commit fails, and lets the failure surface', async () => {
        const commit = releaseWithPendingCommit('failed');
        const failure = new Error('commit failed');

        commit.reject(failure);

        expect(await commit.released()).toEqual([{ status: 'rejected', reason: failure }]);
        expect(await restingReleaseSends('failed')).toBe(false);
    });

    it('keeps a newer preview of the same parameter when an earlier commit is refused', async () => {
        const commit = watchedCommit();
        mocks.executeUserAppAction.mockReturnValueOnce(commit.promise);
        setGlutenParamWithAudio('refused', 'threshold', 90);
        expect(getGlutenState('refused').patch.threshold).toBe(90);

        setGlutenParamWithAudio('refused', 'threshold', 70, true);
        await flushFrame();
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'refused', 'threshold', 70);

        commit.resolve();
        await commit.released();

        expect(getGlutenState('refused').patch.threshold).toBe(70);
        expect(mocks.updateDeviceParam).toHaveBeenLastCalledWith('t1', 'refused', 'threshold', 70);
    });
});
