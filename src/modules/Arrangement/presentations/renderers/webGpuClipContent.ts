/** The notes, waveform or placeholder bars of a clip as WebGPU quads. */

import { getCachedAudioBuffer, getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';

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
    clipContent,
    CONTENT_SHARE_BEHIND_TAKE_NAME,
    HINT_BAR_ALPHA,
    hintBarCount,
    hintBarHalfHeight,
    hintBarX,
    INLINE_BACKDROP_ALPHA,
    NAME_VEIL_FADE_CSS_PX,
    noteEdgeInk,
    noteEdgePixels,
    PITCH_LINE_CSS_PX,
    shareUnderName,
    thinMarkPixels,
    waveformGeometry,
} from './clipAppearance';
import { type TakeNameBox } from './timelineRows';
import {
    type ClipPass,
    type ContentPlan,
    type ContentQuads,
    type DrawnClip,
    type NameVeil,
} from './webGpuClipPassTypes';

/** WebGPU merges bins into as many quads as its budget allows, so more bins cost it little to draw. */
export const MAX_WAVEFORM_BINS = 2000;

/** The device px notes are cut to. */
type NoteCut = { from: number; to: number };

type NoteShape = { x: number; y: number; width: number; height: number; strength: number };

/** Rewritten for each note of the inline editor, so none is made per note. */
const inlineNote: NoteShape = { x: 0, y: 0, width: 0, height: 0, strength: 1 };

/** The quad of content being written, in device px. One object, set before each. */
const quad = { left: 0, top: 0, right: 0, bottom: 0 };
/** The heights of the part of it being written. */
const slice = { top: 0, bottom: 0 };

function writePiece({ batch }: ClipPass, from: number, to: number, alpha: number): void {
    if (to > from) {
        batch.alpha(alpha);
        batch.rect(from, slice.top, to, slice.bottom);
    }
}

/** The slice of the quad that lies in the box behind a name, thinned up to where the box returns it. */
function writeBehindName(pass: ClipPass, name: TakeNameBox, alpha: number): void {
    const share = CONTENT_SHARE_BEHIND_TAKE_NAME;
    const fadeWidth = NAME_VEIL_FADE_CSS_PX * pass.dpr;
    const step = thinMarkPixels(pass.dpr);
    const left = Math.max(quad.left, name.left);
    const right = Math.min(quad.right, name.right);
    const ramp = Math.min(right, Math.max(left, name.right - fadeWidth));

    writePiece(pass, quad.left, left, alpha);
    writePiece(pass, left, ramp, alpha * share);
    for (let x = ramp; x < right; x += step) {
        const end = Math.min(x + step, right);
        writePiece(pass, x, end, alpha * shareUnderName((x + end) / 2, name.right, fadeWidth, share));
    }
    writePiece(pass, right, quad.right, alpha);
}

/** Write the quad in the ink already set, thinned where it lies behind the name of a take. */
function writeContent(pass: ClipPass, { takeNames }: DrawnClip, alpha: number): void {
    // Nearly every clip lies on a row with no take names: one rect, in the ink already set.
    if (takeNames.length === 0) {
        pass.batch.rect(quad.left, quad.top, quad.right, quad.bottom);
        return;
    }
    let top = quad.top;
    for (const name of takeNames) {
        const from = Math.max(top, name.top);
        const to = Math.min(quad.bottom, name.bottom);
        if (to <= from || name.right <= quad.left || name.left >= quad.right) {
            continue;
        }
        slice.top = top;
        slice.bottom = from;
        if (from > top) {
            writePiece(pass, quad.left, quad.right, alpha);
        }
        slice.top = from;
        slice.bottom = to;
        writeBehindName(pass, name, alpha);
        top = to;
    }
    slice.top = top;
    slice.bottom = quad.bottom;
    if (quad.bottom > top) {
        writePiece(pass, quad.left, quad.right, alpha);
    }
}

function setQuad(left: number, top: number, right: number, bottom: number): void {
    quad.left = left;
    quad.top = top;
    quad.right = right;
    quad.bottom = bottom;
}

function fillNote(pass: ClipPass, cut: NoteCut, drawn: DrawnClip, shape: NoteShape): void {
    const { batch, width } = pass;
    const { ink } = drawn;
    const from = Math.max(shape.x, cut.from);
    const to = Math.min(shape.x + shape.width, cut.to);
    if (to <= from || to < 0 || from > width) {
        return;
    }
    batch.ink(ink.content.rgba, shape.strength);
    setQuad(from, shape.y, to, shape.y + shape.height);
    writeContent(pass, drawn, shape.strength);
}

/** The inline editor's backdrop and pitch lines. */
function drawPitchGrid(pass: ClipPass, drawn: DrawnClip, frame: InlineMidiFrame, pitches: MidiPitchWindow): void {
    const { batch, palette, dpr } = pass;
    const { from, to } = drawn.box;

    batch.ink(palette.lane.rgba, INLINE_BACKDROP_ALPHA);
    batch.rect(from, frame.contentTop, to, frame.contentTop + frame.contentHeight);

    // Whole device pixels, or a thin line between two pixel centres is never rasterised.
    const line = Math.max(1, Math.round(dpr * PITCH_LINE_CSS_PX));
    batch.ink(palette.gridBar.rgba);
    for (let row = 0; row <= pitches.pitchRange + 1; row++) {
        const top = Math.round(frame.contentTop + row * pitches.rowHeight - line / 2);
        batch.rect(from, top, to, top + line);
    }
}

function drawMidiNotes(pass: ClipPass, drawn: DrawnClip): void {
    const { model, palette, dpr, width, batch } = pass;
    const { clip, box, ink, muted, trackTop, trackHeight } = drawn;
    const isInline = clip.isInlineEditing ?? false;
    const frame = resolveMidiClipFrame(isInline, box.from, box.to - box.from, trackTop, trackHeight, dpr);
    if (!isMidiFrameDrawable(frame, dpr)) {
        return;
    }
    const pitchWindow = resolveMidiPitchWindow(clip.midiNotes, isInline, frame.contentHeight);
    if (isInline) {
        drawPitchGrid(pass, drawn, frame, pitchWindow);
    }
    // The note area, pitch window, repeats and bar sizes come from the shared law, so this
    // pass draws what the Canvas renderer draws and what a click acts on.
    const visibleBeats = { from: model.viewportStartBeat, to: model.viewportEndBeat };
    // The inline editor keeps the clip's whole time span: a note in the last pixel stays in reach.
    const cut = isInline ? { from: box.from, to: box.to } : { from: box.left, to: box.right };
    if (!isInline) {
        const style = { pixelScale: dpr, visibleBeats };
        forEachMidiPreviewShape(clip, { frame, window: pitchWindow }, style, (shape) => {
            fillNote(pass, cut, drawn, shape);
        });
        return;
    }
    const style = { inline: true, pixelScale: dpr, visibleBeats };
    const edgeInk = noteEdgeInk(muted, ink.edge, palette.lane);
    forEachMidiNoteRect(clip, frame, pitchWindow, style, (_note, { x, y, width: noteWidth, height: noteHeight }) => {
        if (x + noteWidth < 0 || x > width) {
            return;
        }
        const drawnWidth = Math.max(noteWidth, 1);
        const drawnHeight = Math.max(noteHeight, 1);
        inlineNote.x = x;
        inlineNote.y = y;
        inlineNote.width = drawnWidth;
        inlineNote.height = drawnHeight;
        fillNote(pass, cut, drawn, inlineNote);
        // An edge on the left keeps two touching notes of one pitch apart.
        const noteEdge = noteEdgePixels(dpr);
        if (drawnWidth > noteEdge * 2) {
            batch.ink(edgeInk.rgba);
            batch.rect(x, y, x + noteEdge, y + drawnHeight);
        }
    });
}

/** The alpha of a waveform or bar mark from `from` to `to`, thinned where a name lies over it. */
function alphaUnderName(veil: NameVeil | null, from: number, to: number, fadeWidth: number): number {
    if (!veil) {
        return 1;
    }
    return shareUnderName((from + to) / 2, veil.right, fadeWidth, veil.share);
}

/** Where the peaks of one waveform stand, in device px. */
type WaveformBox = { first: number; last: number; midY: number };

/** A run of bins drawn as one quad: its edges in CSS px and its height in device px. */
type PeakRun = { from: number; to: number; height: number };

/**
 * The least a run is drawn either side of the centre line, in device px. A quieter one keeps this
 * height, so its quad is not lost between pixel centres, and its alpha is thinned to what it covers.
 */
const HAIRLINE_HALF_HEIGHT = 0.5;
/** Coverage under one step of an 8-bit alpha shows nothing. */
const MIN_VISIBLE_COVERAGE = 1 / 255;

/** One quad for a run of bins, its height either side of the centre line. */
function writePeak(pass: ClipPass, drawn: DrawnClip, at: WaveformBox, run: PeakRun): void {
    const { batch, dpr } = pass;
    const { box, ink, fade, veil } = drawn;
    const from = Math.max(run.from * dpr, at.first);
    const to = Math.min(run.to * dpr, at.last);
    const coverage = Math.min(1, run.height / HAIRLINE_HALF_HEIGHT);
    if (coverage >= MIN_VISIBLE_COVERAGE && to > from) {
        const half = Math.max(run.height, HAIRLINE_HALF_HEIGHT);
        const top = Math.max(at.midY - half, box.top);
        const bottom = Math.min(at.midY + half, box.bottom);
        const alpha = fade.content * coverage * alphaUnderName(veil, from, to, NAME_VEIL_FADE_CSS_PX * dpr);
        batch.ink(ink.content.rgba, alpha);
        setQuad(from, top, to, bottom);
        writeContent(pass, drawn, alpha);
    }
}

function drawWaveform(pass: ClipPass, drawn: DrawnClip, bufferId: string, buffer: AudioBuffer): void {
    const { model, dpr, binStep } = pass;
    const { clip, box, trackTop, trackHeight } = drawn;
    if (box.to - box.from < 4 * dpr) {
        return;
    }
    const { midY, amplitude } = waveformGeometry(trackTop, trackHeight, dpr);
    const inset = CLIP_CONTENT_SIDE_INSET_CSS_PX * dpr;
    const at = { first: box.left + inset, last: box.right - inset, midY };
    const run: PeakRun = { from: 0, to: 0, height: 0 };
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
        const beats = getAudioWaveformPeakBeats({ clip, model, occurrence, binCount: peaks.length });
        let loudest = 0;
        // There is one more edge than there are bins: a run ends on the edge the next starts on.
        let edge = 0;
        for (const beat of beats) {
            const position = (beat - model.viewportStartBeat) * model.pixelsPerBeat;
            const startsRun = edge % binStep === 0;
            if (edge > 0 && (startsRun || edge === peaks.length)) {
                run.to = position;
                run.height = loudest * amplitude;
                writePeak(pass, drawn, at, run);
                loudest = 0;
            }
            if (startsRun) {
                run.from = position;
            }
            loudest = Math.max(loudest, peaks[edge] ?? 0);
            edge += 1;
        }
    }
}

function drawHintBars(pass: ClipPass, drawn: DrawnClip): void {
    const { batch, width, dpr } = pass;
    const { box, ink, trackTop, trackHeight, fade, veil } = drawn;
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
        const underName = alphaUnderName(veil, x * dpr, (x + 1) * dpr, NAME_VEIL_FADE_CSS_PX * dpr);
        const barRight = x * dpr + thinMarkPixels(dpr);
        const alpha = fade.content * HINT_BAR_ALPHA * underName;
        batch.ink(ink.content.rgba, alpha);
        setQuad(x * dpr, midY - half, barRight, midY + half);
        writeContent(pass, drawn, alpha);
    }
}

/**
 * The notes, waveform or placeholder bars of a clip. One that does not fit what its kind has
 * left is cut there, keeping what it drew first, and later clips of that kind get nothing.
 */
export function drawGivableContent(pass: ClipPass, drawn: DrawnClip, { used, allowed }: ContentPlan): void {
    const { batch } = pass;
    const { clip } = drawn;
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
        drawMidiNotes(pass, drawn);
    } else if (buffer && clip.audioBufferId) {
        drawWaveform(pass, drawn, clip.audioBufferId, buffer);
    } else {
        drawHintBars(pass, drawn);
    }
    used[kind] += batch.count - start;
    if (allowed) {
        batch.limitTo(limit);
    }
}
