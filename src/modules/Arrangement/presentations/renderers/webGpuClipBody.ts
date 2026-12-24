/** A clip's body and outlines as WebGPU quads. */

import {
    CLIP_CORNER_RADIUS_CSS_PX,
    clipCornerInset,
    generatingDashShift,
    GENERATING_DASH_CSS_PX,
    OVERLAP_BODY_ALPHA,
    RESIZE_HANDLE_ALPHA,
    SELECTION_RING_CSS_PX,
    thinMarkPixels,
} from './clipAppearance';
import { forEachBodySegment } from './timelineRows';
import { type ClipInk } from './timelinePalette';
import { type BoxEdges, type ClipBox, type ClipPass, type DrawnClip } from './webGpuClipPassTypes';
import { type QuadBatch } from './webGpuQuadBatch';

/** Dashes `dash` long every `period`, `thickness` across, in device px. */
export type Dashes = { thickness: number; dash: number; period: number };

/** Dashes along the box's foot or top, phased from its left side, only where the canvas shows them. */
function dashedRow({ batch, width }: ClipPass, { left, right }: BoxEdges, y: number, dashes: Dashes): void {
    const { thickness, dash, period } = dashes;
    const last = Math.min(right, width);
    for (let x = left + Math.max(0, Math.floor(-left / period)) * period; x < last; x += period) {
        const from = Math.max(x, left);
        const to = Math.min(x + dash, right);
        if (to > from) {
            batch.rect(from, y, to, y + thickness);
        }
    }
}

export function dashedColumn(
    { batch, width }: ClipPass,
    x: number,
    { top, bottom }: Pick<ClipBox, 'top' | 'bottom'>,
    { thickness, dash, period }: Dashes
): void {
    if (x + thickness <= 0 || x >= width) {
        return;
    }
    for (let y = top; y < bottom; y += period) {
        batch.rect(x, y, x + thickness, Math.min(y + dash, bottom));
    }
}

export function dashedOutline(pass: ClipPass, box: BoxEdges, dashCss: number, gapCss: number): void {
    const { dpr } = pass;
    const thickness = SELECTION_RING_CSS_PX * dpr;
    const dashes = { thickness, dash: dashCss * dpr, period: (dashCss + gapCss) * dpr };
    const { left, right, top, bottom } = box;
    dashedRow(pass, box, top, dashes);
    dashedRow(pass, box, bottom - thickness, dashes);
    dashedColumn(pass, left, box, dashes);
    dashedColumn(pass, right - thickness, box, dashes);
}

/** The dashes of one side, as distances along it, starting from the dash at `phase`. */
type DashRun = { phase: number; dash: number; period: number };

function forEachDash(
    { phase, dash, period }: DashRun,
    first: number,
    last: number,
    mark: (from: number, to: number) => void
): void {
    for (let at = phase - period + Math.floor((first - phase) / period) * period; at < last; at += period) {
        const from = Math.max(at, first);
        const to = Math.min(at + dash, last);
        if (to > from) {
            mark(from, to);
        }
    }
}

/**
 * Dashes that march clockwise round the box from its top left, as a dashed path does in Canvas:
 * right along the top, down, left along the foot, then up.
 */
export function marchingOutline({ batch, width, dpr, now }: ClipPass, box: BoxEdges): void {
    const { left, right, top, bottom } = box;
    const thickness = SELECTION_RING_CSS_PX * dpr;
    const dash = GENERATING_DASH_CSS_PX * dpr;
    const period = dash * 2;
    const shift = generatingDashShift(now) * dpr;
    const across = right - left;
    const down = bottom - top;

    /** The run of the side that starts `before` px round the outline. */
    const runFrom = (before: number): DashRun => ({
        phase: (((shift - before) % period) + period) % period,
        dash,
        period,
    });

    forEachDash(runFrom(0), Math.max(0, -left), Math.min(across, width - left), (from, to) => {
        batch.rect(left + from, top, left + to, top + thickness);
    });
    if (right > 0 && right - thickness < width) {
        forEachDash(runFrom(across), 0, down, (from, to) => batch.rect(right - thickness, top + from, right, top + to));
    }
    forEachDash(runFrom(across + down), Math.max(0, right - width), Math.min(across, right), (from, to) => {
        batch.rect(right - to, bottom - thickness, right - from, bottom);
    });
    if (left + thickness > 0 && left < width) {
        forEachDash(runFrom(across * 2 + down), 0, down, (from, to) => {
            batch.rect(left, bottom - to, left + thickness, bottom - from);
        });
    }
}

/**
 * The part of a rounded clip being written: from `start` to `end`, both counted down from the box's
 * top edge, and from `left` to `right`. One object, aimed before each band.
 */
const band = { start: 0, end: 0, left: 0, right: 0, boxLeft: 0, boxRight: 0, top: 0, height: 0 };

/** Aim the band at the whole width of the box. */
function aimBand(box: ClipBox, start: number, end: number): void {
    band.start = start;
    band.end = end;
    band.left = box.left;
    band.right = box.right;
    band.boxLeft = box.left;
    band.boxRight = box.right;
    band.top = box.top;
    band.height = box.bottom - box.top;
}

/** The rows of the band between two heights of the box, `inset` in from the box's sides. */
function writeSlice(batch: QuadBatch, sliceStart: number, sliceEnd: number, inset: number): void {
    const { top, height } = band;
    const y0 = Math.max(sliceStart, band.start);
    const y1 = Math.min(sliceEnd, band.end);
    const x0 = Math.max(band.boxLeft + inset, band.left);
    const x1 = Math.min(band.boxRight - inset, band.right);
    if (y1 <= y0 || x1 <= x0) {
        return;
    }
    batch.blend(y0 / height, y1 / height);
    batch.rect(x0, top + y0, x1, top + y1);
}

/** Whole device pixels a corner takes off each side of the row `row` rows in from the edge. */
function cornerRowInset(row: number, clipWidth: number, dpr: number): number {
    return Math.round(clipCornerInset(row + 0.5, CLIP_CORNER_RADIUS_CSS_PX * dpr, clipWidth));
}

/**
 * The aimed band, shaded by the batch's gradient from the box's top edge to its bottom one. Only
 * the rows a corner narrows take a quad each; all between them is one quad.
 */
function writeBand({ batch, dpr }: ClipPass): void {
    const { height } = band;
    const clipWidth = band.boxRight - band.boxLeft;
    let rows = 0;
    while (rows < Math.floor(height / 2) && cornerRowInset(rows, clipWidth, dpr) > 0) {
        rows++;
    }
    for (let row = 0; row < rows; row++) {
        writeSlice(batch, row, row + 1, cornerRowInset(row, clipWidth, dpr));
    }
    writeSlice(batch, rows, height - rows, 0);
    for (let row = rows - 1; row >= 0; row--) {
        writeSlice(batch, height - row - 1, height - row, cornerRowInset(row, clipWidth, dpr));
    }
}

/**
 * A band of the body in the batch's gradient, see-through where the clip covers an earlier one.
 * `alpha` is the gradient's.
 */
export function bodyBand(pass: ClipPass, { box, covers }: DrawnClip, start: number, alpha: number): void {
    aimBand(box, start, box.bottom - box.top);
    if (!covers) {
        writeBand(pass);
        return;
    }
    forEachBodySegment(covers, pass.model, pass.dpr, box.left, box.right, (from, to, covering) => {
        pass.batch.alpha(covering ? alpha * OVERLAP_BODY_ALPHA : alpha);
        band.left = from;
        band.right = to;
        writeBand(pass);
    });
}

/** The top line stays solid over the whole clip; only the body under it lets an earlier clip through. */
export function drawBody(pass: ClipPass, drawn: DrawnClip): void {
    const { batch, dpr } = pass;
    const { box, ink, fade } = drawn;
    const line = thinMarkPixels(dpr);

    batch.gradient(ink.edge.rgba, ink.edge.rgba, fade.body);
    aimBand(box, 0, line);
    writeBand(pass);

    batch.gradient(ink.bodyTop.rgba, ink.bodyBottom.rgba, fade.body);
    bodyBand(pass, drawn, line, fade.body);
}

export function drawSelection(pass: ClipPass, box: ClipBox, color: ClipInk['edge']['rgba']): void {
    const { batch, dpr } = pass;
    const { left, right, top, bottom } = box;
    const height = bottom - top;
    const ring = Math.min(SELECTION_RING_CSS_PX * dpr, right - left, height / 2);

    // Bands of the rounded body, so the ring turns the corners the body turns.
    batch.ink(color, 1);
    aimBand(box, 0, ring);
    writeBand(pass);
    aimBand(box, height - ring, height);
    writeBand(pass);
    aimBand(box, ring, height - ring);
    band.right = left + ring;
    writeBand(pass);
    aimBand(box, ring, height - ring);
    band.left = right - ring;
    writeBand(pass);

    if (right - left <= 16 * dpr) {
        return;
    }
    const handleWidth = 4 * dpr;
    const handleHeight = Math.min((bottom - top) * 0.4, 16 * dpr);
    const handleTop = top + (bottom - top - handleHeight) / 2;
    batch.ink(color, RESIZE_HANDLE_ALPHA);
    batch.rect(left + dpr, handleTop, left + dpr + handleWidth, handleTop + handleHeight);
    batch.rect(right - dpr - handleWidth, handleTop, right - dpr, handleTop + handleHeight);
}
