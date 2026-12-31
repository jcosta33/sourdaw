import { describe, expect, it } from 'vitest';

import { type CrustMultiBand } from '../../../models/CrustPatch';
import { crustCrossoverFrequencies, crustSplitFrequencies } from '../crustCrossoverFrequencies';

const splits = (multiBand: CrustMultiBand, crossover1: number, crossover2: number): number[] =>
    crustCrossoverFrequencies({ multiBand, crossover1, crossover2 }, 48_000);

const hertz = (values: readonly number[]): unknown[] => values.map((value) => expect.closeTo(value, 6));

describe('Crust crossover frequencies', () => {
    it('splits nowhere when wideband', () => {
        expect(splits('wideband', 120, 3_000)).toEqual([]);
    });

    it('splits three bands at the two crossovers', () => {
        expect(splits('3band', 120, 3_000)).toEqual(hertz([120, 3_000]));
    });

    it('adds an outer pair below and above for five bands', () => {
        expect(splits('5band', 120, 3_000)).toEqual(hertz([48, 120, 3_000, 12_000]));
    });

    it('leaves out a split at or above the top of the scale', () => {
        expect(splits('5band', 120, 5_000)).toEqual(hertz([48, 120, 5_000]));
    });

    it('holds the top split at 0.45 of the sample rate, as the engine does', () => {
        const patch = { multiBand: '5band', crossover1: 120, crossover2: 5_000 } as const;

        // Four times 5 kHz is 20 kHz, and 0.45 of 44.1 kHz is 19 845 Hz.
        expect(crustCrossoverFrequencies(patch, 44_100)).toEqual(hertz([48, 120, 5_000, 19_845]));
        expect(crustCrossoverFrequencies(patch, 48_000)).toEqual(hertz([48, 120, 5_000]));
    });

    it('keeps every split the engine makes, on the scale or not', () => {
        const patch = { multiBand: '5band', crossover1: 120, crossover2: 5_000 } as const;

        expect(crustSplitFrequencies(patch, 48_000)).toEqual(hertz([48, 120, 5_000, 20_000]));
        expect(crustSplitFrequencies({ ...patch, crossover2: 18_000 }, 96_000)).toEqual(
            hertz([48, 120, 18_000, 43_200])
        );
    });

    it('holds the upper crossover an octave above the lower one', () => {
        expect(splits('3band', 900, 1_000)).toEqual(hertz([900, 1_800]));
    });

    it('clamps both crossovers to what the engine accepts', () => {
        expect(splits('3band', 5, 50)).toEqual(hertz([20, 200]));
        expect(splits('3band', 120, 30_000)).toEqual(hertz([120, 18_000]));
    });

    it('keeps the upper crossover an octave above the clamped lower one, not the stored one', () => {
        expect(splits('3band', 3_000, 2_000)).toEqual(hertz([2_000, 4_000]));
    });

    it('holds the lowest split of five at 20 Hz', () => {
        expect(splits('5band', 30, 2_000)).toEqual(hertz([20, 30, 2_000, 8_000]));
    });
});
