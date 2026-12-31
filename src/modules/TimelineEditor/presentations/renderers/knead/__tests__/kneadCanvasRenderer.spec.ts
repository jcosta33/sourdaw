import { afterEach, describe, expect, it, vi } from 'vitest';

import { TRACK_COLOR_PRESETS } from '#/components/daw/colorPresets';
import { type NoteBlob } from '#/modules/Knead/stores';
import { contrastRatio, readThemeToken, type Theme, THEMES } from '#/styles/testing/themeTokens';
import { resetResolvedTokenCache } from '#/utils/UI/resolveToken';
import { parseCssColor } from '#/utils/UI/signalInk';

import { drawKneadCanvas, type KneadScene } from '../kneadCanvasRenderer';
import { buildKneadPalette, getKneadPalette, type KneadTokens, readKneadTokens } from '../kneadPalette';

const SANS_LIST = "'Made Up Sans', sans-serif";
const NOTE_COLOR = '#5a9673';

const makeBlob = (overrides: Partial<NoteBlob> = {}): NoteBlob => ({
    id: 'blob-1',
    startTime: 1,
    endTime: 2,
    pitchCenterCents: 6000,
    originalPitchCenterCents: 6000,
    pitchCurveCents: [],
    voicedConfidence: 0.9,
    driftPercent: 0,
    vibratoDepthPercent: 0,
    vibratoRateHz: 0,
    formantShiftCents: 0,
    gainDb: 0,
    muted: false,
    ...overrides,
});

const pitched = (cents: number, overrides: Partial<NoteBlob> = {}): NoteBlob =>
    makeBlob({ pitchCenterCents: cents, originalPitchCenterCents: cents, ...overrides });

// Rows of 24 scrolled so that middle C is centred at y = 150.
const makeScene = (blobs: NoteBlob[], scrollLeft = 0): KneadScene => ({
    view: {
        width: 800,
        height: 329,
        rowHeight: 24,
        scrollLeft,
        scrollTop: 1488,
        pixelsPerSecond: 300,
        window: { startSeconds: 0, endSeconds: 8 },
    },
    blobs,
    showsNotes: true,
    color: NOTE_COLOR,
    scale: { keyRoot: 0, scaleName: 'major' },
    beatAxis: null,
    devicePixelRatio: 1,
});

const textStyle = (style: CanvasRenderingContext2D['fillStyle']): string => {
    if (typeof style !== 'string') {
        throw new TypeError('expected a colour written as text');
    }
    return style;
};

const paint = (blobs: NoteBlob[], scrollLeft = 0, overrides: Partial<KneadScene> = {}) => {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
        throw new Error('expected the 2d canvas stub');
    }
    const boxes = vi.spyOn(ctx, 'roundRect');
    const texts = vi.spyOn(ctx, 'fillText');
    const dashes = vi.spyOn(ctx, 'setLineDash');
    const rects: { color: string; box: number[] }[] = [];
    vi.spyOn(ctx, 'fillRect').mockImplementation((x, y, width, height) => {
        rects.push({ color: textStyle(ctx.fillStyle), box: [x, y, width, height] });
    });
    const fills: string[] = [];
    vi.spyOn(ctx, 'fill').mockImplementation(() => {
        fills.push(textStyle(ctx.fillStyle));
    });
    const strokes: string[] = [];
    vi.spyOn(ctx, 'stroke').mockImplementation(() => {
        strokes.push(textStyle(ctx.strokeStyle));
    });

    // The canvas stub is one object, so its spies still hold the calls of an earlier paint.
    vi.clearAllMocks();
    drawKneadCanvas(canvas, ctx, { ...makeScene(blobs, scrollLeft), ...overrides });

    return {
        canvas,
        ctx,
        boxes,
        rects,
        fills,
        strokes,
        texts: () => texts.mock.calls.map(([text]) => text),
        textSpots: () => texts.mock.calls.map(([text, x]) => [text, x]),
        dashedCalls: () => dashes.mock.calls.filter(([dash]) => Array.from(dash).length > 0).length,
    };
};

describe('drawKneadCanvas', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        document.documentElement.style.removeProperty('--font-sans');
        resetResolvedTokenCache();
    });

    it('is as large as the visible area', () => {
        const { canvas } = paint([]);

        expect(canvas.width).toBe(800);
        expect(canvas.height).toBe(329);
        expect(canvas.style.width).toBe('800px');
    });

    it('puts each note on its own semitone row, whatever the other notes are', () => {
        const { boxes } = paint([pitched(6000), pitched(6100, { id: 'blob-2', startTime: 2, endTime: 2.5 })]);

        expect(boxes).toHaveBeenCalledWith(300.5, 142, 299, 16, 2);
        expect(boxes).toHaveBeenCalledWith(600.5, 118, 149, 16, 2);
    });

    it('shades the rows outside the scale', () => {
        const { rects } = paint([]);
        const shaded = getKneadPalette(NOTE_COLOR).tokens.rowShaded;
        const shadedTops = rects.filter((rect) => rect.color === shaded).map((rect) => rect.box[1]);

        // C#4 lies one row above middle C's, which runs from 138.
        expect(shadedTops).toContain(114);
        expect(shadedTops).not.toContain(138);
    });

    it('rules no beat line, above or in the strip, where a beat begins before the recording', () => {
        const sourceSecondsAt = (beat: number): number => beat * 0.5 - 0.1;
        const { rects } = paint([], 0, {
            view: { ...makeScene([]).view, window: { startSeconds: -0.1, endSeconds: 7.9 } },
            beatAxis: {
                fromBeat: 0,
                toBeat: 4,
                heardSourceSecondsAt: sourceSecondsAt,
                sourceSecondsAt,
                sourceDurationSeconds: 60,
                restartBeats: [],
            },
        });
        // 329 is the display's height and 47 the strip's; the ruler's own marks are shorter.
        const lineHeightsAt = (x: number): number[] =>
            rects
                .filter(({ box }) => box[0] === x && box[2] === 1 && (box[3] === 329 || box[3] === 47))
                .map(({ box }) => box[3]!);

        expect(lineHeightsAt(0)).toEqual([]);
        // The second beat begins inside the recording: its line, and the strip's part of it.
        expect(lineHeightsAt(150)).toEqual([329, 47]);
    });

    it('numbers a note only from 25 cents off', () => {
        expect(paint([pitched(6024)]).texts()).toEqual([]);
        expect(paint([pitched(6025)]).texts()).toEqual(['+25']);
        expect(paint([pitched(6033)]).texts()).toEqual(['+33']);
        expect(paint([pitched(6162)]).texts()).toEqual(['−38']);
    });

    it('leaves out a number that would touch the one before it', () => {
        // The stub measures every text as empty, so only the gap between numbers keeps them apart.
        const { texts } = paint([pitched(6033), pitched(6033, { id: 'blob-2' })]);

        expect(texts()).toEqual(['+33']);
    });

    it("stands a sharp note's strip bar on the zero line and hangs a flat one's under it", () => {
        // The strip starts at 282 and its zero line lies at 306.
        const barOf = (cents: number): number[] =>
            paint([pitched(cents)]).rects.find(({ box }) => box[1]! > 282 && box[2]! < 800)?.box ?? [];

        const [, sharpTop, , sharpHeight] = barOf(6033);
        expect(sharpTop! + sharpHeight!).toBeCloseTo(306);
        expect(sharpHeight).toBeGreaterThan(1);

        vi.restoreAllMocks();
        const [, flatTop, , flatHeight] = barOf(6162);
        expect(flatTop).toBe(307);
        expect(flatHeight).toBeGreaterThan(1);
    });

    it('paints every bar of the strip before the first number, so that no bar covers one', () => {
        // The second note begins inside the room the first one's number takes.
        const { ctx } = paint([
            pitched(6033, { startTime: 1, endTime: 1.008 }),
            pitched(6033, { id: 'blob-2', startTime: 1.01, endTime: 2 }),
        ]);
        const rects = vi.mocked(ctx.fillRect).mock;
        // The strip starts at 282; what is narrower than the display there is a note's bar, or a number's
        // ground, which is 12 high.
        const barOrders = rects.invocationCallOrder.filter((_order, index) => {
            const [, y, width, height] = rects.calls[index]!;
            return y > 282 && width < 800 && height !== 12;
        });
        const numberOrders = vi.mocked(ctx.fillText).mock.invocationCallOrder;

        expect(barOrders).toHaveLength(2);
        expect(Math.max(...barOrders)).toBeLessThan(Math.min(...numberOrders));
    });

    it("lays the lane's colour under a number that reaches over the bar beside it", () => {
        const stub = document.createElement('canvas').getContext('2d')!;
        vi.spyOn(stub, 'measureText').mockReturnValue({ ...stub.measureText(''), width: 24 });
        // The first note's middle is at 309, so its number runs from 297 to 321, past the second's start at 318.5.
        const { ctx, rects } = paint([
            pitched(5967, { startTime: 1, endTime: 1.06 }),
            pitched(6033, { id: 'blob-2', startTime: 1.06, endTime: 2 }),
        ]);
        const fillOrders = vi.mocked(ctx.fillRect).mock.invocationCallOrder;
        const textOrder = vi.mocked(ctx.fillText).mock.invocationCallOrder[0]!;
        // The number stands above the zero line at 306, on a baseline at 301.
        const underTheNumber = rects
            .map((rect, index) => ({ ...rect, order: fillOrders[index]! }))
            .filter(({ box, order }) => {
                const [x, y, width, height] = box;
                return order < textOrder && x! < 321 && x! + width! > 297 && y! < 301 && y! + height! > 293;
            });
        const last = underTheNumber.at(-1)!;
        const [x, y, width, height] = last.box;

        expect(last.color).toBe(getKneadPalette(NOTE_COLOR).tokens.lane);
        expect(x).toBeCloseTo(295);
        expect(width).toBeCloseTo(28);
        expect([y, height]).toEqual([291, 12]);
        // Both bars are down before it: the ground covers the second one where the number reaches it.
        const barOrders = fillOrders.filter((_order, index) => {
            const [, top, across, tall] = rects[index]!.box;
            return top! > 282 && across! < 800 && tall !== 12;
        });
        expect(barOrders).toHaveLength(2);
        expect(Math.max(...barOrders)).toBeLessThan(last.order);
    });

    it('fills a note more the further it stands from its target', () => {
        const palette = getKneadPalette(NOTE_COLOR);
        const bodyFillOf = (cents: number): string[] => paint([pitched(cents)]).fills;

        // Hollow up to 8 cents off, halfway at 27 and full at 46.
        expect(bodyFillOf(6008)).toEqual([palette.fill(0.1)]);
        vi.restoreAllMocks();
        expect(bodyFillOf(6027)).toEqual([palette.fill(0.55)]);
        vi.restoreAllMocks();
        expect(bodyFillOf(6046)).toEqual([palette.fill(1)]);
    });

    it('paints neither a note nor its bar outside the view', () => {
        const beside = paint([pitched(6033, { startTime: 5, endTime: 6 })]);
        expect(beside.boxes).not.toHaveBeenCalled();
        expect(beside.texts()).toEqual([]);
        expect(beside.rects.filter((rect) => rect.box[0] === 1500.5)).toEqual([]);

        expect(paint([pitched(9600)]).boxes).not.toHaveBeenCalled();
    });

    it('paints a note that only its least width keeps in view, counted from the window', () => {
        // Scrolled 2 px on: the note ends 1.4 px left of the view and is drawn 4 px wide from the window's start.
        const { boxes } = paint([pitched(6000, { startTime: -1, endTime: 0.002 })], 2);

        expect(boxes).toHaveBeenCalled();
    });

    it('leaves out the same numbers wherever the view is scrolled', () => {
        const near = [
            pitched(6033, { startTime: 1, endTime: 1.008 }),
            pitched(6033, { id: 'blob-2', startTime: 1.004, endTime: 1.012 }),
        ];

        expect(paint(near).texts()).toEqual(['+33']);
        // The first number is now off the left edge; it still keeps the second one out.
        expect(paint(near, 303).texts()).toEqual([]);

        // Wide enough to show at this scroll, the first number is still the one of the two that is painted.
        vi.restoreAllMocks();
        const ctx = document.createElement('canvas').getContext('2d')!;
        vi.spyOn(ctx, 'measureText').mockReturnValue({ ...ctx.measureText(''), width: 20 });
        expect(paint(near, 305).textSpots()).toEqual([['+33', -2.5]]);
    });

    it('marks the target pitch of a note that is far off', () => {
        const ink = getKneadPalette(NOTE_COLOR).tokens.ink;

        expect(paint([pitched(6033)]).rects).toContainEqual({ color: ink, box: [300.5, 150, 299, 1] });
    });

    it('sets the numbers in the app sans font', () => {
        document.documentElement.style.setProperty('--font-sans', SANS_LIST);
        resetResolvedTokenCache();

        expect(paint([pitched(6033)]).ctx.font).toBe(`500 11px ${SANS_LIST}`);
    });

    it('outlines a note quietly when the analysis is unsure of it', () => {
        const palette = getKneadPalette(NOTE_COLOR);

        const unsure = paint([pitched(6000, { voicedConfidence: 0.5 })]).strokes;
        expect(unsure).toContain(palette.quietEdge);
        expect(unsure).not.toContain(palette.edge);

        vi.restoreAllMocks();
        const sure = paint([pitched(6000, { voicedConfidence: 0.51 })]).strokes;
        expect(sure).toContain(palette.edge);
        expect(sure).not.toContain(palette.quietEdge);
    });

    it('leaves a dashed outline where a moved note was sung, on the rows and in the strip', () => {
        const moved = paint([makeBlob({ originalPitchCenterCents: 6000, pitchCenterCents: 6200 })]);

        expect(moved.dashedCalls()).toBe(2);
        expect(moved.boxes).toHaveBeenCalledWith(301, 142.5, 298, 15, 2);
    });

    it('draws no outline for a note that was not moved or has no sung pitch', () => {
        expect(paint([pitched(6200)]).dashedCalls()).toBe(0);
        vi.restoreAllMocks();

        expect(paint([makeBlob({ originalPitchCenterCents: Number.NaN })]).dashedCalls()).toBe(0);
    });
});

const hexOf = (color: string): string => {
    const parsed = parseCssColor(color);
    if (!parsed) {
        throw new Error(`unreadable colour ${color}`);
    }
    const channels = parsed.slice(0, 3).map((channel) =>
        Math.round(channel * 255)
            .toString(16)
            .padStart(2, '0')
    );
    return `#${channels.join('')}`;
};

const tokensOf = (theme: Theme): KneadTokens => ({
    ...readKneadTokens(),
    row: readThemeToken(theme, '--color-piano-roll-row'),
    rowShaded: readThemeToken(theme, '--color-piano-roll-row-shaded'),
    lane: readThemeToken(theme, '--color-piano-roll-lane'),
    ink: readThemeToken(theme, '--color-piano-roll-ink'),
    ruler: readThemeToken(theme, '--color-piano-roll-ruler'),
    noteInk: readThemeToken(theme, '--color-piano-roll-note-ink'),
    noteGround: readThemeToken(theme, '--color-piano-roll-note-ground'),
    softShare: readThemeToken(theme, '--knead-soft-share'),
    edgeShare: readThemeToken(theme, '--knead-note-edge-share'),
});

describe.each(THEMES)('Knead colours in the %s theme', (theme) => {
    const tokens = tokensOf(theme);

    it.each(TRACK_COLOR_PRESETS)('keeps the outline of a note of %s clear of its row', (color) => {
        const edge = hexOf(buildKneadPalette(color, tokens).edge);

        expect(contrastRatio(edge, tokens.row)).toBeGreaterThanOrEqual(3);
        expect(contrastRatio(edge, tokens.rowShaded)).toBeGreaterThanOrEqual(3);
    });

    it('keeps the numbers and the tip readable', () => {
        expect(contrastRatio(tokens.ink, tokens.lane)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tokens.ink, tokens.ruler)).toBeGreaterThanOrEqual(4.5);
    });
});
