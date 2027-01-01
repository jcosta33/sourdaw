import { describe, expect, it } from 'vitest';

import {
    buildNeedleHistorySegments,
    classifyNeedleZone,
    computeTargetHz,
    formatSignedCents,
    HISTORY_GAP_THRESHOLD_MS,
    HISTORY_SPAN_MS,
    historyRadiusAtTime,
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_FIELD_RADIUS,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    polarToDialPoint,
    pruneNeedleHistory,
    recordNeedleSample,
} from '../needleHistoryModel';

describe('needleHistoryModel', () => {
    it('places history radii strictly by elapsed time independent of sample rate', () => {
        const at60Hz: NeedleHistoryEntry[] = [];
        for (let frame = 0; frame <= 300; frame += 1) {
            recordNeedleSample(at60Hz, {
                timeMs: (frame * 1000) / 60,
                active: true,
                cents: 4,
                confidence: 0.9,
            });
        }
        const at120Hz: NeedleHistoryEntry[] = [];
        for (let frame = 0; frame <= 600; frame += 1) {
            recordNeedleSample(at120Hz, {
                timeMs: (frame * 1000) / 120,
                active: true,
                cents: 4,
                confidence: 0.9,
            });
        }

        const segments60 = buildNeedleHistorySegments(at60Hz, 5000);
        const segments120 = buildNeedleHistorySegments(at120Hz, 5000);

        const oldest60 = segments60[0]!;
        const oldest120 = segments120[0]!;
        expect(Math.hypot(oldest60.x1 - NEEDLE_CX, NEEDLE_CY - oldest60.y1)).toBeCloseTo(NEEDLE_HUB_RADIUS, 4);
        expect(Math.hypot(oldest120.x1 - NEEDLE_CX, NEEDLE_CY - oldest120.y1)).toBeCloseTo(NEEDLE_HUB_RADIUS, 4);
        expect(historyRadiusAtTime(2500, 5000)).toBeCloseTo((NEEDLE_FIELD_RADIUS + NEEDLE_HUB_RADIUS) / 2);
        expect(historyRadiusAtTime(5000, 5000)).toBeCloseTo(NEEDLE_FIELD_RADIUS);
    });

    it('breaks segments across inactive pauses instead of bridging them', () => {
        const entries: NeedleHistoryEntry[] = [];
        recordNeedleSample(entries, { timeMs: 0, active: true, cents: -15, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 16, active: true, cents: -14, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 32, active: false, cents: 0, confidence: 0.1 });
        recordNeedleSample(entries, { timeMs: 48, active: true, cents: 12, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 64, active: true, cents: 11, confidence: 0.9 });

        const segments = buildNeedleHistorySegments(entries, 64);

        expect(segments).toHaveLength(2);
        expect(segments[0]?.zone).toBe('far');
        expect(segments[1]?.zone).toBe('far');
        expect(segments[0]?.x2).toBeLessThan(NEEDLE_CX);
        expect(segments[1]?.x1).toBeGreaterThan(NEEDLE_CX);
    });

    it('breaks segments across suspension gaps longer than 180ms', () => {
        const entries: NeedleHistoryEntry[] = [];
        recordNeedleSample(entries, { timeMs: 0, active: true, cents: -5, confidence: 0.8 });
        recordNeedleSample(entries, { timeMs: 20, active: true, cents: -5, confidence: 0.8 });
        recordNeedleSample(entries, {
            timeMs: 20 + HISTORY_GAP_THRESHOLD_MS,
            active: true,
            cents: -5,
            confidence: 0.8,
        });
        recordNeedleSample(entries, {
            timeMs: 20 + HISTORY_GAP_THRESHOLD_MS + HISTORY_GAP_THRESHOLD_MS + 1,
            active: true,
            cents: 5,
            confidence: 0.8,
        });
        recordNeedleSample(entries, {
            timeMs: 20 + HISTORY_GAP_THRESHOLD_MS + HISTORY_GAP_THRESHOLD_MS + 17,
            active: true,
            cents: 5,
            confidence: 0.8,
        });

        const segments = buildNeedleHistorySegments(entries, 500);

        expect(segments).toHaveLength(3);
    });

    it('prunes samples older than 5 seconds and leading gaps', () => {
        const entries: NeedleHistoryEntry[] = [];
        recordNeedleSample(entries, { timeMs: 0, active: true, cents: 0, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 500, active: false, cents: 0, confidence: 0 });
        recordNeedleSample(entries, { timeMs: 4000, active: true, cents: 1, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 4016, active: true, cents: 1, confidence: 0.9 });

        pruneNeedleHistory(entries, 4000 + HISTORY_SPAN_MS - 100);
        expect(entries.length).toBe(2);
        expect('gap' in entries[0]!).toBe(false);
    });

    it('scales stroke width from confidence as 1 + 3.5 * confidence', () => {
        const entries: NeedleHistoryEntry[] = [];
        recordNeedleSample(entries, { timeMs: 0, active: true, cents: 0, confidence: 0 });
        recordNeedleSample(entries, { timeMs: 16, active: true, cents: 0, confidence: 0 });
        recordNeedleSample(entries, { timeMs: 32, active: false, cents: 0, confidence: 0 });
        recordNeedleSample(entries, { timeMs: 48, active: true, cents: 0, confidence: 1 });
        recordNeedleSample(entries, { timeMs: 64, active: true, cents: 0, confidence: 1 });

        const segments = buildNeedleHistorySegments(entries, 64);

        expect(segments[0]?.lineWidth).toBeCloseTo(1);
        expect(segments[1]?.lineWidth).toBeCloseTo(4.5);
    });

    it('classifies tight, usable, and far zones at ±2 and ±10 cents', () => {
        expect(classifyNeedleZone(-2)).toBe('tight');
        expect(classifyNeedleZone(0)).toBe('tight');
        expect(classifyNeedleZone(2)).toBe('tight');
        expect(classifyNeedleZone(-2.1)).toBe('usable');
        expect(classifyNeedleZone(10)).toBe('usable');
        expect(classifyNeedleZone(-10)).toBe('usable');
        expect(classifyNeedleZone(10.1)).toBe('far');
        expect(classifyNeedleZone(-25)).toBe('far');
    });

    it('maps polar coordinates across ±85 degrees and computes target Hz and signed cents', () => {
        const center = polarToDialPoint(0, NEEDLE_RIM_RADIUS);
        expect(center.x).toBeCloseTo(NEEDLE_CX);
        expect(center.y).toBeCloseTo(NEEDLE_CY - NEEDLE_RIM_RADIUS);

        const flat = polarToDialPoint(-50, NEEDLE_RIM_RADIUS);
        const sharp = polarToDialPoint(50, NEEDLE_RIM_RADIUS);
        expect(flat.x + sharp.x).toBeCloseTo(NEEDLE_CX * 2);
        expect(flat.y).toBeCloseTo(sharp.y);

        expect(computeTargetHz(440, 0)).toBeCloseTo(440);
        expect(computeTargetHz(440 * 2 ** (12 / 1200), 12)).toBeCloseTo(440);
        expect(formatSignedCents(0.8)).toBe('+0.8');
        expect(formatSignedCents(-5.6)).toBe('−5.6');
        expect(formatSignedCents(0)).toBe('+0.0');
    });
});
