import { describe, expect, it } from 'vitest';

import { DEFAULT_PATCH, cloneProofPatch } from '../../../models/ProofPatch';
import {
    computeEqMiniCurve,
    dynReductionHeight,
    formatCorrelation,
    formatCrossoverLabel,
    formatPercentWidth,
    formatSignedDb,
    resolveDynGrForDisplay,
    resolveLimiterTaps,
    tapPeakFill,
} from '../proofChainStageMath';

describe('proofChainStageMath', () => {
    it('switches EQ mini curve grid between +-4 dB and +-12 dB when an enabled gain band passes 6 dB', () => {
        const base = cloneProofPatch(DEFAULT_PATCH);
        expect(computeEqMiniCurve(base.eqBands).gridTick).toBe(4);

        // A disabled gain band past 6 dB must not expand the scale.
        const withDisabledBoost = cloneProofPatch(DEFAULT_PATCH);
        const disabledBand = withDisabledBoost.eqBands[0];
        if (!disabledBand) {
            throw new TypeError('Expected EQ band 0');
        }
        disabledBand.enabled = false;
        disabledBand.type = 0;
        disabledBand.gain = 9;
        expect(computeEqMiniCurve(withDisabledBoost.eqBands).gridTick).toBe(4);

        // An enabled HP/LP filter ignores its stored gain field.
        const withEnabledHighPass = cloneProofPatch(DEFAULT_PATCH);
        const hpBand = withEnabledHighPass.eqBands[0];
        if (!hpBand) {
            throw new TypeError('Expected EQ band 0');
        }
        hpBand.enabled = true;
        hpBand.type = 3;
        hpBand.gain = 12;
        expect(computeEqMiniCurve(withEnabledHighPass.eqBands).gridTick).toBe(4);

        // An enabled peak or shelf past +-6 dB switches the scale to +-18 dB (+-12 dB grid).
        const withShelfBoost = cloneProofPatch(DEFAULT_PATCH);
        const shelfBand = withShelfBoost.eqBands[1];
        if (!shelfBand) {
            throw new TypeError('Expected EQ band 1');
        }
        shelfBand.gain = -6.5;
        expect(computeEqMiniCurve(withShelfBoost.eqBands).gridTick).toBe(12);
    });

    it('clears frozen Dynamics GR to zero when bypassed and normalizes engine GR magnitudes when active', () => {
        expect(resolveDynGrForDisplay([-5.2, -3.6, 2.1, -0.9], true)).toEqual([0, 0, 0, 0]);
        expect(resolveDynGrForDisplay([-5.2, -3.6, 2.1, -0.9], false)).toEqual([5.2, 3.6, 2.1, 0.9]);
        expect(dynReductionHeight(0)).toBe(0);
        expect(dynReductionHeight(20)).toBe(92);
        expect(dynReductionHeight(5)).toBeCloseTo(46, 10);
    });

    it('resolves Limiter before/after taps for Limiter at slot 0 (with inputGain) and later slots', () => {
        const tapPeaks = [
            { peakL: -8, peakR: -9 },
            { peakL: -4, peakR: -5 },
            { peakL: -2, peakR: -3 },
            { peakL: -1.5, peakR: -2.2 },
            { peakL: 1.2, peakR: 0.5 },
            { peakL: -1.0, peakR: -1.2 },
        ];

        expect(
            resolveLimiterTaps({
                chainOrder: [0, 1, 2, 3, 4],
                tapPeaks,
                inputGain: 3.5,
            })
        ).toEqual({
            before: { peakL: 1.2, peakR: 0.5 },
            after: { peakL: -1.0, peakR: -1.2 },
        });

        expect(
            resolveLimiterTaps({
                chainOrder: [4, 0, 1, 2, 3],
                tapPeaks,
                inputGain: 3.5,
            })
        ).toEqual({
            before: { peakL: -4.5, peakR: -5.5 },
            after: { peakL: -4, peakR: -5 },
        });

        expect(
            resolveLimiterTaps({
                chainOrder: [4, 0, 1, 2, 3],
                tapPeaks: [{ peakL: -100, peakR: -100 }, ...tapPeaks.slice(1)],
                inputGain: 6,
            }).before
        ).toEqual({ peakL: -100, peakR: -100 });
    });

    it('formats dB, percentages, crossovers, correlation, and tap meter fill', () => {
        expect(formatSignedDb(-100)).toBe('−∞');
        expect(formatSignedDb(-0.04)).toBe('0.0');
        expect(formatSignedDb(2, { showPlus: true })).toBe('+2.0');
        expect(formatSignedDb(-20)).toBe('−20.0');
        expect(formatPercentWidth(0)).toBe('0%');
        expect(formatPercentWidth(1)).toBe('100%');
        expect(formatPercentWidth(1.3)).toBe('130%');
        expect(formatCrossoverLabel(120)).toBe('120');
        expect(formatCrossoverLabel(1000)).toBe('1k');
        expect(formatCrossoverLabel(1500)).toBe('1.5k');
        expect(formatCorrelation(0.86)).toBe('+0.86');
        expect(formatCorrelation(-0.25)).toBe('−0.25');
        expect(tapPeakFill(-60)).toBe(0);
        expect(tapPeakFill(0)).toBe(1);
        expect(tapPeakFill(-30)).toBe(0.5);
    });
});
