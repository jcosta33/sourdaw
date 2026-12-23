import { type GainEnvelopeSeriesPoint, type Track } from '#/modules/Arrangement/stores';
import { projectAudioPlaybackPassSegments } from '#/utils/audioSourceTime';
import {
    fadeSuppressesEdgeMicroFadeIn,
    fadeSuppressesEdgeMicroFadeOut,
    hasPartialFadeEndpoints,
} from '#/utils/clipFadeEnvelope';
// Not `#/modules/Arrangement/useCases` — same cycle law as `scheduleTrackClips`.
import { envelopeGainDbToLinear } from '#/utils/clipGainEnvelopeSchedule';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';
import { boundStretchRatio } from '#/utils/stretchRatioBound';

import {
    type OfflineClipEnvelopeAnchor,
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

function resolveTrimmedPartialFadeIn(input: {
    clip: OfflineProjectableAudioClip;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineClipFadeIn | undefined {
    const { clip, projectBeatToSeconds, compensationDelay, regionStartSec } = input;
    if (clip.fadeInBeats <= 0 || !hasPartialFadeEndpoints(clip)) {
        return undefined;
    }
    const inStartSec = projectBeatToSeconds(clip.startBeat) + compensationDelay - regionStartSec;
    const userEndSec = projectBeatToSeconds(clip.startBeat + clip.fadeInBeats) + compensationDelay - regionStartSec;
    if (userEndSec <= 0 || userEndSec <= inStartSec) {
        return undefined;
    }
    const inStartGain = clip.fadeInStartGain ?? 0;
    const inEndGain = clip.fadeInEndGain ?? 1;
    const progress = Math.max(0, Math.min(1, -inStartSec / (userEndSec - inStartSec)));
    return {
        userEndSec,
        startGain: inStartGain + progress * (inEndGain - inStartGain),
        endGain: inEndGain,
    };
}

function resolveClipEdgeFadeIn(input: {
    clip: OfflineProjectableAudioClip;
    isFirstEmittedPlayback: boolean;
    trimBeforeSec: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineClipFadeIn | undefined {
    const { clip, isFirstEmittedPlayback, trimBeforeSec, projectBeatToSeconds, compensationDelay, regionStartSec } =
        input;
    if (!isFirstEmittedPlayback) {
        return undefined;
    }
    if (trimBeforeSec !== 0) {
        return resolveTrimmedPartialFadeIn(input);
    }
    if (clip.fadeInBeats <= 0 && (clip.skipMicroFadeIn || fadeSuppressesEdgeMicroFadeIn(clip))) {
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

function applyClipEdgeFadeOut(input: {
    clip: OfflineProjectableAudioClip;
    playbacks: OfflineAudioClipPlaybackProjection[];
    isLastIter: boolean;
    passFirstPlaybackIndex: number;
    projectBeatToSeconds: (beat: number) => number;
    compensationDelay: number;
    regionStartSec: number;
}): OfflineAudioClipPlaybackProjection | undefined {
    const {
        clip,
        playbacks,
        isLastIter,
        passFirstPlaybackIndex,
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
    if (clip.fadeOutBeats <= 0 && (clip.skipMicroFadeOut || fadeSuppressesEdgeMicroFadeOut(clip))) {
        return lastEmitted;
    }
    let fadeOut: OfflineClipFadeOut = { userStartSec: undefined };
    if (clip.fadeOutBeats > 0) {
        fadeOut = {
            userStartSec: projectBeatToSeconds(clip.endBeat - clip.fadeOutBeats) + compensationDelay - regionStartSec,
        };
        if (clip.fadeOutStartGain !== undefined) {
            fadeOut.startGain = clip.fadeOutStartGain;
        }
        if (clip.fadeOutEndGain !== undefined) {
            fadeOut.endGain = clip.fadeOutEndGain;
        }
    }
    playbacks[playbacks.length - 1] = {
        ...lastEmitted,
        fadeOut,
    };
    return undefined;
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
    const {
        clip,
        bufferDurationSeconds,
        regionStartBeat,
        regionStartSec,
        durationSeconds,
        regionEndSeconds,
        compensationDelay,
        projectBeatToSeconds,
        resolveTempoAtBeat,
        readGainEnvelopeSeries,
    } = input;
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
    const loopLen = loopProjection.loopLengthBeats;
    const maxIterations = loopProjection.iterationCount;

    // One shared law with the live scheduler (#2532), so a corrupt ratio
    // bounces exactly as it monitors. The stretchMode gate is this
    // projector's policy and stays here, outside the law.
    const safeStretchRatio =
        clip.stretchMode && clip.stretchMode !== 'off' ? boundStretchRatio(clip.stretchRatio ?? 1) : 1;
    const clipGainValue = clip.gain;

    const clipTempo = resolveTempoAtBeat(clip.startBeat);

    const playbacks: OfflineAudioClipPlaybackProjection[] = [];
    // Whether a playback has been emitted yet: the fade-in gate reads it so
    // the drawn fade lands on the first segment that actually sounds, never
    // on a segment index that may have emitted nothing.
    let emittedPlayback = false;
    let finalPlaybackWithoutEndMicroFade: OfflineAudioClipPlaybackProjection | undefined;
    for (let iter = 0; iter < maxIterations; iter++) {
        const iterStartBeat = clip.startBeat + iter * loopLen;
        const remainingBeats = Math.min(loopLen, clip.endBeat - iterStartBeat);
        const iterEndBeat = iterStartBeat + remainingBeats;
        if (iterEndBeat <= regionStartBeat) {
            continue;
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
        // Where this pass's playbacks begin in the array: the fade-out is
        // stamped on the pass's last emitted playback after the segment loop,
        // so the index range must be known before it runs.
        const passFirstPlaybackIndex = playbacks.length;

        // #2865 — the envelope curve's breakpoints over the pass's beat span,
        // read once per pass: every segment's playback carries the same
        // unfolded series, and its consumer folds it to where that segment's
        // sound begins, so a segment entered mid-curve continues the curve
        // rather than stepping to the next breakpoint.
        const envelopeSeries = readGainEnvelopeSeries?.(
            clip.id,
            iterStartBeat - clip.startBeat,
            iterEndBeat - clip.startBeat
        );
        const envelope = envelopeSeries
            ? envelopeSeries.map((point) => ({
                  timeSec: projectBeatToSeconds(clip.startBeat + point.beatOffset) + compensationDelay - regionStartSec,
                  gain: envelopeGainDbToLinear(point.gainDb),
              }))
            : undefined;

        for (let segmentIndex = 0; segmentIndex < passSegments.length; segmentIndex++) {
            const segment = passSegments[segmentIndex]!;
            const segmentStartBeat = iterStartBeat + segment.startOffsetBeats;
            const segmentEndBeat = iterStartBeat + segment.endOffsetBeats;

            const rawSegmentStartSec = projectBeatToSeconds(segmentStartBeat) + compensationDelay;
            const rawSegmentEndSec = projectBeatToSeconds(segmentEndBeat) + compensationDelay;
            const segmentEndTime = rawSegmentEndSec - regionStartSec;
            // Where this segment's *sound* begins: its placement on the
            // timeline, pushed back by the silent span a negative source start
            // opens at its head. The segment still ends where the pass says it
            // does, so the pre-roll shortens what is heard rather than moving
            // the tail.
            const segmentSourceStartSec = segment.sourceStartSeconds;
            const segmentPreRollSec = Math.max(0, -segmentSourceStartSec) / safeStretchRatio;
            const segmentPlacementTime = rawSegmentStartSec - regionStartSec;
            const segmentStartTime = segmentPlacementTime + segmentPreRollSec;
            // Segments are placed in time order, so the clip is done once a pass is
            // placed at the bound. A segment whose sound starts at the bound, by
            // its placement or by its pre-roll, is only skipped: after a pre-rolled
            // one, the next may still start inside.
            if (segmentIndex === 0 && segmentPlacementTime >= startBoundSeconds) {
                return boundPlaybacks(playbacks, startBoundSeconds, delayedRegionEndSeconds);
            }
            if (segmentStartTime >= laterSegmentBoundSeconds) {
                continue;
            }

            const segmentDurationSec = segmentEndTime - segmentStartTime;
            // Destination seconds, like every other quantity in this block: the
            // whole buffer read at this rate sounds for `duration / rate` of the
            // timeline. `scheduleOfflineClipSource` scales the span back into
            // source seconds for `start()`, so a ceiling stated here bounds the
            // material that is read.
            const segmentBufferStartSec = Math.max(0, segmentSourceStartSec);
            const remainingBufferSourceSec = Math.max(0, bufferDurationSeconds - segmentBufferStartSec);
            const maxBufferSec = remainingBufferSourceSec / safeStretchRatio;
            const availableSec = Math.min(segmentDurationSec, maxBufferSec);

            // If this segment straddles the render region start, trim the
            // leading portion by advancing the buffer read offset and clamping
            // start to 0. Only the pass's first segment contains the pass head,
            // so only it can straddle.
            const trimBeforeSec = Math.max(0, -segmentStartTime);
            const bufferOffsetSec = segmentBufferStartSec + trimBeforeSec * safeStretchRatio;
            if (bufferOffsetSec >= bufferDurationSeconds) {
                continue;
            }

            const startSec = Math.max(0, segmentStartTime);
            const playDuration = Math.max(0, availableSec - trimBeforeSec);

            if (playDuration <= 0) {
                continue;
            }

            // The fade in lives on the pass's first *emitted* playback — the
            // first segment that actually sounds — and the fade out on the
            // pass's last *emitted* playback, stamped after the segment loop:
            // a later loop iteration, or one entered part-way by the region
            // trim, continues an unbroken sound and must not dip at the seam.
            // A head segment whose read starts at or past the buffer's end —
            // or a wrapped tail whose pre-roll consumes its span, or whose
            // buffer end kills it — emits nothing, so both fades ride the
            // playbacks the pass actually emitted, never a segment index. The
            // live scheduler holds the same law (`startedSegments[0]` and
            // `startedSegments[startedSegments.length - 1]`, the pass's first
            // and last sounds). Within a fade that is present, a zero-length
            // user fade leaves `userEndSec`/`userStartSec` absent, which the
            // scheduler reads as the anti-click micro-fade.
            const isFirstEmittedPlayback = isFirstIter && !emittedPlayback;
            const fadeIn = resolveClipEdgeFadeIn({
                clip,
                isFirstEmittedPlayback,
                trimBeforeSec,
                projectBeatToSeconds,
                compensationDelay,
                regionStartSec,
            });

            const playback: {
                startSec: number;
                bufferOffsetSec: number;
                playDuration: number;
                playbackRate: number;
                clipGainValue: number;
                envelope?: readonly OfflineClipEnvelopeAnchor[];
                fadeIn?: OfflineClipFadeIn;
                rawIterEndSec: number;
            } = {
                startSec,
                bufferOffsetSec,
                playDuration,
                playbackRate: safeStretchRatio,
                clipGainValue,
                rawIterEndSec: rawSegmentEndSec,
            };
            if (envelope) {
                playback.envelope = envelope;
            }
            if (fadeIn) {
                playback.fadeIn = fadeIn;
            }
            playbacks.push(playback);
            emittedPlayback = true;
        }

        // The fade out lands on the last playback the pass actually emitted.
        // Keying it on the tail segment's index instead ships the pass with
        // no end fade whenever a wrapped tail dies before it emits — its
        // pre-roll consuming the span, or the buffer ending first — leaving
        // the sound the pass emitted with no drawn close, where the live
        // seam ramps the shared fade node to zero
        // (`startedSegments[startedSegments.length - 1]`).
        const skippedEndPlayback = applyClipEdgeFadeOut({
            clip,
            playbacks,
            isLastIter,
            passFirstPlaybackIndex,
            projectBeatToSeconds,
            compensationDelay,
            regionStartSec,
        });
        if (skippedEndPlayback) {
            finalPlaybackWithoutEndMicroFade = skippedEndPlayback;
        }
    }
    return boundPlaybacks(playbacks, startBoundSeconds, delayedRegionEndSeconds, finalPlaybackWithoutEndMicroFade);
}
