// @vitest-environment node
import { readFileSync } from 'node:fs';

// The package's "main" CJS bundle exposes no runtime exports under Node SSR
// resolution; the ESM build (what Vite serves the app) does.
import {
    FaustMonoDspGenerator,
    type FaustMonoDspGenerator as FaustMonoDspGeneratorType,
} from '@grame/faustwasm/dist/esm/index.js';
import { describe, expect, it, beforeAll } from 'vitest';

import { loadFaustCompilerForSpec } from '../../../testing/loadFaustCompilerForSpec';

/**
 * Behavior proof for stereo-widener.dsp (#3728):
 * The previous dynamic ducker computed an envelope from a lowpass filter and
 * multiplied the unfiltered side by (1.0 - duck). That ducked full-band side
 * dynamically based on amplitude (failing at quiet levels, inverting/amplifying
 * at hot levels).
 *
 * The fix implements a true crossover highpass filter on the side signal:
 * frequencies below mono_bass are filtered out regardless of amplitude,
 * high frequencies pass intact, and mono_bass = 0 maintains exact identity.
 */

const DSP_FILE = 'src/modules/PluginHost/useCases/faustEngine/dsp/stereo-widener.dsp';
const COMPILE_TIMEOUT_MS = 120_000;

const SAMPLE_RATE = 48_000;
const BLOCK_SIZE = 512;
const TOTAL_S = 1.0;
/** Measure steady state past initial filter settling. */
const MEASURE_FROM_S = 0.2;

const PREFIX = '/stereo-widener';

type Settings = Record<string, number>;
type ParamChange = { frame: number; name: string; value: number };

async function renderStereo(
    generator: FaustMonoDspGeneratorType,
    channels: readonly [(n: number) => number, (n: number) => number],
    settings: Settings,
    changes: readonly ParamChange[] = []
): Promise<{ left: Float32Array; right: Float32Array }> {
    const processor = await generator.createOfflineProcessor(SAMPLE_RATE, BLOCK_SIZE);
    processor.start();
    for (const [name, value] of Object.entries(settings)) {
        processor.setParamValue(`${PREFIX}/${name}`, value);
    }

    const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(BLOCK_SIZE));
    const block = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(BLOCK_SIZE));

    const total = TOTAL_S * SAMPLE_RATE;
    const left = new Float32Array(total);
    const right = new Float32Array(total);
    for (let start = 0; start < total; start += BLOCK_SIZE) {
        for (const change of changes.filter((entry) => entry.frame === start)) {
            processor.setParamValue(`${PREFIX}/${change.name}`, change.value);
        }
        for (const [channelIndex, channel] of inputs.entries()) {
            const source = channels[channelIndex];
            if (!source) {
                continue;
            }
            for (let i = 0; i < BLOCK_SIZE; i++) {
                channel[i] = source(start + i);
            }
        }
        processor.compute(inputs, block);
        for (let i = 0; i < BLOCK_SIZE; i++) {
            left[start + i] = block[0]?.[i] ?? 0;
            right[start + i] = block[1]?.[i] ?? 0;
        }
    }
    return { left, right };
}

function rms(signal: Float32Array, fromSample: number, toSample: number): number {
    let energy = 0;
    for (let i = fromSample; i < toSample; i++) {
        const sample = signal[i] ?? 0;
        energy += sample * sample;
    }
    return Math.sqrt(energy / (toSample - fromSample));
}

/** The largest sample-to-sample step of a signal over [fromSample, toSample). */
function maxStep(signal: Float32Array, fromSample: number, toSample: number): number {
    let largest = 0;
    for (let i = Math.max(fromSample, 1); i < toSample; i++) {
        largest = Math.max(largest, Math.abs((signal[i] ?? 0) - (signal[i - 1] ?? 0)));
    }
    return largest;
}

function sine(frequency: number, amplitude: number): (n: number) => number {
    return (n) => amplitude * Math.sin((2 * Math.PI * frequency * n) / SAMPLE_RATE);
}

/** Steady-state output side level over input side level for a pure-side sine. */
async function sideGain(generator: FaustMonoDspGeneratorType, frequency: number, settings: Settings): Promise<number> {
    const fromSample = Math.floor(MEASURE_FROM_S * SAMPLE_RATE);
    const toSample = TOTAL_S * SAMPLE_RATE;
    const side = sine(frequency, 0.5);
    const { left, right } = await renderStereo(generator, [(n) => side(n), (n) => -side(n)], settings);
    const outputSide = new Float32Array(toSample);
    for (let i = 0; i < toSample; i++) {
        outputSide[i] = ((left[i] ?? 0) - (right[i] ?? 0)) * 0.5;
    }
    const inputSide = Float32Array.from({ length: toSample }, (_, i) => side(i));
    return rms(outputSide, fromSample, toSample) / rms(inputSide, fromSample, toSample);
}

describe('stereo-widener.dsp behavior (offline render)', () => {
    let generator: FaustMonoDspGeneratorType;

    beforeAll(async () => {
        const compiler = await loadFaustCompilerForSpec();
        const dspCode = readFileSync(DSP_FILE, 'utf8');
        const created = new FaustMonoDspGenerator();
        const compiled = await created.compile(compiler, 'stereo-widener', dspCode, '-I libraries/');
        if (!compiled) {
            throw new Error('stereo-widener.dsp must compile');
        }
        generator = created;
    }, COMPILE_TIMEOUT_MS);

    it('exact identity when mono_bass is 0 at width 100', async () => {
        const inputL = sine(440, 0.5);
        const inputR = sine(880, 0.5);

        const { left, right } = await renderStereo(generator, [inputL, inputR], {
            width: 100,
            mono_bass: 0,
        });

        const total = TOTAL_S * SAMPLE_RATE;
        let maxDiff = 0;
        for (let i = 0; i < total; i++) {
            const diffL = Math.abs((left[i] ?? 0) - inputL(i));
            const diffR = Math.abs((right[i] ?? 0) - inputR(i));
            if (diffL > maxDiff) {
                maxDiff = diffL;
            }
            if (diffR > maxDiff) {
                maxDiff = diffR;
            }
        }

        expect(maxDiff).toBeLessThan(1e-5);
    });

    it('attenuates bass from side channel independently of input amplitude', async () => {
        const amplitudes = [0.01, 0.5, 4.0] as const;
        const fromSample = Math.floor(MEASURE_FROM_S * SAMPLE_RATE);
        const toSample = TOTAL_S * SAMPLE_RATE;

        const attenuationRatios: number[] = [];

        for (const amplitude of amplitudes) {
            const inputSideSignal = sine(50, amplitude);
            const inputL = (n: number): number => inputSideSignal(n);
            const inputR = (n: number): number => -inputSideSignal(n);

            const { left, right } = await renderStereo(generator, [inputL, inputR], {
                width: 100,
                mono_bass: 500,
            });

            // For pure side input, mid = 0, side = (L - R) * 0.5
            const outputSide = new Float32Array(toSample);
            const inputSide = new Float32Array(toSample);
            for (let i = 0; i < toSample; i++) {
                outputSide[i] = ((left[i] ?? 0) - (right[i] ?? 0)) * 0.5;
                inputSide[i] = (inputL(i) - inputR(i)) * 0.5;
            }

            const outSideRms = rms(outputSide, fromSample, toSample);
            const inSideRms = rms(inputSide, fromSample, toSample);
            const ratio = outSideRms / inSideRms;

            attenuationRatios.push(ratio);
        }

        const [ratioQuiet, ratioNominal, ratioHot] = attenuationRatios;
        expect(ratioQuiet).toBeDefined();
        expect(ratioNominal).toBeDefined();
        expect(ratioHot).toBeDefined();

        // 1. Decisively attenuates 50 Hz side bass (< 0.25, ~0.10 for 1st order)
        expect(ratioQuiet).toBeLessThan(0.25);
        expect(ratioNominal).toBeLessThan(0.25);
        expect(ratioHot).toBeLessThan(0.25);

        // 2. Attenuation ratio is consistent across all amplitudes (< 1% variation across quiet, nominal, and hot)
        const minRatio = Math.min(...attenuationRatios);
        const maxRatio = Math.max(...attenuationRatios);
        expect((maxRatio - minRatio) / minRatio).toBeLessThan(0.01);
    });

    it('preserves high-frequency side content when mono_bass is active', async () => {
        const fromSample = Math.floor(MEASURE_FROM_S * SAMPLE_RATE);
        const toSample = TOTAL_S * SAMPLE_RATE;

        const inputSideSignal = sine(5000, 0.5);
        const inputL = (n: number): number => inputSideSignal(n);
        const inputR = (n: number): number => -inputSideSignal(n);

        const { left, right } = await renderStereo(generator, [inputL, inputR], {
            width: 100,
            mono_bass: 500,
        });

        const outputSide = new Float32Array(toSample);
        const inputSide = new Float32Array(toSample);
        for (let i = 0; i < toSample; i++) {
            outputSide[i] = ((left[i] ?? 0) - (right[i] ?? 0)) * 0.5;
            inputSide[i] = (inputL(i) - inputR(i)) * 0.5;
        }

        const outSideRms = rms(outputSide, fromSample, toSample);
        const inSideRms = rms(inputSide, fromSample, toSample);
        const ratio = outSideRms / inSideRms;

        // High frequencies pass through with full stereo width (> 0.95)
        expect(ratio).toBeGreaterThan(0.95);
    });

    it('keeps the first-order slope across crossover settings when mono_bass_steep is off', async () => {
        const fromSample = Math.floor(MEASURE_FROM_S * SAMPLE_RATE);
        const toSample = TOTAL_S * SAMPLE_RATE;
        const inputSideSignal = sine(50, 0.5);
        const inputL = (n: number): number => inputSideSignal(n);
        const inputR = (n: number): number => -inputSideSignal(n);

        const renderRatioForCutoff = async (cutoff: number): Promise<number> => {
            const { left, right } = await renderStereo(generator, [inputL, inputR], {
                width: 100,
                mono_bass: cutoff,
                mono_bass_steep: 0,
            });
            const outputSide = new Float32Array(toSample);
            const inputSide = new Float32Array(toSample);
            for (let i = 0; i < toSample; i++) {
                outputSide[i] = ((left[i] ?? 0) - (right[i] ?? 0)) * 0.5;
                inputSide[i] = (inputL(i) - inputR(i)) * 0.5;
            }
            return rms(outputSide, fromSample, toSample) / rms(inputSide, fromSample, toSample);
        };

        const ratio500 = await renderRatioForCutoff(500);
        const ratio100 = await renderRatioForCutoff(100);
        const ratio50 = await renderRatioForCutoff(50);

        // Analytical for 1st-order highpass at 50 Hz:
        // fc = 500 Hz -> 50 / sqrt(50^2 + 500^2) ≈ 0.0995
        // fc = 100 Hz -> 50 / sqrt(50^2 + 100^2) ≈ 0.447
        // fc = 50 Hz  -> 50 / sqrt(50^2 + 50^2)  ≈ 0.707
        expect(ratio500).toBeLessThan(0.15);
        expect(ratio100).toBeGreaterThan(0.35);
        expect(ratio100).toBeLessThan(0.55);
        expect(ratio50).toBeGreaterThan(0.65);
        expect(ratio50).toBeLessThan(0.75);
        expect(ratio100).toBeGreaterThan(ratio500 * 3.5);
    });

    it('steep mono bass is a 24 dB/oct Linkwitz-Riley split by default (#7693)', async () => {
        const settings = { width: 100, mono_bass: 200 };

        const octaveBelow = await sideGain(generator, 100, settings);
        const atCrossover = await sideGain(generator, 200, settings);
        const wellAbove = await sideGain(generator, 2000, settings);

        // LR4 theory: 0.0588 an octave below, 0.5 (-6 dB) at the crossover, 1 above.
        expect(octaveBelow).toBeLessThan(0.07);
        expect(atCrossover).toBeGreaterThan(0.47);
        expect(atCrossover).toBeLessThan(0.53);
        expect(wellAbove).toBeGreaterThan(0.99);
        expect(wellAbove).toBeLessThan(1.01);
    });

    it('steep mono bass cutoff scales the Linkwitz-Riley split with mono_bass (#7693)', async () => {
        const atCutoff = await sideGain(generator, 50, { width: 100, mono_bass: 50, mono_bass_steep: 1 });
        const octaveBelow = await sideGain(generator, 50, { width: 100, mono_bass: 100, mono_bass_steep: 1 });
        const farBelow = await sideGain(generator, 50, { width: 100, mono_bass: 500, mono_bass_steep: 1 });

        // LR4 theory for a 50 Hz side tone: x = f / fc and gain = x^4 / (1 + x^4).
        // fc = 50 Hz  -> 0.5 (-6 dB at the crossover)
        // fc = 100 Hz -> 0.0588 (one octave below)
        // fc = 500 Hz -> 0.0001 (about 3.3 octaves below)
        expect(atCutoff).toBeGreaterThan(0.47);
        expect(atCutoff).toBeLessThan(0.53);
        expect(octaveBelow).toBeGreaterThan(0.05);
        expect(octaveBelow).toBeLessThan(0.07);
        expect(farBelow).toBeGreaterThan(0.00001);
        expect(farBelow).toBeLessThan(0.001);
    });

    it('mono_bass_steep off keeps the first-order response of stored projects (#7693)', async () => {
        const settings = { width: 100, mono_bass: 200, mono_bass_steep: 0 };

        // First order: 100 / sqrt(100^2 + 200^2) ~ 0.447 an octave below, 0.707 at the crossover.
        expect(await sideGain(generator, 100, settings)).toBeGreaterThan(0.43);
        expect(await sideGain(generator, 100, settings)).toBeLessThan(0.46);
        expect(await sideGain(generator, 200, settings)).toBeGreaterThan(0.69);
        expect(await sideGain(generator, 200, settings)).toBeLessThan(0.72);
    });

    it('mono_bass 0 stays an exact identity with the steep switch on', async () => {
        const inputL = sine(440, 0.5);
        const inputR = sine(880, 0.5);
        const { left, right } = await renderStereo(generator, [inputL, inputR], {
            width: 100,
            mono_bass: 0,
            mono_bass_steep: 1,
        });
        let maxDiff = 0;
        for (let i = 0; i < TOTAL_S * SAMPLE_RATE; i++) {
            maxDiff = Math.max(maxDiff, Math.abs((left[i] ?? 0) - inputL(i)), Math.abs((right[i] ?? 0) - inputR(i)));
        }
        expect(maxDiff).toBeLessThan(1e-5);
    });

    it.each<{ name: string; from: 0 | 1; to: 0 | 1 }>([
        { name: 'on to off', from: 1, to: 0 },
        { name: 'off to on', from: 0, to: 1 },
    ])('toggling mono_bass_steep $name crossfades instead of clicking (#7693)', async ({ from, to }) => {
        const side = sine(100, 0.5);
        const channels = [(n: number) => side(n), (n: number) => -side(n)] as const;
        const base = { width: 100, mono_bass: 200 };
        const total = TOTAL_S * SAMPLE_RATE;
        const settled = Math.floor(MEASURE_FROM_S * SAMPLE_RATE);
        const toggleFrame = 48 * BLOCK_SIZE;

        const steady = {
            1: await renderStereo(generator, channels, { ...base, mono_bass_steep: 1 }),
            0: await renderStereo(generator, channels, { ...base, mono_bass_steep: 0 }),
        };
        const steadyStep = Math.max(maxStep(steady[1].left, settled, total), maxStep(steady[0].left, settled, total));

        // An unsmoothed switch jumps from the old filter's output to the new one's at the toggle frame.
        // The probe is only meaningful when that jump dwarfs the signal's own slope.
        const unsmoothedJump = Math.abs(
            (steady[to].left[toggleFrame] ?? 0) - (steady[from].left[toggleFrame - 1] ?? 0)
        );
        expect(unsmoothedJump).toBeGreaterThan(5 * steadyStep);

        const toggled = await renderStereo(generator, channels, { ...base, mono_bass_steep: from }, [
            { frame: toggleFrame, name: 'mono_bass_steep', value: to },
        ]);
        expect(maxStep(toggled.left, toggleFrame - 1, total)).toBeLessThan(2 * steadyStep);
        expect(maxStep(toggled.right, toggleFrame - 1, total)).toBeLessThan(2 * steadyStep);
        // The crossfade ends on the new filter's steady output.
        const end = total - BLOCK_SIZE;
        expect(Math.abs((toggled.left[end] ?? 0) - (steady[to].left[end] ?? 0))).toBeLessThan(1e-3);
    });
});
