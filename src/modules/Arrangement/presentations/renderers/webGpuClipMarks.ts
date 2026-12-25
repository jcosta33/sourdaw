/** A clip's name, loop marks and fades as WebGPU quads and labels. */

import {
    fadeInEndY,
    fadeInStartY,
    fadeOutEndY,
    fadeOutStartY,
    type FadeLine,
    FADE_WEDGE_ALPHA,
    lineYAt,
    MIN_SEAM_SPACING_CSS_PX,
    resolveClipSeams,
    SEAM_DASH_CSS_PX,
    seamStroke,
    thinMarkPixels,
} from './clipAppearance';
import { computeClipLabelLayout } from './clipLabel';
import { clipGapPixels } from './timelineRows';
import { dashedColumn } from './webGpuClipBody';
import { type ClipPass, type DrawnClip, type TimelineLabel } from './webGpuClipPassTypes';

const LOOP_ARC_SEGMENTS = 8;

/** The cuts down a clip's sides, opaque however faded the clip is. */
export function drawSideCuts({ batch, dpr }: ClipPass, { box, ground, cutLeft, cutRight }: DrawnClip): void {
    const cut = clipGapPixels(dpr);
    batch.ink(ground.rgba);
    if (cutLeft) {
        batch.rect(box.left, box.top, box.left + cut, box.bottom);
    }
    if (cutRight) {
        batch.rect(box.right - cut, box.top, box.right, box.bottom);
    }
}

/** Queue the clip's name and give where its text ends, in device px, or null when it is not drawn. */
export function addName(
    { addLabel, dpr }: ClipPass,
    { box, trackTop, nameRoom }: DrawnClip,
    { text, font, fill }: Pick<TimelineLabel, 'text' | 'font' | 'fill'>
): number | null {
    // The shared layout works in CSS px; this pass works in device px.
    const layout = computeClipLabelLayout({
        clipXCssPx: box.left / dpr,
        clipWidthCssPx: nameRoom,
        trackYCssPx: trackTop / dpr,
    });
    if (!layout.visible) {
        return null;
    }
    const { xCssPx, baselineYCssPx, maxWidthCssPx } = layout;
    const textWidth = addLabel({ text, font, fill, xCssPx, baselineYCssPx, maxWidthCssPx });
    return textWidth > 0 ? (xCssPx + textWidth) * dpr : null;
}

function drawLoopSeams(pass: ClipPass, { clip, box, ink, fade }: DrawnClip): void {
    const { model, dpr, width, batch } = pass;
    const { firstBeat, step, count } = resolveClipSeams(clip);
    const pixelsPerBeat = model.pixelsPerBeat * dpr;
    const spacing = step * pixelsPerBeat;
    if (count === 0 || spacing < MIN_SEAM_SPACING_CSS_PX * dpr) {
        return;
    }
    const firstX = box.from + (firstBeat - clip.startBeat) * pixelsPerBeat;
    const stroke = seamStroke(spacing / dpr);
    const dash = SEAM_DASH_CSS_PX * dpr;
    // A solid seam is a single dash the height of the clip.
    const length = stroke.solid ? box.bottom - box.top : dash;
    const dashes = { thickness: 0, dash: length, period: length + dash };
    const first = Math.max(0, Math.floor(-firstX / spacing));

    batch.ink(ink.content.rgba, fade.content * stroke.alphaShare);
    for (let seam = first; seam < count && firstX + seam * spacing < Math.min(box.right, width); seam++) {
        const x = firstX + seam * spacing;
        dashes.thickness = Math.min(thinMarkPixels(dpr), box.right - x);
        dashedColumn(pass, x, box, dashes);
    }
}

/** The loop seams of a clip and, where there is room, the loop sign in its top right corner. */
export function drawLoopMarks(pass: ClipPass, drawn: DrawnClip): void {
    drawLoopSeams(pass, drawn);

    const { dpr, width, batch } = pass;
    const { box, ink, fade } = drawn;
    if (box.to - box.from < 30 * dpr || box.right - 16 * dpr > width) {
        return;
    }
    const radius = 4 * dpr;
    const centerX = box.right - 12 * dpr;
    const centerY = box.top + 7 * dpr;
    const step = (Math.PI * 1.4) / LOOP_ARC_SEGMENTS;

    batch.ink(ink.content.rgba, fade.content);
    batch.lineWidth(thinMarkPixels(1.2 * dpr));
    for (let index = 0; index < LOOP_ARC_SEGMENTS; index++) {
        const from = Math.PI * 0.8 + index * step;
        batch.line(
            centerX + Math.cos(from) * radius,
            centerY + Math.sin(from) * radius,
            centerX + Math.cos(from + step) * radius,
            centerY + Math.sin(from + step) * radius
        );
    }
    const tipX = centerX + radius * 0.7;
    const tipY = centerY - radius * 0.7;
    batch.line(tipX - 2 * dpr, tipY - 2 * dpr, tipX, tipY);
    batch.line(tipX, tipY, tipX - 2 * dpr, tipY + 2 * dpr);
}

/**
 * The darkened wedge above a fade line and the line itself. An inner end at full gain folds the
 * wedge's fourth corner onto the edge's.
 */
function drawFade(pass: ClipPass, { box, ink, fade }: DrawnClip, fadeLine: FadeLine): void {
    const { fromX, toX } = fadeLine;
    const { batch, palette, dpr } = pass;
    const edgeX = Math.min(box.right, Math.max(box.left, fromX));
    const innerX = Math.min(box.right, Math.max(box.left, toX));
    const edgeY = lineYAt(edgeX, fadeLine);
    const innerY = lineYAt(innerX, fadeLine);
    const cutInside = innerY > box.top;

    batch.ink(palette.lane.rgba, fade.content * FADE_WEDGE_ALPHA);
    batch.topEdge(edgeX, box.top, innerX, box.top);
    batch.bottomEdge(edgeX, edgeY, cutInside ? innerX : edgeX, cutInside ? innerY : edgeY);
    batch.ink(ink.content.rgba, fade.content);
    batch.lineWidth(thinMarkPixels(dpr));
    batch.line(edgeX, edgeY, innerX, innerY);
}

export function drawFades(pass: ClipPass, drawn: DrawnClip): void {
    const { clip, box } = drawn;
    const length = box.to - box.from;
    const perBeat = pass.model.pixelsPerBeat * pass.dpr;
    const height = box.bottom - box.top;
    if (clip.fadeInBeats > 0) {
        drawFade(pass, drawn, {
            fromX: box.from,
            fromY: fadeInStartY(clip, box.top, height),
            toX: box.from + Math.min(clip.fadeInBeats * perBeat, length),
            toY: fadeInEndY(clip, box.top, height),
        });
    }
    if (clip.fadeOutBeats > 0) {
        drawFade(pass, drawn, {
            fromX: box.to,
            fromY: fadeOutEndY(clip, box.top, height),
            toX: box.to - Math.min(clip.fadeOutBeats * perBeat, length),
            toY: fadeOutStartY(clip, box.top, height),
        });
    }
}
