import { type GainEnvelopeSeriesPoint, type Track } from '#/modules/Arrangement/stores';
import { projectAudioPlaybackPassSegments } from '#/utils/audioSourceTime';
import {
    FADE_BOUNDARY_TOLERANCE_SECONDS,
    fadeSuppressesEdgeMicroFadeIn,
    fadeSuppressesEdgeMicroFadeOut,
    hasPartialFadeEndpoints,
} from '#/utils/clipFadeEnvelope';
// Not `#/modules/Arrangement/useCases` — same cycle law as `scheduleTrackClips`.
import { envelopeGainDbToLinear } from '#/utils/clipGainEnvelopeSchedule';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';
import { projectLoopedClipFadeEnvelope } from '#/utils/projectLoopedClipFadeEnvelope';

import { resolveOfflineTrimmedClipFades } from './resolveOfflineTrimmedClipFades';
import {
    type OfflineClipEnvelopeAnchor,
    type OfflineCrossingFades,
    type OfflineClipFadeIn,
    type OfflineClipFadeOut,
} from './scheduleOfflineClipSource';

/**
 * The clip fields the audio projection reads. A comped clip (`ResolvedClip` in
 * `scheduleTrackClips`) satisfies this with its region-adjusted beats, which is
 * exactly what the inline code read before the extraction.
 */
export type OfflineProjectableAudioClip = Pick<
    Track['clips'][number],
    | 'id'
    | 'startBeat'
    | 'endBeat'
    | 'loopLength'
    | 'loopEnabled'
    | 'loopOriginBeat'
    | 'stretchMode'
    | 'stretchRatio'
    | 'gain'
    | 'fadeInBeats'
    | 'fadeOutBeats'
    | 'skipMicroFadeIn'
    | 'skipMicroFadeOut'
    | 'fadeInStartGain'
    | 'fadeInEndGain'
    | 'fadeOutStartGain'
    | 'fadeOutEndGain'
    | 'audioOffsetBeats'
    | 'audioOffsetSeconds'
    | 'audioLoopStartSeconds'
    | 'audioLoopPassEntrySeconds'
    | 'audioLoopPassOriginBeat'
>;

export type ProjectOfflineAudioClipPlaybacksInput = Readonly<{
    clip: OfflineProjectableAudioClip;
    /** `buffer.duration` of the clip's decoded material, in source seconds. */
    bufferDurationSeconds: number;
    regionStartBeat: number;
    /** `projectBeatToSeconds(regionStartBeat)`, resolved once by the caller. */
    regionStartSec: number;
    durationSeconds: number;
    /**
     * Render-time seconds at which material stops, before `compensationDelay`
     * (which this projection adds). Absent for a live session, which has no
     * region.
     */
    regionEndSeconds?: number;
    compensationDelay: number;
    projectBeatToSeconds: (beat: number) => number;
    /**
     * The flat tempo, in BPM, governing a beat — `getTempoAtBeat` under this
     * render's map, which is the function the live scheduler resolves its clip
     * tempo with.
     *
     * Deliberately separate from `projectBeatToSeconds`, which integrates every
     * change in a span: timeline placement and source-content seek answer to
     * different clocks, and `scheduleAudioClips` states that contract. A
     * buffer-content offset stays on the single rate the material was recorded
     * at, so a tempo change inside the offset span must not move it.
     */
    resolveTempoAtBeat: (beat: number) => number;
    projectWebAudioFades?: boolean;
    /**
     * Reads a clip's enabled gain-envelope series over an iteration's beat
     * span (#2865). Supplied by the Web Audio scheduler, whose render applies
     * the curve; deliberately absent from the native producers, whose wire
     * cannot carry it — they gate envelope-carrying clips out before they
     * project, so a playback this projection emits for them never holds one.
     */
    readGainEnvelopeSeries?: (
        clipId: string,
        spanStartBeats: number,
        spanEndBeats: number
    ) => readonly GainEnvelopeSeriesPoint[] | undefined;
}>;

/**
 * One playback of the clip's material — one loop iteration that survived every
 * bound. Every field is in the vocabulary of `scheduleOfflineClipSource`, and
 * of the contract's `AudioGraphClipPlayback`, which is the point of the
 * extraction: the same numbers drive both renderers.
 */
export type OfflineAudioClipPlaybackProjection = Readonly<{
    /** Destination-timeline second at which the first frame is heard. */
    startSec: number;
    /** Where playback enters the source material, in source seconds. */
    bufferOffsetSec: number;
    /** How long the uncut clip sounds, measured on the destination timeline; its fades are shaped over this. */
    playDuration: number;
    /**
     * Seconds after `startSec` at which the region end stops the playback, which
     * each renderer closes with a micro-fade over the drawn fades. Absent when
     * the region end does not stop it.
     */
    cutAfterSec?: number;
    /** Source frames consumed per destination frame; `1` unmodified. */
    playbackRate: number;
    /** The clip's own level, as a linear amplitude. */
    clipGainValue: number;
    /**
     * The clip's gain-envelope curve over this playback, folded to where the
     * sound begins (#2865). Absent when the clip carries no envelope this
     * render applies — including on the native producers, which pass no
     * reader and gate envelope-carrying clips out instead.
     */
    envelope?: readonly OfflineClipEnvelopeAnchor[];
    fadeIn?: OfflineClipFadeIn;
    fadeOut?: OfflineClipFadeOut;
    webAudioFades?: OfflineCrossingFades;
    /**
     * This playback's uncropped end on the raw (region-unshifted) timeline —
     * the boundary the schedule tally compares against, kept here so the tally
     * question stays answerable after the arithmetic moved. One loop pass may
     * project as two contiguous playbacks across its loop wrap (#4988); each
     * carries its own end.
     */
    rawIterEndSec: number;
}>;

/**
 * Just over one frame at 22.05 kHz and far under the micro-fade: absorbs whole-frame rounding, which can place a pass
 * end and a region end that name the same beat one frame apart.
 */
const REGION_END_TOLERANCE_SECONDS = 5e-5;

/**
 * Where the render and the region end bound a strip's playbacks, on its delayed
 * clock. Playbacks start inside the render and, when a region bounds it, inside
 * the region by more than frame rounding. A pass that starts inside a region is
 * projected whole, so its fades land where an uncut render puts them.
 */
function resolvePlaybackBounds(
    durationSeconds: number,
    regionEndSeconds: number | undefined,
    compensationDelay: number
): { delayedRegionEndSeconds: number; startBoundSeconds: number; laterSegmentBoundSeconds: number } {
    if (regionEndSeconds === undefined) {
        return {
            delayedRegionEndSeconds: Number.POSITIVE_INFINITY,
            startBoundSeconds: durationSeconds,
            laterSegmentBoundSeconds: durationSeconds,
        };
    }
    const delayedRegionEndSeconds = regionEndSeconds + compensationDelay;
    return {
        delayedRegionEndSeconds,
        startBoundSeconds: Math.min(durationSeconds, delayedRegionEndSeconds - REGION_END_TOLERANCE_SECONDS),
        laterSegmentBoundSeconds: Number.POSITIVE_INFINITY,
    };
}

/**
 * The playback with the cut the region end puts on it. One that ends exactly on
 * the region end is cut too unless it closes itself with a fade-out: no later
 * pass is scheduled, so the sound would stop at full level.
 */
function cutAtRegionEnd(
    playback: OfflineAudioClipPlaybackProjection,
    regionEndSec: number,
    suppressesEndMicroFade: boolean
): OfflineAudioClipPlaybackProjection {
    const endSec = playback.startSec + playback.playDuration;
    const runsPast = endSec > regionEndSec + REGION_END_TOLERANCE_SECONDS;
    const stopsOpen =
        !suppressesEndMicroFade &&
        playback.fadeOut === undefined &&
        endSec >= regionEndSec - REGION_END_TOLERANCE_SECONDS;
    if (!runsPast && !stopsOpen) {
        return playback;
    }
    return { ...playback, cutAfterSec: Math.min(playback.playDuration, regionEndSec - playback.startSec) };
}

/** Drop what starts at or past the bound, and cut what the region end stops. */
function boundPlaybacks(
    playbacks: readonly OfflineAudioClipPlaybackProjection[],
    startBoundSeconds: number,
    regionEndSec: number,
    finalPlaybackWithoutEndMicroFade?: OfflineAudioClipPlaybackProjection
): OfflineAudioClipPlaybackProjection[] {
    return playbacks
        .filter((playback) => playback.startSec < startBoundSeconds)
        .map((playback) => cutAtRegionEnd(playback, regionEndSec, playback === finalPlaybackWithoutEndMicroFade));
}

function resolveClipEdgeFadeIn(input: {
    clip: OfflineProjectableAudioClip;
    isFirstEmittedPlayback: boolean;
    isLastIter: boolean;
    trimBeforeSec: number;
    regionStartBeat: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineClipFadeIn | undefined {
    const {
        clip,
        isFirstEmittedPlayback,
        isLastIter,
        trimBeforeSec,
        regionStartBeat,
        projectBeatToSeconds,
        compensationDelay,
        regionStartSec,
    } = input;
    if (!isFirstEmittedPlayback) {
        return undefined;
    }
    if (trimBeforeSec !== 0) {
        return resolveOfflineTrimmedClipFades({
            clip,
            regionStartBeat,
            projectBeatToSeconds,
            compensationDelay,
            regionStartSec,
        }).fadeIn;
    }
    if (clip.fadeInBeats <= 0 && (clip.skipMicroFadeIn || (isLastIter && fadeSuppressesEdgeMicroFadeIn(clip)))) {
        return undefined;
    }
    if (clip.fadeInBeats <= 0) {
        return { userEndSec: undefined };
    }
    const fadeIn: OfflineClipFadeIn = {
        userEndSec: projectBeatToSeconds(clip.startBeat + clip.fadeInBeats) + compensationDelay - regionStartSec,
    };
    if (clip.fadeInStartGain !== undefined) {
        fadeIn.startGain = clip.fadeInStartGain;
    }
    if (clip.fadeInEndGain !== undefined) {
        fadeIn.endGain = clip.fadeInEndGain;
    }
    return fadeIn;
}

function resolveEdgeFadeOut(input: {
    clip: OfflineProjectableAudioClip;
    lastEmitted: OfflineAudioClipPlaybackProjection;
    regionStartBeat: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineClipFadeOut {
    const { clip, lastEmitted, regionStartBeat, projectBeatToSeconds, compensationDelay, regionStartSec } = input;
    const trimmedFadeOut = resolveOfflineTrimmedClipFades({
        clip,
        regionStartBeat,
        lastEmittedStartSec: lastEmitted.startSec,
        lastEmittedPlayDuration: lastEmitted.playDuration,
        projectBeatToSeconds,
        compensationDelay,
        regionStartSec,
    }).fadeOut;
    if (trimmedFadeOut !== null) {
        return trimmedFadeOut;
    }
    if (clip.fadeOutBeats <= 0) {
        return { userStartSec: undefined };
    }
    const fadeOut: OfflineClipFadeOut = {
        userStartSec: projectBeatToSeconds(clip.endBeat - clip.fadeOutBeats) + compensationDelay - regionStartSec,
    };
    if (clip.fadeOutStartGain !== undefined) {
        fadeOut.startGain = clip.fadeOutStartGain;
    }
    if (clip.fadeOutEndGain !== undefined) {
        fadeOut.endGain = clip.fadeOutEndGain;
    }
    return fadeOut;
}

function applyClipEdgeFadeOut(input: {
    clip: OfflineProjectableAudioClip;
    playbacks: OfflineAudioClipPlaybackProjection[];
    isFirstIter: boolean;
    isLastIter: boolean;
    passFirstPlaybackIndex: number;
    regionStartBeat: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineAudioClipPlaybackProjection | undefined {
    const {
        clip,
        playbacks,
        isFirstIter,
        isLastIter,
        passFirstPlaybackIndex,
        regionStartBeat,
        projectBeatToSeconds,
        compensationDelay,
        regionStartSec,
    } = input;
    if (!isLastIter || playbacks.length <= passFirstPlaybackIndex) {
        return undefined;
    }
    const lastEmitted = playbacks[playbacks.length - 1];
    if (!lastEmitted) {
        return undefined;
    }
    if (clip.fadeOutBeats <= 0 && (clip.skipMicroFadeOut || (isFirstIter && fadeSuppressesEdgeMicroFadeOut(clip)))) {
        return lastEmitted;
    }
    const fadeOut = resolveEdgeFadeOut({
        clip,
        lastEmitted,
        regionStartBeat,
        projectBeatToSeconds,
        compensationDelay,
        regionStartSec,
    });
    playbacks[playbacks.length - 1] = {
        ...lastEmitted,
        fadeOut,
    };
    return undefined;
}

type SegmentPlaybackContext = {
    clip: OfflineProjectableAudioClip;
    bufferDurationSeconds: number;
    regionStartBeat: number;
    regionStartSec: number;
    compensationDelay: number;
    projectBeatToSeconds: (beat: number) => number;
    safeStretchRatio: number;
    clipGainValue: number;
    iterStartBeat: number;
    isFirstIter: boolean;
    isLastIter: boolean;
    startBoundSeconds: number;
    laterSegmentBoundSeconds: number;
    envelope: readonly OfflineClipEnvelopeAnchor[] | undefined;
};

function projectSegmentPlayback(
    ctx: SegmentPlaybackContext,
    segment: ReturnType<typeof projectAudioPlaybackPassSegments>[number],
    segmentIndex: number,
    emittedPlayback: boolean
): { stop: true } | { stop: false; playback: OfflineAudioClipPlaybackProjection | null } {
    const rawSegmentStartSec =
        ctx.projectBeatToSeconds(ctx.iterStartBeat + segment.startOffsetBeats) + ctx.compensationDelay;
    const rawSegmentEndSec =
        ctx.projectBeatToSeconds(ctx.iterStartBeat + segment.endOffsetBeats) + ctx.compensationDelay;
    const segmentEndTime = rawSegmentEndSec - ctx.regionStartSec;
    const segmentSourceStartSec = segment.sourceStartSeconds;
    const segmentPreRollSec = Math.max(0, -segmentSourceStartSec) / ctx.safeStretchRatio;
    const segmentPlacementTime = rawSegmentStartSec - ctx.regionStartSec;
    const segmentStartTime = segmentPlacementTime + segmentPreRollSec;
    if (segmentIndex === 0 && segmentPlacementTime >= ctx.startBoundSeconds) {
        return { stop: true };
    }
    if (segmentStartTime >= ctx.laterSegmentBoundSeconds) {
        return { stop: false, playback: null };
    }
    const segmentDurationSec = segmentEndTime - segmentStartTime;
    const segmentBufferStartSec = Math.max(0, segmentSourceStartSec);
    const maxBufferSec = Math.max(0, ctx.bufferDurationSeconds - segmentBufferStartSec) / ctx.safeStretchRatio;
    const availableSec = Math.min(segmentDurationSec, maxBufferSec);
    const trimBeforeSec = Math.max(0, -segmentStartTime);
    const bufferOffsetSec = segmentBufferStartSec + trimBeforeSec * ctx.safeStretchRatio;
    if (bufferOffsetSec >= ctx.bufferDurationSeconds) {
        return { stop: false, playback: null };
    }
    const startSec = Math.max(0, segmentStartTime);
    const playDuration = Math.max(0, availableSec - trimBeforeSec);
    if (playDuration <= 0) {
        return { stop: false, playback: null };
    }
    const fadeIn = resolveClipEdgeFadeIn({
        clip: ctx.clip,
        isFirstEmittedPlayback: ctx.isFirstIter && !emittedPlayback,
        isLastIter: ctx.isLastIter,
        trimBeforeSec,
        regionStartBeat: ctx.regionStartBeat,
        projectBeatToSeconds: ctx.projectBeatToSeconds,
        compensationDelay: ctx.compensationDelay,
        regionStartSec: ctx.regionStartSec,
    });
    const playback: {
        startSec: number;
        bufferOffsetSec: number;
        playDuration: number;
        playbackRate: number;
        clipGainValue: number;
        rawIterEndSec: number;
        envelope?: readonly OfflineClipEnvelopeAnchor[];
        fadeIn?: OfflineClipFadeIn;
    } = {
        startSec,
        bufferOffsetSec,
        playDuration,
        playbackRate: ctx.safeStretchRatio,
        clipGainValue: ctx.clipGainValue,
        rawIterEndSec: rawSegmentEndSec,
    };
    if (ctx.envelope) {
        playback.envelope = ctx.envelope;
    }
    if (fadeIn) {
        playback.fadeIn = fadeIn;
    }
    return { stop: false, playback };
}

function resolveIterationEnvelope(
    base: ProjectOfflineAudioClipPlaybacksInput,
    iterStartBeat: number,
    iterEndBeat: number
): readonly OfflineClipEnvelopeAnchor[] | undefined {
    const { clip, projectBeatToSeconds, compensationDelay, regionStartSec } = base;
    const envelopeSeries = base.readGainEnvelopeSeries?.(
        clip.id,
        iterStartBeat - clip.startBeat,
        iterEndBeat - clip.startBeat
    );
    if (!envelopeSeries) {
        return undefined;
    }
    return envelopeSeries.map((point) => ({
        timeSec: projectBeatToSeconds(clip.startBeat + point.beatOffset) + compensationDelay - regionStartSec,
        gain: envelopeGainDbToLinear(point.gainDb),
    }));
}

function projectIterationPlaybacks(input: {
    base: ProjectOfflineAudioClipPlaybacksInput;
    loopLen: number;
    maxIterations: number;
    iter: number;
    safeStretchRatio: number;
    clipTempo: number;
    startBoundSeconds: number;
    laterSegmentBoundSeconds: number;
    playbacks: OfflineAudioClipPlaybackProjection[];
    emittedPlayback: boolean;
}): {
    stopped: boolean;
    emittedPlayback: boolean;
    skippedEndPlayback: OfflineAudioClipPlaybackProjection | undefined;
} {
    const { base, iter, loopLen, maxIterations, safeStretchRatio, clipTempo, playbacks } = input;
    const { clip, regionStartBeat, regionStartSec, compensationDelay, projectBeatToSeconds } = base;
    const iterStartBeat = clip.startBeat + iter * loopLen;
    const iterEndBeat = iterStartBeat + Math.min(loopLen, clip.endBeat - iterStartBeat);
    if (iterEndBeat <= regionStartBeat) {
        return { stopped: false, emittedPlayback: input.emittedPlayback, skippedEndPlayback: undefined };
    }
    const isFirstIter = iter === 0;
    const isLastIter = iter === maxIterations - 1;
    const passSegments = projectAudioPlaybackPassSegments({
        clip,
        loopLengthBeats: loopLen,
        iterationStartBeat: iterStartBeat,
        iterationEndBeat: iterEndBeat,
        stretchRatio: safeStretchRatio,
        tempoAtClipStart: clipTempo,
        secondsAtBeat: projectBeatToSeconds,
        isFirstIteration: isFirstIter,
        fadeInBeats: clip.fadeInBeats,
    });
    const passFirstPlaybackIndex = playbacks.length;
    const segmentContext: SegmentPlaybackContext = {
        clip,
        bufferDurationSeconds: base.bufferDurationSeconds,
        regionStartBeat,
        regionStartSec,
        compensationDelay,
        projectBeatToSeconds,
        safeStretchRatio,
        clipGainValue: clip.gain,
        iterStartBeat,
        isFirstIter,
        isLastIter,
        startBoundSeconds: input.startBoundSeconds,
        laterSegmentBoundSeconds: input.laterSegmentBoundSeconds,
        envelope: resolveIterationEnvelope(base, iterStartBeat, iterEndBeat),
    };
    let emittedPlayback = input.emittedPlayback;
    for (const [segmentIndex, segment] of passSegments.entries()) {
        const result = projectSegmentPlayback(segmentContext, segment, segmentIndex, emittedPlayback);
        if (result.stop) {
            return { stopped: true, emittedPlayback, skippedEndPlayback: undefined };
        }
        if (result.playback) {
            playbacks.push(result.playback);
            emittedPlayback = true;
        }
    }
    const skippedEndPlayback = applyClipEdgeFadeOut({
        clip,
        playbacks,
        isFirstIter,
        isLastIter,
        passFirstPlaybackIndex,
        regionStartBeat,
        projectBeatToSeconds,
        compensationDelay,
        regionStartSec,
    });
    return { stopped: false, emittedPlayback, skippedEndPlayback };
}

/**
 * Project one audio clip into the playbacks an offline render schedules.
 *
 * Lifted verbatim out of `scheduleTrackClips`, which consumes it unchanged, so
 * that the native export path (#2225) maps the *same* loop, trim, stretch and
 * fade arithmetic into `schedule-clip` commands rather than a second copy of
 * it. Pure: the two seams that were interleaved with it — the Web Audio node
 * construction and the tally — stayed with the callers.
 */
export function projectOfflineAudioClipPlaybacks(
    input: ProjectOfflineAudioClipPlaybacksInput
): OfflineAudioClipPlaybackProjection[] {
    const { clip, durationSeconds, regionEndSeconds, compensationDelay, resolveTempoAtBeat } = input;
    const { delayedRegionEndSeconds, startBoundSeconds, laterSegmentBoundSeconds } = resolvePlaybackBounds(
        durationSeconds,
        regionEndSeconds,
        compensationDelay
    );
    const clipVisualLength = clip.endBeat - clip.startBeat;
    if (clipVisualLength <= 0) {
        return [];
    }
    const loopProjection = projectClipLoopExpansion({
        clipDurationBeats: clipVisualLength,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: clip.loopEnabled ?? false,
    });
    const crossingFades = input.projectWebAudioFades
        ? projectLoopedClipFadeEnvelope({
              clip,
              loop: loopProjection,
              beatToSeconds: (beat) => input.projectBeatToSeconds(beat) + compensationDelay - input.regionStartSec,
          })
        : undefined;
    let finalSegment: OfflineAudioClipPlaybackProjection | undefined;
    const attachWebAudioFades = (bounded: OfflineAudioClipPlaybackProjection[]) => {
        if (!crossingFades?.fadeIn && !crossingFades?.fadeOut) {
            return bounded;
        }
        return bounded.map((playback) => ({
            ...playback,
            webAudioFades: {
                ...crossingFades,
                partial: hasPartialFadeEndpoints(clip),
                isLastSegment:
                    finalSegment !== undefined &&
                    playback.startSec === finalSegment.startSec &&
                    playback.rawIterEndSec === finalSegment.rawIterEndSec,
            },
        }));
    };
    const safeStretchRatio =
        clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    const clipTempo = resolveTempoAtBeat(clip.startBeat);
    const playbacks: OfflineAudioClipPlaybackProjection[] = [];
    let emittedPlayback = false;
    let finalPlaybackWithoutEndMicroFade: OfflineAudioClipPlaybackProjection | undefined;
    for (let iter = 0; iter < loopProjection.iterationCount; iter++) {
        const previousCount = playbacks.length;
        const result = projectIterationPlaybacks({
            base: input,
            loopLen: loopProjection.loopLengthBeats,
            maxIterations: loopProjection.iterationCount,
            iter,
            safeStretchRatio,
            clipTempo,
            startBoundSeconds,
            laterSegmentBoundSeconds,
            playbacks,
            emittedPlayback,
        });
        if (result.stopped) {
            return attachWebAudioFades(boundPlaybacks(playbacks, startBoundSeconds, delayedRegionEndSeconds));
        }
        emittedPlayback = result.emittedPlayback;
        if (iter === loopProjection.iterationCount - 1 && playbacks.length > previousCount) {
            const last = playbacks[playbacks.length - 1]!;
            const clipEnd = input.projectBeatToSeconds(clip.endBeat) + compensationDelay;
            if (Math.abs(last.rawIterEndSec - clipEnd) <= FADE_BOUNDARY_TOLERANCE_SECONDS) {
                finalSegment = last;
            }
        }
        if (result.skippedEndPlayback) {
            finalPlaybackWithoutEndMicroFade = result.skippedEndPlayback;
        }
    }
    return attachWebAudioFades(
        boundPlaybacks(playbacks, startBoundSeconds, delayedRegionEndSeconds, finalPlaybackWithoutEndMicroFade)
    );
}
