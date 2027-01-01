import { describe, expect, it } from 'vitest';

import { WALL_BOTTOM, WALL_ROWS, wallPlace, wallSpan, wallX } from '../crustWallScale';

describe('the wall’s ruler', () => {
    it.each([
        [-30, 80],
        [-12, 404],
        [-6, 512],
        [0, 620],
        [12, 836],
    ])('places %s dB at %s of the drawn 850', (db, x) => {
        expect(wallX(db)).toBe(x);
    });

    it('holds a level off the ruler at its end', () => {
        expect(wallX(-100)).toBe(80);
        expect(wallX(40)).toBe(836);
    });

    it('places a CSS offset on the same ruler, between the screen’s margins', () => {
        // -9 dB stands halfway along it.
        expect(wallPlace(-9)).toBe('calc(80px + (100% - 94px) * 0.5)');
        expect(wallPlace(-9, -8)).toBe('calc(72px + (100% - 94px) * 0.5)');
        expect(wallSpan(-30, -9, 16)).toBe('calc((100% - 94px) * 0.5 + 16px)');
    });

    it('ends its 63 rows of 4 units at 266', () => {
        expect(WALL_ROWS).toBe(63);
        expect(WALL_BOTTOM).toBe(266);
    });
});
