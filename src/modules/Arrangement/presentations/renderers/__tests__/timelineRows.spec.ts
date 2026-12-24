import { describe, expect, it } from 'vitest';

import { takeBoxHeight, takeRowHeight } from '../timelineRows';

describe('takeRowHeight', () => {
    it.each([
        [25, 1, 16],
        [25, 3, 23 / 3],
        [25, 12, 23 / 12],
        [40, 1, 16],
        [40, 2, 16],
        [40, 3, 38 / 3],
        [40, 12, 38 / 12],
        [80, 3, 16],
        [80, 4, 16],
        [80, 5, 15.6],
        [80, 12, 6.5],
    ])('gives a %d px lane with %d takes rows of %d px', (laneHeight, takes, rowHeight) => {
        expect(takeRowHeight(laneHeight, takes)).toBeCloseTo(rowHeight);
    });

    it('keeps the box of a row thinner than a pixel from turning inside out', () => {
        expect(takeBoxHeight(16)).toBe(15);
        expect(takeBoxHeight(takeRowHeight(25, 40))).toBeGreaterThan(0);
    });
});
