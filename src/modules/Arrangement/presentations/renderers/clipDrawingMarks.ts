/** A clip's loop marks and fades on Canvas 2D. */

import { LOOP_MODULO_NOISE_TOLERANCE, resolveClipLoopPassGrid } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import {
    type FadeLine,
    fadeInEndY,
    fadeInStartY,
    fadeOutEndY,
    fadeOutStartY,
    FADE_WEDGE_ALPHA,
    lineYAt,
    MIN_SEAM_SPACING_CSS_PX,
    SEAM_DASH_CSS_PX,
    seamStroke,
} from './clipAppearance';
import { type DrawnCanvasClip } from './clipDrawingTypes';
import { clipGapPixels } from './timelineRows';

/** The cuts down a clip's sides, opaque however faded the clip is. */
export function drawSideCuts({ ctx, ground, cutLeft, cutRight, left, right, dpr, top, height }: DrawnCanvasClip): void {
    if (!cutLeft && !cutRight) {
        return;
    }
    const cut = clipGapPixels(dpr);
    ctx.globalAlpha = 1;
    ctx.fillStyle = ground.css;
    if (cutLeft) {
        ctx.fillRect(left / dpr, top, cut / dpr, height);
    }
    if (cutRight) {
        ctx.fillRect((right - cut) / dpr, top, cut / dpr, height);
    }
}

function drawLoopIcon({ ctx, ink, right, dpr, top, musicalW }: DrawnCanvasClip): void {
    if (musicalW < 30) {
        return;
    }

    const iconX = right / dpr - 16;
    const iconY = top + 3;
    const size = 8;

    ctx.strokeStyle = ink.content.css;
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(iconX + size / 2, iconY + size / 2, size / 2, Math.PI * 0.8, Math.PI * 2.2);
    ctx.stroke();

    const arrowX = iconX + size * 0.85;
    const arrowY = iconY + size * 0.15;
    ctx.beginPath();
    ctx.moveTo(arrowX - 2, arrowY - 2);
    ctx.lineTo(arrowX, arrowY);
    ctx.lineTo(arrowX - 2, arrowY + 2);
    ctx.stroke();
}

export function drawClipLoopMarkers(drawn: DrawnCanvasClip): void {
    const { ctx, clip, model, ink, right, dpr, top, height, musicalX } = drawn;
    const drawnRight = right / dpr;
    const clipLength = clip.endBeat - clip.startBeat;
    const expansion = projectClipLoopExpansion({
        clipDurationBeats: clipLength,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const loopLen = expansion.loopLengthBeats;
    const grid = resolveClipLoopPassGrid({
        startBeat: clip.startBeat,
        endBeat: clip.endBeat,
        loopOriginBeat: clip.loopOriginBeat,
        loopEnabled: true,
        loopLengthBeats: loopLen,
        iterationCount: expansion.iterationCount,
    });

    const { pixelsPerBeat } = model;
    const loopPixels = loopLen * pixelsPerBeat;
    if (loopPixels < MIN_SEAM_SPACING_CSS_PX) {
        drawLoopIcon(drawn);
        return;
    }
    const visibleRight = (model.viewportEndBeat - model.viewportStartBeat) * pixelsPerBeat;

    const stroke = seamStroke(loopPixels);
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = alpha * stroke.alphaShare;
    ctx.strokeStyle = ink.content.css;
    ctx.lineWidth = 1;
    ctx.setLineDash(stroke.solid ? [] : [SEAM_DASH_CSS_PX, SEAM_DASH_CSS_PX]);

    for (let pass = 1; pass < grid.passCount; pass++) {
        const seamBeat = grid.firstPassStartBeat + pass * loopLen;
        if (seamBeat <= clip.startBeat + LOOP_MODULO_NOISE_TOLERANCE) {
            continue;
        }
        if (seamBeat >= clip.endBeat - LOOP_MODULO_NOISE_TOLERANCE) {
            break;
        }
        const markerX = musicalX + (seamBeat - clip.startBeat) * pixelsPerBeat;
        if (markerX >= Math.min(drawnRight, visibleRight)) {
            break;
        }
        if (markerX >= 0) {
            ctx.beginPath();
            ctx.moveTo(markerX, top);
            ctx.lineTo(markerX, top + height);
            ctx.stroke();
        }
    }

    ctx.setLineDash([]);
    ctx.globalAlpha = alpha;

    drawLoopIcon(drawn);
}

/** Rewritten for each fade, so none is made per fade. */
const fadeLine: FadeLine = { fromX: 0, fromY: 0, toX: 0, toY: 0 };

/** The wedge above `fadeLine` and the line itself, from its height at the left end to the right. */
function drawFade({ ctx, ink, palette, left, right, dpr, top }: DrawnCanvasClip, alpha: number): void {
    const leftX = Math.max(fadeLine.fromX, left / dpr);
    const rightX = Math.min(fadeLine.toX, right / dpr);
    if (rightX < leftX) {
        return;
    }
    const leftY = lineYAt(leftX, fadeLine);
    const rightY = lineYAt(rightX, fadeLine);

    ctx.globalAlpha = alpha * FADE_WEDGE_ALPHA;
    ctx.fillStyle = palette.lane.css;
    ctx.beginPath();
    ctx.moveTo(leftX, top);
    ctx.lineTo(rightX, top);
    if (rightY > top) {
        ctx.lineTo(rightX, rightY);
    }
    if (leftY > top) {
        ctx.lineTo(leftX, leftY);
    }
    ctx.closePath();
    ctx.fill();

    ctx.globalAlpha = alpha;
    ctx.strokeStyle = ink.content.css;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(leftX, leftY);
    ctx.lineTo(rightX, rightY);
    ctx.stroke();
}

export function drawFadeCurves(drawn: DrawnCanvasClip): void {
    const { ctx, clip, model, top, height, musicalX, musicalW } = drawn;
    const { pixelsPerBeat } = model;
    const alpha = ctx.globalAlpha;

    if (clip.fadeInBeats > 0) {
        fadeLine.fromX = musicalX;
        fadeLine.toX = musicalX + Math.min(clip.fadeInBeats * pixelsPerBeat, musicalW);
        fadeLine.fromY = fadeInStartY(clip, top, height);
        fadeLine.toY = fadeInEndY(clip, top, height);
        drawFade(drawn, alpha);
    }

    if (clip.fadeOutBeats > 0) {
        const clipEnd = musicalX + musicalW;
        fadeLine.fromX = clipEnd - Math.min(clip.fadeOutBeats * pixelsPerBeat, musicalW);
        fadeLine.toX = clipEnd;
        fadeLine.fromY = fadeOutStartY(clip, top, height);
        fadeLine.toY = fadeOutEndY(clip, top, height);
        drawFade(drawn, alpha);
    }
}
