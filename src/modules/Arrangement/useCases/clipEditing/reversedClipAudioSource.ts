import {
    getAudioSourcePositionSeconds,
    projectAudioLoopPassSegments,
    resolveAudioSourceOffsetSeconds,
} from '#/utils/audioSourceTime';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';
import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { type Clip } from '../../models/Track';

import { consumedStretchFactor } from './consumedStretchFactor';

/** Two computed source times or spans are the same when they differ only by floating-point noise. */
const SAME_SOURCE_SECONDS_TOLERANCE = 1e-9;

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

type ReversedLoopPeriod = {
    clip: ReversibleAudioSource;
    secondsAtBeat: (beat: number) => number;
    tempoAtClipStart: number;
    sourceEntry: number;
    loopLengthBeats: number;
    stretchRatio: number;
};

export type ReversedAudioSourceFields = Pick<
    Clip,
    | 'audioOffsetSeconds'
    | 'audioUnwrappedOffsetSeconds'
    | 'audioLoopStartSeconds'
    | 'audioLoopPassEntrySeconds'
    | 'audioLoopPassOriginBeat'
>;

function isLinearReversedLoopPeriod(period: ReversedLoopPeriod, startBeat: number): boolean {
    const segments = projectAudioLoopPassSegments({
        clip: period.clip,
        loopLengthBeats: period.loopLengthBeats,
        iterationStartBeat: startBeat,
        iterationEndBeat: startBeat + period.loopLengthBeats,
        stretchRatio: period.stretchRatio,
        tempoAtClipStart: period.tempoAtClipStart,
        secondsAtBeat: period.secondsAtBeat,
    });
    return (
        segments.length > 0 &&
        segments.every((segment) => {
            const linearSourceSeconds = getAudioSourcePositionSeconds(
                period.sourceEntry,
                period.secondsAtBeat(startBeat + segment.startOffsetBeats) - period.secondsAtBeat(startBeat),
                period.stretchRatio
            );
            return Math.abs(segment.sourceStartSeconds - linearSourceSeconds) <= SAME_SOURCE_SECONDS_TOLERANCE;
        })
    );
}

function resolveReversedLoopExitSeconds(
    clip: ReversibleAudioSource,
    secondsAtBeat: (beat: number) => number,
    tempoAtClipStart: number
): number | null {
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
    const period: ReversedLoopPeriod = {
        clip,
        secondsAtBeat,
        tempoAtClipStart,
        sourceEntry,
        loopLengthBeats,
        stretchRatio,
    };
    // Every pass mirrors about its own loop body, so all visible passes
    // must enter the source at the same point and read the same seconds.
    // The next period must repeat that law for the mirrored grid to hold.
    let loopBodySpanSeconds: number | undefined;
    for (let periodIndex = 0; periodIndex <= loopPeriodCount; periodIndex++) {
        const startBeat = clip.startBeat + periodIndex * loopLengthBeats;
        if (!isLinearReversedLoopPeriod(period, startBeat)) {
            return null;
        }
        if (periodIndex === loopPeriodCount) {
            continue;
        }
        const spanSeconds = stretchRatio * (secondsAtBeat(startBeat + loopLengthBeats) - secondsAtBeat(startBeat));
        if (!Number.isFinite(spanSeconds)) {
            return null;
        }
        if (loopBodySpanSeconds === undefined) {
            loopBodySpanSeconds = spanSeconds;
        } else if (Math.abs(spanSeconds - loopBodySpanSeconds) > SAME_SOURCE_SECONDS_TOLERANCE) {
            return null;
        }
    }
    if (loopBodySpanSeconds === undefined) {
        return null;
    }
    return sourceEntry + loopBodySpanSeconds;
}

function restampReversedAudioSourceFields(
    clip: ReversibleAudioSource,
    entrySeconds: number
): ReversedAudioSourceFields {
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
        const loopExitSeconds = resolveReversedLoopExitSeconds(clip, secondsAtBeat, tempoAtClipStart);
        if (loopExitSeconds === null) {
            return null;
        }
        exitSeconds = loopExitSeconds;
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
    return restampReversedAudioSourceFields(clip, entrySeconds);
}
