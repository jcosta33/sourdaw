import { describe, expect, it } from 'vitest';

import { POINT_LANE_BOTTOM_PAD, holdHandleInside, laneYForValue, valueFromLaneY } from '../notePropertyLaneModel';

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

    it('keeps the bottom margin of a point lane under its lowest value', () => {
        expect(laneYForValue(127, height, POINT_LANE_BOTTOM_PAD)).toBe(pad);
        expect(laneYForValue(0, height, POINT_LANE_BOTTOM_PAD)).toBe(height - 4);
        expect(valueFromLaneY(height, height, POINT_LANE_BOTTOM_PAD)).toBe(0);
    });

    it('reads every value back from the y a point lane paints it at', () => {
        const drifted = VALUES.filter((value) => {
            const y = laneYForValue(value, height, POINT_LANE_BOTTOM_PAD);
            return valueFromLaneY(y, height, POINT_LANE_BOTTOM_PAD) !== value;
        });

        expect(drifted).toEqual([]);
    });
});

describe('a point lane too low for both strips', () => {
    it.each([0, 6, 8, 10])('has no scale rather than an inverted one at %i px', (height) => {
        const lowest = laneYForValue(0, height, POINT_LANE_BOTTOM_PAD);
        const highest = laneYForValue(127, height, POINT_LANE_BOTTOM_PAD);

        expect([lowest, highest]).toEqual([6, 6]);
        expect(valueFromLaneY(2, height, POINT_LANE_BOTTOM_PAD)).toBe(0);
    });
});
