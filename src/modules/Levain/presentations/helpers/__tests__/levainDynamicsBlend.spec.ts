import { describe, expect, it } from 'vitest';

import { buildLevainDynamicsBlend } from '../levainDynamicsBlend';

const AT_REST = { width: 732, height: 174 };
/** The plot runs from y 148, silence, up to y 32, full gain. */
const gainAt = (y: number): number => (148 - y) / 116;

describe('buildLevainDynamicsBlend', () => {
    it('marks the two layers at the equal-power gains of the S-curved knob', () => {
        const blend = buildLevainDynamicsBlend({ ...AT_REST, dynamics: 0.62 });

        // S(0.62) = 0.676544, so the angle is 1.06271 rad.
        expect(gainAt(blend.soft.mark)).toBeCloseTo(0.48647, 4);
        expect(gainAt(blend.loud.mark)).toBeCloseTo(0.8737, 4);
        expect(blend.markX).toBeCloseTo(16 + 0.62 * 700, 6);
    });

    it('leaves one layer alone at each end of the knob', () => {
        const low = buildLevainDynamicsBlend({ ...AT_REST, dynamics: 0 });
        const high = buildLevainDynamicsBlend({ ...AT_REST, dynamics: 1 });

        expect([gainAt(low.soft.mark), gainAt(low.loud.mark)]).toEqual([1, 0]);
        expect(gainAt(high.soft.mark)).toBeCloseTo(0, 6);
        expect(gainAt(high.loud.mark)).toBeCloseTo(1, 6);
    });

    it('draws each layer from one end of the knob to the other', () => {
        const blend = buildLevainDynamicsBlend({ ...AT_REST, dynamics: 0.5 });

        expect(blend.soft.line.startsWith('M 16.0 32.0 L ')).toBe(true);
        expect(blend.soft.line.endsWith(' L 716.0 148.0')).toBe(true);
        expect(blend.loud.line.startsWith('M 16.0 148.0 L ')).toBe(true);
        expect(blend.loud.line.endsWith(' L 716.0 32.0')).toBe(true);
        // A quarter of the way the knob is still shaped down to 0.15625: soft cos(0.24544), loud sin(0.24544).
        expect(blend.soft.line).toContain(' L 191.0 35.5 ');
        expect(blend.loud.line).toContain(' L 191.0 119.8 ');
    });

    it('keeps the marked value clear of the words at both ends', () => {
        expect(buildLevainDynamicsBlend({ ...AT_REST, dynamics: 0 }).valueX).toBe(60);
        expect(buildLevainDynamicsBlend({ ...AT_REST, dynamics: 1 }).valueX).toBe(672);
    });
});
