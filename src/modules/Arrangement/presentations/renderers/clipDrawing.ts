/**
 * Clip drawing helpers for the Canvas timeline renderer.
 * Handles clip body, selection, MIDI note preview, waveform peaks,
 * resize handles, fade curves, and loop markers.
 */

import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

import {
    forEachMidiNoteRect,
    isMidiFrameDrawable,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
} from '../../models/InlineMidiGeometry';
import { forEachMidiPreviewShape } from '../../models/MidiPreviewGeometry';
import { type TimelineRenderModel, type ClipRenderModel } from '../../models/TimelineRenderModel';

import { getAudioWaveformOccurrences, getAudioWaveformPeakPositions } from './audioWaveformSpan';
import {
    CLIP_CORNER_RADIUS_CSS_PX,
    CLIP_CONTENT_SIDE_INSET_CSS_PX,
    clipAlpha,
    clipBodyAlpha,
    clipBodySpan,
    clipColor,
    clipContent,
    clipCornerInset,
    clipDisplayName,
    clipInkVariant,
    FADE_WEDGE_ALPHA,
    fadeInEndY,
    fadeInStartY,
    fadeOutEndY,
    fadeOutStartY,
    generatingBodyAlpha,
    HINT_BAR_ALPHA,
    hintBarCount,
    hintBarHalfHeight,
    hintBarX,
    INLINE_BACKDROP_ALPHA,
    lineYAt,
    MIN_SEAM_SPACING_CSS_PX,
    outlineInset,
    OVERLAP_BODY_ALPHA,
    RESIZE_HANDLE_ALPHA,
    SEAM_DASH_CSS_PX,
    seamStroke,
    SELECTION_RING_CSS_PX,
    waveformGeometry,
} from './clipAppearance';
import {
    CLIP_LABEL_FONT,
    CLIP_LABEL_INSET_CSS_PX,
    computeClipLabelLayout,
    fitClipLabel,
    GENERATING_LABEL_FONT,
} from './clipLabel';
import {
    type BeatSpan,
    type ClipStacking,
    clipNameRoom,
    drawnClipLeft,
    drawnClipRight,
    forEachBodySegment,
} from './timelineRows';
import { type ClipInk, readTimelinePalette, type TimelinePalette } from './timelinePalette';

type BodyGradients = WeakMap<ClipInk, Map<number, CanvasGradient>>;

const bodyGradients = new WeakMap<CanvasRenderingContext2D, BodyGradients>();

/** The body gradient for one ink and height, running from y 0. The caller translates it into place. */
function bodyGradient(ctx: CanvasRenderingContext2D, ink: ClipInk, height: number): CanvasGradient {
    let byInk = bodyGradients.get(ctx);
    if (!byInk) {
        byInk = new WeakMap();
        bodyGradients.set(ctx, byInk);
    }
    let byHeight = byInk.get(ink);
    if (!byHeight) {
        byHeight = new Map();
        byInk.set(ink, byHeight);
    }
    let gradient = byHeight.get(height);
    if (!gradient) {
        gradient = ctx.createLinearGradient(0, 0, 0, height);
        gradient.addColorStop(0, ink.bodyTop.css);
        gradient.addColorStop(1, ink.bodyBottom.css);
        byHeight.set(height, gradient);
    }
    return gradient;
}

/**
 * The clip's shape, or an outline's inside it. `clipWidth` decides for both whether the corners are
 * round: `roundRect` alone would shrink the radius on a narrow clip rather than leave it square.
 */
const traceClipBody = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    clipWidth: number = w
): void => {
    ctx.beginPath();
    // At the very edge the inset is the whole radius, and 0 for a clip that stays square.
    ctx.roundRect(x, y, w, h, clipCornerInset(0, CLIP_CORNER_RADIUS_CSS_PX, clipWidth));
};

const strokeClipOutline = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    color: string,
    dash: number[],
    clipWidth: number
): void => {
    ctx.strokeStyle = color;
    ctx.lineWidth = SELECTION_RING_CSS_PX;
    ctx.setLineDash(dash);
    traceClipBody(ctx, x, y, w, h, clipWidth);
    ctx.stroke();
    ctx.setLineDash([]);
};

const drawClipName = (
    ctx: CanvasRenderingContext2D,
    name: string,
    color: string,
    clipX: number,
    clipW: number,
    trackY: number,
    font: string = CLIP_LABEL_FONT
): void => {
    // Geometry and typography come from the shared `clipLabel` module so the
    // WebGPU backend can rasterise the identical label.
    const layout = computeClipLabelLayout({ clipXCssPx: clipX, clipWidthCssPx: clipW, trackYCssPx: trackY });
    if (!layout.visible) {
        return;
    }
    ctx.font = font;
    const fitted = fitClipLabel(ctx, name, layout.maxWidthCssPx);
    if (fitted) {
        ctx.fillStyle = color;
        ctx.fillText(fitted, layout.xCssPx, layout.baselineYCssPx);
    }
};

/** The sides a clip is drawn between, in device px, with what one CSS px is. */
type DrawnSides = { left: number; right: number; dpr: number };

/** Fill the current path in pieces, see-through where the clip covers an earlier one. */
const fillCoveringBody = (
    ctx: CanvasRenderingContext2D,
    covers: readonly BeatSpan[],
    model: TimelineRenderModel,
    { left, right, dpr }: DrawnSides,
    top: number,
    height: number
): void => {
    const alpha = ctx.globalAlpha;
    ctx.save();
    ctx.clip();
    forEachBodySegment(covers, model, dpr, left, right, (from, to, covering) => {
        ctx.globalAlpha = covering ? alpha * OVERLAP_BODY_ALPHA : alpha;
        ctx.fillRect(from / dpr, top, (to - from) / dpr, height);
    });
    ctx.restore();
};

export const drawClip = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    model: TimelineRenderModel,
    trackY: number,
    trackHeight: number,
    trackMuted: boolean = false,
    // Monotonic frame clock (ms) used only for the "generating" animation.
    now: number = performance.now(),
    stacking?: ClipStacking
): void => {
    const { pixelsPerBeat, viewportStartBeat, selectedClipId, selectedClipIds } = model;
    const dpr = window.devicePixelRatio || 1;
    const sides: DrawnSides = {
        left: drawnClipLeft(clip.startBeat, model, dpr),
        right: drawnClipRight(clip.startBeat, clip.endBeat, model, dpr, stacking?.endCovered ?? false),
        dpr,
    };
    const covers = stacking && stacking.covers.length > 0 ? stacking.covers : null;
    // The box is drawn between whole device pixels; what is in it keeps its musical place.
    const x = sides.left / dpr;
    const w = (sides.right - sides.left) / dpr;
    const musicalX = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
    const musicalW = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
    const nameRoom = clipNameRoom(clip, stacking, model, dpr, CLIP_LABEL_INSET_CSS_PX);
    const { top: clipY, height: clipH } = clipBodySpan(trackY, trackHeight, 1);
    const isSelected = clip.id === selectedClipId || selectedClipIds.includes(clip.id);
    const palette = readTimelinePalette();
    const ink = palette.clipInk(clipColor(clip, ''), clipInkVariant(clip.muted, isSelected));
    const alpha = clipAlpha(trackMuted);
    const inset = outlineInset(isSelected, w, clipH);
    const drawDashes = (color: string, dash: number[]): void => {
        if (inset === null) {
            return;
        }
        strokeClipOutline(ctx, x + inset, clipY + inset, w - inset * 2, clipH - inset * 2, color, dash, w);
    };
    const drawSelectionMark = (): void => {
        strokeClipOutline(ctx, x, clipY, w, clipH, palette.lit.css, [], w);
        if (w > 16) {
            drawResizeHandles(ctx, palette.lit.css, x, clipY, w, clipH);
        }
    };

    if (clip.generating) {
        ctx.globalAlpha = generatingBodyAlpha(now) * alpha;
        ctx.fillStyle = ink.edge.css;
        traceClipBody(ctx, x, clipY, w, clipH);
        if (covers) {
            fillCoveringBody(ctx, covers, model, sides, clipY, clipH);
        } else {
            ctx.fill();
        }

        ctx.globalAlpha = alpha;
        ctx.lineDashOffset = -(now / 1000) * 20;
        drawDashes(ink.edge.css, [4, 4]);
        ctx.lineDashOffset = 0;

        // The name ink carries the muted fade itself.
        ctx.globalAlpha = 1;
        const nameInk = palette.clipNameInk(false, trackMuted).css;
        drawClipName(ctx, 'Generating...', nameInk, x, nameRoom, trackY, GENERATING_LABEL_FONT);
        if (isSelected) {
            ctx.globalAlpha = alpha;
            drawSelectionMark();
            ctx.globalAlpha = 1;
        }
        return;
    }

    const bodyAlpha = alpha * clipBodyAlpha(clip);
    ctx.globalAlpha = bodyAlpha;
    ctx.fillStyle = bodyGradient(ctx, ink, clipH);
    ctx.translate(0, clipY);
    traceClipBody(ctx, x, 0, w, clipH);
    // A see-through body stops under its top line, so the two lie side by side as WebGPU draws them.
    if (covers) {
        fillCoveringBody(ctx, covers, model, sides, 1, clipH);
    } else if (bodyAlpha < 1) {
        ctx.save();
        ctx.clip();
        // Past the sides and foot, so the clip alone shapes those antialiased edges.
        ctx.fillRect(x - 1, 1, w + 2, clipH);
        ctx.restore();
    } else {
        ctx.fill();
    }
    ctx.translate(0, -clipY);

    // The top line is the body's own first pixel, so it follows the rounded corner.
    ctx.save();
    ctx.clip();
    ctx.fillStyle = ink.edge.css;
    ctx.fillRect(x, clipY, w, 1);
    ctx.restore();

    ctx.globalAlpha = alpha * (clip.isGhost ? 0.6 : 1);

    const cachedAudioBuffer =
        clip.type === 'audio' && clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : null;

    const content = clipContent(clip, cachedAudioBuffer !== null);
    if (content === 'notes') {
        drawMidiNotePreview(ctx, clip, model, ink, palette, sides, musicalX, trackY, musicalW, trackHeight);
    } else if (content === 'waveform' && cachedAudioBuffer) {
        drawWaveformPeaks(ctx, clip, cachedAudioBuffer, model, ink, x, trackY, w, trackHeight);
    } else if (content === 'bars') {
        drawWaveformHint(ctx, ink, musicalX, trackY, musicalW, trackHeight);
    }

    if (clip.loopEnabled) {
        drawClipLoopMarkers(ctx, clip, model, ink.content.css, sides, clipY, clipH);
    }

    if (clip.type === 'audio') {
        drawFadeCurves(ctx, clip, model, ink, palette, sides, clipY, clipH);
    }

    // The name ink carries the muted fade itself.
    ctx.globalAlpha = 1;
    const nameInk = palette.clipNameInk(clip.muted, trackMuted).css;
    drawClipName(ctx, clipDisplayName(clip), nameInk, x, nameRoom, trackY);

    ctx.globalAlpha = alpha;
    if (clip.isGhost) {
        drawDashes(palette.ghost.css, [4, 3]);
    } else if (clip.isLinkedInstance) {
        drawDashes(palette.linked.css, [3, 2]);
    }
    if (isSelected) {
        drawSelectionMark();
    }
    ctx.globalAlpha = 1;
};

const drawClipLoopMarkers = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    model: TimelineRenderModel,
    color: string,
    { right, dpr }: DrawnSides,
    clipY: number,
    clipH: number
): void => {
    const clipX = (clip.startBeat - model.viewportStartBeat) * model.pixelsPerBeat;
    const clipW = (clip.endBeat - clip.startBeat) * model.pixelsPerBeat;
    const drawnRight = right / dpr;
    const clipLength = clip.endBeat - clip.startBeat;
    const loopLen = clip.loopLength ?? clipLength;
    if (loopLen <= 0 || loopLen >= clipLength) {
        drawLoopIcon(ctx, color, drawnRight, clipY, clipW);
        return;
    }

    const { pixelsPerBeat } = model;
    const loopPixels = loopLen * pixelsPerBeat;
    if (loopPixels < MIN_SEAM_SPACING_CSS_PX) {
        drawLoopIcon(ctx, color, drawnRight, clipY, clipW);
        return;
    }
    const visibleRight = (model.viewportEndBeat - model.viewportStartBeat) * pixelsPerBeat;

    const stroke = seamStroke(loopPixels);
    const alpha = ctx.globalAlpha;
    ctx.globalAlpha = alpha * stroke.alphaShare;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash(stroke.solid ? [] : [SEAM_DASH_CSS_PX, SEAM_DASH_CSS_PX]);

    let markerX = clipX + loopPixels;
    while (markerX < Math.min(drawnRight, visibleRight)) {
        if (markerX >= 0) {
            ctx.beginPath();
            ctx.moveTo(markerX, clipY);
            ctx.lineTo(markerX, clipY + clipH);
            ctx.stroke();
        }
        markerX += loopPixels;
    }

    ctx.setLineDash([]);
    ctx.globalAlpha = alpha;

    drawLoopIcon(ctx, color, drawnRight, clipY, clipW);
};

const drawLoopIcon = (
    ctx: CanvasRenderingContext2D,
    color: string,
    drawnRight: number,
    clipY: number,
    clipW: number
): void => {
    if (clipW < 30) {
        return;
    }

    const iconX = drawnRight - 16;
    const iconY = clipY + 3;
    const size = 8;

    ctx.strokeStyle = color;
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
};

const drawResizeHandles = (
    ctx: CanvasRenderingContext2D,
    color: string,
    x: number,
    y: number,
    w: number,
    h: number
): void => {
    const handleW = 4;
    const handleH = Math.min(h * 0.4, 16);
    const handleY = y + (h - handleH) / 2;

    ctx.globalAlpha *= RESIZE_HANDLE_ALPHA;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x + 1, handleY, handleW, handleH, 1);
    ctx.fill();

    ctx.beginPath();
    ctx.roundRect(x + w - handleW - 1, handleY, handleW, handleH, 1);
    ctx.fill();
};

const drawFadeCurves = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    model: TimelineRenderModel,
    ink: ClipInk,
    palette: TimelinePalette,
    { left, right, dpr }: DrawnSides,
    y: number,
    h: number
): void => {
    const { pixelsPerBeat } = model;
    const clipX = (clip.startBeat - model.viewportStartBeat) * pixelsPerBeat;
    const clipW = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
    const alpha = ctx.globalAlpha;

    /** The wedge above a fade line and the line itself, from its height at the left end to the right. */
    const drawFade = (fromX: number, toX: number, fromY: number, toY: number): void => {
        const leftX = Math.max(fromX, left / dpr);
        const rightX = Math.min(toX, right / dpr);
        if (rightX < leftX) {
            return;
        }
        const leftY = lineYAt(leftX, fromX, fromY, toX, toY);
        const rightY = lineYAt(rightX, fromX, fromY, toX, toY);

        ctx.globalAlpha = alpha * FADE_WEDGE_ALPHA;
        ctx.fillStyle = palette.lane.css;
        ctx.beginPath();
        ctx.moveTo(leftX, y);
        ctx.lineTo(rightX, y);
        if (rightY > y) {
            ctx.lineTo(rightX, rightY);
        }
        if (leftY > y) {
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
    };

    if (clip.fadeInBeats > 0) {
        const endX = clipX + Math.min(clip.fadeInBeats * pixelsPerBeat, clipW);
        drawFade(clipX, endX, fadeInStartY(clip, y, h), fadeInEndY(clip, y, h));
    }

    if (clip.fadeOutBeats > 0) {
        const clipEnd = clipX + clipW;
        const startX = clipEnd - Math.min(clip.fadeOutBeats * pixelsPerBeat, clipW);
        drawFade(startX, clipEnd, fadeOutStartY(clip, y, h), fadeOutEndY(clip, y, h));
    }
};

const drawMidiNotePreview = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    model: TimelineRenderModel,
    ink: ClipInk,
    palette: TimelinePalette,
    { left, right, dpr }: DrawnSides,
    clipX: number,
    trackY: number,
    clipW: number,
    trackHeight: number
): void => {
    const isInline = clip.isInlineEditing ?? false;
    if (clip.midiNotes.length === 0 && !isInline) {
        return;
    }

    const frame = resolveMidiClipFrame(isInline, clipX, clipW, trackY, trackHeight);
    if (!isMidiFrameDrawable(frame)) {
        return;
    }
    const { contentTop, contentHeight } = frame;

    const clipDuration = clip.endBeat - clip.startBeat;
    if (clipDuration <= 0) {
        return;
    }

    const pitches = resolveMidiPitchWindow(clip.midiNotes, isInline, contentHeight);
    const alpha = ctx.globalAlpha;

    if (isInline) {
        // Draw inline piano roll grid
        ctx.globalAlpha = alpha * INLINE_BACKDROP_ALPHA;
        ctx.fillStyle = palette.lane.css;
        ctx.fillRect(clipX, contentTop, clipW, contentHeight);
        ctx.globalAlpha = alpha;

        // Horizontal lines for pitches
        ctx.strokeStyle = palette.gridBar.css;
        ctx.lineWidth = 0.5;
        for (let index = 0; index <= pitches.pitchRange + 1; index++) {
            const ly = contentTop + index * pitches.rowHeight;
            ctx.beginPath();
            ctx.moveTo(clipX, ly);
            ctx.lineTo(clipX + clipW, ly);
            ctx.stroke();
        }
    }

    ctx.fillStyle = ink.content.css;
    const visibleBeats = { from: model.viewportStartBeat, to: model.viewportEndBeat };

    // The inline editor keeps the clip's whole time span: a note in the last pixel stays in reach.
    if (!isInline) {
        // The canvas is translated by the scroll, so its device pixels are counted from there.
        const deviceFrame = {
            x: frame.x * dpr,
            width: frame.width * dpr,
            contentTop: (frame.contentTop - model.scrollY) * dpr,
            contentHeight: frame.contentHeight * dpr,
        };
        const style = { pixelScale: dpr, visibleBeats };
        forEachMidiPreviewShape(clip, deviceFrame, pitches, style, (x, y, width, height, strength) => {
            const from = Math.max(x, left);
            const to = Math.min(x + width, right);
            if (to <= from) {
                return;
            }
            ctx.globalAlpha = alpha * strength;
            ctx.fillRect(from / dpr, y / dpr + model.scrollY, (to - from) / dpr, height / dpr);
        });
        ctx.globalAlpha = alpha;
        return;
    }

    forEachMidiNoteRect(clip, frame, pitches, { inline: true, visibleBeats }, (_note, x, y, width, height) => {
        ctx.beginPath();
        ctx.roundRect(x, y, width, height, 1);
        ctx.fill();
        // Note border when inline
        ctx.strokeStyle = ink.edge.css;
        ctx.lineWidth = 0.5;
        ctx.stroke();
    });
};

const drawWaveformPeaks = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    buffer: AudioBuffer,
    model: TimelineRenderModel,
    ink: ClipInk,
    x: number,
    trackY: number,
    w: number,
    trackHeight: number
): void => {
    if ((clip.endBeat - clip.startBeat) * model.pixelsPerBeat < 4 || !clip.audioBufferId) {
        return;
    }

    const occurrences = getAudioWaveformOccurrences({
        clip,
        model,
        sampleRate: buffer.sampleRate,
        bufferLength: buffer.length,
        maxBins: 600,
    });
    if (occurrences.length === 0) {
        return;
    }

    const { midY, amplitude } = waveformGeometry(trackY, trackHeight, 1);

    ctx.save();
    // Clip to clip bounds
    ctx.beginPath();
    const body = clipBodySpan(trackY, trackHeight, 1);
    ctx.rect(x + CLIP_CONTENT_SIDE_INSET_CSS_PX, body.top, w - CLIP_CONTENT_SIDE_INSET_CSS_PX * 2, body.height);
    ctx.clip();
    ctx.fillStyle = ink.content.css;

    for (const occurrence of occurrences) {
        const peaks = getCachedAudioBufferWaveformPeaks({
            bufferId: clip.audioBufferId,
            numBins: occurrence.numBins,
            startSample: occurrence.span.startSample,
            endSample: occurrence.span.endSample,
        });
        if (peaks.length === 0) {
            continue;
        }
        const positions = getAudioWaveformPeakPositions({ clip, model, occurrence, binCount: peaks.length });
        ctx.beginPath();
        ctx.moveTo(positions[0]!, midY);
        for (let index = 0; index < peaks.length; index++) {
            const peak = peaks[index] ?? 0;
            ctx.lineTo(positions[index]!, midY - peak * amplitude);
        }
        for (let index = peaks.length - 1; index >= 0; index--) {
            const peak = peaks[index] ?? 0;
            ctx.lineTo(positions[index]!, midY + peak * amplitude);
        }
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
};

const drawWaveformHint = (
    ctx: CanvasRenderingContext2D,
    ink: ClipInk,
    x: number,
    trackY: number,
    w: number,
    trackHeight: number
): void => {
    const count = hintBarCount(w);
    if (count === 0) {
        return;
    }
    const { midY, amplitude } = waveformGeometry(trackY, trackHeight, 1);
    const alpha = ctx.globalAlpha;

    ctx.globalAlpha = alpha * HINT_BAR_ALPHA;
    ctx.strokeStyle = ink.content.css;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let index = 0; index < count; index++) {
        const px = hintBarX(x, w, index, count);
        const half = hintBarHalfHeight(px, amplitude * 2);
        ctx.moveTo(px, midY - half);
        ctx.lineTo(px, midY + half);
    }
    ctx.stroke();
    ctx.globalAlpha = alpha;
};
