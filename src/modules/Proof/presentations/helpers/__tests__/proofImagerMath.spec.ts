import { describe, expect, it } from 'vitest';

import { splitLr4Bands } from '../proofDynamicsMath';
import {
    IMAGER_DEFAULT_LOW_XOVER_HZ,
    IMAGER_HIGH_XOVER_HZ,
    IMAGER_MID_XOVER_HZ,
    applyImagerWidthStereo,
    computeImagerWidthAtFreq,
    formatImagerCorrelation,
    formatImagerFreqShort,
    formatImagerWidth,
    resolveEffectiveImagerWidths,
    resolveImagerCrossovers,
} from '../proofImagerMath';

describe('proofImagerMath', () => {
    it('matches imager.rs M/S width scaling while preserving the mid channel', () => {
        const [monoL, monoR] = applyImagerWidthStereo(0.8, 0.2, 0);
        expect(monoL).toBeCloseTo(0.5, 12);
        expect(monoR).toBeCloseTo(0.5, 12);

        const [unityL, unityR] = applyImagerWidthStereo(0.8, 0.2, 1);
        expect(unityL).toBeCloseTo(0.8, 12);
        expect(unityR).toBeCloseTo(0.2, 12);

        const [wide15L, wide15R] = applyImagerWidthStereo(0.8, 0.2, 1.5);
        expect((wide15L + wide15R) * Math.SQRT1_2).toBeCloseTo((0.8 + 0.2) * Math.SQRT1_2, 12);
        expect(wide15L - wide15R).toBeCloseTo(1.5 * (0.8 - 0.2), 12);

        const [wide20L, wide20R] = applyImagerWidthStereo(0.8, 0.2, 2);
        expect((wide20L + wide20R) * Math.SQRT1_2).toBeCloseTo((0.8 + 0.2) * Math.SQRT1_2, 12);
        expect(wide20L).toBeCloseTo(1.1, 12);
        expect(wide20R).toBeCloseTo(-0.1, 12);

        const [clampedL, clampedR] = applyImagerWidthStereo(0.8, 0.2, -0.5);
        expect(clampedL).toBeCloseTo(0.5, 12);
        expect(clampedR).toBeCloseTo(0.5, 12);
    });

    it('resolves crossovers and effective widths for engaged and disengaged auto mono bass', () => {
        expect(
            resolveImagerCrossovers({
                autoMonoBass: true,
                monoBassFreq: 95,
                lastActiveMonoBassFreq: 120,
            })
        ).toEqual([95, IMAGER_MID_XOVER_HZ, IMAGER_HIGH_XOVER_HZ]);

        expect(
            resolveImagerCrossovers({
                autoMonoBass: false,
                monoBassFreq: 95,
                lastActiveMonoBassFreq: IMAGER_DEFAULT_LOW_XOVER_HZ,
            })
        ).toEqual([120, IMAGER_MID_XOVER_HZ, IMAGER_HIGH_XOVER_HZ]);

        expect(
            resolveEffectiveImagerWidths({
                bandWidth: [1.4, 0.8, 1.0, 1.3],
                autoMonoBass: true,
            })
        ).toEqual([0, 0.8, 1.0, 1.3]);

        expect(
            resolveEffectiveImagerWidths({
                bandWidth: [1.4, 0.8, 1.0, 1.3],
                autoMonoBass: false,
            })
        ).toEqual([1.4, 0.8, 1.0, 1.3]);
    });

    it('computes LR-4 band-weighted stereo width across crossovers', () => {
        const crossovers: [number, number, number] = [80, 1000, 8000];
        const effectiveWidths: [number, number, number, number] = [0, 0.8, 1.0, 1.3];

        const atXover = computeImagerWidthAtFreq({ freqHz: 80, crossovers, effectiveWidths });
        const weightsAt80 = splitLr4Bands(80, crossovers);
        expect(atXover).toBeCloseTo(weightsAt80[1] * 0.8 + weightsAt80[2] * 1.0 + weightsAt80[3] * 1.3, 12);
        expect(atXover).toBeCloseTo(0.4, 2);

        const at20 = computeImagerWidthAtFreq({ freqHz: 20, crossovers, effectiveWidths });
        expect(at20).toBeLessThan(0.01);

        const at1k = computeImagerWidthAtFreq({ freqHz: 1000, crossovers, effectiveWidths });
        expect(at1k).toBeCloseTo(0.9, 2);

        const at20k = computeImagerWidthAtFreq({ freqHz: 20_000, crossovers, effectiveWidths });
        expect(at20k).toBeCloseTo(1.3, 2);
    });

    it('formats width, correlation, and short frequencies', () => {
        expect(formatImagerWidth(0)).toBe('Mono');
        expect(formatImagerWidth(0.004)).toBe('Mono');
        expect(formatImagerWidth(0.8)).toBe('80%');
        expect(formatImagerWidth(1.5)).toBe('150%');

        expect(formatImagerCorrelation(0.86)).toBe('+0.86');
        expect(formatImagerCorrelation(-0.25)).toBe('−0.25');
        expect(formatImagerCorrelation(1.5)).toBe('+1.00');
        expect(formatImagerCorrelation(-1.5)).toBe('−1.00');
        expect(formatImagerCorrelation(Number.NaN)).toBe('+0.00');

        expect(formatImagerFreqShort(50)).toBe('50');
        expect(formatImagerFreqShort(500)).toBe('500');
        expect(formatImagerFreqShort(2000)).toBe('2k');
        expect(formatImagerFreqShort(5000)).toBe('5k');
    });
});
