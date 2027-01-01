import { describe, expect, it } from 'vitest';

import { type CrustAlgorithm, DEFAULT_CRUST_PATCH } from '../../../models/CrustPatch';
import { crustReleaseCurve } from '../crustReleaseCurve';

const SAMPLED_POINTS = [0, 15, 16, 20, 55, 56, 60, 80, 120, 199] as const;

const sampled = (curve: readonly number[]): (number | undefined)[] => SAMPLED_POINTS.map((index) => curve[index]);

const decibels = (values: readonly number[]): unknown[] => values.map((value) => expect.closeTo(value, 2));

describe('Crust release curve', () => {
    it.each<[CrustAlgorithm, number[]]>([
        ['transparent', [0, 0, -6, -6, -6, -5.997, -4.81, -2.542, -1.759, -0.904]],
        ['punchy', [0, 0, -6, -6, -6, -5.984, -2.579, -0.938, -0.17, -0.006]],
        ['dynamic', [0, 0, -6, -6, -6, -5.993, -3.912, -1.86, -0.905, -0.234]],
        ['allround', [0, 0, -6, -6, -6, -5.992, -3.594, -1.646, -0.678, -0.127]],
        ['aggressive', [0, 0, -6, -6, -6, -5.976, -2.066, -0.354, -0.012, 0]],
        ['bus', [0, 0, -6, -6, -6, -5.996, -4.596, -2.338, -1.521, -0.679]],
        ['safe', [0, 0, -6, -6, -6, -5.998, -5.105, -2.991, -2.14, -1.318]],
        ['wall', [0, 0, -6, -6, -6, -5.972, -1.553, -0.022, 0, 0]],
    ])('draws how %s takes a 6 dB hit and lets go', (algorithm, expected) => {
        const curve = crustReleaseCurve({ ...DEFAULT_CRUST_PATCH, algorithm });

        expect(curve).toHaveLength(200);
        expect(sampled(curve)).toEqual(decibels(expected));
    });

    it('runs a manual release as one time, without the automatic fast recovery', () => {
        const curve = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'punchy',
            releaseAuto: false,
            release: 500,
        });

        expect(sampled(curve)).toEqual(decibels([0, 0, -6, -6, -6, -6, -5.83, -5.073, -3.906, -2.43]));
    });

    it('takes a release of zero as automatic', () => {
        const automatic = crustReleaseCurve({ ...DEFAULT_CRUST_PATCH, algorithm: 'punchy' });

        const zero = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'punchy',
            releaseAuto: false,
            release: 0,
        });

        expect(zero).toEqual(automatic);
    });

    it('holds a manual release under 1 ms at 1 ms', () => {
        const curve = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'punchy',
            releaseAuto: false,
            release: 0.5,
        });

        // Point 57 is sample 6840, the 121st of the release at 1 ms, or 48 samples: 1 - (1 - 10^(-6/20)) e^(-121/48).
        expect(curve[57]).toBeCloseTo(-0.3556, 3);
    });

    it('ramps a manual attack inside the look-ahead, ahead of the hit', () => {
        const curve = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'bus',
            attackAuto: false,
            attack: 5,
            lookahead: 8,
            truePeak: false,
        });

        expect(sampled(curve)).toEqual(decibels([0, -6, -6, -6, -6, -5.996, -4.604, -2.38, -1.547, -0.69]));
    });

    it('starts the manual attack ramp before the hit, 25 samples into the look-ahead', () => {
        const curve = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'bus',
            attackAuto: false,
            attack: 5,
            lookahead: 8,
            truePeak: false,
        });

        // Point 13 is sample 1560. The ramp starts at sample 1536 and falls 1/240 per sample: 1 - 25/240 = 43/48, about -0.9554 dB.
        expect(curve[13]).toBeCloseTo(-0.9554, 3);
    });

    it('shortens a manual attack longer than the look-ahead to the look-ahead', () => {
        const curve = crustReleaseCurve({
            ...DEFAULT_CRUST_PATCH,
            algorithm: 'bus',
            attackAuto: false,
            attack: 5,
            lookahead: 4,
            truePeak: false,
        });

        // The 240 sample attack is cut to the 192 samples of look-ahead, so the ramp starts at sample 1728 and
        // falls 1/192 per sample. Point 15 is sample 1800: 1 - 73/192 = 119/192, about -4.155 dB.
        expect(curve[15]).toBeCloseTo(-4.155, 3);
    });
});
