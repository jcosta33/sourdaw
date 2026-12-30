import { afterEach, describe, expect, it, vi } from 'vitest';

import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawBeatRuler, drawNoteGrid } from '../gridRenderer';

const SANS_LIST = "'Made Up Sans', sans-serif";

function createContext(): CanvasRenderingContext2D {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    return ctx;
}

afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty('--font-sans');
    document.documentElement.style.removeProperty('--color-piano-roll-row-shaded');
    resetResolvedTokenCache();
});

describe('drawBeatRuler', () => {
    it('labels bars in the app sans font at its size weight, never bold', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();
        const ctx = createContext();

        drawBeatRuler({ ctx, startPx: 0, widthPx: 200, beatWidth: 20 });

        expect(ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });

    it('numbers bars only until a beat is 48px wide, then beats too', () => {
        const ctx = createContext();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 0, widthPx: 188, beatWidth: 47 });
        const narrowLabels = fillText.mock.calls.map(([text]) => text);
        fillText.mockClear();
        drawBeatRuler({ ctx, startPx: 0, widthPx: 192, beatWidth: 48 });
        const wideLabels = fillText.mock.calls.map(([text]) => text);

        expect(narrowLabels).toEqual(['1', '2']);
        expect(wideLabels).toEqual(['1', '1.2', '1.3', '1.4', '2']);
    });

    it('keeps the bar number that reaches into the view from the left of it', () => {
        const ctx = createContext();
        const fillText = vi.spyOn(ctx, 'fillText');

        drawBeatRuler({ ctx, startPx: 90, widthPx: 100, beatWidth: 20 });

        expect(fillText).toHaveBeenCalledWith('2', 84, 13);
    });
});

describe('drawNoteGrid row shading', () => {
    function shadedPitches(scaleType: string, scaleRoot: number): number[] {
        document.documentElement.style.setProperty('--color-piano-roll-row-shaded', '#010203');
        resetResolvedTokenCache();
        const ctx = createContext();
        const shadedTops: number[] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((_x, y, _width, height) => {
            if (ctx.fillStyle === '#010203' && height === 16) {
                shadedTops.push(y);
            }
        });
        // One octave from B down to C.
        const visiblePitches = [71, 70, 69, 68, 67, 66, 65, 64, 63, 62, 61, 60];

        drawNoteGrid({
            ctx,
            visiblePitches,
            startPx: 0,
            widthPx: 100,
            beatWidth: 40,
            gridSnap: 1,
            scaleType,
            scaleRoot,
            rowHeight: 16,
        });

        return shadedTops.map((top) => 71 - top / 16);
    }

    it('shades the rows outside a narrower scale, and not the black keys inside it', () => {
        // D major holds C sharp and F sharp and leaves out C and F.
        expect(shadedPitches('major', 2)).toEqual([70, 68, 65, 63, 60]);
    });

    it('shades the black keys rows when the scale has all twelve pitches', () => {
        expect(shadedPitches('chromatic', 2)).toEqual([70, 68, 66, 63, 61]);
    });
});
