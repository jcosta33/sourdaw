import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';

const EDGE_SILENCE_THRESHOLD = 1e-4;
const MICRO_FADE_RESIDUAL_TOLERANCE = 1.5;
const TAPER_RATIO_THRESHOLD = 0.5;

export type BouncedClipMicroFadeFlags = {
    skipMicroFadeIn?: true;
    skipMicroFadeOut?: true;
};

/** Returns true when `frameIndex` is out of bounds or every channel is at or below `threshold`. */
export function isAudioFrameSilent(
    buffer: AudioBuffer,
    frameIndex: number,
    threshold = EDGE_SILENCE_THRESHOLD
): boolean {
    if (frameIndex < 0 || frameIndex >= buffer.length || buffer.numberOfChannels === 0) {
        return true;
    }
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const sample = buffer.getChannelData(channel)[frameIndex] ?? 0;
        if (Math.abs(sample) > threshold) {
            return false;
        }
    }
    return true;
}

function channelMatchesRightEdgeMicroFade(data: Float32Array, sampleRate: number): boolean {
    const endExclusive = data.length;
    const microFadeFrames = Math.max(1, Math.floor(sampleRate * MICRO_FADE_SECONDS));
    const windowStart = Math.max(0, endExclusive - microFadeFrames);
    const windowLength = endExclusive - windowStart;
    if (windowLength < 2) {
        return false;
    }
    const tailLength = Math.max(1, Math.floor(windowLength / 6));
    const splitFrame = endExclusive - tailLength;
    let windowPeak = 0;
    let headSum = 0;
    let tailSum = 0;
    for (let frame = windowStart; frame < endExclusive; frame++) {
        const abs = Math.abs(data[frame] ?? 0);
        if (abs > windowPeak) {
            windowPeak = abs;
        }
        if (frame < splitFrame) {
            headSum += abs;
        } else {
            tailSum += abs;
        }
    }
    const headCount = splitFrame - windowStart;
    if (headCount <= 0) {
        return false;
    }
    const lastFrameAbs = Math.abs(data[endExclusive - 1] ?? 0);
    const headMean = headSum / headCount;
    const tailMean = tailSum / tailLength;
    return (
        lastFrameAbs <= (windowPeak * MICRO_FADE_RESIDUAL_TOLERANCE) / microFadeFrames &&
        tailMean < headMean * TAPER_RATIO_THRESHOLD
    );
}

/**
 * Checks per channel whether the final rendered frame is silent or matches a 3 ms linear
 * fade-out applied to an audio clip ending at `endBeat`.
 */
export function hasRightEdgeMicroFadeOrSilence(buffer: AudioBuffer, hasAudioClipEndingAtEnd: boolean): boolean {
    if (buffer.length <= 0 || buffer.numberOfChannels === 0) {
        return true;
    }
    const lastIndex = buffer.length - 1;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        if (Math.abs(data[lastIndex] ?? 0) <= EDGE_SILENCE_THRESHOLD) {
            continue;
        }
        if (!hasAudioClipEndingAtEnd || !channelMatchesRightEdgeMicroFade(data, buffer.sampleRate)) {
            return false;
        }
    }
    return true;
}

/**
 * Determines which edge micro-fades are already baked into a bounced audio buffer so playback
 * does not double-fade them. Keys are omitted when not suppressed.
 */
export function resolveBouncedClipMicroFadeFlags(input: {
    clips: readonly Clip[];
    startBeat: number;
    endBeat: number;
    renderedBuffer: AudioBuffer;
    hasPreEdgeSound: boolean;
    preEdgeMatchesMicroFadeOut?: boolean;
}): BouncedClipMicroFadeFlags {
    const audioClips = input.clips.filter((clip) => clip.type === 'audio' && !clip.muted);
    const audioClipCrossesStart = audioClips.some(
        (clip) => clip.startBeat < input.startBeat && clip.endBeat > input.startBeat
    );
    const audioClipCrossesEnd = audioClips.some(
        (clip) => clip.startBeat < input.endBeat && clip.endBeat > input.endBeat
    );
    const hasAudioClipEndingAtStart = audioClips.some(
        (clip) => Math.abs(clip.endBeat - input.startBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE
    );
    const hasAudioClipEndingAtEnd = audioClips.some(
        (clip) => Math.abs(clip.endBeat - input.endBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE
    );

    const skipMicroFadeIn =
        !audioClipCrossesStart &&
        (isAudioFrameSilent(input.renderedBuffer, 0) ||
            !input.hasPreEdgeSound ||
            (hasAudioClipEndingAtStart && input.preEdgeMatchesMicroFadeOut === true));
    const skipMicroFadeOut =
        !audioClipCrossesEnd && hasRightEdgeMicroFadeOrSilence(input.renderedBuffer, hasAudioClipEndingAtEnd);

    return {
        ...(skipMicroFadeIn ? { skipMicroFadeIn: true } : {}),
        ...(skipMicroFadeOut ? { skipMicroFadeOut: true } : {}),
    };
}
