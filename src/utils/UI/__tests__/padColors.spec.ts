import { describe, expect, it } from 'vitest';

import { PAD_COLORS, padColorStyle, resolvePadColor } from '../padColors';

// The colours saved kits hold, in pad order.
const SAVED_COLORS = [
    '#E06060',
    '#E08860',
    '#E0B060',
    '#B0E060',
    '#60E080',
    '#60C8E0',
    '#6088E0',
    '#8860E0',
    '#E060B0',
    '#E06080',
    '#C0C060',
    '#60E0C0',
    '#A080E0',
    '#E0A080',
    '#80C0E0',
    '#C080E0',
];

describe('pad colours', () => {
    it('gives each of the 16 pads its own colour, none of them a saved former one', () => {
        expect(PAD_COLORS).toHaveLength(16);
        expect(new Set(PAD_COLORS).size).toBe(16);
        const former = new Set(SAVED_COLORS.map((color) => color.toLowerCase()));
        expect(PAD_COLORS.filter((color) => former.has(color))).toEqual([]);
    });

    it.each(SAVED_COLORS.map((saved, index) => ({ saved, index })))(
        'draws $saved as the colour of pad $index, in either case',
        ({ saved, index }) => {
            expect(resolvePadColor(saved.toUpperCase())).toBe(PAD_COLORS[index]);
            expect(resolvePadColor(saved.toLowerCase())).toBe(PAD_COLORS[index]);
        }
    );

    it.each([...PAD_COLORS, '#112233', '#888', 'rebeccapurple'])('leaves %s as it is', (color) => {
        expect(resolvePadColor(color)).toBe(color);
    });

    it('sets --pad to the drawn colour', () => {
        expect(padColorStyle('#e06060')).toEqual({ '--pad': '#9d3c38' });
    });
});
