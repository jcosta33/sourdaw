import { describe, expect, it, vi } from 'vitest';

import { prepareCapturedLoop } from '../prepareCapturedLoop';
import { resolveCapturedLoopTailFrames } from '../resolveCapturedLoopTailFrames';

function bufferFrom(channels: number[][], sampleRate: number): AudioBuffer {
    const data = channels.map((samples) => new Float32Array(samples));
    return {
        length: data[0]!.length,
        sampleRate,
        numberOfChannels: data.length,
        getChannelData: (channel: number) => data[channel]!,
    } as AudioBuffer;
}

function createBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
    return bufferFrom(
        Array.from({ length: channels }, () => Array<number>(length).fill(0)),
        sampleRate
    );
}

describe('resolveCapturedLoopTailFrames', () => {
    it('returns shiftFrames when latency covers the seam crossfade, and adds fadeFrames otherwise', () => {
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: 0.05, sampleRate: 48_000 })
        ).toBe(2_400);
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: 0.15, sampleRate: 48_000 })
        ).toBe(7_200);
        expect(resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: 0, sampleRate: 48_000 })).toBe(
            144
        );
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: 0.001, sampleRate: 48_000 })
        ).toBe(48 + 144);
    });

    it('returns null for invalid loop lengths, compensations, or sample rates', () => {
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 0, compensationSeconds: 0.05, sampleRate: 48_000 })
        ).toBeNull();
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 1.5, compensationSeconds: 0.05, sampleRate: 48_000 })
        ).toBeNull();
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: -0.01, sampleRate: 48_000 })
        ).toBeNull();
        expect(
            resolveCapturedLoopTailFrames({ loopFrames: 48_000, compensationSeconds: 0.05, sampleRate: 0 })
        ).toBeNull();
    });
});

describe('prepareCapturedLoop', () => {
    it('advances distinct stereo PCM by the nearest frame without trailing padding and crossfades with pre-start audio', () => {
        const left = [16, 7, 6, 4, 9, 15, 8, 11, 14, 5, 10, 12];
        const right = left.map((sample) => -2 * sample);
        const source = bufferFrom([left, right], 1_000);

        const loop = prepareCapturedLoop({ buffer: source, compensationSeconds: 0.0022, createBuffer });

        expect(loop?.length).toBe(10);
        expect(loop?.sampleRate).toBe(1_000);
        expect(loop?.numberOfChannels).toBe(2);
        // The 2 pre-start samples [16, 7] crossfade into the last 2 samples [10, 12] of the 10-frame loop.
        expect([...loop!.getChannelData(0)]).toEqual([6, 4, 9, 15, 8, 11, 14, 5, 12, expect.closeTo(26 / 3)]);
        expect([...loop!.getChannelData(1)]).toEqual([
            -12,
            -8,
            -18,
            -30,
            -16,
            -22,
            -28,
            -10,
            -24,
            expect.closeTo(-52 / 3),
        ]);
        expect([...source.getChannelData(0)]).toEqual(left);
        expect([...source.getChannelData(1)]).toEqual(right);
    });

    it('clamps the two fades on a short pass and leaves the middle frame intact', () => {
        const buffer = bufferFrom([[0.25, 0.5, 0.75]], 48_000);
        const loop = prepareCapturedLoop({ buffer, compensationSeconds: 0, createBuffer });

        expect([...loop!.getChannelData(0)]).toEqual([0, 0.5, 0]);
    });

    it('refuses empty, fully compensated, and short loopFrames captures before allocating playback PCM', () => {
        const allocate = vi.fn(createBuffer);
        const empty = bufferFrom([[]], 48_000);
        const short = bufferFrom([[0.25, 0.5, 0.75]], 48_000);
        const shortTail = bufferFrom([Array.from({ length: 2_400 + 48_000 - 1 }, () => 0.5)], 48_000);

        expect(prepareCapturedLoop({ buffer: empty, compensationSeconds: 0, createBuffer: allocate })).toBeNull();
        expect(
            prepareCapturedLoop({ buffer: short, compensationSeconds: 3 / 48_000, createBuffer: allocate })
        ).toBeNull();
        expect(
            prepareCapturedLoop({
                buffer: shortTail,
                compensationSeconds: 0.05,
                createBuffer: allocate,
                loopFrames: 48_000,
            })
        ).toBeNull();
        expect(allocate).not.toHaveBeenCalled();
    });

    it('eliminates the 50 ms end silence hole and seam dip on a steady held tone and phase-coherent sine wave', () => {
        const sampleRate = 48_000;
        const loopFrames = 48_000;
        const compensationSeconds = 0.05;
        const shiftFrames = 2_400;
        const tailFrames = resolveCapturedLoopTailFrames({ loopFrames, compensationSeconds, sampleRate });
        expect(tailFrames).toBe(shiftFrames);
        const totalFrames = loopFrames + tailFrames!;

        const dcSource = bufferFrom([Array.from({ length: totalFrames }, () => 0.5)], sampleRate);
        const dcLoop = prepareCapturedLoop({
            buffer: dcSource,
            compensationSeconds,
            createBuffer,
            loopFrames,
        });
        expect(dcLoop?.length).toBe(loopFrames);
        const dcSamples = dcLoop!.getChannelData(0);
        for (let frame = 0; frame < loopFrames; frame++) {
            expect(dcSamples[frame]).toBeCloseTo(0.5, 6);
        }

        const sineData = Array.from(
            { length: totalFrames },
            (_, frame) => Math.sin((2 * Math.PI * 480 * frame) / sampleRate) * 0.5
        );
        const markerPhase = 46_800; // Inside the last 50 ms where trailing silence used to sit.
        const sineLoop = prepareCapturedLoop({
            buffer: bufferFrom([sineData], sampleRate),
            compensationSeconds,
            createBuffer,
            loopFrames,
        });
        expect(sineLoop?.length).toBe(loopFrames);
        const sineSamples = sineLoop!.getChannelData(0);
        for (let frame = 0; frame < loopFrames; frame++) {
            const expected = Math.sin((2 * Math.PI * 480 * (shiftFrames + frame)) / sampleRate) * 0.5;
            expect(sineSamples[frame]).toBeCloseTo(expected, 5);
        }
        const wrapDelta = Math.abs(sineSamples[0]! - sineSamples[loopFrames - 1]!);
        const expectedStep = Math.abs(Math.sin((2 * Math.PI * 480) / sampleRate) * 0.5);
        expect(wrapDelta).toBeCloseTo(expectedStep, 5);

        const markedData = [...sineData];
        markedData[shiftFrames + markerPhase] = 0.9;
        const markedLoop = prepareCapturedLoop({
            buffer: bufferFrom([markedData], sampleRate),
            compensationSeconds,
            createBuffer,
            loopFrames,
        });
        expect(markedLoop!.getChannelData(0)[markerPhase]).toBeCloseTo(0.9, 5);
    });

    it('uses post-end margin for 0 ms latency so steady tones remain continuous across the loop seam', () => {
        const sampleRate = 48_000;
        const loopFrames = 48_000;
        const tailFrames = resolveCapturedLoopTailFrames({ loopFrames, compensationSeconds: 0, sampleRate });
        expect(tailFrames).toBe(144);
        const totalFrames = loopFrames + tailFrames!;

        const dcLoop = prepareCapturedLoop({
            buffer: bufferFrom([Array.from({ length: totalFrames }, () => 0.5)], sampleRate),
            compensationSeconds: 0,
            createBuffer,
            loopFrames,
        });
        expect(dcLoop?.length).toBe(loopFrames);
        const dcSamples = dcLoop!.getChannelData(0);
        for (let frame = 0; frame < loopFrames; frame++) {
            expect(dcSamples[frame]).toBeCloseTo(0.5, 6);
        }

        const sineData = Array.from(
            { length: totalFrames },
            (_, frame) => Math.sin((2 * Math.PI * 480 * frame) / sampleRate) * 0.5
        );
        const sineLoop = prepareCapturedLoop({
            buffer: bufferFrom([sineData], sampleRate),
            compensationSeconds: 0,
            createBuffer,
            loopFrames,
        });
        const sineSamples = sineLoop!.getChannelData(0);
        for (let frame = 0; frame < loopFrames; frame++) {
            const expected = Math.sin((2 * Math.PI * 480 * frame) / sampleRate) * 0.5;
            expect(sineSamples[frame]).toBeCloseTo(expected, 5);
        }
    });

    it('handles latencies above 100 ms without introducing end silence', () => {
        const sampleRate = 48_000;
        const loopFrames = 48_000;
        const compensationSeconds = 0.15;
        const shiftFrames = 7_200;
        const tailFrames = resolveCapturedLoopTailFrames({ loopFrames, compensationSeconds, sampleRate });
        expect(tailFrames).toBe(shiftFrames);
        const data = Array.from({ length: loopFrames + tailFrames! }, () => 0.5);
        data[shiftFrames + 44_000] = -0.8;

        const loop = prepareCapturedLoop({
            buffer: bufferFrom([data], sampleRate),
            compensationSeconds,
            createBuffer,
            loopFrames,
        });
        expect(loop?.length).toBe(loopFrames);
        const samples = loop!.getChannelData(0);
        expect(samples[44_000]).toBeCloseTo(-0.8, 5);
        expect(samples[47_000]).toBeCloseTo(0.5, 5);
        expect(samples[47_999]).toBeCloseTo(0.5, 5);
    });
});
