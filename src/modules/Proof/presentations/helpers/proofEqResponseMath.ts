import { MAX_AUDIBLE_FREQ_HZ, MIN_AUDIBLE_FREQ_HZ } from '#/utils/audioSpectrum';

import { type ProofPatch } from '../../models/ProofPatch';

export const EQ_BAND_NAMES = [
    'Low cut',
    'Low shelf',
    'Low-Mid',
    'Mid',
    'High-Mid',
    'High',
    'High shelf',
    'High cut',
] as const;

export const EQ_TYPE_LABELS = ['Peak', 'Low shelf', 'High shelf', 'High-pass', 'Low-pass'] as const;

export const EQ_CHANNEL_LABELS = ['L/R', 'Mid', 'Side'] as const;

export const EQ_BAND_TOKENS = [
    'var(--proof-b0)',
    'var(--proof-b0)',
    'var(--proof-b1)',
    'var(--proof-b1)',
    'var(--proof-b2)',
    'var(--proof-b2)',
    'var(--proof-b3)',
    'var(--proof-b3)',
] as const;

export const EQ_MIN_FREQ = MIN_AUDIBLE_FREQ_HZ;
export const EQ_MAX_FREQ = MAX_AUDIBLE_FREQ_HZ;
export const EQ_MIN_GAIN = -18;
export const EQ_MAX_GAIN = 18;
export const EQ_GAIN_STEP = 0.5;
export const EQ_FREQ_NUDGE_RATIO = 1.05;
export const EQ_GAIN_NUDGE_DB = 0.5;

export const EQ_PLOT_LEFT = 40;
export const EQ_PLOT_RIGHT_MARGIN = 14;
export const EQ_PLOT_BOTTOM_MARGIN = 26;

const DESIGN_SR = 48_000;
const EQ_PEAK = 0;
const EQ_LOW_SHELF = 1;
const EQ_HIGH_SHELF = 2;
const EQ_HIGH_PASS = 3;
const EQ_LOW_PASS = 4;

export type EqScaleRange = {
    range: 6 | 18;
    full: 7 | 20;
};

type BiquadCoeffs = {
    b0: number;
    b1: number;
    b2: number;
    a0: number;
    a1: number;
    a2: number;
};

export type EqBandMagInput = {
    type: number;
    f: number;
    fc: number;
    gainDb: number;
    Q: number;
};

export type EqChannelResponses = {
    mid: number[];
    side: number[];
    bandMags: number[][];
};

export function eqPlotRight(width: number): number {
    return width - EQ_PLOT_RIGHT_MARGIN;
}

export function eqPlotHeight(height: number): number {
    return Math.max(1, height - EQ_PLOT_BOTTOM_MARGIN);
}

export function eqFreqToX(freq: number, width: number): number {
    const clamped = Math.max(EQ_MIN_FREQ, Math.min(EQ_MAX_FREQ, freq));
    const plotWidth = eqPlotRight(width) - EQ_PLOT_LEFT;
    return EQ_PLOT_LEFT + (plotWidth * Math.log10(clamped / EQ_MIN_FREQ)) / Math.log10(EQ_MAX_FREQ / EQ_MIN_FREQ);
}

export function eqXToFreq(x: number, width: number): number {
    const plotWidth = Math.max(1, eqPlotRight(width) - EQ_PLOT_LEFT);
    const ratio = Math.min(1, Math.max(0, (x - EQ_PLOT_LEFT) / plotWidth));
    return EQ_MIN_FREQ * (EQ_MAX_FREQ / EQ_MIN_FREQ) ** ratio;
}

export function eqGainToY(gain: number, height: number, fullRange: number): number {
    const plotHeight = eqPlotHeight(height);
    return plotHeight / 2 - (gain * plotHeight) / 2 / fullRange;
}

export function eqYToGain(y: number, height: number, fullRange: number): number {
    const plotHeight = eqPlotHeight(height);
    return ((plotHeight / 2 - y) / (plotHeight / 2)) * fullRange;
}

export function clampEqFreq(freq: number): number {
    return Math.round(Math.max(EQ_MIN_FREQ, Math.min(EQ_MAX_FREQ, freq)));
}

export function clampEqGain(gain: number): number {
    const rounded = Math.round(Math.max(EQ_MIN_GAIN, Math.min(EQ_MAX_GAIN, gain)) * 2) / 2;
    return rounded === 0 ? 0 : rounded;
}

export function eqBandUsesGain(type: number): boolean {
    return type === EQ_PEAK || type === EQ_LOW_SHELF || type === EQ_HIGH_SHELF;
}

function computeBiquadCoeffs(type: number, fc: number, gainDb: number, Q: number): BiquadCoeffs {
    const w0 = (2 * Math.PI * fc) / DESIGN_SR;
    const cw0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * Q);
    const A = 10 ** (gainDb / 40);

    switch (type) {
        case EQ_LOW_SHELF: {
            const tsa = 2 * Math.sqrt(A) * alpha;
            return {
                b0: A * (A + 1 - (A - 1) * cw0 + tsa),
                b1: 2 * A * (A - 1 - (A + 1) * cw0),
                b2: A * (A + 1 - (A - 1) * cw0 - tsa),
                a0: A + 1 + (A - 1) * cw0 + tsa,
                a1: -2 * (A - 1 + (A + 1) * cw0),
                a2: A + 1 + (A - 1) * cw0 - tsa,
            };
        }
        case EQ_HIGH_SHELF: {
            const tsa = 2 * Math.sqrt(A) * alpha;
            return {
                b0: A * (A + 1 + (A - 1) * cw0 + tsa),
                b1: -2 * A * (A - 1 + (A + 1) * cw0),
                b2: A * (A + 1 + (A - 1) * cw0 - tsa),
                a0: A + 1 - (A - 1) * cw0 + tsa,
                a1: 2 * (A - 1 - (A + 1) * cw0),
                a2: A + 1 - (A - 1) * cw0 - tsa,
            };
        }
        case EQ_HIGH_PASS:
            return {
                b0: (1 + cw0) / 2,
                b1: -(1 + cw0),
                b2: (1 + cw0) / 2,
                a0: 1 + alpha,
                a1: -2 * cw0,
                a2: 1 - alpha,
            };
        case EQ_LOW_PASS:
            return {
                b0: (1 - cw0) / 2,
                b1: 1 - cw0,
                b2: (1 - cw0) / 2,
                a0: 1 + alpha,
                a1: -2 * cw0,
                a2: 1 - alpha,
            };
        case EQ_PEAK:
        default:
            return {
                b0: 1 + alpha * A,
                b1: -2 * cw0,
                b2: 1 - alpha * A,
                a0: 1 + alpha / A,
                a1: -2 * cw0,
                a2: 1 - alpha / A,
            };
    }
}

export function computeEqBandMag({ type, f, fc, gainDb, Q }: EqBandMagInput): number {
    if (eqBandUsesGain(type) && Math.abs(gainDb) < 0.01) {
        return 0;
    }

    const { b0, b1, b2, a0, a1, a2 } = computeBiquadCoeffs(type, fc, gainDb, Q);
    const w = (2 * Math.PI * f) / DESIGN_SR;
    const cw = Math.cos(w);
    const sw = Math.sin(w);
    const c2w = Math.cos(2 * w);
    const s2w = Math.sin(2 * w);

    const numRe = (b0 + b1 * cw + b2 * c2w) / a0;
    const numIm = -(b1 * sw + b2 * s2w) / a0;
    const denRe = (a0 + a1 * cw + a2 * c2w) / a0;
    const denIm = -(a1 * sw + a2 * s2w) / a0;

    const numMag = Math.hypot(numRe, numIm);
    const denMag = Math.hypot(denRe, denIm);
    if (denMag === 0) {
        return 0;
    }
    return 20 * Math.log10(Math.max(1e-9, numMag / denMag));
}

export function eqBandHandleDb(band: ProofPatch['eqBands'][number]): number {
    if (eqBandUsesGain(band.type)) {
        return band.gain;
    }
    return computeEqBandMag({
        type: band.type,
        f: band.freq,
        fc: band.freq,
        gainDb: band.gain,
        Q: band.q,
    });
}

export function computeEqScaleRange(bands: ProofPatch['eqBands']): EqScaleRange {
    const pastSix = bands.some((band) => eqBandUsesGain(band.type) && Math.abs(band.gain) > 6);
    if (pastSix) {
        return { range: 18, full: 20 };
    }
    return { range: 6, full: 7 };
}

function accumulateBandResponse({
    band,
    freqs,
    mags,
    mid,
    side,
}: {
    band: ProofPatch['eqBands'][number];
    freqs: readonly number[];
    mags: number[];
    mid: number[];
    side: number[];
}): void {
    const addsMid = band.channel === 0 || band.channel === 1;
    const addsSide = band.channel === 0 || band.channel === 2;

    for (let i = 0; i < freqs.length; i += 1) {
        const freq = freqs[i];
        if (freq === undefined) {
            continue;
        }
        const mag = computeEqBandMag({
            type: band.type,
            f: freq,
            fc: band.freq,
            gainDb: band.gain,
            Q: band.q,
        });
        mags[i] = mag;
        if (addsMid) {
            mid[i] = (mid[i] ?? 0) + mag;
        }
        if (addsSide) {
            side[i] = (side[i] ?? 0) + mag;
        }
    }
}

export function computeEqChannelResponses(bands: ProofPatch['eqBands'], freqs: readonly number[]): EqChannelResponses {
    const mid = Array.from({ length: freqs.length }, () => 0);
    const side = Array.from({ length: freqs.length }, () => 0);
    const bandMags: number[][] = bands.map(() => Array.from({ length: freqs.length }, () => 0));

    for (let bandIndex = 0; bandIndex < bands.length; bandIndex += 1) {
        const band = bands[bandIndex];
        const mags = bandMags[bandIndex];
        if (!band || !mags || !band.enabled) {
            continue;
        }
        accumulateBandResponse({ band, freqs, mags, mid, side });
    }

    return { mid, side, bandMags };
}

export function computeEqAgreementMask(mid: readonly number[], side: readonly number[]): boolean[] {
    const count = mid.length;
    const near = mid.map((value, index) => Math.abs(value - (side[index] ?? 0)) < 0.06);
    const same = Array.from({ length: count }, () => false);

    let index = 0;
    while (index < count) {
        if (!near[index]) {
            index += 1;
            continue;
        }
        let end = index;
        while (end < count && near[end]) {
            end += 1;
        }
        // Contiguous run spanning more than 16 index-distance steps (run length >= 16).
        if (end - index >= 16) {
            for (let fill = index; fill < end; fill += 1) {
                same[fill] = true;
            }
        }
        index = end;
    }

    return same;
}

export function formatEqHz(freq: number): string {
    const rounded = Math.round(freq);
    if (rounded < 1000) {
        return `${rounded} Hz`;
    }
    const decimals = rounded % 1000 === 0 ? 0 : 1;
    return `${(rounded / 1000).toFixed(decimals)} kHz`;
}

export function formatEqShortHz(freq: number): string {
    const rounded = Math.round(freq);
    if (rounded < 1000) {
        return `${rounded}`;
    }
    return `${Number((rounded / 1000).toFixed(1))}k`;
}

export function formatEqGain(gain: number, showPlus = false): string {
    const normalized = Math.abs(gain) < 0.05 ? 0 : gain;
    const prefix = showPlus && normalized > 0.04 ? '+' : '';
    return `${prefix}${normalized.toFixed(1)}`.replace(/^-0\.0$/, '0.0').replaceAll('-', '−');
}
