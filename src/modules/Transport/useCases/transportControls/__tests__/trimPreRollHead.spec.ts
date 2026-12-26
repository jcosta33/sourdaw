import { describe, expect, it, vi } from 'vitest';

import { trimPreRollHead } from '../trimPreRollHead';

function createBuffer(channels: number[][], sampleRate: number): AudioBuffer {
    const length = channels[0]?.length ?? 0;
    const copies = channels.map((values) => Float32Array.from(values));
    return {
        length,
        numberOfChannels: copies.length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData: (channel: number) => {
            const data = copies[channel];
            if (!data) {
                throw new RangeError(`Channel index ${channel} out of bounds`);
            }
            return data;
        },
        copyFromChannel: (destination: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = copies[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            destination.set(data.subarray(bufferOffset, bufferOffset + destination.length));
        },
        copyToChannel: (source: Float32Array, channelNumber: number, bufferOffset = 0) => {
            const data = copies[channelNumber];
            if (!data) {
                throw new RangeError(`Channel index ${channelNumber} out of bounds`);
            }
            data.set(source, bufferOffset);
        },
    };
}

function createAudioContextMock() {
    const createBufferSpy = vi.fn((numberOfChannels: number, length: number, sampleRate: number) =>
        createBuffer(
            Array.from({ length: numberOfChannels }, () => Array.from({ length }, () => 0)),
            sampleRate
        )
    );
    return { createBuffer: createBufferSpy };
}

describe('trimPreRollHead', () => {
    it.each([0, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
        'returns unchanged without creating a buffer when trimSeconds is %s',
        (trimSeconds) => {
            const buffer = createBuffer([[1, 2, 3, 4]], 48_000);
            const ctx = createAudioContextMock();

            const result = trimPreRollHead(buffer, trimSeconds, ctx);

            expect(result).toEqual({ kind: 'unchanged', buffer, trimmedSeconds: 0 });
            if (result.kind !== 'unchanged') {
                throw new Error(`Expected unchanged result, got ${result.kind}`);
            }
            expect(result.buffer).toBe(buffer);
            expect(ctx.createBuffer).not.toHaveBeenCalled();
        }
    );

    it('returns unchanged when trimFrames rounds up to zero or less', () => {
        const buffer = createBuffer([[1, 2, 3, 4]], 48_000);
        const ctx = createAudioContextMock();

        const result = trimPreRollHead(buffer, 1e-15, ctx);

        expect(result).toEqual({ kind: 'unchanged', buffer, trimmedSeconds: 0 });
        if (result.kind !== 'unchanged') {
            throw new Error(`Expected unchanged result, got ${result.kind}`);
        }
        expect(result.buffer).toBe(buffer);
        expect(ctx.createBuffer).not.toHaveBeenCalled();
    });

    it('trims exact frames across multiple channels and reports trimmedSeconds from frame count', () => {
        const buffer = createBuffer(
            [
                [10, 11, 12, 13, 14],
                [20, 21, 22, 23, 24],
            ],
            48_000
        );
        const ctx = createAudioContextMock();

        const result = trimPreRollHead(buffer, 2 / 48_000, ctx);

        expect(result.kind).toBe('trimmed');
        if (result.kind !== 'trimmed') {
            throw new Error(`Expected trimmed result, got ${result.kind}`);
        }
        expect(result.buffer.length).toBe(3);
        expect(result.buffer.numberOfChannels).toBe(2);
        expect(result.buffer.sampleRate).toBe(48_000);
        expect(Array.from(result.buffer.getChannelData(0))).toEqual([12, 13, 14]);
        expect(Array.from(result.buffer.getChannelData(1))).toEqual([22, 23, 24]);
        expect(result.trimmedSeconds).toBe(2 / 48_000);
        expect(ctx.createBuffer).toHaveBeenCalledExactlyOnceWith(2, 3, 48_000);
    });

    it('does not drop an extra frame from floating-point drift just above an integer boundary', () => {
        const sampleRate = 48_000;
        const length = 100_000;
        const channel = Array.from({ length }, (_, index) => index);
        const buffer = createBuffer([channel], sampleRate);
        const ctx = createAudioContextMock();

        const result = trimPreRollHead(buffer, 96_960 / sampleRate + 1e-12, ctx);

        expect(result.kind).toBe('trimmed');
        if (result.kind !== 'trimmed') {
            throw new Error(`Expected trimmed result, got ${result.kind}`);
        }
        expect(result.buffer.length).toBe(length - 96_960);
        expect(result.buffer.getChannelData(0)[0]).toBe(96_960);
        expect(result.trimmedSeconds).toBe(96_960 / sampleRate);
    });

    it('rounds up a sub-sample remainder so no partial pre-roll frame remains', () => {
        const sampleRate = 48_000;
        const length = 100_000;
        const channel = Array.from({ length }, (_, index) => index);
        const buffer = createBuffer([channel], sampleRate);
        const ctx = createAudioContextMock();

        const result = trimPreRollHead(buffer, 96_959.4 / sampleRate, ctx);

        expect(result.kind).toBe('trimmed');
        if (result.kind !== 'trimmed') {
            throw new Error(`Expected trimmed result, got ${result.kind}`);
        }
        expect(result.buffer.length).toBe(length - 96_960);
        expect(result.buffer.getChannelData(0)[0]).toBe(96_960);
        expect(result.trimmedSeconds).toBe(96_960 / sampleRate);
    });

    it.each([
        { name: 'equal to buffer length', trimFrames: 4 },
        { name: 'greater than buffer length', trimFrames: 10 },
    ])('returns empty without calling createBuffer when trimFrames is $name', ({ trimFrames }) => {
        const buffer = createBuffer([[1, 2, 3, 4]], 48_000);
        const ctx = createAudioContextMock();

        const result = trimPreRollHead(buffer, trimFrames / 48_000, ctx);

        expect(result).toEqual({ kind: 'empty' });
        expect(ctx.createBuffer).not.toHaveBeenCalled();
    });
});
