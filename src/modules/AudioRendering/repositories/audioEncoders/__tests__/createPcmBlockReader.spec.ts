import { describe, expect, it } from 'vitest';

import { createPcmBlockReader } from '../createPcmBlockReader';

/**
 * Independent reference for the seeded draw order: one generator, channel after channel, as the
 * whole-buffer encoder drew before it streamed. Quantised on the symmetric 2^(b-1) scale.
 */
function channelMajorSeeded(channels: Float32Array[], depth: 16 | 24, seed: number) {
    let state = seed >>> 0;
    const uniform = () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 0x100000000;
    };
    const full = 2 ** (depth - 1);
    return channels.map((channel) =>
        Int32Array.from(channel, (sample) =>
            Math.max(-full, Math.min(full - 1, Math.round(sample * full + uniform() - uniform())))
        )
    );
}
describe('bounded PCM reader', () => {
    it('keeps the exact seeded channel-major draw order across 1152/4096-frame boundaries', () => {
        const length = 4096 * 5 + 73;
        const channels = [0, 1].map((channel) =>
            Float32Array.from({ length }, (_, frame) => 0.4 * Math.sin(frame / (7 + channel)))
        );
        for (const depth of [16, 24] as const) {
            const expected = channelMajorSeeded(channels, depth, 0x50f71a11);
            for (const size of [1152, 4096]) {
                const actual = [new Int32Array(length), new Int32Array(length)];
                const reader = createPcmBlockReader({
                    source: {
                        length,
                        numberOfChannels: 2,
                        sampleRate: 44100,
                        getChannelData: (channel) => channels[channel]!,
                    },
                    bitDepth: depth,
                    dither: { mode: 'tpdf', seed: 0x50f71a11 },
                });
                for (let frame = 0; frame < length; frame += size) {
                    const block = reader.read(size);
                    for (const [index, channel] of block.channels.entries()) {
                        actual[index]!.set(channel, block.start);
                    }
                }
                expect(actual).toEqual(expected);
            }
        }
    });
});

/** Quantise one mono run through the reader in a single block. */
function quantise(samples: Float32Array, bitDepth: 16 | 24, mode: 'none' | 'tpdf'): Int32Array | Float32Array {
    const reader = createPcmBlockReader({
        source: { length: samples.length, numberOfChannels: 1, sampleRate: 48000, getChannelData: () => samples },
        bitDepth,
        dither: { mode, seed: 0x50f71a11 },
    });
    return reader.read(samples.length).channels[0]!;
}

describe('integer PCM scale (readers decode code / 2^(b-1))', () => {
    it('reads every 16-bit code back as itself', () => {
        const codes = Int32Array.from({ length: 65536 }, (_, index) => index - 32768);
        const actual = quantise(
            Float32Array.from(codes, (code) => code / 32768),
            16,
            'none'
        );
        let mismatches = 0;
        let firstMismatch: { code: number; written: number } | undefined;
        for (const [index, code] of codes.entries()) {
            if (actual[index] !== code) {
                mismatches++;
                firstMismatch ??= { code, written: actual[index]! };
            }
        }
        expect({ mismatches, firstMismatch }).toEqual({ mismatches: 0, firstMismatch: undefined });
    });

    it.each([16, 24] as const)('clamps full scale without wrapping at %i-bit', (bitDepth) => {
        const full = 2 ** (bitDepth - 1);
        const actual = quantise(Float32Array.from([1, -1]), bitDepth, 'none');
        expect(Array.from(actual)).toEqual([full - 1, -full]);
    });

    it('clamps the largest float below full scale to the top 16-bit code', () => {
        expect(Array.from(quantise(Float32Array.from([1 - 2 ** -24]), 16, 'none'))).toEqual([32767]);
    });

    it.each([16, 24] as const)('keeps dithered full scale in range and signed at %i-bit', (bitDepth) => {
        const full = 2 ** (bitDepth - 1);
        const samples = Float32Array.from({ length: 4096 }, (_, frame) => (frame % 2 === 0 ? 1 : -1));
        const actual = quantise(samples, bitDepth, 'tpdf');
        let outside = 0;
        for (const [frame, code] of actual.entries()) {
            const signed = frame % 2 === 0 ? code > 0 && code <= full - 1 : code < 0 && code >= -full;
            if (!signed) {
                outside++;
            }
        }
        expect(outside).toBe(0);
    });

    it.each([16, 24] as const)('rounds undithered in-range values within half an LSB at %i-bit', (bitDepth) => {
        const full = 2 ** (bitDepth - 1);
        const limit = 1 - 1 / full;
        const count = 20001;
        // Float32Array rounds each value, so the error is taken from the value actually fed in.
        const samples = Float32Array.from({ length: count }, (_, index) => limit * ((2 * index) / (count - 1) - 1));
        const actual = quantise(samples, bitDepth, 'none');
        let worst = 0;
        for (const [index, sample] of samples.entries()) {
            worst = Math.max(worst, Math.abs(actual[index]! - sample * full));
        }
        expect(worst).toBeLessThanOrEqual(0.5);
    });
});

describe('replayable PCM reader', () => {
    it('reuses a measured peak and never asks for a complete target channel', () => {
        const requests: number[] = [];
        const reader = createPcmBlockReader({
            source: {
                length: 96000,
                sampleRate: 48000,
                numberOfChannels: 1,
                samplePeak: 0.5,
                gain: 0.5,
                readChannels: (_start, length) => {
                    requests.push(length);
                    return [new Float32Array(length).fill(0.5)];
                },
            },
            bitDepth: 16,
            dither: { mode: 'none' },
        });
        expect(requests).toEqual([]);
        const block = reader.read(1152);
        expect(requests).toEqual([1152]);
        expect(block.channels[0]![0]).toBe(0.25 * 32768);
    });
});

describe('PCM reader over gain', () => {
    it.each([
        { keepOvers: true, gain: 1, written: [2.5, -1.25] },
        { keepOvers: false, gain: 0.4, written: [1, -0.5] },
    ])('applies and reports gain $gain with keepOvers $keepOvers', ({ keepOvers, gain, written }) => {
        const samples = Float32Array.of(2.5, -1.25);
        const reader = createPcmBlockReader({
            source: { length: samples.length, numberOfChannels: 1, sampleRate: 48000, getChannelData: () => samples },
            bitDepth: 32,
            keepOvers,
        });

        expect(reader.gain).toBe(gain);
        expect(Array.from(reader.read(samples.length).channels[0]!)).toEqual(written);
    });
});
