import { canvasFont } from '#/utils/UI/canvasFont';
import { resolveToken } from '#/utils/UI/resolveToken';

import { RULER_HEIGHT, getScaleIntervals } from '../../helpers/pianoRollConstants';

export type PianoRollGridContext = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;

export function drawBackground(ctx: OffscreenCanvasRenderingContext2D, width: number, height: number): void {
    ctx.fillStyle = resolveToken('--color-bg-overlay', '#151515');
    ctx.fillRect(0, 0, width, height);
}

/**
 * Draws the ruler across `[startPx, startPx + widthPx)` of content space. The
 * caller has already translated the context to content coordinates, so the
 * loop below runs over the beats in that slice rather than from beat zero —
 * the window may start anywhere in the arrangement.
 */
export type DrawBeatRulerInput = {
    ctx: PianoRollGridContext;
    startPx: number;
    widthPx: number;
    beatWidth: number;
    gridSnap: number;
};

export function drawBeatRuler(input: DrawBeatRulerInput): void {
    const { ctx, startPx, widthPx, beatWidth, gridSnap } = input;
    const endPx = startPx + widthPx;
    ctx.fillStyle = resolveToken('--color-bg-panel', '#111111');
    ctx.fillRect(startPx, 0, widthPx, RULER_HEIGHT);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.beginPath();
    ctx.moveTo(startPx, RULER_HEIGHT);
    ctx.lineTo(endPx, RULER_HEIGHT);
    ctx.stroke();

    const firstBeat = Math.max(0, Math.floor(startPx / beatWidth));
    const lastBeat = Math.ceil(endPx / beatWidth);
    for (let beat = firstBeat; beat <= lastBeat; beat++) {
        const x = beat * beatWidth;
        const isBar = beat % 4 === 0;
        if (isBar) {
            const barNum = Math.floor(beat / 4) + 1;
            ctx.fillStyle = 'rgba(255,255,255,0.55)';
            ctx.font = canvasFont({ family: 'sans', sizePx: 9 });
            ctx.fillText(String(barNum), x + 3, 12);
            ctx.strokeStyle = 'rgba(255,255,255,0.2)';
            ctx.beginPath();
            ctx.moveTo(x, 14);
            ctx.lineTo(x, RULER_HEIGHT);
            ctx.stroke();
        } else {
            ctx.strokeStyle = 'rgba(255,255,255,0.1)';
            ctx.beginPath();
            ctx.moveTo(x, 16);
            ctx.lineTo(x, RULER_HEIGHT);
            ctx.stroke();
        }
        if (gridSnap < 1) {
            const subdivisions = Math.round(1 / gridSnap);
            for (let sub = 1; sub < subdivisions; sub++) {
                const sx = x + (sub * beatWidth) / subdivisions;
                ctx.strokeStyle = 'rgba(255,255,255,0.04)';
                ctx.beginPath();
                ctx.moveTo(sx, 19);
                ctx.lineTo(sx, RULER_HEIGHT);
                ctx.stroke();
            }
        }
    }
}

/** Row shading and beat lines across `[startPx, startPx + widthPx)`. */
export type DrawNoteGridInput = {
    ctx: PianoRollGridContext;
    visiblePitches: readonly number[];
    startPx: number;
    widthPx: number;
    beatWidth: number;
    gridSnap: number;
    scaleType: string;
    scaleRoot: number;
    rowHeight: number;
};

export function drawNoteGrid(input: DrawNoteGridInput): void {
    const { ctx, visiblePitches, startPx, widthPx, beatWidth, gridSnap, scaleType, scaleRoot, rowHeight } = input;
    const scaleIntervals = getScaleIntervals(scaleType);
    const endPx = startPx + widthPx;
    const subdivisionInk = resolveToken('--color-piano-roll-grid-subdivision', 'rgba(255,255,255,0.02)');
    const blackKeyRowFill = resolveToken('--color-piano-roll-grid-black-key', 'rgba(255,255,255,0.02)');
    const beatInk = resolveToken('--color-piano-roll-grid-beat', 'rgba(255,255,255,0.05)');
    const rowInk = resolveToken('--color-piano-roll-grid-row', 'rgba(255,255,255,0.06)');
    const cRowInk = resolveToken('--color-piano-roll-grid-c-row', 'rgba(255,255,255,0.12)');
    const barInk = resolveToken('--color-piano-roll-grid-bar', 'rgba(255,255,255,0.15)');

    for (let row = 0; row < visiblePitches.length; row++) {
        const pitch = visiblePitches[row];
        if (pitch === undefined) {
            continue;
        }
        const noteIndex = pitch % 12;
        const isBlack = [1, 3, 6, 8, 10].includes(noteIndex);
        const y = row * rowHeight;

        if (isBlack) {
            ctx.fillStyle = blackKeyRowFill;
            ctx.fillRect(startPx, y, widthPx, rowHeight);
        }

        const relativeNote = (noteIndex - scaleRoot + 12) % 12;
        if (!scaleIntervals.includes(relativeNote)) {
            ctx.fillStyle = 'rgba(0,0,0,0.25)';
            ctx.fillRect(startPx, y, widthPx, rowHeight);
        }

        ctx.strokeStyle = rowInk;
        ctx.beginPath();
        ctx.moveTo(startPx, y + rowHeight);
        ctx.lineTo(endPx, y + rowHeight);
        ctx.stroke();

        if (noteIndex === 0) {
            ctx.strokeStyle = cRowInk;
            ctx.beginPath();
            ctx.moveTo(startPx, y + rowHeight);
            ctx.lineTo(endPx, y + rowHeight);
            ctx.stroke();
        }
    }

    const noteAreaHeight = visiblePitches.length * rowHeight;
    const firstBeat = Math.max(0, Math.floor(startPx / beatWidth));
    const lastBeat = Math.ceil(endPx / beatWidth);
    for (let beat = firstBeat; beat <= lastBeat; beat++) {
        const x = beat * beatWidth;
        ctx.strokeStyle = beat % 4 === 0 ? barInk : beatInk;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, noteAreaHeight);
        ctx.stroke();

        if (gridSnap < 1) {
            const subdivisions = Math.round(1 / gridSnap);
            for (let sub = 1; sub < subdivisions; sub++) {
                const sx = x + (sub * beatWidth) / subdivisions;
                ctx.strokeStyle = subdivisionInk;
                ctx.beginPath();
                ctx.moveTo(sx, 0);
                ctx.lineTo(sx, noteAreaHeight);
                ctx.stroke();
            }
        }
    }
}
