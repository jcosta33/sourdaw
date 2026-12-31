import { describe, expect, it } from 'vitest';

import {
    bandShare,
    cornerTakenBy,
    engineCrossovers,
    frequencyLabelRows,
    stepFrequency,
    stopAtNeighbours,
} from '../signalPathCrossover';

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
    it('stops a corner on its neighbour, or at the ends of hearing', () => {
        const corners = [200, 800, 2500];

        expect(stopAtNeighbours(corners, 1, 9000)).toBe(2500);
        expect(stopAtNeighbours(corners, 1, 30)).toBe(200);
        expect(stopAtNeighbours(corners, 0, 1)).toBe(20);
        expect(stopAtNeighbours(corners, 2, 30_000)).toBe(20_000);
    });

    it('takes, of corners on one value, the lower one going down and the upper one going up', () => {
        const corners = [200, 900, 900, 900, 5000];

        expect(cornerTakenBy(corners, 3, -1)).toBe(1);
        expect(cornerTakenBy(corners, 1, 1)).toBe(3);
        expect(cornerTakenBy(corners, 4, -1)).toBe(4);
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
