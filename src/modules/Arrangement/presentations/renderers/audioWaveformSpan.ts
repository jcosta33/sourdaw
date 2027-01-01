import {
    projectAudioLoopPassAnchoredSegments,
    projectAudioLoopPassSegments,
    resolveAudioSourceOffsetSeconds,
} from '#/utils/audioSourceTime';
import {
    resolveWarpMap,
    sourceAtTimelineBeat,
    timelineBeatAtSource,
    type WarpMap,
    type WarpMarkerLike,
} from '#/utils/audioWarpMap';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import type { ClipRenderModel, TimelineRenderModel } from '../../models/TimelineRenderModel';

type SourceTimeline = NonNullable<TimelineRenderModel['sourceTimeline']>;

/** A timeline model, or only the part of one a waveform's peaks are placed in. */
type WaveformWindow = (
    | TimelineRenderModel
    | Pick<TimelineRenderModel, 'viewportStartBeat' | 'viewportEndBeat' | 'pixelsPerBeat' | 'tempo' | 'sourceTimeline'>
) & { minBins?: number };

function flatSourceTimeline(secondsPerBeat: number): SourceTimeline {
    return {
        secondsAtBeat: (beat) => beat * secondsPerBeat,
        beatAtSeconds: (seconds) => seconds / secondsPerBeat,
    };
}

export type AudioWaveformDrawSpan = {
    startSample: number;
    endSample: number;
    leadingSilenceBeats: number;
    audibleTimelineBeats: number;
    sourceStartSeconds: number;
    sourceEndSeconds: number;
    soundStartSongSeconds: number;
    audibleStartBeat: number;
    stretchRatio: number;
};

/** One source window for one actual playback iteration. */
export function computeAudioWaveformDrawSpan({
    offsetBeats,
    offsetSeconds,
    stretchRatio,
    clipBeats,
    secondsPerBeat,
    sampleRate,
    clipStartBeat = 0,
    timeline = flatSourceTimeline(secondsPerBeat),
    bufferLengthSamples,
}: {
    offsetBeats: number;
    offsetSeconds?: number;
    stretchRatio: number;
    clipBeats: number;
    secondsPerBeat: number;
    sampleRate: number;
    clipStartBeat?: number;
    timeline?: SourceTimeline;
    bufferLengthSamples?: number;
}): AudioWaveformDrawSpan {
    const ratio = boundStretchRatio(stretchRatio);
    const sourceOffsetSeconds = resolveAudioSourceOffsetSeconds(
        { audioOffsetSeconds: offsetSeconds, audioOffsetBeats: offsetBeats },
        60 / secondsPerBeat
    );
    const sourceStartSeconds = Math.max(0, sourceOffsetSeconds);
    const sourceLimitSeconds = bufferLengthSamples === undefined ? Infinity : bufferLengthSamples / sampleRate;
    const iterationStartSeconds = timeline.secondsAtBeat(clipStartBeat);
    const iterationDurationSeconds = timeline.secondsAtBeat(clipStartBeat + clipBeats) - iterationStartSeconds;
    const preRollSeconds = Math.max(0, -sourceOffsetSeconds) / ratio;
    const soundStartSongSeconds = iterationStartSeconds + preRollSeconds;
    const audibleStartBeat = timeline.beatAtSeconds(soundStartSongSeconds);
    const audibleTimelineBeats = clipBeats - (audibleStartBeat - clipStartBeat);
    const availableSourceSeconds = Math.max(0, sourceLimitSeconds - sourceStartSeconds);
    const sourceDurationSeconds = Math.min(
        Math.max(0, iterationDurationSeconds - preRollSeconds) * ratio,
        availableSourceSeconds
    );
    const sourceEndSeconds = sourceStartSeconds + sourceDurationSeconds;

    return {
        startSample: Math.max(0, Math.floor(sourceStartSeconds * sampleRate)),
        // Peaks cover every PCM cell intersecting the half-open source span.
        // A fractional end includes its last cell; an integer end excludes it.
        endSample: Math.max(
            0,
            Math.min(
                bufferLengthSamples ?? Infinity,
                Math.ceil(sourceStartSeconds * sampleRate + sourceDurationSeconds * sampleRate)
            )
        ),
        leadingSilenceBeats: audibleStartBeat - clipStartBeat,
        audibleTimelineBeats,
        sourceStartSeconds,
        sourceEndSeconds,
        soundStartSongSeconds,
        audibleStartBeat,
        stretchRatio: ratio,
    };
}

export type AudioWaveformOccurrence = {
    iteration: number;
    span: AudioWaveformDrawSpan;
    numBins: number;
    warp?: {
        map: WarpMap;
        anchorBeat: number;
        anchorSourceSeconds: number;
    };
};

type CachedLayout = {
    timeline: TimelineRenderModel['sourceTimeline'];
    programme: ClipRenderModel['audioProgramme'];
    warp: ClipRenderModel['warp'];
    warpMarkers: readonly WarpMarkerLike[] | undefined;
    key: string;
    occurrences: readonly AudioWaveformOccurrence[];
    peakBeats: Map<string, Float64Array>;
};

const layoutCache = new WeakMap<ClipRenderModel, CachedLayout>();

function layoutKey({
    clip,
    model,
    visibleStartBeat,
    visibleEndBeat,
    sampleRate,
    bufferLength,
    maxBins,
}: {
    clip: ClipRenderModel;
    model: WaveformWindow;
    visibleStartBeat: number;
    visibleEndBeat: number;
    sampleRate: number;
    bufferLength: number;
    maxBins: number;
}): string {
    return [
        clip.startBeat,
        clip.endBeat,
        clip.audioOffsetSeconds,
        clip.audioLoopStartSeconds,
        clip.audioLoopPassEntrySeconds,
        clip.audioLoopPassOriginBeat,
        clip.loopOriginBeat,
        clip.audioOffsetBeats,
        clip.clipStartTempo,
        clip.stretchMode,
        clip.stretchRatio,
        clip.warp?.enabled,
        clip.warp?.originalTempo,
        clip.loopEnabled,
        clip.loopLength,
        model.tempo,
        visibleStartBeat,
        visibleEndBeat,
        model.pixelsPerBeat,
        model.minBins,
        sampleRate,
        bufferLength,
        maxBins,
    ].join(':');
}

function isCachedLayoutValid(
    cached: CachedLayout | undefined,
    clip: ClipRenderModel,
    model: WaveformWindow,
    key: string
): cached is CachedLayout {
    return (
        cached !== undefined &&
        cached.timeline === model.sourceTimeline &&
        cached.programme === clip.audioProgramme &&
        cached.warp === clip.warp &&
        cached.warpMarkers === clip.warp?.markers &&
        cached.key === key
    );
}

function visibleSourceWindow(
    span: AudioWaveformDrawSpan,
    timeline: SourceTimeline,
    iterationEndBeat: number,
    viewportStartBeat: number,
    viewportEndBeat: number,
    sampleRate: number
): AudioWaveformDrawSpan | null {
    const soundEndSongSeconds =
        span.soundStartSongSeconds + (span.sourceEndSeconds - span.sourceStartSeconds) / span.stretchRatio;
    const boundedEndBeat = Math.min(iterationEndBeat, viewportEndBeat);
    const boundedEndSongSeconds = timeline.secondsAtBeat(boundedEndBeat);
    const visibleStartBeat = Math.max(span.audibleStartBeat, viewportStartBeat);
    let visibleEndBeat = boundedEndBeat;
    if (boundedEndSongSeconds > soundEndSongSeconds) {
        visibleEndBeat = timeline.beatAtSeconds(soundEndSongSeconds);
    }
    if (visibleEndBeat <= visibleStartBeat) {
        return null;
    }

    // Uncropped source endpoints already belong to this span. An inverse and
    // forward round trip can move one just below its exact PCM boundary.
    let visibleStartSongSeconds = span.soundStartSongSeconds;
    let sourceStartSeconds = span.sourceStartSeconds;
    if (visibleStartBeat > span.audibleStartBeat) {
        visibleStartSongSeconds = timeline.secondsAtBeat(visibleStartBeat);
        sourceStartSeconds = Math.max(
            span.sourceStartSeconds,
            Math.min(
                span.sourceEndSeconds,
                span.sourceStartSeconds + (visibleStartSongSeconds - span.soundStartSongSeconds) * span.stretchRatio
            )
        );
    }
    let sourceEndSeconds = span.sourceEndSeconds;
    if (boundedEndSongSeconds < soundEndSongSeconds) {
        sourceEndSeconds = Math.max(
            sourceStartSeconds,
            Math.min(
                span.sourceEndSeconds,
                span.sourceStartSeconds + (boundedEndSongSeconds - span.soundStartSongSeconds) * span.stretchRatio
            )
        );
    }
    const startSample = Math.max(span.startSample, Math.floor(sourceStartSeconds * sampleRate));
    const endSample = Math.min(span.endSample, Math.ceil(sourceEndSeconds * sampleRate));
    if (endSample <= startSample) {
        return null;
    }
    return {
        ...span,
        startSample,
        endSample,
        sourceStartSeconds,
        sourceEndSeconds,
        soundStartSongSeconds: visibleStartSongSeconds,
        audibleStartBeat: visibleStartBeat,
        audibleTimelineBeats: visibleEndBeat - visibleStartBeat,
    };
}

type WaveformSource = NonNullable<ClipRenderModel['audioProgramme']>[number];
type AnchoredSegment = ReturnType<typeof projectAudioLoopPassAnchoredSegments>[number];

type OccurrenceContext = {
    source: WaveformSource;
    loopLengthBeats: number;
    firstIteration: number;
    lastIteration: number;
    visibleStartBeat: number;
    visibleEndBeat: number;
    model: WaveformWindow;
    timeline: SourceTimeline;
    sampleRate: number;
    bufferLength: number;
    maxBins: number;
};

function passBinCount(audibleBeats: number, { model, maxBins }: OccurrenceContext): number {
    return Math.max(model.minBins ?? 0, Math.min(maxBins, Math.floor(audibleBeats * model.pixelsPerBeat)));
}

function buildWarpedSegmentOccurrence({
    segment,
    iterationIndex,
    iterationStartBeat,
    warpMap,
    context,
}: {
    segment: AnchoredSegment;
    iterationIndex: number;
    iterationStartBeat: number;
    warpMap: WarpMap;
    context: OccurrenceContext;
}): AudioWaveformOccurrence | null {
    const { visibleStartBeat, visibleEndBeat, timeline, sampleRate, bufferLength } = context;
    const segmentStartBeat = iterationStartBeat + segment.startOffsetBeats;
    const segmentEndBeat = iterationStartBeat + segment.endOffsetBeats;
    const visStartBeat = Math.max(segmentStartBeat, visibleStartBeat);
    const visEndBeat = Math.min(segmentEndBeat, visibleEndBeat);
    if (visEndBeat <= visStartBeat) {
        return null;
    }
    const sourceLimitSeconds = bufferLength / sampleRate;
    const rawSourceStart = sourceAtTimelineBeat(warpMap, segment.anchorBeat, segment.anchorSourceSeconds, visStartBeat);
    const rawSourceEnd = sourceAtTimelineBeat(warpMap, segment.anchorBeat, segment.anchorSourceSeconds, visEndBeat);
    const sourceStartSeconds = Math.max(0, Math.min(sourceLimitSeconds, rawSourceStart));
    const sourceEndSeconds = Math.max(0, Math.min(sourceLimitSeconds, rawSourceEnd));
    if (sourceEndSeconds <= sourceStartSeconds) {
        return null;
    }
    const audibleStartBeat = Math.max(
        visStartBeat,
        timelineBeatAtSource(warpMap, segment.anchorBeat, segment.anchorSourceSeconds, sourceStartSeconds)
    );
    const audibleEndBeat = Math.min(
        visEndBeat,
        timelineBeatAtSource(warpMap, segment.anchorBeat, segment.anchorSourceSeconds, sourceEndSeconds)
    );
    if (audibleEndBeat <= audibleStartBeat) {
        return null;
    }
    const startSample = Math.max(0, Math.floor(sourceStartSeconds * sampleRate));
    const endSample = Math.min(bufferLength, Math.ceil(sourceEndSeconds * sampleRate));
    if (endSample <= startSample) {
        return null;
    }
    const numBins = passBinCount(audibleEndBeat - audibleStartBeat, context);
    if (numBins <= 0) {
        return null;
    }
    return {
        iteration: iterationIndex,
        span: {
            startSample,
            endSample,
            leadingSilenceBeats: audibleStartBeat - segmentStartBeat,
            audibleTimelineBeats: audibleEndBeat - audibleStartBeat,
            sourceStartSeconds,
            sourceEndSeconds,
            soundStartSongSeconds: timeline.secondsAtBeat(audibleStartBeat),
            audibleStartBeat,
            stretchRatio: 1,
        },
        numBins,
        warp: {
            map: warpMap,
            anchorBeat: segment.anchorBeat,
            anchorSourceSeconds: segment.anchorSourceSeconds,
        },
    };
}

function appendWarpedOccurrences(
    occurrences: AudioWaveformOccurrence[],
    warpMap: WarpMap,
    context: OccurrenceContext
): void {
    const { source, loopLengthBeats, firstIteration, lastIteration, model, timeline } = context;
    for (let iteration = firstIteration; iteration < lastIteration; iteration++) {
        const iterationStartBeat = source.startBeat + iteration * loopLengthBeats;
        const iterationEndBeat = Math.min(source.endBeat, iterationStartBeat + loopLengthBeats);
        const segments = projectAudioLoopPassAnchoredSegments({
            clip: source,
            loopLengthBeats,
            iterationStartBeat,
            iterationEndBeat,
            stretchRatio: 1,
            tempoAtClipStart: source.clipStartTempo ?? model.tempo,
            secondsAtBeat: timeline.secondsAtBeat,
        });
        for (const segment of segments) {
            const occurrence = buildWarpedSegmentOccurrence({
                segment,
                iterationIndex: occurrences.length,
                iterationStartBeat,
                warpMap,
                context,
            });
            if (occurrence) {
                occurrences.push(occurrence);
            }
        }
    }
}

function appendUnwarpedOccurrences(
    occurrences: AudioWaveformOccurrence[],
    ratio: number,
    context: OccurrenceContext
): void {
    const {
        source,
        loopLengthBeats,
        firstIteration,
        lastIteration,
        visibleStartBeat,
        visibleEndBeat,
        model,
        timeline,
        sampleRate,
        bufferLength,
    } = context;
    for (let iteration = firstIteration; iteration < lastIteration; iteration++) {
        const iterationStartBeat = source.startBeat + iteration * loopLengthBeats;
        const iterationEndBeat = Math.min(source.endBeat, iterationStartBeat + loopLengthBeats);
        const segments = projectAudioLoopPassSegments({
            clip: source,
            loopLengthBeats,
            iterationStartBeat,
            iterationEndBeat,
            stretchRatio: ratio,
            tempoAtClipStart: source.clipStartTempo ?? model.tempo,
            secondsAtBeat: timeline.secondsAtBeat,
        });
        for (const segment of segments) {
            const segmentStartBeat = iterationStartBeat + segment.startOffsetBeats;
            const segmentEndBeat = iterationStartBeat + segment.endOffsetBeats;
            const span = computeAudioWaveformDrawSpan({
                offsetBeats: source.audioOffsetBeats ?? 0,
                offsetSeconds: segment.sourceStartSeconds,
                stretchRatio: ratio,
                clipBeats: segmentEndBeat - segmentStartBeat,
                secondsPerBeat: 60 / (source.clipStartTempo ?? model.tempo),
                sampleRate,
                clipStartBeat: segmentStartBeat,
                timeline,
                bufferLengthSamples: bufferLength,
            });
            const visibleSpan = visibleSourceWindow(
                span,
                timeline,
                segmentEndBeat,
                visibleStartBeat,
                visibleEndBeat,
                sampleRate
            );
            if (!visibleSpan) {
                continue;
            }
            const numBins = passBinCount(visibleSpan.audibleTimelineBeats, context);
            if (numBins > 0) {
                occurrences.push({ iteration: occurrences.length, span: visibleSpan, numBins });
            }
        }
    }
}

/** One bounded uniform PCM peak window per visible actual loop occurrence. */
export function getAudioWaveformOccurrences({
    clip,
    model,
    sampleRate,
    bufferLength,
    maxBins,
}: {
    clip: ClipRenderModel;
    model: WaveformWindow;
    sampleRate: number;
    bufferLength: number;
    maxBins: number;
}): readonly AudioWaveformOccurrence[] {
    const visibleStartBeat = Math.max(model.viewportStartBeat, clip.startBeat);
    const visibleEndBeat = Math.min(model.viewportEndBeat, clip.endBeat);
    if (visibleEndBeat <= visibleStartBeat) {
        return [];
    }
    const timeline = model.sourceTimeline ?? flatSourceTimeline(60 / model.tempo);
    const key = layoutKey({ clip, model, visibleStartBeat, visibleEndBeat, sampleRate, bufferLength, maxBins });
    const cached = layoutCache.get(clip);
    if (isCachedLayoutValid(cached, clip, model, key)) {
        return cached.occurrences;
    }

    const occurrences: AudioWaveformOccurrence[] = [];
    for (const source of clip.audioProgramme ?? [clip]) {
        const clipBeats = source.endBeat - source.startBeat;
        const loop = projectClipLoopExpansion({
            clipDurationBeats: clipBeats,
            configuredLoopLengthBeats: source.loopLength,
            loopEnabled: source.loopEnabled ?? false,
        });
        const firstIteration = Math.max(0, Math.floor((visibleStartBeat - source.startBeat) / loop.loopLengthBeats));
        const lastIteration = Math.min(
            loop.iterationCount,
            Math.ceil((visibleEndBeat - source.startBeat) / loop.loopLengthBeats)
        );
        const context: OccurrenceContext = {
            source,
            loopLengthBeats: loop.loopLengthBeats,
            firstIteration,
            lastIteration,
            visibleStartBeat,
            visibleEndBeat,
            model,
            timeline,
            sampleRate,
            bufferLength,
            maxBins,
        };
        const warpMap = resolveWarpMap(source.warp, model.tempo);
        if (warpMap !== null) {
            appendWarpedOccurrences(occurrences, warpMap, context);
            continue;
        }
        const ratio =
            source.stretchMode && source.stretchMode !== 'off' ? boundStretchRatio(source.stretchRatio ?? 1) : 1;
        appendUnwarpedOccurrences(occurrences, ratio, context);
    }

    layoutCache.set(clip, {
        timeline: model.sourceTimeline,
        programme: clip.audioProgramme,
        warp: clip.warp,
        warpMarkers: clip.warp?.markers,
        key,
        occurrences,
        peakBeats: new Map(),
    });
    return occurrences;
}

/** Cached source-bin timeline beats through the same inverse song clock as playback. */
export function getAudioWaveformPeakBeats({
    clip,
    model,
    occurrence,
    binCount,
}: {
    clip: ClipRenderModel;
    model: WaveformWindow;
    occurrence: AudioWaveformOccurrence;
    binCount: number;
}): Float64Array {
    const cached = layoutCache.get(clip);
    const key = `${occurrence.iteration}:${binCount}`;
    const prior = cached?.peakBeats.get(key);
    if (prior) {
        return prior;
    }
    const beats = new Float64Array(binCount + 1);
    const span = occurrence.span;
    const sourceSpan = span.sourceEndSeconds - span.sourceStartSeconds;
    if (occurrence.warp) {
        const { map, anchorBeat, anchorSourceSeconds } = occurrence.warp;
        for (let index = 0; index <= binCount; index++) {
            const sourceSeconds = span.sourceStartSeconds + (sourceSpan * index) / binCount;
            beats[index] = timelineBeatAtSource(map, anchorBeat, anchorSourceSeconds, sourceSeconds);
        }
    } else {
        const timeline = model.sourceTimeline ?? flatSourceTimeline(60 / model.tempo);
        for (let index = 0; index <= binCount; index++) {
            const sourceSeconds = span.sourceStartSeconds + (sourceSpan * index) / binCount;
            const songSeconds =
                span.soundStartSongSeconds + (sourceSeconds - span.sourceStartSeconds) / span.stretchRatio;
            beats[index] = timeline.beatAtSeconds(songSeconds);
        }
    }
    cached?.peakBeats.set(key, beats);
    return beats;
}

/** Cached source-bin placement through the same inverse song clock as playback. */
export function getAudioWaveformPeakPositions({
    clip,
    model,
    occurrence,
    binCount,
}: {
    clip: ClipRenderModel;
    model: TimelineRenderModel;
    occurrence: AudioWaveformOccurrence;
    binCount: number;
}): Float64Array {
    const beats = getAudioWaveformPeakBeats({ clip, model, occurrence, binCount });
    const positions = new Float64Array(beats.length);
    for (let index = 0; index < beats.length; index++) {
        const beat = beats[index];
        if (beat !== undefined) {
            positions[index] = (beat - model.viewportStartBeat) * model.pixelsPerBeat;
        }
    }
    return positions;
}
