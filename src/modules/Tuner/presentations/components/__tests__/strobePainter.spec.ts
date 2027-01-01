import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import {
    NEEDLE_CX,
    NEEDLE_CY,
    NEEDLE_HUB_RADIUS,
    NEEDLE_RIM_RADIUS,
    type NeedleHistoryEntry,
    recordNeedleSample,
} from '../needleHistoryModel';
import {
    advanceStrobePhase,
    buildStrobeRingBars,
    isStrobeLocked,
    paintStrobeCanvas,
    STROBE_DEFAULT_PHASE,
    STROBE_INSIDE_RADIUS,
    STROBE_RING_GAP,
    strobeVelocity,
    wrapStrobePhase,
} from '../strobePainter';

describe('strobePainter', () => {
    afterEach(() => {
        document.documentElement.style.removeProperty('--color-scoring-bar');
        document.documentElement.style.removeProperty('--color-scoring-lock');
        resetResolvedTokenCache();
        vi.restoreAllMocks();
    });

    it('computes signed sqrt velocity and returns zero when inactive, below 0.1 ct, or non-finite', () => {
        expect(strobeVelocity(12, false)).toBe(0);
        expect(strobeVelocity(0, true)).toBe(0);
        expect(strobeVelocity(0.09, true)).toBe(0);
        expect(strobeVelocity(-0.09, true)).toBe(0);
        expect(strobeVelocity(Number.NaN, true)).toBe(0);
        expect(strobeVelocity(Number.POSITIVE_INFINITY, true)).toBe(0);
        expect(strobeVelocity(4, true)).toBeCloseTo(0.3);
        expect(strobeVelocity(25, true)).toBeCloseTo(0.75);
        expect(strobeVelocity(-4, true)).toBeCloseTo(-0.3);
    });

    it('advances strobe phase strictly by elapsed clock time independent of frame rate', () => {
        let phase60 = STROBE_DEFAULT_PHASE;
        const step60 = 1000 / 60;
        for (let frame = 0; frame < 60; frame += 1) {
            phase60 = advanceStrobePhase(phase60, {
                cents: 9,
                active: true,
                dtMs: step60,
                reducedMotion: false,
            });
        }

        let phase120 = STROBE_DEFAULT_PHASE;
        const step120 = 1000 / 120;
        for (let frame = 0; frame < 120; frame += 1) {
            phase120 = advanceStrobePhase(phase120, {
                cents: 9,
                active: true,
                dtMs: step120,
                reducedMotion: false,
            });
        }

        const expected = wrapStrobePhase(STROBE_DEFAULT_PHASE + strobeVelocity(9, true));
        expect(phase60).toBeCloseTo(expected, 10);
        expect(phase120).toBeCloseTo(phase60, 10);
    });

    it('turns right when sharp, left when flat, stands still below 0.1 ct or in reduced motion, and wraps', () => {
        const sharp = advanceStrobePhase(0.2, { cents: 4, active: true, dtMs: 50, reducedMotion: false });
        expect(sharp).toBeGreaterThan(0.2);

        const flat = advanceStrobePhase(0.2, { cents: -4, active: true, dtMs: 50, reducedMotion: false });
        expect(flat).toBeLessThan(0.2);

        const still = advanceStrobePhase(0.2, { cents: 0.09, active: true, dtMs: 50, reducedMotion: false });
        expect(still).toBeCloseTo(0.2);

        const reduced = advanceStrobePhase(0.2, { cents: 25, active: true, dtMs: 50, reducedMotion: true });
        expect(reduced).toBeCloseTo(0.2);

        const wrappedUp = advanceStrobePhase(0.99, { cents: 25, active: true, dtMs: 50, reducedMotion: false });
        expect(wrappedUp).toBeGreaterThanOrEqual(0);
        expect(wrappedUp).toBeLessThan(1);

        const wrappedDown = advanceStrobePhase(0.01, { cents: -25, active: true, dtMs: 50, reducedMotion: false });
        expect(wrappedDown).toBeGreaterThanOrEqual(0);
        expect(wrappedDown).toBeLessThan(1);

        const clamped = advanceStrobePhase(0.2, { cents: 16, active: true, dtMs: 5000, reducedMotion: false });
        const maxStep = advanceStrobePhase(0.2, { cents: 16, active: true, dtMs: 100, reducedMotion: false });
        expect(clamped).toBeCloseTo(maxStep, 10);
        expect(wrapStrobePhase(Number.NaN)).toBe(STROBE_DEFAULT_PHASE);
    });

    it('locks only when active and strictly within 2 cents of center', () => {
        expect(isStrobeLocked(0, true)).toBe(true);
        expect(isStrobeLocked(1.99, true)).toBe(true);
        expect(isStrobeLocked(-1.99, true)).toBe(true);
        expect(isStrobeLocked(2, true)).toBe(false);
        expect(isStrobeLocked(-2, true)).toBe(false);
        expect(isStrobeLocked(15, true)).toBe(false);
        expect(isStrobeLocked(0, false)).toBe(false);
        expect(isStrobeLocked(Number.NaN, true)).toBe(false);
    });

    it('builds 3 concentric rings of 12, 24, and 48 bars with 6 px gaps and shifts right with phase', () => {
        const bars = buildStrobeRingBars(STROBE_DEFAULT_PHASE);
        const ring0 = bars.filter((bar) => bar.ringIndex === 0);
        const ring1 = bars.filter((bar) => bar.ringIndex === 1);
        const ring2 = bars.filter((bar) => bar.ringIndex === 2);

        expect(ring0).toHaveLength(12);
        expect(ring1).toHaveLength(24);
        expect(ring2).toHaveLength(48);

        expect(ring0[0]?.r0).toBeCloseTo(384);
        expect(ring1[0]!.r0 - ring0[0]!.r1).toBeCloseTo(STROBE_RING_GAP);
        expect(ring2[0]!.r0 - ring1[0]!.r1).toBeCloseTo(STROBE_RING_GAP);
        expect(ring2[0]?.r1).toBeCloseTo(NEEDLE_RIM_RADIUS - STROBE_RING_GAP);

        for (const bar of bars) {
            expect(bar.startDeg).toBeGreaterThanOrEqual(0);
            expect(bar.endDeg).toBeLessThanOrEqual(180);
            expect(bar.endDeg).toBeGreaterThan(bar.startDeg);
        }

        const shifted = buildStrobeRingBars(STROBE_DEFAULT_PHASE + 0.1);
        expect(shifted[0]!.startDeg).toBeGreaterThan(bars[0]!.startDeg);
        expect(shifted[0]!.endDeg).toBeGreaterThan(bars[0]!.endDeg);
    });

    it('paints inner history within [196, 372], switches lock/bar tokens, and omits bars when inactive', () => {
        document.documentElement.style.setProperty('--color-scoring-bar', '#625d57');
        document.documentElement.style.setProperty('--color-scoring-lock', '#83945c');
        resetResolvedTokenCache();

        const ctx = document.createElement('canvas').getContext('2d');
        if (!ctx) {
            throw new Error('Canvas test context unavailable');
        }
        const fillColors: Array<string | CanvasGradient | CanvasPattern> = [];
        const moveTo = vi.spyOn(ctx, 'moveTo');
        const lineTo = vi.spyOn(ctx, 'lineTo');
        const stroke = vi.spyOn(ctx, 'stroke');
        const arc = vi.spyOn(ctx, 'arc');
        const fill = vi.spyOn(ctx, 'fill').mockImplementation(() => {
            fillColors.push(ctx.fillStyle);
        });

        const entries: NeedleHistoryEntry[] = [];
        recordNeedleSample(entries, { timeMs: 900, active: true, cents: -5, confidence: 0.9 });
        recordNeedleSample(entries, { timeMs: 1000, active: true, cents: 0.5, confidence: 0.9 });

        paintStrobeCanvas(ctx, {
            entries,
            nowMs: 1000,
            cents: 0.5,
            active: true,
            phase: STROBE_DEFAULT_PHASE,
        });

        expect(stroke).toHaveBeenCalledTimes(1);
        const startPoint = moveTo.mock.calls[0]!;
        const endPoint = lineTo.mock.calls[0]!;
        const startRadius = Math.hypot(startPoint[0] - NEEDLE_CX, NEEDLE_CY - startPoint[1]);
        const endRadius = Math.hypot(endPoint[0] - NEEDLE_CX, NEEDLE_CY - endPoint[1]);
        expect(startRadius).toBeGreaterThanOrEqual(NEEDLE_HUB_RADIUS);
        expect(startRadius).toBeLessThanOrEqual(STROBE_INSIDE_RADIUS);
        expect(endRadius).toBeCloseTo(STROBE_INSIDE_RADIUS);
        expect(fill).toHaveBeenCalledTimes(84);
        expect(fillColors.every((color) => color === '#83945c')).toBe(true);

        fillColors.length = 0;
        fill.mockClear();
        arc.mockClear();
        paintStrobeCanvas(ctx, {
            entries,
            nowMs: 1000,
            cents: 8,
            active: true,
            phase: STROBE_DEFAULT_PHASE,
        });
        expect(fill).toHaveBeenCalledTimes(84);
        expect(fillColors.every((color) => color === '#625d57')).toBe(true);

        stroke.mockClear();
        fill.mockClear();
        arc.mockClear();
        paintStrobeCanvas(ctx, {
            entries,
            nowMs: 2000,
            cents: 8,
            active: false,
            phase: STROBE_DEFAULT_PHASE,
        });
        expect(stroke).toHaveBeenCalledTimes(1);
        expect(arc).not.toHaveBeenCalled();
        expect(fill).not.toHaveBeenCalled();
    });
});
