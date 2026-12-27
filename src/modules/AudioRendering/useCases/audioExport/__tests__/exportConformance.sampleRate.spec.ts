// @vitest-environment node
/**
 * NIGHTLY-ONLY conformance suite for the export sample-rate converter.
 *
 * PR CI must not run it: it renders sweeps through every ordered rate pair and measures them.
 * The gate is off by default, so a normal `pnpm test:run` collects zero cases here and loads no
 * product code (the product is imported inside `beforeAll`, behind the gate). The nightly job
 * sets `SOURDAW_EXPORT_CONFORMANCE=1`. To run it locally:
 *
 *   SOURDAW_EXPORT_CONFORMANCE=1 node scripts/resourceGuard.ts --profile focused --show-output -- \
 *       pnpm test:run src/modules/AudioRendering/useCases/audioExport/__tests__/exportConformance.sampleRate.spec.ts
 *
 * Thresholds. The conversion is held to the low-pass filter that AES17 puts in front of a
 * measurement: AES17-1998 (r2004) section 4.2.1.1 and 4.2.1.2. Pass-band response deviates by no
 * more than 0.1 dB from 10 Hz up to the upper band edge, and the stop band, f > (sampling
 * frequency - upper band edge), is attenuated by at least 60 dB. The upper band edge is
 * min(20 kHz, 0.45 * min(fs_in, fs_out)).
 *
 * The delivery rejection cases hold the converter to DELIVERY_REJECTION_DB (-90 dB): aliases from
 * inputs at or above the output Nyquist when downsampling, and images when upsampling. This is
 * Sourdaw's own delivery target, stricter than AES17, which leaves
 * (Nyquist .. fs - upper band edge) unspecified.
 *
 * Every measurement reads the bytes `streamExport` wrote for a 32-bit float mono WAV target
 * (no dither, no quantisation), decoded with the shipped symphonia decoder.
 *
 * Runtime budget: the whole spec stays under about a minute on a laptop. Each pair renders one
 * 1.5 s pass-band sweep (shared with the imaging check) and, when downsampling, one 1.5 s alias
 * sweep, plus the delivery rejection renders; the converter's windowed-sinc convolution (146 to 318
 * taps per output frame, by rate pair) dominates the cost.
 */
import { beforeAll, describe, expect, it } from 'vitest';

import {
    bandPower,
    decodeBytes,
    deliveryTarget,
    exponentialSweep,
    exportBytes,
    fitSine,
    loadShippedDecoder,
    pcmSource,
    reportMeasurement,
    sampleSweep,
    sine,
    toDb,
    type ExponentialSweep,
    type ShippedDecoder,
} from './exportConformanceFixtures';

const RATES = [44100, 48000, 88200, 96000] as const;
const PAIRS: [number, number][] = RATES.flatMap((input) =>
    RATES.filter((output) => output !== input).map((output): [number, number] => [input, output])
);
const UP_PAIRS = PAIRS.filter(([input, output]) => output > input);
const DOWN_PAIRS = PAIRS.filter(([input, output]) => output < input);

const AMPLITUDE = 0.5;
const TONE_POWER = (AMPLITUDE * AMPLITUDE) / 2;
const SWEEP_SECONDS = 1.5;
const WINDOW = 2048;
const EDGE_SKIP = 256;
// The pass-band gain is fitted over short, overlapping windows. A window is only measured when its
// highest instantaneous frequency is within the band, so the window centre sits half a window below
// the edge; a short window keeps that gap (the top of the band) small: at the sweep's rate of about
// five e-folds per second, 256 frames at 44.1 kHz span under 3% of frequency.
const PASSBAND_WINDOW = 256;
const PASSBAND_HOP = 64;
const SWEEP_OVERSHOOT = 1.06;
const MIN_EDGE_COVERAGE = 0.97;
const PASSBAND_TOLERANCE_DB = 0.1;
const STOPBAND_DB = -60;
/** Sourdaw's delivery target for alias and image rejection, in dB relative to the input tone. */
const DELIVERY_REJECTION_DB = -90;
/** Upsampler test tones, as fractions of the input Nyquist. */
const IMAGE_TONE_FRACTIONS = [0.92, 0.95, 0.97, 0.99, 0.998];
const IMAGE_TONE_SECONDS = 0.25;
const IMAGE_EDGE_SKIP = 512;
/** Above this fraction the converter's transition band removes the tone itself, so no level is expected. */
const IMAGE_TONE_AUDIBLE_FRACTION = 0.97;
const TIMEOUT = 120_000;

function upperBandEdge(input: number, output: number): number {
    return Math.min(20000, 0.45 * Math.min(input, output));
}

/** The image band of an upsampler is empty when the input minus the band edge is above the output Nyquist. */
function imageBand(input: number, output: number) {
    return { lowHz: input - upperBandEdge(input, output), highHz: output / 2 };
}

/** The first frequency an alias sweep has to reach is the stop-band start, if the input can carry one. */
function aliasSweepRange(input: number, output: number) {
    return { f0: output - upperBandEdge(input, output), f1: 0.98 * (input / 2) };
}

const IMAGING_PAIRS = UP_PAIRS.filter(([input, output]) => {
    const band = imageBand(input, output);
    return band.lowHz < band.highHz;
});
const ALIASING_PAIRS = DOWN_PAIRS.filter(([input, output]) => {
    const range = aliasSweepRange(input, output);
    return range.f0 < range.f1;
});

async function loadProduct() {
    return import('../streamExport');
}

describe.runIf(process.env.SOURDAW_EXPORT_CONFORMANCE === '1')('export conformance: sample-rate conversion', () => {
    let product: Awaited<ReturnType<typeof loadProduct>>;
    let decoder: ShippedDecoder;

    beforeAll(async () => {
        product = await loadProduct();
        decoder = await loadShippedDecoder();
    });

    /** Export a mono float `samples` at `input` Hz as a WAV at `output` Hz, decoded back. */
    async function convert(input: number, output: number, samples: Float32Array) {
        const { bytes } = await exportBytes({
            streamExport: product.streamExport,
            target: deliveryTarget({
                format: 'wav',
                sampleRate: output,
                channels: 1,
                bitDepth: 32,
                dither: { mode: 'none' },
            }),
            source: pcmSource([samples], input),
        });
        const decoded = decodeBytes(decoder, bytes);
        expect(decoded.channels).toBe(1);
        expect(decoded.sampleRate).toBe(output);
        expect(decoded.frames).toBe(decoded.totalFrames);
        return decoded.planar[0]!;
    }

    // The pass-band sweep of a pair feeds three cases (length, pass band, imaging); render it once.
    const passbandRuns = new Map<
        string,
        Promise<{ sweep: ExponentialSweep; inputFrames: number; output: Float32Array }>
    >();
    function passbandRun(input: number, output: number) {
        const key = `${input}:${output}`;
        let run = passbandRuns.get(key);
        if (!run) {
            run = (async () => {
                // The sweep runs past the band edge so that windows ending at the edge exist; only windows
                // whose highest instantaneous frequency is within the band are measured.
                const sweep = exponentialSweep({
                    f0: 10,
                    f1: SWEEP_OVERSHOOT * upperBandEdge(input, output),
                    duration: SWEEP_SECONDS,
                });
                const inputFrames = Math.round(SWEEP_SECONDS * input);
                const samples = sampleSweep({ sweep, amplitude: AMPLITUDE, rate: input, frames: inputFrames });
                return { sweep, inputFrames, output: await convert(input, output, samples) };
            })();
            passbandRuns.set(key, run);
        }
        return run;
    }

    /** Window starts away from both file edges, keeping those whose last frame is still in the band. */
    function windowStarts(input: {
        frames: number;
        window: number;
        hop: number;
        sweep: ExponentialSweep;
        rate: number;
        maxHz: number;
    }): number[] {
        const { frames, window, hop, sweep, rate, maxHz } = input;
        const starts: number[] = [];
        for (let start = EDGE_SKIP; start + window <= frames - EDGE_SKIP; start += hop) {
            if (sweep.frequencyAt((start + window - 1) / rate) <= maxHz) {
                starts.push(start);
            }
        }
        return starts;
    }

    it.each(PAIRS)(
        'writes Math.round(length * out / in) frames, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            const { inputFrames, output: converted } = await passbandRun(input, output);
            // The product's law: the converted length is the input length scaled by the rate ratio, rounded.
            expect(converted.length).toBe(Math.round((inputFrames * output) / input));
        }
    );

    it.each(PAIRS)(
        'stays within 0.1 dB from 10 Hz to the upper band edge, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            const { sweep, output: converted } = await passbandRun(input, output);
            const edge = upperBandEdge(input, output);
            let worstDb = 0;
            let worstHz = 0;
            let highestCentreHz = 0;
            const starts = windowStarts({
                frames: converted.length,
                window: PASSBAND_WINDOW,
                hop: PASSBAND_HOP,
                sweep,
                rate: output,
                maxHz: edge,
            });
            for (const start of starts) {
                // Zero-delay kernel: output frame m sits at t = m / out, so the analytic sweep at the
                // output rate is the reference and the fitted gain is the filter's response there.
                let cross = 0;
                let energy = 0;
                for (let frame = start; frame < start + PASSBAND_WINDOW; frame++) {
                    const reference = AMPLITUDE * Math.sin(sweep.phaseAt(frame / output));
                    cross += converted[frame]! * reference;
                    energy += reference * reference;
                }
                const centreHz = sweep.frequencyAt((start + PASSBAND_WINDOW / 2) / output);
                // A zero or negative projection (inverted polarity, a phase fault) has no decibel value;
                // log10 would return NaN, which never wins the worst-window comparison below.
                const gain = cross / energy;
                expect(gain, `${input}->${output}: gain at ${centreHz.toFixed(0)} Hz`).toBeGreaterThan(0);
                const deviationDb = 20 * Math.log10(gain);
                highestCentreHz = Math.max(highestCentreHz, centreHz);
                if (Math.abs(deviationDb) > Math.abs(worstDb)) {
                    worstDb = deviationDb;
                    worstHz = centreHz;
                }
            }
            reportMeasurement(
                `pass band ${input}->${output}`,
                `worst window ${worstDb.toFixed(6)} dB at ${worstHz.toFixed(0)} Hz; ` +
                    `${starts.length} windows up to ${highestCentreHz.toFixed(0)} Hz of ${edge.toFixed(0)} Hz`
            );
            // Coverage guard: the top of the band must be measured, or the sweep silently stops short.
            expect(highestCentreHz).toBeGreaterThanOrEqual(MIN_EDGE_COVERAGE * edge);
            expect(
                Math.abs(worstDb),
                `${input}->${output}: ${worstDb.toFixed(6)} dB at ${worstHz.toFixed(0)} Hz`
            ).toBeLessThanOrEqual(PASSBAND_TOLERANCE_DB);
        }
    );

    it.each(IMAGING_PAIRS)(
        'keeps images above (in - band edge) at least 60 dB down, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            const { sweep, output: converted } = await passbandRun(input, output);
            const { lowHz, highHz } = imageBand(input, output);
            let worstDb = Number.NEGATIVE_INFINITY;
            let worstHz = 0;
            // Only windows in which the tone is within the pass band: a tone in the transition band has
            // its image just under the stop-band start, which Hann leakage could smear into the band.
            const starts = windowStarts({
                frames: converted.length,
                window: WINDOW,
                hop: WINDOW,
                sweep,
                rate: output,
                maxHz: upperBandEdge(input, output),
            });
            for (const start of starts) {
                const power = bandPower({ signal: converted, start, segment: WINDOW, rate: output, lowHz, highHz });
                const levelDb = toDb(power / TONE_POWER);
                if (levelDb > worstDb) {
                    worstDb = levelDb;
                    worstHz = sweep.frequencyAt((start + WINDOW / 2) / output);
                }
            }
            reportMeasurement(
                `imaging ${input}->${output}`,
                `worst ${worstDb.toFixed(2)} dB re tone (band ${lowHz.toFixed(0)}..${highHz.toFixed(0)} Hz) while the tone is at ${worstHz.toFixed(0)} Hz`
            );
            expect(
                worstDb,
                `${input}->${output}: ${worstDb.toFixed(2)} dB with the tone at ${worstHz.toFixed(0)} Hz`
            ).toBeLessThanOrEqual(STOPBAND_DB);
        }
    );

    it.each(ALIASING_PAIRS)(
        'attenuates inputs above (out - band edge) by at least 60 dB, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            const { f0, f1 } = aliasSweepRange(input, output);
            const sweep = exponentialSweep({ f0, f1, duration: SWEEP_SECONDS });
            const samples = sampleSweep({
                sweep,
                amplitude: AMPLITUDE,
                rate: input,
                frames: Math.round(SWEEP_SECONDS * input),
            });
            const converted = await convert(input, output, samples);
            let worstDb = Number.NEGATIVE_INFINITY;
            let worstHz = 0;
            const starts = windowStarts({
                frames: converted.length,
                window: WINDOW,
                hop: WINDOW,
                sweep,
                rate: output,
                maxHz: Number.POSITIVE_INFINITY,
            });
            for (const start of starts) {
                let sum = 0;
                for (let frame = start; frame < start + WINDOW; frame++) {
                    sum += converted[frame]! * converted[frame]!;
                }
                const levelDb = toDb(sum / WINDOW / TONE_POWER);
                if (levelDb > worstDb) {
                    worstDb = levelDb;
                    // Input and output share one clock (frame / out equals frame' / in), so the sweep reads the same.
                    worstHz = sweep.frequencyAt((start + WINDOW / 2) / output);
                }
            }
            reportMeasurement(
                `aliasing ${input}->${output}`,
                `worst ${worstDb.toFixed(2)} dB re tone with the input at ${worstHz.toFixed(0)} Hz`
            );
            expect(
                worstDb,
                `${input}->${output}: ${worstDb.toFixed(2)} dB with the input at ${worstHz.toFixed(0)} Hz`
            ).toBeLessThanOrEqual(STOPBAND_DB);
        }
    );

    it.each(DOWN_PAIRS)(
        'rejects every input from the output Nyquist up by at least 90 dB, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            const sweep = exponentialSweep({ f0: output / 2, f1: 0.98 * (input / 2), duration: SWEEP_SECONDS });
            const samples = sampleSweep({
                sweep,
                amplitude: AMPLITUDE,
                rate: input,
                frames: Math.round(SWEEP_SECONDS * input),
            });
            const converted = await convert(input, output, samples);
            let worstDb = Number.NEGATIVE_INFINITY;
            let worstHz = 0;
            let highestAboveHz: number | undefined;
            const starts = windowStarts({
                frames: converted.length,
                window: WINDOW,
                hop: WINDOW,
                sweep,
                rate: output,
                maxHz: Number.POSITIVE_INFINITY,
            });
            expect(starts.length).toBeGreaterThan(0);
            for (const start of starts) {
                let sum = 0;
                for (let frame = start; frame < start + WINDOW; frame++) {
                    sum += converted[frame]! * converted[frame]!;
                }
                const levelDb = toDb(sum / WINDOW / TONE_POWER);
                const inputHz = sweep.frequencyAt((start + WINDOW / 2) / output);
                // NaN never wins the worst-window comparison, so it has to fail here.
                expect(levelDb).not.toBeNaN();
                if (levelDb > worstDb) {
                    worstDb = levelDb;
                    worstHz = inputHz;
                }
                if (levelDb > DELIVERY_REJECTION_DB) {
                    highestAboveHz = inputHz;
                }
            }
            const highestAbove = highestAboveHz === undefined ? 'none' : `${highestAboveHz.toFixed(0)} Hz`;
            reportMeasurement(
                `delivery alias ${input}->${output}`,
                `worst ${worstDb.toFixed(2)} dB re tone with the input at ${worstHz.toFixed(0)} Hz; ` +
                    `highest input above ${DELIVERY_REJECTION_DB} dB: ${highestAbove}`
            );
            expect(
                worstDb,
                `${input}->${output}: ${worstDb.toFixed(2)} dB with the input at ${worstHz.toFixed(0)} Hz`
            ).toBeLessThanOrEqual(DELIVERY_REJECTION_DB);
        }
    );

    it.each(UP_PAIRS)(
        'keeps images of tones near the input Nyquist at least 90 dB down, %i -> %i Hz',
        { timeout: TIMEOUT },
        async (input, output) => {
            let worstDb = Number.NEGATIVE_INFINITY;
            let worstHz = 0;
            let quietestToneAmplitude = Number.POSITIVE_INFINITY;
            for (const fraction of IMAGE_TONE_FRACTIONS) {
                const hz = fraction * (input / 2);
                // The first image of the tone must be representable at the output, or nothing is measured.
                expect(input - hz).toBeLessThan(output / 2);
                const samples = sine({
                    amplitude: AMPLITUDE,
                    hz,
                    rate: input,
                    frames: Math.round(IMAGE_TONE_SECONDS * input),
                });
                const converted = await convert(input, output, samples);
                const length = converted.length - 2 * IMAGE_EDGE_SKIP;
                const fit = fitSine({ signal: converted, start: IMAGE_EDGE_SKIP, length, hz, rate: output });
                const step = (2 * Math.PI * hz) / output;
                let sum = 0;
                for (let frame = IMAGE_EDGE_SKIP; frame < IMAGE_EDGE_SKIP + length; frame++) {
                    const tone = fit.sin * Math.sin(step * frame) + fit.cos * Math.cos(step * frame);
                    sum += (converted[frame]! - tone) ** 2;
                }
                const levelDb = toDb(sum / length / TONE_POWER);
                expect(levelDb).not.toBeNaN();
                if (fraction <= IMAGE_TONE_AUDIBLE_FRACTION) {
                    quietestToneAmplitude = Math.min(quietestToneAmplitude, fit.amplitude);
                }
                if (levelDb > worstDb) {
                    worstDb = levelDb;
                    worstHz = hz;
                }
            }
            reportMeasurement(
                `delivery image ${input}->${output}`,
                `worst ${worstDb.toFixed(2)} dB re tone with the tone at ${worstHz.toFixed(0)} Hz`
            );
            // A silent output leaves no residual, so the tone itself has to come through.
            expect(quietestToneAmplitude).toBeGreaterThanOrEqual(0.1 * AMPLITUDE);
            expect(
                worstDb,
                `${input}->${output}: ${worstDb.toFixed(2)} dB with the tone at ${worstHz.toFixed(0)} Hz`
            ).toBeLessThanOrEqual(DELIVERY_REJECTION_DB);
        }
    );

    it('has a stop band to check for every pair except the ones where the standard leaves it empty', () => {
        // Where the band is empty (the stop band starts above the Nyquist the signal can reach) the
        // AES17 stop-band condition is vacuous, so the case is not run; an unexpected change in
        // that list means a pair stopped being measured.
        const vacuousImaging = UP_PAIRS.filter((pair) => !IMAGING_PAIRS.includes(pair));
        const vacuousAliasing = DOWN_PAIRS.filter((pair) => !ALIASING_PAIRS.includes(pair));
        expect({ vacuousImaging, vacuousAliasing }).toEqual({
            vacuousImaging: [
                [44100, 48000],
                [88200, 96000],
            ],
            vacuousAliasing: [
                [48000, 44100],
                [96000, 88200],
            ],
        });
    });
});
