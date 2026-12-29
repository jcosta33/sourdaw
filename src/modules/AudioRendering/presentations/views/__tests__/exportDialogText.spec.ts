import { describe, expect, it } from 'vitest';

import { getMarqueeRangeLabel } from '../exportDialogText';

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
