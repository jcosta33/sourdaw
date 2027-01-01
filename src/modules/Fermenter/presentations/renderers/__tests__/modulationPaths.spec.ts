import { describe, expect, it } from 'vitest';

import { CONTOUR_SHARES, contourPath, stepsPath } from '../modulationPaths';

/** The points of a path made of straight moves. */
function points(path: string): { x: number; y: number }[] {
    return path
        .slice(1)
        .split('L')
        .map((pair) => {
            const [x = Number.NaN, y = Number.NaN] = pair.split(' ').map(Number);
            return { x, y };
        });
}

describe('contourPath', () => {
    const contour = points(contourPath());
    const [attack = 0, decay = 0, held = 0] = CONTOUR_SHARES;
    const at = (x: number) => contour.find((point) => Math.abs(point.x - x) < 0.006)?.y;

    it('fills the width with its four parts', () => {
        expect(CONTOUR_SHARES.reduce((total, share) => total + share, 0)).toBe(100);
        expect(contour[0]).toEqual({ x: 0, y: 100 });
        expect(contour.at(-1)).toEqual({ x: 100, y: 100 });
    });

    it('rises to the top, falls to 70% and holds it until the release', () => {
        expect(at(attack)).toBe(0);
        expect(at(attack + decay)).toBe(30);
        expect(at(attack + decay + held)).toBe(30);
    });

    it('takes the curves of the engine', () => {
        // Halfway, a straight rise is at half, a curve of -1 has covered 3/4 and a curve of -2 7/8.
        expect(at(attack / 2)).toBe(50);
        expect(at(attack + decay / 2)).toBe(22.5);
        expect(at(attack + decay + held + (CONTOUR_SHARES[3] ?? 0) / 2)).toBe(91.25);
    });
});

describe('stepsPath', () => {
    it('draws eight flat steps at +60% and -60% in turn, without smoothing', () => {
        expect(stepsPath()).toBe('M0 20H12.5V80H25V20H37.5V80H50V20H62.5V80H75V20H87.5V80H100');
    });
});
