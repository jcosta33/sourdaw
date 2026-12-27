import { describe, expect, it, vi } from 'vitest';

import { prepareCapturedLoop } from '../prepareCapturedLoop';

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

describe('prepareCapturedLoop', () => {
    it('advances distinct stereo PCM by the nearest frame, without changing repeat length or source PCM', () => {
        const left = [16, 7, 6, 4, 9, 15, 8, 11, 14, 5, 10, 12];
        const right = left.map((sample) => -2 * sample);
        const source = bufferFrom([left, right], 1_000);

        const loop = prepareCapturedLoop({ buffer: source, compensationSeconds: 0.0022, createBuffer });

        expect(loop?.length).toBe(12);
        expect(loop?.sampleRate).toBe(1_000);
        expect(loop?.numberOfChannels).toBe(2);
        // The 3 ms edge fades sit around the original 10 surviving samples.
        expect([...loop!.getChannelData(0)]).toEqual([
            0,
            expect.closeTo(4 / 3),
            6,
            15,
            8,
            11,
            14,
            expect.closeTo(10 / 3),
            expect.closeTo(10 / 3),
            0,
            0,
            0,
        ]);
        expect([...loop!.getChannelData(1)]).toEqual([
            -0,
            expect.closeTo(-8 / 3),
            -12,
            -30,
            -16,
            -22,
            -28,
            expect.closeTo(-20 / 3),
            expect.closeTo(-20 / 3),
            -0,
            0,
            0,
        ]);
        expect([...source.getChannelData(0)]).toEqual(left);
        expect([...source.getChannelData(1)]).toEqual(right);
    });

    it('clamps the two fades on a short pass and leaves the middle frame intact', () => {
        const buffer = bufferFrom([[0.25, 0.5, 0.75]], 48_000);
        const loop = prepareCapturedLoop({ buffer, compensationSeconds: 0, createBuffer });

        expect([...loop!.getChannelData(0)]).toEqual([0, 0.5, 0]);
    });

    it('refuses empty and fully compensated captures before allocating playback PCM', () => {
        const allocate = vi.fn(createBuffer);
        const empty = bufferFrom([[]], 48_000);
        const short = bufferFrom([[0.25, 0.5, 0.75]], 48_000);

        expect(prepareCapturedLoop({ buffer: empty, compensationSeconds: 0, createBuffer: allocate })).toBeNull();
        expect(
            prepareCapturedLoop({ buffer: short, compensationSeconds: 3 / 48_000, createBuffer: allocate })
        ).toBeNull();
        expect(allocate).not.toHaveBeenCalled();
    });
});
