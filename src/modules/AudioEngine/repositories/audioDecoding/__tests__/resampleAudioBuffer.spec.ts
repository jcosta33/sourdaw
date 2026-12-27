import { afterEach, describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';

import { resampleAudioBuffer } from '../resampleAudioBuffer';

function besselI0(value: number): number {
    let sum = 1;
    let term = 1;
    let previous = 0;
    for (let order = 1; sum !== previous; order++) {
        term *= (value / (2 * order)) ** 2;
        previous = sum;
        sum += term;
    }
    return sum;
}

/** In-place iterative radix-2 Cooley-Tukey FFT. */
function fft(real: Float64Array, imag: Float64Array): void {
    const n = real.length;
    for (let i = 1, j = 0; i < n; i++) {
        let bit = n >> 1;
        for (; j & bit; bit >>= 1) {
            j ^= bit;
        }
        j ^= bit;
        if (i < j) {
            const tr = real[i]!;
            real[i] = real[j]!;
            real[j] = tr;
            const ti = imag[i]!;
            imag[i] = imag[j]!;
            imag[j] = ti;
        }
    }
    for (let len = 2; len <= n; len <<= 1) {
        const ang = (-2 * Math.PI) / len;
        const wStepR = Math.cos(ang);
        const wStepI = Math.sin(ang);
        for (let i = 0; i < n; i += len) {
            let wr = 1;
            let wi = 0;
            for (let j = 0; j < len / 2; j++) {
                const uR = real[i + j]!;
                const uI = imag[i + j]!;
                const vR = real[i + j + len / 2]! * wr - imag[i + j + len / 2]! * wi;
                const vI = real[i + j + len / 2]! * wi + imag[i + j + len / 2]! * wr;
                real[i + j] = uR + vR;
                imag[i + j] = uI + vI;
                real[i + j + len / 2] = uR - vR;
                imag[i + j + len / 2] = uI - vI;
                const nextWr = wr * wStepR - wi * wStepI;
                wi = wr * wStepI + wi * wStepR;
                wr = nextWr;
            }
        }
    }
}

/**
 * Measure Kaiser-windowed (beta = 14, sidelobes < -117 dB) tone amplitude via
 * Parseval mainlobe energy (zero scalloping loss for fractional bins) and the
 * highest spurious/aliasing/imaging bin across the entire [0, sampleRate / 2] spectrum.
 */
function measureSpectrum(
    samples: Float32Array,
    sampleRate: number,
    fundamentalHz: number
): {
    fundamentalDb: number;
    maxSpuriousDb: number;
    maxTotalDb: number;
} {
    const fftSize = 16384;
    const start = Math.floor((samples.length - fftSize) / 2);
    const beta = 14;
    const denom = besselI0(beta);
    const real = new Float64Array(fftSize);
    const imag = new Float64Array(fftSize);
    let sumW = 0;
    let sumW2 = 0;
    for (let i = 0; i < fftSize; i++) {
        const x = (2 * i) / (fftSize - 1) - 1;
        const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - x * x))) / denom;
        real[i] = samples[start + i]! * w;
        sumW += w;
        sumW2 += w * w;
    }
    fft(real, imag);
    const expectedBin = (fundamentalHz * fftSize) / sampleRate;
    const binScale = 2 / sumW;
    let mainlobePowerSum = 0;
    let maxSpuriousMag = 0;
    let maxTotalMag = 0;
    for (let bin = 0; bin <= fftSize / 2; bin++) {
        const mag2 = real[bin]! * real[bin]! + imag[bin]! * imag[bin]!;
        const edgeWeight = bin === 0 || bin === fftSize / 2 ? 0.5 : 1;
        const mag = Math.sqrt(mag2) * binScale * edgeWeight;
        if (mag > maxTotalMag) {
            maxTotalMag = mag;
        }
        if (Math.abs(bin - expectedBin) <= 6) {
            mainlobePowerSum += mag2 * edgeWeight;
        } else if (mag > maxSpuriousMag) {
            maxSpuriousMag = mag;
        }
    }
    const fundamentalAmp = Math.sqrt((4 * mainlobePowerSum) / (fftSize * sumW2));
    const toDb = (mag: number) => 20 * Math.log10(Math.max(mag, 1e-12));
    return {
        fundamentalDb: toDb(fundamentalAmp),
        maxSpuriousDb: toDb(maxSpuriousMag),
        maxTotalDb: toDb(maxTotalMag),
    };
}

function makeToneBuffer(sampleRate: number, hz: number, channels = 1, durationSeconds = 1): AudioBuffer {
    const length = Math.round(sampleRate * durationSeconds);
    const buffer = MockAudioBuffer.create(channels, length, sampleRate);
    for (let ch = 0; ch < channels; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < length; i++) {
            data[i] = 0.5 * Math.cos((2 * Math.PI * hz * i) / sampleRate + ch * 0.37);
        }
    }
    return buffer;
}

describe('resampleAudioBuffer', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        [44100, 1000],
        [44100, 10000],
        [44100, 18000],
        [44100, 20000],
        [88200, 1000],
        [88200, 10000],
        [88200, 18000],
        [88200, 20000],
        [96000, 1000],
        [96000, 10000],
        [96000, 18000],
        [96000, 20000],
    ])(
        'preserves %i Hz -> 48000 Hz passband at %i Hz within 0.1 dB with no false tone above -90 dB',
        async (inputRate, hz) => {
            const input = makeToneBuffer(inputRate, hz, 1, 0.75);
            const output = await resampleAudioBuffer({
                buffer: input,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
            });

            expect(output.sampleRate).toBe(48_000);
            expect(output.length).toBe(Math.round((input.length * 48_000) / inputRate));

            const inputRefDb = 20 * Math.log10(0.5);
            const spectrum = measureSpectrum(output.getChannelData(0), 48_000, hz);
            expect(Math.abs(spectrum.fundamentalDb - inputRefDb)).toBeLessThanOrEqual(0.1);
            expect(spectrum.maxSpuriousDb - inputRefDb).toBeLessThanOrEqual(-90);
        }
    );

    it.each([
        [88200, 24000],
        [88200, 25000],
        [88200, 32000],
        [96000, 24000],
        [96000, 26000],
        [96000, 36000],
    ])('rejects %i Hz -> 48000 Hz stopband alias at %i Hz by at least 90 dB', async (inputRate, hz) => {
        const input = makeToneBuffer(inputRate, hz, 1, 0.75);
        const output = await resampleAudioBuffer({
            buffer: input,
            targetSampleRate: 48_000,
            createBuffer: MockAudioBuffer.create,
        });

        const inputRefDb = 20 * Math.log10(0.5);
        const spectrum = measureSpectrum(output.getChannelData(0), 48_000, hz);
        expect(spectrum.maxTotalDb - inputRefDb).toBeLessThanOrEqual(-90);
    });

    it('returns the original buffer unchanged when sampleRate already matches or length is 0', async () => {
        const sameRate = makeToneBuffer(48_000, 1000, 2, 0.1);
        const empty = MockAudioBuffer.create(2, 0, 44_100);

        expect(
            await resampleAudioBuffer({
                buffer: sameRate,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
            })
        ).toBe(sameRate);
        expect(
            await resampleAudioBuffer({
                buffer: empty,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
            })
        ).toBe(empty);
    });

    it('preserves all channels (1, 2, 4) with distinct frequencies and exact frame count', async () => {
        const freqs = [1000, 3000, 5000, 7000];
        for (const channels of [1, 2, 4]) {
            const length = Math.round(44_100 * 0.5);
            const input = MockAudioBuffer.create(channels, length, 44_100);
            for (let ch = 0; ch < channels; ch++) {
                const hz = freqs[ch] ?? 1000;
                const data = input.getChannelData(ch);
                for (let i = 0; i < length; i++) {
                    data[i] = 0.5 * Math.cos((2 * Math.PI * hz * i) / 44_100);
                }
            }
            const output = await resampleAudioBuffer({
                buffer: input,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
            });
            expect(output.numberOfChannels).toBe(channels);
            expect(output.length).toBe(Math.round((input.length * 48_000) / 44_100));
            for (let ch = 0; ch < channels; ch++) {
                const expectedHz = freqs[ch] ?? 1000;
                const spectrum = measureSpectrum(output.getChannelData(ch), 48_000, expectedHz);
                const inputRefDb = 20 * Math.log10(0.5);
                expect(Math.abs(spectrum.fundamentalDb - inputRefDb)).toBeLessThanOrEqual(0.1);
                expect(spectrum.maxSpuriousDb - inputRefDb).toBeLessThanOrEqual(-90);
            }
        }
    });

    it('clamps non-empty downsampled buffers to at least 1 frame for spec-compliant createBuffer', async () => {
        function strictCreateBuffer(channels: number, length: number, sampleRate: number): AudioBuffer {
            if (length < 1) {
                throw new DOMException('length must be at least 1', 'NotSupportedError');
            }
            return MockAudioBuffer.create(channels, length, sampleRate);
        }

        const oneFrame192k = MockAudioBuffer.create(2, 1, 192_000);
        oneFrame192k.getChannelData(0)[0] = 0.5;
        const out48k = await resampleAudioBuffer({
            buffer: oneFrame192k,
            targetSampleRate: 48_000,
            createBuffer: strictCreateBuffer,
        });
        expect(out48k.length).toBe(1);
        expect(out48k.sampleRate).toBe(48_000);

        const oneFrame96k = MockAudioBuffer.create(1, 1, 96_000);
        oneFrame96k.getChannelData(0)[0] = 0.25;
        const out8k = await resampleAudioBuffer({
            buffer: oneFrame96k,
            targetSampleRate: 8_000,
            createBuffer: strictCreateBuffer,
        });
        expect(out8k.length).toBe(1);
        expect(out8k.sampleRate).toBe(8_000);
    });

    it('throws TypeError instead of clamping when computed output length is negative or non-finite', async () => {
        const input = MockAudioBuffer.create(1, 100, 44_100);
        await expect(
            resampleAudioBuffer({
                buffer: input,
                targetSampleRate: -48_000,
                createBuffer: MockAudioBuffer.create,
            })
        ).rejects.toThrow(TypeError);
        await expect(
            resampleAudioBuffer({
                buffer: input,
                targetSampleRate: Number.NEGATIVE_INFINITY,
                createBuffer: MockAudioBuffer.create,
            })
        ).rejects.toThrow(TypeError);
    });

    it('sanitizes NaN and Infinity input samples to finite output', async () => {
        const input = makeToneBuffer(44_100, 1000, 1, 0.1);
        const data = input.getChannelData(0);
        data[100] = Number.NaN;
        data[200] = Number.POSITIVE_INFINITY;
        data[300] = Number.NEGATIVE_INFINITY;

        const output = await resampleAudioBuffer({
            buffer: input,
            targetSampleRate: 48_000,
            createBuffer: MockAudioBuffer.create,
        });
        const outData = output.getChannelData(0);
        for (let i = 0; i < outData.length; i++) {
            expect(Number.isFinite(outData[i])).toBe(true);
        }
    });

    it('yields periodically on long buffers and cancels via AbortSignal or shouldContinue', async () => {
        // The 12 ms time slice is measured against the host clock; pin it so this
        // test exercises the block-count threshold deterministically on any runner.
        vi.spyOn(performance, 'now').mockReturnValue(0);
        const longInput = makeToneBuffer(44_100, 440, 1, 0.6); // ~28,800 output frames (> 4 * 4096)
        const yieldSpy = vi.fn(async () => {});

        await resampleAudioBuffer({
            buffer: longInput,
            targetSampleRate: 48_000,
            createBuffer: MockAudioBuffer.create,
            yieldToMainThread: yieldSpy,
        });
        expect(yieldSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

        // Short buffer (<= 4 * 4096 frames) does not yield unnecessarily
        const shortInput = makeToneBuffer(44_100, 440, 1, 0.1);
        const shortYield = vi.fn(async () => {});
        await resampleAudioBuffer({
            buffer: shortInput,
            targetSampleRate: 48_000,
            createBuffer: MockAudioBuffer.create,
            yieldToMainThread: shortYield,
        });
        expect(shortYield).not.toHaveBeenCalled();

        // AbortSignal cancels mid-conversion
        const controller = new AbortController();
        let yieldsBeforeAbort = 0;
        await expect(
            resampleAudioBuffer({
                buffer: longInput,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
                signal: controller.signal,
                yieldToMainThread: async () => {
                    yieldsBeforeAbort++;
                    controller.abort();
                },
            })
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(yieldsBeforeAbort).toBe(1);

        // shouldContinue cancels before starting
        await expect(
            resampleAudioBuffer({
                buffer: longInput,
                targetSampleRate: 48_000,
                createBuffer: MockAudioBuffer.create,
                shouldContinue: () => false,
            })
        ).rejects.toMatchObject({ name: 'AbortError' });
    });
});
