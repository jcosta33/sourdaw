import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { waitForLoopReplay } from '../../tests/e2e/loopStationReplayObserver';

function installWitness(outputFrame: number): void {
    vi.stubGlobal('window', {
        __firstPassWitness: {
            launches: [
                { frame: 32, frames: 30_720 },
                { frame: 100_000, frames: 95_232 },
            ],
            outputFrames: () => outputFrame,
        },
    });
}

describe('Loop Station replay observation', () => {
    beforeEach(() => {
        vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('accepts the exact second-launch frontier when the browser reply arrives after five seconds', async () => {
        installWitness(290_464);
        const evaluationRequested = Promise.withResolvers<void>();
        const allowReply = Promise.withResolvers<void>();
        const page = {
            async evaluate(read: (index: number) => boolean, index: number): Promise<boolean> {
                const result = read(index);
                evaluationRequested.resolve();
                await allowReply.promise;
                return result;
            },
        };
        const onObserved = vi.fn(() => 'observed');
        const outcome = waitForLoopReplay(page, 1).then(onObserved, (error: unknown) => error);

        await evaluationRequested.promise;
        await vi.advanceTimersByTimeAsync(5_400);
        expect(onObserved).not.toHaveBeenCalled();

        allowReply.resolve();
        await expect(outcome).resolves.toBe('observed');
    });

    it('times out one frame short of the second-launch frontier even when the first launch is complete', async () => {
        installWitness(290_463);
        const page = {
            async evaluate(read: (index: number) => boolean, index: number): Promise<boolean> {
                return read(index);
            },
        };
        const outcome = waitForLoopReplay(page, 1).catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(10_000);

        const error = await outcome;
        expect(error).toBeInstanceOf(Error);
        expect(error).toHaveProperty('message', expect.stringContaining('Timeout 10000ms'));
    });
});
