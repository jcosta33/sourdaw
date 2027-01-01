import { describe, expect, it } from 'vitest';

import { additiveOddReason, additiveTiltReason, fmDepthReason } from '../engineControlReasons';

const DEPTH = 'Depth has no effect when no operator modulates another.';
const TILT = 'Tilt needs at least 3 partials.';
const ODD = 'Odd needs at least 2 partials.';

describe('why an engine control has no effect', () => {
    // The engine truncates the algorithm and caps it at 7; only algorithm 3 routes nothing.
    it.each([
        [0, null],
        [2, null],
        [2.9, null],
        [3, DEPTH],
        [3.9, DEPTH],
        [4, null],
        [7, null],
        [12, null],
    ])('for FM Depth with algorithm %s', (algorithm, reason) => {
        expect(fmDepthReason(algorithm)).toBe(reason);
    });

    it.each([
        [0, TILT],
        [1, TILT],
        [2, TILT],
        [2.9, TILT],
        [3, null],
        [64, null],
    ])('for Tilt with %s partials', (partials, reason) => {
        expect(additiveTiltReason(partials)).toBe(reason);
    });

    it.each([
        [0, ODD],
        [1, ODD],
        [1.9, ODD],
        [2, null],
        [64, null],
    ])('for Odd with %s partials', (partials, reason) => {
        expect(additiveOddReason(partials)).toBe(reason);
    });
});
