import { resolveToken } from '#/utils/UI/resolveToken';

import { beatToPianoRollX } from '../../helpers/audibleNoteWindow';

import { parseShare } from './notePalette';
import { type PianoRollClipWindow, type ViewportRange } from './pianoRollGeometry';

const WASH_ALPHA = 0.06;

const resolveInk = (): string => resolveToken('--color-piano-roll-ink', '#f0ece7');

export type DrawSilentRegionsInput = {
    ctx: CanvasRenderingContext2D;
    window: PianoRollClipWindow | undefined;
    beatWidth: number;
    view: ViewportRange;
    noteAreaHeight: number;
    originBeat?: number;
};

/**
 * Dim the part of the grid whose notes playback skips, with a 1px line at each
 * edge of the audible window. Paint only: the canvas never takes pointer events.
 */
export function drawSilentRegions(input: DrawSilentRegionsInput): void {
    const { ctx, window, beatWidth, view, noteAreaHeight, originBeat = 0 } = input;
    if (!window) {
        return;
    }
    const startPx = beatToPianoRollX(window.startBeat, beatWidth, originBeat);
    const endPx = beatToPianoRollX(window.endBeat, beatWidth, originBeat);
    ctx.save();
    ctx.globalAlpha = parseShare(resolveToken('--piano-roll-silent-share', '59%'), 0.59);
    ctx.fillStyle = resolveToken('--color-piano-roll-silent', '#000000');
    const beforeLeftPx = Math.max(0, view.leftPx);
    if (startPx > beforeLeftPx) {
        ctx.fillRect(beforeLeftPx, 0, startPx - beforeLeftPx, noteAreaHeight);
    }
    const afterLeftPx = Math.max(endPx, view.leftPx);
    if (view.rightPx > afterLeftPx) {
        ctx.fillRect(afterLeftPx, 0, view.rightPx - afterLeftPx, noteAreaHeight);
    }
    ctx.globalAlpha = 0.3;
    ctx.fillStyle = resolveInk();
    for (const edgePx of [startPx, endPx]) {
        if (edgePx > 0 && edgePx >= view.leftPx && edgePx <= view.rightPx) {
            ctx.fillRect(edgePx, 0, 1, noteAreaHeight);
        }
    }
    ctx.restore();
}

export type DrawStepCursorInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    stepBeat: number;
    stepPitch: number;
    beatWidth: number;
    gridSnap: number;
    view: ViewportRange;
    noteAreaHeight: number;
    rowHeight: number;
    originBeat?: number;
};

export function drawStepCursor(input: DrawStepCursorInput): void {
    const {
        ctx,
        pitchToRow,
        stepBeat,
        stepPitch,
        beatWidth,
        gridSnap,
        view,
        noteAreaHeight,
        rowHeight,
        originBeat = 0,
    } = input;
    const sx = beatToPianoRollX(stepBeat, beatWidth, originBeat);
    const row = pitchToRow.get(stepPitch) ?? -1;

    ctx.save();
    ctx.globalAlpha = WASH_ALPHA;
    ctx.fillStyle = resolveInk();
    // Row highlight, across the drawn slice rather than the whole arrangement.
    if (row !== -1) {
        ctx.fillRect(view.leftPx, row * rowHeight, view.rightPx - view.leftPx, rowHeight);
    }
    ctx.fillRect(sx, 0, gridSnap * beatWidth, noteAreaHeight);
    ctx.restore();

    ctx.strokeStyle = resolveToken('--color-playhead', '#f6d3a0');
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, noteAreaHeight);
    ctx.stroke();
    ctx.setLineDash([]);
}

export function drawRubberBand(
    ctx: CanvasRenderingContext2D,
    rb: { x: number; y: number; w: number; h: number } | null
): void {
    if (!rb) {
        return;
    }
    const ink = resolveInk();
    ctx.save();
    ctx.globalAlpha = WASH_ALPHA;
    ctx.fillStyle = ink;
    ctx.fillRect(rb.x, rb.y, rb.w, rb.h);
    ctx.restore();

    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(rb.x, rb.y, rb.w, rb.h);
    ctx.setLineDash([]);
}
