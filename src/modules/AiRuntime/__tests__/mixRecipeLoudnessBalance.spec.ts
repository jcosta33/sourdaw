import { describe, expect, it } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { type Track } from '#/modules/Arrangement/stores';
import { getMixRecipeCatalog } from '#/modules/Arrangement/useCases';
import { measureAgentScopeRender } from '#/modules/AudioAnalysis/useCases';

import { metricGoalAudioBuffer } from '../useCases/__tests__/metricGoalWorkflowFixture';
import { createTrack } from '../useCases/__tests__/trackFixture';
import { objectiveMetricProjection } from '../useCases/objectiveMetricProjection';

import { createAcceptanceRenderLaw, type SourceProfile } from './acceptanceRenderLaw';

registerDeviceEnginePorts();

type MixRecipe = ReturnType<typeof getMixRecipeCatalog>['recipes'][number];
type Stereo = { left: Float64Array; right: Float64Array };
type Biquad = { b0: number; b1: number; b2: number; a1: number; a2: number };

const SAMPLE_RATE = 48_000;
const TEMPO = 120;
const BEATS = 8;
const MAX_MIDPOINT_LU_SHIFT = 2.0;

function midpointParameters(step: MixRecipe['steps'][number]): Record<string, number> {
    return Object.fromEntries(
        step.parameters.map((parameter) => [parameter.paramId, (parameter.minimum + parameter.maximum) / 2])
    );
}

function measureLufs(buffer: AudioBuffer): number {
    const measured = measureAgentScopeRender(buffer, ['integratedLoudness']);
    const projection = objectiveMetricProjection('integratedLoudness', measured.integratedLoudness, null);
    if (projection === null) {
        throw new Error('integratedLoudness was not measured');
    }
    return projection.value;
}

function toAudioBuffer(signal: Stereo): AudioBuffer {
    const buffer = metricGoalAudioBuffer(() => 0, signal.left.length / SAMPLE_RATE, SAMPLE_RATE);
    buffer.getChannelData(0).set(signal.left);
    buffer.getChannelData(1).set(signal.right);
    return buffer;
}

function normaliseBiquad(b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Biquad {
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Web Audio `peaking` response (Audio EQ Cookbook bell, linear Q). */
function peakingBiquad(frequency: number, gainDb: number, q: number): Biquad {
    const amp = 10 ** (gainDb / 40);
    const omega = (2 * Math.PI * frequency) / SAMPLE_RATE;
    const alpha = Math.sin(omega) / (2 * q);
    const cos = Math.cos(omega);
    return normaliseBiquad(1 + alpha * amp, -2 * cos, 1 - alpha * amp, 1 + alpha / amp, -2 * cos, 1 - alpha / amp);
}

/** Web Audio `lowpass` response (Q in dB). */
function lowpassBiquad(frequency: number, qDb = 1): Biquad {
    const omega = (2 * Math.PI * frequency) / SAMPLE_RATE;
    const alpha = Math.sin(omega) / (2 * 10 ** (qDb / 20));
    const cos = Math.cos(omega);
    return normaliseBiquad((1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
}

/** Web Audio `highpass` response (Q in dB). */
function highpassBiquad(frequency: number, qDb = 0.7): Biquad {
    const omega = (2 * Math.PI * frequency) / SAMPLE_RATE;
    const alpha = Math.sin(omega) / (2 * 10 ** (qDb / 20));
    const cos = Math.cos(omega);
    return normaliseBiquad((1 + cos) / 2, -(1 + cos), (1 + cos) / 2, 1 + alpha, -2 * cos, 1 - alpha);
}

function applyBiquad(samples: Float64Array, bq: Biquad): Float64Array {
    const out = new Float64Array(samples.length);
    let x1 = 0;
    let x2 = 0;
    let y1 = 0;
    let y2 = 0;
    for (let index = 0; index < samples.length; index++) {
        const x0 = samples[index]!;
        const y0 = bq.b0 * x0 + bq.b1 * x1 + bq.b2 * x2 - bq.a1 * y1 - bq.a2 * y2;
        out[index] = y0;
        x2 = x1;
        x1 = x0;
        y2 = y1;
        y1 = y0;
    }
    return out;
}

/**
 * Mirrors `createDistortion` (`dry*(1-mix) + mix * 10^(dist-output/20) * lowpass(tanh(max(0.1, drive)*x), dist-tone)`).
 * Checked against real Chromium `OfflineAudioContext` in scratch verification (the offline render node cannot run in Vitest).
 */
function applyDistortion(signal: Stereo, params: Record<string, number>): Stereo {
    const drive = Math.max(0.1, params['dist-drive'] ?? 20);
    const tone = params['dist-tone'] ?? 4000;
    const mix = params['dist-mix'] ?? 0.5;
    const outputGain = 10 ** ((params['dist-output'] ?? 0) / 20);
    const lowpass = lowpassBiquad(tone, 1);

    const processChannel = (channel: Float64Array): Float64Array => {
        const shaped = new Float64Array(channel.length);
        for (let index = 0; index < channel.length; index++) {
            shaped[index] = Math.tanh(drive * channel[index]!);
        }
        const filtered = applyBiquad(shaped, lowpass);
        const out = new Float64Array(channel.length);
        for (let index = 0; index < channel.length; index++) {
            out[index] = (1 - mix) * channel[index]! + mix * outputGain * filtered[index]!;
        }
        return out;
    };

    return { left: processChannel(signal.left), right: processChannel(signal.right) };
}

/** Mirrors `createDelay` (filters inside the feedback loop; `wet` taps the delay output directly). */
function applyDelay(signal: Stereo, params: Record<string, number>): Stereo {
    const delaySamples = Math.max(1, Math.round(((params['delay-time'] ?? 250) / 1000) * SAMPLE_RATE));
    const feedback = params['delay-feedback'] ?? 0.4;
    const mix = params['delay-mix'] ?? 0.3;
    const hp = highpassBiquad(params['delay-lowcut'] ?? 80, 0.7);
    const lp = lowpassBiquad(params['delay-highcut'] ?? 12_000, 0.7);

    const processChannel = (channel: Float64Array): Float64Array => {
        const buffer = new Float64Array(delaySamples);
        const out = new Float64Array(channel.length);
        let writeIndex = 0;
        let hpX1 = 0;
        let hpX2 = 0;
        let hpY1 = 0;
        let hpY2 = 0;
        let lpX1 = 0;
        let lpX2 = 0;
        let lpY1 = 0;
        let lpY2 = 0;
        for (let index = 0; index < channel.length; index++) {
            const x = channel[index]!;
            const delayed = buffer[writeIndex]!;
            const hpY = hp.b0 * delayed + hp.b1 * hpX1 + hp.b2 * hpX2 - hp.a1 * hpY1 - hp.a2 * hpY2;
            hpX2 = hpX1;
            hpX1 = delayed;
            hpY2 = hpY1;
            hpY1 = hpY;
            const lpY = lp.b0 * hpY + lp.b1 * lpX1 + lp.b2 * lpX2 - lp.a1 * lpY1 - lp.a2 * lpY2;
            lpX2 = lpX1;
            lpX1 = hpY;
            lpY2 = lpY1;
            lpY1 = lpY;
            buffer[writeIndex] = x + feedback * lpY;
            writeIndex = (writeIndex + 1) % delaySamples;
            out[index] = (1 - mix) * x + mix * delayed;
        }
        return out;
    };

    return { left: processChannel(signal.left), right: processChannel(signal.right) };
}

/** Mirrors `createEq` (three serial peaking biquads with descriptor defaults). */
function applyEq(signal: Stereo, params: Record<string, number>): Stereo {
    const filters = [
        peakingBiquad(params['eq-low-freq'] ?? 100, params['eq-low-gain'] ?? 0, params['eq-low-q'] ?? 1),
        peakingBiquad(params['eq-mid-freq'] ?? 1000, params['eq-mid-gain'] ?? 0, params['eq-mid-q'] ?? 1),
        peakingBiquad(params['eq-high-freq'] ?? 8000, params['eq-high-gain'] ?? 0, params['eq-high-q'] ?? 1),
    ];
    let left = signal.left;
    let right = signal.right;
    for (const filter of filters) {
        left = applyBiquad(left, filter);
        right = applyBiquad(right, filter);
    }
    return { left, right };
}

function scaleToRmsDb(signal: Stereo, targetRmsDb: number): Stereo {
    const length = signal.left.length;
    let sumSq = 0;
    for (let index = 0; index < length; index++) {
        sumSq += signal.left[index]! ** 2 + signal.right[index]! ** 2;
    }
    const currentRms = Math.sqrt(sumSq / (length * 2));
    const gain = 10 ** (targetRmsDb / 20) / currentRms;
    return {
        left: signal.left.map((sample) => sample * gain),
        right: signal.right.map((sample) => sample * gain),
    };
}

function harmonicSource(partials: readonly [number, number][], seconds = 2): Stereo {
    const length = Math.round(seconds * SAMPLE_RATE);
    const left = new Float64Array(length);
    const right = new Float64Array(length);
    for (let index = 0; index < length; index++) {
        const time = index / SAMPLE_RATE;
        let l = 0;
        let r = 0;
        for (let k = 0; k < partials.length; k++) {
            const [freq, amp] = partials[k]!;
            const phase = 2 * Math.PI * freq * time;
            l += amp * Math.sin(phase);
            r += amp * Math.sin(phase - 0.12 * (k + 1));
        }
        left[index] = l;
        right[index] = r;
    }
    return scaleToRmsDb({ left, right }, -18);
}

function percussiveSource(seconds = 2): Stereo {
    const length = Math.round(seconds * SAMPLE_RATE);
    const left = new Float64Array(length);
    const right = new Float64Array(length);
    for (let index = 0; index < length; index++) {
        const time = index / SAMPLE_RATE;
        const hitTime = time % 0.5;
        const hitIndex = Math.floor(time / 0.5);
        const env = Math.exp(-hitTime / 0.08);
        const sample =
            hitIndex % 2 === 0
                ? env * (0.9 * Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-hitTime / 0.03)) * hitTime))
                : env * (0.6 * Math.sin(2 * Math.PI * 200 * hitTime) + 0.3 * Math.sin(2 * Math.PI * 1800 * hitTime));
        left[index] = sample;
        right[index] = sample * 0.96;
    }
    return scaleToRmsDb({ left, right }, -18);
}

function applySaturationRecipe(signal: Stereo, recipe: MixRecipe): Stereo {
    let current = signal;
    for (const step of recipe.steps) {
        const params = midpointParameters(step);
        if (step.deviceType === 'builtin-distortion') {
            current = applyDistortion(current, params);
        } else if (step.deviceType === 'builtin-delay') {
            current = applyDelay(current, params);
        } else if (step.deviceType === 'builtin-eq') {
            current = applyEq(current, params);
        } else {
            throw new Error(`Unexpected device ${step.deviceType} in ${recipe.id}`);
        }
    }
    return current;
}

describe('mix recipe loudness balance (#9147)', () => {
    const catalog = getMixRecipeCatalog().recipes;
    const findRecipe = (id: string): MixRecipe => {
        const recipe = catalog.find((entry) => entry.id === id);
        if (!recipe) {
            throw new Error(`Missing recipe ${id}`);
        }
        return recipe;
    };

    const EQ_BOOST_SOURCES: readonly { name: string; position: number; profile?: SourceProfile }[] = [
        { name: 'bass-heavy', position: 0, profile: { weights: [1, 0.1, 0, 0, 0, 0], sustain: 1 } },
        { name: 'low-mid-heavy', position: 1, profile: { weights: [0.2, 1, 0.1, 0, 0, 0], sustain: 1 } },
        { name: 'balanced', position: 1, profile: { weights: [1, 1, 1, 1, 1, 1], lag: Math.PI / 4 } },
    ];

    it.each(['bass-warm', 'drums-warm', 'bass-thin', 'keys-thin', 'drums-thin', 'guitar-thin'])(
        '%s stays within ±2.0 LU at window midpoint across low-register and balanced sources',
        (recipeId) => {
            const recipe = findRecipe(recipeId);
            const devices: Track['devices'] = recipe.steps.map((step, index) => ({
                id: `device-${String(index)}`,
                name: step.deviceType,
                type: step.deviceType,
                bypassed: false,
                parameterValues: midpointParameters(step),
            }));

            for (const source of EQ_BOOST_SOURCES) {
                const law = createAcceptanceRenderLaw({
                    trackPosition: () => source.position,
                    tempo: () => TEMPO,
                    liveTracks: () => [],
                    masterGain: () => 1,
                    sourceProfile: () => source.profile ?? {},
                });
                const dryTrack = createTrack({ id: 'dry', devices: [] });
                const wetTrack = createTrack({ id: 'wet', devices });
                const dryLufs = measureLufs(
                    law.renderTrack({ targetTrackId: 'dry', renderTracks: [dryTrack], startBeat: 0, endBeat: BEATS })
                );
                const wetLufs = measureLufs(
                    law.renderTrack({ targetTrackId: 'wet', renderTracks: [wetTrack], startBeat: 0, endBeat: BEATS })
                );
                expect(Math.abs(wetLufs - dryLufs), `${recipeId} on ${source.name}`).toBeLessThanOrEqual(
                    MAX_MIDPOINT_LU_SHIFT
                );
            }
        }
    );

    const SATURATION_SOURCES: Readonly<Record<string, Stereo>> = {
        'guitar-vintage': harmonicSource([
            [165, 0.9],
            [330, 0.8],
            [660, 0.55],
            [1320, 0.35],
            [2640, 0.18],
        ]),
        'bass-vintage': harmonicSource([
            [82, 1.0],
            [164, 0.7],
            [246, 0.4],
            [492, 0.15],
        ]),
        'vocal-vintage': harmonicSource([
            [220, 0.8],
            [440, 0.9],
            [880, 0.6],
            [1760, 0.35],
            [3520, 0.2],
            [7040, 0.08],
        ]),
        'master-vintage': harmonicSource([
            [110, 0.9],
            [220, 0.75],
            [440, 0.65],
            [880, 0.5],
            [1760, 0.35],
            [3520, 0.25],
            [7040, 0.12],
            [11_000, 0.06],
        ]),
        'drums-vintage': percussiveSource(),
    };

    it.each(['guitar-vintage', 'bass-vintage', 'vocal-vintage', 'master-vintage', 'drums-vintage'])(
        '%s stays within ±2.0 LU at window midpoint for nominal -18 dBFS RMS input',
        (recipeId) => {
            const recipe = findRecipe(recipeId);
            const dry = SATURATION_SOURCES[recipeId]!;
            const wet = applySaturationRecipe(dry, recipe);
            const deltaLu = measureLufs(toAudioBuffer(wet)) - measureLufs(toAudioBuffer(dry));
            expect(Math.abs(deltaLu), `${recipeId} midpoint delta ${deltaLu.toFixed(2)} LU`).toBeLessThanOrEqual(
                MAX_MIDPOINT_LU_SHIFT
            );
        }
    );

    it.each(['bus-vintage', 'drums-intimate'])(
        '%s drops the rms increase claim and compensates linear dry attenuation with builtin-gain [1.5, 3]',
        (recipeId) => {
            const recipe = findRecipe(recipeId);
            expect(recipe.metrics.some((claim) => claim.metric === 'rms' && claim.direction === 'increase')).toBe(
                false
            );
            const convStep = recipe.steps.find((step) => step.deviceType === 'builtin-convolution-reverb');
            const gainStep = recipe.steps.find((step) => step.deviceType === 'builtin-gain');
            expect(convStep).toBeDefined();
            expect(gainStep).toBeDefined();
            const convMix = midpointParameters(convStep!)['conv-mix']!;
            const gainParam = gainStep!.parameters.find((parameter) => parameter.paramId === 'gain-level')!;
            expect(gainParam).toEqual({ paramId: 'gain-level', minimum: 1.5, maximum: 3 });

            const gainMidDb = (gainParam.minimum + gainParam.maximum) / 2;
            const dryPathShiftDb = 20 * Math.log10(1 - convMix) + gainMidDb;
            expect(Math.abs(dryPathShiftDb), `${recipeId} compensated dry path`).toBeLessThanOrEqual(
                MAX_MIDPOINT_LU_SHIFT
            );
        }
    );
});
