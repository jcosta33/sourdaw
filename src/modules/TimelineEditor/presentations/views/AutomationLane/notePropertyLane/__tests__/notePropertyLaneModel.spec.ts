import { describe, expect, it } from 'vitest';

import { holdHandleInside, laneYForValue, valueFromLaneY } from '../notePropertyLaneModel';

const VALUES = Array.from({ length: 128 }, (_, value) => value);

describe('holding a handle inside its lane', () => {
    it.each([
        { centre: 0, extent: 800, expected: 5 },
        { centre: 400, extent: 800, expected: 400 },
        { centre: 800, extent: 800, expected: 795 },
        { centre: 800, extent: 0, expected: 800 },
        { centre: -40, extent: 800, expected: -40 },
        { centre: -40, extent: 0, expected: -40 },
        { centre: 900, extent: 800, expected: 900 },
    ])('places a centre of $centre in an extent of $extent at $expected', ({ centre, extent, expected }) => {
        expect(holdHandleInside(centre, 5, extent)).toBe(expected);
    });
});

describe.each([
    { height: 47, pad: 6 },
    { height: 72, pad: 17 },
    { height: 112, pad: 17 },
])('lane value scale at $height px', ({ height, pad }) => {
    it('runs from the free strip at the top to the lane edge', () => {
        expect(laneYForValue(127, height)).toBe(pad);
        expect(laneYForValue(0, height)).toBe(height);
    });

    it('reads every value back from the y it is painted at', () => {
        const drifted = VALUES.filter((value) => valueFromLaneY(laneYForValue(value, height), height) !== value);

        expect(drifted).toEqual([]);
    });
});
