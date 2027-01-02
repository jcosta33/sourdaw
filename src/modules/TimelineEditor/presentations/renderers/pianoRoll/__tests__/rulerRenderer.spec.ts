import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawBeatRuler } from '../rulerRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

function createCanvasStub(): CanvasRenderingContext2D {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    return ctx;
}

afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty('--font-sans');
    resetResolvedTokenCache();
});

describe('drawBeatRuler', () => {
    it('labels bars in the app sans font at its size weight, never bold', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = createCanvasStub();

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 20, dpr: 1 });

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });

    it.each([
        { dpr: 1, height: 18, lineWidth: 1, tickTop: 13, barLeft: 165 },
        // 18px is 22.5 device pixels, so the canvas holds 23 of them.
        { dpr: 1.25, height: 18.4, lineWidth: 0.8, tickTop: 13.4, barLeft: 164.8 },
    ])('draws bar lines and beat ticks on whole device pixels at $dpr x', (at) => {
        const ctx = createCanvasStub();
        const fillRect = vi.spyOn(ctx, 'fillRect');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 41.2, dpr: at.dpr });

        // Beat 4 is the second bar line, at 164.8px.
        expect(fillRect).toHaveBeenCalledWith(0, 0, 200, at.height);
        expect(fillRect).toHaveBeenCalledWith(at.barLeft, 0, at.lineWidth, at.height);
        expect(fillRect).toHaveBeenCalledWith(expect.any(Number), expect.closeTo(at.tickTop), at.lineWidth, 5);
    });

    it('numbers bars only until a beat is 48px wide, then beats too', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 188, beatWidth: 47, dpr: 1 });
        const narrowLabels = fillText.mock.calls.map(([text]) => text);
        fillText.mockClear();
        drawBeatRuler({ ctx, startPx: 0, widthPx: 192, beatWidth: 48, dpr: 1 });
        const wideLabels = fillText.mock.calls.map(([text]) => text);

        expect(narrowLabels).toEqual(['1', '2']);
        expect(wideLabels).toEqual(['1', '1.2', '1.3', '1.4', '2']);
    });

    it('keeps the bar number that reaches into the view from the left of it', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 90, widthPx: 100, beatWidth: 20, dpr: 1 });

        expect(fillText).toHaveBeenCalledWith('2', 84, 13);
    });

    it('does not emit bar 0 or negative-beat ticks for originBeat 0 with negative startPx', () => {
        const ctx = createCanvasStub();
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: -80, widthPx: 200, beatWidth: 40, dpr: 1 });

        expect(fillText.mock.calls).toEqual([['1', 4, 13]]);
        expect(fillRect.mock.calls.length).toBeGreaterThan(1);
        for (const [x] of fillRect.mock.calls.slice(1)) {
            expect(x).toBeGreaterThanOrEqual(0);
        }
    });

    it('draws only the background for originBeat 0 with an entirely negative slice', () => {
        const ctx = createCanvasStub();
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: -200, widthPx: 80, beatWidth: 40, dpr: 1 });

        expect(fillText).not.toHaveBeenCalled();
        expect(fillRect.mock.calls).toEqual([[-200, 0, 80, 18]]);
    });

    it('preserves bar 0 and floors bar -1 for whole-bar negative originBeat with negative startPx', () => {
        const ctx = createCanvasStub();
        const fillRect = vi.spyOn(ctx, 'fillRect');
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: -80, widthPx: 240, beatWidth: 40, dpr: 1, originBeat: -4 });

        expect(fillText.mock.calls).toEqual([
            ['0', 4, 13],
            ['1', 164, 13],
        ]);
        expect(fillRect.mock.calls.length).toBeGreaterThan(1);
        for (const [x] of fillRect.mock.calls.slice(1)) {
            expect(x).toBeGreaterThanOrEqual(0);
        }
    });

    it('keeps integer bar-aligned beats starting at bar 0 for fractional negative originBeat', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 40, dpr: 1, originBeat: -2.5 });

        expect(fillText.mock.calls).toEqual([
            ['0', -56, 13],
            ['1', 104, 13],
        ]);
    });

    it('labels song beats and bars at clip coordinates when gridOriginBeat is 5.37', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 48, dpr: 1, gridOriginBeat: 5.37 });

        // Song beat 6 (clipBeat 0.63 -> 30.24px -> 30px) is bar 2 beat 3 ('2.3').
        // Song beat 8 (clipBeat 2.63 -> 126.24px -> 126px) is bar 3 ('3').
        expect(fillText).toHaveBeenCalledWith('2.3', 34, 13);
        expect(fillText).toHaveBeenCalledWith('3', 130, 13);
    });

    it('labels scrolled slices accurately when gridOriginBeat is 5.37', () => {
        const ctx = createCanvasStub();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 96, widthPx: 200, beatWidth: 48, dpr: 1, gridOriginBeat: 5.37 });

        expect(fillText).toHaveBeenCalledWith('3', 130, 13);
        expect(fillText).toHaveBeenCalledWith('3.2', 178, 13);
        expect(fillText).toHaveBeenCalledWith('3.3', 226, 13);
        expect(fillText).toHaveBeenCalledWith('3.4', 274, 13);
    });
});
