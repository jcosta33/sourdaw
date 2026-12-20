import { describe, expect, it } from 'vitest';

import { advanceWorkletFrameClock, createWorkletFrameClock, nextWorkletFrame } from '../workletFrameClock';

const QUANTUM = 128;

function advanceThrough(observedFrames: readonly number[]) {
    const clock = createWorkletFrameClock();
    const frames = observedFrames.map((observed) => advanceWorkletFrameClock(clock, observed, QUANTUM));
    return { clock, frames };
}

describe('workletFrameClock', () => {
    it('takes the first observed frame as is', () => {
        const { clock, frames } = advanceThrough([384]);

        expect(frames).toEqual([384]);
        expect(clock.frame).toBe(384);
        expect(clock.corrected).toBe(false);
        expect(clock.correctedQuanta).toBe(0);
    });

    it('takes a first call at frame zero as observed, not as a stale repeat', () => {
        const clock = createWorkletFrameClock();
        const first = advanceWorkletFrameClock(clock, 0, QUANTUM);

        expect(first).toBe(0);
        expect(clock.corrected).toBe(false);
        expect(clock.correctedQuanta).toBe(0);

        expect(advanceWorkletFrameClock(clock, 128, QUANTUM)).toBe(128);
        expect(clock.correctedQuanta).toBe(0);
    });

    it('counts a stale repeat after a first call at frame zero once', () => {
        const { clock, frames } = advanceThrough([0, 128, 128, 384]);

        expect(frames).toEqual([0, 128, 256, 384]);
        expect(clock.correctedQuanta).toBe(1);
    });

    it('advances one quantum past a currentFrame that repeats the previous call', () => {
        const { clock, frames } = advanceThrough([384, 384, 640]);

        expect(frames).toEqual([384, 512, 640]);
        expect(clock.correctedQuanta).toBe(1);
        expect(clock.corrected).toBe(false);
    });

    it('marks the call whose currentFrame it corrected', () => {
        const clock = createWorkletFrameClock();
        advanceWorkletFrameClock(clock, 384, QUANTUM);
        advanceWorkletFrameClock(clock, 384, QUANTUM);

        expect(clock.corrected).toBe(true);
        expect(clock.observedFrame).toBe(384);
        expect(clock.frame).toBe(512);
    });

    it('keeps advancing one quantum per call through a run of stale quanta', () => {
        const { clock, frames } = advanceThrough([384, 384, 384, 768]);

        expect(frames).toEqual([384, 512, 640, 768]);
        expect(clock.correctedQuanta).toBe(2);
    });

    it('trusts a genuine forward gap without counting a correction', () => {
        const { clock, frames } = advanceThrough([384, 768]);

        expect(frames).toEqual([384, 768]);
        expect(clock.correctedQuanta).toBe(0);
    });

    it('passes a regression through so the consumer can refuse it', () => {
        const { clock, frames } = advanceThrough([768, 512, 640]);

        expect(frames).toEqual([768, 512, 640]);
        expect(clock.correctedQuanta).toBe(0);
    });

    it('advances by the quantum the previous call rendered', () => {
        const clock = createWorkletFrameClock();
        advanceWorkletFrameClock(clock, 1000, 64);

        expect(advanceWorkletFrameClock(clock, 1000, QUANTUM)).toBe(1064);
    });

    it('keeps frames past 2^32 exact', () => {
        const base = 0x1_0000_0000 - QUANTUM;
        const { frames } = advanceThrough([base, base, base + 2 * QUANTUM]);

        expect(frames).toEqual([base, 0x1_0000_0000, 0x1_0000_0000 + QUANTUM]);
    });

    describe('nextWorkletFrame', () => {
        it('reads the observed frame before the first call', () => {
            expect(nextWorkletFrame(createWorkletFrameClock(), 900)).toBe(900);
        });

        it('reads the quantum after the last corrected call when currentFrame is stale', () => {
            const { clock } = advanceThrough([384, 384]);

            expect(nextWorkletFrame(clock, 384)).toBe(640);
        });

        it('reads a currentFrame that moved past the last call, as for a node no longer pulled', () => {
            const { clock } = advanceThrough([384]);

            expect(nextWorkletFrame(clock, 4096)).toBe(4096);
        });
    });
});
