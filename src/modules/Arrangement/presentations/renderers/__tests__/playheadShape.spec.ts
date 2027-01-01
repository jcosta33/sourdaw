import { describe, expect, it } from 'vitest';

import { getPlayheadShape } from '../playheadShape';

describe('getPlayheadShape', () => {
    it.each([
        { dpr: 1, thickness: 1, columns: 7, nearest: 0.1258, farthest: 0.00874 },
        { dpr: 2, thickness: 2, columns: 14, nearest: 0.12889, farthest: 0.00874 },
    ])('gives a 1 px line its glow columns at $dpr device px to one', (scene) => {
        const { thickness, glow } = getPlayheadShape(scene.dpr);

        expect(thickness).toBe(scene.thickness);
        expect(glow).toHaveLength(scene.columns);
        // A Gaussian with a standard deviation of 3 px over a 1 px line, fading outward.
        expect(glow[0]).toBeCloseTo(scene.nearest, 4);
        expect(glow.at(-1)).toBeLessThan(scene.farthest + 0.0005);
        expect(glow.toSorted((a, b) => b - a)).toEqual(glow);
    });

    it('builds the table once for a device pixel ratio', () => {
        expect(getPlayheadShape(1.5)).toBe(getPlayheadShape(1.5));
    });
});
