/** The notes, waveform or placeholder bars of a clip on Canvas 2D. */

import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

import {
    forEachMidiNoteRect,
    type InlineMidiFrame,
    isMidiFrameDrawable,
    type MidiPitchWindow,
    resolveMidiClipFrame,
    resolveMidiPitchWindow,
} from '../../models/InlineMidiGeometry';
import { forEachMidiPreviewShape } from '../../models/MidiPreviewGeometry';

import { getAudioWaveformOccurrences, getAudioWaveformPeakBeats } from './audioWaveformSpan';
import {
    CLIP_CONTENT_SIDE_INSET_CSS_PX,
    clipBodySpan,
    HINT_BAR_ALPHA,
    hintBarCount,
    hintBarHalfHeight,
    hintBarX,
    INLINE_BACKDROP_ALPHA,
    CONTENT_SHARE_BEHIND_TAKE_NAME,
    NAME_VEIL_FADE_CSS_PX,
    noteEdgeInk,
    noteEdgePixels,
    PITCH_LINE_CSS_PX,
    waveformGeometry,
} from './clipAppearance';
import { type DrawnCanvasClip } from './clipDrawingTypes';
import { type ClipInk } from './timelinePalette';

/** Canvas builds and fills one path of all a waveform's bins, so its cost grows with them. */
const CANVAS_MAX_WAVEFORM_BINS = 600;

const veilGradients = new WeakMap<CanvasRenderingContext2D, WeakMap<ClipInk, Map<number, CanvasGradient>>>();

const toByte = (channel: number): number => Math.round(channel * 255);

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
        const [red, green, blue] = ink.content.rgba;
        gradient = ctx.createLinearGradient(-NAME_VEIL_FADE_CSS_PX, 0, 0, 0);
        gradient.addColorStop(0, `rgba(${toByte(red)}, ${toByte(green)}, ${toByte(blue)}, ${share})`);
        gradient.addColorStop(1, ink.content.css);
        byShare.set(share, gradient);
    }
    return gradient;
}

/** Paint content in `style`, taking its x positions from `origin`. */
type ContentPaint = (style: string | CanvasGradient, origin: number) => void;

/** Paint content thinned up to `right`, the end of a name's box, returning over its last stretch. */
function paintThinned({ ctx, ink }: DrawnCanvasClip, right: number, share: number, paint: ContentPaint): void {
    ctx.translate(right, 0);
    paint(veilGradient(ctx, ink, share), right);
    ctx.translate(-right, 0);
}

/**
 * Paint a clip's content in its ink, thinned behind a name: the clip's own in a short row, or those
 * of takes lying over it, each inside its box.
 */
function paintContent(drawn: DrawnCanvasClip, paint: ContentPaint): void {
    const { ctx, ink, veilRight, x, w, top, height } = drawn;
    if (veilRight !== null) {
        paintThinned(drawn, veilRight, drawn.fade.underName, paint);
        return;
    }
    // Nearly every clip lies on a row with no take names, and nothing is built for it.
    let names = drawn.takeNames;
    if (names.length > 0) {
        names = names.filter((name) => name.right > x && name.left < x + w);
    }
    if (names.length === 0) {
        paint(ink.content.css, 0);
        return;
    }

    ctx.save();
    // One clip a box, so that each takes its own out of what is left.
    for (const name of names) {
        ctx.beginPath();
        ctx.rect(x, top, w, height);
        ctx.rect(name.left, name.top, name.right - name.left, name.bottom - name.top);
        ctx.clip('evenodd');
    }
    paint(ink.content.css, 0);
    ctx.restore();

    for (const name of names) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(name.left, name.top, name.right - name.left, name.bottom - name.top);
        ctx.clip();
        paintThinned(drawn, name.right, CONTENT_SHARE_BEHIND_TAKE_NAME, paint);
        ctx.restore();
    }
}

/** The inline editor's backdrop and pitch lines. */
function drawPitchGrid(drawn: DrawnCanvasClip, frame: InlineMidiFrame, pitches: MidiPitchWindow): void {
    const { ctx, palette, musicalX, musicalW } = drawn;
    const { contentTop, contentHeight } = frame;
    const alpha = ctx.globalAlpha;

    ctx.globalAlpha = alpha * INLINE_BACKDROP_ALPHA;
    ctx.fillStyle = palette.lane.css;
    ctx.fillRect(musicalX, contentTop, musicalW, contentHeight);
    ctx.globalAlpha = alpha;

    ctx.strokeStyle = palette.gridBar.css;
    ctx.lineWidth = PITCH_LINE_CSS_PX;
    for (let index = 0; index <= pitches.pitchRange + 1; index++) {
        const ly = contentTop + index * pitches.rowHeight;
        ctx.beginPath();
        ctx.moveTo(musicalX, ly);
        ctx.lineTo(musicalX + musicalW, ly);
        ctx.stroke();
    }
}

/** A closed clip's preview of its notes, cut to the clip's drawn sides. */
function drawPreviewShapes(drawn: DrawnCanvasClip, frame: InlineMidiFrame, pitches: MidiPitchWindow): void {
    const { ctx, clip, model, dpr, left, right } = drawn;
    const alpha = ctx.globalAlpha;
    const visibleBeats = { from: model.viewportStartBeat, to: model.viewportEndBeat };

    // The canvas is translated by the scroll, so its device pixels are counted from there.
    const deviceFrame = {
        x: frame.x * dpr,
        width: frame.width * dpr,
        contentTop: (frame.contentTop - model.scrollY) * dpr,
        contentHeight: frame.contentHeight * dpr,
    };
    const area = { frame: deviceFrame, window: pitches };
    const style = { pixelScale: dpr, visibleBeats };
    paintContent(drawn, (ink, origin) => {
        ctx.fillStyle = ink;
        forEachMidiPreviewShape(clip, area, style, ({ x, y, width, height, strength }) => {
            const from = Math.max(x, left);
            const to = Math.min(x + width, right);
            if (to <= from) {
                return;
            }
            ctx.globalAlpha = alpha * strength;
            ctx.fillRect(from / dpr - origin, y / dpr + model.scrollY, (to - from) / dpr, height / dpr);
        });
        ctx.globalAlpha = alpha;
    });
}

/** The inline editor keeps the clip's whole time span: a note in the last pixel stays in reach. */
function drawInlineNotes(drawn: DrawnCanvasClip, frame: InlineMidiFrame, pitches: MidiPitchWindow): void {
    const { ctx, clip, model, ink, palette, muted, dpr } = drawn;
    const visibleBeats = { from: model.viewportStartBeat, to: model.viewportEndBeat };
    const devicePixel = 1 / dpr;
    const edge = noteEdgePixels(dpr) / dpr;
    const edgeInk = noteEdgeInk(muted, ink.edge, palette.lane);

    forEachMidiNoteRect(clip, frame, pitches, { inline: true, visibleBeats }, (_note, { x, y, width, height }) => {
        const noteWidth = Math.max(width, devicePixel);
        const noteHeight = Math.max(height, devicePixel);
        ctx.fillStyle = ink.content.css;
        ctx.beginPath();
        ctx.roundRect(x, y, noteWidth, noteHeight, 1);
        ctx.fill();
        // An edge on the left keeps two touching notes of one pitch apart.
        if (noteWidth > edge * 2) {
            ctx.fillStyle = edgeInk.css;
            ctx.fillRect(x, y, edge, noteHeight);
        }
    });
}

export function drawMidiNotePreview(drawn: DrawnCanvasClip): void {
    const { ctx, clip, ink, musicalX, musicalW, trackY, trackHeight } = drawn;
    const isInline = clip.isInlineEditing ?? false;
    if (clip.midiNotes.length === 0 && !isInline) {
        return;
    }

    const frame = resolveMidiClipFrame(isInline, musicalX, musicalW, trackY, trackHeight);
    if (!isMidiFrameDrawable(frame) || clip.endBeat - clip.startBeat <= 0) {
        return;
    }

    const pitches = resolveMidiPitchWindow(clip.midiNotes, isInline, frame.contentHeight);
    if (isInline) {
        drawPitchGrid(drawn, frame, pitches);
    }

    if (isInline) {
        ctx.fillStyle = ink.content.css;
        drawInlineNotes(drawn, frame, pitches);
    } else {
        drawPreviewShapes(drawn, frame, pitches);
    }
}

/** The outline of one occurrence: out along the top of its peaks and back along the bottom. */
function traceWaveformOutline(
    ctx: CanvasRenderingContext2D,
    beats: ArrayLike<number>,
    peaks: ArrayLike<number>,
    {
        viewportStartBeat,
        pixelsPerBeat,
        origin,
        midY,
        amplitude,
    }: { viewportStartBeat: number; pixelsPerBeat: number; origin: number; midY: number; amplitude: number }
): void {
    ctx.beginPath();
    // There is a beat for every peak and one more, so the guards only narrow the types.
    for (let index = 0; index < peaks.length; index++) {
        const beat = beats[index];
        const peak = peaks[index];
        if (beat === undefined || peak === undefined) {
            continue;
        }
        const x = (beat - viewportStartBeat) * pixelsPerBeat - origin;
        if (index === 0) {
            ctx.moveTo(x, midY);
        }
        ctx.lineTo(x, midY - peak * amplitude);
    }
    for (let index = peaks.length - 1; index >= 0; index--) {
        const beat = beats[index];
        const peak = peaks[index];
        if (beat === undefined || peak === undefined) {
            continue;
        }
        ctx.lineTo((beat - viewportStartBeat) * pixelsPerBeat - origin, midY + peak * amplitude);
    }
    ctx.closePath();
}

export function drawWaveformPeaks(drawn: DrawnCanvasClip, buffer: AudioBuffer): void {
    const { ctx, clip, model, x, w, trackY, trackHeight } = drawn;
    const bufferId = clip.audioBufferId;
    if ((clip.endBeat - clip.startBeat) * model.pixelsPerBeat < 4 || !bufferId) {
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
    const body = clipBodySpan(trackY, trackHeight, 1, clip.isInlineEditing);
    ctx.rect(x + CLIP_CONTENT_SIDE_INSET_CSS_PX, body.top, w - CLIP_CONTENT_SIDE_INSET_CSS_PX * 2, body.height);
    ctx.clip();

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
        const beats = getAudioWaveformPeakBeats({ clip, model, occurrence, binCount: peaks.length });
        const { viewportStartBeat, pixelsPerBeat } = model;
        paintContent(drawn, (style, origin) => {
            ctx.fillStyle = style;
            traceWaveformOutline(ctx, beats, peaks, { viewportStartBeat, pixelsPerBeat, origin, midY, amplitude });
            ctx.fill();
        });
    }
    ctx.restore();
}

export function drawWaveformHint(drawn: DrawnCanvasClip): void {
    const { ctx, musicalX, musicalW, trackY, trackHeight } = drawn;
    const count = hintBarCount(musicalW);
    if (count === 0) {
        return;
    }
    const { midY, amplitude } = waveformGeometry(trackY, trackHeight, 1);
    const alpha = ctx.globalAlpha;

    ctx.globalAlpha = alpha * HINT_BAR_ALPHA;
    ctx.lineWidth = 1;
    paintContent(drawn, (style, origin) => {
        ctx.strokeStyle = style;
        ctx.beginPath();
        for (let index = 0; index < count; index++) {
            const px = hintBarX(musicalX, musicalW, index, count);
            const half = hintBarHalfHeight(px - musicalX, amplitude * 2);
            ctx.moveTo(px - origin, midY - half);
            ctx.lineTo(px - origin, midY + half);
        }
        ctx.stroke();
    });
    ctx.globalAlpha = alpha;
}
