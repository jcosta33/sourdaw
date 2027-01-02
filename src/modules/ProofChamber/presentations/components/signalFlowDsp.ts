import { type ProofChamberEngineState } from '../../models/ProofChamberState';

import {
    type BiquadChain,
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
    createBiquadChain,
    engineKindOf,
    isPlateFrozen,
    isPlateShimmerActive,
    lowpassCoeffs,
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

type OutputStageState = {
    hiLeft: number;
    hiRight: number;
    loLeft: number;
    loRight: number;
    holdLeft: number;
    holdRight: number;
    vintLeft: number;
    vintRight: number;
};

function resolveVintageCutoff(vintage: number): number {
    if (vintage === 1) {
        return 15_000;
    }
    if (vintage === 2) {
        return 10_000;
    }
    return 0;
}

function stepOutputFilters(
    state: OutputStageState,
    sample: { readonly left: number; readonly right: number },
    coeffs: { readonly hi: number; readonly lo: number; readonly width: number }
): { left: number; right: number } {
    state.hiLeft += (1 - coeffs.hi) * (sample.left - state.hiLeft);
    state.hiRight += (1 - coeffs.hi) * (sample.right - state.hiRight);
    const hpLeft = state.hiLeft - state.loLeft;
    const hpRight = state.hiRight - state.loRight;
    state.loLeft += (1 - coeffs.lo) * hpLeft;
    state.loRight += (1 - coeffs.lo) * hpRight;
    return {
        left: (hpLeft + hpRight) / 2 + ((hpLeft - hpRight) / 2) * coeffs.width,
        right: (hpLeft + hpRight) / 2 - ((hpLeft - hpRight) / 2) * coeffs.width,
    };
}

function applyVintageSample(
    state: OutputStageState,
    pair: { left: number; right: number },
    index: number,
    vintage: { readonly mode: number; readonly coeff: number }
): void {
    if (vintage.mode === 2) {
        if (index % 2 === 1) {
            state.holdLeft = pair.left;
            state.holdRight = pair.right;
        }
        pair.left = state.holdLeft + (pair.left - state.holdLeft) * 0.3;
        pair.right = state.holdRight + (pair.right - state.holdRight) * 0.3;
    }
    if (vintage.coeff > 0) {
        state.vintLeft = pair.left * (1 - vintage.coeff) + state.vintLeft * vintage.coeff;
        state.vintRight = pair.right * (1 - vintage.coeff) + state.vintRight * vintage.coeff;
        pair.left = state.vintLeft;
        pair.right = state.vintRight;
    }
}

function applyOutputStage(
    params: ProofChamberEngineState,
    left: Float32Array,
    right: Float32Array
): [Float32Array, Float32Array] {
    const coeffs = {
        hi: poleCoeff(params.highCut),
        lo: poleCoeff(params.lowCut),
        width: params.algorithm === 'reverse' ? 1 : params.width,
    };
    const mode = Math.round(params.vintage);
    const vintageCut = resolveVintageCutoff(mode);
    const vintage = { mode, coeff: vintageCut > 0 ? poleCoeff(vintageCut) : 0 };
    const state: OutputStageState = {
        hiLeft: 0,
        hiRight: 0,
        loLeft: 0,
        loRight: 0,
        holdLeft: 0,
        holdRight: 0,
        vintLeft: 0,
        vintRight: 0,
    };

    for (let i = 0; i < left.length; i += 1) {
        const pair = stepOutputFilters(state, { left: left[i] ?? 0, right: right[i] ?? 0 }, coeffs);
        applyVintageSample(state, pair, i, vintage);
        left[i] = pair.left;
        right[i] = pair.right;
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

type PlateTapReader = { readonly buffer: Float32Array; readonly offset: number; readonly gain: number };

function sumTaps(taps: readonly PlateTapReader[], index: number): number {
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

function buildPlateTapReaders(
    halves: readonly [PlateHalfState, PlateHalfState],
    table: readonly (readonly [number, number, number])[]
): PlateTapReader[] {
    return table.map(([lineId, pos, gain]) => {
        const half = halves[Math.floor(lineId / 3)];
        const stageIndex = (lineId % 3) + 1;
        const buffer = half?.buffers[stageIndex] ?? new Float32Array(0);
        const maxPos = (half?.lengths[stageIndex] ?? 1) - 1;
        return { buffer, offset: Math.min(scaleRefSamples(pos), maxPos), gain };
    });
}

function computeEarlySum(
    taps: readonly { readonly sample: number; readonly gain: number }[],
    preSample: number,
    index: number
): number {
    let sum = 0;
    for (const tap of taps) {
        if (index === preSample + tap.sample) {
            sum += tap.gain;
        }
    }
    return sum;
}

function diffusePlateInput(
    inBuffers: readonly Float32Array[],
    inLengths: readonly number[],
    inGains: readonly number[],
    input: { readonly signal: number; readonly index: number }
): number {
    let diffused = input.signal;
    for (let k = 0; k < 4; k += 1) {
        const buf = inBuffers[k];
        if (!buf) {
            continue;
        }
        const z = readBufAt(buf, input.index - (inLengths[k] ?? 0));
        const gain = inGains[k] ?? 0;
        const v = diffused - gain * z;
        buf[input.index] = v;
        diffused = z + gain * v;
    }
    return diffused;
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
    const halves: readonly [PlateHalfState, PlateHalfState] = [leftHalf, rightHalf];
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
    const earlyTaps = frozen ? [] : computeEarlyTapOffsets(params.size);
    const leftTaps = buildPlateTapReaders(halves, PLATE_LEFT_TAPS);
    const rightTaps = buildPlateTapReaders(halves, PLATE_RIGHT_TAPS);
    let bandwidth = 0;

    for (let i = 0; i < sampleCount; i += 1) {
        const impulse = i === preSample ? 1 : 0;
        const earlySum = computeEarlySum(earlyTaps, preSample, i);
        bandwidth += 0.9995 * (impulse - bandwidth);
        const diffused = diffusePlateInput(inBuffers, inLengths, inGains, { signal: bandwidth, index: i });
        const rightOutBefore = rightHalf.out;
        stepPlateTankHalf(leftHalf, diffused + rightOutBefore * config.decay, i, { ...config, rateScale: 1 });
        stepPlateTankHalf(rightHalf, diffused + leftHalf.out * config.decay, i, { ...config, rateScale: 0.707 });
        const el = params.earlyLateBalance;
        left[i] = earlySum * (1 - el) + sumTaps(leftTaps, i) * el;
        right[i] = earlySum * (1 - el) + sumTaps(rightTaps, i) * el;
    }
    return applyOutputStage(params, left, right);
}

function applyHadamardInPlace(mix: Float64Array, count: number): void {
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

type FdnSimState = {
    readonly count: 8 | 16;
    readonly lengths: readonly number[];
    readonly buffers: readonly Float32Array[];
    readonly dampState: Float64Array;
    readonly mix: Float64Array;
    readonly gl: readonly number[];
    readonly gh: readonly number[];
    readonly eqs: readonly BiquadChain[];
    readonly coeff: number;
    readonly modDepth: number;
};

function stepFdnLines(fdn: FdnSimState, sampleIndex: number): void {
    for (let k = 0; k < fdn.count; k += 1) {
        const swayRate = FDN_SWAY_RATES[k] ?? 1;
        const sway = Math.sin((k / fdn.count + (sampleIndex * swayRate) / SIGNAL_FLOW_SAMPLE_RATE) * SIGNAL_FLOW_TAU);
        const delay = (fdn.lengths[k] ?? 1) + Math.trunc(sway * fdn.modDepth * 8);
        const lineBuf = fdn.buffers[k];
        const sample = lineBuf ? readBufAt(lineBuf, sampleIndex - delay) : 0;
        const nextDamp = sample * (1 - fdn.coeff) + (fdn.dampState[k] ?? 0) * fdn.coeff;
        fdn.dampState[k] = nextDamp;
        const filtered = nextDamp * (fdn.gl[k] ?? 0) + (sample - nextDamp) * (fdn.gh[k] ?? 0);
        const eq = fdn.eqs[k];
        fdn.mix[k] = eq ? eq(filtered) : filtered;
    }
}

function writeFdnLinesAndSum(fdn: FdnSimState, impulse: number, sampleIndex: number): { lateL: number; lateR: number } {
    const norm = 1 / Math.sqrt(fdn.count);
    let lateL = 0;
    let lateR = 0;
    for (let k = 0; k < fdn.count; k += 1) {
        const mixed = (fdn.mix[k] ?? 0) * norm;
        const lineBuf = fdn.buffers[k];
        if (lineBuf) {
            lineBuf[sampleIndex] = impulse * (k < fdn.count / 2 ? 1 : 0.8) + mixed;
        }
        if (k % 2 === 1) {
            lateR += mixed;
            lateL += 0.3 * mixed;
        } else {
            lateL += mixed;
            lateR += 0.3 * mixed;
        }
    }
    return { lateL: lateL * norm, lateR: lateR * norm };
}

function simulateFdnResponse(params: ProofChamberEngineState, sampleCount: number): [Float32Array, Float32Array] {
    const count: 8 | 16 = params.algorithm === 'fdn-8' ? 8 : 16;
    const lengths = computeFdnLineLengths(count, params.size);
    const left = new Float32Array(sampleCount);
    const right = new Float32Array(sampleCount);
    const preSample = Math.floor(params.predelay * SAMPLES_PER_MS);
    const t60 = 0.1 * 300 ** params.decay;
    const th = t60 * 2 ** (-params.damping / 0.3);
    const gl = lengths.map((len) => 10 ** ((-3 * len) / SIGNAL_FLOW_SAMPLE_RATE / t60));
    const gh = lengths.map((len) => 10 ** ((-3 * len) / SIGNAL_FLOW_SAMPLE_RATE / th));
    const fdn: FdnSimState = {
        count,
        lengths,
        buffers: lengths.map(() => new Float32Array(sampleCount)),
        dampState: new Float64Array(count),
        mix: new Float64Array(count),
        gl,
        gh,
        eqs: lengths.map((_, k) =>
            createBiquadChain(buildDecayEq((hz) => computeFdnLineLossDb(gl[k] ?? 1, gh[k] ?? 1, hz), params).sections)
        ),
        coeff: poleCoeff(2000),
        modDepth: params.modDepth,
    };
    const earlyTaps = computeEarlyTapOffsets(params.size);
    const el = params.earlyLateBalance;

    for (let i = 0; i < sampleCount; i += 1) {
        const impulse = i === preSample ? 1 : 0;
        const earlySum = computeEarlySum(earlyTaps, preSample, i);
        stepFdnLines(fdn, i);
        applyHadamardInPlace(fdn.mix, count);
        const { lateL, lateR } = writeFdnLinesAndSum(fdn, impulse, i);
        left[i] = earlySum * (1 - el) + lateL * el;
        right[i] = earlySum * (1 - el) + lateR * el;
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
