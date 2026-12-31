import { describe, expect, it } from 'vitest';

import { bandShare, engineCrossovers, frequencyLabelRows, moveCrossover, stepFrequency } from '../signalPathCrossover';

const twoBands = { bandCount: 2, frequencies: [1000], slope: 1, crossoverType: 'lr4' } as const;

describe('bandShare', () => {
    it.each([0, 1, 2, 3])('halves a two-band split at its corner for slope %i', (slope) => {
        const split = { ...twoBands, slope };

        expect(bandShare(split, 0, 1000)).toBeCloseTo(0.5, 6);
        expect(bandShare(split, 1, 1000)).toBeCloseTo(0.5, 6);
    });

    it('falls faster above the corner with a steeper slope', () => {
        const gentle = bandShare({ ...twoBands, slope: 0 }, 0, 4000);
        const steep = bandShare({ ...twoBands, slope: 3 }, 0, 4000);

        expect(steep).toBeLessThan(gentle / 10);
    });

    it('gives the lower band a quarter at the corner in linear phase and the upper the remainder', () => {
        const split = { ...twoBands, crossoverType: 'linear-phase' } as const;

        expect(bandShare(split, 0, 1000)).toBeCloseTo(0.25, 6);
        expect(bandShare(split, 1, 1000)).toBeCloseTo(0.75, 6);
    });

    it('passes everything to a single band', () => {
        expect(bandShare({ ...twoBands, bandCount: 1 }, 0, 5000)).toBe(1);
    });
});

describe('crossover order', () => {
    it('pushes the neighbours along with a corner that passes them', () => {
        const corners = [200, 800, 2500, 6000, 12_000];

        expect(moveCrossover(corners, 1, 9000)).toEqual([200, 9000, 9000, 9000, 12_000]);
        expect(moveCrossover(corners, 3, 500)).toEqual([200, 500, 500, 500, 12_000]);
    });

    it('lets a later, lower corner pull the earlier ones down, as a load does', () => {
        expect(engineCrossovers([5000, 800, 2500, 6000, 12_000])).toEqual([800, 800, 2500, 6000, 12_000]);
    });

    it('changes the value on every step, even where a step is under one hertz', () => {
        expect(stepFrequency(30, 1, 96)).toBe(31);
        expect(stepFrequency(30, -1, 96)).toBe(29);
        expect(stepFrequency(20, -1, 12)).toBe(20);
    });
});

describe('frequencyLabelRows', () => {
    it.each([
        [[20, 20, 20, 20, 20]],
        [[20_000, 20_000, 20_000, 20_000, 20_000]],
        [[200, 201, 202, 19_000, 20_000]],
    ])('keeps labels for %j at least 13px apart and inside the box', (corners) => {
        const rows = frequencyLabelRows(corners);
        const gaps = rows.slice(1).map((row, index) => row - (rows[index] ?? 0));

        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(13);
        expect(Math.min(...rows)).toBeGreaterThanOrEqual(55);
        expect(Math.max(...rows)).toBeLessThanOrEqual(328);
    });
});
