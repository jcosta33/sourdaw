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
    clipBodySpan,
    clipColor,
    clipContent,
    clipCornerInset,
    clipDisplayName,
    clipFade,
    clipInkVariant,
    FADE_WEDGE_ALPHA,
    fadeInEndY,
    fadeInStartY,
    fadeOutEndY,
    fadeOutStartY,
    generatingBodyAlpha,
    generatingDashShift,
    GENERATING_DASH_CSS_PX,
    HINT_BAR_ALPHA,
    hintBarCount,
    hintBarHalfHeight,
    hintBarX,
    INLINE_BACKDROP_ALPHA,
    lineYAt,
    MIN_SEAM_SPACING_CSS_PX,
    NAME_VEIL_FADE_CSS_PX,
    NAME_VEIL_PAD_CSS_PX,
    NAME_VEIL_ROW_HEIGHT_CSS_PX,
    noteEdgePixels,
    PITCH_LINE_CSS_PX,
    showsClipName,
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
    type ClipLabelLayout,
    computeClipLabelLayout,
    fitClipLabel,
    GENERATING_LABEL_FONT,
    measureFittedLabel,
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

/** Canvas builds and fills one path of all a waveform's bins, so its cost grows with them. */
const CANVAS_MAX_WAVEFORM_BINS = 600;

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
    // A stroke is centred on its path, so the path runs half a line inside what it outlines.
    const line = Math.min(SELECTION_RING_CSS_PX, w, h);
    const radius = clipCornerInset(0, CLIP_CORNER_RADIUS_CSS_PX, clipWidth);
    ctx.strokeStyle = color;
    ctx.lineWidth = line;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.roundRect(x + line / 2, y + line / 2, w - line, h - line, Math.max(0, radius - line / 2));
    ctx.stroke();
    ctx.setLineDash([]);
};

// Geometry and typography come from the shared `clipLabel` module so the
// WebGPU backend can rasterise the identical label.
const nameLayout = (clipX: number, clipW: number, trackY: number): ClipLabelLayout =>
    computeClipLabelLayout({ clipXCssPx: clipX, clipWidthCssPx: clipW, trackYCssPx: trackY });

/** The name as it fits the layout, or null when there is no room. Leaves the context in its font. */
const fitClipName = (
    ctx: CanvasRenderingContext2D,
    name: string,
    layout: ClipLabelLayout,
    font: string = CLIP_LABEL_FONT
): string | null => {
    if (!layout.visible) {
        return null;
    }
    ctx.font = font;
    return fitClipLabel(ctx, name, layout.maxWidthCssPx) || null;
};

const drawClipName = (
    ctx: CanvasRenderingContext2D,
    text: string | null,
    layout: ClipLabelLayout,
    color: string
): void => {
    if (text) {
        ctx.fillStyle = color;
        ctx.fillText(text, layout.xCssPx, layout.baselineYCssPx);
    }
};

/** Where the box behind a short row's name ends, and what is left of the content inside it. */
type NameVeil = { right: number; share: number };

const veilGradients = new WeakMap<CanvasRenderingContext2D, WeakMap<ClipInk, Map<number, CanvasGradient>>>();

/** The content ink, thinned to `share` up to where it returns, over the last stretch before x 0. */
function veilGradient(ctx: CanvasRenderingContext2D, ink: ClipInk, share: number): CanvasGradient {
    let byInk = veilGradients.get(ctx);
    if (!byInk) {
        byInk = new WeakMap();
        veilGradients.set(ctx, byInk);
    }
    let byShare = byInk.get(ink);
    if (!byShare) {
        byShare = new Map();
        byInk.set(ink, byShare);
    }
    let gradient = byShare.get(share);
    if (!gradient) {
        const [red, green, blue] = ink.content.rgba.map((channel) => Math.round(channel * 255));
        gradient = ctx.createLinearGradient(-NAME_VEIL_FADE_CSS_PX, 0, 0, 0);
        gradient.addColorStop(0, `rgba(${red}, ${green}, ${blue}, ${share})`);
        gradient.addColorStop(1, ink.content.css);
        byShare.set(share, gradient);
    }
    return gradient;
}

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
    const view = { viewportStartBeat: model.viewportStartBeat, pixelsPerBeat: model.pixelsPerBeat, dpr };
    forEachBodySegment(covers, view, { left, right }, (from, to, covering) => {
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
    const view = { viewportStartBeat, pixelsPerBeat, dpr };
    const sides: DrawnSides = {
        left: drawnClipLeft(clip.startBeat, view),
        right: drawnClipRight(clip, view, stacking?.endCovered ?? false),
        dpr,
    };
    const covers = stacking && stacking.covers.length > 0 ? stacking.covers : null;
    // The box is drawn between whole device pixels; what is in it keeps its musical place.
    const x = sides.left / dpr;
    const w = (sides.right - sides.left) / dpr;
    const musicalX = (clip.startBeat - viewportStartBeat) * pixelsPerBeat;
    const musicalW = (clip.endBeat - clip.startBeat) * pixelsPerBeat;
    const nameRoom = clipNameRoom(clip, stacking, view, CLIP_LABEL_INSET_CSS_PX);
    const { top: clipY, height: clipH } = clipBodySpan(trackY, trackHeight, 1);
    const isSelected = clip.id === selectedClipId || selectedClipIds.includes(clip.id);
    const palette = readTimelinePalette();
    const muted = clip.muted || trackMuted;
    const ink = palette.clipInk(clipColor(clip, ''), clipInkVariant(muted, isSelected));
    const fade = clipFade(muted, clip.isGhost ?? false);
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
        ctx.globalAlpha = generatingBodyAlpha(now);
        ctx.fillStyle = ink.edge.css;
        traceClipBody(ctx, x, clipY, w, clipH);
        if (covers) {
            fillCoveringBody(ctx, covers, model, sides, clipY, clipH);
        } else {
            ctx.fill();
        }

        ctx.globalAlpha = 1;
        ctx.lineDashOffset = -generatingDashShift(now);
        drawDashes(ink.edge.css, [GENERATING_DASH_CSS_PX, GENERATING_DASH_CSS_PX]);
        ctx.lineDashOffset = 0;

        // The name ink carries the muted fade itself.
        const nameInk = palette.clipNameInk(muted).css;
        const layout = nameLayout(x, nameRoom, trackY);
        const label = fitClipName(ctx, 'Generating...', layout, GENERATING_LABEL_FONT);
        drawClipName(ctx, label, layout, nameInk);
        if (isSelected) {
            drawSelectionMark();
            ctx.globalAlpha = 1;
        }
        return;
    }

    const bodyAlpha = fade.body;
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

    const cachedAudioBuffer =
        clip.type === 'audio' && clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : null;

    const content = clipContent(clip, cachedAudioBuffer !== null);

    // Fitted before the content, which thins behind the name in a short row.
    const layout = nameLayout(x, nameRoom, trackY);
    const name = showsClipName(clip) ? fitClipName(ctx, clipDisplayName(clip), layout) : null;
    let veil: NameVeil | null = null;
    if (name && trackHeight < NAME_VEIL_ROW_HEIGHT_CSS_PX && content !== 'notes') {
        const right = layout.xCssPx + measureFittedLabel(ctx, name) + NAME_VEIL_PAD_CSS_PX;
        veil = { right, share: fade.underName };
    }

    ctx.globalAlpha = content === 'notes' ? 1 : fade.content;
    if (content === 'notes') {
        drawMidiNotePreview(ctx, clip, model, ink, palette, sides, musicalX, trackY, musicalW, trackHeight);
    } else if (content === 'waveform' && cachedAudioBuffer) {
        drawWaveformPeaks(ctx, clip, cachedAudioBuffer, model, ink, veil, x, trackY, w, trackHeight);
    } else if (content === 'bars') {
        drawWaveformHint(ctx, ink, veil, musicalX, trackY, musicalW, trackHeight);
    }

    ctx.globalAlpha = fade.content;
    if (clip.loopEnabled) {
        drawClipLoopMarkers(ctx, clip, model, ink.content.css, sides, clipY, clipH);
    }

    if (clip.type === 'audio') {
        drawFadeCurves(ctx, clip, model, ink, palette, sides, clipY, clipH);
    }

    // The name ink carries the muted fade itself.
    ctx.globalAlpha = 1;
    drawClipName(ctx, name, layout, palette.clipNameInk(muted).css);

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
        const leftY = lineYAt(leftX, { fromX, fromY, toX, toY });
        const rightY = lineYAt(rightX, { fromX, fromY, toX, toY });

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
        ctx.lineWidth = PITCH_LINE_CSS_PX;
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
        const area = { frame: deviceFrame, window: pitches };
        forEachMidiPreviewShape(clip, area, style, ({ x, y, width, height, strength }) => {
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

    const devicePixel = 1 / dpr;
    const edge = noteEdgePixels(dpr) / dpr;
    forEachMidiNoteRect(clip, frame, pitches, { inline: true, visibleBeats }, (_note, x, y, width, height) => {
        const noteWidth = Math.max(width, devicePixel);
        const noteHeight = Math.max(height, devicePixel);
        ctx.fillStyle = ink.content.css;
        ctx.beginPath();
        ctx.roundRect(x, y, noteWidth, noteHeight, 1);
        ctx.fill();
        // An edge on the left keeps two touching notes of one pitch apart.
        if (noteWidth > edge * 2) {
            ctx.fillStyle = ink.edge.css;
            ctx.fillRect(x, y, edge, noteHeight);
        }
    });
};

const drawWaveformPeaks = (
    ctx: CanvasRenderingContext2D,
    clip: ClipRenderModel,
    buffer: AudioBuffer,
    model: TimelineRenderModel,
    ink: ClipInk,
    veil: NameVeil | null,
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
        maxBins: CANVAS_MAX_WAVEFORM_BINS,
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

    // A veil's gradient ends at x 0, so the path is laid out from the box's right end.
    let origin = 0;
    if (veil) {
        ctx.fillStyle = veilGradient(ctx, ink, veil.share);
        ctx.translate(veil.right, 0);
        origin = veil.right;
    } else {
        ctx.fillStyle = ink.content.css;
    }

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
        ctx.moveTo(positions[0]! - origin, midY);
        for (let index = 0; index < peaks.length; index++) {
            const peak = peaks[index] ?? 0;
            ctx.lineTo(positions[index]! - origin, midY - peak * amplitude);
        }
        for (let index = peaks.length - 1; index >= 0; index--) {
            const peak = peaks[index] ?? 0;
            ctx.lineTo(positions[index]! - origin, midY + peak * amplitude);
        }
        ctx.closePath();
        ctx.fill();
    }
    ctx.restore();
};

const drawWaveformHint = (
    ctx: CanvasRenderingContext2D,
    ink: ClipInk,
    veil: NameVeil | null,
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
    let origin = 0;
    if (veil) {
        ctx.strokeStyle = veilGradient(ctx, ink, veil.share);
        ctx.translate(veil.right, 0);
        origin = veil.right;
    } else {
        ctx.strokeStyle = ink.content.css;
    }
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let index = 0; index < count; index++) {
        const px = hintBarX(x, w, index, count);
        const half = hintBarHalfHeight(px - x, amplitude * 2);
        ctx.moveTo(px - origin, midY - half);
        ctx.lineTo(px - origin, midY + half);
    }
    ctx.stroke();
    if (veil) {
        ctx.translate(-origin, 0);
    }
    ctx.globalAlpha = alpha;
};
