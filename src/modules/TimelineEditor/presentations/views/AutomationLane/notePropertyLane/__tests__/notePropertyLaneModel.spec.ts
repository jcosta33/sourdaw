import { describe, expect, it } from 'vitest';

import { laneYForValue, valueFromLaneY } from '../notePropertyLaneModel';

const VALUES = Array.from({ length: 128 }, (_, value) => value);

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
