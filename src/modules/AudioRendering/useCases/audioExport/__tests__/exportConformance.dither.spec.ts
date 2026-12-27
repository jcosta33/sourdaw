// @vitest-environment node
/**
 * NIGHTLY-ONLY conformance suite for the TPDF dither of the export path.
 *
 * PR CI must not run it: it exports and measures several million samples, and a statistical
 * conformance claim does not belong on the merge-blocking path. The gate is off by default,
 * so a normal `pnpm test:run` collects zero cases here and loads no product code (the
 * product is imported inside `beforeAll`, behind the gate). The nightly job sets
 * `SOURDAW_EXPORT_CONFORMANCE=1`. To run it locally:
 *
 *   SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *       pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.dither.spec.ts
 *
 * Every measurement is taken from the bytes `streamExport` wrote for a WAV target, decoded
 * with the shipped symphonia decoder. The decoder reads an integer sample as `int / 2^(b-1)`
 * (symmetric law), so the error of a sample is `decoded * 2^(b-1) - source * 2^(b-1)`, in LSB.
 *
 * Reference. TPDF dither of 2 LSB peak-to-peak makes the first and second moments of the total
 * quantisation error independent of the signal:
 *   - R. A. Wannamaker, S. P. Lipshitz, J. Vanderkooy, "A Theory of Non-Subtractive Dither",
 *     IEEE Trans. Signal Processing 48(2), 2000.
 *   - S. P. Lipshitz, R. A. Wannamaker, J. Vanderkooy, "Quantization and Dither: A Theoretical
 *     Survey", J. Audio Eng. Soc. 40(5), 1992.
 * The total error variance is Delta^2/4 (Delta^2/12 from quantisation plus Delta^2/6 from the
 * dither, Delta = 1 LSB), so the RMS error is 0.5 LSB, with a white spectrum and no dependence
 * on the signal level. RPDF dither, by contrast, leaves noise modulation in the second moment.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
    createRng,
    dc,
    decodeBytes,
    deliveryTarget,
    exportBytes,
    fitSine,
    loadShippedDecoder,
    mean,
    pcmSource,
    psdBandMean,
    ramp,
    removeSine,
    reportMeasurement,
    rms,
    sine,
    toDb,
    variance,
    welchPsd,
    type DitherSettings,
    type ShippedDecoder,
} from './exportConformanceFixtures';

const RATE = 48000;
const FRAMES = 2 ** 18;
const SEED = 0x5eed1234;
const TIMEOUT = 60_000;

// The product is loaded only here, and only when the gate is open.
async function loadProduct() {
    return import('../streamExport');
}

type LevelCase = { bitDepth: 16 | 24; dither: DitherSettings; label: string };
type FloatCase = { label: string; dither: DitherSettings };

const LEVEL_CASES: readonly LevelCase[] = [
    { bitDepth: 16, dither: { mode: 'tpdf', seed: SEED }, label: 'seeded' },
    { bitDepth: 24, dither: { mode: 'tpdf', seed: SEED }, label: 'seeded' },
    { bitDepth: 16, dither: { mode: 'tpdf' }, label: 'unseeded default' },
    { bitDepth: 24, dither: { mode: 'tpdf' }, label: 'unseeded default' },
];

const FLOAT_CASES: readonly FloatCase[] = [
    { label: 'dither tpdf with a seed', dither: { mode: 'tpdf', seed: SEED } },
    { label: 'dither tpdf, default seed', dither: { mode: 'tpdf' } },
];

describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')('export conformance: TPDF dither', () => {
    let product: Awaited<ReturnType<typeof loadProduct>>;
    let decoder: ShippedDecoder;

    beforeAll(async () => {
        product = await loadProduct();
        decoder = await loadShippedDecoder();
    });

    /** Export mono `samples` as a WAV through `streamExport` and decode the written bytes. */
    async function exportMono(input: { samples: Float32Array; bitDepth: 16 | 24 | 32; dither: DitherSettings }) {
        const { bytes } = await exportBytes({
            streamExport: product.streamExport,
            target: deliveryTarget({
                format: 'wav',
                sampleRate: RATE,
                channels: 1,
                bitDepth: input.bitDepth,
                dither: input.dither,
            }),
            source: pcmSource([input.samples], RATE),
        });
        const decoded = decodeBytes(decoder, bytes);
        expect(decoded.channels).toBe(1);
        expect(decoded.sampleRate).toBe(RATE);
        expect(decoded.totalFrames).toBe(input.samples.length);
        return decoded.planar[0]!;
    }

    /** Decoded minus ideal, in LSB of the written bit depth (symmetric `2^(b-1)` law). */
    function errorInLsb(source: Float32Array, decoded: Float32Array, bitDepth: number): Float64Array {
        const scale = 2 ** (bitDepth - 1);
        return Float64Array.from(source, (value, index) => decoded[index]! * scale - value * scale);
    }

    describe('error level', () => {
        // A -60 dBFS 997 Hz sine at 48 kHz, 2^18 frames: low enough that the quantiser sees
        // many LSB transitions, far from clipping.
        const lowLevel = sine({ amplitude: 0.001, hz: 997, rate: RATE, frames: FRAMES });

        it.each(LEVEL_CASES)(
            'has 0.5 LSB RMS error and no DC offset at $bitDepth-bit ($label)',
            { timeout: TIMEOUT },
            async ({ bitDepth, dither, label }) => {
                const decoded = await exportMono({ samples: lowLevel, bitDepth, dither });
                const error = errorInLsb(lowLevel, decoded, bitDepth);
                const errorRms = rms(error);
                const errorMean = mean(error);
                reportMeasurement(
                    `level ${bitDepth}-bit ${label}`,
                    `rms=${errorRms.toFixed(4)} LSB mean=${errorMean.toFixed(5)} LSB`
                );
                expect(errorRms).toBeGreaterThanOrEqual(0.5 * 0.95);
                expect(errorRms).toBeLessThanOrEqual(0.5 * 1.05);
                expect(Math.abs(errorMean)).toBeLessThan(0.02);
            }
        );
    });

    describe('no noise modulation', () => {
        // This is the property that separates TPDF from RPDF: with RPDF the error variance
        // swings between Delta^2/12 and Delta^2/4 with the signal's position in the step.
        // With TPDF it is Delta^2/4 = 0.25 LSB^2 wherever the signal sits.
        const EXPECTED_VARIANCE = 0.25;
        const STATIC_FRAMES = 2 ** 17;

        it.each([16, 24] as const)(
            'keeps the error variance identical at static DC offsets of 0, 0.25, 0.5 and 0.75 LSB (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const scale = 2 ** (bitDepth - 1);
                const variances: number[] = [];
                for (const offsetLsb of [0, 0.25, 0.5, 0.75]) {
                    // offset / 2^(b-1) is a power-of-two multiple, so it is exact in Float32.
                    const samples = dc(offsetLsb / scale, STATIC_FRAMES);
                    const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'tpdf', seed: SEED } });
                    const error = errorInLsb(samples, decoded, bitDepth);
                    variances.push(variance(error));
                    reportMeasurement(
                        `static DC ${offsetLsb} LSB ${bitDepth}-bit`,
                        `variance=${variance(error).toFixed(5)} LSB^2 mean=${mean(error).toFixed(5)} LSB`
                    );
                    expect(Math.abs(mean(error))).toBeLessThan(0.02);
                }
                const centre = mean(variances);
                for (const value of variances) {
                    expect(Math.abs(value / centre - 1)).toBeLessThanOrEqual(0.05);
                    expect(Math.abs(value / EXPECTED_VARIANCE - 1)).toBeLessThanOrEqual(0.05);
                }
            }
        );

        it.each([16, 24] as const)(
            'keeps the error variance identical along a slow ramp across several LSB (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const scale = 2 ** (bitDepth - 1);
                // -4 .. +4 LSB over the whole export: each eighth sweeps one LSB, so every
                // block visits every fractional position of the quantiser step.
                const samples = ramp(-4 / scale, 4 / scale, FRAMES);
                const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'tpdf', seed: SEED } });
                const error = errorInLsb(samples, decoded, bitDepth);
                const blocks = 8;
                const blockLength = FRAMES / blocks;
                const variances = Array.from({ length: blocks }, (_, block) =>
                    variance(error.subarray(block * blockLength, (block + 1) * blockLength))
                );
                reportMeasurement(
                    `ramp ${bitDepth}-bit`,
                    `block variances=${variances.map((value) => value.toFixed(4)).join(', ')} LSB^2`
                );
                const centre = mean(variances);
                for (const value of variances) {
                    expect(Math.abs(value / centre - 1)).toBeLessThanOrEqual(0.05);
                    expect(Math.abs(value / EXPECTED_VARIANCE - 1)).toBeLessThanOrEqual(0.05);
                }
            }
        );
    });

    describe('white error spectrum', () => {
        it.each([16, 24] as const)(
            'spreads the error evenly over eight equal bands (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const samples = sine({ amplitude: 0.001, hz: 997, rate: RATE, frames: FRAMES });
                const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'tpdf', seed: SEED } });
                const error = errorInLsb(samples, decoded, bitDepth);
                const psd = welchPsd(error, 4096, RATE);
                const overall = psdBandMean(psd, RATE, 0, RATE / 2);
                const bandWidth = RATE / 2 / 8;
                const deviations = Array.from({ length: 8 }, (_, band) =>
                    toDb(psdBandMean(psd, RATE, band * bandWidth, (band + 1) * bandWidth) / overall)
                );
                reportMeasurement(
                    `white spectrum ${bitDepth}-bit`,
                    `band deviations from the mean (dB)=${deviations.map((value) => value.toFixed(3)).join(', ')}`
                );
                for (const deviation of deviations) {
                    expect(Math.abs(deviation)).toBeLessThanOrEqual(0.5);
                }
            }
        );
    });

    describe('no harmonic distortion', () => {
        // Math. A least-squares sine fit over N frames at one frequency is a filter of
        // equivalent noise bandwidth ENBW = fs / N. White noise of one-sided PSD S (units^2/Hz)
        // therefore shows up in the fitted power (a^2 + b^2) / 2 as S * ENBW (expected value
        // 2 sigma^2 / N). The floor for each harmonic is the measured error PSD level times the
        // ENBW of the fit that measured it. A single fit of white noise is exponentially
        // distributed (it exceeds twice its mean 13% of the time), so the powers of 32
        // equal segments are averaged: the noise estimate then scatters by about +-1 dB and a
        // real harmonic more than 3 dB above the floor is not a statistical accident.
        // The fundamental is fitted over the whole record and subtracted first, so its
        // rectangular-window leakage cannot masquerade as a harmonic.
        const FUNDAMENTAL_HZ = 997;
        const SEGMENTS = 32;
        const SEGMENT_LENGTH = FRAMES / SEGMENTS;

        it.each([16, 24] as const)(
            'keeps harmonics 2 to 5 of a -20 dBFS sine within 3 dB of the noise floor (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const samples = sine({ amplitude: 0.1, hz: FUNDAMENTAL_HZ, rate: RATE, frames: FRAMES });
                const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'tpdf', seed: SEED } });
                const scale = 2 ** (bitDepth - 1);
                const output = Float64Array.from(decoded, (value) => value * scale);
                const errorPsd = welchPsd(errorInLsb(samples, decoded, bitDepth), 4096, RATE);
                const floorPsd = psdBandMean(errorPsd, RATE, 0, RATE / 2);
                const floorPower = (floorPsd * RATE) / SEGMENT_LENGTH;
                const fundamental = fitSine({
                    signal: output,
                    start: 0,
                    length: FRAMES,
                    hz: FUNDAMENTAL_HZ,
                    rate: RATE,
                });
                const residual = removeSine({
                    signal: output,
                    hz: FUNDAMENTAL_HZ,
                    rate: RATE,
                    sin: fundamental.sin,
                    cos: fundamental.cos,
                });
                const excessDb: number[] = [];
                for (const harmonic of [2, 3, 4, 5]) {
                    let total = 0;
                    for (let segment = 0; segment < SEGMENTS; segment++) {
                        total += fitSine({
                            signal: residual,
                            start: segment * SEGMENT_LENGTH,
                            length: SEGMENT_LENGTH,
                            hz: harmonic * FUNDAMENTAL_HZ,
                            rate: RATE,
                        }).power;
                    }
                    excessDb.push(toDb(total / SEGMENTS / floorPower));
                }
                reportMeasurement(
                    `harmonics ${bitDepth}-bit`,
                    `H2..H5 above the noise floor (dB)=${excessDb.map((value) => value.toFixed(2)).join(', ')} ` +
                        `(floor ${floorPower.toExponential(3)} LSB^2 per fit)`
                );
                for (const value of excessDb) {
                    expect(value).toBeLessThanOrEqual(3);
                }
            }
        );
    });

    describe('dither off', () => {
        it.each([16, 24] as const)(
            'rounds to the nearest step with no more than 0.5 LSB error (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const samples = sine({ amplitude: 0.001, hz: 997, rate: RATE, frames: FRAMES });
                const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'none' } });
                const error = errorInLsb(samples, decoded, bitDepth);
                let worst = 0;
                for (const value of error) {
                    worst = Math.max(worst, Math.abs(value));
                }
                reportMeasurement(`dither off ${bitDepth}-bit`, `max |error|=${worst.toFixed(6)} LSB`);
                expect(worst).toBeLessThanOrEqual(0.5);
            }
        );

        it.each([16, 24] as const)(
            'quantises a static 0.25 LSB input to one constant with zero variance (%i-bit)',
            { timeout: TIMEOUT },
            async (bitDepth) => {
                const samples = dc(0.25 / 2 ** (bitDepth - 1), 2 ** 16);
                const decoded = await exportMono({ samples, bitDepth, dither: { mode: 'none' } });
                expect(new Set(decoded).size).toBe(1);
                expect(variance(errorInLsb(samples, decoded, bitDepth))).toBe(0);
            }
        );
    });

    describe('float output', () => {
        // 32-bit float is not a bit-depth reduction: dither must not touch it. A sine plus
        // seeded noise fills the whole float32 mantissa, peak 0.9 <= 1 so no peak gain applies.
        const rng = createRng(0xf10a7);
        const tone = sine({ amplitude: 0.5, hz: 997, rate: RATE, frames: 2 ** 16 });
        const source = Float32Array.from(tone, (value) => value + 0.4 * (2 * rng() - 1));

        it.each(FLOAT_CASES)(
            'decodes bit-identical to the Float32 source with $label',
            { timeout: TIMEOUT },
            async ({ dither }) => {
                let peak = 0;
                for (const value of source) {
                    peak = Math.max(peak, Math.abs(value));
                }
                expect(peak).toBeLessThanOrEqual(1);
                const decoded = await exportMono({ samples: source, bitDepth: 32, dither });
                expect(decoded.length).toBe(source.length);
                // Compare raw bit patterns so that -0 versus 0 or a one-ulp change cannot hide.
                const sourceBits = new Uint32Array(source.buffer, source.byteOffset, source.length);
                const decodedBits = new Uint32Array(decoded.buffer, decoded.byteOffset, decoded.length);
                let mismatches = 0;
                for (let index = 0; index < source.length; index++) {
                    if (sourceBits[index] !== decodedBits[index]) {
                        mismatches++;
                    }
                }
                expect(mismatches).toBe(0);
            }
        );
    });
});
