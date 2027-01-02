import { resolveToken } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';
import { getPianoRollRowTop, getScaleIntervals } from '../../helpers/pianoRollConstants';
import { isShadedRow } from '../../helpers/pianoRollPitchKind';

export const BEATS_PER_BAR = 4;
/** Snap lines nearer to each other than this read as graph paper. */
const MIN_SNAP_LINE_GAP = 12;

export type PianoRollRowColors = { plain: string; shaded: string };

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

/** A grid or ruler line's width: a CSS pixel in whole device pixels. */
export function resolveTimeLineWidth(dpr: number): number {
    return Math.max(1, Math.round(dpr)) / dpr;
}

/** `value` moved onto a whole device pixel, measured from a canvas origin `origin` before it. */
export function toDevicePixel(value: number, dpr: number, origin = 0): number {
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
    /** Device pixels per CSS pixel, for lines that fall on whole device pixels. */
    dpr: number;
    originBeat?: number;
    gridOriginBeat?: number;
};

function drawRows(input: DrawNoteGridInput): void {
    const { ctx, visiblePitches, startPx, widthPx, scaleType, scaleRoot, rowHeight, dpr } = input;
    const scaleIntervals = getScaleIntervals(scaleType);
    const shaded = resolveRowColors().shaded;
    const rowLine = resolveToken('--color-piano-roll-line-row', 'rgba(255, 240, 218, 0.05)');
    const lineWidth = resolveTimeLineWidth(dpr);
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
    const {
        ctx,
        visiblePitches,
        startPx,
        widthPx,
        beatWidth,
        gridSnap,
        rowHeight,
        dpr,
        originBeat = 0,
        gridOriginBeat = 0,
    } = input;
    const barLine = resolveToken('--color-piano-roll-line-bar', 'rgba(255, 240, 218, 0.24)');
    const beatLine = resolveToken('--color-piano-roll-line-beat', 'rgba(255, 240, 218, 0.09)');
    const snapLine = resolveToken('--color-piano-roll-line-snap', 'rgba(255, 240, 218, 0.03)');
    const height = visiblePitches.length * rowHeight;
    const stepsPerBeat = resolveSnapStepsPerBeat({ beatWidth, gridSnap });
    const lineWidth = resolveTimeLineWidth(dpr);

    const songOrigin = Number.isFinite(gridOriginBeat) ? gridOriginBeat : 0;
    const firstSongBeat = Math.floor(startPx / beatWidth + originBeat + songOrigin);
    const lastSongBeat = Math.ceil((startPx + widthPx) / beatWidth + originBeat + songOrigin);
    for (let songBeat = firstSongBeat; songBeat <= lastSongBeat; songBeat++) {
        const x = beatToPianoRollX(songBeat - songOrigin, beatWidth, originBeat);
        const isBar = ((songBeat % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR === 0;
        const beatLineX = toDevicePixel(x, dpr);
        if (beatLineX >= 0) {
            ctx.fillStyle = isBar ? barLine : beatLine;
            ctx.fillRect(beatLineX, 0, lineWidth, height);
        }

        ctx.fillStyle = snapLine;
        for (let step = 1; step < stepsPerBeat; step++) {
            const snapLineX = toDevicePixel(x + (step * beatWidth) / stepsPerBeat, dpr);
            if (snapLineX >= 0) {
                ctx.fillRect(snapLineX, 0, lineWidth, height);
            }
        }
    }
}

export function drawNoteGrid(input: DrawNoteGridInput): void {
    drawRows(input);
    drawTimeLines(input);
}
