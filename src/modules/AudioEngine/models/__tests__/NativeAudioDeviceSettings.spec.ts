import { describe, expect, it } from 'vitest';

import {
    defaultNativeAudioSettings,
    deriveSupportedBufferSizes,
    formatBufferSizeLabel,
    formatSampleRateKhz,
    normalizeNativeAudioSettings,
} from '../NativeAudioDeviceSettings';

describe('NativeAudioDeviceSettings', () => {
    describe('normalizeNativeAudioSettings', () => {
        it('returns defaults for null, primitives, and arrays', () => {
            expect(normalizeNativeAudioSettings(null)).toEqual(defaultNativeAudioSettings);
            expect(normalizeNativeAudioSettings(undefined)).toEqual(defaultNativeAudioSettings);
            expect(normalizeNativeAudioSettings('bad')).toEqual(defaultNativeAudioSettings);
            expect(normalizeNativeAudioSettings([])).toEqual(defaultNativeAudioSettings);
        });

        it('preserves valid fields and resets corrupt fields independently', () => {
            expect(
                normalizeNativeAudioSettings({
                    outputDevice: { id: ' out-1 ', name: ' Studio Monitors ' },
                    inputDevice: { id: '   ', name: 'Empty Id' },
                    bufferFrames: 256,
                    sampleRate: -48000,
                })
            ).toEqual({
                outputDevice: { id: 'out-1', name: 'Studio Monitors' },
                inputDevice: null,
                bufferFrames: 256,
                sampleRate: null,
            });
        });

        it('rejects non-integer, zero, NaN, and Infinity buffer sizes and sample rates', () => {
            for (const bad of [0, -1, 128.5, Number.NaN, Number.POSITIVE_INFINITY, '256', null]) {
                expect(
                    normalizeNativeAudioSettings({
                        bufferFrames: bad,
                        sampleRate: bad,
                    })
                ).toEqual(defaultNativeAudioSettings);
            }
        });
    });

    describe('deriveSupportedBufferSizes', () => {
        it('returns empty array when device bounds are missing or invalid', () => {
            expect(deriveSupportedBufferSizes({ min: null, max: null, step: null })).toEqual([]);
            expect(deriveSupportedBufferSizes({ min: 64, max: null, step: 1 })).toEqual([]);
            expect(deriveSupportedBufferSizes({ min: 0, max: 512, step: 1 })).toEqual([]);
            expect(deriveSupportedBufferSizes({ min: 512, max: 256, step: 1 })).toEqual([]);
        });

        it('derives standard powers of two, bounds, and included frames when step is 1 or null', () => {
            const sizes = deriveSupportedBufferSizes({ min: 48, max: 1024, step: 1 }, [384, 256, 2048]);
            expect(sizes).toEqual([48, 64, 128, 256, 384, 512, 1024]);
        });

        it('includes all valid multiples when stepped range has at most 16 options', () => {
            const sizes = deriveSupportedBufferSizes({ min: 64, max: 512, step: 64 });
            expect(sizes).toEqual([64, 128, 192, 256, 320, 384, 448, 512]);
        });

        it('curates bounds, power-of-two neighbors, and aligned included frames when stepped range exceeds 16 options', () => {
            const sizes = deriveSupportedBufferSizes({ min: 32, max: 4096, step: 32 }, [480, 485]);

            expect(sizes[0]).toBe(32);
            expect(sizes[sizes.length - 1]).toBe(4096);
            expect(sizes).toContain(480);
            expect(sizes).not.toContain(485);
            expect(sizes).toContain(256);
            expect(sizes).toContain(512);
            expect(sizes).toContain(1024);
            expect(sizes.length).toBeLessThanOrEqual(16);
        });
    });

    describe('formatBufferSizeLabel', () => {
        it('formats frames with millisecond duration when sample rate is known', () => {
            expect(formatBufferSizeLabel(256, 48000)).toBe('256 samples (5.3 ms)');
            expect(formatBufferSizeLabel(512, 44100)).toBe('512 samples (11.6 ms)');
        });

        it('omits millisecond duration when sample rate is null or non-positive', () => {
            expect(formatBufferSizeLabel(256, null)).toBe('256 samples');
            expect(formatBufferSizeLabel(256, 0)).toBe('256 samples');
        });
    });

    describe('formatSampleRateKhz', () => {
        it('formats integer Hz values cleanly in kHz', () => {
            expect(formatSampleRateKhz(44100)).toBe('44.1 kHz');
            expect(formatSampleRateKhz(48000)).toBe('48 kHz');
            expect(formatSampleRateKhz(88200)).toBe('88.2 kHz');
            expect(formatSampleRateKhz(96000)).toBe('96 kHz');
        });
    });
});
