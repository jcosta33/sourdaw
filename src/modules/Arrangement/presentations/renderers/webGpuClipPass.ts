/** One clip as WebGPU quads and a name label, matching what `clipDrawing` paints on Canvas 2D. */

import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

import {
    forEachMidiNoteRect,
    isMidiFrameDrawable,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
} from '../../models/InlineMidiGeometry';
import { type ClipRenderModel, type TimelineRenderModel } from '../../models/TimelineRenderModel';

import { getAudioWaveformOccurrences, getAudioWaveformPeakPositions } from './audioWaveformSpan';
import {
    CLIP_CORNER_RADIUS_CSS_PX,
    CLIP_PADDING_CSS_PX,
    clipAlpha,
    clipBodyAlpha,
    clipColor,
    clipDisplayName,
    clipInkVariant,
    FADE_WEDGE_ALPHA,
    generatingBodyAlpha,
    HINT_BAR_ALPHA,
    hintBarCount,
    hintBarHalfHeight,
    hintBarX,
    INLINE_BACKDROP_ALPHA,
    MIN_SEAM_SPACING_CSS_PX,
    RESIZE_HANDLE_ALPHA,
    SELECTION_RING_CSS_PX,
    waveformGeometry,
} from './clipAppearance';
import { CLIP_LABEL_FONT, computeClipLabelLayout, GENERATING_LABEL_FONT } from './clipLabel';
import { type ClipInk, type TimelinePalette } from './timelinePalette';
import { type QuadBatch } from './webGpuQuadBatch';

/**
 * How much of a clip is drawn. When a frame runs out of quads the clips are redrawn a level lower,
 * so placeholder bars go first and bodies, selection and names go last.
 */
export const CLIP_DETAIL = { full: 2, noHints: 1, bodyOnly: 0 } as const;
export type ClipDetail = (typeof CLIP_DETAIL)[keyof typeof CLIP_DETAIL];

export type AddTimelineLabel = (
    text: string,
    font: string,
    fill: string,
    xCssPx: number,
    baselineYCssPx: number,
    maxWidthCssPx: number
) => void;

type ClipPassInput = {
    batch: QuadBatch;
    model: TimelineRenderModel;
    palette: TimelinePalette;
    width: number;
    dpr: number;
    now: number;
    addLabel: AddTimelineLabel;
};

type ClipBox = { left: number; right: number; top: number; bottom: number };

const LOOP_ARC_SEGMENTS = 8;

export function createWebGpuClipPass({ batch, model, palette, width, dpr, now, addLabel }: ClipPassInput) {
    /**
     * Horizontal dashes of `dash` every `period`, phased from `phase` and kept inside the box's
     * sides, only where the canvas shows them.
     */
    function dashedRow(
        { left, right }: ClipBox,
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
        box: ClipBox,
        color: ClipInk['edge'],
        dashCss: number,
        gapCss: number,
        alpha: number,
        shift = 0
    ): void {
        const thickness = SELECTION_RING_CSS_PX * dpr;
        const dash = dashCss * dpr;
        const period = (dashCss + gapCss) * dpr;
        const { left, right, top, bottom } = box;
        const phase = shift > 0 ? left + (shift % period) - period : left;
        dashedRow(box, phase, top, thickness, dash, period, color, alpha);
        dashedRow(box, phase, bottom - thickness, thickness, dash, period, color, alpha);
        dashedColumn(left, top, bottom, thickness, dash, period, color, alpha);
        dashedColumn(right - thickness, top, bottom, thickness, dash, period, color, alpha);
    }

    function drawBody({ left, right, top, bottom }: ClipBox, ink: ClipInk, alpha: number): void {
        const line = dpr;
        const inset = right - left > CLIP_CORNER_RADIUS_CSS_PX * 2 * dpr ? CLIP_CORNER_RADIUS_CSS_PX * dpr : 0;
        const height = bottom - top;
        const topBlend = line / height;
        const bottomBlend = 1 - topBlend;
        const from = ink.bodyTop.rgba;
        const to = ink.bodyBottom.rgba;

        batch.rect(left + inset, top, right - inset, top + line, ink.edge.rgba, alpha);
        batch.quad(
            left,
            top + line,
            right,
            top + line,
            left,
            bottom - line,
            right,
            bottom - line,
            from,
            to,
            topBlend,
            bottomBlend,
            alpha
        );
        batch.quad(
            left + inset,
            bottom - line,
            right - inset,
            bottom - line,
            left + inset,
            bottom,
            right - inset,
            bottom,
            from,
            to,
            bottomBlend,
            1,
            alpha
        );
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
        const frame = resolveMidiClipFrame(isInline, box.left, box.right - box.left, trackTop, trackHeight, dpr);
        if (!isMidiFrameDrawable(frame, dpr)) {
            return;
        }
        const pitchWindow = resolveMidiPitchWindow(clip.midiNotes, isInline, frame.contentHeight);
        if (isInline) {
            batch.rect(
                box.left,
                frame.contentTop,
                box.right,
                frame.contentTop + frame.contentHeight,
                palette.lane.rgba,
                alpha * INLINE_BACKDROP_ALPHA
            );
            for (let row = 0; row <= pitchWindow.pitchRange + 1; row++) {
                const lineY = frame.contentTop + row * pitchWindow.rowHeight;
                batch.rect(box.left, lineY - dpr * 0.25, box.right, lineY + dpr * 0.25, palette.gridBar.rgba, alpha);
            }
        }
        // The note area, pitch window, repeats and bar sizes come from the shared law, so this
        // pass draws what the Canvas renderer draws and what a click acts on.
        forEachMidiNoteRect(
            clip,
            frame,
            pitchWindow,
            {
                inline: isInline,
                pixelScale: dpr,
                visibleBeats: { from: model.viewportStartBeat, to: model.viewportEndBeat },
            },
            (_note, x, y, noteWidth, noteHeight) => {
                if (x + noteWidth < 0 || x > width) {
                    return;
                }
                batch.rect(x, y, x + noteWidth, y + noteHeight, ink.content.rgba, alpha);
                // An edge on the left keeps two touching notes of one pitch apart.
                const noteEdge = Math.max(1, dpr / 2);
                if (isInline && noteWidth > noteEdge * 2) {
                    batch.rect(x, y, x + noteEdge, y + noteHeight, ink.edge.rgba, alpha);
                }
            }
        );
    }

    function drawWaveform(
        clip: ClipRenderModel,
        bufferId: string,
        buffer: AudioBuffer,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        alpha: number
    ): void {
        if (box.right - box.left < 4 * dpr) {
            return;
        }
        const { midY, amplitude } = waveformGeometry(trackTop, trackHeight, dpr);
        const first = box.left + CLIP_PADDING_CSS_PX * dpr;
        const last = box.right - CLIP_PADDING_CSS_PX * dpr;
        const occurrences = getAudioWaveformOccurrences({
            clip,
            model,
            sampleRate: buffer.sampleRate,
            bufferLength: buffer.length,
            maxBins: 2000,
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
            for (let index = 0; index < peaks.length; index++) {
                const peakHeight = (peaks[index] ?? 0) * amplitude;
                const from = Math.max(positions[index]! * dpr, first);
                const to = Math.min(positions[index + 1]! * dpr, last);
                if (peakHeight > 0.5 && to > from) {
                    const top = Math.max(midY - peakHeight, box.top);
                    const bottom = Math.min(midY + peakHeight, box.bottom);
                    batch.rect(from, top, to, bottom, ink.content.rgba, alpha);
                }
            }
        }
    }

    function drawHintBars(box: ClipBox, ink: ClipInk, trackTop: number, trackHeight: number, alpha: number): void {
        const clipX = box.left / dpr;
        const clipWidth = (box.right - box.left) / dpr;
        const clipHeight = (box.bottom - box.top) / dpr;
        const count = hintBarCount(clipWidth);
        const midY = trackTop + trackHeight / 2 + 4 * dpr;
        for (let index = 0; index < count; index++) {
            const x = hintBarX(clipX, clipWidth, index, count);
            if (x < 0 || x * dpr > width) {
                continue;
            }
            const half = hintBarHalfHeight(x, clipHeight) * dpr;
            batch.rect(x * dpr, midY - half, (x + 1) * dpr, midY + half, ink.content.rgba, alpha * HINT_BAR_ALPHA);
        }
    }

    function drawLoopMarks(clip: ClipRenderModel, box: ClipBox, ink: ClipInk, alpha: number): void {
        const clipLength = clip.endBeat - clip.startBeat;
        const loopLength = clip.loopLength ?? clipLength;
        const spacing = loopLength * model.pixelsPerBeat * dpr;
        if (loopLength > 0 && loopLength < clipLength && spacing >= MIN_SEAM_SPACING_CSS_PX * dpr) {
            const first = Math.max(1, Math.floor(-box.left / spacing));
            for (let seam = first; box.left + seam * spacing < Math.min(box.right, width); seam++) {
                const x = box.left + seam * spacing;
                dashedColumn(x, box.top, box.bottom, dpr, 3 * dpr, 6 * dpr, ink.content, alpha);
            }
        }

        if (box.right - box.left < 30 * dpr || box.right - 16 * dpr > width) {
            return;
        }
        const radius = 4 * dpr;
        const centerX = box.right - 12 * dpr;
        const centerY = box.top + 7 * dpr;
        const step = (Math.PI * 1.4) / LOOP_ARC_SEGMENTS;
        for (let index = 0; index < LOOP_ARC_SEGMENTS; index++) {
            const from = Math.PI * 0.8 + index * step;
            batch.line(
                centerX + Math.cos(from) * radius,
                centerY + Math.sin(from) * radius,
                centerX + Math.cos(from + step) * radius,
                centerY + Math.sin(from + step) * radius,
                1.2 * dpr,
                ink.content.rgba,
                alpha
            );
        }
        const tipX = centerX + radius * 0.7;
        const tipY = centerY - radius * 0.7;
        batch.line(tipX - 2 * dpr, tipY - 2 * dpr, tipX, tipY, 1.2 * dpr, ink.content.rgba, alpha);
        batch.line(tipX, tipY, tipX - 2 * dpr, tipY + 2 * dpr, 1.2 * dpr, ink.content.rgba, alpha);
    }

    /** A darkened triangle at one end and its diagonal, from the outer foot to the inner head. */
    function drawFade(edgeX: number, innerX: number, box: ClipBox, ink: ClipInk, alpha: number): void {
        const lane = palette.lane.rgba;
        batch.quad(
            edgeX,
            box.top,
            innerX,
            box.top,
            edgeX,
            box.bottom,
            edgeX,
            box.bottom,
            lane,
            lane,
            0,
            0,
            alpha * FADE_WEDGE_ALPHA
        );
        batch.line(edgeX, box.bottom, innerX, box.top, dpr, ink.content.rgba, alpha);
    }

    function drawContent(
        clip: ClipRenderModel,
        box: ClipBox,
        ink: ClipInk,
        trackTop: number,
        trackHeight: number,
        alpha: number,
        detail: ClipDetail
    ): void {
        const buffer =
            clip.type === 'audio' && clip.audioBufferId ? getCachedAudioBuffer({ bufferId: clip.audioBufferId }) : null;

        if (clip.type === 'midi' && (clip.midiNotes.length > 0 || clip.isInlineEditing)) {
            drawMidiNotes(clip, box, ink, trackTop, trackHeight, alpha);
        } else if (clip.type === 'audio' && clip.audioBufferId && buffer) {
            drawWaveform(clip, clip.audioBufferId, buffer, box, ink, trackTop, trackHeight, alpha);
        } else if (detail === CLIP_DETAIL.full) {
            drawHintBars(box, ink, trackTop, trackHeight, alpha);
        }

        if (clip.loopEnabled) {
            drawLoopMarks(clip, box, ink, alpha);
        }

        if (clip.type === 'audio') {
            const length = box.right - box.left;
            const perBeat = model.pixelsPerBeat * dpr;
            if (clip.fadeInBeats > 0) {
                drawFade(box.left, box.left + Math.min(clip.fadeInBeats * perBeat, length), box, ink, alpha);
            }
            if (clip.fadeOutBeats > 0) {
                drawFade(box.right, box.right - Math.min(clip.fadeOutBeats * perBeat, length), box, ink, alpha);
            }
        }
    }

    function addName(text: string, font: string, fill: string, box: ClipBox, trackTop: number): void {
        // The shared layout works in CSS px; this pass works in device px.
        const layout = computeClipLabelLayout({
            clipXCssPx: box.left / dpr,
            clipWidthCssPx: (box.right - box.left) / dpr,
            trackYCssPx: trackTop / dpr,
        });
        if (layout.visible) {
            addLabel(text, font, fill, layout.xCssPx, layout.baselineYCssPx, layout.maxWidthCssPx);
        }
    }

    function drawSelection(box: ClipBox, alpha: number): void {
        const { left, right, top, bottom } = box;
        const ring = SELECTION_RING_CSS_PX * dpr;
        const lit = palette.lit.rgba;
        batch.rect(left, top, right, top + ring, lit, alpha);
        batch.rect(left, bottom - ring, right, bottom, lit, alpha);
        batch.rect(left, top, left + ring, bottom, lit, alpha);
        batch.rect(right - ring, top, right, bottom, lit, alpha);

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
        detail: ClipDetail
    ): void {
        const perBeat = model.pixelsPerBeat * dpr;
        const left = (clip.startBeat - model.viewportStartBeat) * perBeat;
        const right = (clip.endBeat - model.viewportStartBeat) * perBeat;
        if (right < 0 || left > width) {
            return;
        }
        const padding = CLIP_PADDING_CSS_PX * dpr;
        const box = { left, right, top: trackTop + padding, bottom: trackTop + trackHeight - padding };
        const isSelected = clip.id === model.selectedClipId || model.selectedClipIds.includes(clip.id);
        const ink = palette.clipInk(clipColor(clip, trackColor), clipInkVariant(clip.muted, isSelected));
        const alpha = clipAlpha(trackMuted);

        if (clip.generating) {
            batch.rect(box.left, box.top, box.right, box.bottom, ink.edge.rgba, generatingBodyAlpha(now) * alpha);
            dashedOutline(box, ink.edge, 4, 4, alpha, (now / 1000) * 20 * dpr);
            addName('Generating...', GENERATING_LABEL_FONT, palette.textPrimary.css, box, trackTop);
            return;
        }

        drawBody(box, ink, alpha * clipBodyAlpha(clip));
        const contentAlpha = alpha * (clip.isGhost ? 0.6 : 1);
        if (detail > CLIP_DETAIL.bodyOnly) {
            drawContent(clip, box, ink, trackTop, trackHeight, contentAlpha, detail);
            if (clip.isGhost) {
                dashedOutline(box, palette.ghost, 4, 3, alpha);
            } else if (clip.isLinkedInstance) {
                dashedOutline(box, palette.linked, 3, 2, alpha);
            }
        }
        if (isSelected) {
            drawSelection(box, alpha);
        }
        addName(clipDisplayName(clip), CLIP_LABEL_FONT, palette.clipNameInk(clip.muted, trackMuted).css, box, trackTop);
    }

    return { drawClip };
}
