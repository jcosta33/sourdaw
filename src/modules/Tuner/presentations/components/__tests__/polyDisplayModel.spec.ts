import { describe, expect, it } from 'vitest';

import { NEEDLE_CX, NEEDLE_CY, NEEDLE_FIELD_RADIUS, NEEDLE_HUB_RADIUS } from '../needleHistoryModel';
import {
    buildPolyRingGeometry,
    buildPolyStringRows,
    computePolyStrokeWidth,
    GUITAR_STRINGS,
    hasActivePolyString,
    POLY_EMPTY_CENTS,
    POLY_RING_STEP,
} from '../polyDisplayModel';

describe('polyDisplayModel', () => {
    it('places the six guitar strings concentrically from E2 outside to E4 inside', () => {
        expect(GUITAR_STRINGS).toEqual(['E2', 'A2', 'D3', 'G3', 'B3', 'E4']);
        expect(POLY_RING_STEP).toBeCloseTo((NEEDLE_FIELD_RADIUS - NEEDLE_HUB_RADIUS) / 6);

        const outer = buildPolyRingGeometry(0);
        const inner = buildPolyRingGeometry(5);

        expect(outer.name).toBe('E2');
        expect(outer.r1).toBeCloseTo(NEEDLE_FIELD_RADIUS);
        expect(outer.r0).toBeCloseTo(NEEDLE_FIELD_RADIUS - POLY_RING_STEP);
        expect(outer.labelX).toBeCloseTo(NEEDLE_CX - (outer.r0 + outer.r1) / 2);
        expect(outer.centsX).toBeCloseTo(2 * NEEDLE_CX - outer.labelX);
        expect(outer.labelY).toBe(NEEDLE_CY - 9);

        expect(inner.name).toBe('E4');
        expect(inner.r0).toBeCloseTo(NEEDLE_HUB_RADIUS);
        expect(inner.labelX).toBeGreaterThan(outer.labelX);
        expect(inner.centsX).toBeLessThan(outer.centsX);
        expect(() => buildPolyRingGeometry(6)).toThrow(RangeError);
    });

    it('formats active string rows with zone, confidence stroke width, and clamped needle ray', () => {
        const rows = buildPolyStringRows([
            { active: true, cents: -1.2, confidence: 0.9 },
            { active: true, cents: 0.8, confidence: 0.94 },
            { active: true, cents: -8.4, confidence: 0.88 },
            { active: true, cents: 62.4, confidence: 1 },
            { active: false, cents: 0, confidence: 0 },
            { active: true, cents: -75, confidence: 0 },
        ]);

        expect(rows[0]).toMatchObject({
            name: 'E2',
            active: true,
            cents: -1.2,
            clampedCents: -1.2,
            centsText: '−1.2',
            zone: 'tight',
        });
        expect(rows[0]?.active && rows[0].strokeWidth).toBeCloseTo(6.5);

        expect(rows[1]).toMatchObject({ name: 'A2', active: true, centsText: '+0.8', zone: 'tight' });
        expect(rows[1]?.active && rows[1].strokeWidth).toBeCloseTo(6.7);

        expect(rows[2]).toMatchObject({ name: 'D3', active: true, centsText: '−8.4', zone: 'usable' });

        expect(rows[3]).toMatchObject({
            name: 'G3',
            active: true,
            cents: 62.4,
            clampedCents: 50,
            centsText: '+62.4',
            zone: 'far',
        });
        expect(rows[3]?.active && rows[3].strokeWidth).toBeCloseTo(7);

        expect(rows[4]).toMatchObject({ name: 'B3', active: false, centsText: POLY_EMPTY_CENTS });
        expect(POLY_EMPTY_CENTS).toBe('\u2013');

        expect(rows[5]).toMatchObject({
            name: 'E4',
            active: true,
            cents: -75,
            clampedCents: -50,
            centsText: '−75.0',
            zone: 'far',
        });
        expect(rows[5]?.active && rows[5].strokeWidth).toBeCloseTo(2);
    });

    it('clamps confidence for stroke width and treats non-finite readings as inactive', () => {
        expect(computePolyStrokeWidth(-0.4)).toBe(2);
        expect(computePolyStrokeWidth(1.5)).toBe(7);
        expect(computePolyStrokeWidth(Number.NaN)).toBe(2);

        const rows = buildPolyStringRows([
            { active: true, cents: Number.NaN, confidence: 0.9 },
            { active: true, cents: Number.POSITIVE_INFINITY, confidence: 0.9 },
        ]);
        expect(rows[0]).toMatchObject({ active: false, centsText: POLY_EMPTY_CENTS });
        expect(rows[1]).toMatchObject({ active: false, centsText: POLY_EMPTY_CENTS });
    });

    it('detects whether any of the six guitar strings has an active finite reading', () => {
        expect(hasActivePolyString([])).toBe(false);
        expect(hasActivePolyString([{ active: false, cents: 0, confidence: 0.9 }])).toBe(false);
        expect(hasActivePolyString([{ active: true, cents: Number.NaN, confidence: 0.9 }])).toBe(false);
        expect(
            hasActivePolyString([
                { active: false, cents: 0, confidence: 0 },
                { active: false, cents: 0, confidence: 0 },
                { active: false, cents: 0, confidence: 0 },
                { active: false, cents: 0, confidence: 0 },
                { active: false, cents: 0, confidence: 0 },
                { active: false, cents: 0, confidence: 0 },
                { active: true, cents: 0, confidence: 0.9 },
            ])
        ).toBe(false);
        expect(
            hasActivePolyString([
                { active: false, cents: 0, confidence: 0 },
                { active: true, cents: -4.2, confidence: 0.8 },
            ])
        ).toBe(true);
    });
});
