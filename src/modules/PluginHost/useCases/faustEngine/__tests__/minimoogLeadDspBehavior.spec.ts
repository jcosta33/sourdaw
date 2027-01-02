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
 * Behavior proof for the Minimoog ladder filter cutoff frequency mapping.
 * Faust's ve.moogLadder(normFreq, res) expects a normalized frequency input
 * where cf = 20 * 10^(3 * normFreq). Passing linear mod_cutoff / 20000 severely
 * warps the filter cutoff downward (1800 Hz becomes 37 Hz!).
 *
 * The mapping from Hz to normalized ladder space is:
 *   norm_cutoff = log10(max(20.0, mod_cutoff) / 20.0) / 3.0;
 * and the filter input is clamped: min(1.0, max(0.0, norm_cutoff + fenv)).
 */

const DSP_FILE = 'src/modules/PluginHost/useCases/faustEngine/dsp/minimoog-lead.dsp';
const COMPILE_TIMEOUT_MS = 120_000;

type Settings = Record<string, number>;

type UiItem = {
    items?: UiItem[];
    address?: string;
};

const paramAddressMap = new Map<string, string>();

function extractAddresses(items: UiItem[]): void {
    for (const item of items) {
        if (item.items) {
            extractAddresses(item.items);
        } else if (item.address) {
            const bare = item.address.split('/').pop();
            if (bare) {
                paramAddressMap.set(bare, item.address);
            }
        }
    }
}

async function renderMinimoog(
    generator: FaustMonoDspGeneratorType,
    sampleRate: number,
    settings: Settings,
    durationS = 1.0,
    blockSize = 128
): Promise<Float32Array> {
    const processor = await generator.createOfflineProcessor(sampleRate, blockSize);
    processor.start();
    for (const [name, value] of Object.entries(settings)) {
        const address = paramAddressMap.get(name) ?? name;
        processor.setParamValue(address, value);
    }

    const numInputs = processor.getNumInputs();
    const numOutputs = processor.getNumOutputs();
    const inputs = Array.from({ length: numInputs }, () => new Float32Array(blockSize));
    const block = Array.from({ length: numOutputs }, () => new Float32Array(blockSize));

    const total = Math.floor(durationS * sampleRate);
    const output = new Float32Array(total);
    for (let start = 0; start < total; start += blockSize) {
        processor.compute(inputs, block);
        for (let i = 0; i < blockSize; i++) {
            if (start + i < total) {
                output[start + i] = block[0]?.[i] ?? 0;
            }
        }
    }
    return output;
}

function computeSinusoidalAmplitude(
    samples: Float32Array,
    sampleRate: number,
    targetFreq: number,
    startSample: number,
    endSample: number
): number {
    const nSamples = endSample - startSample;
    if (nSamples <= 0) {
        return 0;
    }
    let re = 0;
    let im = 0;
    const omega = (2 * Math.PI * targetFreq) / sampleRate;
    for (let n = startSample; n < endSample; n++) {
        const x = samples[n] ?? 0;
        re += x * Math.cos(omega * n);
        im += x * Math.sin(omega * n);
    }
    re = (2 / nSamples) * re;
    im = (2 / nSamples) * im;
    return Math.hypot(re, im);
}

describe('minimoog-lead.dsp ladder filter cutoff frequency mapping', () => {
    let generator: FaustMonoDspGeneratorType;

    beforeAll(async () => {
        const compiler: IFaustCompiler = await loadFaustCompilerForSpec();
        const dspCode = readFileSync(DSP_FILE, 'utf8');
        const created = new FaustMonoDspGenerator();
        const compiled = await created.compile(compiler, 'minimoog_lead', dspCode, '-I libraries/');
        if (!compiled) {
            throw new Error('minimoog-lead.dsp must compile');
        }
        generator = created;

        const json = JSON.parse(generator.getJSON()) as { ui?: UiItem[] };
        extractAddresses(json.ui ?? []);
    }, COMPILE_TIMEOUT_MS);

    describe('cutoff accuracy across sample rates', () => {
        const sampleRates = [44_100, 48_000, 96_000];

        for (const sampleRate of sampleRates) {
            it(`${sampleRate} Hz: cutoff 1800 Hz passes 440 Hz fundamental and attenuates high harmonics`, async () => {
                const output = await renderMinimoog(generator, sampleRate, {
                    freq: 440,
                    cutoff: 1800,
                    resonance: 1,
                    env_amount: 0,
                    lfo_depth: 0,
                    detune: 0,
                    osc3: 0,
                    glide: 0.001,
                    attack: 0.001,
                    decay: 0.01,
                    sustain: 1.0,
                    release: 0.01,
                    gain: 1.0,
                    gate: 1,
                });

                const startSample = Math.floor(0.5 * sampleRate);
                const endSample = Math.floor(1.0 * sampleRate);

                const fundMag = computeSinusoidalAmplitude(output, sampleRate, 440, startSample, endSample);
                expect(fundMag).toBeGreaterThan(0.05);

                // 8th harmonic is 3520 Hz (approx 1 octave above 1800 Hz cutoff).
                // In an unattenuated saw, harmonic 8 amplitude is fundMag / 8.
                // The 24 dB/octave ladder filter must attenuate it heavily (> 18 dB attenuation relative to saw).
                const h8Mag = computeSinusoidalAmplitude(output, sampleRate, 3520, startSample, endSample);
                const expectedUnfilteredH8 = fundMag / 8;
                const h8AttenuationDb = 20 * Math.log10(h8Mag / expectedUnfilteredH8);
                expect(h8AttenuationDb).toBeLessThan(-18);
            });

            it(`${sampleRate} Hz: cutoff 80 Hz heavily attenuates 440 Hz fundamental (> 30 dB)`, async () => {
                const startSample = Math.floor(0.5 * sampleRate);
                const endSample = Math.floor(1.0 * sampleRate);

                const outputOpen = await renderMinimoog(generator, sampleRate, {
                    freq: 440,
                    cutoff: 1800,
                    resonance: 1,
                    env_amount: 0,
                    lfo_depth: 0,
                    detune: 0,
                    osc3: 0,
                    glide: 0.001,
                    attack: 0.001,
                    decay: 0.01,
                    sustain: 1.0,
                    release: 0.01,
                    gain: 1.0,
                    gate: 1,
                });
                const fundOpen = computeSinusoidalAmplitude(outputOpen, sampleRate, 440, startSample, endSample);

                const outputChoked = await renderMinimoog(generator, sampleRate, {
                    freq: 440,
                    cutoff: 80,
                    resonance: 1,
                    env_amount: 0,
                    lfo_depth: 0,
                    detune: 0,
                    osc3: 0,
                    glide: 0.001,
                    attack: 0.001,
                    decay: 0.01,
                    sustain: 1.0,
                    release: 0.01,
                    gain: 1.0,
                    gate: 1,
                });
                const fundChoked = computeSinusoidalAmplitude(outputChoked, sampleRate, 440, startSample, endSample);

                const attenuationDb = 20 * Math.log10(fundChoked / fundOpen);
                expect(attenuationDb).toBeLessThan(-30);
            });
        }
    });

    describe('filter envelope modulation', () => {
        it('env_amount opens filter from 200 Hz cutoff by > 20 dB', async () => {
            const sampleRate = 48_000;
            const startSample = Math.floor(0.5 * sampleRate);
            const endSample = Math.floor(1.0 * sampleRate);

            // With env_amount = 0 and cutoff = 200 Hz, 440 Hz is attenuated
            const outputClosed = await renderMinimoog(generator, sampleRate, {
                freq: 440,
                cutoff: 200,
                resonance: 1,
                env_amount: 0,
                lfo_depth: 0,
                detune: 0,
                osc3: 0,
                glide: 0.001,
                attack: 0.001,
                decay: 0.01,
                sustain: 1.0,
                release: 0.01,
                gain: 1.0,
                gate: 1,
            });
            const magClosed = computeSinusoidalAmplitude(outputClosed, sampleRate, 440, startSample, endSample);

            // With env_amount = 0.8 and sustain = 1.0, filter opens to ~20 kHz
            const outputOpen = await renderMinimoog(generator, sampleRate, {
                freq: 440,
                cutoff: 200,
                resonance: 1,
                env_amount: 0.8,
                lfo_depth: 0,
                detune: 0,
                osc3: 0,
                glide: 0.001,
                attack: 0.001,
                decay: 0.01,
                sustain: 1.0,
                release: 0.01,
                gain: 1.0,
                gate: 1,
            });
            const magOpen = computeSinusoidalAmplitude(outputOpen, sampleRate, 440, startSample, endSample);

            const boostDb = 20 * Math.log10(magOpen / magClosed);
            expect(boostDb).toBeGreaterThan(20);
        });
    });

    describe('LFO modulation', () => {
        it('produces finite and clean audio under active LFO cutoff modulation', async () => {
            const sampleRate = 48_000;
            const output = await renderMinimoog(generator, sampleRate, {
                freq: 440,
                cutoff: 1800,
                resonance: 4,
                env_amount: 0.3,
                lfo_rate: 5,
                lfo_depth: 0.5,
                gain: 0.8,
                gate: 1,
            });

            expect(output.length).toBeGreaterThan(0);
            let sumSq = 0;
            for (let i = 0; i < output.length; i++) {
                const s = output[i];
                expect(Number.isFinite(s)).toBe(true);
                sumSq += (s ?? 0) * (s ?? 0);
            }
            const rms = Math.sqrt(sumSq / output.length);
            expect(rms).toBeGreaterThan(0.01);
        });
    });

    describe('extreme and boundary stability', () => {
        const sampleRates = [44_100, 48_000, 96_000];

        for (const sampleRate of sampleRates) {
            it(`${sampleRate} Hz: remains stable with max cutoff (18000), max resonance (25), and max freq (12000)`, async () => {
                const output = await renderMinimoog(
                    generator,
                    sampleRate,
                    {
                        freq: 12_000,
                        cutoff: 18_000,
                        resonance: 25,
                        env_amount: 1.0,
                        gain: 1.0,
                        gate: 1,
                    },
                    0.2
                );

                expect(output.length).toBeGreaterThan(0);
                for (let i = 0; i < output.length; i++) {
                    expect(Number.isFinite(output[i])).toBe(true);
                }
            });
        }
    });

    describe('presets sanity', () => {
        it('Classic Lead renders finite audio with audible fundamental', async () => {
            const sampleRate = 48_000;
            const output = await renderMinimoog(generator, sampleRate, {
                freq: 440,
                glide: 0.08,
                detune: 7,
                osc3: 0.3,
                cutoff: 2500,
                resonance: 4,
                env_amount: 0.4,
                attack: 0.005,
                decay: 0.25,
                sustain: 0.6,
                release: 0.3,
                gain: 0.5,
                gate: 1,
            });

            for (let i = 0; i < output.length; i++) {
                expect(Number.isFinite(output[i])).toBe(true);
            }
            const mag = computeSinusoidalAmplitude(
                output,
                sampleRate,
                440,
                Math.floor(0.4 * sampleRate),
                Math.floor(0.8 * sampleRate)
            );
            expect(mag).toBeGreaterThan(0.01);
        });

        it('Screaming Lead renders finite audio with audible fundamental', async () => {
            const sampleRate = 48_000;
            const output = await renderMinimoog(generator, sampleRate, {
                freq: 440,
                glide: 0.12,
                detune: 15,
                osc3: 0.5,
                cutoff: 3500,
                resonance: 18,
                env_amount: 0.6,
                attack: 0.01,
                decay: 0.2,
                sustain: 0.5,
                release: 0.4,
                gain: 0.45,
                gate: 1,
            });

            let sumSq = 0;
            for (let i = 0; i < output.length; i++) {
                const s = output[i];
                expect(Number.isFinite(s)).toBe(true);
                sumSq += (s ?? 0) * (s ?? 0);
            }
            const rms = Math.sqrt(sumSq / output.length);
            expect(rms).toBeGreaterThan(0.01);

            const mag = computeSinusoidalAmplitude(
                output,
                sampleRate,
                440,
                Math.floor(0.4 * sampleRate),
                Math.floor(0.8 * sampleRate)
            );
            expect(mag).toBeGreaterThan(0.001);
        });

        it('Moog Bass renders finite audio with audible fundamental', async () => {
            const sampleRate = 48_000;
            const output = await renderMinimoog(generator, sampleRate, {
                freq: 110,
                glide: 0.05,
                detune: 5,
                osc3: 0.4,
                cutoff: 800,
                resonance: 6,
                env_amount: 0.5,
                attack: 0.003,
                decay: 0.15,
                sustain: 0.4,
                release: 0.15,
                gain: 0.55,
                gate: 1,
            });

            for (let i = 0; i < output.length; i++) {
                expect(Number.isFinite(output[i])).toBe(true);
            }
            const mag = computeSinusoidalAmplitude(
                output,
                sampleRate,
                110,
                Math.floor(0.3 * sampleRate),
                Math.floor(0.7 * sampleRate)
            );
            expect(mag).toBeGreaterThan(0.01);
        });
    });

    describe('bounded maximum resonance', () => {
        type OfflineProcessor = Awaited<ReturnType<FaustMonoDspGeneratorType['createOfflineProcessor']>>;

        type SampleStats = {
            nonFiniteCount: number;
            peak: number;
        };

        const ISSUE_BASE_SETTINGS: Settings = {
            freq: 440,
            cutoff: 440,
            resonance: 25,
            env_amount: 0,
            lfo_depth: 0,
            detune: 0,
            osc3: 0.3,
            glide: 0.001,
            attack: 0.005,
            decay: 0.25,
            sustain: 0.6,
            release: 0.3,
            gain: 82 / 127,
            gate: 1,
        };

        const WORST_CASE_BASE_SETTINGS: Settings = {
            gain: 1,
            sustain: 1,
            osc3: 1,
            detune: 0,
            env_amount: 0,
            lfo_depth: 0,
            glide: 0.001,
            attack: 0.001,
            decay: 0.01,
            release: 0.01,
            resonance: 25,
            gate: 1,
        };

        type RenderPhase = {
            settings: Settings;
            durationS: number;
        };

        function alignToBlock(seconds: number, sampleRate: number, blockSize: number): number {
            return Math.ceil((seconds * sampleRate) / blockSize) * blockSize;
        }

        function measureSampleStats(
            samples: Float32Array,
            startSample = 0,
            endSample = samples.length
        ): SampleStats {
            const from = Math.max(0, startSample);
            const to = Math.min(samples.length, endSample);
            let nonFiniteCount = 0;
            let peak = 0;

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
            }

            return { nonFiniteCount, peak };
        }

        function applySettings(processor: OfflineProcessor, settings: Settings): void {
            for (const [name, value] of Object.entries(settings)) {
                const address = paramAddressMap.get(name) ?? name;
                processor.setParamValue(address, value);
            }
        }

        function renderBlocks(
            processor: OfflineProcessor,
            inputs: Float32Array[],
            block: Float32Array[],
            output: Float32Array,
            startOffset: number,
            sampleCount: number,
            blockSize: number
        ): number {
            const endOffset = startOffset + sampleCount;
            let offset = startOffset;

            while (offset < endOffset) {
                processor.compute(inputs, block);
                const firstChannel = block[0];
                for (let i = 0; i < blockSize; i++) {
                    if (offset + i < endOffset) {
                        output[offset + i] = firstChannel?.[i] ?? 0;
                    }
                }
                offset += blockSize;
            }

            return endOffset;
        }

        async function renderPhases(
            sampleRate: number,
            phases: RenderPhase[],
            blockSize = 128
        ): Promise<{ output: Float32Array; phaseStarts: number[] }> {
            const processor = await generator.createOfflineProcessor(sampleRate, blockSize);
            processor.start();

            const inputs = Array.from({ length: processor.getNumInputs() }, () => new Float32Array(blockSize));
            const block = Array.from({ length: processor.getNumOutputs() }, () => new Float32Array(blockSize));

            const phaseSampleCounts = phases.map((phase) => alignToBlock(phase.durationS, sampleRate, blockSize));
            const totalSamples = phaseSampleCounts.reduce((sum, count) => sum + count, 0);
            const output = new Float32Array(totalSamples);
            const phaseStarts: number[] = [];

            let offset = 0;
            for (let i = 0; i < phases.length; i++) {
                const phase = phases[i];
                const sampleCount = phaseSampleCounts[i];
                if (!phase || sampleCount === undefined) {
                    throw new Error('Expected phase and sample count');
                }
                phaseStarts.push(offset);
                applySettings(processor, phase.settings);
                offset = renderBlocks(processor, inputs, block, output, offset, sampleCount, blockSize);
            }

            return { output, phaseStarts };
        }

        async function renderNoteRetrigger(
            sampleRate: number,
            baseSettings: Settings,
            releaseS: number,
            nextFreq: number,
            blockSize = 128
        ): Promise<{ output: Float32Array; note2StartSample: number }> {
            const { output, phaseStarts } = await renderPhases(
                sampleRate,
                [
                    { settings: { ...baseSettings, release: releaseS, gate: 1 }, durationS: 5 },
                    { settings: { gate: 0 }, durationS: releaseS + 0.05 },
                    { settings: { freq: nextFreq, gate: 1 }, durationS: 0.5 },
                ],
                blockSize
            );
            const note2StartSample = phaseStarts[2];
            if (note2StartSample === undefined) {
                throw new Error('Expected phase start for retriggered note');
            }
            return { output, note2StartSample };
        }

        const sampleRates = [44_100, 48_000, 96_000];

        for (const sampleRate of sampleRates) {
            it(
                `${sampleRate} Hz: 30s held note at resonance 25 remains bounded without runaway`,
                async () => {
                    const lowResOutput = await renderMinimoog(
                        generator,
                        sampleRate,
                        { ...ISSUE_BASE_SETTINGS, resonance: 0.707 },
                        1.0
                    );
                    const lowResStats = measureSampleStats(lowResOutput);
                    expect(lowResStats.nonFiniteCount).toBe(0);

                    const output = await renderMinimoog(generator, sampleRate, ISSUE_BASE_SETTINGS, 30.0);
                    const fullStats = measureSampleStats(output);
                    expect(fullStats.nonFiniteCount).toBe(0);
                    expect(fullStats.peak).toBeLessThan(0.5);

                    const steady1to2sStats = measureSampleStats(
                        output,
                        Math.floor(1 * sampleRate),
                        Math.floor(2 * sampleRate)
                    );
                    const last5sStats = measureSampleStats(output, Math.floor(25 * sampleRate), output.length);
                    expect(last5sStats.peak).toBeLessThanOrEqual(steady1to2sStats.peak * 1.05);
                    expect(fullStats.peak).toBeGreaterThanOrEqual(lowResStats.peak * 3);
                },
                60_000
            );
        }

        it(
            '48000 Hz: peak grows monotonically through 25 and hard-clamps past 25',
            async () => {
                const sampleRate = 48_000;
                const resonanceValues = [0.707, 12.8535, 18, 22, 25, 30];
                const peaks: number[] = [];

                for (const resonance of resonanceValues) {
                    const output = await renderMinimoog(
                        generator,
                        sampleRate,
                        { ...ISSUE_BASE_SETTINGS, resonance },
                        2.0
                    );
                    const stats = measureSampleStats(output);
                    expect(stats.nonFiniteCount).toBe(0);
                    peaks.push(stats.peak);
                }

                for (let i = 1; i <= 4; i++) {
                    const prev = peaks[i - 1];
                    const curr = peaks[i];
                    if (prev === undefined || curr === undefined) {
                        throw new Error('Expected peak measurement for every resonance step');
                    }
                    expect(curr).toBeGreaterThan(prev);
                }

                const peakAt25 = peaks[4];
                const peakAt30 = peaks[5];
                if (peakAt25 === undefined || peakAt30 === undefined) {
                    throw new Error('Expected peak measurements at resonance 25 and 30');
                }
                expect(peakAt30).toBeCloseTo(peakAt25, 5);
            },
            60_000
        );

        for (const sampleRate of sampleRates) {
            it(
                `${sampleRate} Hz: worst-case single voice stays below full scale across 80, 440, and 12000 Hz`,
                async () => {
                    for (const freq of [80, 440, 12_000]) {
                        const output = await renderMinimoog(
                            generator,
                            sampleRate,
                            { ...WORST_CASE_BASE_SETTINGS, freq, cutoff: freq },
                            2.0
                        );
                        const stats = measureSampleStats(output);
                        expect(stats.nonFiniteCount).toBe(0);
                        expect(stats.peak).toBeLessThan(1.0);
                    }
                },
                60_000
            );
        }

        it(
            '48000 Hz: envelope-swept cutoff landing on note pitch stays bounded',
            async () => {
                const output = await renderMinimoog(
                    generator,
                    48_000,
                    {
                        freq: 440,
                        cutoff: 120,
                        env_amount: 0.5,
                        sustain: 0.3762,
                        attack: 0.05,
                        decay: 0.25,
                        release: 0.3,
                        osc3: 0.3,
                        detune: 0,
                        lfo_depth: 0,
                        glide: 0.001,
                        gain: 82 / 127,
                        resonance: 25,
                        gate: 1,
                    },
                    10.0
                );
                const stats = measureSampleStats(output);
                expect(stats.nonFiniteCount).toBe(0);
                expect(stats.peak).toBeLessThan(0.5);
            },
            60_000
        );

        for (const sampleRate of sampleRates) {
            it(
                `${sampleRate} Hz: note retrigger after release stays bounded`,
                async () => {
                    const retriggerCases = [
                        { release: 0.3, nextFreq: 523.25 },
                        { release: 0.01, nextFreq: 440 },
                    ];

                    for (const { release, nextFreq } of retriggerCases) {
                        const { output, note2StartSample } = await renderNoteRetrigger(
                            sampleRate,
                            ISSUE_BASE_SETTINGS,
                            release,
                            nextFreq
                        );
                        const fullStats = measureSampleStats(output);
                        expect(fullStats.nonFiniteCount).toBe(0);

                        const first10msEnd = note2StartSample + Math.floor(0.01 * sampleRate);
                        const note2First10ms = measureSampleStats(output, note2StartSample, first10msEnd);
                        const note2Full = measureSampleStats(output, note2StartSample, output.length);
                        expect(note2First10ms.peak).toBeLessThan(0.6);
                        expect(note2Full.peak).toBeLessThan(0.6);
                    }
                },
                60_000
            );
        }

        it(
            '48000 Hz: resonant peak at 440 Hz grows relative to 110 Hz fundamental across resonance range',
            async () => {
                const sampleRate = 48_000;
                const startSample = Math.floor(0.5 * sampleRate);
                const endSample = Math.floor(1.0 * sampleRate);
                const ratios: number[] = [];

                for (const resonance of [0.707, 4, 12.8535, 18, 25]) {
                    const output = await renderMinimoog(
                        generator,
                        sampleRate,
                        { ...ISSUE_BASE_SETTINGS, freq: 110, cutoff: 440, resonance },
                        1.0
                    );
                    const stats = measureSampleStats(output);
                    expect(stats.nonFiniteCount).toBe(0);

                    const f0 = computeSinusoidalAmplitude(output, sampleRate, 110, startSample, endSample);
                    const h4 = computeSinusoidalAmplitude(output, sampleRate, 440, startSample, endSample);
                    expect(f0).toBeGreaterThan(0);
                    ratios.push(h4 / f0);
                }

                for (let i = 1; i < ratios.length; i++) {
                    const prev = ratios[i - 1];
                    const curr = ratios[i];
                    if (prev === undefined || curr === undefined) {
                        throw new Error('Expected harmonic ratio for every resonance step');
                    }
                    expect(curr).toBeGreaterThan(prev);
                }

                const ratioAt25 = ratios[ratios.length - 1];
                if (ratioAt25 === undefined) {
                    throw new Error('Expected harmonic ratio at resonance 25');
                }
                expect(ratioAt25).toBeGreaterThan(1);
            },
            60_000
        );

        for (const sampleRate of sampleRates) {
            it(
                `${sampleRate} Hz: worst-case LFO sweep at resonance 25 stays below full scale`,
                async () => {
                    const sweepCases = [
                        { freq: 1800, lfoRate: 0.1 },
                        { freq: 1800, lfoRate: 1 },
                        { freq: 8000, lfoRate: 1 },
                        { freq: 12_000, lfoRate: 1 },
                    ];

                    for (const { freq, lfoRate } of sweepCases) {
                        const output = await renderMinimoog(
                            generator,
                            sampleRate,
                            {
                                ...WORST_CASE_BASE_SETTINGS,
                                freq,
                                cutoff: freq,
                                lfo_depth: 1,
                                lfo_rate: lfoRate,
                            },
                            3.0
                        );
                        const stats = measureSampleStats(output);
                        expect(stats.nonFiniteCount).toBe(0);
                        expect(stats.peak).toBeLessThan(1.0);
                    }
                },
                60_000
            );

            it(
                `${sampleRate} Hz: dynamic cutoff steps at resonance 25 stay below full scale`,
                async () => {
                    const { output } = await renderPhases(sampleRate, [
                        { settings: { ...WORST_CASE_BASE_SETTINGS, freq: 440, cutoff: 18_000 }, durationS: 1 },
                        { settings: { cutoff: 440 }, durationS: 1 },
                        { settings: { cutoff: 18_000 }, durationS: 1 },
                    ]);
                    const stats = measureSampleStats(output);
                    expect(stats.nonFiniteCount).toBe(0);
                    expect(stats.peak).toBeLessThan(1.0);
                },
                60_000
            );
        }
    });
});
