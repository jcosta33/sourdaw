import { splitLr4Bands } from './proofDynamicsMath';

export const IMAGER_BAND_NAMES = ['Sub', 'Low-Mid', 'Hi-Mid', 'High'] as const;
export const IMAGER_BAND_TOKENS = ['var(--proof-b0)', 'var(--proof-b1)', 'var(--proof-b2)', 'var(--proof-b3)'] as const;

export const IMAGER_SCREEN_WIDTH = 1168;
export const IMAGER_SCREEN_HEIGHT = 332;
export const IMAGER_SCREEN_ALERT_HEIGHT = 304;

export const IMAGER_CORR_WIDTH = 330;
export const IMAGER_CORR_HEIGHT = 46;

export const IMAGER_DEFAULT_LOW_XOVER_HZ = 120;
export const IMAGER_MID_XOVER_HZ = 1000;
export const IMAGER_HIGH_XOVER_HZ = 8000;
export const IMAGER_TRAJECTORY_HALF_COUNT = 14;

export const IMAGER_MONO_BASS_TOOLTIP = 'Auto mono bass keeps this band in mono.';
export const IMAGER_MONO_BELOW_OFF_TOOLTIP =
    'Auto mono bass is off; this frequency is stored for when it is turned on.';

export type ImagerCrossoverTriple = [number, number, number];
export type ImagerWidthQuad = [number, number, number, number];

/** Resolve active 4-band crossover frequencies from the auto-mono-bass state. */
export function resolveImagerCrossovers(input: {
    autoMonoBass: boolean;
    monoBassFreq: number;
    lastActiveMonoBassFreq: number;
}): ImagerCrossoverTriple {
    const lowXover = input.autoMonoBass ? input.monoBassFreq : input.lastActiveMonoBassFreq;
    return [lowXover, IMAGER_MID_XOVER_HZ, IMAGER_HIGH_XOVER_HZ];
}

/** Resolve effective per-band widths; engaged auto-mono-bass overrides Sub to 0 without erasing saved width. */
export function resolveEffectiveImagerWidths(input: {
    bandWidth: readonly [number, number, number, number];
    autoMonoBass: boolean;
}): ImagerWidthQuad {
    const subWidth = input.autoMonoBass ? 0 : input.bandWidth[0];
    return [subWidth, input.bandWidth[1], input.bandWidth[2], input.bandWidth[3]];
}

/** Compute effective stereo width at a frequency across the LR-4 four-band crossover network. */
export function computeImagerWidthAtFreq(input: {
    freqHz: number;
    crossovers: readonly [number, number, number];
    effectiveWidths: readonly [number, number, number, number];
}): number {
    const weights = splitLr4Bands(input.freqHz, input.crossovers);
    let total = 0;

    for (let index = 0; index < 4; index += 1) {
        total += (weights[index] ?? 0) * (input.effectiveWidths[index] ?? 1);
    }

    return total;
}

/** Apply M/S width scaling matching `apply_width` in `crates/daw-dsp/src/proof/imager.rs`. */
export function applyImagerWidthStereo(left: number, right: number, width: number): [number, number] {
    const mid = (left + right) * Math.SQRT1_2;
    const side = (left - right) * Math.SQRT1_2;
    const sideScaled = side * Math.max(0, width);
    return [(mid + sideScaled) * Math.SQRT1_2, (mid - sideScaled) * Math.SQRT1_2];
}

/** Format a stereo width multiplier (`0` -> `Mono`, `1.3` -> `130%`). */
export function formatImagerWidth(width: number): string {
    const percent = Math.round(width * 100);
    if (percent === 0) {
        return 'Mono';
    }
    return `${percent}%`;
}

/** Clamp stereo correlation to `[-1, 1]`, falling back to `0` for non-finite readings. */
export function clampImagerCorrelation(correlation: number): number {
    if (!Number.isFinite(correlation)) {
        return 0;
    }
    return Math.min(1, Math.max(-1, correlation));
}

/** Format stereo correlation with explicit sign (`+0.86` or `−0.25`). */
export function formatImagerCorrelation(correlation: number): string {
    const clamped = clampImagerCorrelation(correlation);
    const sign = clamped < 0 ? '−' : '+';
    return `${sign}${Math.abs(clamped).toFixed(2)}`;
}

/** Format Imager frequency axis ticks (`50`, `2k`). */
export function formatImagerFreqShort(freq: number): string {
    if (freq < 1000) {
        return `${freq}`;
    }
    return `${Number((freq / 1000).toFixed(1))}k`;
}
