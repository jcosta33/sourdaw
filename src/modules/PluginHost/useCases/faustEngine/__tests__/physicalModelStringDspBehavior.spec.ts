// @vitest-environment node
import { readFileSync } from 'node:fs';

import {
    FaustMonoDspGenerator,
    type FaustMonoDspGenerator as FaustMonoDspGeneratorType,
    type IFaustCompiler,
} from '@grame/faustwasm/dist/esm/index.js';
import { beforeAll, describe, expect, it } from 'vitest';

import { loadFaustCompilerForSpec } from '../../../testing/loadFaustCompilerForSpec';

/**
 * Behavior proof for `physical-model-string.dsp`:
 * - Exact pitch across sample rates and body settings via bilinear phase-delay
 *   compensation of the body lowpass and 3rd-order Thiran all-pass delay.
 * - High-frequency retention from all-pass interpolation vs linear interpolation.
 * - Sample-rate-invariant per-second T60 decay (`0.3 * 64^(1 - damping)` s).
 * - Bounded, finite output across worst-case frequencies, long holds, steps,
 *   and rapid retriggers via Nyquist-capped burst/filter and soft-limiting.
 */

const DSP_FILE = 'src/modules/Synth/useCases/dsp/physical-model-string.dsp';
const COMPILE_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 60_000;
const SAMPLE_RATES = [44_100, 48_000, 96_000] as const;
const PITCH_TEST_FREQUENCIES = [55, 110, 220, 440, 880, 1760] as const;
const BODY_VALUES = [0, 0.5, 1] as const;
const MAX_PITCH_ERROR_CENTS = 2;

type Settings = Record<string, number>;

type RenderPhase = {
    settings: Settings;
    durationS: number;
};

type UiItem = {
    type?: string;
    label?: string;
    shortname?: string;
    address?: string;
    init?: number;
    min?: number;
    max?: number;
    step?: number;
    items?: UiItem[];
};

type SampleStats = {
    nonFiniteCount: number;
    peak: number;
    rms: number;
};

type OfflineProcessor = Awaited<ReturnType<FaustMonoDspGeneratorType['createOfflineProcessor']>>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(record: Record<string, unknown>, key: string): string | undefined {
    if (!(key in record)) {
        return undefined;
    }
    const value = record[key];
    return typeof value === 'string' ? value : undefined;
}

function readOptionalNumber(record: Record<string, unknown>, key: string): number | undefined {
    if (!(key in record)) {
        return undefined;
    }
    const value = record[key];
    return typeof value === 'number' ? value : undefined;
}

function parseUiItems(value: unknown): UiItem[] {
    if (!Array.isArray(value)) {
        return [];
    }
    const items: UiItem[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) {
            continue;
        }
        items.push({
            type: readOptionalString(entry, 'type'),
            label: readOptionalString(entry, 'label'),
            shortname: readOptionalString(entry, 'shortname'),
            address: readOptionalString(entry, 'address'),
            init: readOptionalNumber(entry, 'init'),
            min: readOptionalNumber(entry, 'min'),
            max: readOptionalNumber(entry, 'max'),
            step: readOptionalNumber(entry, 'step'),
            items: 'items' in entry ? parseUiItems(entry.items) : undefined,
        });
    }
    return items;
}

function parseCompiledUi(rawJson: string): UiItem[] {
    const parsed: unknown = JSON.parse(rawJson);
    if (!isRecord(parsed) || !('ui' in parsed)) {
        return [];
    }
    return parseUiItems(parsed.ui);
}

function collectUiLeaves(items: UiItem[]): UiItem[] {
    return items.flatMap((item) => (item.items ? collectUiLeaves(item.items) : [item]));
}

function buildParamAddressMap(items: UiItem[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const item of collectUiLeaves(items)) {
        if (item.address) {
            const bare = item.address.split('/').pop();
            if (bare) {
                map.set(bare, item.address);
            }
        }
    }
    return map;
}

function applySettings(processor: OfflineProcessor, paramMap: Map<string, string>, settings: Settings): void {
    for (const [name, value] of Object.entries(settings)) {
        const address = paramMap.get(name) ?? name;
        processor.setParamValue(address, value);
    }
}

async function renderMono(
    generator: FaustMonoDspGeneratorType,
    paramMap: Map<string, string>,
    sampleRate: number,
    settings: Settings,
    durationS: number,
    blockSize = 128
): Promise<Float32Array> {
    const processor = await generator.createOfflineProcessor(sampleRate, blockSize);
    try {
        processor.start();
        applySettings(processor, paramMap, settings);

        const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(blockSize));
        const block = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(blockSize));
        const total = Math.floor(durationS * sampleRate);
        const output = new Float32Array(total);

        for (let start = 0; start < total; start += blockSize) {
            processor.compute(inputs, block);
            const firstChannel = block[0];
            for (let i = 0; i < blockSize && start + i < total; i++) {
                output[start + i] = firstChannel?.[i] ?? 0;
            }
        }
        return output;
    } finally {
        processor.destroy();
    }
}

async function renderPhases(
    generator: FaustMonoDspGeneratorType,
    paramMap: Map<string, string>,
    sampleRate: number,
    phases: RenderPhase[],
    blockSize = 128
): Promise<Float32Array> {
    const processor = await generator.createOfflineProcessor(sampleRate, blockSize);
    try {
        processor.start();

        const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(blockSize));
        const block = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(blockSize));
        const counts = phases.map((phase) => Math.ceil((phase.durationS * sampleRate) / blockSize) * blockSize);
        const total = counts.reduce((sum, count) => sum + count, 0);
        const output = new Float32Array(total);

        let offset = 0;
        for (let p = 0; p < phases.length; p++) {
            const phase = phases[p];
            const count = counts[p];
            if (!phase || count === undefined) {
                throw new Error('Expected render phase and sample count');
            }
            applySettings(processor, paramMap, phase.settings);
            const end = offset + count;
            while (offset < end) {
                processor.compute(inputs, block);
                const firstChannel = block[0];
                for (let i = 0; i < blockSize && offset + i < end; i++) {
                    output[offset + i] = firstChannel?.[i] ?? 0;
                }
                offset += blockSize;
            }
        }
        return output;
    } finally {
        processor.destroy();
    }
}

function measureSampleStats(samples: Float32Array, startSample = 0, endSample = samples.length): SampleStats {
    const from = Math.max(0, startSample);
    const to = Math.min(samples.length, endSample);
    let nonFiniteCount = 0;
    let peak = 0;
    let sumSq = 0;

    for (let i = from; i < to; i++) {
        const sample = samples[i] ?? 0;
        if (!Number.isFinite(sample)) {
            nonFiniteCount += 1;
            continue;
        }
        const abs = Math.abs(sample);
        if (abs > peak) {
            peak = abs;
        }
        sumSq += sample * sample;
    }

    return {
        nonFiniteCount,
        peak,
        rms: Math.sqrt(sumSq / Math.max(1, to - from)),
    };
}

function computeSinusoidalAmplitude(
    samples: Float32Array,
    sampleRate: number,
    targetFreq: number,
    startSample: number,
    endSample: number
): number {
    const nSamples = endSample - startSample;
    if (nSamples <= 1) {
        return 0;
    }
    let re = 0;
    let im = 0;
    const omega = (2 * Math.PI * targetFreq) / sampleRate;
    for (let i = 0; i < nSamples; i++) {
        const window = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (nSamples - 1)));
        const sample = (samples[startSample + i] ?? 0) * window;
        re += sample * Math.cos(omega * (startSample + i));
        im += sample * Math.sin(omega * (startSample + i));
    }
    return (4 / nSamples) * Math.hypot(re, im);
}

function estimateFundamentalHz(samples: Float32Array, sampleRate: number, targetFreq: number): number {
    const startSample = Math.floor(0.01 * sampleRate);
    const durationS = Math.min(0.24, Math.max(0.08, 12 / targetFreq));
    const endSample = Math.min(samples.length, startSample + Math.floor(durationS * sampleRate));
    const nSamples = endSample - startSample;
    if (nSamples <= 1) {
        return 0;
    }

    let mean = 0;
    for (let i = startSample; i < endSample; i++) {
        mean += samples[i] ?? 0;
    }
    mean /= nSamples;

    const score = (freq: number): number => {
        let re = 0;
        let im = 0;
        const omega = (2 * Math.PI * freq) / sampleRate;
        for (let i = 0; i < nSamples; i++) {
            const window = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (nSamples - 1)));
            const sample = ((samples[startSample + i] ?? 0) - mean) * window;
            re += sample * Math.cos(omega * i);
            im += sample * Math.sin(omega * i);
        }
        return Math.hypot(re, im);
    };

    const fMin = Math.max(15, targetFreq * 0.7);
    const fMax = Math.min(sampleRate * 0.45, targetFreq * 1.3);
    const coarseSteps = 200;
    let bestFreq = targetFreq;
    let bestScore = -1;

    for (let k = 0; k <= coarseSteps; k++) {
        const freq = fMin + ((fMax - fMin) * k) / coarseSteps;
        const candidateScore = score(freq);
        if (candidateScore > bestScore) {
            bestScore = candidateScore;
            bestFreq = freq;
        }
    }

    const coarseStep = (fMax - fMin) / coarseSteps;
    let lo = Math.max(fMin, bestFreq - coarseStep);
    let hi = Math.min(fMax, bestFreq + coarseStep);
    const phi = (Math.sqrt(5) - 1) / 2;
    let x1 = hi - phi * (hi - lo);
    let x2 = lo + phi * (hi - lo);
    let s1 = score(x1);
    let s2 = score(x2);

    for (let iter = 0; iter < 40; iter++) {
        if (s1 > s2) {
            hi = x2;
            x2 = x1;
            s2 = s1;
            x1 = hi - phi * (hi - lo);
            s1 = score(x1);
        } else {
            lo = x1;
            x1 = x2;
            s1 = s2;
            x2 = lo + phi * (hi - lo);
            s2 = score(x2);
        }
    }

    return (lo + hi) / 2;
}

function centsError(measuredHz: number, targetHz: number): number {
    return 1200 * Math.log2(measuredHz / targetHz);
}

function measureNarrowbandT60(
    samples: Float32Array,
    sampleRate: number,
    freq: number,
    window1: readonly [number, number],
    window2: readonly [number, number]
): number {
    const a1 = computeSinusoidalAmplitude(
        samples,
        sampleRate,
        freq,
        Math.floor(window1[0] * sampleRate),
        Math.floor(window1[1] * sampleRate)
    );
    const a2 = computeSinusoidalAmplitude(
        samples,
        sampleRate,
        freq,
        Math.floor(window2[0] * sampleRate),
        Math.floor(window2[1] * sampleRate)
    );
    const dt = (window2[0] + window2[1]) / 2 - (window1[0] + window1[1]) / 2;
    const dbDrop = 20 * Math.log10(Math.max(a1, 1e-12) / Math.max(a2, 1e-12));
    return dbDrop > 0 ? (60 * dt) / dbDrop : Number.POSITIVE_INFINITY;
}

describe('physical-model-string.dsp pitch, decay, and boundedness', () => {
    let generator: FaustMonoDspGeneratorType;
    let paramAddressMap: Map<string, string>;
    let compiledUi: UiItem[];

    beforeAll(async () => {
        const compiler: IFaustCompiler = await loadFaustCompilerForSpec();
        const dspCode = readFileSync(DSP_FILE, 'utf8');
        const created = new FaustMonoDspGenerator();
        const compiled = await created.compile(compiler, 'physical_model_string', dspCode, '-I libraries/');
        if (!compiled) {
            throw new Error('physical-model-string.dsp must compile');
        }
        generator = created;

        compiledUi = parseCompiledUi(generator.getJSON());
        paramAddressMap = buildParamAddressMap(compiledUi);
    }, COMPILE_TIMEOUT_MS);

    describe('pitch accuracy and body invariance', () => {
        for (const sampleRate of SAMPLE_RATES) {
            it(
                `${sampleRate} Hz: every A (55..1760 Hz) stays within 2 cents and invariant across body 0, 0.5, and 1`,
                async () => {
                    for (const freq of PITCH_TEST_FREQUENCIES) {
                        const measuredPitches: number[] = [];

                        for (const body of BODY_VALUES) {
                            const output = await renderMono(
                                generator,
                                paramAddressMap,
                                sampleRate,
                                {
                                    freq,
                                    damping: 0.2,
                                    body,
                                    excitation: 0.8,
                                    gain: 0.5,
                                    gate: 1,
                                },
                                0.35
                            );
                            const stats = measureSampleStats(output);
                            expect(stats.nonFiniteCount).toBe(0);
                            expect(stats.peak).toBeLessThan(1.0);

                            const estimatedHz = estimateFundamentalHz(output, sampleRate, freq);
                            const cents = Math.abs(centsError(estimatedHz, freq));
                            expect(cents, `SR=${sampleRate} f=${freq} body=${body}`).toBeLessThan(
                                MAX_PITCH_ERROR_CENTS
                            );
                            measuredPitches.push(estimatedHz);
                        }

                        const minPitch = Math.min(...measuredPitches);
                        const maxPitch = Math.max(...measuredPitches);
                        const bodySpreadCents = centsError(maxPitch, minPitch);
                        expect(bodySpreadCents, `SR=${sampleRate} f=${freq} body spread`).toBeLessThan(
                            MAX_PITCH_ERROR_CENTS
                        );
                    }
                },
                TEST_TIMEOUT_MS
            );
        }
    });

    describe('high-frequency retention with all-pass fractional delay', () => {
        it(
            '48000 Hz: retains 4th harmonic energy in 0.25..0.45 s at 880 Hz and 1760 Hz',
            async () => {
                const sampleRate = 48_000;
                const startSample = Math.floor(0.25 * sampleRate);
                const endSample = Math.floor(0.45 * sampleRate);

                const cases = [
                    { freq: 880, minRatio: 0.15 },
                    { freq: 1760, minRatio: 0.01 },
                ] as const;

                for (const { freq, minRatio } of cases) {
                    const output = await renderMono(
                        generator,
                        paramAddressMap,
                        sampleRate,
                        {
                            freq,
                            damping: 0,
                            body: 1,
                            excitation: 0.8,
                            gain: 0.5,
                            gate: 1,
                        },
                        0.5
                    );
                    const stats = measureSampleStats(output);
                    expect(stats.nonFiniteCount).toBe(0);

                    const h1 = computeSinusoidalAmplitude(output, sampleRate, freq, startSample, endSample);
                    const h4 = computeSinusoidalAmplitude(output, sampleRate, freq * 4, startSample, endSample);
                    expect(h1).toBeGreaterThan(0);
                    expect(h4 / h1, `f=${freq} late_h4/h1`).toBeGreaterThan(minRatio);
                }
            },
            TEST_TIMEOUT_MS
        );
    });

    describe('per-second T60 damping on A4 (440 Hz)', () => {
        for (const sampleRate of SAMPLE_RATES) {
            it(
                `${sampleRate} Hz: default damping (0.5) has musical T60 between 1.5 s and 3.5 s`,
                async () => {
                    const output = await renderMono(
                        generator,
                        paramAddressMap,
                        sampleRate,
                        {
                            freq: 440,
                            damping: 0.5,
                            body: 0.5,
                            excitation: 0.8,
                            gain: 0.5,
                            gate: 1,
                        },
                        1.2
                    );
                    const stats = measureSampleStats(output);
                    expect(stats.nonFiniteCount).toBe(0);

                    const t60 = measureNarrowbandT60(output, sampleRate, 440, [0.05, 0.15], [1.05, 1.15]);
                    expect(t60).toBeGreaterThan(1.5);
                    expect(t60).toBeLessThan(3.5);
                },
                TEST_TIMEOUT_MS
            );
        }

        it(
            '48000 Hz: T60 decreases strictly as damping increases (0 > 0.5 > 1.0)',
            async () => {
                const sampleRate = 48_000;
                const renderForDamping = (damping: number) =>
                    renderMono(
                        generator,
                        paramAddressMap,
                        sampleRate,
                        {
                            freq: 440,
                            damping,
                            body: 0.5,
                            excitation: 0.8,
                            gain: 0.5,
                            gate: 1,
                        },
                        1.2
                    );

                const out0 = await renderForDamping(0);
                const outHalf = await renderForDamping(0.5);
                const out1 = await renderForDamping(1.0);

                const t60At0 = measureNarrowbandT60(out0, sampleRate, 440, [0.05, 0.15], [1.05, 1.15]);
                const t60AtHalf = measureNarrowbandT60(outHalf, sampleRate, 440, [0.05, 0.15], [1.05, 1.15]);
                const t60At1 = measureNarrowbandT60(out1, sampleRate, 440, [0.05, 0.15], [0.25, 0.35]);

                expect(t60At0).toBeGreaterThan(t60AtHalf);
                expect(t60AtHalf).toBeGreaterThan(t60At1);
            },
            TEST_TIMEOUT_MS
        );
    });

    describe('worst-case boundedness and stability', () => {
        const worstCaseBase: Settings = {
            damping: 0,
            body: 1,
            excitation: 1,
            gain: 1,
            gate: 1,
        };

        for (const sampleRate of SAMPLE_RATES) {
            it(
                `${sampleRate} Hz: stays finite and strictly below 1.0 across [20, 55, 440, 1760, 4186, 12000] Hz`,
                async () => {
                    for (const freq of [20, 55, 440, 1760, 4186, 12_000]) {
                        const output = await renderMono(
                            generator,
                            paramAddressMap,
                            sampleRate,
                            { ...worstCaseBase, freq },
                            0.5
                        );
                        const stats = measureSampleStats(output);
                        expect(stats.nonFiniteCount, `SR=${sampleRate} f=${freq}`).toBe(0);
                        expect(stats.peak, `SR=${sampleRate} f=${freq}`).toBeLessThan(1.0);
                    }
                },
                TEST_TIMEOUT_MS
            );
        }

        it(
            '48000 Hz: 10 s hold on A4 remains finite, below 1.0, and decays monotonically across seconds',
            async () => {
                const sampleRate = 48_000;
                const output = await renderMono(
                    generator,
                    paramAddressMap,
                    sampleRate,
                    { ...worstCaseBase, freq: 440 },
                    10.0
                );
                const fullStats = measureSampleStats(output);
                expect(fullStats.nonFiniteCount).toBe(0);
                expect(fullStats.peak).toBeLessThan(1.0);

                const rms01 = measureSampleStats(output, 0, sampleRate).rms;
                const rms12 = measureSampleStats(output, sampleRate, 2 * sampleRate).rms;
                const rms56 = measureSampleStats(output, 5 * sampleRate, 6 * sampleRate).rms;
                const rms910 = measureSampleStats(output, 9 * sampleRate, 10 * sampleRate).rms;

                expect(rms910).toBeLessThan(rms56);
                expect(rms56).toBeLessThan(rms12);
                expect(rms12).toBeLessThan(rms01);
            },
            TEST_TIMEOUT_MS
        );

        it(
            '48000 Hz: dynamic freq steps and rapid 50 ms retriggers stay finite and strictly below 1.0',
            async () => {
                const sampleRate = 48_000;
                const stepOutput = await renderPhases(generator, paramAddressMap, sampleRate, [
                    { settings: { ...worstCaseBase, freq: 440 }, durationS: 0.2 },
                    { settings: { freq: 880 }, durationS: 0.2 },
                    { settings: { freq: 55 }, durationS: 0.2 },
                    { settings: { freq: 12_000 }, durationS: 0.2 },
                    { settings: { freq: 20 }, durationS: 0.2 },
                    { settings: { freq: 440 }, durationS: 0.2 },
                ]);
                const stepStats = measureSampleStats(stepOutput);
                expect(stepStats.nonFiniteCount).toBe(0);
                expect(stepStats.peak).toBeLessThan(1.0);

                const retriggerPhases: RenderPhase[] = [];
                for (let i = 0; i < 10; i++) {
                    retriggerPhases.push({ settings: { ...worstCaseBase, freq: 440 }, durationS: 0.045 });
                    retriggerPhases.push({ settings: { gate: 0 }, durationS: 0.005 });
                }
                const retriggerOutput = await renderPhases(generator, paramAddressMap, sampleRate, retriggerPhases);
                const retriggerStats = measureSampleStats(retriggerOutput);
                expect(retriggerStats.nonFiniteCount).toBe(0);
                expect(retriggerStats.peak).toBeLessThan(1.0);
            },
            TEST_TIMEOUT_MS
        );

        it(
            '48000 Hz: DC blocker suppresses residual offset on high-pitch pluck and 400-pluck retrigger',
            async () => {
                const sampleRate = 48_000;
                const meanInRange = (samples: Float32Array, start: number, end: number): number => {
                    let sum = 0;
                    for (let i = start; i < end; i++) {
                        sum += samples[i] ?? 0;
                    }
                    return sum / Math.max(1, end - start);
                };

                const singleOutput = await renderMono(
                    generator,
                    paramAddressMap,
                    sampleRate,
                    {
                        freq: 4186,
                        body: 0.5,
                        damping: 0.5,
                        excitation: 0.8,
                        gain: 0.5,
                        gate: 1,
                    },
                    1.2
                );
                const earlyMean = meanInRange(
                    singleOutput,
                    Math.floor(0.1 * sampleRate),
                    Math.floor(0.2 * sampleRate)
                );
                const lateMean = meanInRange(
                    singleOutput,
                    Math.floor(1.0 * sampleRate),
                    Math.floor(1.1 * sampleRate)
                );
                expect(Math.abs(earlyMean)).toBeLessThan(3e-3);
                expect(Math.abs(lateMean)).toBeLessThan(3e-4);

                const blockSize = 128;
                const pluckCount = 400;
                const pluckSamples = 512;
                const totalSamples = pluckCount * pluckSamples;
                const processor = await generator.createOfflineProcessor(sampleRate, blockSize);
                const retriggerOutput = new Float32Array(totalSamples);
                try {
                    processor.start();
                    applySettings(processor, paramAddressMap, {
                        freq: 1760,
                        damping: 0,
                        excitation: 1,
                        gain: 1,
                        body: 0.5,
                        gate: 0,
                    });
                    const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(blockSize));
                    const block = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(blockSize));
                    const gateAddress = paramAddressMap.get('gate') ?? 'gate';

                    for (let pluck = 0; pluck < pluckCount; pluck++) {
                        for (let blockIdx = 0; blockIdx < pluckSamples / blockSize; blockIdx++) {
                            processor.setParamValue(gateAddress, blockIdx === 0 ? 1 : 0);
                            processor.compute(inputs, block);
                            const offset = pluck * pluckSamples + blockIdx * blockSize;
                            const firstChannel = block[0];
                            if (firstChannel) {
                                retriggerOutput.set(firstChannel, offset);
                            }
                        }
                    }
                } finally {
                    processor.destroy();
                }

                const retriggerStats = measureSampleStats(retriggerOutput);
                expect(retriggerStats.nonFiniteCount).toBe(0);
                expect(retriggerStats.peak).toBeLessThan(1.0);

                const tailStart = totalSamples - Math.floor(0.5 * sampleRate);
                const tailMean = meanInRange(retriggerOutput, tailStart, totalSamples);
                expect(Math.abs(tailMean)).toBeLessThan(0.05);
            },
            TEST_TIMEOUT_MS
        );
    });

    describe('shipped presets pitch and decay ordering', () => {
        const PRESETS = [
            { name: 'Plucked String', settings: { damping: 0.5, excitation: 0.8, body: 0.5, gain: 0.5 } },
            { name: 'Harp', settings: { damping: 0.3, excitation: 1.0, body: 0.8, gain: 0.5 } },
            { name: 'Dulcimer', settings: { damping: 0.6, excitation: 0.9, body: 0.6, gain: 0.5 } },
        ] as const;

        it(
            'A3/A4/A5 across 44.1/48/96 kHz stay within 2 cents, finite, < 1.0, Harp > Plucked String > Dulcimer T60',
            async () => {
                for (const preset of PRESETS) {
                    for (const sampleRate of SAMPLE_RATES) {
                        for (const freq of [220, 440, 880]) {
                            const output = await renderMono(
                                generator,
                                paramAddressMap,
                                sampleRate,
                                { ...preset.settings, freq, gate: 1 },
                                0.35
                            );
                            const stats = measureSampleStats(output);
                            expect(stats.nonFiniteCount, `${preset.name} SR=${sampleRate} f=${freq}`).toBe(0);
                            expect(stats.peak, `${preset.name} SR=${sampleRate} f=${freq}`).toBeLessThan(1.0);

                            const estimatedHz = estimateFundamentalHz(output, sampleRate, freq);
                            expect(
                                Math.abs(centsError(estimatedHz, freq)),
                                `${preset.name} SR=${sampleRate} f=${freq}`
                            ).toBeLessThan(MAX_PITCH_ERROR_CENTS);
                        }
                    }
                }

                const t60ByPreset = new Map<string, number>();
                for (const preset of PRESETS) {
                    const output = await renderMono(
                        generator,
                        paramAddressMap,
                        48_000,
                        { ...preset.settings, freq: 440, gate: 1 },
                        1.2
                    );
                    t60ByPreset.set(
                        preset.name,
                        measureNarrowbandT60(output, 48_000, 440, [0.05, 0.15], [1.05, 1.15])
                    );
                }

                const harpT60 = t60ByPreset.get('Harp');
                const pluckT60 = t60ByPreset.get('Plucked String');
                const dulcimerT60 = t60ByPreset.get('Dulcimer');
                if (harpT60 === undefined || pluckT60 === undefined || dulcimerT60 === undefined) {
                    throw new Error('Expected T60 measurement for every preset');
                }
                expect(harpT60).toBeGreaterThan(pluckT60);
                expect(pluckT60).toBeGreaterThan(dulcimerT60);
            },
            TEST_TIMEOUT_MS
        );
    });

    it('preserves the compiled 6-control UI contract verbatim', () => {
        const leaves = collectUiLeaves(compiledUi)
            .map(({ type, label, shortname, init, min, max, step }) => ({
                type,
                label,
                shortname,
                init,
                min,
                max,
                step,
            }))
            .sort((left, right) => (left.shortname ?? '').localeCompare(right.shortname ?? ''));

        expect(leaves).toEqual([
            { type: 'hslider', label: 'body', shortname: 'body', init: 0.5, min: 0, max: 1, step: 0.01 },
            { type: 'hslider', label: 'damping', shortname: 'damping', init: 0.5, min: 0, max: 1, step: 0.01 },
            {
                type: 'hslider',
                label: 'excitation',
                shortname: 'excitation',
                init: 0.8,
                min: 0,
                max: 1,
                step: 0.01,
            },
            { type: 'hslider', label: 'freq', shortname: 'freq', init: 440, min: 20, max: 12000, step: 0.01 },
            { type: 'hslider', label: 'gain', shortname: 'gain', init: 0.5, min: 0, max: 1, step: 0.01 },
            { type: 'button', label: 'gate', shortname: 'gate' },
        ]);
    });
});
