import { describe, expect, it } from 'vitest';

import { lfoRateOf, lfoShapeOf } from '../FermenterLfoWave';

// What the engine makes of a stored value, in `layer.rs`.
describe('lfoShapeOf', () => {
    it.each([
        [1.9, 1],
        [3, 3],
        [7, 3],
        [-2, 0],
        [Number.NaN, 0],
    ])('plays shape %s as shape %i', (stored, played) => {
        expect(lfoShapeOf(stored)).toBe(played);
    });
});

describe('lfoRateOf', () => {
    it.each([
        [2.5, 2.5],
        [-1, 0],
        [9000, 5000],
        [Number.NaN, 0],
    ])('plays a rate of %s Hz as %s Hz', (stored, played) => {
        expect(lfoRateOf(stored)).toBe(played);
    });
});
