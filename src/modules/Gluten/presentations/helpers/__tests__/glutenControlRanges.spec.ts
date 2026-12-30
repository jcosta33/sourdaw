import { describe, expect, it } from 'vitest';

import { clampToRange, glutenAttackRange, glutenRatioRange, normalize } from '../glutenControlRanges';

describe('Gluten control ranges', () => {
    it.each([
        ['vca', { min: 1, max: 20 }, { min: 0.02, max: 250 }],
        ['opto', { min: 1, max: 20 }, { min: 0.02, max: 250 }],
        ['fet', { min: 1, max: 20 }, { min: 0.02, max: 2 }],
        ['diode', { min: 1.5, max: 6 }, { min: 0.5, max: 30 }],
    ] as const)('gives %s its ratio and attack travel', (topology, ratio, attack) => {
        expect(glutenRatioRange(topology)).toEqual(ratio);
        expect(glutenAttackRange(topology)).toEqual(attack);
    });

    it.each([
        [0, 1.5],
        [4, 4],
        [20, 6],
    ])('clamps %s into 1.5 to 6 as %s', (value, expected) => {
        expect(clampToRange(value, { min: 1.5, max: 6 })).toBe(expected);
    });

    it.each([
        [0, 0],
        [15, 0.5],
        [60, 1],
    ])('normalizes %s between 10 and 20 as %s', (value, expected) => {
        expect(normalize(value, 10, 20)).toBe(expected);
    });
});
