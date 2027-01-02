import { afterEach, describe, expect, it, vi } from 'vitest';

import { readThemeToken, type Theme } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';

import { drawNoteGrid, resolveSnapStepsPerBeat } from '../gridRenderer';

function createCanvasStub(): CanvasRenderingContext2D {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) {
        throw new TypeError('expected the 2d canvas stub');
    }
    return ctx;
}

afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.style.removeProperty('--color-piano-roll-row-shaded');
    document.documentElement.style.removeProperty('--color-piano-roll-line-snap');
    document.documentElement.style.removeProperty('--color-piano-roll-line-row');
    resetResolvedTokenCache();
});

describe('drawNoteGrid row shading', () => {
    function shadedPitches(scaleType: string, scaleRoot: number): number[] {
        document.documentElement.style.setProperty('--color-piano-roll-row-shaded', '#010203');
        resetResolvedTokenCache();
        const ctx = createCanvasStub();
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
            dpr: 1,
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

describe('resolveSnapStepsPerBeat', () => {
    it.each([
        ['1/16', 40, 0.25, 2],
        ['1/16', 48, 0.25, 4],
        ['1/16', 96, 0.25, 4],
        ['1/32', 40, 0.125, 2],
        ['1/32', 48, 0.125, 4],
        ['1/32', 96, 0.125, 8],
        ['1/16T', 40, 1 / 6, 3],
        ['1/16T', 48, 1 / 6, 3],
        ['1/16T', 96, 1 / 6, 6],
        ['1/8T', 30, 1 / 3, 1],
        ['off', 96, 0, 1],
    ])('keeps %s snap lines 12px apart at %ipx a beat', (_label, beatWidth, gridSnap, steps) => {
        expect(resolveSnapStepsPerBeat({ beatWidth, gridSnap })).toBe(steps);
    });
});

describe('drawNoteGrid row and snap lines', () => {
    type Line = { left: number; top: number; width: number; height: number };

    function rowAndSnapLines(input: { theme: Theme; dpr: number; beatWidth: number }): { snap: Line[]; row: Line[] } {
        const { theme, dpr, beatWidth } = input;
        const root = document.documentElement.style;
        const snapInk = readThemeToken(theme, '--color-piano-roll-line-snap');
        const rowInk = readThemeToken(theme, '--color-piano-roll-line-row');
        root.setProperty('--color-piano-roll-line-snap', snapInk);
        root.setProperty('--color-piano-roll-line-row', rowInk);
        resetResolvedTokenCache();
        const ctx = createCanvasStub();
        const snap: Line[] = [];
        const row: Line[] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((left, top, width, height) => {
            if (ctx.fillStyle === snapInk) {
                snap.push({ left, top, width, height });
            }
            if (ctx.fillStyle === rowInk) {
                row.push({ left, top, width, height });
            }
        });

        drawNoteGrid({
            ctx,
            visiblePitches: [61, 60],
            startPx: 0,
            widthPx: 40,
            beatWidth,
            gridSnap: 0.5,
            scaleType: 'chromatic',
            scaleRoot: 0,
            rowHeight: 16,
            dpr,
        });

        return { snap, row };
    }

    it.each([
        ['dark', 1, 1],
        ['dark', 2, 1],
        ['light', 1, 1],
        ['light', 2, 1],
    ] as const)('draws %s row and snap lines at %ix as %fpx wide', (theme, dpr, lineWidth) => {
        const { snap, row } = rowAndSnapLines({ theme, dpr, beatWidth: 40 });

        expect(snap[0]).toEqual({ left: 20, top: 0, width: lineWidth, height: 32 });
        // Each row line ends on its row's bottom edge.
        expect(row.map((line) => [line.top + line.height, line.height])).toEqual([
            [16, lineWidth],
            [32, lineWidth],
        ]);
    });

    it.each([
        [1, [21, 62]],
        [2, [20.5, 62]],
    ])('starts snap lines on a whole device pixel at %ix and 41.3px a beat', (dpr, lefts) => {
        const { snap } = rowAndSnapLines({ theme: 'light', dpr, beatWidth: 41.3 });

        expect(snap.map((line) => line.left)).toEqual(lefts);
    });
});

describe('drawNoteGrid time lines', () => {
    type Fill = { style: unknown; left: number; width: number };

    function gridFills(input: { beatWidth: number; gridSnap: number; dpr: number }): Fill[] {
        const root = document.documentElement.style;
        root.setProperty('--color-piano-roll-row-shaded', '#010203');
        root.setProperty('--color-piano-roll-line-snap', '#040506');
        resetResolvedTokenCache();
        const ctx = createCanvasStub();
        const fills: Fill[] = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((left, _top, width) => {
            fills.push({ style: ctx.fillStyle, left, width });
        });

        drawNoteGrid({
            ctx,
            visiblePitches: [61, 60],
            startPx: 0,
            widthPx: 80,
            scaleType: 'chromatic',
            scaleRoot: 0,
            rowHeight: 16,
            ...input,
        });

        return fills;
    }

    it('halves a 1/16 snap at 40px a beat, so its lines stay 20px apart', () => {
        const fills = gridFills({ beatWidth: 40, gridSnap: 0.25, dpr: 1 });

        const snapLefts = fills.filter((fill) => fill.style === '#040506').map((fill) => fill.left);
        expect(snapLefts).toContain(20);
        expect(snapLefts).not.toContain(10);
    });

    it('shades the rows before it draws a line down them', () => {
        const fills = gridFills({ beatWidth: 40, gridSnap: 1, dpr: 1 });

        const lastShading = fills.findLastIndex((fill) => fill.style === '#010203');
        const firstVerticalLine = fills.findIndex((fill) => fill.width === 1);
        expect(lastShading).toBeGreaterThanOrEqual(0);
        expect(firstVerticalLine).toBeGreaterThan(lastShading);
    });

    it('draws beat lines in whole device pixels at 1.75x', () => {
        const fills = gridFills({ beatWidth: 41.3, gridSnap: 1, dpr: 1.75 });

        // 41.3px is 72.275 device pixels, and a CSS pixel rounds to 2 of them.
        const beatLine = fills.find((fill) => fill.left === 72 / 1.75);
        expect(beatLine?.width).toBe(2 / 1.75);
    });

    it('aligns beat, bar, and snap lines to the song grid when gridOriginBeat is 5.37 without drawing at negative x', () => {
        const root = document.documentElement.style;
        root.setProperty('--color-piano-roll-line-bar', '#111111');
        root.setProperty('--color-piano-roll-line-beat', '#222222');
        root.setProperty('--color-piano-roll-line-snap', '#333333');
        resetResolvedTokenCache();
        const ctx = createCanvasStub();
        const lines: Array<{ style: unknown; left: number }> = [];
        vi.spyOn(ctx, 'fillRect').mockImplementation((left, _top, width, height) => {
            if (width === 1 && height === 32) {
                lines.push({ style: ctx.fillStyle, left });
            }
        });

        drawNoteGrid({
            ctx,
            visiblePitches: [61, 60],
            startPx: 0,
            widthPx: 160,
            beatWidth: 48,
            gridSnap: 0.25,
            scaleType: 'chromatic',
            scaleRoot: 0,
            rowHeight: 16,
            dpr: 1,
            gridOriginBeat: 5.37,
        });

        const beatLefts = lines.filter((line) => line.style === '#222222').map((line) => line.left);
        const barLefts = lines.filter((line) => line.style === '#111111').map((line) => line.left);
        const snapLefts = lines.filter((line) => line.style === '#333333').map((line) => line.left);

        // Song beat 6 lands at clipBeat 0.63 (30.24px -> 30px); song beat 8 (bar) lands at clipBeat 2.63 (126.24px -> 126px).
        expect(beatLefts).toContain(30);
        expect(barLefts).toContain(126);
        // Song beat 5's visible 1/16 snap steps in (0, 0.63): 5.5 (6.24 -> 6) and 5.75 (18.24 -> 18).
        expect(snapLefts).toContain(6);
        expect(snapLefts).toContain(18);
        for (const line of lines) {
            expect(line.left).toBeGreaterThanOrEqual(0);
        }
    });
});
