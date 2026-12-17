import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    readLoopReplay,
    waitForLoopReplay,
    type LoopReplayWitness,
    type RenderBlock,
} from '../../tests/e2e/loopStationReplayObserver';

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

function installWitnessWithStartupBlock(): LoopReplayWitness {
    const quantum = 64;
    const captureFrame = quantum;
    const frames = 69_632;
    const launchFrame = 70_144;
    const frontier = launchFrame + 2 * frames;
    const sample = (frame: number, channel: number) => (1 + ((frame * (channel === 0 ? 17 : 11)) % 67)) / 128;
    const blocks = new Map<number, RenderBlock>([[0, { frame: 0, output: [], input: [], reference: [] }]]);
    for (let frame = quantum; frame < frontier; frame += quantum) {
        const input = [0, 1].map((channel) =>
            Float32Array.from({ length: quantum }, (_, index) => sample(frame + index, channel))
        );
        const output = [0, 1].map((channel) =>
            Float32Array.from({ length: quantum }, (_, index) => {
                if (frame < launchFrame) {
                    return 0;
                }
                return sample(captureFrame + ((frame + index - launchFrame) % frames), channel) / (2 + channel * 2);
            })
        );
        blocks.set(frame, { frame, output, input, reference: [] });
    }
    const witness: LoopReplayWitness = {
        launches: [{ frame: launchFrame, frames, channels: 2, offset: 0 }],
        captures: [{ readFrames: () => ({ frame: captureFrame, count: frames }), stoppedSamples: 2 * frames }],
        finalized: { frame: launchFrame, rate: 48_000, channels: 2, frames, tempFile: 'recorded.pcm' },
        blocks,
        offsetFrames: 0,
        latencySeconds: { input: 0, base: 0, output: 0, track: 0 },
        rate: 48_000,
        outputFrames: () => frontier,
    };
    vi.stubGlobal('window', { __firstPassWitness: witness });
    return witness;
}

describe('Loop Station replay samples', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('matches both passes after a startup quantum with no monitor input', () => {
        installWitnessWithStartupBlock();

        const replay = readLoopReplay(0);

        expect(replay.capturedWhileSilent).toEqual([0, 0]);
        expect(replay.passes).toEqual([
            [
                { frame: 70_144, gain: 0.5, error: 0 },
                { frame: 70_144, gain: 0.25, error: 0 },
            ],
            [
                { frame: 139_776, gain: 0.5, error: 0 },
                { frame: 139_776, gain: 0.25, error: 0 },
            ],
        ]);
    });

    it('rejects a missing measured quantum after startup despite a complete frontier', () => {
        const witness = installWitnessWithStartupBlock();
        witness.blocks.delete(70_720);

        expect(() => readLoopReplay(0)).toThrow('Missing output channel 0 at frame 70720');
    });

    it('rejects a measured quantum with a missing stereo channel', () => {
        const witness = installWitnessWithStartupBlock();
        const firstRecordedBlock = witness.blocks.get(64);
        if (!firstRecordedBlock) {
            throw new Error('The fixture must include the first recorded block');
        }
        firstRecordedBlock.output.length = 1;

        expect(() => readLoopReplay(0)).toThrow('Missing output channel 1 at frame 64');
    });

    it('rejects an observation with no rendered monitor output', () => {
        const witness = installWitnessWithStartupBlock();
        for (const block of witness.blocks.values()) {
            block.output = [];
        }

        expect(() => readLoopReplay(0)).toThrow('Monitor worklet rendered no output');
    });
});
