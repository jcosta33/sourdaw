import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { consumedStretchFactor } from './consumedStretchFactor';

/**
 * The beats one reversed window consumes at the clip-start tempo. A looped clip
 * mirrors one loop body per pass, so its consumed length is the projected loop
 * length's integrated span seconds, not the whole clip span. A non-flat tempo
 * map changes the seconds one loop body spans, so the beat count that lands the
 * legacy beat alias on the correct source second is that integrated span over
 * the clip-start tempo.
 */
export function reversedClipConsumedLengthBeats(
    clip: {
        startBeat: number;
        endBeat: number;
        loopEnabled?: boolean;
        loopLength?: number;
        stretchMode?: string;
        stretchRatio?: number;
    },
    tempoAtClipStart: number,
    secondsAtBeat: (beat: number) => number
): number {
    const clipLengthBeats = clip.endBeat - clip.startBeat;
    if (!clip.loopEnabled) {
        return clipLengthBeats;
    }
    const { loopLengthBeats } = projectClipLoopExpansion({
        clipDurationBeats: clipLengthBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    });
    const stretch = consumedStretchFactor(clip);
    const spanSeconds = stretch * (secondsAtBeat(clip.startBeat + loopLengthBeats) - secondsAtBeat(clip.startBeat));
    const secondsPerBeat = 60 / tempoAtClipStart;
    return spanSeconds / (secondsPerBeat * stretch);
}

/**
 * After the whole source is mirrored, `[offset, offset + consumed)` lives at
 * `[D - offset - consumed, D - offset)`. Offset is unstretched source beats;
 * `consumed` is the window the scheduler actually reads — the clip length, one
 * loop body for a looped clip, times `stretchRatio` when stretch is on. Point
 * `audioOffsetBeats` there so a trimmed, split, slipped, or stretched clip
 * still plays its own window backwards.
 */
export function reversedClipAudioOffsetBeats(input: {
    audioOffsetBeats: number;
    clipLengthBeats: number;
    bufferLength: number;
    sampleRate: number;
    tempo: number;
    stretchMode?: string;
    stretchRatio?: number;
}): number | undefined {
    const { audioOffsetBeats, clipLengthBeats, bufferLength, sampleRate, tempo } = input;
    if (!Number.isFinite(audioOffsetBeats) || !Number.isFinite(clipLengthBeats)) {
        return undefined;
    }
    if (!Number.isFinite(bufferLength) || bufferLength <= 0) {
        return undefined;
    }
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
        return undefined;
    }
    const clipSecondsPerBeat = Number.isFinite(tempo) && tempo > 0 ? 60 / tempo : 0;
    if (clipSecondsPerBeat <= 0) {
        return undefined;
    }
    const sourceLengthBeats = bufferLength / sampleRate / clipSecondsPerBeat;
    if (!Number.isFinite(sourceLengthBeats)) {
        return undefined;
    }
    return sourceLengthBeats - audioOffsetBeats - sourceConsumedBeats(input);
}

function sourceConsumedBeats(input: { clipLengthBeats: number; stretchMode?: string; stretchRatio?: number }): number {
    return input.clipLengthBeats * consumedStretchFactor(input);
}
