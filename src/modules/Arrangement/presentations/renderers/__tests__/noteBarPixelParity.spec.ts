import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { applyTimelineTestTokens, removeTimelineTestTokens } from '../../../__tests__/timelineThemeTokens';
import { type ClipRenderModel, type TimelineRenderModel } from '../../../models/TimelineRenderModel';
import { drawClip } from '../clipDrawing';
import { readTimelinePalette } from '../timelinePalette';
import { createWebGpuClipPass } from '../webGpuClipPass';
import { createQuadBatch, FLOATS_PER_VERTEX, VERTICES_PER_QUAD } from '../webGpuQuadBatch';

const WIDTH = 400;
const HEIGHT = 200;
const TRACK_TOP = 40;
const TRACK_HEIGHT = 80;
const SCROLL_Y = 13.3;
const CLIP_COLOR = '#446688';

type Edges = [left: number, top: number, right: number, bottom: number];

const note = (id: string, pitch: number, startBeat: number, duration: number) => ({
    id,
    pitch,
    startBeat,
    duration,
    velocity: 37 + pitch,
});

/** `count` notes `spacingPx` apart at this zoom, on two pitches so their velocities alternate. */
const run = (from: number, spacingPx: number, count: number) =>
    Array.from({ length: count }, (_unused, index) =>
        note(`run-${from}-${index}`, index % 2 === 0 ? 45 : 50, from + (index * spacingPx) / 27.3, 0.01)
    );

/**
 * Notes of fractional length and place, one shorter than a bar's narrowest width, a crowded run,
 * and runs with and without room for a bar each.
 */
const midiNotes = [
    ...run(5, 3.57, 8),
    ...run(6.3, 1.78, 12),
    note('long', 40, 0.3, 1.37),
    note('short', 47, 2.21, 0.003),
    note('cut', 52, 7.99, 1),
    ...Array.from({ length: 60 }, (_unused, index) => note(`hat-${index}`, 60, 3 + index * 0.031, 0.01)),
];

const clipOf = (drumNotes: boolean): ClipRenderModel => ({
    id: 'clip',
    startBeat: 0.37,
    endBeat: 8.37,
    name: '',
    type: 'midi',
    color: CLIP_COLOR,
    muted: false,
    midiNotes,
    fadeInBeats: 0,
    fadeOutBeats: 0,
    drumNotes,
});

const model: TimelineRenderModel = {
    dataDirty: false,
    tracks: [],
    playheadPosition: 0,
    transportMode: 'stopped',
    viewportStartBeat: 0.113,
    viewportEndBeat: 16.113,
    pixelsPerBeat: 27.3,
    selectedClipIds: [],
    selectedTrackId: null,
    scrollY: SCROLL_Y,
    beatsPerBar: 4,
    tool: 'select',
    gridDivision: 1,
    changes: [],
    autoScrollMode: 'page',
    autoScroll: true,
    showRuler: true,
    rippleEditingEnabled: false,
};

/** A bar's device pixel edges and the alpha it is filled at. */
type Bar = { edges: Edges; alpha: number };

/** The bars Canvas 2D fills for the clip's notes, under its own scale and scroll. */
function canvasNoteBars(clip: ClipRenderModel, dpr: number, trackHeight: number): Bar[] {
    const ink = readTimelinePalette().clipInk(CLIP_COLOR, 'rest').content;
    const bars: Bar[] = [];
    const saved: { fillStyle: string; globalAlpha: number }[] = [];
    const context = {
        fillStyle: '',
        globalAlpha: 1,
        fillRect(x: number, y: number, width: number, height: number) {
            if (this.fillStyle === ink.css) {
                const top = (y - SCROLL_Y) * dpr;
                bars.push({
                    edges: [x * dpr, top, (x + width) * dpr, top + height * dpr],
                    alpha: this.globalAlpha * ink.rgba[3],
                });
            }
        },
        createLinearGradient: () => ({ addColorStop: vi.fn() }),
        measureText: () => ({ width: 10 }),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        arc: vi.fn(),
        arcTo: vi.fn(),
        rect: vi.fn(),
        roundRect: vi.fn(),
        clip: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
        strokeRect: vi.fn(),
        fillText: vi.fn(),
        save() {
            saved.push({ fillStyle: this.fillStyle, globalAlpha: this.globalAlpha });
        },
        restore() {
            Object.assign(this, saved.pop());
        },
        setLineDash: vi.fn(),
        translate: vi.fn(),
    };

    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- only the calls drawClip makes
    const canvas = { ctx: context as unknown as CanvasRenderingContext2D, model };
    drawClip(canvas, clip, { trackY: TRACK_TOP, trackHeight, ground: 'lane' });

    return bars;
}

/** The device pixels the WebGPU quads of the clip's notes light: those whose centres they cover. */
function webGpuNoteBars(clip: ClipRenderModel, dpr: number, trackHeight: number): Bar[] {
    const palette = readTimelinePalette();
    const batch = createQuadBatch(512, 4096);
    batch.begin(WIDTH * dpr, HEIGHT * dpr);
    const pass = createWebGpuClipPass({
        batch,
        model,
        palette,
        width: WIDTH * dpr,
        dpr,
        view: { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr },
        now: 0,
        addLabel: vi.fn(),
        binStep: 1,
    });
    const top = (TRACK_TOP - SCROLL_Y) * dpr;
    const row = { color: CLIP_COLOR, muted: false, ground: 'lane' as const, top, height: trackHeight * dpr };
    pass.drawClip(clip, row, { used: { notes: 0, waveform: 0, hints: 0 }, allowed: null });

    const ink = palette.clipInk(CLIP_COLOR, 'rest').content.rgba;
    const lit = (edge: number) => Math.ceil(Math.round(edge * 1000) / 1000 - 0.5);
    const floatsPerQuad = FLOATS_PER_VERTEX * VERTICES_PER_QUAD;
    const bars: Bar[] = [];
    for (let quad = 0; quad < batch.count; quad++) {
        const [x1, y1, red, green, blue, alpha] = batch.data.subarray(quad * floatsPerQuad);
        const isNoteInk = [red, green, blue].every((channel, index) => Math.abs(channel! - ink[index]!) < 1e-6);
        if (!isNoteInk) {
            continue;
        }
        // The fifth vertex is the bottom right corner.
        const [x2, y2] = batch.data.subarray(quad * floatsPerQuad + 4 * FLOATS_PER_VERTEX);
        const toX = (value: number) => lit(((value + 1) / 2) * WIDTH * dpr);
        const toY = (value: number) => lit(((1 - value) / 2) * HEIGHT * dpr);
        bars.push({ edges: [toX(x1!), toY(y1!), toX(x2!), toY(y2!)], alpha: alpha! });
    }
    return bars;
}

const sorted = (bars: Bar[]) =>
    bars.map(({ edges, alpha }) => `${edges.map((value) => Math.round(value)).join()} at ${alpha.toFixed(3)}`).sort();

describe('closed-clip note bars in both renderers', () => {
    beforeEach(applyTimelineTestTokens);
    afterEach(() => {
        removeTimelineTestTokens();
        vi.unstubAllGlobals();
    });

    const cases = [1, 1.5, 2].flatMap((dpr) =>
        [40, TRACK_HEIGHT].flatMap((trackHeight) => [false, true].map((drumNotes) => ({ dpr, trackHeight, drumNotes })))
    );

    it.each(cases)(
        'light the same device pixels at the same alpha at dpr $dpr on a $trackHeight px row, drum $drumNotes',
        ({ dpr, trackHeight, drumNotes }) => {
            vi.stubGlobal('devicePixelRatio', dpr);
            const clip = clipOf(drumNotes);

            const canvas = canvasNoteBars(clip, dpr, trackHeight);

            expect(canvas.length).toBeGreaterThan(3);
            for (const {
                edges: [left, top, right, bottom],
            } of canvas) {
                expect([left, top, right, bottom].map((edge) => Math.abs(edge - Math.round(edge)) < 1e-6)).toEqual([
                    true,
                    true,
                    true,
                    true,
                ]);
                expect(right - left).toBeGreaterThanOrEqual(1 - 1e-6);
            }
            expect(sorted(canvas)).toEqual(sorted(webGpuNoteBars(clip, dpr, trackHeight)));
        }
    );
});
