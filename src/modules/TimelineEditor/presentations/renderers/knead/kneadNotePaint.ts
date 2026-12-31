import { type NoteBlob } from '#/modules/Knead/stores';
import { nearestScaleSemitoneCents } from '#/utils/Music/MusicalScale';

import { getScaleIntervals } from '../../helpers/pianoRollConstants';
import { isShadedRow } from '../../helpers/pianoRollPitchKind';
import {
    type KneadNoteBox,
    type KneadView,
    getKneadNoteBox,
    isMovedKneadBlob,
    kneadCentsToY,
    kneadSecondsToX,
    sungCentsOf,
} from '../../views/ClipView/knead/kneadEditorModel';

import { type KneadPalette } from './kneadPalette';

const CORNER = 2;
/** A note this close to its target stays hollow; from there it fills up to full at the second figure. */
const FILL_FROM_CENTS = 8;
const FILL_SPAN_CENTS = 38;
const EMPTIEST_FILL = 0.1;
/** Above this strength the voice is drawn in the curve-on-fill colour. */
const CURVE_ON_FILL_STRENGTH = 0.45;
export const KNEAD_OUT_OF_TUNE_CENTS = 25;

export type KneadScale = { keyRoot: number; scaleName: string };

export type KneadNotePaint = {
    ctx: CanvasRenderingContext2D;
    view: KneadView;
    palette: KneadPalette;
    scale: KneadScale;
};

/** How far a note stands from the nearest note of the scale, in whole cents. */
export function kneadOffCents(cents: number, { keyRoot, scaleName }: KneadScale): number {
    return Math.round(cents - nearestScaleSemitoneCents(cents, keyRoot, scaleName));
}

function kneadFillStrength(offCents: number): number {
    const reach = Math.max(0, Math.min(1, (Math.abs(offCents) - FILL_FROM_CENTS) / FILL_SPAN_CENTS));
    return EMPTIEST_FILL + (1 - EMPTIEST_FILL) * reach;
}

export function isShadedKneadPitch(pitch: number, { keyRoot, scaleName }: KneadScale): boolean {
    return isShadedRow({ pitch, scaleIntervals: getScaleIntervals(scaleName), scaleRoot: keyRoot });
}

function traceBox(ctx: CanvasRenderingContext2D, box: KneadNoteBox, inset: number): void {
    ctx.beginPath();
    ctx.roundRect(box.x + inset, box.y + inset, box.width - 2 * inset, box.height - 2 * inset, CORNER);
}

// The curve is drawn across the whole note, so a note the window cuts keeps its shape.
function strokeCurve({ ctx, view }: KneadNotePaint, blob: NoteBlob, cents: number): void {
    const count = blob.pitchCurveCents.length;
    if (count === 0) {
        return;
    }
    const startX = kneadSecondsToX(view, blob.startTime);
    const step = (kneadSecondsToX(view, blob.endTime) - startX) / count;
    ctx.beginPath();
    for (const [index, offset] of blob.pitchCurveCents.entries()) {
        const x = startX + index * step;
        const y = kneadCentsToY(view, cents + offset);
        if (index === 0) {
            ctx.moveTo(x, y);
        } else {
            ctx.lineTo(x, y);
        }
    }
    ctx.stroke();
}

function drawSungNote(paint: KneadNotePaint, blob: NoteBlob): void {
    const { ctx, view, palette, scale } = paint;
    const sung = sungCentsOf(blob);
    const box = getKneadNoteBox(blob, sung, view);
    if (!box) {
        return;
    }
    let color = palette.softOnRow;
    if (isShadedKneadPitch(Math.round(sung / 100), scale)) {
        color = palette.softOnShadedRow;
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    traceBox(ctx, box, 0.5);
    ctx.stroke();
    ctx.setLineDash([]);
    strokeCurve(paint, blob, sung);
}

function drawVoice(paint: KneadNotePaint, blob: NoteBlob, box: KneadNoteBox, strength: number): void {
    const { ctx, view, palette } = paint;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, view.width, view.height);
    ctx.rect(box.x, box.y, box.width, box.height);
    ctx.clip('evenodd');
    ctx.strokeStyle = palette.line;
    ctx.lineWidth = 1;
    strokeCurve(paint, blob, blob.pitchCenterCents);
    ctx.restore();

    ctx.save();
    ctx.beginPath();
    ctx.rect(box.x + 1, box.y + 1, box.width - 2, box.height - 2);
    ctx.clip();
    ctx.strokeStyle = strength > CURVE_ON_FILL_STRENGTH ? palette.tokens.curveOnFill : palette.line;
    ctx.lineWidth = 1.3;
    strokeCurve(paint, blob, blob.pitchCenterCents);
    ctx.restore();
}

/** The narrowest a note is drawn, with room for its outline. */
const LEAST_DRAWN_WIDTH = 5;

/** Whether any of a note, where it stands, where it was sung, its curves or its target, is on the display. */
function isNoteInView({ view, scale }: KneadNotePaint, blob: NoteBlob): boolean {
    // A note is drawn from the window's start, so its least width counts from there.
    const startX = kneadSecondsToX(view, Math.max(blob.startTime, view.window.startSeconds));
    const endX = Math.max(kneadSecondsToX(view, blob.endTime), startX + LEAST_DRAWN_WIDTH);
    if (endX < 0 || startX > view.width) {
        return false;
    }
    const target = nearestScaleSemitoneCents(blob.pitchCenterCents, scale.keyRoot, scale.scaleName);
    const pitches = [blob.pitchCenterCents, sungCentsOf(blob), target];
    const swing = blob.pitchCurveCents.reduce((most, offset) => Math.max(most, Math.abs(offset)), 0);
    const top = kneadCentsToY(view, Math.max(...pitches) + swing) - view.rowHeight;
    const bottom = kneadCentsToY(view, Math.min(...pitches) - swing) + view.rowHeight;
    return bottom >= 0 && top <= view.height;
}

export function drawKneadNote(paint: KneadNotePaint, blob: NoteBlob): void {
    const { ctx, view, palette, scale } = paint;
    if (!isNoteInView(paint, blob)) {
        return;
    }
    const box = getKneadNoteBox(blob, blob.pitchCenterCents, view);
    if (isMovedKneadBlob(blob)) {
        drawSungNote(paint, blob);
    }
    if (!box) {
        return;
    }
    const off = kneadOffCents(blob.pitchCenterCents, scale);
    const strength = kneadFillStrength(off);

    ctx.fillStyle = palette.fill(strength);
    traceBox(ctx, box, 0);
    ctx.fill();
    ctx.strokeStyle = blob.voicedConfidence > 0.5 ? palette.edge : palette.quietEdge;
    ctx.lineWidth = 1;
    traceBox(ctx, box, 0.5);
    ctx.stroke();

    drawVoice(paint, blob, box, strength);

    if (Math.abs(off) >= KNEAD_OUT_OF_TUNE_CENTS) {
        const target = nearestScaleSemitoneCents(blob.pitchCenterCents, scale.keyRoot, scale.scaleName);
        ctx.fillStyle = palette.tokens.ink;
        ctx.fillRect(box.x, Math.round(kneadCentsToY(view, target)), box.width, 1);
    }
}
