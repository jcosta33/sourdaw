import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, type ProofPatch } from '../../../models/ProofPatch';
import {
    EQ_PLOT_LEFT,
    computeEqAgreementMask,
    computeEqBandMag,
    computeEqChannelResponses,
    computeEqScaleRange,
    eqBandHandleDb,
    eqBandUsesGain,
    eqFreqToX,
    eqGainToY,
    eqPlotHeight,
    eqPlotRight,
    eqXToFreq,
    eqYToGain,
    formatEqGain,
    formatEqHz,
    formatEqShortHz,
} from '../proofEqResponseMath';

const SR = 48_000;

/**
 * Independent normalized RBJ biquad evaluation mirroring
 * `crates/daw-dsp/src/proof/biquad.rs` (`BiquadCoeffs::normalize` and
 * `peak`, `low_shelf`, `high_shelf`, `highpass`, `lowpass`).
 */
function rustBiquadMagDb(type: number, f: number, fc: number, gainDb: number, q: number): number {
    const A = 10 ** (gainDb / 40);
    const w0 = (2 * Math.PI * fc) / SR;
    const cosW0 = Math.cos(w0);
    const alpha = Math.sin(w0) / (2 * q);
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;

    let rawB0: number;
    let rawB1: number;
    let rawB2: number;
    let rawA0: number;
    let rawA1: number;
    let rawA2: number;

    if (type === 0) {
        rawB0 = 1 + alpha * A;
        rawB1 = -2 * cosW0;
        rawB2 = 1 - alpha * A;
        rawA0 = 1 + alpha / A;
        rawA1 = -2 * cosW0;
        rawA2 = 1 - alpha / A;
    } else if (type === 1) {
        rawB0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
        rawB1 = 2 * A * (A - 1 - (A + 1) * cosW0);
        rawB2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
        rawA0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
        rawA1 = -2 * (A - 1 + (A + 1) * cosW0);
        rawA2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
    } else if (type === 2) {
        rawB0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
        rawB1 = -2 * A * (A - 1 + (A + 1) * cosW0);
        rawB2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
        rawA0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
        rawA1 = 2 * (A - 1 - (A + 1) * cosW0);
        rawA2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
    } else if (type === 3) {
        rawB0 = (1 + cosW0) / 2;
        rawB1 = -(1 + cosW0);
        rawB2 = (1 + cosW0) / 2;
        rawA0 = 1 + alpha;
        rawA1 = -2 * cosW0;
        rawA2 = 1 - alpha;
    } else {
        rawB0 = (1 - cosW0) / 2;
        rawB1 = 1 - cosW0;
        rawB2 = (1 - cosW0) / 2;
        rawA0 = 1 + alpha;
        rawA1 = -2 * cosW0;
        rawA2 = 1 - alpha;
    }

    const inv = 1 / rawA0;
    const b0 = rawB0 * inv;
    const b1 = rawB1 * inv;
    const b2 = rawB2 * inv;
    const a1 = rawA1 * inv;
    const a2 = rawA2 * inv;

    const w = (2 * Math.PI * f) / SR;
    const z1Re = Math.cos(w);
    const z1Im = -Math.sin(w);
    const z2Re = Math.cos(2 * w);
    const z2Im = -Math.sin(2 * w);

    const numRe = b0 + b1 * z1Re + b2 * z2Re;
    const numIm = b1 * z1Im + b2 * z2Im;
    const denRe = 1 + a1 * z1Re + a2 * z2Re;
    const denIm = a1 * z1Im + a2 * z2Im;

    return 20 * Math.log10(Math.hypot(numRe, numIm) / Math.hypot(denRe, denIm));
}

function makeBands(overrides: Partial<Record<number, Partial<ProofPatch['eqBands'][number]>>>): ProofPatch['eqBands'] {
    return DEFAULT_PATCH.eqBands.map((band, index) => {
        const override = overrides[index];
        return override ? { ...band, ...override } : { ...band, enabled: false, gain: 0 };
    });
}

describe('proofEqResponseMath', () => {
    describe('Rust biquad parity', () => {
        const probeFreqs = [20, 45, 100, 250, 800, 2500, 6000, 12000, 18000];

        it.each([
            { name: 'Peak', type: 0, fc: 800, gainDb: 4.5, q: 1.4 },
            { name: 'Peak cut', type: 0, fc: 240, gainDb: -6.0, q: 1.2 },
            { name: 'Low shelf', type: 1, fc: 80, gainDb: 3.5, q: 0.707 },
            { name: 'High shelf', type: 2, fc: 11000, gainDb: -4.0, q: 0.707 },
            { name: 'High-pass', type: 3, fc: 60, gainDb: 9.0, q: 0.707 },
            { name: 'Low-pass', type: 4, fc: 14000, gainDb: -9.0, q: 0.9 },
        ])('matches crates/daw-dsp/src/proof/biquad.rs for $name within 1e-4 dB', ({ type, fc, gainDb, q }) => {
            for (const f of probeFreqs) {
                const actual = computeEqBandMag({ type, f, fc, gainDb, Q: q });
                const expected = rustBiquadMagDb(type, f, fc, gainDb, q);
                expect(Math.abs(actual - expected)).toBeLessThan(1e-4);
            }
        });
    });

    describe('Mid/Side channel separation matching eq.rs', () => {
        const freqs = [50, 250, 1000, 6000];

        it('returns flat 0 when all bands are disabled', () => {
            const bands = makeBands({});
            const { mid, side, bandMags } = computeEqChannelResponses(bands, freqs);

            expect(mid).toEqual([0, 0, 0, 0]);
            expect(side).toEqual([0, 0, 0, 0]);
            expect(bandMags.every((row) => row.every((value) => value === 0))).toBe(true);
        });

        it('routes L/R bands equally to mid and side, Mid to mid only, and Side to side only', () => {
            const bands = makeBands({
                2: { enabled: true, type: 0, channel: 0, freq: 250, gain: 4, q: 1 },
                3: { enabled: true, type: 0, channel: 1, freq: 1000, gain: -3, q: 1 },
                5: { enabled: true, type: 0, channel: 2, freq: 6000, gain: 5, q: 2 },
                4: { enabled: false, type: 0, channel: 0, freq: 2500, gain: 12, q: 1 },
            });

            const { mid, side, bandMags } = computeEqChannelResponses(bands, freqs);
            const lrMag = bandMags[2] ?? [];
            const midMag = bandMags[3] ?? [];
            const sideMag = bandMags[5] ?? [];

            expect(bandMags[4]).toEqual([0, 0, 0, 0]);
            for (let i = 0; i < freqs.length; i += 1) {
                expect(mid[i]).toBeCloseTo((lrMag[i] ?? 0) + (midMag[i] ?? 0), 10);
                expect(side[i]).toBeCloseTo((lrMag[i] ?? 0) + (sideMag[i] ?? 0), 10);
            }
            expect((mid[1] ?? 0) - (midMag[1] ?? 0)).toBeCloseTo((side[1] ?? 0) - (sideMag[1] ?? 0), 10);
            expect(mid[2] ?? 0).toBeLessThan(side[2] ?? 0);
            expect(side[3] ?? 0).toBeGreaterThan(mid[3] ?? 0);
        });
    });

    describe('agreement mask and scale range', () => {
        it('marks agreement only across contiguous near-equal runs longer than 15 samples', () => {
            const mid = Array.from({ length: 40 }, () => 0);
            const side = Array.from({ length: 40 }, (_, i) => {
                if (i < 16) {
                    return 0.02;
                }
                if (i < 22) {
                    return 0.5;
                }
                return 0.03;
            });

            const mask = computeEqAgreementMask(mid, side);
            expect(mask.slice(0, 16).every(Boolean)).toBe(true);
            expect(mask.slice(16, 22).every((flag) => !flag)).toBe(true);
            expect(mask.slice(22).every(Boolean)).toBe(true);

            const shortMid = Array.from({ length: 20 }, () => 0);
            const shortSide = Array.from({ length: 20 }, (_, i) => (i < 15 ? 0 : 1));
            expect(computeEqAgreementMask(shortMid, shortSide).some(Boolean)).toBe(false);
        });

        it('uses ±6 dB when no Peak/Shelf exceeds ±6 dB and ignores HP/LP gain', () => {
            const withinSix = makeBands({
                0: { enabled: true, type: 3, freq: 30, gain: 15 },
                7: { enabled: true, type: 4, freq: 18000, gain: -16 },
                2: { enabled: true, type: 0, freq: 250, gain: 6 },
                3: { enabled: true, type: 1, freq: 80, gain: -6 },
            });
            expect(computeEqScaleRange(withinSix)).toEqual({ range: 6, full: 7 });

            const pastSix = makeBands({
                2: { enabled: false, type: 0, freq: 250, gain: -6.5 },
            });
            expect(computeEqScaleRange(pastSix)).toEqual({ range: 18, full: 20 });
        });
    });

    describe('geometry, handle placement, and formatting', () => {
        it('inverts frequency and gain coordinate mappings', () => {
            const width = 880;
            const height = 420;
            expect(eqFreqToX(20, width)).toBe(EQ_PLOT_LEFT);
            expect(eqFreqToX(20000, width)).toBe(eqPlotRight(width));
            expect(eqXToFreq(eqFreqToX(240, width), width)).toBeCloseTo(240, 6);

            expect(eqGainToY(0, height, 7)).toBe(eqPlotHeight(height) / 2);
            expect(eqYToGain(eqGainToY(-3.5, height, 7), height, 7)).toBeCloseTo(-3.5, 6);
        });

        it('places Peak/Shelf handles at band gain and HP/LP handles on their cutoff response', () => {
            expect(eqBandUsesGain(0)).toBe(true);
            expect(eqBandUsesGain(3)).toBe(false);
            expect(eqBandHandleDb({ enabled: true, type: 0, channel: 0, freq: 240, gain: -3, q: 1.2 })).toBe(-3);
            expect(eqBandHandleDb({ enabled: true, type: 3, channel: 0, freq: 28, gain: 12, q: 0.707 })).toBeCloseTo(
                -3.01,
                1
            );
        });

        it('formats frequencies and gains with Unicode minus and normalized zero', () => {
            expect(formatEqHz(240)).toBe('240 Hz');
            expect(formatEqHz(1000)).toBe('1 kHz');
            expect(formatEqHz(3200)).toBe('3.2 kHz');
            expect(formatEqHz(11000)).toBe('11 kHz');

            expect(formatEqShortHz(28)).toBe('28');
            expect(formatEqShortHz(240)).toBe('240');
            expect(formatEqShortHz(3200)).toBe('3.2k');
            expect(formatEqShortHz(11000)).toBe('11k');

            expect(formatEqGain(2, true)).toBe('+2.0');
            expect(formatEqGain(-3, true)).toBe('−3.0');
            expect(formatEqGain(-0.02, true)).toBe('0.0');
            expect(formatEqGain(-1.5, false)).toBe('−1.5');
        });
    });
});
