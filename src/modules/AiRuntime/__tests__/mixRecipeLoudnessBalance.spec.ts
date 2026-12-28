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
 * Models the zero-latency `tanh` waveshaper. Chromium Blink's `WaveShaperNode`
 * with `oversample: '4x'` carries internal latency (192 samples at 48 kHz), and
 * `createDistortion` now sends both its dry and wet branches through the same
 * oversampling path, so their blend is latency-matched (#9468). The model keeps
 * both branches at zero latency; this comparison reads only RMS level.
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
        let sample: number;
        if (hitIndex % 2 === 0) {
            sample = env * (0.9 * Math.sin(2 * Math.PI * (60 + 90 * Math.exp(-hitTime / 0.03)) * hitTime));
        } else {
            sample = env * (0.6 * Math.sin(2 * Math.PI * 200 * hitTime) + 0.3 * Math.sin(2 * Math.PI * 1800 * hitTime));
        }
        left[index] = sample;
        right[index] = sample * 0.96;
    }
    return scaleToRmsDb({ left, right }, -18);
}

function serialPeakingMagnitudeDb(filters: readonly Biquad[], frequencyHz: number): number {
    const omega = (2 * Math.PI * frequencyHz) / SAMPLE_RATE;
    const cos1 = Math.cos(omega);
    const sin1 = Math.sin(omega);
    const cos2 = Math.cos(2 * omega);
    const sin2 = Math.sin(2 * omega);
    let totalDb = 0;
    for (const bq of filters) {
        const numR = bq.b0 + bq.b1 * cos1 + bq.b2 * cos2;
        const numI = -bq.b1 * sin1 - bq.b2 * sin2;
        const denR = 1 + bq.a1 * cos1 + bq.a2 * cos2;
        const denI = -bq.a1 * sin1 - bq.a2 * sin2;
        totalDb += 20 * Math.log10(Math.hypot(numR, numI) / Math.hypot(denR, denI));
    }
    return totalDb;
}

type IrConfig = {
    duration: number;
    decayT60: number;
    earlyMs: number;
    earlyLevel: number;
    diffusion: number;
    hfDamping: number;
    lfDamping: number;
};

/** Local mirror of `IR_GENERATORS` (`small-room` and `plate`) with W3C `ConvolverNode` RMS normalization. */
const LOCAL_IR_CONFIGS: Readonly<Record<number, IrConfig>> = {
    0: { duration: 0.6, decayT60: 0.4, earlyMs: 15, earlyLevel: 2.0, diffusion: 0.6, hfDamping: 6000, lfDamping: 80 },
    3: { duration: 2.5, decayT60: 2.0, earlyMs: 5, earlyLevel: 2.5, diffusion: 0.7, hfDamping: 8000, lfDamping: 100 },
};

function mulberry32(seed: number): () => number {
    let state = seed | 0;
    return () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function generateNormalizedIr(config: IrConfig): { channels: [Float64Array, Float64Array]; scale: number } {
    const length = Math.ceil(SAMPLE_RATE * config.duration);
    const decayRate = -6.9078 / (config.decayT60 * SAMPLE_RATE);
    const earlySamples = Math.floor((config.earlyMs * SAMPLE_RATE) / 1000);
    let seed = 2166136261;
    for (const value of [
        config.duration,
        config.decayT60,
        config.earlyMs,
        config.earlyLevel,
        config.diffusion,
        config.hfDamping,
        config.lfDamping,
    ]) {
        seed = Math.imul(seed ^ (Math.round(value * 1000) | 0), 16777619);
    }
    const baseSeed = seed >>> 0;
    const channels: [Float64Array, Float64Array] = [new Float64Array(length), new Float64Array(length)];
    for (let ch = 0; ch < 2; ch++) {
        const rng = mulberry32(Math.imul(baseSeed ^ ((ch + 1) * 0x9e3779b9), 0x85ebca6b) >>> 0);
        const data = channels[ch]!;
        let lpState = 0;
        let hpState = 0;
        const lpCoeff = Math.exp((-2 * Math.PI * config.hfDamping) / SAMPLE_RATE);
        const hpCoeff = Math.exp((-2 * Math.PI * config.lfDamping) / SAMPLE_RATE);
        for (let index = 0; index < length; index++) {
            let sample = rng() * 2 - 1;
            if (index < earlySamples) {
                const spacing = Math.floor(SAMPLE_RATE * 0.003 * (1 + ch * 0.2));
                sample *= index % spacing < 2 ? config.earlyLevel : config.earlyLevel * config.diffusion * 0.3;
            }
            sample *= Math.exp(decayRate * index);
            const effectiveLpCoeff = lpCoeff * (1 - (index / length) * 0.3);
            lpState = lpState * effectiveLpCoeff + sample * (1 - effectiveLpCoeff);
            sample = sample * (1 - config.diffusion) + lpState * config.diffusion;
            if (config.lfDamping > 10) {
                hpState = hpState * hpCoeff + sample * (1 - hpCoeff);
                sample -= hpState * 0.5;
            }
            data[index] = sample;
        }
    }
    let power = 0;
    for (const channel of channels) {
        for (let index = 0; index < length; index++) {
            power += channel[index]! ** 2;
        }
    }
    const rmsPower = Math.max(0.000125, Math.sqrt(power / (2 * length)));
    const scale = (1 / rmsPower) * 0.00125 * (44_100 / SAMPLE_RATE);
    return { channels, scale };
}

function fftInPlace(real: Float64Array, imag: Float64Array, inverse = false): void {
    const size = real.length;
    for (let i = 1, j = 0; i < size; i++) {
        let bit = size >> 1;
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
    const sign = inverse ? 1 : -1;
    for (let len = 2; len <= size; len <<= 1) {
        const angle = (sign * 2 * Math.PI) / len;
        const wLenR = Math.cos(angle);
        const wLenI = Math.sin(angle);
        for (let i = 0; i < size; i += len) {
            let wR = 1;
            let wI = 0;
            const half = len >> 1;
            for (let j = 0; j < half; j++) {
                const u = i + j;
                const v = u + half;
                const tr = real[v]! * wR - imag[v]! * wI;
                const ti = real[v]! * wI + imag[v]! * wR;
                real[v] = real[u]! - tr;
                imag[v] = imag[u]! - ti;
                real[u] = real[u]! + tr;
                imag[u] = imag[u]! + ti;
                const nextWR = wR * wLenR - wI * wLenI;
                wI = wR * wLenI + wI * wLenR;
                wR = nextWR;
            }
        }
    }
    if (inverse) {
        for (let i = 0; i < size; i++) {
            real[i] = real[i]! / size;
            imag[i] = imag[i]! / size;
        }
    }
}

function convolveChannel(input: Float64Array, ir: Float64Array, scale: number): Float64Array {
    let fftSize = 1;
    while (fftSize < input.length + ir.length - 1) {
        fftSize <<= 1;
    }
    const xr = new Float64Array(fftSize);
    const xi = new Float64Array(fftSize);
    const hr = new Float64Array(fftSize);
    const hi = new Float64Array(fftSize);
    xr.set(input);
    for (let i = 0; i < ir.length; i++) {
        hr[i] = ir[i]! * scale;
    }
    fftInPlace(xr, xi);
    fftInPlace(hr, hi);
    for (let i = 0; i < fftSize; i++) {
        const tr = xr[i]! * hr[i]! - xi[i]! * hi[i]!;
        const ti = xr[i]! * hi[i]! + xi[i]! * hr[i]!;
        xr[i] = tr;
        xi[i] = ti;
    }
    fftInPlace(xr, xi, true);
    return xr.subarray(0, input.length);
}

/** Mirrors `createConvolutionReverb` (`predelay -> lowcut HP -> highcut LP -> ConvolverNode -> wet`, `dry = 1 - mix`). */
function applyConvolutionReverb(signal: Stereo, params: Record<string, number>): Stereo {
    const irConfig = LOCAL_IR_CONFIGS[Math.round(params['conv-ir'] ?? 0)];
    if (!irConfig) {
        throw new Error(`No local IR mirror for conv-ir=${String(params['conv-ir'])}`);
    }
    const ir = generateNormalizedIr(irConfig);
    const mix = params['conv-mix'] ?? 0.4;
    const predelaySamples = Math.round(((params['conv-predelay'] ?? 10) / 1000) * SAMPLE_RATE);
    const hp = highpassBiquad(params['conv-lowcut'] ?? 60, 0.7);
    const lp = lowpassBiquad(params['conv-highcut'] ?? 12_000, 0.7);
    const prepareWetInput = (channel: Float64Array): Float64Array => {
        const delayed = new Float64Array(channel.length);
        for (let i = predelaySamples; i < channel.length; i++) {
            delayed[i] = channel[i - predelaySamples]!;
        }
        return applyBiquad(applyBiquad(delayed, hp), lp);
    };
    const wetL = convolveChannel(prepareWetInput(signal.left), ir.channels[0], ir.scale);
    const wetR = convolveChannel(prepareWetInput(signal.right), ir.channels[1], ir.scale);
    const outL = new Float64Array(signal.left.length);
    const outR = new Float64Array(signal.right.length);
    for (let i = 0; i < signal.left.length; i++) {
        outL[i] = (1 - mix) * signal.left[i]! + mix * wetL[i]!;
        outR[i] = (1 - mix) * signal.right[i]! + mix * wetR[i]!;
    }
    return { left: outL, right: outR };
}

function applyConvolutionRecipe(signal: Stereo, recipe: MixRecipe): Stereo {
    let current = signal;
    for (const step of recipe.steps) {
        const params = midpointParameters(step);
        if (step.deviceType === 'builtin-convolution-reverb') {
            current = applyConvolutionReverb(current, params);
        } else if (step.deviceType === 'builtin-eq') {
            current = applyEq(current, params);
        } else if (step.deviceType === 'builtin-gain') {
            const gain = 10 ** ((params['gain-level'] ?? 0) / 20);
            current = {
                left: current.left.map((sample) => sample * gain),
                right: current.right.map((sample) => sample * gain),
            };
        } else {
            throw new Error(`Unexpected device ${step.deviceType} in ${recipe.id}`);
        }
    }
    return current;
}

function samplePeakDb(signal: Stereo): number {
    let peak = 0;
    for (const channel of [signal.left, signal.right]) {
        for (let i = 0; i < channel.length; i++) {
            const abs = Math.abs(channel[i]!);
            if (abs > peak) {
                peak = abs;
            }
        }
    }
    return 20 * Math.log10(peak);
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

    it.each(['bass-warm', 'drums-warm', 'bass-thin', 'keys-thin', 'drums-thin', 'guitar-thin'])(
        '%s keeps serial peaking response within ±2.0 dB across 20 Hz to 20 kHz at window midpoint',
        (recipeId) => {
            const recipe = findRecipe(recipeId);
            const params = midpointParameters(recipe.steps[0]!);
            const filters = [
                peakingBiquad(params['eq-low-freq'] ?? 100, params['eq-low-gain'] ?? 0, params['eq-low-q'] ?? 1),
                peakingBiquad(params['eq-mid-freq'] ?? 1000, params['eq-mid-gain'] ?? 0, params['eq-mid-q'] ?? 1),
                peakingBiquad(params['eq-high-freq'] ?? 8000, params['eq-high-gain'] ?? 0, params['eq-high-q'] ?? 1),
            ];
            let worstDb = 0;
            let worstHz = 20;
            for (let step = 0; step <= 1000; step++) {
                const frequencyHz = 20 * (20_000 / 20) ** (step / 1000);
                const magDb = serialPeakingMagnitudeDb(filters, frequencyHz);
                if (Math.abs(magDb) > Math.abs(worstDb)) {
                    worstDb = magDb;
                    worstHz = frequencyHz;
                }
            }
            expect(
                Math.abs(worstDb),
                `${recipeId} peak ${worstDb.toFixed(3)} dB at ${Math.round(worstHz)} Hz`
            ).toBeLessThanOrEqual(MAX_MIDPOINT_LU_SHIFT + 1e-6);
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
        '%s drops rms increase, compensates dry attenuation with builtin-gain [1.5, 3], and renders within ±2.0 LU at midpoint',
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

            const sources: readonly { name: string; signal: Stereo }[] = [
                { name: 'broadband', signal: SATURATION_SOURCES['master-vintage']! },
                { name: 'harmonic', signal: SATURATION_SOURCES['vocal-vintage']! },
                { name: 'percussive', signal: percussiveSource() },
            ];
            for (const source of sources) {
                const wet = applyConvolutionRecipe(source.signal, recipe);
                const deltaLu = measureLufs(toAudioBuffer(wet)) - measureLufs(toAudioBuffer(source.signal));
                const deltaPeakDb = samplePeakDb(wet) - samplePeakDb(source.signal);
                expect(
                    Math.abs(deltaLu),
                    `${recipeId} on ${source.name} (${deltaLu.toFixed(2)} LU)`
                ).toBeLessThanOrEqual(MAX_MIDPOINT_LU_SHIFT);
                expect(deltaPeakDb, `${recipeId} peak on ${source.name}`).toBeLessThanOrEqual(1.5);
            }
        }
    );
});
