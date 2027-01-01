import { type ProofChamberAlgorithm, type ProofChamberEngineState } from '../../models/ProofChamberState';

export const SIGNAL_FLOW_SAMPLE_RATE = 48_000;
export const PLATE_REF_RATE = 29_761;
export const PLATE_INPUT_DIFFUSER_DELAYS = [142, 107, 379, 277] as const;
export const PLATE_HALF_DELAYS = [
    [672, 4453, 1800, 3720],
    [908, 4217, 2656, 3163],
] as const;
export const PLATE_LEFT_TAPS = [
    [3, 266, 0.6],
    [3, 2974, 0.6],
    [4, 1913, -0.6],
    [5, 1996, 0.6],
    [0, 1990, -0.6],
    [1, 187, -0.6],
    [2, 1066, -0.6],
] as const;
export const PLATE_RIGHT_TAPS = [
    [0, 353, 0.6],
    [0, 3627, 0.6],
    [1, 1228, -0.6],
    [2, 2673, 0.6],
    [3, 2111, -0.6],
    [4, 335, -0.6],
    [5, 121, -0.6],
] as const;
export const FDN_SWAY_RATES = [0.7, 1.1, 1.7, 2.3, 0.5, 1.3, 1.9, 2.9, 0.6, 1.4, 2.1, 0.8, 1.6, 2.7, 0.9, 1.2] as const;
export const SPRING_DISPERSION_STAGES = 80;
export const REVERSE_EXAMPLE_HITS = [0.9, 0.28, 0.5, 0.2, 0.7, 0.36] as const;

export const SIGNAL_FLOW_LOW_HZ = 200;
export const SIGNAL_FLOW_HIGH_HZ = 8000;
export const SAMPLES_PER_MS = SIGNAL_FLOW_SAMPLE_RATE / 1000;
export const SIGNAL_FLOW_TAU = 2 * Math.PI;

const EARLY_TAP_TIMES_MS = [1, 3.2, 5.1, 7.8, 11.3, 15.7, 20.4, 26.1, 33, 41.2, 52.8, 67] as const;
const DECAY_EQ_SPECS = [
    { hz: 100, type: 'low', q: 0.707 },
    { hz: 400, type: 'bell', q: 1 },
    { hz: 1200, type: 'bell', q: 1 },
    { hz: 3500, type: 'bell', q: 1 },
    { hz: 8000, type: 'bell', q: 1 },
    { hz: 12_000, type: 'high', q: 0.707 },
] as const;
const PROBE_FREQUENCIES = Array.from({ length: 60 }, (_, index) => 20 * 1150 ** (index / 59));

export type BiquadCoeffs = readonly [number, number, number, number, number, number];
export type BiquadChain = (input: number) => number;
export type SignalFlowLossFn = (hz: number) => number;

export type SignalFlowReadoutItem = {
    readonly label: string;
    readonly value: string;
    readonly swatch: 'band' | 'core' | null;
};

export type SignalFlowReadout = {
    readonly heading: string;
    readonly items: readonly SignalFlowReadoutItem[];
};

export type SignalFlowEngineKind = 'plate' | 'fdn' | 'spring' | 'reverse';

export function createBiquadChain(sections: readonly BiquadCoeffs[]): BiquadChain {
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

export function lowpassCoeffs(hz: number, q: number): BiquadCoeffs {
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    const alpha = Math.sin(w) / (2 * q);
    const cos = Math.cos(w);
    return [(1 - cos) / 2, 1 - cos, (1 - cos) / 2, 1 + alpha, -2 * cos, 1 - alpha];
}

export function engineKindOf(algorithm: ProofChamberAlgorithm): SignalFlowEngineKind {
    if (algorithm === 'fdn-8' || algorithm === 'fdn-16') {
        return 'fdn';
    }
    return algorithm;
}

export function isPlateFrozen(params: ProofChamberEngineState): boolean {
    return params.algorithm === 'plate' && params.freeze;
}

export function isPlateShimmerActive(params: ProofChamberEngineState): boolean {
    return params.algorithm === 'plate' && params.shimmer && !params.freeze;
}

export function computeSpringDispersion(diffusion: number): number {
    return Math.min(0.9, Math.max(0.1, diffusion));
}

export function computePlateTankGain(params: ProofChamberEngineState): number {
    const decay = isPlateFrozen(params) ? 1 : params.decay;
    const base = Math.min(0.5, Math.max(0.25, decay + 0.15));
    return Math.min(0.72, Math.max(0.15, base * (1 - (params.gravity - 0.5) * 0.3)));
}

export function poleCoeff(hz: number): number {
    return Math.exp((-SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE);
}

function onePoleGain(coeff: number, hz: number): number {
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    return (1 - coeff) / Math.hypot(1 - coeff * Math.cos(w), coeff * Math.sin(w));
}

export function gainToLossDb(gain: number): number {
    return -20 * Math.log10(Math.max(1e-3, gain));
}

export function computeFdnLineLossDb(gl: number, gh: number, hz: number): number {
    const coeff = poleCoeff(2000);
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    const real = 1 - coeff * Math.cos(w);
    const imag = coeff * Math.sin(w);
    const scale = (1 - coeff) / (real * real + imag * imag);
    return gainToLossDb(Math.hypot(gh + (gl - gh) * scale * real, (gl - gh) * scale * imag));
}

function isPrime(value: number): boolean {
    if (value < 4) {
        return value > 1;
    }
    if (value % 2 === 0) {
        return false;
    }
    for (let divisor = 3; divisor * divisor <= value; divisor += 2) {
        if (value % divisor === 0) {
            return false;
        }
    }
    return true;
}

function nextUnusedPrime(target: number, taken: readonly number[]): number {
    for (let offset = 0; offset <= target + 200; offset += 1) {
        const up = target + offset;
        if (isPrime(up) && !taken.includes(up)) {
            return up;
        }
        const down = target - offset;
        if (offset > 0 && down >= 2 && isPrime(down) && !taken.includes(down)) {
            return down;
        }
    }
    return 2;
}

export function computeFdnLineLengths(count: 8 | 16, size: number): number[] {
    const lo = Math.floor((10 + 20 * size) * SAMPLES_PER_MS);
    const hi = Math.floor((30 + 50 * size) * SAMPLES_PER_MS);
    const out: number[] = [];
    for (let index = 0; index < count; index += 1) {
        const target = Math.round(lo * (hi / lo) ** (index / (count - 1)));
        out.push(nextUnusedPrime(target, out));
    }
    return out;
}

function designSection(type: 'low' | 'bell' | 'high', hz: number, db: number, q: number): BiquadCoeffs {
    const amp = 10 ** (db / 40);
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    const cos = Math.cos(w);
    const sin = Math.sin(w);
    if (type === 'bell') {
        const alpha = sin / (2 * q);
        return [1 + alpha * amp, -2 * cos, 1 - alpha * amp, 1 + alpha / amp, -2 * cos, 1 - alpha / amp];
    }
    const shelf = 2 * Math.sqrt(amp) * ((sin / 2) * Math.sqrt((amp + 1 / amp) * (1 / 0.707 - 1) + 2));
    const sign = type === 'low' ? 1 : -1;
    return [
        amp * (amp + 1 - sign * (amp - 1) * cos + shelf),
        sign * 2 * amp * (amp - 1 - sign * (amp + 1) * cos),
        amp * (amp + 1 - sign * (amp - 1) * cos - shelf),
        amp + 1 + sign * (amp - 1) * cos + shelf,
        -sign * 2 * (amp - 1 + sign * (amp + 1) * cos),
        amp + 1 + sign * (amp - 1) * cos - shelf,
    ];
}

function sectionDb(coeffs: BiquadCoeffs, hz: number): number {
    const [b0, b1, b2, a0, a1, a2] = coeffs;
    const w = (SIGNAL_FLOW_TAU * hz) / SIGNAL_FLOW_SAMPLE_RATE;
    const mag = (x: number, y: number, z: number): number =>
        (x + y * Math.cos(w) + z * Math.cos(2 * w)) ** 2 + (y * Math.sin(w) + z * Math.sin(2 * w)) ** 2;
    return 10 * Math.log10(mag(b0, b1, b2) / mag(a0, a1, a2));
}

function eqMultipliers(params: ProofChamberEngineState): number[] {
    return [params.decayEq0, params.decayEq1, params.decayEq2, params.decayEq3, params.decayEq4, params.decayEq5];
}

function designDecayEqSections(
    lossAt: SignalFlowLossFn,
    multipliers: readonly number[],
    scale: number
): BiquadCoeffs[] {
    const out: BiquadCoeffs[] = [];
    for (let index = 0; index < DECAY_EQ_SPECS.length; index += 1) {
        const spec = DECAY_EQ_SPECS[index];
        const mult = multipliers[index] ?? 1;
        if (spec === undefined) {
            continue;
        }
        const share = 1 - 1 / mult;
        const head = lossAt(spec.hz);
        let raw = head * share;
        if (share > 0) {
            raw = Math.max(0, head - Math.max(0.02, head * 0.02)) * share * scale;
        }
        const db = Math.max(-36, Math.min(36, raw));
        if (Math.abs(db) >= 0.05) {
            out.push(designSection(spec.type, spec.hz, db, spec.q));
        }
    }
    return out;
}

function sumSectionsDb(sections: readonly BiquadCoeffs[], hz: number): number {
    let total = 0;
    for (const section of sections) {
        total += sectionDb(section, hz);
    }
    return total;
}

function sectionsFitBudget(sections: readonly BiquadCoeffs[], lossAt: SignalFlowLossFn): boolean {
    for (const hz of PROBE_FREQUENCIES) {
        const head = lossAt(hz);
        const floor = Math.min(head, Math.max(0.02, head * 0.02)) - 1e-6;
        if (head - sumSectionsDb(sections, hz) < floor) {
            return false;
        }
    }
    return true;
}

export function buildDecayEq(
    lossAt: SignalFlowLossFn,
    params: ProofChamberEngineState
): { readonly at: SignalFlowLossFn; readonly sections: readonly BiquadCoeffs[] } {
    const multipliers = eqMultipliers(params);
    let sections = designDecayEqSections(lossAt, multipliers, 1);
    if (!sectionsFitBudget(sections, lossAt)) {
        let lo = 0;
        let hi = 1;
        for (let step = 0; step < 10; step += 1) {
            const mid = (lo + hi) / 2;
            if (sectionsFitBudget(designDecayEqSections(lossAt, multipliers, mid), lossAt)) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        sections = designDecayEqSections(lossAt, multipliers, lo);
    }
    return { at: (hz) => sumSectionsDb(sections, hz), sections };
}

export function computeLoopModel(params: ProofChamberEngineState): {
    readonly passSeconds: number;
    readonly lossAt: SignalFlowLossFn;
} {
    if (params.algorithm === 'plate') {
        const halfSum =
            PLATE_HALF_DELAYS[0].reduce((a, b) => a + b, 0) + PLATE_HALF_DELAYS[1].reduce((a, b) => a + b, 0);
        const frozen = isPlateFrozen(params);
        return {
            passSeconds: halfSum / 2 / PLATE_REF_RATE,
            lossAt: (hz) => {
                if (frozen) {
                    return 0;
                }
                return gainToLossDb(params.decay ** 2 * onePoleGain(params.damping, hz));
            },
        };
    }
    if (params.algorithm === 'spring') {
        const gain = Math.min(0.95, params.decay);
        const damping = Math.min(0.99, params.damping);
        return {
            passSeconds: 0.05 + 0.25 * params.size,
            lossAt: (hz) => gainToLossDb(gain * onePoleGain(damping, hz)),
        };
    }
    const lo = 0.01 + 0.02 * params.size;
    const hi = 0.03 + 0.05 * params.size;
    const passSeconds = (hi - lo) / Math.log(hi / lo);
    const rt60 = 0.1 * 300 ** params.decay;
    const rt60High = rt60 * 2 ** (-params.damping / 0.3);
    const gl = 10 ** ((-3 * passSeconds) / rt60);
    const gh = 10 ** ((-3 * passSeconds) / rt60High);
    return {
        passSeconds,
        lossAt: (hz) => computeFdnLineLossDb(gl, gh, hz),
    };
}

function spanWindow(need: number, steps: readonly number[]): number {
    return steps.find((step) => step >= need) ?? steps[steps.length - 1] ?? need;
}

export function computeSignalFlowWindowMs(params: ProofChamberEngineState): number {
    const kind = engineKindOf(params.algorithm);
    if (kind === 'plate') {
        return spanWindow(params.predelay + 700, [1000, 1250]);
    }
    if (kind === 'fdn') {
        return spanWindow(params.predelay + 350, [500, 1000]);
    }
    if (kind === 'spring') {
        return spanWindow(params.predelay + 1100, [1200, 1650]);
    }
    return spanWindow((0.5 + 2.5 * params.size) * 3000, [2000, 3000, 4500, 6000, 9000]);
}

function formatLossDb(value: number): string {
    const prefix = value > 0 ? '−' : '';
    return `${prefix}${Math.abs(value).toFixed(1)} dB`;
}

function formatHzLabel(hz: number): string {
    if (hz < 1000) {
        return `${Math.round(hz)} Hz`;
    }
    const khz = (hz / 1000).toFixed(1).replaceAll('.0', '');
    return `${khz} kHz`;
}

export function computeSignalFlowReadout(params: ProofChamberEngineState): SignalFlowReadout {
    if (params.algorithm === 'reverse') {
        return {
            heading: 'Played backwards',
            items: [
                { label: 'Window', value: `${(0.5 + 2.5 * params.size).toFixed(1)} s`, swatch: null },
                { label: 'Level', value: formatLossDb(gainToLossDb(Math.min(0.99, params.decay))), swatch: null },
            ],
        };
    }
    const loopInfo = computeLoopModel(params);
    const eq = isPlateFrozen(params) ? () => 0 : buildDecayEq(loopInfo.lossAt, params).at;
    const shimmerDb = isPlateShimmerActive(params) ? 20 * Math.log10(1 + params.shimmerAmount) : 0;
    let lengthValue = `${Math.round(loopInfo.passSeconds * 1000)} ms`;
    if (params.algorithm === 'fdn-8' || params.algorithm === 'fdn-16') {
        const count = params.algorithm === 'fdn-8' ? 8 : 16;
        const lengths = computeFdnLineLengths(count, params.size);
        const first = ((lengths[0] ?? 0) / SAMPLES_PER_MS).toFixed(0);
        const last = ((lengths[lengths.length - 1] ?? 0) / SAMPLES_PER_MS).toFixed(0);
        lengthValue = `${first} to ${last} ms`;
    }
    const isSpring = params.algorithm === 'spring';
    const bandItems: SignalFlowReadoutItem[] = [SIGNAL_FLOW_LOW_HZ, SIGNAL_FLOW_HIGH_HZ].map((hz, index) => {
        let swatch: 'band' | 'core' | null = null;
        if (!isSpring) {
            swatch = index === 0 ? 'band' : 'core';
        }
        return {
            label: formatHzLabel(hz),
            value: formatLossDb(Math.max(0, loopInfo.lossAt(hz) - eq(hz) + shimmerDb)),
            swatch,
        };
    });
    return {
        heading: 'Each pass',
        items: [{ label: 'Length', value: lengthValue, swatch: null }, ...bandItems],
    };
}

export function computeEarlyTapOffsets(size: number): { readonly sample: number; readonly gain: number }[] {
    return EARLY_TAP_TIMES_MS.map((tapMs, index) => ({
        sample: Math.floor((tapMs * size + 0.5 + 4.5 * size) * SAMPLES_PER_MS),
        gain: (index % 2 === 0 ? 0.7 : -0.7) / Math.sqrt(1 + 0.3 * index),
    }));
}
