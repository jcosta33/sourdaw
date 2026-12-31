/** A small picture of what a clip holds: its notes or its waveform, as one SVG path. */

import { getCachedAudioBufferWaveformPeaks } from '#/modules/AudioEngine/useCases';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { resolveMidiPitchWindow } from '../../models/InlineMidiGeometry';
import { forEachMidiPreviewShape } from '../../models/MidiPreviewGeometry';
import { type ClipRenderModel } from '../../models/TimelineRenderModel';
import { type Clip } from '../../models/Track';
import { captureWaveformTimeline } from '../../useCases/captureWaveformTimeline';
import { projectMidiNotes } from '../../useCases/projectMidiNotes';

import {
    type AudioWaveformOccurrence,
    getAudioWaveformOccurrences,
    getAudioWaveformPeakBeats,
} from './audioWaveformSpan';

export const CLIP_PREVIEW_WIDTH = 90;
export const CLIP_PREVIEW_HEIGHT = 12;

/** Notes are placed on device pixels of a dense screen, so their edges stay sharp there. */
const PIXEL_SCALE = 2;

/** Four bars of common time: much more than this and the notes of a long clip merge into one bar. */
const PICTURE_BEATS = 16;

/** In picture pixels: strokes of one row any closer than these read as one held note. */
const MIN_STROKE_START_SPACING = 2;
const MIN_STROKE_GAP = 1;
const MIN_MOVED_STROKE_WIDTH = 1;

type Stroke = { x: number; y: number; width: number; height: number };

export type ClipPreviewSource = {
    clip: Clip;
    notes: Parameters<typeof projectMidiNotes>[0];
    drumNotes: boolean;
    tempo: number;
    tempoChanges: Parameters<typeof captureWaveformTimeline>[1];
    warp: ClipRenderModel['warp'];
    /** The clip's audio in the runtime cache, null until it is there. */
    buffer: AudioBuffer | null;
};

/** The buffer is held weakly, so the path cache never keeps decoded audio alive after the buffer cache drops it. */
type CachedClipPreviewPath = Omit<ClipPreviewSource, 'buffer'> & {
    buffer: WeakRef<AudioBuffer> | undefined;
    path: string;
};

const paths = new WeakMap<Clip, CachedClipPreviewPath>();

const round = (value: number): number => Math.round(value * 100) / 100;

function renderClip({ clip, notes, drumNotes, warp }: ClipPreviewSource): ClipRenderModel {
    return { ...clip, midiNotes: projectMidiNotes(notes), drumNotes, warp };
}

/**
 * A louder drum hit that a softer kept one crowds, drawn from the kept one's start so that both take one
 * place and the accent still shows; null if the stroke is not one.
 */
function accentOverKept(stroke: Stroke, kept: Stroke): Stroke | null {
    const end = stroke.x + stroke.width;
    const crowded = stroke.x < kept.x + MIN_STROKE_START_SPACING;
    if (!crowded || stroke.height <= kept.height || end < kept.x + kept.width) {
        return null;
    }
    return { ...stroke, x: kept.x, width: end - kept.x };
}

/** A stroke as it can be drawn after the kept one: moved clear of it if crowded, null if nothing is to be drawn. */
function clearOfKept(stroke: Stroke, kept: Stroke): Stroke | null {
    const end = stroke.x + stroke.width;
    const keptEnd = kept.x + kept.width;
    // One that ends inside the kept stroke is already pictured, and drawing it apart would cut a held note short.
    if (end < keptEnd) {
        return null;
    }

    const earliest = kept.x + MIN_STROKE_START_SPACING;
    if (stroke.x >= earliest) {
        return stroke;
    }

    const width = end - earliest;
    if (end === keptEnd || width < MIN_MOVED_STROKE_WIDTH) {
        return null;
    }
    return { ...stroke, x: earliest, width };
}

function separateStrokes(row: readonly Stroke[]): Stroke[] {
    const kept: Stroke[] = [];
    for (const stroke of row.toSorted((first, second) => first.x - second.x)) {
        const previous = kept.at(-1);
        if (!previous) {
            kept.push(stroke);
            continue;
        }

        const accent = accentOverKept(stroke, previous);
        if (accent) {
            kept[kept.length - 1] = accent;
            continue;
        }

        const clear = clearOfKept(stroke, previous);
        if (clear) {
            const width = Math.min(previous.width, clear.x - previous.x - MIN_STROKE_GAP);
            kept[kept.length - 1] = { ...previous, width };
            kept.push(clear);
        }
    }
    return kept;
}

function strokePath({ x, y, width, height }: Stroke): string {
    const across = round(width);
    const down = round(height);
    return `M${round(x)} ${round(y)}h${across}v${down}h${-across}z`;
}

/** The notes of the `span` beats that start `from` beats into the clip, each placed as the whole clip places it. */
function shapesPath(
    clip: ClipRenderModel,
    pitches: ReturnType<typeof resolveMidiPitchWindow>,
    { from, span }: { from: number; span: number }
): string {
    const pictureWidth = CLIP_PREVIEW_WIDTH * PIXEL_SCALE;
    const pixelsPerBeat = pictureWidth / span;
    const frame = {
        x: -from * pixelsPerBeat,
        width: (clip.endBeat - clip.startBeat) * pixelsPerBeat,
        contentTop: 0,
        contentHeight: CLIP_PREVIEW_HEIGHT * PIXEL_SCALE,
    };
    const area = { frame, window: pitches };
    const visibleBeats = { from: clip.startBeat + from, to: clip.startBeat + from + span };
    const rows = new Map<number, Stroke[]>();
    forEachMidiPreviewShape(clip, area, { pixelScale: PIXEL_SCALE, visibleBeats }, ({ x, y, width, height }) => {
        // Shapes reach a device pixel past each side of the view, where they would count as notes of this picture.
        const left = Math.max(x, 0);
        const right = Math.min(x + width, pictureWidth);
        if (right <= left) {
            return;
        }

        // A row is what stands on one foot: drum hits of one row differ in height.
        const foot = y + height;
        const row = rows.get(foot) ?? [];
        row.push({
            x: left / PIXEL_SCALE,
            y: y / PIXEL_SCALE,
            width: (right - left) / PIXEL_SCALE,
            height: height / PIXEL_SCALE,
        });
        rows.set(foot, row);
    });
    return Array.from(rows.values())
        .flatMap((row) => separateStrokes(row))
        .map((stroke) => strokePath(stroke))
        .join('');
}

function notesPath(source: ClipPreviewSource): string {
    const clip = renderClip(source);
    if (clip.midiNotes.length === 0 || clip.endBeat <= clip.startBeat) {
        return '';
    }

    const pitches = resolveMidiPitchWindow(clip.midiNotes, false, CLIP_PREVIEW_HEIGHT);
    const duration = clip.endBeat - clip.startBeat;
    const span = Math.min(PICTURE_BEATS, duration);
    // A clip that opens on silence shows its first notes, so it is not mistaken for an empty one.
    for (let blockStart = 0; blockStart < duration; blockStart += PICTURE_BEATS) {
        const path = shapesPath(clip, pitches, { from: Math.min(blockStart, duration - span), span });
        if (path) {
            return path;
        }
    }
    return '';
}

/** Out along the top of one loop pass's peaks and back along the bottom, the last peak held to the pass's end. */
function outlinePath(binEdges: Float64Array, peaks: ArrayLike<number>, x: (beat: number) => number): string {
    const middle = CLIP_PREVIEW_HEIGHT / 2;
    const points = Array.from(binEdges, (beat, index) => ({
        across: round(x(beat)),
        peak: peaks[Math.min(index, peaks.length - 1)] ?? 0,
    }));
    const top = points.map(({ across, peak }) => `L${across} ${round(middle - peak * middle)}`);
    const bottom = points.toReversed().map(({ across, peak }) => `L${across} ${round(middle + peak * middle)}`);
    return `M${points[0]?.across ?? 0} ${middle}${top.join('')}${bottom.join('')}z`;
}

function readPeaks(bufferId: string, { numBins, span }: AudioWaveformOccurrence): Float32Array {
    const { startSample, endSample } = span;
    return getCachedAudioBufferWaveformPeaks({ bufferId, numBins, startSample, endSample });
}

/** One shape across the whole preview, as tall as the loudest of the peaks. */
function bandPath(peaks: readonly number[]): string {
    if (peaks.length === 0) {
        return '';
    }

    const middle = CLIP_PREVIEW_HEIGHT / 2;
    const reach = Math.max(...peaks) * middle;
    return `M0 ${round(middle - reach)}h${CLIP_PREVIEW_WIDTH}v${round(reach * 2)}h${-CLIP_PREVIEW_WIDTH}z`;
}

function waveformPath(source: ClipPreviewSource): string {
    const bufferId = source.clip.audioBufferId;
    const { buffer } = source;
    const beatCount = source.clip.endBeat - source.clip.startBeat;
    if (!bufferId || !buffer || beatCount <= 0) {
        return '';
    }

    const loop = projectClipLoopExpansion({
        clipDurationBeats: beatCount,
        configuredLoopLengthBeats: source.clip.loopLength,
        loopEnabled: source.clip.loopEnabled ?? false,
    });
    const isSolidLoop = loop.iterationCount > CLIP_PREVIEW_WIDTH;
    // The passes of a solid loop repeat one another, so only the first is read.
    let readBeats = beatCount;
    if (isSolidLoop) {
        readBeats = loop.loopLengthBeats;
    }

    const timeline = captureWaveformTimeline(source.tempo, source.tempoChanges);
    const clip = {
        ...renderClip(source),
        endBeat: source.clip.startBeat + readBeats,
        clipStartTempo: timeline.tempoAtBeat(source.clip.startBeat),
    };
    const model = {
        viewportStartBeat: clip.startBeat,
        viewportEndBeat: clip.endBeat,
        pixelsPerBeat: CLIP_PREVIEW_WIDTH / readBeats,
        minBins: 1,
        tempo: source.tempo,
        sourceTimeline: timeline,
    };
    const occurrences = getAudioWaveformOccurrences({
        clip,
        model,
        sampleRate: buffer.sampleRate,
        bufferLength: buffer.length,
        maxBins: CLIP_PREVIEW_WIDTH,
    });
    if (isSolidLoop) {
        return bandPath(occurrences.flatMap((occurrence) => Array.from(readPeaks(bufferId, occurrence))));
    }

    return occurrences
        .map((occurrence) => {
            const peaks = readPeaks(bufferId, occurrence);
            if (peaks.length === 0) {
                return '';
            }
            const beats = getAudioWaveformPeakBeats({ clip, model, occurrence, binCount: peaks.length });
            return outlinePath(beats, peaks, (beat) => (beat - clip.startBeat) * model.pixelsPerBeat);
        })
        .join('');
}

function isUnchanged(cached: CachedClipPreviewPath, source: ClipPreviewSource): boolean {
    const cachedBuffer = cached.buffer?.deref() ?? null;
    return (
        cached.notes === source.notes &&
        cached.drumNotes === source.drumNotes &&
        cached.tempo === source.tempo &&
        cached.tempoChanges === source.tempoChanges &&
        cached.warp === source.warp &&
        cachedBuffer === source.buffer
    );
}

/**
 * The clip's preview in a `CLIP_PREVIEW_WIDTH` by `CLIP_PREVIEW_HEIGHT` box, empty when there is
 * nothing to draw. It is built again only when the clip or what places its content changes.
 */
export function readClipPreviewPath(source: ClipPreviewSource): string {
    const cached = paths.get(source.clip);
    if (cached && isUnchanged(cached, source)) {
        return cached.path;
    }

    let path: string;
    if (source.clip.type === 'midi') {
        path = notesPath(source);
    } else {
        path = waveformPath(source);
    }
    const { buffer, ...rest } = source;
    let weakBuffer: WeakRef<AudioBuffer> | undefined;
    if (buffer) {
        weakBuffer = new WeakRef(buffer);
    }
    paths.set(source.clip, { ...rest, buffer: weakBuffer, path });
    return path;
}
