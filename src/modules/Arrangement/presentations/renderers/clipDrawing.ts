/**
 * One clip on Canvas 2D: its body, outlines and name. What is inside it is drawn by
 * `clipDrawingContent`, its loop marks and fades by `clipDrawingMarks`.
 */

import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';

import { type ClipRenderModel } from '../../models/TimelineRenderModel';

import {
    CLIP_CORNER_RADIUS_CSS_PX,
    type ClipContent,
    clipBodySpan,
    clipColor,
    clipContent,
    clipCornerInset,
    clipDisplayName,
    clipFade,
    clipInkVariant,
    type ClipState,
    generatingBodyAlpha,
    generatingDashShift,
    GENERATING_DASH_CSS_PX,
    isClipSelected,
    NAME_VEIL_PAD_CSS_PX,
    NAME_VEIL_ROW_HEIGHT_CSS_PX,
    showsClipName,
    outlineInset,
    OVERLAP_BODY_ALPHA,
    SELECTION_RING_CSS_PX,
} from './clipAppearance';
import { drawMidiNotePreview, drawWaveformHint, drawWaveformPeaks } from './clipDrawingContent';
import { drawClipLoopMarkers, drawFadeCurves, drawSideCuts } from './clipDrawingMarks';
import { type ClipCanvas, type ClipRow, type DrawnCanvasClip } from './clipDrawingTypes';
import {
    CLIP_LABEL_INSET_CSS_PX,
    type ClipLabelLayout,
    computeClipLabelLayout,
    fitClipLabel,
    getClipLabelFont,
    getGeneratingLabelFont,
    measureFittedLabel,
} from './clipLabel';
import { type ClipInk, readTimelinePalette } from './timelinePalette';
import {
    type BeatSpan,
    type ClipStacking,
    clipNameRoom,
    cutsLeftSide,
    cutsRightSide,
    type DeviceView,
    drawnClipLeft,
    drawnClipRight,
    forEachBodySegment,
    type TakeNameBox,
} from './timelineRows';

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
 * The clip's shape from `y` down. The clip's width decides whether the corners are round:
 * `roundRect` alone would shrink the radius on a narrow clip rather than leave it square.
 */
function traceClipBody({ ctx, x, w, height }: DrawnCanvasClip, y: number): void {
    ctx.beginPath();
    // At the very edge the inset is the whole radius, and 0 for a clip that stays square.
    ctx.roundRect(x, y, w, height, clipCornerInset(0, CLIP_CORNER_RADIUS_CSS_PX, w));
}

/** An outline `inset` inside the clip's box, its corners decided by the clip's width. */
function strokeClipOutline(drawn: DrawnCanvasClip, inset: number, color: string, dash: number[]): void {
    const { ctx } = drawn;
    const x = drawn.x + inset;
    const y = drawn.top + inset;
    const w = drawn.w - inset * 2;
    const h = drawn.height - inset * 2;

    // A stroke is centred on its path, so the path runs half a line inside what it outlines.
    const line = Math.min(SELECTION_RING_CSS_PX, w, h);
    const radius = clipCornerInset(0, CLIP_CORNER_RADIUS_CSS_PX, drawn.w);
    ctx.strokeStyle = color;
    ctx.lineWidth = line;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.roundRect(x + line / 2, y + line / 2, w - line, h - line, Math.max(0, radius - line / 2));
    ctx.stroke();
    ctx.setLineDash([]);
}

/** A dashed outline, clear of the selection ring, on a clip large enough to hold one. */
function drawDashes(drawn: DrawnCanvasClip, color: string, dash: number[]): void {
    const inset = outlineInset(drawn.selected, drawn.w, drawn.height);
    if (inset === null) {
        return;
    }
    strokeClipOutline(drawn, inset, color, dash);
}

function drawResizeHandles({ ctx, palette, ink, x, top, w, height }: DrawnCanvasClip): void {
    const handleW = 4;
    const handleH = Math.min(height * 0.4, 16);
    const handleY = top + (height - handleH) / 2;

    ctx.globalAlpha *= palette.handleAlpha;
    ctx.fillStyle = ink.ring.css;
    ctx.beginPath();
    ctx.roundRect(x + 1, handleY, handleW, handleH, 1);
    ctx.fill();

    ctx.beginPath();
    ctx.roundRect(x + w - handleW - 1, handleY, handleW, handleH, 1);
    ctx.fill();
}

function drawSelectionMark(drawn: DrawnCanvasClip): void {
    strokeClipOutline(drawn, 0, drawn.ink.ring.css, []);
    if (drawn.w > 16) {
        drawResizeHandles(drawn);
    }
}

// Geometry and typography come from the shared `clipLabel` module so the
// WebGPU backend can rasterise the identical label.
const nameLayout = ({ x, nameRoom, trackY }: DrawnCanvasClip): ClipLabelLayout =>
    computeClipLabelLayout({ clipXCssPx: x, clipWidthCssPx: nameRoom, trackYCssPx: trackY });

/** The name as it fits the layout, or null when there is no room. Leaves the context in its font. */
const fitClipName = (
    ctx: CanvasRenderingContext2D,
    name: string,
    layout: ClipLabelLayout,
    font: string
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

/** Rewritten for each clip, so none is made per clip. */
const view: DeviceView = { viewportStartBeat: 0, pixelsPerBeat: 1, dpr: 1 };
const state: ClipState = { muted: false, selected: false, ghost: false };

const NO_TAKE_NAMES: readonly TakeNameBox[] = [];

/** Fill the current path in pieces, see-through where the clip covers an earlier one. */
function fillCoveringBody(drawn: DrawnCanvasClip, covers: readonly BeatSpan[], top: number): void {
    const { ctx, dpr, height } = drawn;
    const alpha = ctx.globalAlpha;
    ctx.save();
    ctx.clip();
    forEachBodySegment(covers, view, drawn, (from, to, covering) => {
        ctx.globalAlpha = covering ? alpha * OVERLAP_BODY_ALPHA : alpha;
        ctx.fillRect(from / dpr, top, (to - from) / dpr, height);
    });
    ctx.restore();
}

function layOutClip(
    { ctx, model, palette = readTimelinePalette() }: ClipCanvas,
    clip: ClipRenderModel,
    { trackY, trackHeight, trackMuted = false, ground, takeNames = NO_TAKE_NAMES }: ClipRow,
    stacking: ClipStacking | undefined
): DrawnCanvasClip {
    const { pixelsPerBeat, viewportStartBeat } = model;
    const dpr = window.devicePixelRatio || 1;
    view.viewportStartBeat = viewportStartBeat;
    view.pixelsPerBeat = pixelsPerBeat;
    view.dpr = dpr;

    // The box is drawn between whole device pixels; what is in it keeps its musical place.
    const left = drawnClipLeft(clip.startBeat, view);
    const right = drawnClipRight(clip, view, stacking?.endCovered ?? false);
    const body = clipBodySpan(trackY, trackHeight, 1, clip.isInlineEditing);
    const selected = isClipSelected(clip, model);
    const muted = clip.muted || trackMuted;
    state.muted = muted;
    state.selected = selected;
    state.ghost = clip.isGhost ?? false;

    return {
        ctx,
        model,
        clip,
        palette,
        ink: palette.clipInk(clipColor(clip, ''), clipInkVariant(state)),
        fade: clipFade(state),
        muted,
        selected,
        covers: stacking && stacking.covers.length > 0 ? stacking.covers : null,
        ground: palette[ground],
        cutLeft: cutsLeftSide(clip, stacking, right - left, dpr),
        cutRight: cutsRightSide(stacking, right - left, dpr),
        dpr,
        left,
        right,
        x: left / dpr,
        w: (right - left) / dpr,
        top: body.top,
        height: body.height,
        trackY,
        trackHeight,
        musicalX: (clip.startBeat - viewportStartBeat) * pixelsPerBeat,
        musicalW: (clip.endBeat - clip.startBeat) * pixelsPerBeat,
        nameRoom: clipNameRoom(clip, stacking, view, CLIP_LABEL_INSET_CSS_PX),
        // The inline editor's notes are what the musician works on, so nothing thins them.
        takeNames: clip.isInlineEditing ? NO_TAKE_NAMES : takeNames,
        veilRight: null,
    };
}

function drawGeneratingClip(drawn: DrawnCanvasClip, now: number): void {
    const { ctx, palette, ink, covers, top, selected } = drawn;
    ctx.globalAlpha = generatingBodyAlpha(now);
    ctx.fillStyle = ink.mark.css;
    traceClipBody(drawn, top);
    if (covers) {
        fillCoveringBody(drawn, covers, top);
    } else {
        ctx.fill();
    }
    drawSideCuts(drawn);

    ctx.globalAlpha = 1;
    ctx.lineDashOffset = -generatingDashShift(now);
    drawDashes(drawn, ink.mark.css, [GENERATING_DASH_CSS_PX, GENERATING_DASH_CSS_PX]);
    ctx.lineDashOffset = 0;

    // Never faded, on a muted clip either: a faded name cannot be read across the pulse.
    const layout = nameLayout(drawn);
    const label = fitClipName(ctx, 'Generating...', layout, getGeneratingLabelFont());
    drawClipName(ctx, label, layout, palette.clipName.css);
    if (selected) {
        drawSelectionMark(drawn);
        ctx.globalAlpha = 1;
    }
}

/** The gradient body and the solid line along its top. */
function drawBody(drawn: DrawnCanvasClip): void {
    const { ctx, ink, fade, covers, x, w, top, height } = drawn;
    ctx.globalAlpha = fade.body;
    ctx.fillStyle = bodyGradient(ctx, ink, height);
    ctx.translate(0, top);
    traceClipBody(drawn, 0);
    // A see-through body stops under its top line, so the two lie side by side as WebGPU draws them.
    if (covers) {
        fillCoveringBody(drawn, covers, 1);
    } else if (fade.body < 1) {
        ctx.save();
        ctx.clip();
        // Past the sides and foot, so the clip alone shapes those antialiased edges.
        ctx.fillRect(x - 1, 1, w + 2, height);
        ctx.restore();
    } else {
        ctx.fill();
    }
    ctx.translate(0, -top);

    // The top line is the body's own first pixel, so it follows the rounded corner.
    ctx.save();
    ctx.clip();
    ctx.fillStyle = ink.edge.css;
    ctx.fillRect(x, top, w, 1);
    ctx.restore();
}

function drawContent(drawn: DrawnCanvasClip, content: ClipContent, buffer: AudioBuffer | null): void {
    if (content === 'notes') {
        drawMidiNotePreview(drawn);
    } else if (content === 'waveform' && buffer) {
        drawWaveformPeaks(drawn, buffer);
    } else if (content === 'bars') {
        drawWaveformHint(drawn);
    }
}

/** A ghost or a linked clip carries a dashed outline. */
function drawKindOutline(drawn: DrawnCanvasClip): void {
    const { clip, palette } = drawn;
    if (clip.isGhost) {
        drawDashes(drawn, palette.ghost.css, [4, 3]);
    } else if (clip.isLinkedInstance) {
        drawDashes(drawn, palette.linked.css, [3, 2]);
    }
}

function drawPlayingClip(drawn: DrawnCanvasClip): void {
    const { ctx, clip, palette, fade, trackHeight, muted } = drawn;
    drawBody(drawn);

    const buffer =
        clip.type === 'audio' && clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : null;
    const content = clipContent(clip, buffer !== null);

    // Fitted before the content, which thins behind the name in a short row.
    const layout = nameLayout(drawn);
    let name: string | null = null;
    if (showsClipName(clip)) {
        name = fitClipName(ctx, clipDisplayName(clip), layout, getClipLabelFont());
    }
    if (name && trackHeight < NAME_VEIL_ROW_HEIGHT_CSS_PX && content !== 'notes') {
        drawn.veilRight = layout.xCssPx + measureFittedLabel(ctx, name) + NAME_VEIL_PAD_CSS_PX;
    }

    ctx.globalAlpha = content === 'notes' ? 1 : fade.content;
    drawContent(drawn, content, buffer);

    ctx.globalAlpha = fade.content;
    if (clip.loopEnabled) {
        drawClipLoopMarkers(drawn);
    }
    if (clip.type === 'audio') {
        drawFadeCurves(drawn);
    }
    drawSideCuts(drawn);

    // The name ink carries the muted fade itself.
    ctx.globalAlpha = 1;
    drawClipName(ctx, name, layout, palette.clipNameInk(muted).css);

    drawKindOutline(drawn);
    if (drawn.selected) {
        drawSelectionMark(drawn);
    }
    ctx.globalAlpha = 1;
}

export function drawClip(canvas: ClipCanvas, clip: ClipRenderModel, row: ClipRow, stacking?: ClipStacking): void {
    const drawn = layOutClip(canvas, clip, row, stacking);
    if (clip.generating) {
        drawGeneratingClip(drawn, row.now ?? performance.now());
        return;
    }
    drawPlayingClip(drawn);
}
