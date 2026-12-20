import {
    getAudioSourcePositionSeconds,
    projectAudioLoopPassSegments,
    resolveAudioSourceOffsetSeconds,
} from '#/utils/audioSourceTime';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

import { consumedStretchFactor } from './consumedStretchFactor';

/** Two loop bodies span the same source seconds within floating-point noise. */
const SAME_LOOP_BODY_SOURCE_SPAN_SECONDS = 1e-9;

type ReversibleAudioSource = Pick<
    Clip,
    | 'startBeat'
    | 'endBeat'
    | 'audioOffsetSeconds'
    | 'audioOffsetBeats'
    | 'audioUnwrappedOffsetSeconds'
    | 'audioLoopStartSeconds'
    | 'audioLoopPassEntrySeconds'
    | 'audioLoopPassOriginBeat'
    | 'stretchMode'
    | 'stretchRatio'
    | 'loopEnabled'
    | 'loopLength'
    | 'loopOriginBeat'
>;

export type ReversedAudioSourceFields = Pick<
    Clip,
    | 'audioOffsetSeconds'
    | 'audioUnwrappedOffsetSeconds'
    | 'audioLoopStartSeconds'
    | 'audioLoopPassEntrySeconds'
    | 'audioLoopPassOriginBeat'
>;

/**
 * The canonical counterpart of `reversedClipAudioOffsetBeats`. The readers
 * play `[E, X)`, where `X` is the source second they reach at the clip end
 * through the tempo map at the stretch rate (for a looped clip, the end of one
 * loop body, which every pass replays); after the whole buffer of `D`
 * seconds is mirrored that passage lives at `[D − X, D − E)`, so the entry
 * becomes `D − X`, an involution while span, map and rate hold. The mirrored
 * buffer is a fresh media basis whose repeat grid opens at the mirrored head
 * (the loop law `reverseClip` restamps its anchor by), so each provenance
 * field present restamps to the fresh-region value; an absent one stays
 * absent, since readers already default it to that value.
 *
 * `undefined` for a beat-only clip, whose legacy offset remap stays the only
 * authority; `null` when a canonical entry cannot be mirrored.
 */
export function reversedClipAudioSource(
    clip: ReversibleAudioSource,
    bufferDurationSeconds: number,
    secondsAtBeat: (beat: number) => number,
    tempoAtClipStart: number
): ReversedAudioSourceFields | null | undefined {
    if (!Number.isFinite(bufferDurationSeconds) || bufferDurationSeconds <= 0) {
        return null;
    }
    let exitSeconds: number | undefined;
    if (clip.loopEnabled) {
        const sourceEntry = resolveAudioSourceOffsetSeconds(clip, tempoAtClipStart);
        const duration = clip.endBeat - clip.startBeat;
        const stretchRatio = consumedStretchFactor(clip);
        const { loopLengthBeats } = projectClipLoopExpansion({
            clipDurationBeats: duration,
            configuredLoopLengthBeats: clip.loopLength,
            loopEnabled: true,
        });
        if (!Number.isFinite(duration) || duration <= 0) {
            return null;
        }
        const loopPeriodCount = Math.round(duration / loopLengthBeats);
        if (
            !Number.isFinite(loopPeriodCount) ||
            loopPeriodCount < 1 ||
            Math.abs(duration - loopLengthBeats * loopPeriodCount) > CLIP_LOOP_WINDOW_BEAT_TOLERANCE
        ) {
            return null;
        }
        function isLinearPeriod(start: number): boolean {
            const segments = projectAudioLoopPassSegments({
                clip,
                loopLengthBeats,
                iterationStartBeat: start,
                iterationEndBeat: start + loopLengthBeats,
                stretchRatio,
                tempoAtClipStart,
                secondsAtBeat,
            });
            return (
                segments.length > 0 &&
                segments.every(
                    (segment) =>
                        segment.sourceStartSeconds ===
                        getAudioSourcePositionSeconds(
                            sourceEntry,
                            secondsAtBeat(start + segment.startOffsetBeats) - secondsAtBeat(start),
                            stretchRatio
                        )
                )
            );
        }
        // Every pass mirrors about its own loop body, so all visible passes
        // must enter the source at the same point and read the same seconds.
        // The next period must repeat that law for the mirrored grid to hold.
        let loopBodySpanSeconds: number | undefined;
        for (let period = 0; period <= loopPeriodCount; period++) {
            const start = clip.startBeat + period * loopLengthBeats;
            if (!isLinearPeriod(start)) {
                return null;
            }
            if (period === loopPeriodCount) {
                continue;
            }
            const spanSeconds = stretchRatio * (secondsAtBeat(start + loopLengthBeats) - secondsAtBeat(start));
            if (!Number.isFinite(spanSeconds)) {
                return null;
            }
            if (loopBodySpanSeconds === undefined) {
                loopBodySpanSeconds = spanSeconds;
            } else if (Math.abs(spanSeconds - loopBodySpanSeconds) > SAME_LOOP_BODY_SOURCE_SPAN_SECONDS) {
                return null;
            }
        }
        if (loopBodySpanSeconds === undefined) {
            return null;
        }
        exitSeconds = sourceEntry + loopBodySpanSeconds;
    }
    if (clip.audioOffsetSeconds === undefined) {
        return undefined;
    }
    if (exitSeconds === undefined) {
        exitSeconds = getAudioSourcePositionSeconds(
            clip.audioOffsetSeconds,
            secondsAtBeat(clip.endBeat) - secondsAtBeat(clip.startBeat),
            consumedStretchFactor(clip)
        );
    }
    const entrySeconds = bufferDurationSeconds - exitSeconds;
    if (!Number.isFinite(entrySeconds)) {
        return null;
    }
    const fields: ReversedAudioSourceFields = { audioOffsetSeconds: entrySeconds };
    if (clip.audioUnwrappedOffsetSeconds !== undefined) {
        fields.audioUnwrappedOffsetSeconds = entrySeconds;
    }
    if (clip.audioLoopStartSeconds !== undefined) {
        fields.audioLoopStartSeconds = entrySeconds;
    }
    if (clip.audioLoopPassEntrySeconds !== undefined) {
        fields.audioLoopPassEntrySeconds = entrySeconds;
    }
    if (clip.audioLoopPassOriginBeat !== undefined) {
        fields.audioLoopPassOriginBeat = clip.startBeat;
    }
    return fields;
}
