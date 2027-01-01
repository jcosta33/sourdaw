import { type projectAudioPlaybackPassSegments } from '#/utils/audioSourceTime';

import { secondsBetweenBeats } from '../../models/TempoMap';
import { type TransportState } from '../../models/TransportState';
import { type TempoChange } from '../../stores/tempoMapStore';

export type AudioSegmentPlan = {
    soundStartTime: number;
    playDuration: number;
    audibleStartTime: number;
    preRollSeconds: number;
    startTime: number;
    bufferOffset: number;
    bufferDuration: number;
};

type AudioPassPreparation = {
    changes: readonly TempoChange[];
    transport: TransportState;
    fromBeat: number;
    floorsToWindowStart: boolean;
    initialSchedulingAnchor: number | undefined;
    compensation: number;
    passSegments: ReturnType<typeof projectAudioPlaybackPassSegments>;
    iterStartBeat: number;
    iterStartTime: number;
    now: number;
    stretchRatio: number;
    buffer: AudioBuffer;
    beatToAudioTime: (beat: number) => number;
};

export function prepareAudioPassSegments(input: AudioPassPreparation): AudioSegmentPlan[] {
    const {
        passSegments,
        changes,
        transport,
        fromBeat,
        floorsToWindowStart,
        initialSchedulingAnchor,
        compensation,
        iterStartBeat,
        iterStartTime,
        now,
        stretchRatio,
        buffer,
        beatToAudioTime,
    } = input;
    const plans: AudioSegmentPlan[] = [];
    for (const segment of passSegments) {
        const segmentStartBeat = iterStartBeat + segment.startOffsetBeats;
        const segmentEndBeat = iterStartBeat + segment.endOffsetBeats;
        // Timeline duration of this segment: derived from the same
        // beat→time mapping as its start so start and length agree
        // under a tempo curve.
        const segmentDurationSeconds = secondsBetweenBeats(changes, segmentStartBeat, segmentEndBeat, transport.tempo);
        // Every segment's start walks beats from the pass head's
        // one clock read (`iterStartTime`) — never from a fresh
        // `getCurrentTime()` taken after the previous segment's
        // source was built, connected and started. Chromium
        // advances `AudioContext.currentTime` once per 128-sample
        // render quantum, so a second read could land a quantum
        // late and open a ~2.67 ms live-only gap at the wrap seam
        // that the tail's read-anchored end does not have.
        const segmentStartTime =
            iterStartTime + secondsBetweenBeats(changes, iterStartBeat, segmentStartBeat, transport.tempo);
        const segmentSourceStartSeconds = segment.sourceStartSeconds;
        // A negative source start — reachable and unfloored from
        // both write paths, `slipClipContent` and a leftward
        // left-edge drag in `trimClipStart` — puts the segment's
        // head before the start of its source. Handing that number
        // to `start()` is the `RangeError` the Web Audio
        // specification requires, and this call sits in the
        // scheduler tick with no `catch` around it, so the throw
        // also skips that tick's automation, VCA and modulation
        // passes.
        //
        // The professional answer (Live, Cubase) is silence across
        // the negative span and then the file from sample 0, which
        // is what the offline render bounces. The span is source
        // seconds, so crossing it costs `span / rate` of the
        // timeline; the segment still ends where the pass says it
        // does, so the pre-roll shortens what is heard rather than
        // moving the tail.
        const sourceOffsetSeconds = Math.max(0, segmentSourceStartSeconds);
        const preRollSeconds = Math.max(0, -segmentSourceStartSeconds) / stretchRatio;
        const soundStartTime = segmentStartTime + preRollSeconds;
        const playDuration = Math.min(
            segmentDurationSeconds - preRollSeconds,
            (buffer.duration - sourceOffsetSeconds) / stretchRatio
        );
        // Nothing audible remains in this segment: the pre-roll
        // swallowed it, or its read already sits past the end of
        // the material. Starting a zero-length source would only
        // burn a node.
        if (playDuration <= 0) {
            continue;
        }

        // #4784 — a loop wrap opens the window at loopStart while
        // the beat→time anchor carries the wrapped playhead past it
        // (or, on the scheduled seam, a negative-phase beat before
        // it), so a clip spanning the wrap maps its head deep into
        // the past. The mid-buffer continuation below answered that
        // with content at `accumulatedPosition − compensation` —
        // material from before the loop when the compensation
        // outruns the distance already travelled into the pass.
        // The window's own first beat is the earliest content this
        // emission may sound; when its due instant is still ahead
        // of the source's own start, the source begins there
        // instead, holding the window's content.
        let floorStartTime = segmentStartTime;
        if (initialSchedulingAnchor !== undefined) {
            floorStartTime = Math.max(floorStartTime, initialSchedulingAnchor + compensation);
        }
        if (floorsToWindowStart && fromBeat > segmentStartBeat) {
            floorStartTime = Math.max(floorStartTime, beatToAudioTime(fromBeat));
        }
        const audibleStartTime = Math.max(soundStartTime, floorStartTime);

        let startTime = audibleStartTime;
        let bufferOffset = sourceOffsetSeconds + (audibleStartTime - soundStartTime) * stretchRatio;
        let bufferDuration = (soundStartTime + playDuration - audibleStartTime) * stretchRatio;
        if (audibleStartTime < now) {
            startTime = now;
            bufferOffset = (now - soundStartTime) * stretchRatio + sourceOffsetSeconds;
            bufferDuration = playDuration * stretchRatio + sourceOffsetSeconds - bufferOffset;
        }
        if (bufferOffset >= buffer.duration || bufferDuration <= 0) {
            continue;
        }
        plans.push({
            soundStartTime,
            playDuration,
            audibleStartTime,
            preRollSeconds,
            startTime,
            bufferOffset,
            bufferDuration,
        });
    }
    return plans;
}
