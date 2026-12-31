import { describe, expect, it } from 'vitest';

import { crustBandLevelsDb, crustBandResponses, crustBandSum, crustMagnitude } from '../crustBandResponses';

const engineSplits = { crossover1: 80, crossover2: 2_000 };

/**
 * A Butterworth section made by the bilinear transform passes exactly what its analogue one does at the ratio of the
 * two half-angle tangents, so a fourth-order Linkwitz-Riley split passes 1 / (1 + ratio^4) below and the rest above.
 */
const ratio = (hz: number, cutoffHz: number): number =>
    Math.tan((Math.PI * hz) / 48_000) / Math.tan((Math.PI * cutoffHz) / 48_000);
const below = (hz: number, cutoffHz: number): number => 1 / (1 + ratio(hz, cutoffHz) ** 4);
const above = (hz: number, cutoffHz: number): number => 1 - below(hz, cutoffHz);
const decibels = (gain: number): number => 20 * Math.log10(gain);

describe('Crust band responses', () => {
    it('passes a split frequency 6 dB down on each of its two sides', () => {
        const levels = crustBandLevelsDb({ multiBand: '3band', ...engineSplits }, 48_000, 80);

        expect(levels).toHaveLength(3);
        expect(levels[0]).toBeCloseTo(-6.0206, 4);
        expect(levels[1]).toBeCloseTo(-6.0206, 4);
        expect(levels[2]).toBeCloseTo(decibels(0.5 * above(80, 2_000)), 4);
    });

    it('lets each of five bands hear 200 Hz through every split that shapes it', () => {
        const levels = crustBandLevelsDb({ multiBand: '5band', ...engineSplits }, 48_000, 200);

        const expected = [
            below(200, 32),
            above(200, 32) * below(200, 80),
            above(200, 32) * above(200, 80) * below(200, 2_000),
            above(200, 32) * above(200, 80) * above(200, 2_000) * below(200, 8_000),
            above(200, 32) * above(200, 80) * above(200, 2_000) * above(200, 8_000),
        ];
        expect(levels).toEqual(expected.map((gain): unknown => expect.closeTo(decibels(gain), 4)));
    });

    it('meets the two top bands at 19 845 Hz at a 44.1 kHz session', () => {
        const patch = { multiBand: '5band', crossover1: 120, crossover2: 5_000 } as const;

        const levels = crustBandLevelsDb(patch, 44_100, 19_845);

        expect(levels[3]).toBeCloseTo(-6.0206, 2);
        expect(levels[4]).toBeCloseTo(-6.0206, 2);
    });

    it('is one band that passes everything when wideband', () => {
        expect(crustBandLevelsDb({ multiBand: 'wideband', ...engineSplits }, 48_000, 200)).toEqual([0]);
    });

    it.each([25, 80, 200, 1_000, 2_000, 8_000, 15_000])('adds the bands back up to the level of %i Hz', (hz) => {
        const responses = crustBandResponses([32, 80, 2_000, 8_000], 48_000, hz);

        expect(crustMagnitude(crustBandSum(responses, [1, 1, 1, 1, 1]))).toBeCloseTo(1, 9);
    });

    it('refuses a gain for a band it has no response for', () => {
        const responses = crustBandResponses([], 48_000, 200);

        expect(() => crustBandSum(responses, [1, 1])).toThrow('Crust has no response for band 1');
    });
});
