/** One clip as WebGPU quads and a name label, matching what `clipDrawing` paints on Canvas 2D. */

import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

import {
    forEachMidiNoteRect,
    isMidiFrameDrawable,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
} from '../../models/InlineMidiGeometry';
import { forEachMidiPreviewShape } from '../../models/MidiPreviewGeometry';
import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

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
    type ClipFade,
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
    thinMarkPixels,
    outlineInset,
    OVERLAP_BODY_ALPHA,
    RESIZE_HANDLE_ALPHA,
    SEAM_DASH_CSS_PX,
    seamStroke,
    SELECTION_RING_CSS_PX,
    shareUnderName,
    waveformGeometry,
} from './clipAppearance';
import {
    CLIP_LABEL_INSET_CSS_PX,
    computeClipLabelLayout,
    WEBGPU_GENERATING_LABEL_FONT,
    WEBGPU_LABEL_FONT,
} from './clipLabel';
import {
    type BeatSpan,
    type ClipStacking,
    clipNameRoom,
    drawnClipLeft,
    drawnClipRight,
    forEachBodySegment,
} from './timelineRows';
import { type ClipInk, type TimelinePalette } from './timelinePalette';
import { type QuadBatch } from './webGpuQuadBatch';

/**
 * Quads of the clip content a frame can give up, by kind. Bodies, selection, outlines, fades and
 * loop marks are not among them.
 */
export type ContentQuads = { notes: number; waveform: number; hints: number };

/** What the clips drawn so far have used of each kind, and, on a frame over its ceiling, may use. */
export type ContentPlan = { used: ContentQuads; allowed: ContentQuads | null };

/** A finer waveform comes back only once it has room to spare, so scrolling does not flicker. */
const REFINE_SHARE = 0.85;
/** WebGPU merges bins into as many quads as its budget allows, so more bins cost it little to draw. */
const MAX_WAVEFORM_BINS = 2000;

/** How many peak bins one waveform quad covers: a power of two, sticky in the coarse direction. */
export function chooseWaveformBinStep(previousStep: number, bins: number, quadBudget: number): number {
    let step = previousStep;
    while (bins / step > quadBudget) {
        step *= 2;
    }
    while (step > 1 && bins / (step / 2) <= quadBudget * REFINE_SHARE) {
        step /= 2;
    }
    return step;
}

/** Peak bins a clip asks for: about one per CSS px of loaded audio on screen. */
export function countVisibleWaveformBins(clip: ClipRenderModel, model: TimelineRenderModel, widthCss: number): number {
    if (clip.type !== 'audio' || !clip.audioBufferId || !getCachedAudioBuffer({ bufferId: clip.audioBufferId })) {
        return 0;
    }
    const left = Math.max(0, (clip.startBeat - model.viewportStartBeat) * model.pixelsPerBeat);
    const right = Math.min(widthCss, (clip.endBeat - model.viewportStartBeat) * model.pixelsPerBeat);
    return Math.max(0, Math.min(MAX_WAVEFORM_BINS, right - left));
}

/** Queue a label and give the width of its text in CSS px, or 0 when none was drawn. */
export type AddTimelineLabel = (
    text: string,
    font: string,
    fill: string,
    xCssPx: number,
    baselineYCssPx: number,
    maxWidthCssPx: number
) => number;

type ClipPassInput = {
    batch: QuadBatch;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    width: number;
    dpr: number;
    now: number;
    addLabel: AddTimelineLabel;
    /** Peak bins merged into one waveform quad, the same for every clip of the frame. */
    binStep: number;
};

/** A clip's drawn box, and `from` and `to`: its start and end in time, which its content is placed by. */
type ClipBox = { left: number; right: number; top: number; bottom: number; from: number; to: number };

/** Where the box behind a short row's name ends, in device px, and what is left of the content in it. */
type NameVeil = { right: number; share: number };

const LOOP_ARC_SEGMENTS = 8;

export function createWebGpuClipPass({ batch, model, palette, width, dpr, now, addLabel, binStep }: ClipPassInput) {
    /**
     * Horizontal dashes of `dash` every `period`, phased from `phase` and kept inside the box's
     * sides, only where the canvas shows them.
     */
    function dashedRow(
        { left, right }: Pick<ClipBox, 'left' | 'right'>,
        phase: number,
        y: number,
        thickness: number,
        dash: number,
        period: number,
        color: ClipInk['edge'],
        alpha: number
    ): void {
        const last = Math.min(right, width);
        for (let x = phase + Math.max(0, Math.floor(-phase / period)) * period; x < last; x += period) {
            const from = Math.max(x, left);
            const to = Math.min(x + dash, right);
            if (to > from) {
                batch.rect(from, y, to, y + thickness, color.rgba, alpha);
            }
        }
    }

    function dashedColumn(
        x: number,
        top: number,
        bottom: number,
        thickness: number,
        dash: number,
        period: number,
        color: ClipInk['edge'],
        alpha: number
    ): void {
        if (x + thickness <= 0 || x >= width) {
            return;
        }
        for (let y = top; y < bottom; y += period) {
            batch.rect(x, y, x + thickness, Math.min(y + dash, bottom), color.rgba, alpha);
        }
    }

    function dashedOutline(
        box: Pick<ClipBox, 'left' | 'right' | 'top' | 'bottom'>,
        color: ClipInk['edge'],
        dashCss: number,
        gapCss: number,
        alpha: number
    ): void {
        const thickness = SELECTION_RING_CSS_PX * dpr;
        const dash = dashCss * dpr;
        const period = (dashCss + gapCss) * dpr;
        const { left, right, top, bottom } = box;
        dashedRow(box, left, top, thickness, dash, period, color, alpha);
        dashedRow(box, left, bottom - thickness, thickness, dash, period, color, alpha);
        dashedColumn(left, top, bottom, thickness, dash, period, color, alpha);
        dashedColumn(right - thickness, top, bottom, thickness, dash, period, color, alpha);
    }

    /**
     * Dashes that march clockwise round the box from its top left, `shift` device px along, as a
     * dashed path does in Canvas: right along the top, down, left along the foot, then up.
     */
    function marchingOutline(box: Pick<ClipBox, 'left' | 'right' | 'top' | 'bottom'>, color: ClipInk['edge']): void {
        const { left, right, top, bottom } = box;
        const thickness = SELECTION_RING_CSS_PX * dpr;
        const dash = GENERATING_DASH_CSS_PX * dpr;
        const period = dash * 2;
        const shift = generatingDashShift(now) * dpr;
        const across = right - left;
        const down = bottom - top;

        /** The dashes of one side, as distances along it, of the part from `first` to `last`. */
        const side = (before: number, first: number, last: number, mark: (from: number, to: number) => void) => {
            const phase = (((shift - before) % period) + period) % period;
            for (let at = phase - period + Math.floor((first - phase) / period) * period; at < last; at += period) {
                const from = Math.max(at, first);
                const to = Math.min(at + dash, last);
                if (to > from) {
                    mark(from, to);
                }
            }
        };
        const rect = (x1: number, y1: number, x2: number, y2: number) => batch.rect(x1, y1, x2, y2, color.rgba);

        side(0, Math.max(0, -left), Math.min(across, width - left), (from, to) => {
            rect(left + from, top, left + to, top + thickness);
        });
        if (right > 0 && right - thickness < width) {
            side(across, 0, down, (from, to) => rect(right - thickness, top + from, right, top + to));
        }
        side(across + down, Math.max(0, right - width), Math.min(across, right), (from, to) => {
            rect(right - to, bottom - thickness, right - from, bottom);
        });
        if (left + thickness > 0 && left < width) {
            side(across * 2 + down, 0, down, (from, to) => rect(left, bottom - to, left + thickness, bottom - from));
        }
    }

    /** Whole device pixels a corner takes off each side of the row `row` rows in from the edge. */
    function cornerRowInset(row: number, clipWidth: number): number {
        return Math.round(clipCornerInset(row + 0.5, CLIP_CORNER_RADIUS_CSS_PX * dpr, clipWidth));
    }

    /**
     * The part of the rounded clip from `start` to `end`, both counted down from its top edge,
     * shaded from `from` at the top edge to `to` at the bottom one. Only the rows a corner narrows
     * take a quad each; all between them is one quad. Only what lies from `xFrom` to `xTo` is drawn.
     */
    function roundedBand(
        { left, right, top, bottom }: ClipBox,
        start: number,
        end: number,
        from: ClipInk['edge']['rgba'],
        to: ClipInk['edge']['rgba'],
        alpha: number,
        xFrom = left,
        xTo = right
    ): void {
        const height = bottom - top;
        const clipWidth = right - left;
        const slice = (sliceStart: number, sliceEnd: number, inset: number): void => {
            const y0 = Math.max(sliceStart, start);
            const y1 = Math.min(sliceEnd, end);
            const x0 = Math.max(left + inset, xFrom);
            const x1 = Math.min(right - inset, xTo);
            if (y1 <= y0 || x1 <= x0) {
                return;
            }
            const blend0 = y0 / height;
            const blend1 = y1 / height;
            batch.quad(x0, top + y0, x1, top + y0, x0, top + y1, x1, top + y1, from, to, blend0, blend1, alpha);
        };
        let rows = 0;
        while (rows < Math.floor(height / 2) && cornerRowInset(rows, clipWidth) > 0) {
            rows++;
        }
        for (let row = 0; row < rows; row++) {
            slice(row, row + 1, cornerRowInset(row, clipWidth));
        }
        slice(rows, height - rows, 0);
        for (let row = rows - 1; row >= 0; row--) {
            slice(height - row - 1, height - row, cornerRowInset(row, clipWidth));
        }
    }

    /** A band of the body, see-through where the clip covers an earlier one. */
    function bodyBand(
        box: ClipBox,
        covers: readonly BeatSpan[] | null,
        start: number,
        end: number,
        from: ClipInk['edge']['rgba'],
        to: ClipInk['edge']['rgba'],
        alpha: number
    ): void {
        if (!covers) {
            roundedBand(box, start, end, from, to, alpha);
            return;
        }
        forEachBodySegment(covers, model, dpr, box.left, box.right, (xFrom, xTo, covering) => {
            const share = covering ? alpha * OVERLAP_BODY_ALPHA : alpha;
            roundedBand(box, start, end, from, to, share, xFrom, xTo);
        });
    }

    /** The top line stays solid over the whole clip; only the body under it lets an earlier clip through. */
    function drawBody(box: ClipBox, covers: readonly BeatSpan[] | null, ink: ClipInk, alpha: number): void {
        const line = thinMarkPixels(dpr);
        roundedBand(box, 0, line, ink.edge.rgba, ink.edge.rgba, alpha);
        bodyBand(box, covers, line, box.bottom - box.top, ink.bodyTop.rgba, ink.bodyBottom.rgba, alpha);
    }

    function drawMidiNotes(
        clip: ClipRenderModel,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        alpha: number
    ): void {
        const isInline = clip.isInlineEditing ?? false;
        const frame = resolveMidiClipFrame(isInline, box.from, box.to - box.from, trackTop, trackHeight, dpr);
        if (!isMidiFrameDrawable(frame, dpr)) {
            return;
        }
        const pitchWindow = resolveMidiPitchWindow(clip.midiNotes, isInline, frame.contentHeight);
        if (isInline) {
            batch.rect(
                box.from,
                frame.contentTop,
                box.to,
                frame.contentTop + frame.contentHeight,
                palette.lane.rgba,
                alpha * INLINE_BACKDROP_ALPHA
            );
            // Whole device pixels, or a thin line between two pixel centres is never rasterised.
            const line = Math.max(1, Math.round(dpr * PITCH_LINE_CSS_PX));
            for (let row = 0; row <= pitchWindow.pitchRange + 1; row++) {
                const top = Math.round(frame.contentTop + row * pitchWindow.rowHeight - line / 2);
                batch.rect(box.from, top, box.to, top + line, palette.gridBar.rgba, alpha);
            }
        }
        // The note area, pitch window, repeats and bar sizes come from the shared law, so this
        // pass draws what the Canvas renderer draws and what a click acts on.
        const visibleBeats = { from: model.viewportStartBeat, to: model.viewportEndBeat };
        // The inline editor keeps the clip's whole time span: a note in the last pixel stays in reach.
        const cutFrom = isInline ? box.from : box.left;
        const cutTo = isInline ? box.to : box.right;
        const fill = (x: number, y: number, shapeWidth: number, shapeHeight: number, strength: number): void => {
            const from = Math.max(x, cutFrom);
            const to = Math.min(x + shapeWidth, cutTo);
            if (to <= from || to < 0 || from > width) {
                return;
            }
            batch.rect(from, y, to, y + shapeHeight, ink.content.rgba, alpha * strength);
        };
        if (!isInline) {
            forEachMidiPreviewShape(clip, frame, pitchWindow, { pixelScale: dpr, visibleBeats }, fill);
            return;
        }
        forEachMidiNoteRect(
            clip,
            frame,
            pitchWindow,
            { inline: true, pixelScale: dpr, visibleBeats },
            (_note, x, y, noteWidth, noteHeight) => {
                if (x + noteWidth < 0 || x > width) {
                    return;
                }
                const drawnWidth = Math.max(noteWidth, 1);
                const drawnHeight = Math.max(noteHeight, 1);
                fill(x, y, drawnWidth, drawnHeight, 1);
                // An edge on the left keeps two touching notes of one pitch apart.
                const noteEdge = noteEdgePixels(dpr);
                if (drawnWidth > noteEdge * 2) {
                    batch.rect(x, y, x + noteEdge, y + drawnHeight, ink.edge.rgba, alpha);
                }
            }
        );
    }

    /** The alpha of a waveform or bar mark from `from` to `to`, thinned where a name lies over it. */
    function alphaUnderName(veil: NameVeil | null, from: number, to: number, alpha: number): number {
        if (!veil) {
            return alpha;
        }
        return alpha * shareUnderName((from + to) / 2, veil.right, NAME_VEIL_FADE_CSS_PX * dpr, veil.share);
    }

    function drawWaveform(
        clip: ClipRenderModel,
        bufferId: string,
        buffer: AudioBuffer,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        alpha: number,
        veil: NameVeil | null
    ): void {
        if (box.to - box.from < 4 * dpr) {
            return;
        }
        const { midY, amplitude } = waveformGeometry(trackTop, trackHeight, dpr);
        const first = box.left + CLIP_CONTENT_SIDE_INSET_CSS_PX * dpr;
        const last = box.right - CLIP_CONTENT_SIDE_INSET_CSS_PX * dpr;
        const occurrences = getAudioWaveformOccurrences({
            clip,
            model,
            sampleRate: buffer.sampleRate,
            bufferLength: buffer.length,
            maxBins: MAX_WAVEFORM_BINS,
        });
        for (const occurrence of occurrences) {
            const peaks = getCachedAudioBufferWaveformPeaks({
                bufferId,
                numBins: occurrence.numBins,
                startSample: occurrence.span.startSample,
                endSample: occurrence.span.endSample,
            });
            if (peaks.length === 0) {
                continue;
            }
            const positions = getAudioWaveformPeakPositions({ clip, model, occurrence, binCount: peaks.length });
            for (let index = 0; index < peaks.length; index += binStep) {
                const end = Math.min(index + binStep, peaks.length);
                let peak = 0;
                for (let bin = index; bin < end; bin++) {
                    peak = Math.max(peak, peaks[bin] ?? 0);
                }
                const peakHeight = peak * amplitude;
                const from = Math.max(positions[index]! * dpr, first);
                const to = Math.min(positions[end]! * dpr, last);
                if (peakHeight > 0.5 && to > from) {
                    const top = Math.max(midY - peakHeight, box.top);
                    const bottom = Math.min(midY + peakHeight, box.bottom);
                    batch.rect(from, top, to, bottom, ink.content.rgba, alphaUnderName(veil, from, to, alpha));
                }
            }
        }
    }

    function drawHintBars(
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        alpha: number,
        veil: NameVeil | null
    ): void {
        const clipX = box.from / dpr;
        const clipWidth = (box.to - box.from) / dpr;
        const count = hintBarCount(clipWidth);
        const { midY, amplitude } = waveformGeometry(trackTop, trackHeight, dpr);
        for (let index = 0; index < count; index++) {
            const x = hintBarX(clipX, clipWidth, index, count);
            if (x < 0 || x * dpr > width) {
                continue;
            }
            const half = hintBarHalfHeight(x - clipX, (amplitude * 2) / dpr) * dpr;
            const barAlpha = alphaUnderName(veil, x * dpr, (x + 1) * dpr, alpha * HINT_BAR_ALPHA);
            const barRight = x * dpr + thinMarkPixels(dpr);
            batch.rect(x * dpr, midY - half, barRight, midY + half, ink.content.rgba, barAlpha);
        }
    }

    function drawLoopMarks(clip: ClipRenderModel, box: ClipBox, ink: ClipInk, alpha: number): void {
        const clipLength = clip.endBeat - clip.startBeat;
        const loopLength = clip.loopLength ?? clipLength;
        const spacing = loopLength * model.pixelsPerBeat * dpr;
        if (loopLength > 0 && loopLength < clipLength && spacing >= MIN_SEAM_SPACING_CSS_PX * dpr) {
            const stroke = seamStroke(spacing / dpr);
            const dash = SEAM_DASH_CSS_PX * dpr;
            // A solid seam is a single dash the height of the clip.
            const length = stroke.solid ? box.bottom - box.top : dash;
            const first = Math.max(1, Math.floor(-box.from / spacing));
            for (let seam = first; box.from + seam * spacing < Math.min(box.right, width); seam++) {
                const x = box.from + seam * spacing;
                dashedColumn(
                    x,
                    box.top,
                    box.bottom,
                    Math.min(thinMarkPixels(dpr), box.right - x),
                    length,
                    length + dash,
                    ink.content,
                    alpha * stroke.alphaShare
                );
            }
        }

        if (box.to - box.from < 30 * dpr || box.right - 16 * dpr > width) {
            return;
        }
        const radius = 4 * dpr;
        const centerX = box.right - 12 * dpr;
        const centerY = box.top + 7 * dpr;
        const step = (Math.PI * 1.4) / LOOP_ARC_SEGMENTS;
        const stroke = thinMarkPixels(1.2 * dpr);
        for (let index = 0; index < LOOP_ARC_SEGMENTS; index++) {
            const from = Math.PI * 0.8 + index * step;
            batch.line(
                centerX + Math.cos(from) * radius,
                centerY + Math.sin(from) * radius,
                centerX + Math.cos(from + step) * radius,
                centerY + Math.sin(from + step) * radius,
                stroke,
                ink.content.rgba,
                alpha
            );
        }
        const tipX = centerX + radius * 0.7;
        const tipY = centerY - radius * 0.7;
        batch.line(tipX - 2 * dpr, tipY - 2 * dpr, tipX, tipY, stroke, ink.content.rgba, alpha);
        batch.line(tipX, tipY, tipX - 2 * dpr, tipY + 2 * dpr, stroke, ink.content.rgba, alpha);
    }

    /**
     * The darkened wedge above a fade line and the line itself, from the clip's edge to the fade's
     * inner end. An inner end at full gain folds the wedge's fourth corner onto the edge's.
     */
    function drawFade(
        fromX: number,
        fromY: number,
        toX: number,
        toY: number,
        box: ClipBox,
        ink: ClipInk,
        alpha: number
    ): void {
        const edgeX = Math.min(box.right, Math.max(box.left, fromX));
        const innerX = Math.min(box.right, Math.max(box.left, toX));
        const edgeY = lineYAt(edgeX, fromX, fromY, toX, toY);
        const innerY = lineYAt(innerX, fromX, fromY, toX, toY);
        const lane = palette.lane.rgba;
        const cutInside = innerY > box.top;
        batch.quad(
            edgeX,
            box.top,
            innerX,
            box.top,
            edgeX,
            edgeY,
            cutInside ? innerX : edgeX,
            cutInside ? innerY : edgeY,
            lane,
            lane,
            0,
            0,
            alpha * FADE_WEDGE_ALPHA
        );
        batch.line(edgeX, edgeY, innerX, innerY, thinMarkPixels(dpr), ink.content.rgba, alpha);
    }

    /**
     * The notes, waveform or placeholder bars of a clip. One that does not fit what its kind has
     * left is cut there, keeping what it drew first, and later clips of that kind get nothing.
     */
    function drawGivableContent(
        clip: ClipRenderModel,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        fade: ClipFade,
        veil: NameVeil | null,
        { used, allowed }: ContentPlan
    ): void {
        const buffer =
            clip.type === 'audio' && clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : null;
        const content = clipContent(clip, buffer !== null);
        if (content === 'none') {
            return;
        }
        let kind: keyof ContentQuads = 'hints';
        if (content === 'notes') {
            kind = 'notes';
        } else if (content === 'waveform') {
            kind = 'waveform';
        }

        const start = batch.count;
        const limit = batch.limit;
        if (allowed) {
            batch.limitTo(Math.min(limit, start + allowed[kind] - used[kind]));
        }
        if (content === 'notes') {
            drawMidiNotes(clip, box, ink, trackTop, trackHeight, 1);
        } else if (buffer && clip.audioBufferId) {
            drawWaveform(clip, clip.audioBufferId, buffer, box, ink, trackTop, trackHeight, fade.content, veil);
        } else {
            drawHintBars(box, ink, trackTop, trackHeight, fade.content, veil);
        }
        used[kind] += batch.count - start;
        if (allowed) {
            batch.limitTo(limit);
        }
    }

    function drawContent(
        clip: ClipRenderModel,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        fade: ClipFade,
        veil: NameVeil | null,
        content: ContentPlan
    ): void {
        drawGivableContent(clip, box, ink, trackTop, trackHeight, fade, veil, content);
        const alpha = fade.content;

        if (clip.loopEnabled) {
            drawLoopMarks(clip, box, ink, alpha);
        }

        if (clip.type === 'audio') {
            const length = box.to - box.from;
            const perBeat = model.pixelsPerBeat * dpr;
            const height = box.bottom - box.top;
            if (clip.fadeInBeats > 0) {
                const innerX = box.from + Math.min(clip.fadeInBeats * perBeat, length);
                const edgeY = fadeInStartY(clip, box.top, height);
                const innerY = fadeInEndY(clip, box.top, height);
                drawFade(box.from, edgeY, innerX, innerY, box, ink, alpha);
            }
            if (clip.fadeOutBeats > 0) {
                const innerX = box.to - Math.min(clip.fadeOutBeats * perBeat, length);
                const edgeY = fadeOutEndY(clip, box.top, height);
                const innerY = fadeOutStartY(clip, box.top, height);
                drawFade(box.to, edgeY, innerX, innerY, box, ink, alpha);
            }
        }
    }

    /** Queue the clip's name and give where its text ends, in device px, or null when it is not drawn. */
    function addName(
        text: string,
        font: string,
        fill: string,
        box: ClipBox,
        room: number,
        trackTop: number
    ): number | null {
        // The shared layout works in CSS px; this pass works in device px.
        const layout = computeClipLabelLayout({
            clipXCssPx: box.left / dpr,
            clipWidthCssPx: room,
            trackYCssPx: trackTop / dpr,
        });
        if (!layout.visible) {
            return null;
        }
        const textWidth = addLabel(text, font, fill, layout.xCssPx, layout.baselineYCssPx, layout.maxWidthCssPx);
        return textWidth > 0 ? (layout.xCssPx + textWidth) * dpr : null;
    }

    function drawSelection(box: ClipBox, alpha: number): void {
        const { left, right, top, bottom } = box;
        const height = bottom - top;
        const ring = Math.min(SELECTION_RING_CSS_PX * dpr, right - left, height / 2);
        const lit = palette.lit.rgba;
        // Bands of the rounded body, so the ring turns the corners the body turns.
        roundedBand(box, 0, ring, lit, lit, alpha);
        roundedBand(box, height - ring, height, lit, lit, alpha);
        roundedBand(box, ring, height - ring, lit, lit, alpha, left, left + ring);
        roundedBand(box, ring, height - ring, lit, lit, alpha, right - ring, right);

        if (right - left <= 16 * dpr) {
            return;
        }
        const handleWidth = 4 * dpr;
        const handleHeight = Math.min((bottom - top) * 0.4, 16 * dpr);
        const handleTop = top + (bottom - top - handleHeight) / 2;
        const handleAlpha = alpha * RESIZE_HANDLE_ALPHA;
        batch.rect(left + dpr, handleTop, left + dpr + handleWidth, handleTop + handleHeight, lit, handleAlpha);
        batch.rect(right - dpr - handleWidth, handleTop, right - dpr, handleTop + handleHeight, lit, handleAlpha);
    }

    function drawClip(
        clip: ClipRenderModel,
        trackColor: string,
        trackMuted: boolean,
        trackTop: number,
        trackHeight: number,
        content: ContentPlan,
        stacking?: ClipStacking
    ): void {
        const perBeat = model.pixelsPerBeat * dpr;
        const left = drawnClipLeft(clip.startBeat, model, dpr);
        const right = drawnClipRight(clip.startBeat, clip.endBeat, model, dpr, stacking?.endCovered ?? false);
        if (right < 0 || left > width) {
            return;
        }
        const body = clipBodySpan(trackTop, trackHeight, dpr);
        const from = (clip.startBeat - model.viewportStartBeat) * perBeat;
        const to = (clip.endBeat - model.viewportStartBeat) * perBeat;
        const box = { left, right, top: body.top, bottom: body.top + body.height, from, to };
        const covers = stacking && stacking.covers.length > 0 ? stacking.covers : null;
        const nameRoom = clipNameRoom(clip, stacking, model, dpr, CLIP_LABEL_INSET_CSS_PX);
        const isSelected = clip.id === model.selectedClipId || model.selectedClipIds.includes(clip.id);
        const muted = clip.muted || trackMuted;
        const ink = palette.clipInk(clipColor(clip, trackColor), clipInkVariant(muted, isSelected));
        const fade = clipFade(muted, clip.isGhost ?? false);
        const inset = outlineInset(isSelected, (box.right - box.left) / dpr, (box.bottom - box.top) / dpr);
        const dashBox = (): Pick<ClipBox, 'left' | 'right' | 'top' | 'bottom'> | null => {
            if (inset === null) {
                return null;
            }
            const by = inset * dpr;
            return { left: left + by, right: right - by, top: box.top + by, bottom: box.bottom - by };
        };
        const outline = (color: ClipInk['edge'], dashCss: number, gapCss: number): void => {
            const at = dashBox();
            if (at) {
                dashedOutline(at, color, dashCss, gapCss, 1);
            }
        };

        if (clip.generating) {
            const pulse = generatingBodyAlpha(now);
            bodyBand(box, covers, 0, box.bottom - box.top, ink.edge.rgba, ink.edge.rgba, pulse);
            const marching = dashBox();
            if (marching) {
                marchingOutline(marching, ink.edge);
            }
            if (isSelected) {
                drawSelection(box, 1);
            }
            const nameInk = palette.clipNameInk(muted).css;
            addName('Generating...', WEBGPU_GENERATING_LABEL_FONT, nameInk, box, nameRoom, trackTop);
            return;
        }

        drawBody(box, covers, ink, fade.body);
        // Queued before the content, which thins behind the name in a short row. Labels are drawn later.
        const nameEnd = showsClipName(clip)
            ? addName(clipDisplayName(clip), WEBGPU_LABEL_FONT, palette.clipNameInk(muted).css, box, nameRoom, trackTop)
            : null;
        let veil: NameVeil | null = null;
        if (nameEnd !== null && trackHeight < NAME_VEIL_ROW_HEIGHT_CSS_PX * dpr) {
            veil = { right: nameEnd + NAME_VEIL_PAD_CSS_PX * dpr, share: fade.underName };
        }
        drawContent(clip, box, ink, trackTop, trackHeight, fade, veil, content);
        if (clip.isGhost) {
            outline(palette.ghost, 4, 3);
        } else if (clip.isLinkedInstance) {
            outline(palette.linked, 3, 2);
        }
        if (isSelected) {
            drawSelection(box, 1);
        }
    }

    return { drawClip };
}
