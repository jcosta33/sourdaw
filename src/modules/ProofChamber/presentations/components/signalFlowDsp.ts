import { type ProofChamberEngineState } from '../../models/ProofChamberState';

import {
    type BiquadCoeffs,
    FDN_SWAY_RATES,
    PLATE_HALF_DELAYS,
    PLATE_INPUT_DIFFUSER_DELAYS,
    PLATE_LEFT_TAPS,
    PLATE_REF_RATE,
    PLATE_RIGHT_TAPS,
    REVERSE_EXAMPLE_HITS,
    SAMPLES_PER_MS,
    SIGNAL_FLOW_SAMPLE_RATE,
    SIGNAL_FLOW_TAU,
    SPRING_DISPERSION_STAGES,
    buildDecayEq,
    computeEarlyTapOffsets,
    computeFdnLineLengths,
    computeFdnLineLossDb,
    computeLoopModel,
    computePlateTankGain,
    computeSpringDispersion,
    engineKindOf,
    isPlateFrozen,
    isPlateShimmerActive,
    poleCoeff,
} from './signalFlowModel';

export {
    FDN_SWAY_RATES,
    PLATE_HALF_DELAYS,
    PLATE_INPUT_DIFFUSER_DELAYS,
    PLATE_LEFT_TAPS,
    PLATE_REF_RATE,
    PLATE_RIGHT_TAPS,
    REVERSE_EXAMPLE_HITS,
    SIGNAL_FLOW_HIGH_HZ,
    SIGNAL_FLOW_LOW_HZ,
    SIGNAL_FLOW_SAMPLE_RATE,
    SPRING_DISPERSION_STAGES,
    buildDecayEq,
    computeEarlyTapOffsets,
    computeFdnLineLengths,
    computeFdnLineLossDb,
    computeLoopModel,
    computePlateTankGain,
    computeSignalFlowReadout,
    computeSignalFlowWindowMs,
    computeSpringDispersion,
    engineKindOf,
    gainToLossDb,
    isPlateFrozen,
    isPlateShimmerActive,
    type SignalFlowReadout,
    type SignalFlowReadoutItem,
} from './signalFlowModel';

const PLATE_INPUT_GAINS = [0.75, 0.75, 0.625, 0.625] as const;

type BiquadChain = (input: number) => number;

function createBiquadChain(sections: readonly BiquadCoeffs[]): BiquadChain {
    const states = sections.map(([b0, b1, b2, a0, a1, a2]) => ({
        b0: b0 / a0,
        b1: b1 / a0,
        b2: b2 / a0,
        a1: a1 / a0,
        a2: a2 / a0,
        z1: 0,
        z2: 0,
    }));
    return (input) => {
        let value = input;
        for (const state of states) {
            const output = state.b0 * value + state.z1;
            state.z1 = state.b1 * value - state.a1 * output + state.z2;
            state.z2 = state.b2 * value - state.a2 * output;
            value = output;
        }
        return value;
    };
}

function lowpassCoeffs(hz: number, q: number): BiquadCoeffs {
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    const alpha = Math.sin(w) / (2 * q);
    const cos = Math.cos(w);
    return [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
}

function createGranularShifter(params: ProofChamberEngineState, seed: number): (input: number) => number {
    const grainSize = Math.floor(0.03 * SIGNAL_FLOW_SAMPLE_RATE);
    const bufLen = grainSize * 4;
    const buffer = new Float32Array(bufLen);
    const feed = createBiquadChain([lowpassCoeffs(6000, 0.541_196), lowpassCoeffs(6000, 1.306_563)]);
    const ratio = params.shimmerPitch >= 0.5 ? 2 : 1.5;
    const phase = [0, 0.5];
    const scatter = [0, 0];
    let writePos = 0;
    let rng = seed >>> 0;

    const nextScatter = (): number => {
        rng = (rng ^ (rng << 13)) >>> 0;
        rng = (rng ^ (rng >>> 17)) >>> 0;
        rng = (rng ^ (rng << 5)) >>> 0;
        return (rng / 4_294_967_295) * grainSize;
    };

    const readLinear = (position: number): number => {
        const base = Math.floor(position);
        const index = ((base % bufLen) + bufLen) % bufLen;
        const nextIndex = (index + 1) % bufLen;
        return (buffer[index] ?? 0) + ((buffer[nextIndex] ?? 0) - (buffer[index] ?? 0)) * (position - base);
    };

    return (input) => {
        buffer[writePos] = feed(input);
        writePos = (writePos + 1) % bufLen;
        let wet = 0;
        for (let grain = 0; grain < 2; grain += 1) {
            const p = phase[grain] ?? 0;
            const s = scatter[grain] ?? 0;
            wet += readLinear(writePos - grainSize * (1 - p) - s) * 0.5 * (1 - Math.cos(SIGNAL_FLOW_TAU * p));
            const nextPhase = p + (ratio - 1) / grainSize;
            if (nextPhase >= 1) {
                phase[grain] = nextPhase - 1;
                scatter[grain] = nextScatter();
            } else {
                phase[grain] = nextPhase;
            }
        }
        return (input + wet * params.shimmerAmount) / (1 + params.shimmerAmount);
    };
}

function applyOutputStage(
    params: ProofChamberEngineState,
    left: Float32Array,
    right: Float32Array
): [Float32Array, Float32Array] {
    const hiCoeff = poleCoeff(params.highCut);
    const loCoeff = poleCoeff(params.lowCut);
    const vintageIndex = Math.round(params.vintage);
    let vintageCut = 0;
    if (vintageIndex === 1) {
        vintageCut = 15_000;
    } else if (vintageIndex === 2) {
        vintageCut = 10_000;
    }
    const vintageCoeff = vintageCut > 0 ? poleCoeff(vintageCut) : 0;
    const width = params.algorithm === 'reverse' ? 1 : params.width;
    const state = new Float64Array(6);
    let holdLeft = 0;
    let holdRight = 0;

    for (let i = 0; i < left.length; i += 1) {
        state[0] = (state[0] ?? 0) + (1 - hiCoeff) * ((left[i] ?? 0) - (state[0] ?? 0));
        state[1] = (state[1] ?? 0) + (1 - hiCoeff) * ((right[i] ?? 0) - (state[1] ?? 0));
        const hpLeft = (state[0] ?? 0) - (state[2] ?? 0);
        const hpRight = (state[1] ?? 0) - (state[3] ?? 0);
        state[2] = (state[2] ?? 0) + (1 - loCoeff) * hpLeft;
        state[3] = (state[3] ?? 0) + (1 - loCoeff) * hpRight;
        let outLeft = (hpLeft + hpRight) / 2 + ((hpLeft - hpRight) / 2) * width;
        let outRight = (hpLeft + hpRight) / 2 - ((hpLeft - hpRight) / 2) * width;
        if (vintageIndex === 2) {
            if (i % 2 === 1) {
                holdLeft = outLeft;
                holdRight = outRight;
            }
            outLeft = holdLeft + (outLeft - holdLeft) * 0.3;
            outRight = holdRight + (outRight - holdRight) * 0.3;
        }
        if (vintageCoeff > 0) {
            state[4] = outLeft * (1 - vintageCoeff) + (state[4] ?? 0) * vintageCoeff;
            state[5] = outRight * (1 - vintageCoeff) + (state[5] ?? 0) * vintageCoeff;
            outLeft = state[4] ?? 0;
            outRight = state[5] ?? 0;
        }
        left[i] = outLeft;
        right[i] = outRight;
    }
    return [left, right];
}

function readBufAt(buffer: Float32Array, index: number): number {
    return index < 0 ? 0 : (buffer[index] ?? 0);
}

function scaleRefSamples(samples: number): number {
    return Math.floor((samples * SIGNAL_FLOW_SAMPLE_RATE) / PLATE_REF_RATE + 0.5);
}

type PlateHalfState = {
    readonly buffers: readonly Float32Array[];
    readonly lengths: readonly number[];
    readonly eq: BiquadChain;
    readonly shimmer: ((input: number) => number) | null;
    damp: number;
    out: number;
    phase: number;
};

type PlateStepConfig = {
    readonly decay: number;
    readonly damping: number;
    readonly modApGain: number;
    readonly tankApGain: number;
    readonly excursion: number;
    readonly modRate: number;
};

function stepPlateTankHalf(
    half: PlateHalfState,
    input: number,
    index: number,
    config: PlateStepConfig & { readonly rateScale: number }
): void {
    const modApBuf = half.buffers[0];
    const delay1Buf = half.buffers[1];
    const apBuf = half.buffers[2];
    const delay2Buf = half.buffers[3];
    if (!modApBuf || !delay1Buf || !apBuf || !delay2Buf) {
        return;
    }
    const modApLen = half.lengths[0] ?? 1;
    const delay1Len = half.lengths[1] ?? 1;
    const apLen = half.lengths[2] ?? 0;
    const delay2Len = half.lengths[3] ?? 1;

    const modDelay = Math.max(1, modApLen + config.excursion * Math.sin(half.phase * SIGNAL_FLOW_TAU));
    const whole = Math.floor(modDelay);
    const frac = modDelay - whole;
    const interp = (1 - frac) / (1 + frac);
    const z1 = readBufAt(modApBuf, index - 2 - whole);
    const z = z1 + interp * (readBufAt(modApBuf, index - 1 - whole) - z1);
    const v = input - config.modApGain * z;
    half.phase = (half.phase + (config.modRate * config.rateScale) / SIGNAL_FLOW_SAMPLE_RATE) % 1;
    modApBuf[index] = v;
    delay1Buf[index] = z + config.modApGain * v;

    const d1 = readBufAt(delay1Buf, index - delay1Len + 1);
    half.damp = d1 * (1 - config.damping) + half.damp * config.damping;
    const eqOut = half.eq(half.damp * config.decay);
    const apDelayed = readBufAt(apBuf, index - apLen);
    const apState = eqOut - config.tankApGain * apDelayed;
    apBuf[index] = apState;
    const apOut = apDelayed + config.tankApGain * apState;
    let nextSample = apOut;
    if (half.shimmer) {
        nextSample = half.shimmer(apOut);
    }
    delay2Buf[index] = nextSample;
    half.out = readBufAt(delay2Buf, index - delay2Len + 1);
}

function sumTaps(
    taps: readonly { readonly buffer: Float32Array; readonly offset: number; readonly gain: number }[],
    index: number
): number {
    let sum = 0;
    for (const tap of taps) {
        if (index >= tap.offset) {
            sum += (tap.buffer[index - tap.offset] ?? 0) * tap.gain;
        }
    }
    return sum;
}

function buildPlateHalf(
    halfIndex: 0 | 1,
    sampleCount: number,
    eqSections: readonly BiquadCoeffs[],
    shimmer: ((input: number) => number) | null
): PlateHalfState {
    const delays = PLATE_HALF_DELAYS[halfIndex];
    return {
        buffers: delays.map(() => new Float32Array(sampleCount)),
        lengths: delays.map(scaleRefSamples),
        eq: createBiquadChain(eqSections),
        shimmer,
        damp: 0,
        out: 0,
        phase: halfIndex === 0 ? 0 : 0.25,
    };
}

function simulatePlateResponse(params: ProofChamberEngineState, sampleCount: number): [Float32Array, Float32Array] {
    const frozen = isPlateFrozen(params);
    const eqSections = frozen ? [] : buildDecayEq(computeLoopModel(params).lossAt, params).sections;
    const shimmerActive = isPlateShimmerActive(params);
    let shimmerLeft: ((input: number) => number) | null = null;
    let shimmerRight: ((input: number) => number) | null = null;
    if (shimmerActive) {
        shimmerLeft = createGranularShifter(params, 54_321);
        shimmerRight = createGranularShifter(params, 1_402_237);
    }
    const leftHalf = buildPlateHalf(0, sampleCount, eqSections, shimmerLeft);
    const rightHalf = buildPlateHalf(1, sampleCount, eqSections, shimmerRight);
    const halves = [leftHalf, rightHalf] as const;
    const left = new Float32Array(sampleCount);
    const right = new Float32Array(sampleCount);
    const preSample = Math.floor(params.predelay * SAMPLES_PER_MS);
    const config: PlateStepConfig = {
        decay: frozen ? 1 : params.decay,
        damping: frozen ? 0 : params.damping,
        tankApGain: computePlateTankGain(params),
        modApGain: -0.7 * params.density,
        excursion: ((16 * SIGNAL_FLOW_SAMPLE_RATE) / PLATE_REF_RATE) * 0.5 * (frozen ? 0 : params.modDepth),
        modRate: params.modRate,
    };
    const inGains = PLATE_INPUT_GAINS.map((g) => g * params.diffusion);
    const inLengths = PLATE_INPUT_DIFFUSER_DELAYS.map(scaleRefSamples);
    const inBuffers = PLATE_INPUT_DIFFUSER_DELAYS.map(() => new Float32Array(sampleCount));
    const earlyTaps = computeEarlyTapOffsets(params.size);
    const mapTap = ([lineId, pos, gain]: readonly [number, number, number]) => {
        const half = halves[Math.floor(lineId / 3)];
        const stageIndex = (lineId % 3) + 1;
        const buffer = half?.buffers[stageIndex] ?? new Float32Array(0);
        const maxPos = (half?.lengths[stageIndex] ?? 1) - 1;
        return { buffer, offset: Math.min(scaleRefSamples(pos), maxPos), gain };
    };
    const leftTaps = PLATE_LEFT_TAPS.map(mapTap);
    const rightTaps = PLATE_RIGHT_TAPS.map(mapTap);
    let bandwidth = 0;

    for (let i = 0; i < sampleCount; i += 1) {
        const impulse = i === preSample ? 1 : 0;
        let earlySum = 0;
        if (!frozen) {
            for (const tap of earlyTaps) {
                if (i === preSample + tap.sample) {
                    earlySum += tap.gain;
                }
            }
        }
        bandwidth += 0.9995 * (impulse - bandwidth);
        let diffused = bandwidth;
        for (let k = 0; k < 4; k += 1) {
            const buf = inBuffers[k];
            if (buf) {
                const z = readBufAt(buf, i - (inLengths[k] ?? 0));
                const v = diffused - (inGains[k] ?? 0) * z;
                buf[i] = v;
                diffused = z + (inGains[k] ?? 0) * v;
            }
        }
        const rightOutBefore = rightHalf.out;
        stepPlateTankHalf(leftHalf, diffused + rightOutBefore * config.decay, i, { ...config, rateScale: 1 });
        stepPlateTankHalf(rightHalf, diffused + leftHalf.out * config.decay, i, { ...config, rateScale: 0.707 });
        const el = params.earlyLateBalance;
        left[i] = earlySum * (1 - el) + sumTaps(leftTaps, i) * el;
        right[i] = earlySum * (1 - el) + sumTaps(rightTaps, i) * el;
    }
    return applyOutputStage(params, left, right);
}

function hadamardInPlace(mix: Float64Array, count: number): void {
    for (let h = 1; h < count; h *= 2) {
        for (let a = 0; a < count; a += h * 2) {
            for (let j = a; j < a + h; j += 1) {
                const p = mix[j] ?? 0;
                const q = mix[j + h] ?? 0;
                mix[j] = p + q;
                mix[j + h] = p - q;
            }
        }
    }
}

function simulateFdnResponse(params: ProofChamberEngineState, sampleCount: number): [Float32Array, Float32Array] {
    const count: 8 | 16 = params.algorithm === 'fdn-8' ? 8 : 16;
    const lengths = computeFdnLineLengths(count, params.size);
    const left = new Float32Array(sampleCount);
    const right = new Float32Array(sampleCount);
    const preSample = Math.floor(params.predelay * SAMPLES_PER_MS);
    const t60 = 0.1 * 300 ** params.decay;
    const th = t60 * 2 ** (-params.damping / 0.3);
    const coeff = poleCoeff(2000);
    const gl = lengths.map((len) => 10 ** ((-3 * len) / SIGNAL_FLOW_SAMPLE_RATE / t60));
    const gh = lengths.map((len) => 10 ** ((-3 * len) / SIGNAL_FLOW_SAMPLE_RATE / th));
    const eqs = lengths.map((_, k) =>
        createBiquadChain(buildDecayEq((hz) => computeFdnLineLossDb(gl[k] ?? 1, gh[k] ?? 1, hz), params).sections)
    );
    const dampState = new Float64Array(count);
    const mix = new Float64Array(count);
    const buffers = lengths.map(() => new Float32Array(sampleCount));
    const earlyTaps = computeEarlyTapOffsets(params.size);
    const norm = 1 / Math.sqrt(count);
    const el = params.earlyLateBalance;

    for (let i = 0; i < sampleCount; i += 1) {
        const impulse = i === preSample ? 1 : 0;
        let earlySum = 0;
        for (const tap of earlyTaps) {
            if (i === preSample + tap.sample) {
                earlySum += tap.gain;
            }
        }
        for (let k = 0; k < count; k += 1) {
            const sway = Math.sin(
                (k / count + (i * (FDN_SWAY_RATES[k] ?? 1)) / SIGNAL_FLOW_SAMPLE_RATE) * SIGNAL_FLOW_TAU
            );
            const delay = (lengths[k] ?? 1) + Math.trunc(sway * params.modDepth * 8);
            const lineBuf = buffers[k];
            const sample = lineBuf ? readBufAt(lineBuf, i - delay) : 0;
            const nextDamp = sample * (1 - coeff) + (dampState[k] ?? 0) * coeff;
            dampState[k] = nextDamp;
            const eq = eqs[k];
            const filtered = nextDamp * (gl[k] ?? 0) + (sample - nextDamp) * (gh[k] ?? 0);
            mix[k] = eq ? eq(filtered) : filtered;
        }
        hadamardInPlace(mix, count);
        let lateL = 0;
        let lateR = 0;
        for (let k = 0; k < count; k += 1) {
            const mixed = (mix[k] ?? 0) * norm;
            const lineBuf = buffers[k];
            if (lineBuf) {
                lineBuf[i] = impulse * (k < count / 2 ? 1 : 0.8) + mixed;
            }
            if (k % 2 === 1) {
                lateR += mixed;
                lateL += 0.3 * mixed;
            } else {
                lateL += mixed;
                lateR += 0.3 * mixed;
            }
        }
        left[i] = earlySum * (1 - el) + lateL * norm * el;
        right[i] = earlySum * (1 - el) + lateR * norm * el;
    }
    return applyOutputStage(params, left, right);
}

function simulateSpringResponse(params: ProofChamberEngineState, sampleCount: number): [Float32Array, Float32Array] {
    const loopInfo = computeLoopModel(params);
    const eq = createBiquadChain(buildDecayEq(loopInfo.lossAt, params).sections);
    const left = new Float32Array(sampleCount);
    const right = new Float32Array(sampleCount);
    const delayBuf = new Float32Array(sampleCount);
    const preSample = Math.floor(params.predelay * SAMPLES_PER_MS);
    const len = Math.floor((50 + 250 * params.size) * SAMPLES_PER_MS);
    const feedback = Math.min(0.95, params.decay);
    const damping = Math.min(0.99, params.damping);
    const allpass = new Float64Array(SPRING_DISPERSION_STAGES);
    const dispersion = computeSpringDispersion(params.diffusion);
    const fall = Math.exp(-1 / (0.05 * SIGNAL_FLOW_SAMPLE_RATE));
    const rise = 1 - Math.exp(-1 / (0.000_15 * SIGNAL_FLOW_SAMPLE_RATE));
    let dampState = 0;
    let env = 0;
    let drip = 0;

    for (let i = 0; i < sampleCount; i += 1) {
        const impulse = i === preSample ? 1 : 0;
        const lfo = Math.sin(((i * 4.5) / SIGNAL_FLOW_SAMPLE_RATE) * SIGNAL_FLOW_TAU);
        const readIndex = i - Math.max(1, len + Math.trunc(lfo * params.modDepth * 4));
        if (impulse > env * 2) {
            env = impulse;
        }
        env *= fall;
        drip = env > drip ? drip + (env - drip) * rise : env;
        dampState = readBufAt(delayBuf, readIndex) * (1 - damping) + dampState * damping;
        let signal = impulse + eq(dampState * feedback);
        for (let stage = 0; stage < SPRING_DISPERSION_STAGES; stage += 1) {
            const out = (allpass[stage] ?? 0) + dispersion * signal;
            allpass[stage] = signal - dispersion * out;
            signal = out;
        }
        delayBuf[i] = signal;
        left[i] = signal + drip * 0.3;
        right[i] = dampState + drip * 0.3;
    }
    return applyOutputStage(params, left, right);
}

function simulateReverseResponse(params: ProofChamberEngineState, sampleCount: number): [Float32Array, Float32Array] {
    const input = new Float32Array(sampleCount);
    const output = new Float32Array(sampleCount);
    const windowSamples = Math.floor((0.5 + 2.5 * params.size) * SIGNAL_FLOW_SAMPLE_RATE);
    const ramp = Math.floor(0.015 * SIGNAL_FLOW_SAMPLE_RATE);
    const gain = Math.min(0.99, params.decay);
    let seed = 7;

    for (let i = 0; i < sampleCount; i += 1) {
        seed = (seed * 16_807) % 2_147_483_647;
        const hitIndex = Math.floor(i / (SIGNAL_FLOW_SAMPLE_RATE * 0.5));
        const hitAmp = REVERSE_EXAMPLE_HITS[hitIndex % REVERSE_EXAMPLE_HITS.length] ?? 0;
        const decayEnv = Math.exp(-(i - hitIndex * SIGNAL_FLOW_SAMPLE_RATE * 0.5) / (SIGNAL_FLOW_SAMPLE_RATE * 0.075));
        input[i] = (seed / 1_073_741_823 - 1) * hitAmp * decayEnv;
    }
    for (let a = windowSamples; a < sampleCount; a += windowSamples - ramp) {
        for (let e = 1; e <= windowSamples && a + e - 1 < sampleCount; e += 1) {
            let env = 1;
            if (e < ramp) {
                env = e / ramp;
            } else if (e >= windowSamples - ramp) {
                env = Math.max(1, windowSamples - e) / ramp;
            }
            output[a + e - 1] = (output[a + e - 1] ?? 0) + (input[a - e] ?? 0) * gain * env;
        }
    }
    applyOutputStage(params, output, output.slice());
    return [input, output];
}

export function simulateSignalFlowResponse(
    params: ProofChamberEngineState,
    windowMs: number
): [Float32Array, Float32Array] {
    const sampleCount = Math.round(windowMs * SAMPLES_PER_MS);
    const kind = engineKindOf(params.algorithm);
    if (kind === 'plate') {
        return simulatePlateResponse(params, sampleCount);
    }
    if (kind === 'fdn') {
        return simulateFdnResponse(params, sampleCount);
    }
    if (kind === 'spring') {
        return simulateSpringResponse(params, sampleCount);
    }
    return simulateReverseResponse(params, sampleCount);
}
