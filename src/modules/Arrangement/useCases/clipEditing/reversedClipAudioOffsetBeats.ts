import { projectClipLoopExpansion } from '#/utils/clipLoopProjection';

import { consumedStretchFactor } from './consumedStretchFactor';

/**
 * The beats one reversed window consumes. A looped clip mirrors one loop body
 * per pass, so its consumed length is the projected loop length, not the whole
 * clip span.
 */
export function reversedClipConsumedLengthBeats(clip: {
    startBeat: number;
    endBeat: number;
    loopEnabled?: boolean;
    loopLength?: number;
}): number {
    const clipLengthBeats = clip.endBeat - clip.startBeat;
    if (!clip.loopEnabled) {
        return clipLengthBeats;
    }
    return projectClipLoopExpansion({
        clipDurationBeats: clipLengthBeats,
        configuredLoopLengthBeats: clip.loopLength,
        loopEnabled: true,
    }).loopLengthBeats;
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
