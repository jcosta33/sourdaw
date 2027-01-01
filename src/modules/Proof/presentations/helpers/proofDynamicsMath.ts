import { PROOF_PATCH_RANGES, type ProofPatch } from '../../models/ProofPatch';

export type ProofDynBand = ProofPatch['dynBands'][number];
export type ProofDynBandField = 'threshold' | 'ratio' | 'attack' | 'release';
export type ProofDynCrossoverTriple = readonly [number, number, number];
export type ProofDynBandTuple = [number, number, number, number];

export const DYN_SAMPLE_RATE = 48_000;
export const DYN_BAND_NAMES = ['Sub', 'Low-Mid', 'Hi-Mid', 'High'] as const;
export const DYN_BAND_TOKENS = ['var(--proof-b0)', 'var(--proof-b1)', 'var(--proof-b2)', 'var(--proof-b3)'] as const;
export const DYN_CROSSOVER_KEYS = ['low', 'mid', 'high'] as const;
export const DYN_CROSSOVER_LABELS = ['Low', 'Mid', 'High'] as const;

export const DYN_LEVEL_MAP_WIDTH = 894;
export const DYN_LEVEL_MAP_HEIGHT = 222;
export const DYN_LEVEL_MAP_ALERT_HEIGHT = 194;

export const DYN_TIMING_WIDTH = 164;
export const DYN_TIMING_HEIGHT = 113;

export const DYN_STEP_DURATION_MS = 300;
export const DYN_STEP_ON_MS = 30;
export const DYN_STEP_OFF_MS = 160;
export const DYN_STEP_MAX_GR_DB = 14;

const MIN_AUDIBLE_HZ = PROOF_PATCH_RANGES.dynCrossoverFreq[0];
const MAX_AUDIBLE_HZ = PROOF_PATCH_RANGES.dynCrossoverFreq[1];
const NYQUIST_WRAP_RATIO = 23_900 / 48_000;

function warpFrequency(freqHz: number, sampleRate: number): number {
    const ceiling = sampleRate * NYQUIST_WRAP_RATIO;
    return Math.tan((Math.PI * Math.min(freqHz, ceiling)) / sampleRate);
}

/**
 * Compute LR-4 magnitude weights across 4 bands, matching `crates/daw-dsp/src/proof/crossover.rs`.
 * Phase-aligned Linkwitz-Riley crossovers sum with flat amplitude across crossover points.
 */
export function splitLr4Bands(
    freqHz: number,
    crossovers: readonly [number, number, number],
    sampleRate = DYN_SAMPLE_RATE
): [number, number, number, number] {
    const warpedF = warpFrequency(Math.max(0, freqHz), sampleRate);
    const lp = (cutoffHz: number): number => {
        const warpedC = warpFrequency(cutoffHz, sampleRate);
        return 1 / (1 + (warpedF / warpedC) ** 4);
    };

    const lp0 = lp(crossovers[0]);
    const lp1 = lp(crossovers[1]);
    const lp2 = lp(crossovers[2]);
    const hp0 = 1 - lp0;
    const hp1 = 1 - lp1;
    const hp2 = 1 - lp2;

    return [lp0, hp0 * lp1, hp0 * hp1 * lp2, hp0 * hp1 * hp2];
}

/** Soft-knee gain reduction in dB (<= 0), matching `crates/daw-dsp/src/proof/multiband.rs`. */
export function computeBandGrDb(band: ProofDynBand, envDb: number): number {
    if (band.bypassed || band.ratio <= 1) {
        return 0;
    }

    const slope = 1 - 1 / band.ratio;
    const overshoot = envDb - band.threshold;
    if (band.knee <= 0) {
        if (overshoot <= 0) {
            return 0;
        }
        return -slope * overshoot;
    }

    const halfW = band.knee / 2;
    if (overshoot <= -halfW) {
        return 0;
    }
    if (overshoot >= halfW) {
        return -slope * overshoot;
    }
    return (-0.5 * slope * (overshoot + halfW) ** 2) / band.knee;
}

/** Automatic or saved makeup gain in dB, matching `crates/daw-dsp/src/proof/multiband.rs`. */
export function computeBandMakeupDb(band: ProofDynBand): number {
    if (band.bypassed) {
        return 0;
    }
    if (band.autoMakeup) {
        return (Math.max(0, -band.threshold) * (1 - 1 / band.ratio)) / 2;
    }
    return band.makeup;
}

function linearToDb(value: number): number {
    return 20 * Math.log10(Math.max(1e-9, value));
}

function dbToLinear(db: number): number {
    return 10 ** (db / 20);
}

/** Compute steady-state output level in dB across the 4-band splitter for one frequency. */
export function computeLevelMapOutputDb(input: {
    inputDb: number;
    weights: readonly [number, number, number, number];
    bands: ProofPatch['dynBands'];
    applyMakeup: boolean;
}): number {
    let linearSum = 0;

    for (let index = 0; index < 4; index += 1) {
        const weight = input.weights[index] ?? 0;
        const band = input.bands[index];
        if (!band) {
            continue;
        }
        const bandEnv = input.inputDb + linearToDb(weight);
        let gainDb = computeBandGrDb(band, bandEnv);
        if (input.applyMakeup) {
            gainDb += computeBandMakeupDb(band);
        }
        linearSum += weight * dbToLinear(gainDb);
    }

    return input.inputDb + linearToDb(linearSum);
}

/** Recover the live level-map bar endpoints from a band's instantaneous gain reduction. */
export function computeLiveBandMarker(input: {
    band: ProofDynBand;
    grDb: number;
    bypassed: boolean;
}): { topDb: number; bottomDb: number } | null {
    if (input.bypassed || input.band.bypassed || input.band.ratio <= 1.0001) {
        return null;
    }
    const absGr = Math.abs(input.grDb);
    if (!Number.isFinite(absGr) || absGr <= 0.05) {
        return null;
    }

    const slope = 1 - 1 / input.band.ratio;
    const env = input.band.threshold + absGr / slope;
    const mk = computeBandMakeupDb(input.band);
    return {
        topDb: env + mk,
        bottomDb: env + mk + computeBandGrDb(input.band, env),
    };
}

/** Simulate the 300 ms fixed step test (30..160 ms at -6 dB) through one band's attack and release. */
export function computeBandStepResponse(band: ProofDynBand): Array<{ t: number; grDb: number }> {
    const attackCoeff = Math.sqrt(Math.exp(-1 / Math.max(0.1, band.attack)));
    const releaseCoeff = Math.sqrt(Math.exp(-1 / Math.max(0.1, band.release)));
    let env = -60;
    const points: Array<{ t: number; grDb: number }> = [];
    const totalSteps = DYN_STEP_DURATION_MS * 2;

    for (let step = 0; step <= totalSteps; step += 1) {
        const t = step * 0.5;
        let level = -60;
        if (t >= DYN_STEP_ON_MS && t < DYN_STEP_OFF_MS) {
            level = -6;
        }
        const coeff = level > env ? attackCoeff : releaseCoeff;
        env = coeff * env + (1 - coeff) * level;
        points.push({ t, grDb: computeBandGrDb(band, env) });
    }

    return points;
}

/** Geometric frequency midpoints of the 4 bands across 20 Hz .. 20 kHz. */
export function computeBandCentres(crossovers: ProofDynCrossoverTriple): ProofDynBandTuple {
    return [
        Math.sqrt(MIN_AUDIBLE_HZ * crossovers[0]),
        Math.sqrt(crossovers[0] * crossovers[1]),
        Math.sqrt(crossovers[1] * crossovers[2]),
        Math.sqrt(crossovers[2] * MAX_AUDIBLE_HZ),
    ];
}

/** Return inclusive knob bounds that keep `20 <= c0 < c1 < c2 <= 20000`. */
export function getCrossoverKnobBounds(
    crossovers: readonly [number, number, number],
    index: number
): { min: number; max: number } {
    const previous = crossovers[index - 1];
    const next = crossovers[index + 1];
    const current = crossovers[index] ?? 1000;

    let min: number = MIN_AUDIBLE_HZ;
    if (previous !== undefined) {
        min = Math.min(current, previous + 1);
    }

    let max: number = MAX_AUDIBLE_HZ;
    if (next !== undefined) {
        max = Math.max(current, next - 1);
    }

    return { min, max };
}

/** Clamp a crossover frequency edit so all 3 crossovers stay strictly ascending. */
export function clampCrossoverFreq(
    crossovers: readonly [number, number, number],
    index: number,
    value: number
): number {
    const current = crossovers[index] ?? 1000;
    if (!Number.isFinite(value)) {
        return current;
    }
    const { min, max } = getCrossoverKnobBounds(crossovers, index);
    return Math.min(max, Math.max(min, Math.round(value)));
}

/** Format a dB value with one decimal place and Unicode minus (`−`). */
export function formatDynDb(value: number, signed = false): string {
    if (!Number.isFinite(value)) {
        return '0.0';
    }
    const normalized = Math.abs(value) < 0.05 ? 0 : value;
    const prefix = signed && normalized > 0.04 ? '+' : '';
    return `${prefix}${normalized.toFixed(1)}`.replaceAll('-', '−');
}

/** Format a live band gain-reduction readout, returning `0.0` when bypassed. */
export function formatDynReduction(grDb: number, bypassed: boolean): string {
    if (bypassed || !Number.isFinite(grDb)) {
        return '0.0';
    }
    const absGr = Math.abs(grDb);
    if (absGr < 0.05) {
        return '0.0';
    }
    return absGr.toFixed(1);
}

/** Format frequency in Hz or kHz for Dynamics crossover labels. */
export function formatDynHz(freq: number): string {
    const rounded = Math.round(freq);
    if (rounded < 1000) {
        return `${rounded} Hz`;
    }
    const decimals = rounded % 1000 === 0 ? 0 : 1;
    return `${(rounded / 1000).toFixed(decimals)} kHz`;
}

/** Format compression ratio (`3.0:1`). */
export function formatDynRatio(ratio: number): string {
    return `${ratio.toFixed(1)}:1`;
}

/** Format attack/release time in milliseconds (`20 ms`). */
export function formatDynMs(ms: number): string {
    return `${Math.round(ms)} ms`;
}

/** Join coordinate pairs into an SVG polyline path (`M...L...`). */
export function buildSvgPolylinePath(points: ReadonlyArray<readonly [number, number]>): string {
    if (points.length === 0) {
        return '';
    }
    const segments: string[] = [];
    for (const [x, y] of points) {
        segments.push(`${x.toFixed(2)} ${y.toFixed(2)}`);
    }
    return `M${segments.join('L')}`;
}
