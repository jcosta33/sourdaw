import { resolveToken } from '#/utils/UI/resolveToken';

import { type PianoRollClipWindow, type ViewportRange } from './pianoRollGeometry';

export type DrawSilentRegionsInput = {
    ctx: CanvasRenderingContext2D;
    window: PianoRollClipWindow | undefined;
    beatWidth: number;
    view: ViewportRange;
    noteAreaHeight: number;
};

/**
 * Dim the part of the grid whose notes playback skips, with a 1px line at each
 * edge of the audible window. Paint only: the canvas never takes pointer events.
 */
export function drawSilentRegions(input: DrawSilentRegionsInput): void {
    const { ctx, window, beatWidth, view, noteAreaHeight } = input;
    if (!window) {
        return;
    }
    const startPx = window.startBeat * beatWidth;
    const endPx = window.endBeat * beatWidth;
    ctx.save();
    ctx.globalAlpha = 0.55;
    ctx.fillStyle = resolveToken('--color-bg-panel', '#111111');
    const beforeLeftPx = Math.max(0, view.leftPx);
    if (startPx > beforeLeftPx) {
        ctx.fillRect(beforeLeftPx, 0, startPx - beforeLeftPx, noteAreaHeight);
    }
    const afterLeftPx = Math.max(endPx, view.leftPx);
    if (view.rightPx > afterLeftPx) {
        ctx.fillRect(afterLeftPx, 0, view.rightPx - afterLeftPx, noteAreaHeight);
    }
    ctx.globalAlpha = 0.8;
    ctx.fillStyle = resolveToken('--color-accent-amber', '#c4aa5f');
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
};

export function drawStepCursor(input: DrawStepCursorInput): void {
    const { ctx, pitchToRow, stepBeat, stepPitch, beatWidth, gridSnap, view, noteAreaHeight, rowHeight } = input;
    const sx = stepBeat * beatWidth;
    const row = pitchToRow.get(stepPitch) ?? -1;

    // Row highlight, across the drawn slice rather than the whole arrangement.
    if (row !== -1) {
        const sy = row * rowHeight;
        ctx.fillStyle = 'rgba(160, 90, 120, 0.15)';
        ctx.fillRect(view.leftPx, sy, view.rightPx - view.leftPx, rowHeight);
    }

    // Column highlight
    ctx.strokeStyle = 'rgba(160, 90, 120, 0.6)';
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, noteAreaHeight);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;

    ctx.fillStyle = 'rgba(160, 90, 120, 0.08)';
    const stepW = gridSnap * beatWidth;
    ctx.fillRect(sx, 0, stepW, noteAreaHeight);
}

export type DrawPreviewInput = {
    ctx: CanvasRenderingContext2D;
    pitchToRow: Map<number, number>;
    beatWidth: number;
    preview: { beat: number; pitch: number; duration: number } | null;
    rowHeight: number;
};

export function drawPreview(input: DrawPreviewInput): void {
    const { ctx, pitchToRow, beatWidth, preview, rowHeight } = input;
    if (!preview) {
        return;
    }
    const dpRow = pitchToRow.get(preview.pitch) ?? -1;
    if (dpRow === -1) {
        return;
    }
    const dpX = preview.beat * beatWidth;
    const dpY = dpRow * rowHeight;
    const dpW = preview.duration * beatWidth;

    ctx.fillStyle = 'rgba(200, 190, 170, 0.3)';
    ctx.beginPath();
    ctx.roundRect(dpX + 1, dpY + 1, Math.max(4, dpW - 2), rowHeight - 2, 2);
    ctx.fill();
    ctx.strokeStyle = 'rgba(200, 190, 170, 0.7)';
    ctx.lineWidth = 1;
    ctx.stroke();
}

export function drawRubberBand(
    ctx: CanvasRenderingContext2D,
    rb: { x: number; y: number; w: number; h: number } | null
): void {
    if (!rb) {
        return;
    }
    ctx.fillStyle = 'rgba(180, 170, 160, 0.12)';
    ctx.fillRect(rb.x, rb.y, rb.w, rb.h);
    ctx.strokeStyle = 'rgba(180, 170, 160, 0.5)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(rb.x, rb.y, rb.w, rb.h);
    ctx.setLineDash([]);
}
