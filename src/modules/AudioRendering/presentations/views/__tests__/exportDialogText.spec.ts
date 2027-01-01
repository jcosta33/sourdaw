import { describe, expect, it } from 'vitest';

import { formatRangeLength, getMarqueeRangeLabel } from '../exportDialogText';

describe('formatRangeLength', () => {
    it.each([
        [0, '0:00.0'],
        [8, '0:08.0'],
        [203.6, '3:23.6'],
        [59.94, '0:59.9'],
        [59.96, '1:00.0'],
    ])('writes %f seconds as %s', (seconds, expected) => {
        expect(formatRangeLength(seconds)).toBe(expected);
    });
});

describe('getMarqueeRangeLabel', () => {
    it('rounds a fractional marquee duration to two decimal places', () => {
        const label = getMarqueeRangeLabel({ startBeat: 16, endBeat: 31.833333333333332 });

        expect(label).toBe('Marquee selection (15.83 beats)');
        expect(label).toContain('15.83');
        expect(label).not.toContain('15.833333333333332');
    });

    it('shows a whole-beat marquee duration with two decimal places', () => {
        expect(getMarqueeRangeLabel({ startBeat: 8, endBeat: 12 })).toBe('Marquee selection (4.00 beats)');
    });

    it('reports no marquee selection', () => {
        expect(getMarqueeRangeLabel(null)).toBe('Marquee selection (none)');
    });
});
