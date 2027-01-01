import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clampRgba, parseCssColor, type Rgba } from '#/utils/UI/signalInk';

import {
    applyShippedTheme,
    applyTimelineTestTokens,
    removeShippedTheme,
    removeTimelineTestTokens,
} from '../../../__tests__/timelineThemeTokens';
import { TRACK_COLOR_PALETTE } from '../../../models/ColorPalette';
import {
    type ClipRenderModel,
    type TimelineRenderModel,
    type TrackRenderModel,
} from '../../../models/TimelineRenderModel';
import { clipColor, clipFade, clipInkVariant, CONTENT_SHARE_BEHIND_TAKE_NAME } from '../clipAppearance';
import { type ClipCanvas, type ClipRow } from '../clipDrawingTypes';
import { CLIP_LABEL_INSET_CSS_PX } from '../clipLabel';
import { createCanvasRenderer } from '../createCanvasRenderer';
import { getPlayheadShape } from '../playheadShape';
import { readTimelinePalette } from '../timelinePalette';
import { type ClipStacking, COMP_REGION_ALPHA, drawnClipRight } from '../timelineRows';

type DrawClipMock = (canvas: ClipCanvas, clip: ClipRenderModel, row: ClipRow, stacking?: ClipStacking) => void;

type TransportSnapshot = { isLooping: boolean; loopStart: number; loopEnd: number };
type TakeLaneTake = {
    id: string;
    clipId?: string;
    name: string;
    startBeat: number;
    endBeat: number;
    selected: boolean;
};
type TakeLaneRegion = { startBeat: number; endBeat: number; takeId: string };
type TakeLaneSnapshot = { lanes: { trackId: string; takes: TakeLaneTake[]; activeCompRegions: TakeLaneRegion[] }[] };

const mocks = vi.hoisted(() => ({
    drawClip: vi.fn<DrawClipMock>(),
    transport: null as TransportSnapshot | null,
    timeSignatureChanges: [] as { beat: number; numerator: number }[],
}));

// Explicit return type (not `as`) so `lanes: []` widens for later test reassignments.
const takeLaneMock = vi.hoisted((): { takeLanes: TakeLaneSnapshot } => ({
    takeLanes: { lanes: [] },
}));

vi.mock('../clipDrawing', () => ({ drawClip: mocks.drawClip }));

// Counted, and otherwise itself.
vi.mock('../timelinePalette', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../timelinePalette')>();
    return { ...actual, readTimelinePalette: vi.fn(actual.readTimelinePalette) };
});

vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    get transportStore() {
        return { value: mocks.transport };
    },
    get timeSignatureMapStore() {
        return { value: { changes: mocks.timeSignatureChanges } };
    },
}));

vi.mock('../../../stores/takeLaneStore', () => ({
    get takeLaneStore() {
        return { value: takeLaneMock.takeLanes };
    },
}));

type FillRectEntry = { fillStyle: string; x: number; y: number; w: number; h: number };
type FillTextEntry = { fillStyle: string; text: string; x: number; y: number };
type PathCommand = [command: 'moveTo' | 'lineTo', x: number, y: number];
type StrokePath = { color: string; commands: PathCommand[] };

/** The CSS ink of a flat paint. A gradient or pattern fails the test. */
const cssInk = (ink: unknown): string => {
    if (typeof ink !== 'string') {
        throw new TypeError(`expected a CSS ink, got ${typeof ink}`);
    }
    return ink;
};

function createMockCtx() {
    const fillRectLog: FillRectEntry[] = [];
    const fillTextLog: FillTextEntry[] = [];
    const strokeLog: string[] = [];
    const strokePaths: StrokePath[] = [];
    let commands: PathCommand[] = [];
    let currentFillStyle = '';
    let currentStrokeStyle = '';

    const ctx = {
        lineWidth: 1,
        globalAlpha: 1,
        font: '',
        get fillStyle(): string {
            return currentFillStyle;
        },
        set fillStyle(value: string) {
            currentFillStyle = value;
        },
        get strokeStyle(): string {
            return currentStrokeStyle;
        },
        set strokeStyle(value: string) {
            currentStrokeStyle = value;
        },
        clearRect: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        scale: vi.fn(),
        beginPath: vi.fn(() => {
            commands = [];
        }),
        closePath: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        translate: vi.fn(),
        moveTo: vi.fn((x: number, y: number) => {
            commands.push(['moveTo', x, y]);
        }),
        lineTo: vi.fn((x: number, y: number) => {
            commands.push(['lineTo', x, y]);
        }),
        stroke: vi.fn(() => {
            strokeLog.push(currentStrokeStyle);
            strokePaths.push({ color: currentStrokeStyle, commands: [...commands] });
        }),
        fill: vi.fn(),
        fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
            fillRectLog.push({ fillStyle: currentFillStyle, x, y, w, h });
        }),
        strokeRect: vi.fn(),
        fillText: vi.fn((text: string, x: number, y: number) => {
            fillTextLog.push({ fillStyle: currentFillStyle, text, x, y });
        }),
        measureText: vi.fn(() => ({ width: 10 })),
        setLineDash: vi.fn(),
    };

    return { ctx: ctx as unknown as CanvasRenderingContext2D, fillRectLog, fillTextLog, strokeLog, strokePaths };
}

function createTestModel(overrides: Partial<TimelineRenderModel> = {}): TimelineRenderModel {
    return {
        dataDirty: false,
        tracks: [],
        selectedTrackId: null,
        selectedClipId: null,
        selectedClipIds: [],
        playheadPosition: 0,
        viewportStartBeat: 0,
        viewportEndBeat: 16,
        beatsPerPixel: 1 / 20,
        pixelsPerBeat: 20,
        trackHeight: 40,
        scrollY: 0,
        tempo: 120,
        timeSignatureNumerator: 4,
        timeSignatureDenominator: 4,
        ...overrides,
    };
}

function createTestTrack(
    overrides: Partial<TrackRenderModel> & Pick<TrackRenderModel, 'id' | 'index'>
): TrackRenderModel {
    return {
        name: 'Track',
        kind: 'audio',
        color: '#336699',
        muted: false,
        soloed: false,
        height: 40,
        clips: [],
        automationMode: 'read',
        ...overrides,
    };
}

function createTestClip(overrides: Partial<ClipRenderModel> & Pick<ClipRenderModel, 'id'>): ClipRenderModel {
    return {
        startBeat: 0,
        endBeat: 4,
        name: 'Clip',
        color: '#000',
        type: 'audio',
        muted: false,
        midiNotes: [],
        fadeInBeats: 0,
        fadeOutBeats: 0,
        ...overrides,
    };
}

let ctx: CanvasRenderingContext2D;
let fillRectLog: FillRectEntry[];
let fillTextLog: FillTextEntry[];
let strokeLog: string[];
let strokePaths: StrokePath[];
let canvas: HTMLCanvasElement;

describe('createCanvasRenderer', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.transport = null;
        mocks.timeSignatureChanges = [];
        applyTimelineTestTokens();
        takeLaneMock.takeLanes = { lanes: [] };
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });

        const mock = createMockCtx();
        ctx = mock.ctx;
        fillRectLog = mock.fillRectLog;
        fillTextLog = mock.fillTextLog;
        strokeLog = mock.strokeLog;
        strokePaths = mock.strokePaths;

        canvas = document.createElement('canvas');
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (contextId: string) {
            if (contextId === '2d') {
                return ctx;
            }
            return null;
        } as typeof HTMLCanvasElement.prototype.getContext);
    });

    afterEach(() => {
        removeShippedTheme();
        removeTimelineTestTokens();
        vi.restoreAllMocks();
    });

    it('reports a canvas2d backend, and resize/render scale to the current devicePixelRatio', () => {
        const renderer = createCanvasRenderer(canvas);
        expect(renderer.backend).toBe('canvas2d');
        expect(() => renderer.dispose()).not.toThrow();

        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        renderer.resize(400, 300);
        expect(canvas.width).toBe(800);
        expect(canvas.height).toBe(600);
        expect(canvas.style.width).toBe('400px');
        expect(canvas.style.height).toBe('300px');

        renderer.render(createTestModel());
        expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 800, 600);
        expect(ctx.scale).toHaveBeenCalledWith(2, 2);
        expect(ctx.save).toHaveBeenCalledTimes(2);
        expect(ctx.restore).toHaveBeenCalledTimes(2);
    });

    it('draws the playhead at the viewport-derived pixel position in its own ink, after everything else', () => {
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        renderer.render(createTestModel({ playheadPosition: 10, viewportStartBeat: 2, scrollY: 30 }));

        // x = (10 - 2) * 20 = 160, in screen space whatever the scroll.
        const { playhead } = readTimelinePalette();
        expect(fillRectLog.at(-1)).toEqual({ fillStyle: playhead.css, x: 160, y: 0, w: 1, h: 200 });
        // The line only: no head is drawn over the lanes.
        expect(ctx.moveTo).not.toHaveBeenCalled();
        expect(ctx.fill).not.toHaveBeenCalled();
    });

    it.each([1, 2])('lays the glow columns beside the playhead line, under it, at %d device px to one', (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        const columns: { x: number; width: number; alpha: number }[] = [];
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { playheadGlow } = readTimelinePalette();
        vi.mocked(ctx.fillRect).mockImplementation((x, y, width, height) => {
            if (ctx.fillStyle === playheadGlow.css && y === 0 && height === 200) {
                columns.push({ x: x * dpr, width: width * dpr, alpha: ctx.globalAlpha });
            }
            fillRectLog.push({ fillStyle: cssInk(ctx.fillStyle), x, y, w: width, h: height });
        });

        renderer.render(createTestModel({ playheadPosition: 10, viewportStartBeat: 2 }));

        const { thickness, glow } = getPlayheadShape(dpr);
        const left = 160 * dpr;
        expect(columns).toEqual(
            glow.flatMap((alpha, column) => [
                { x: left - column - 1, width: 1, alpha },
                { x: left + thickness + column, width: 1, alpha },
            ])
        );
        expect(fillRectLog.at(-1)!.fillStyle).toBe(readTimelinePalette().playhead.css);
        expect(ctx.globalAlpha).toBe(1);
    });

    it('draws bar lines in the stronger grid ink and beat lines in the quieter one', () => {
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        renderer.render(createTestModel({ playheadPosition: 999 }));

        const { gridBar, gridBeat } = readTimelinePalette();
        const linesIn = (ink: string) => fillRectLog.filter((entry) => entry.fillStyle === ink).map(({ x }) => x);
        expect(linesIn(gridBar.css)).toEqual([0, 80, 160, 240, 320, 400]);
        expect(linesIn(gridBeat.css).slice(0, 3)).toEqual([20, 40, 60]);
    });

    it.each([1.25, 1.5, 2])('draws grid lines as thick and as placed as WebGPU does at ratio %d', (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ playheadPosition: 999, viewportStartBeat: 0.3 }));

        const { gridBeat } = readTimelinePalette();
        const lines = fillRectLog.filter((entry) => entry.fillStyle === gridBeat.css);
        expect(lines.length).toBeGreaterThan(0);
        for (const { x, w } of lines) {
            expect(x * dpr).toBeCloseTo(Math.round(x * dpr), 6);
            expect(w * dpr).toBeCloseTo(Math.round(dpr), 6);
        }
        // The device px WebGPU places beats 1 to 3 on: 20 px a beat from beat 0.3, to the nearest.
        const nearest = new Map([
            [1.25, [18, 43, 68]],
            [1.5, [21, 51, 81]],
            [2, [28, 68, 108]],
        ]);
        expect(lines.slice(0, 3).map(({ x }) => Math.round(x * dpr))).toEqual(nearest.get(dpr));
    });

    it('draws variation lane names over the grid', () => {
        const track = createTestTrack({ id: 't0', index: 0, variationLanes: [{ id: 'a', name: 'Alt', clips: [] }] });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { gridBar, gridBeat } = readTimelinePalette();
        const order: string[] = [];
        vi.mocked(ctx.fillRect).mockImplementation(() => {
            if (ctx.fillStyle === gridBar.css || ctx.fillStyle === gridBeat.css) {
                order.push('grid');
            }
        });
        vi.mocked(ctx.fillText).mockImplementation((text) => {
            order.push(text);
        });

        renderer.render(createTestModel({ tracks: [track], playheadPosition: 999 }));

        expect(order).toContain('grid');
        expect(order.lastIndexOf('grid')).toBeLessThan(order.indexOf('Alt'));
    });

    it('draws nothing in the canvas for the loop range of a looping project', () => {
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        mocks.transport = { isLooping: false, loopStart: 4, loopEnd: 8 };
        renderer.render(createTestModel({ playheadPosition: 10 }));
        const notLooping = fillRectLog.splice(0);

        mocks.transport = { isLooping: true, loopStart: 4, loopEnd: 8 };
        renderer.render(createTestModel({ playheadPosition: 10 }));

        expect(fillRectLog).toEqual(notLooping);
        expect(ctx.setLineDash).not.toHaveBeenCalled();
        expect(ctx.stroke).not.toHaveBeenCalled();
    });

    it('draws a selected row as any other, with its ground and its row line and no more', () => {
        const tracks = [
            createTestTrack({ id: 't0', index: 0, height: 40 }),
            createTestTrack({ id: 't1', index: 1, height: 40 }),
        ];
        const alphas: number[] = [];
        vi.mocked(ctx.fillRect).mockImplementation((x, y, w, h) => {
            fillRectLog.push({ fillStyle: cssInk(ctx.fillStyle), x, y, w, h });
            alphas.push(ctx.globalAlpha);
        });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        renderer.render(createTestModel({ tracks, selectedTrackId: 't0', playheadPosition: 999 }));

        const { lane, rowLine, textTertiary } = readTimelinePalette();
        const linesIn = (ink: string) =>
            fillRectLog.flatMap((entry, index) =>
                entry.fillStyle === ink && entry.w === 400 ? [[entry.y, entry.h, alphas[index]]] : []
            );
        expect(linesIn(textTertiary.css)).toEqual([]);
        expect(linesIn(rowLine.css)).toEqual([
            [39, 1, 1],
            [79, 1, 1],
        ]);
        const fills = fillRectLog.filter((entry) => entry.w === 400 && entry.y === 0 && entry.h === 40);
        expect(fills.map((entry) => entry.fillStyle)).toEqual([lane.css]);
    });

    it('draws a folder row at its model height as empty folder ink, also when selected', () => {
        const tracks = [
            createTestTrack({ id: 't0', index: 0, height: 40 }),
            createTestTrack({ id: 't1', index: 1, height: 40 }),
            createTestTrack({ id: 'f0', index: 2, kind: 'folder', name: 'Drums Bus', height: 60 }),
        ];
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        renderer.render(createTestModel({ tracks, selectedTrackId: 'f0', playheadPosition: 999 }));

        const { folderLane } = readTimelinePalette();
        const folderFills = fillRectLog.filter((entry) => entry.w === 400 && entry.y === 80 && entry.h === 60);
        expect(folderFills.map((entry) => entry.fillStyle)).toEqual([folderLane.css]);
        expect(fillTextLog.filter((entry) => /drums bus/iu.test(entry.text))).toEqual([]);
    });

    it('hands each clip its place among the overlapping clips of its row', () => {
        const clips = [
            createTestClip({ id: 'under', startBeat: 0, endBeat: 5 }),
            createTestClip({ id: 'over', startBeat: 4, endBeat: 8 }),
        ];
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't0', index: 0, clips })] }));

        const places = mocks.drawClip.mock.calls.map((call) => call[3]);
        expect(places).toMatchObject([
            { covers: [], endCovered: true },
            { covers: [{ startBeat: 4, endBeat: 5 }], endCovered: false },
        ]);
    });

    it('hands each clip the ground of its row, which its cuts are drawn in', () => {
        const clip = createTestClip({ id: 'main' });
        const folder = createTestTrack({ id: 'f', index: 0, kind: 'folder', clips: [clip] });
        const track = createTestTrack({
            id: 't',
            index: 1,
            clips: [createTestClip({ id: 'plain' })],
            variationLanes: [{ id: 'v', name: 'V', clips: [createTestClip({ id: 'varied' })] }],
        });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [folder, track] }));

        expect(mocks.drawClip.mock.calls.map((call) => [call[1].id, call[2].ground])).toEqual([
            ['main', 'folderLane'],
            ['plain', 'lane'],
            ['varied', 'folderRow'],
        ]);
    });

    it('draws a clip that lies on a folder row', () => {
        const clip = createTestClip({ id: 'on-folder', startBeat: 2, endBeat: 6 });
        const folder = createTestTrack({ id: 'f0', index: 0, kind: 'folder', clips: [clip] });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [folder] }));

        expect(mocks.drawClip.mock.calls.map((call) => call[1].id)).toEqual(['on-folder']);
    });

    it('writes take names over the comp tint', () => {
        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't0',
                    takes: [{ id: 'take1', name: 'Take 1', startBeat: 0, endBeat: 4, selected: false }],
                    activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: 'take1' }],
                },
            ],
        };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { comp } = readTimelinePalette();
        const order: string[] = [];
        vi.mocked(ctx.fillRect).mockImplementation(() => {
            if (ctx.fillStyle === comp.css) {
                order.push('tint');
            }
        });
        vi.mocked(ctx.fillText).mockImplementation((text) => {
            order.push(text);
        });

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't0', index: 0, height: 80 })] }));

        expect(order.filter((entry) => entry === 'tint' || entry === 'Take 1')).toEqual(['tint', 'Take 1']);
    });

    it('draws a dragged clip after the clip it lies on, covering it', () => {
        const dragged = createTestClip({ id: 'dragged', startBeat: 2, endBeat: 6 });
        const under = createTestClip({ id: 'under', startBeat: 0, endBeat: 5 });
        const track = createTestTrack({ id: 't0', index: 0, clips: [dragged, under] });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [{ ...track, drawnClips: [under, dragged] }] }));

        expect(mocks.drawClip.mock.calls.map((call) => call[1].id)).toEqual(['under', 'dragged']);
        expect(mocks.drawClip.mock.calls[1]![3]).toMatchObject({ covers: [{ startBeat: 2, endBeat: 5 }] });
    });

    it('culls off-screen clips from drawClip, and draws/highlights take rows only for a matching lane', () => {
        const offscreenClip = createTestClip({ id: 'off', startBeat: -20, endBeat: -16 });
        const onscreenClip = createTestClip({ id: 'on', startBeat: 2, endBeat: 6 });
        const tracks = [createTestTrack({ id: 't0', index: 0, clips: [offscreenClip, onscreenClip] })];
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const model = createTestModel({ tracks, pixelsPerBeat: 20 });
        renderer.render(model);

        expect(mocks.drawClip).toHaveBeenCalledTimes(1);
        expect(mocks.drawClip).toHaveBeenCalledWith(
            expect.objectContaining({ ctx, model }),
            onscreenClip,
            { trackY: 0, trackHeight: 40, trackMuted: false, ground: 'lane' },
            undefined
        );
        const { comp } = readTimelinePalette();
        expect(fillRectLog.some((entry) => entry.fillStyle === comp.css)).toBe(false);

        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't0',
                    takes: [{ id: 'take1', name: 'Take 1', startBeat: 0, endBeat: 4, selected: false }],
                    activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: 'take1' }],
                },
            ],
        };
        renderer.render(model);
        expect(fillTextLog.some((entry) => entry.text === 'Take 1')).toBe(true);
        const highlight = fillRectLog.find((entry) => entry.fillStyle === comp.css);
        expect(highlight).toEqual(expect.objectContaining({ x: 0, w: 40 }));
    });

    describe.each([25, 40, 80])('takes on a %d px lane', (height) => {
        it.each([1, 3, 12])('keeps all %d inside the lane, and names them only where a name fits', (count) => {
            const takes = Array.from({ length: count }, (_unused, index) => ({
                id: `take-${index}`,
                name: `Take ${index}`,
                startBeat: 0,
                endBeat: 4,
                selected: false,
            }));
            takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes, activeCompRegions: [] }] };
            const tracks = [createTestTrack({ id: 't0', index: 0 }), createTestTrack({ id: 't1', index: 1, height })];
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            // A border covers half its line width past the path it strokes.
            const boxes: { top: number; bottom: number }[] = [];
            vi.mocked(ctx.strokeRect).mockImplementation((_x, y, _w, h) => {
                boxes.push({ top: y - ctx.lineWidth / 2, bottom: y + h + ctx.lineWidth / 2 });
            });

            renderer.render(createTestModel({ tracks }));

            expect(boxes).toHaveLength(count);
            // The lane under test starts below a 40 px track.
            expect(Math.min(...boxes.map((box) => box.top))).toBeGreaterThanOrEqual(40);
            expect(Math.max(...boxes.map((box) => box.bottom))).toBeLessThanOrEqual(40 + height);
            expect(boxes.every((box) => box.bottom > box.top)).toBe(true);
            const named = fillTextLog.filter((entry) => entry.text.startsWith('Take '));
            // Takes share the lane under the 18 px of the clip's name; a name needs 14 px.
            const rowHeight = Math.min(16, Math.max(6, height - 20) / count);
            expect(named).toHaveLength(rowHeight >= 14 ? count : 0);
        });
    });

    // 100 takes leave boxes far under a pixel high.
    it.each([1, 100])('keeps the border of %d takes inside their boxes', (count) => {
        const takes = Array.from({ length: count }, (_unused, index) => ({
            id: `take-${index}`,
            name: `Take ${index}`,
            startBeat: 0,
            endBeat: 4,
            selected: false,
        }));
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes, activeCompRegions: [] }] };
        const borders: { left: number; top: number; right: number; bottom: number; w: number; h: number }[] = [];
        vi.mocked(ctx.strokeRect).mockImplementation((x, y, w, h) => {
            const half = ctx.lineWidth / 2;
            borders.push({ left: x - half, top: y - half, right: x + w + half, bottom: y + h + half, w, h });
        });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })] }));

        const { fill } = readTimelinePalette().takeInk('#336699', [], false);
        const boxes = fillRectLog.filter((entry) => entry.fillStyle === fill.css && entry.h < 40);
        expect(boxes).toHaveLength(count);
        expect(borders).toHaveLength(count);
        for (const [index, border] of borders.entries()) {
            const box = boxes[index]!;
            expect(border.left).toBeCloseTo(box.x);
            expect(border.top).toBeCloseTo(box.y);
            expect(border.right).toBeCloseTo(box.x + box.w);
            expect(border.bottom).toBeCloseTo(box.y + box.h);
            expect(Math.min(border.w, border.h)).toBeGreaterThanOrEqual(0);
        }
    });

    it('strokes a take that has no width yet as a pixel line, whatever width was left', () => {
        // A take being recorded starts where it ends.
        const take = { id: 'take-0', name: 'Take 0', startBeat: 2, endBeat: 2, selected: false };
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
        const strokes: { lineWidth: number; w: number; h: number }[] = [];
        // A real context ignores a line width of zero and keeps the one it had.
        let width = 7;
        Object.defineProperty(ctx, 'lineWidth', {
            configurable: true,
            get: () => width,
            set: (value: number) => {
                width = value > 0 ? value : width;
            },
        });
        vi.mocked(ctx.strokeRect).mockImplementation((_x, _y, w, h) => {
            strokes.push({ lineWidth: ctx.lineWidth, w, h });
        });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })] }));

        expect(strokes).toEqual([{ lineWidth: 1, w: 0, h: 14 }]);
    });

    const takes_of = (count: number, selected = false) =>
        Array.from({ length: count }, (_unused, index) => ({
            id: `take-${index}`,
            name: `Take ${index}`,
            startBeat: 0,
            endBeat: 4,
            selected,
        }));

    /** Every box stroked, to the outer edges of its line, and every take fill, with the alpha of each. */
    const recordTakes = () => {
        const borders: { top: number; bottom: number; width: number; ink: string; alpha: number }[] = [];
        const fills: { ink: string; alpha: number; h: number }[] = [];
        vi.mocked(ctx.strokeRect).mockImplementation((_x, y, _w, h) => {
            const half = ctx.lineWidth / 2;
            borders.push({
                top: y - half,
                bottom: y + h + half,
                width: ctx.lineWidth,
                ink: cssInk(ctx.strokeStyle),
                alpha: ctx.globalAlpha,
            });
        });
        vi.mocked(ctx.fillRect).mockImplementation((_x, _y, _w, h) => {
            fills.push({ ink: cssInk(ctx.fillStyle), alpha: ctx.globalAlpha, h });
        });
        return { borders, fills };
    };

    describe.each([18.75, 25, 40, 64])('the place of takes on a %s px lane', (height) => {
        it.each([1, 2, 3, 6])('keeps %d takes under the clip name where 6 px are left for them', (count) => {
            takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: takes_of(count), activeCompRegions: [] }] };
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const { borders } = recordTakes();

            renderer.render(
                createTestModel({
                    tracks: [createTestTrack({ id: 't0', index: 0 }), createTestTrack({ id: 't1', index: 1, height })],
                })
            );

            expect(borders).toHaveLength(count);
            // The name's band ends 18 px down the lane, which starts 40 px down. Boxes land on whole pixels.
            const highest = height - 20 >= 6 ? 40 + 18 : 40 + height - 8;
            expect(Math.min(...borders.map((box) => box.top))).toBeGreaterThanOrEqual(highest - 0.5);
            expect(Math.max(...borders.map((box) => box.bottom))).toBeLessThanOrEqual(40 + height - 1);
        });
    });

    it('names all of three takes on a 64 px lane', () => {
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: takes_of(3), activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 64 })] }));

        expect(fillTextLog.map((entry) => entry.text).filter((text) => text.startsWith('Take '))).toHaveLength(3);
    });

    it('writes a take name where a clip name starts, and hands the box behind it to the clips of the row', () => {
        const take = { id: 'take', name: 'Take 0', startBeat: 2, endBeat: 6, selected: false };
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
        const clip = createTestClip({ id: 'c', startBeat: 2, endBeat: 6 });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(
            createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 64, clips: [clip] })] })
        );

        // The take's box starts at x 40; a clip name stands 6 px into its clip.
        expect(fillTextLog.find((entry) => entry.text === 'Take 0')).toMatchObject({ x: 46, y: 58 });
        // The 10 px name and 3 px more, the height of the box.
        expect(mocks.drawClip.mock.calls[0]![2].takeNames).toEqual([{ left: 40, right: 59, top: 46, bottom: 61 }]);
    });

    it.each([
        { case: 'a take too thin to hold its name', height: 30, startBeat: 2, endBeat: 6 },
        { case: 'a take with no room for its name', height: 64, startBeat: 2, endBeat: 2.4 },
    ])('dims nothing for $case', ({ height, startBeat, endBeat }) => {
        const take = { id: 'take', name: 'Take 0', startBeat, endBeat, selected: false };
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
        const clip = createTestClip({ id: 'c', startBeat: 2, endBeat: 6 });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height, clips: [clip] })] }));

        expect(fillTextLog.some((entry) => entry.text.startsWith('Take '))).toBe(false);
        expect(mocks.drawClip.mock.calls[0]![2].takeNames).toBeUndefined();
    });

    it('draws the selected take with a line of 2 device px and the others of 1 at ratio 2', () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 2 });
        const takes = [...takes_of(1, true), { ...takes_of(1)[0]!, id: 'other' }];
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes, activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { borders } = recordTakes();

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 64 })] }));

        expect(borders.map((box) => box.width * 2)).toEqual([2, 1]);
    });

    it('draws the chosen take of a dark lane in the track colour and veils the others', () => {
        applyShippedTheme('dark');
        const takes = [...takes_of(1, true), { ...takes_of(1)[0]!, id: 'other' }];
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes, activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { borders, fills } = recordTakes();

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 64 })] }));

        const palette = readTimelinePalette();
        const chosen = palette.takeInk('#336699', [], true);
        const other = palette.takeInk('#336699', [], false);
        expect(borders.map((box) => box.ink)).toEqual([chosen.line.css, other.line.css]);
        expect(fills.filter((fill) => fill.h === 15).map(({ ink, alpha }) => ({ ink, alpha }))).toEqual([
            // The stored colour as it is: the name reads on it over the thinned content.
            { ink: 'rgb(51, 102, 153)', alpha: 0.65 },
            { ink: palette.lane.css, alpha: 0.6 },
        ]);
    });

    it('inks a take with no clip id from the clip drawn under it', () => {
        applyShippedTheme('dark');
        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't1',
                    takes: [{ id: 'take', name: 'Take', startBeat: 0, endBeat: 4, selected: true }],
                    activeCompRegions: [],
                },
            ],
        };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { borders, fills } = recordTakes();

        renderer.render(
            createTestModel({
                tracks: [
                    createTestTrack({
                        id: 't1',
                        index: 0,
                        color: '#336699',
                        height: 64,
                        clips: [createTestClip({ id: 'white', color: '#ffffff', startBeat: 0, endBeat: 16 })],
                    }),
                ],
            })
        );

        const palette = readTimelinePalette();
        const overClip = palette.takeInk('#336699', [['#ffffff']], true);
        const withoutClip = palette.takeInk('#336699', [], true);
        const takeFill = fills.find((fill) => fill.h === 15)!;
        expect(overClip.fill.rgba).not.toEqual(withoutClip.fill.rgba);
        expect(takeFill).toMatchObject({ ink: overClip.fill.css, alpha: overClip.fillAlpha });
        expect(borders[0]?.ink).toBe(overClip.line.css);
    });

    it('inks a take across an offered clip and an arbitrary clip as their drawn stack', () => {
        applyShippedTheme('dark');
        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't1',
                    takes: [{ id: 'take', clipId: 'missing', name: 'Take', startBeat: 0, endBeat: 4, selected: true }],
                    activeCompRegions: [],
                },
            ],
        };
        const offered = 'oklch(0.40 0.08 250)';
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { fills } = recordTakes();

        renderer.render(
            createTestModel({
                tracks: [
                    createTestTrack({
                        id: 't1',
                        index: 0,
                        color: '#ef4444',
                        height: 64,
                        clips: [
                            createTestClip({ id: 'offered', color: offered, startBeat: 0, endBeat: 16 }),
                            createTestClip({ id: 'bright', color: '#ffffff', startBeat: 0, endBeat: 16 }),
                        ],
                    }),
                ],
            })
        );

        const palette = readTimelinePalette();
        const stack = palette.takeInk('#ef4444', [[offered, '#ffffff']], true);
        const offeredOnly = palette.takeInk('#ef4444', [[offered]], true);
        expect(stack.fill.rgba).not.toEqual(offeredOnly.fill.rgba);
        expect(fills.find((fill) => fill.h === 15)).toMatchObject({
            ink: stack.fill.css,
            alpha: stack.fillAlpha,
        });
    });

    it.each(['dark', 'light'] as const)(
        'draws a take over a 4-deep overlapping clip stack in the %s theme',
        (theme) => {
            applyShippedTheme(theme);
            const trackColor = 'oklch(0.40 0.08 250)';
            const colors = TRACK_COLOR_PALETTE.slice(0, 4);
            takeLaneMock.takeLanes = {
                lanes: [
                    {
                        trackId: 't1',
                        takes: [{ id: 'take', name: 'Take', startBeat: 0, endBeat: 4, selected: true }],
                        activeCompRegions: [],
                    },
                ],
            };
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const { borders, fills } = recordTakes();

            renderer.render(
                createTestModel({
                    tracks: [
                        createTestTrack({
                            id: 't1',
                            index: 0,
                            color: trackColor,
                            height: 64,
                            clips: colors.map((color, index) =>
                                createTestClip({ id: `clip-${index}`, color, startBeat: 0, endBeat: 16 })
                            ),
                        }),
                    ],
                })
            );

            const palette = readTimelinePalette();
            const expected = palette.takeInk(trackColor, [colors], true);
            expect(fills.find((fill) => fill.h === 15)).toMatchObject({
                ink: expected.fill.css,
                alpha: expected.fillAlpha,
            });
            expect(borders.map((border) => border.ink)).toEqual([expected.line.css]);
        }
    );

    it('draws a selected take at the name cap accumulated across all its clip stacks', () => {
        applyShippedTheme('light');
        const stacks = [
            [
                'oklch(0.60 0.25 300)',
                'oklch(0.65 0.20 10)',
                'oklch(0.88 0.10 230)',
                'oklch(0.85 0.12 50)',
                'oklch(0.90 0.15 320)',
                'oklch(0.90 0.15 165)',
                'oklch(0.85 0.12 50)',
                'oklch(0.95 0.05 180)',
            ],
            [
                'oklch(0.88 0.10 230)',
                'oklch(0.90 0.15 90)',
                'oklch(0.50 0.20 100)',
                'oklch(0.75 0.18 260)',
                'oklch(0.85 0.12 50)',
                'oklch(0.55 0.22 200)',
                'oklch(0.75 0.18 260)',
                'oklch(0.90 0.15 165)',
            ],
            [
                'oklch(0.92 0.08 70)',
                'oklch(0.60 0.25 300)',
                'oklch(0.92 0.08 70)',
                'oklch(0.80 0.20 20)',
                'oklch(0.92 0.08 70)',
                'oklch(0.80 0.20 20)',
                'oklch(0.85 0.12 50)',
                'oklch(0.90 0.15 320)',
            ],
        ];
        const clips = stacks.flatMap((colors, group) =>
            colors.map((color, index) =>
                createTestClip({
                    id: `clip-${group}-${index}`,
                    color,
                    startBeat: group * 8,
                    endBeat: group * 8 + 8,
                })
            )
        );
        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't1',
                    takes: [{ id: 'take', name: 'Take', startBeat: 0, endBeat: 24, selected: true }],
                    activeCompRegions: [],
                },
            ],
        };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(600, 200);
        const { fills } = recordTakes();

        renderer.render(
            createTestModel({
                tracks: [createTestTrack({ id: 't1', index: 0, height: 64, clips })],
            })
        );

        // The per-stack frontiers total 1676, above the accumulated cap; the capped boxes emit this fill.
        expect(fills.find((fill) => fill.h === 15)).toMatchObject({ ink: 'rgb(97, 151, 206)', alpha: 0.65 });
    });

    it('lays a take on whole device pixels after the scroll, where WebGPU lays it', () => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1.5 });
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: takes_of(1), activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const boxes: number[][] = [];
        vi.mocked(ctx.fillRect).mockImplementation((_x, y, _w, h) => {
            // The canvas is translated by the scroll of 1 and scaled by the ratio.
            if (Math.abs(h * 1.5 - 23) < 1e-6) {
                boxes.push([(y - 1) * 1.5, (y + h - 1) * 1.5]);
            }
        });

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })], scrollY: 1 }));

        // The box createWebGpuRenderer.spec pins for this row, ratio and scroll.
        expect(boxes).toHaveLength(1);
        expect(boxes[0]![0]).toBeCloseTo(32, 6);
        expect(boxes[0]![1]).toBeCloseTo(55, 6);
    });

    it.each([1, 2])('draws a take with no width yet as one line from its start at ratio %d', (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        const take = { id: 'take-0', name: 'Take 0', startBeat: 2, endBeat: 2, selected: true };
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const sides: number[][] = [];
        vi.mocked(ctx.strokeRect).mockImplementation((x, _y, w) => {
            sides.push([x - ctx.lineWidth / 2, x + w + ctx.lineWidth / 2]);
        });

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })] }));

        // Beat 2 at 50 px a beat in this model.
        const start = 2 * createTestModel({}).pixelsPerBeat;
        expect(sides).toEqual([[start, start + 1]]);
    });

    it.each([1, 1.5, 2])('ends a take where a clip over the same beats is drawn to at ratio %d', (dpr) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: takes_of(1, true), activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const rights: number[] = [];
        vi.mocked(ctx.strokeRect).mockImplementation((x, _y, w) => {
            rights.push((x + w + ctx.lineWidth / 2) * dpr);
        });
        const model = createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })] });

        renderer.render(model);

        // The take runs over beats 0 to 4, and a clip stops the shared gap short of its end.
        const clipRight = drawnClipRight({ startBeat: 0, endBeat: 4 }, { ...model, dpr }, false);
        expect(clipRight).toBe(Math.round(4 * model.pixelsPerBeat * dpr) - Math.max(1, Math.round(dpr)));
        expect(rights).toHaveLength(1);
        expect(rights[0]).toBeCloseTo(clipRight, 6);
    });

    /** Every fill in the ink of a take that is chosen or not, in device px as [left, top, right, bottom]. */
    const recordInkedTakes = (dpr: number) => {
        const veiled: number[][] = [];
        const chosen: number[][] = [];
        const palette = readTimelinePalette();
        const veil = palette.takeInk('#336699', [], false);
        const fill = palette.takeInk('#336699', [], true);
        expect(veil.fill.css).not.toBe(fill.fill.css);
        vi.mocked(ctx.fillRect).mockImplementation((x, y, w, h) => {
            const box = [x * dpr, y * dpr, (x + w) * dpr, (y + h) * dpr].map(Math.round);
            if (ctx.fillStyle === veil.fill.css && ctx.globalAlpha === veil.fillAlpha) {
                veiled.push(box);
            }
            if (ctx.fillStyle === fill.fill.css && ctx.globalAlpha === fill.fillAlpha) {
                chosen.push(box);
            }
        });
        return { veiled, chosen };
    };

    // Takes 1 and 2 of three each veil the strip down to the take below, as wide as their own box,
    // wherever the rows leave a whole pixel there. Take 0 has none. createWebGpuRenderer.spec pins
    // the same boxes.
    it.each([
        { height: 40, dpr: 1, strips: [[75, 72, 124, 73]] },
        {
            height: 40,
            dpr: 1.5,
            strips: [
                [225, 118, 373, 119],
                [113, 108, 186, 109],
            ],
        },
        {
            height: 40,
            dpr: 2,
            strips: [
                [300, 156, 498, 159],
                [150, 143, 248, 145],
            ],
        },
        { height: 64, dpr: 1, strips: [[75, 80, 124, 81]] },
        {
            height: 64,
            dpr: 1.5,
            strips: [
                [225, 142, 373, 143],
                [113, 120, 186, 121],
            ],
        },
        {
            height: 64,
            dpr: 2,
            strips: [
                [300, 188, 498, 191],
                [150, 159, 248, 161],
            ],
        },
    ])('veils the strips between takes on a $height px row at ratio $dpr', ({ height, dpr, strips }) => {
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
        // All chosen, so that only a strip is drawn in the veil of a take that is not.
        const takes = [
            { id: 'a', name: 'Take A', startBeat: 2, endBeat: 6, selected: true },
            { id: 'b', name: 'Take B', startBeat: 6, endBeat: 10, selected: true },
            { id: 'c', name: 'Take C', startBeat: 3, endBeat: 5, selected: true },
        ];
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes, activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { veiled, chosen } = recordInkedTakes(dpr);
        const tracks = [
            createTestTrack({ id: 't0', index: 0, height: 48 }),
            createTestTrack({ id: 't1', index: 1, height }),
        ];

        renderer.render(createTestModel({ tracks, pixelsPerBeat: 25 }));

        expect(veiled).toEqual(strips);
        expect(chosen).toHaveLength(3);
        for (const [left, top, right, bottom] of chosen) {
            for (const [stripLeft, stripTop, stripRight, stripBottom] of veiled) {
                const apart =
                    stripBottom! <= top! || stripTop! >= bottom! || stripRight! <= left! || stripLeft! >= right!;
                expect(apart).toBe(true);
            }
        }
    });

    it('draws no strip under a single take', () => {
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: takes_of(1, true), activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const { veiled, chosen } = recordInkedTakes(1);

        renderer.render(createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 64 })] }));

        expect(chosen).toHaveLength(1);
        expect(veiled).toEqual([]);
    });

    describe.each([1, 1.5, 2])('a shortened take name at ratio %d', (dpr) => {
        it.each([19, 37.3, 64])('keeps its letters through fractional scrolls at %d px a beat', (pixelsPerBeat) => {
            Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: dpr });
            // No spaces, so that no cut is trimmed back and each px of room is a letter.
            const name = 'Vocal_comp_pass_'.repeat(30);
            const take = { id: 'take', name, startBeat: 3, endBeat: 4.2, selected: false };
            takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
            Object.assign(ctx, { measureText: (text: string) => ({ width: text.length }) });
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const tracks = [createTestTrack({ id: 't1', index: 0, height: 40 })];

            for (let step = 0; step < 50; step += 1) {
                const viewportStartBeat = (step * 0.29) / pixelsPerBeat;
                renderer.render(createTestModel({ tracks, pixelsPerBeat, viewportStartBeat }));
            }

            // The take's beats, short of the shared gap and of the 4 px held at the end of a name.
            const gap = Math.max(1, Math.round(dpr)) / dpr;
            const room = Math.floor((4.2 - 3) * pixelsPerBeat - gap - CLIP_LABEL_INSET_CSS_PX - 4);
            const written = fillTextLog.map(({ text }) => text).filter((text) => text.startsWith('Vocal'));
            expect(written).toEqual(Array(50).fill(`${name.slice(0, room - 1)}\u2026`));
        });
    });

    it('ends a long take name inside its box', () => {
        const name = 'Vocal_comp_pass_'.repeat(30);
        const take = { id: 'take', name, startBeat: 3, endBeat: 7.3, selected: false };
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't1', takes: [take], activeCompRegions: [] }] };
        Object.assign(ctx, { measureText: (text: string) => ({ width: text.length }) });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(
            createTestModel({ tracks: [createTestTrack({ id: 't1', index: 0, height: 40 })], pixelsPerBeat: 37.3 })
        );

        const { fill } = readTimelinePalette().takeInk('#336699', [], false);
        const box = fillRectLog.find((entry) => entry.fillStyle === fill.css && entry.h < 40)!;
        const written = fillTextLog.find(({ text }) => text.startsWith('Vocal'))!;
        expect(written.x).toBeGreaterThan(box.x);
        expect(written.x + written.text.length).toBeLessThanOrEqual(box.x + box.w);
    });

    it('reads the palette no more often for 200 clips than for one', async () => {
        const { drawClip } = await vi.importActual<typeof import('../clipDrawing')>('../clipDrawing');
        mocks.drawClip.mockImplementation(drawClip);
        // What the real clip drawing asks of a context beyond the renderer's own frame.
        Object.assign(ctx, { createLinearGradient: () => ({ addColorStop: vi.fn() }), roundRect: vi.fn() });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const readsFor = (count: number): number => {
            const clips = Array.from({ length: count }, (_unused, index) =>
                createTestClip({ id: `clip-${index}`, startBeat: index, endBeat: index + 1 })
            );
            mocks.drawClip.mockClear();
            vi.mocked(readTimelinePalette).mockClear();

            // A px a beat keeps every clip on the canvas, so each is drawn.
            const tracks = [createTestTrack({ id: 't1', index: 0, clips })];
            renderer.render(createTestModel({ tracks, pixelsPerBeat: 1 }));

            expect(mocks.drawClip).toHaveBeenCalledTimes(count);
            return vi.mocked(readTimelinePalette).mock.calls.length;
        };

        try {
            const one = readsFor(1);
            expect(one).toBe(1);
            expect(readsFor(200)).toBe(one);
        } finally {
            mocks.drawClip.mockReset();
        }
    });

    it('gives the hint to the next empty row when the first one holds takes', () => {
        takeLaneMock.takeLanes = { lanes: [{ trackId: 't0', takes: takes_of(1), activeCompRegions: [] }] };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);

        renderer.render(
            createTestModel({
                tracks: [createTestTrack({ id: 't0', index: 0 }), createTestTrack({ id: 't1', index: 1 })],
            })
        );

        const hints = fillTextLog.filter((entry) => entry.text.startsWith('Drop audio'));
        expect(hints.map((entry) => entry.y)).toEqual([64]);
    });

    describe.each(['dark', 'light'] as const)('takes composited as drawn in the %s theme', (theme) => {
        beforeEach(() => applyShippedTheme(theme));
        afterEach(removeShippedTheme);

        const rgbaOf = (css: string): Rgba => clampRgba(parseCssColor(css)!);

        const over = (ink: Rgba, alpha: number, ground: Rgba): Rgba => {
            const share = ink[3] * alpha;
            const mix = (channel: 0 | 1 | 2) => ink[channel] * share + ground[channel] * (1 - share);
            return [mix(0), mix(1), mix(2), 1];
        };

        const luminance = ([red, green, blue]: Rgba) => {
            const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
            return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
        };

        const contrast = (first: Rgba, second: Rgba) => {
            const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
            return (high! + 0.05) / (low! + 0.05);
        };

        /** A clip's bodies, its content at drawn strength, and its thinned content behind a take's name. */
        const clipGrounds = (color: string): { bodies: Rgba[]; underName: Rgba[]; outline: Rgba[] } => {
            const palette = readTimelinePalette();
            const lane = palette.lane.rgba;
            const looks = [
                { muted: false, selected: false, ghost: false },
                { muted: false, selected: false, ghost: true },
                { muted: false, selected: true, ghost: false },
                { muted: false, selected: true, ghost: true },
                { muted: true, selected: false, ghost: false },
                { muted: true, selected: true, ghost: false },
            ];
            const bodies: Rgba[] = [];
            const underName: Rgba[] = [];
            const outline: Rgba[] = [];
            for (const look of looks) {
                const ink = palette.clipInk(color, clipInkVariant(look));
                const fade = clipFade(look);
                for (const paint of [ink.bodyTop, ink.bodyBottom]) {
                    const body = over(paint.rgba, fade.body, lane);
                    bodies.push(body);
                    outline.push(body, over(ink.content.rgba, fade.content, body), over(ink.content.rgba, 1, body));
                    underName.push(
                        body,
                        over(ink.content.rgba, fade.content * CONTENT_SHARE_BEHIND_TAKE_NAME, body),
                        over(ink.content.rgba, CONTENT_SHARE_BEHIND_TAKE_NAME, body)
                    );
                }
            }
            return { bodies, underName, outline };
        };

        it.each([
            { state: 'selected', selected: true },
            { state: 'unselected', selected: false },
        ])('reads the outline and name of a $state take, under a comp region too', ({ selected }) => {
            takeLaneMock.takeLanes = {
                lanes: [
                    {
                        trackId: 't1',
                        takes: takes_of(1, selected).map((take) => ({ ...take, clipId: 'c' })),
                        activeCompRegions: [],
                    },
                ],
            };
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const { borders, fills } = recordTakes();

            renderer.render(
                createTestModel({
                    tracks: [
                        createTestTrack({
                            id: 't1',
                            index: 0,
                            height: 64,
                            clips: [createTestClip({ id: 'c', color: '#336699', startBeat: 0, endBeat: 16 })],
                        }),
                    ],
                })
            );

            const palette = readTimelinePalette();
            const line = borders[0]!;
            const fill = fills.find(
                (entry) => entry.h === 15 && entry.ink === palette.takeInk('#336699', [['#336699']], selected).fill.css
            )!;
            const name = fillTextLog.find((entry) => entry.text === 'Take 0')!;
            expect(fill.alpha).toBe(selected ? 0.65 : 0.6);

            // A comp region is tinted over the take's box and line, and under its name.
            const tints = [
                (colour: Rgba) => colour,
                (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour),
            ];
            const ground = clipGrounds('#336699');
            const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
            const filled = ground.outline.map((colour) => over(rgbaOf(fill.ink), fill.alpha, colour));
            const laneFilled = lanes.map((colour) => over(rgbaOf(fill.ink), fill.alpha, colour));
            // The chosen take's line is read on the clips and its own fill; another's on its own veil
            // and on the bare lane.
            let lineGrounds: Rgba[];
            if (selected) {
                lineGrounds = [...ground.bodies, ...filled, ...lanes, ...laneFilled];
            } else {
                lineGrounds = [palette.lane.rgba, ...filled];
            }
            const nameGrounds = [...ground.underName, ...lanes].map((colour) =>
                over(rgbaOf(fill.ink), fill.alpha, colour)
            );
            for (const tint of tints) {
                for (const ground of lineGrounds) {
                    const drawnLine = over(rgbaOf(line.ink), line.alpha, ground);
                    expect(contrast(tint(drawnLine), tint(ground))).toBeGreaterThanOrEqual(3);
                }
                for (const behind of nameGrounds) {
                    expect(contrast(rgbaOf(name.fillStyle), tint(behind))).toBeGreaterThanOrEqual(4.5);
                }
            }
        });

        it('keeps the outline and name of a chosen and an other take readable over a custom white clip', () => {
            const clip = () => createTestClip({ id: 'c', color: '#ffffff', startBeat: 0, endBeat: 16 });
            const trackColor = TRACK_COLOR_PALETTE[0];
            takeLaneMock.takeLanes = {
                lanes: [
                    { trackId: 'chosen', takes: [{ ...takes_of(1, true)[0]!, clipId: 'c' }], activeCompRegions: [] },
                    {
                        trackId: 'other',
                        takes: [{ ...takes_of(1)[0]!, id: 'take-other', name: 'Take other', clipId: 'c' }],
                        activeCompRegions: [],
                    },
                ],
            };
            const tracks = [
                createTestTrack({ id: 'chosen', index: 0, color: trackColor, height: 64, clips: [clip()] }),
                createTestTrack({ id: 'other', index: 1, color: trackColor, height: 64, clips: [clip()] }),
            ];
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const { borders, fills } = recordTakes();

            renderer.render(createTestModel({ tracks }));

            const palette = readTimelinePalette();
            const ground = clipGrounds('#ffffff');
            const takeFills = fills.filter((entry) => entry.h === 15);
            const names = fillTextLog.filter((entry) => entry.text.startsWith('Take '));
            expect(borders).toHaveLength(2);
            expect(takeFills).toHaveLength(2);
            expect(names.map((entry) => entry.text)).toEqual(['Take 0', 'Take other']);

            const tints = [
                (colour: Rgba) => colour,
                (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour),
            ];
            for (const [index, selected] of [
                [0, true],
                [1, false],
            ] as const) {
                const line = borders[index]!;
                const fill = takeFills[index]!;
                const name = names[index]!;
                const fillInk = rgbaOf(fill.ink);
                const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
                const filled = ground.outline.map((colour) => over(fillInk, fill.alpha, colour));
                const laneFilled = lanes.map((colour) => over(fillInk, fill.alpha, colour));
                let lineGrounds: Rgba[];
                if (selected) {
                    lineGrounds = [...ground.bodies, ...filled, ...lanes, ...laneFilled];
                } else {
                    lineGrounds = [palette.lane.rgba, ...filled];
                }
                const nameGrounds = [...ground.underName, ...lanes].map((behind) => over(fillInk, fill.alpha, behind));

                for (const tint of tints) {
                    for (const body of lineGrounds) {
                        const drawnLine = over(rgbaOf(line.ink), line.alpha, body);
                        expect(contrast(tint(drawnLine), tint(body))).toBeGreaterThanOrEqual(3);
                    }
                    for (const behind of nameGrounds) {
                        expect(contrast(rgbaOf(name.fillStyle), tint(behind))).toBeGreaterThanOrEqual(4.5);
                    }
                }
            }
        });

        it('inks chosen and other takes over an empty-colour clip from the colour Canvas draws', () => {
            const trackColor = theme === 'dark' ? '#000000' : '#ffffff';
            const clip = () => createTestClip({ id: 'c', color: '', startBeat: 0, endBeat: 16 });
            const painted = clipColor(clip(), '');
            expect(painted).not.toBe(trackColor);
            takeLaneMock.takeLanes = {
                lanes: [
                    { trackId: 'chosen', takes: [{ ...takes_of(1, true)[0]!, clipId: 'c' }], activeCompRegions: [] },
                    {
                        trackId: 'other',
                        takes: [{ ...takes_of(1)[0]!, id: 'take-other', name: 'Take other', clipId: 'c' }],
                        activeCompRegions: [],
                    },
                ],
            };
            const tracks = [
                createTestTrack({ id: 'chosen', index: 0, color: trackColor, height: 64, clips: [clip()] }),
                createTestTrack({ id: 'other', index: 1, color: trackColor, height: 64, clips: [clip()] }),
            ];
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            const { borders, fills } = recordTakes();

            renderer.render(createTestModel({ tracks }));

            const palette = readTimelinePalette();
            const chosen = palette.takeInk(trackColor, [[painted]], true);
            const other = palette.takeInk(trackColor, [[painted]], false);
            const takeFills = fills.filter((entry) => entry.h === 15);
            expect(borders.map((border) => border.ink)).toEqual([chosen.line.css, other.line.css]);
            expect(takeFills.map(({ ink, alpha }) => ({ ink, alpha }))).toEqual([
                { ink: chosen.fill.css, alpha: chosen.fillAlpha },
                { ink: other.fill.css, alpha: other.fillAlpha },
            ]);

            const ground = clipGrounds(painted);
            const lanes = [palette.lane.rgba, palette.folderRow.rgba, palette.folderLane.rgba];
            const tints = [
                (colour: Rgba) => colour,
                (colour: Rgba) => over(palette.comp.rgba, COMP_REGION_ALPHA, colour),
            ];
            for (const [index, selected] of [
                [0, true],
                [1, false],
            ] as const) {
                const line = borders[index]!;
                const fill = takeFills[index]!;
                const fillInk = rgbaOf(fill.ink);
                const filled = ground.outline.map((colour) => over(fillInk, fill.alpha, colour));
                const laneFilled = lanes.map((colour) => over(fillInk, fill.alpha, colour));
                let lineGrounds: Rgba[];
                if (selected) {
                    lineGrounds = [...ground.bodies, ...filled, ...lanes, ...laneFilled];
                } else {
                    lineGrounds = [palette.lane.rgba, ...filled];
                }
                for (const tint of tints) {
                    for (const body of lineGrounds) {
                        const drawnLine = over(rgbaOf(line.ink), line.alpha, body);
                        expect(contrast(tint(drawnLine), tint(body))).toBeGreaterThanOrEqual(3);
                    }
                }
            }
        });
    });

    it('starts the next track row below the variation lanes of the track above, and draws lanes in that gap', () => {
        const laneClip = createTestClip({ id: 'lane-clip', startBeat: 1, endBeat: 3 });
        const tracks = [
            createTestTrack({
                id: 't0',
                index: 0,
                height: 40,
                variationLanes: [
                    { id: 'lane-a', name: 'A', clips: [laneClip] },
                    { id: 'lane-b', name: 'B', clips: [] },
                ],
            }),
            createTestTrack({ id: 't1', index: 1, height: 40 }),
        ];
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 300);
        renderer.render(createTestModel({ tracks, selectedTrackId: 't1' }));

        // Row t1 follows t0's 40px row and its two 24px lanes.
        const { lane } = readTimelinePalette();
        const rowBackgrounds = fillRectLog.filter(
            (entry) => entry.w === 400 && entry.h === 40 && entry.fillStyle === lane.css
        );
        expect(rowBackgrounds.map((entry) => entry.y)).toEqual([0, 88]);
        const { folderRow } = readTimelinePalette();
        const laneBackgrounds = fillRectLog.filter((entry) => entry.fillStyle === folderRow.css);
        expect(laneBackgrounds.map((entry) => [entry.y, entry.h])).toEqual([
            [40, 24],
            [64, 24],
        ]);
        const laneDraw = mocks.drawClip.mock.calls.find((call) => call[1].id === 'lane-clip');
        expect(laneDraw?.[2]).toMatchObject({ trackY: 40 });
    });

    it('draws visible inline automation after variations and culls rows below the scrolled viewport', () => {
        const baseClip = createTestClip({ id: 'base', startBeat: 8, endBeat: 10 });
        const variationClip = createTestClip({ ...baseClip, id: 'variation' });
        const nextClip = createTestClip({ ...baseClip, id: 'following' });
        const pan = {
            id: 'pan',
            trackId: 't0',
            parameterId: 'pan',
            parameterName: 'Pan',
            minValue: -1,
            maxValue: 1,
            color: '#126d93',
            valueAtBeat: (beat: number) => (beat - 8) / 2 - 1,
        };
        const gain = {
            ...pan,
            id: 'gain',
            parameterId: 'gain',
            parameterName: 'Gain',
            minValue: 0,
            maxValue: 2,
            color: '#cf6742',
            valueAtBeat: () => 1,
        };
        const offscreen = {
            ...gain,
            id: 'offscreen-gain',
            trackId: 't1',
            color: '#3e3942',
            valueAtBeat: vi.fn(() => 1),
        };
        const tracks = [
            createTestTrack({
                id: 't0',
                index: 0,
                clips: [baseClip],
                variationLanes: [
                    { id: 'a', name: 'A', clips: [variationClip] },
                    { id: 'b', name: 'B', clips: [] },
                ],
                automationLanes: [pan, gain],
            }),
            createTestTrack({ id: 't1', index: 1, clips: [nextClip], automationLanes: [offscreen] }),
        ];
        const renderer = createCanvasRenderer(canvas);
        // The third automation row starts at content Y 208, exactly at the scrolled viewport bottom.
        renderer.resize(16, 196);
        renderer.render(createTestModel({ tracks, viewportStartBeat: 8, pixelsPerBeat: 4, scrollY: 12 }));

        expect(ctx.translate).toHaveBeenCalledWith(0, -12);
        expect(mocks.drawClip.mock.calls.map(([, clip, row]) => [clip.id, row.trackY, row.trackHeight])).toEqual([
            ['base', 0, 40],
            ['variation', 40, 24],
            ['following', 168, 40],
        ]);
        const { lane } = readTimelinePalette();
        const backings = fillRectLog.filter(({ fillStyle, y, h }) => fillStyle === lane.css && h === 40 && y >= 88);
        // The third lane, at 208, is under the viewport; the second track's own row starts at 168.
        expect(backings.map(({ x, y, w }) => [x, y, w])).toEqual([
            [0, 88, 16],
            [0, 128, 16],
            [0, 168, 16],
        ]);
        expect(strokePaths.find(({ color }) => color === pan.color)?.commands).toEqual([
            ['moveTo', 0, 126],
            ['lineTo', 4, 117],
            ['moveTo', 4, 117],
            ['lineTo', 8, 108],
            ['moveTo', 8, 108],
            ['lineTo', 12, 99],
            ['moveTo', 12, 99],
            ['lineTo', 16, 90],
        ]);
        expect(strokePaths.find(({ color }) => color === gain.color)?.commands).toContainEqual(['lineTo', 16, 148]);
        expect(strokeLog).not.toContain(offscreen.color);
        expect(offscreen.valueAtBeat).not.toHaveBeenCalled();
    });

    it('culls off-screen clips inside a variation lane', () => {
        const offscreenVar = createTestClip({ id: 'var-off', startBeat: -50, endBeat: -46 });
        const onscreenVar = createTestClip({ id: 'var-on', startBeat: 1, endBeat: 3 });
        const track = createTestTrack({
            id: 't0',
            index: 0,
            clips: [],
            variationLanes: [{ id: 'lane-a', name: 'A', clips: [offscreenVar, onscreenVar] }],
        });
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 200);
        const model = createTestModel({ tracks: [track], pixelsPerBeat: 20 });
        renderer.render(model);

        // Only the on-screen variation clip is drawn.
        const drawn = mocks.drawClip.mock.calls.map((call) => call[1]);
        expect(drawn.map((clip) => clip.id)).toEqual(['var-on']);
        expect(drawn.map((clip) => clip.id)).not.toContain('var-off');
    });

    describe('when a web font finishes loading', () => {
        afterEach(() => {
            Reflect.deleteProperty(document, 'fonts');
        });

        it('measures names again and redraws them, and not after dispose', () => {
            const fonts = new EventTarget();
            Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
            let pxPerCharacter = 1;
            Object.assign(ctx, { measureText: (text: string) => ({ width: text.length * pxPerCharacter }) });
            // The clip keeps the empty-track hint off the row, so the lane name is the only text.
            const track = createTestTrack({
                id: 't0',
                index: 0,
                clips: [createTestClip({ id: 'c0' })],
                variationLanes: [{ id: 'a', name: 'Late Face', clips: [] }],
            });
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 200);
            renderer.render(createTestModel({ tracks: [track] }));
            fillTextLog.length = 0;

            // The loaded face is wider, so the name no longer fits its row.
            pxPerCharacter = 100;
            fonts.dispatchEvent(new Event('loadingdone'));

            expect(fillTextLog.map(({ text }) => text)).toEqual(['La\u2026']);

            renderer.dispose();
            fillTextLog.length = 0;
            fonts.dispatchEvent(new Event('loadingdone'));

            expect(fillTextLog).toEqual([]);
        });

        it('measures names again in a renderer created after a face loaded unheard', () => {
            let pxPerCharacter = 1;
            Object.assign(ctx, { measureText: (text: string) => ({ width: text.length * pxPerCharacter }) });
            const track = createTestTrack({
                id: 't0',
                index: 0,
                clips: [createTestClip({ id: 'c0' })],
                variationLanes: [{ id: 'a', name: 'Absent Face', clips: [] }],
            });
            const draw = (): string[] => {
                const renderer = createCanvasRenderer(canvas);
                renderer.resize(400, 200);
                fillTextLog.length = 0;
                renderer.render(createTestModel({ tracks: [track] }));
                renderer.dispose();
                return fillTextLog.map(({ text }) => text);
            };
            expect(draw()).toEqual(['Absent Face']);

            // The wider face arrives with no renderer subscribed, so no event reaches one.
            pxPerCharacter = 100;

            expect(draw()).toEqual(['Ab\u2026']);
        });
    });
});

describe('createCanvasRenderer muted rows', () => {
    afterEach(() => {
        removeTimelineTestTokens();
        vi.restoreAllMocks();
    });

    it('writes nothing on a muted folder row, whose state its header shows', () => {
        applyTimelineTestTokens();
        const { ctx, fillTextLog } = createMockCtx();
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
            (() => ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext
        );
        const renderer = createCanvasRenderer(document.createElement('canvas'));
        renderer.resize(400, 200);

        renderer.render(
            createTestModel({
                tracks: [createTestTrack({ id: 'f0', index: 0, kind: 'folder', name: 'Drums', muted: true })],
            })
        );

        expect(fillTextLog).toEqual([]);
    });

    it('writes only the hint, once, on the first empty row whose clips play, wherever the rows are scrolled', () => {
        applyTimelineTestTokens();
        const { ctx, fillTextLog } = createMockCtx();
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
            (() => ctx) as unknown as typeof HTMLCanvasElement.prototype.getContext
        );
        const renderer = createCanvasRenderer(document.createElement('canvas'));
        renderer.resize(400, 200);
        const tracks = [
            createTestTrack({ id: 'f0', index: 0, kind: 'folder', name: 'Drums' }),
            createTestTrack({ id: 'b0', index: 1, kind: 'bus' }),
            createTestTrack({ id: 't0', index: 2 }),
            createTestTrack({ id: 'm0', index: 3, kind: 'midi' }),
        ];

        renderer.render(createTestModel({ tracks }));

        const { textTertiary } = readTimelinePalette();
        expect(fillTextLog).toEqual([
            { fillStyle: textTertiary.css, text: 'Drop audio/MIDI here or use Draw tool', x: 8, y: 104 },
        ]);

        // With the hinted row scrolled out of view, the next empty row does not take it over.
        fillTextLog.length = 0;
        renderer.render(createTestModel({ tracks, scrollY: 120 }));
        expect(fillTextLog).toEqual([]);
    });
});

describe('createCanvasRenderer inline MIDI take-name contrast', () => {
    const rgbaOf = (css: string): Rgba => clampRgba(parseCssColor(css)!);

    const luminance = ([red, green, blue]: Rgba) => {
        const linear = (value: number) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
        return 0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue);
    };

    const contrast = (first: Rgba, second: Rgba) => {
        const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
        return (high! + 0.05) / (low! + 0.05);
    };

    const makeNotes = () =>
        Array.from({ length: 24 }, (_unused, index) => ({
            id: `n-${index}`,
            startBeat: 0,
            duration: 16,
            pitch: 60 + index,
            velocity: 100,
        }));

    beforeEach(() => {
        vi.clearAllMocks();
        applyTimelineTestTokens();
        applyShippedTheme('light');
        takeLaneMock.takeLanes = { lanes: [] };
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 1 });
    });

    afterEach(() => {
        mocks.drawClip.mockReset();
        removeShippedTheme();
        removeTimelineTestTokens();
        vi.restoreAllMocks();
    });

    type DrawEvent =
        | { kind: 'fillRect'; fillStyle: unknown; alpha: number; x: number; y: number; w: number; h: number }
        | { kind: 'fillRoundRect'; fillStyle: unknown; alpha: number; x: number; y: number; w: number; h: number }
        | { kind: 'strokeRect'; strokeStyle: unknown; lineWidth: number; x: number; y: number; w: number; h: number }
        | { kind: 'fillText'; fillStyle: unknown; text: string; x: number; y: number };

    const matchingIndices = <T>(items: readonly T[], matches: (item: T) => boolean): number[] => {
        const indices: number[] = [];
        for (const [index, item] of items.entries()) {
            if (matches(item)) {
                indices.push(index);
            }
        }
        return indices;
    };

    const createInstrumentedCanvas = () => {
        const events: DrawEvent[] = [];
        const { ctx } = createMockCtx();
        let pendingRoundRect: { x: number; y: number; w: number; h: number } | null = null;
        const roundRect = vi.fn((x: number, y: number, w: number, h: number) => {
            pendingRoundRect = { x, y, w, h };
        });
        Object.assign(ctx, { createLinearGradient: () => ({ addColorStop: vi.fn() }), roundRect });
        vi.mocked(ctx.beginPath).mockImplementation(() => {
            pendingRoundRect = null;
        });
        vi.mocked(ctx.fill).mockImplementation(() => {
            if (pendingRoundRect) {
                const rect = pendingRoundRect;
                events.push({ kind: 'fillRoundRect', fillStyle: ctx.fillStyle, alpha: ctx.globalAlpha, ...rect });
                pendingRoundRect = null;
            }
        });
        vi.mocked(ctx.fillRect).mockImplementation((x, y, w, h) => {
            events.push({ kind: 'fillRect', fillStyle: ctx.fillStyle, alpha: ctx.globalAlpha, x, y, w, h });
        });
        vi.mocked(ctx.strokeRect).mockImplementation((x, y, w, h) => {
            const { strokeStyle, lineWidth } = ctx;
            events.push({ kind: 'strokeRect', strokeStyle, lineWidth, x, y, w, h });
        });
        vi.mocked(ctx.fillText).mockImplementation((text, x, y) => {
            events.push({ kind: 'fillText', fillStyle: ctx.fillStyle, text, x, y });
        });
        const canvas = document.createElement('canvas');
        type GetContext2d = typeof HTMLCanvasElement.prototype.getContext;
        const getContext = ((id: string) => (id === '2d' ? ctx : null)) as unknown as GetContext2d;
        vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(getContext);
        return { canvas, events };
    };

    it.each([false, true])('backs an inline MIDI take name over notes in light mode, comp %s', async (comp) => {
        const { drawClip } = await vi.importActual<typeof import('../clipDrawing')>('../clipDrawing');
        mocks.drawClip.mockImplementation(drawClip);
        const { canvas, events } = createInstrumentedCanvas();
        const palette = readTimelinePalette();
        const noteInk = palette.clipInk('#336699', 'rest').content.css;

        const renderWithTake = (startBeat: number, endBeat: number) => {
            events.length = 0;
            takeLaneMock.takeLanes = {
                lanes: [
                    {
                        trackId: 't1',
                        takes: [{ id: 'take-0', name: 'Take 0', startBeat, endBeat, selected: true }],
                        activeCompRegions: comp ? [{ startBeat: 0, endBeat: 12, takeId: 'take-0' }] : [],
                    },
                ],
            };
            const renderer = createCanvasRenderer(canvas);
            renderer.resize(400, 120);
            const clip = createTestClip({
                id: 'midi-1',
                type: 'midi',
                startBeat: 0,
                endBeat: 6,
                color: '#336699',
                isInlineEditing: true,
                midiNotes: makeNotes(),
            });
            const tracks = [createTestTrack({ id: 't1', index: 0, height: 64, clips: [clip] })];
            renderer.render(createTestModel({ tracks }));
            renderer.dispose();
        };

        renderWithTake(2, 6);

        const labelIndex = events.findIndex((event) => event.kind === 'fillText' && event.text === 'Take 0');
        expect(labelIndex).toBeGreaterThan(-1);
        const label = events[labelIndex] as Extract<DrawEvent, { kind: 'fillText' }>;

        const boxTop = 46;
        const boxBottom = 61;
        const line = 1;
        const isOverlappingNote = (event: DrawEvent) =>
            event.kind === 'fillRoundRect' &&
            event.fillStyle === noteInk &&
            event.alpha === 1 &&
            event.x < label.x + 10 &&
            event.x + event.w > label.x &&
            event.y < boxBottom &&
            event.y + event.h > boxTop;
        const noteIndices = matchingIndices(events, isOverlappingNote);
        expect(noteIndices.length).toBeGreaterThan(0);
        const lastNoteIndex = Math.max(...noteIndices);

        const isCompTint = (event: DrawEvent) =>
            event.kind === 'fillRect' && event.fillStyle === palette.comp.css && event.alpha === COMP_REGION_ALPHA;
        const compIndices = matchingIndices(events, isCompTint);
        expect(compIndices.length > 0).toBe(comp);

        const isBackingPlate = (event: DrawEvent) =>
            event.kind === 'fillRect' &&
            event.fillStyle === palette.lane.css &&
            event.alpha === 1 &&
            event.w < 400 &&
            event.h === boxBottom - boxTop - line * 2 &&
            event.y === boxTop + line;
        const backingIndices = matchingIndices(events, isBackingPlate);
        expect(backingIndices).toHaveLength(1);
        const backingIndex = backingIndices[0]!;
        const backing = events[backingIndex] as Extract<DrawEvent, { kind: 'fillRect' }>;

        expect(backingIndex).toBeGreaterThan(lastNoteIndex);
        expect(compIndices.every((index) => backingIndex > index)).toBe(true);
        expect(backingIndex).toBeLessThan(labelIndex);
        expect(backing.x).toBeLessThanOrEqual(label.x);
        expect(backing.x + backing.w).toBeGreaterThanOrEqual(label.x + 10);
        expect(backing.y).toBe(boxTop + line);
        expect(backing.y + backing.h).toBe(boxBottom - line);
        expect(contrast(rgbaOf(String(label.fillStyle)), palette.lane.rgba)).toBeGreaterThanOrEqual(4.5);

        // Disjoint control: moving the take to beats [8, 12] draws no backing plate while notes stay full-strength.
        renderWithTake(8, 12);
        const isDisjointBacking = (event: DrawEvent) =>
            event.kind === 'fillRect' &&
            event.fillStyle === palette.lane.css &&
            event.alpha === 1 &&
            event.w < 400 &&
            event.y >= boxTop;
        const disjointBackings = events.filter(isDisjointBacking);
        expect(disjointBackings).toEqual([]);
        const isOpaqueNote = (event: DrawEvent) =>
            event.kind === 'fillRoundRect' && event.fillStyle === noteInk && event.alpha === 1;
        expect(events.filter(isOpaqueNote).length).toBeGreaterThan(0);
    });

    it('keeps smallest-row (14 px) take backing plates and labels strictly inside each take outline', async () => {
        const { drawClip } = await vi.importActual<typeof import('../clipDrawing')>('../clipDrawing');
        mocks.drawClip.mockImplementation(drawClip);
        const { canvas, events } = createInstrumentedCanvas();
        const palette = readTimelinePalette();

        takeLaneMock.takeLanes = {
            lanes: [
                {
                    trackId: 't1',
                    takes: [
                        { id: 'take-0', name: 'Take 0', startBeat: 1, endBeat: 5, selected: false },
                        { id: 'take-1', name: 'Take 1', startBeat: 1, endBeat: 5, selected: true },
                    ],
                    activeCompRegions: [],
                },
            ],
        };
        const renderer = createCanvasRenderer(canvas);
        renderer.resize(400, 120);
        const clip = createTestClip({
            id: 'midi-1',
            type: 'midi',
            startBeat: 0,
            endBeat: 8,
            color: '#336699',
            isInlineEditing: true,
            midiNotes: makeNotes(),
        });
        const tracks = [createTestTrack({ id: 't1', index: 0, height: 48, clips: [clip] })];
        renderer.render(createTestModel({ tracks }));
        renderer.dispose();

        // Two takes on a 48 px lane yield rowHeight = 14, boxHeight = 13:
        // take 0 at [32, 45], take 1 at [18, 31], each with 1 px outline.
        const isStroke = (event: DrawEvent): event is Extract<DrawEvent, { kind: 'strokeRect' }> =>
            event.kind === 'strokeRect';
        const borders = events.filter(isStroke).map((border) => ({
            top: border.y - border.lineWidth / 2,
            bottom: border.y + border.h + border.lineWidth / 2,
            line: border.lineWidth,
        }));
        expect(borders).toHaveLength(2);
        expect(borders[0]).toEqual({ top: 32, bottom: 45, line: 1 });
        expect(borders[1]).toEqual({ top: 18, bottom: 31, line: 1 });

        const isSmallRowBacking = (event: DrawEvent): event is Extract<DrawEvent, { kind: 'fillRect' }> =>
            event.kind === 'fillRect' &&
            event.fillStyle === palette.lane.css &&
            event.alpha === 1 &&
            event.w < 400 &&
            event.h === 11;
        const backings = events.filter(isSmallRowBacking);
        expect(backings).toHaveLength(2);
        expect([backings[0]!.y, backings[0]!.y + backings[0]!.h]).toEqual([33, 44]);
        expect([backings[1]!.y, backings[1]!.y + backings[1]!.h]).toEqual([19, 30]);

        const isTakeLabel = (event: DrawEvent): event is Extract<DrawEvent, { kind: 'fillText' }> =>
            event.kind === 'fillText' && event.text.startsWith('Take ');
        const labels = events.filter(isTakeLabel);
        expect(labels.map((label) => label.y)).toEqual([42, 28]);
        expect(labels[0]!.y).toBeLessThanOrEqual(borders[0]!.bottom - 3);
        expect(labels[1]!.y).toBeLessThanOrEqual(borders[1]!.bottom - 3);
    });
});
