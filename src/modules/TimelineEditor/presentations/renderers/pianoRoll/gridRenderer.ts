import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { RULER_HEIGHT, getPianoRollRowTop, getScaleIntervals } from '../../helpers/pianoRollConstants';
import { isShadedRow } from '../../helpers/pianoRollPitchKind';

const BEATS_PER_BAR = 4;
const BEAT_TICK_HEIGHT = 5;
const RULER_LABEL_INSET = 4;
const RULER_LABEL_BASELINE = 13;
/** Below this beat width the beat numbers would run into each other. */
const BEAT_NUMBER_MIN_BEAT_WIDTH = 48;
/** Snap lines nearer to each other than this read as graph paper. */
const MIN_SNAP_LINE_GAP = 12;

type PianoRollRowColors = { plain: string; shaded: string };

export function resolveRowColors(): PianoRollRowColors {
    return {
        plain: resolveToken('--color-piano-roll-row', '#141210'),
        shaded: resolveToken('--color-piano-roll-row-shaded', '#060505'),
    };
}

export function drawBackground(ctx: CanvasRenderingContext2D, width: number, height: number): void {
    ctx.fillStyle = resolveRowColors().plain;
    ctx.fillRect(0, 0, width, height);
}

export type DrawBeatRulerInput = {
    ctx: CanvasRenderingContext2D;
    startPx: number;
    widthPx: number;
    beatWidth: number;
    /** Device pixels per CSS pixel. */
    dpr: number;
};

/**
 * Draws the ruler across `[startPx, startPx + widthPx)` of content space. The
 * caller has already translated the context to content coordinates.
 */
export function drawBeatRuler(input: DrawBeatRulerInput): void {
    const { ctx, startPx, widthPx, beatWidth, dpr } = input;
    // The canvas holds whole device pixels, so its height is not always the ruler's nominal one.
    const height = toDevicePixel(RULER_HEIGHT, dpr);
    const lineWidth = resolveTimeLineWidth(dpr);
    ctx.fillStyle = resolveToken('--color-piano-roll-ruler', '#080707');
    ctx.fillRect(startPx, 0, widthPx, height);

    const lineInk = resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)');
    const barNumberInk = resolveToken('--color-piano-roll-bar-number', '#f0ece7');
    const beatNumberInk = resolveToken('--color-piano-roll-beat-number', '#88837d');
    ctx.font = canvasFont({ family: 'sans', sizePx: 11 });

    // Starting at a bar line keeps a number that reaches into the slice from its left.
    const firstBeat = Math.max(0, Math.floor(startPx / beatWidth / BEATS_PER_BAR) * BEATS_PER_BAR);
    const lastBeat = Math.ceil((startPx + widthPx) / beatWidth);
    for (let beat = firstBeat; beat <= lastBeat; beat++) {
        const x = toDevicePixel(beat * beatWidth, dpr);
        const barNumber = Math.floor(beat / BEATS_PER_BAR) + 1;
        const beatInBar = beat % BEATS_PER_BAR;

        ctx.fillStyle = lineInk;
        if (beatInBar === 0) {
            ctx.fillRect(x, 0, lineWidth, height);
            ctx.fillStyle = barNumberInk;
            ctx.fillText(String(barNumber), x + RULER_LABEL_INSET, RULER_LABEL_BASELINE);
            continue;
        }
        ctx.fillRect(x, height - BEAT_TICK_HEIGHT, lineWidth, BEAT_TICK_HEIGHT);
        if (beatWidth >= BEAT_NUMBER_MIN_BEAT_WIDTH) {
            ctx.fillStyle = beatNumberInk;
            ctx.fillText(`${barNumber}.${beatInBar + 1}`, x + RULER_LABEL_INSET, RULER_LABEL_BASELINE);
        }
    }
}

type SnapStepsInput = { beatWidth: number; gridSnap: number };

/** How many snap steps of a beat get a line: halved while the lines would crowd, none if it can't be. */
export function resolveSnapStepsPerBeat({ beatWidth, gridSnap }: SnapStepsInput): number {
    let steps = 1;
    if (gridSnap < 1) {
        steps = Math.round(1 / gridSnap);
    }
    while (steps > 1 && beatWidth / steps < MIN_SNAP_LINE_GAP) {
        if (steps % 2 !== 0) {
            return 1;
        }
        steps /= 2;
    }
    return steps;
}

/** The row and snap lines' width: the theme's, but never under one device pixel. */
function resolveFineLineWidth(dpr: number): number {
    const token = parseFloat(resolveToken('--piano-roll-fine-line-width', '1px'));
    let width = 1;
    if (Number.isFinite(token)) {
        width = token;
    }
    return Math.max(1, Math.round(width * dpr)) / dpr;
}

/** A bar, beat or ruler line's width: a CSS pixel in whole device pixels. */
function resolveTimeLineWidth(dpr: number): number {
    return Math.max(1, Math.round(dpr)) / dpr;
}

/** `value` moved onto a whole device pixel, measured from a canvas origin `origin` before it. */
function toDevicePixel(value: number, dpr: number, origin = 0): number {
    return Math.round((value + origin) * dpr) / dpr - origin;
}

/** Row shading, row lines and time lines across `[startPx, startPx + widthPx)`. */
export type DrawNoteGridInput = {
    ctx: CanvasRenderingContext2D;
    visiblePitches: readonly number[];
    startPx: number;
    widthPx: number;
    beatWidth: number;
    gridSnap: number;
    scaleType: string;
    scaleRoot: number;
    rowHeight: number;
    /** Device pixels per CSS pixel, for the lines that are thinner than a CSS pixel. */
    dpr: number;
};

function drawRows(input: DrawNoteGridInput): void {
    const { ctx, visiblePitches, startPx, widthPx, scaleType, scaleRoot, rowHeight, dpr } = input;
    const scaleIntervals = getScaleIntervals(scaleType);
    const shaded = resolveRowColors().shaded;
    const rowLine = resolveToken('--color-piano-roll-line-row', 'rgba(255, 240, 218, 0.05)');
    const lineWidth = resolveFineLineWidth(dpr);
    // The rows start under the ruler, which counts when finding a whole device pixel.
    const rowsTop = getPianoRollRowTop(0);

    for (const [row, pitch] of visiblePitches.entries()) {
        const y = row * rowHeight;
        if (isShadedRow({ pitch, scaleIntervals, scaleRoot })) {
            ctx.fillStyle = shaded;
            ctx.fillRect(startPx, y, widthPx, rowHeight);
        }
        ctx.fillStyle = rowLine;
        ctx.fillRect(startPx, toDevicePixel(y + rowHeight - lineWidth, dpr, rowsTop), widthPx, lineWidth);
    }
}

function drawTimeLines(input: DrawNoteGridInput): void {
    const { ctx, visiblePitches, startPx, widthPx, beatWidth, gridSnap, rowHeight, dpr } = input;
    const barLine = resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)');
    const beatLine = resolveToken('--color-piano-roll-line-beat', 'rgba(255, 240, 218, 0.09)');
    const snapLine = resolveToken('--color-piano-roll-line-snap', 'rgba(255, 240, 218, 0.03)');
    const height = visiblePitches.length * rowHeight;
    const stepsPerBeat = resolveSnapStepsPerBeat({ beatWidth, gridSnap });
    const lineWidth = resolveFineLineWidth(dpr);
    const timeLineWidth = resolveTimeLineWidth(dpr);

    const firstBeat = Math.max(0, Math.floor(startPx / beatWidth));
    const lastBeat = Math.ceil((startPx + widthPx) / beatWidth);
    for (let beat = firstBeat; beat <= lastBeat; beat++) {
        const x = beat * beatWidth;
        ctx.fillStyle = beat % BEATS_PER_BAR === 0 ? barLine : beatLine;
        ctx.fillRect(toDevicePixel(x, dpr), 0, timeLineWidth, height);

        ctx.fillStyle = snapLine;
        for (let step = 1; step < stepsPerBeat; step++) {
            ctx.fillRect(toDevicePixel(x + (step * beatWidth) / stepsPerBeat, dpr), 0, lineWidth, height);
        }
    }
}

export function drawNoteGrid(input: DrawNoteGridInput): void {
    drawRows(input);
    drawTimeLines(input);
}
