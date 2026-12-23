import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';
import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';

const EDGE_SILENCE_THRESHOLD = 1e-4;
const RIGHT_EDGE_WINDOW_SECONDS = 0.01;
const MICRO_FADE_RESIDUAL_TOLERANCE = 1.5;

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

/**
 * Checks whether the final rendered frame is silent or matches the residual of a 3 ms linear
 * fade-out applied to an audio clip ending at `endBeat` (where Web Audio stops at `1 / (0.003 * sr)`).
 */
export function hasRightEdgeMicroFadeOrSilence(buffer: AudioBuffer, hasAudioClipEndingAtEnd: boolean): boolean {
    if (buffer.length <= 0 || isAudioFrameSilent(buffer, buffer.length - 1)) {
        return true;
    }
    if (!hasAudioClipEndingAtEnd) {
        return false;
    }
    const lastIndex = buffer.length - 1;
    let lastFrameAbs = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const abs = Math.abs(buffer.getChannelData(channel)[lastIndex] ?? 0);
        if (abs > lastFrameAbs) {
            lastFrameAbs = abs;
        }
    }
    const windowFrames = Math.min(
        buffer.length,
        Math.max(1, Math.floor(buffer.sampleRate * RIGHT_EDGE_WINDOW_SECONDS))
    );
    const windowStart = buffer.length - windowFrames;
    let windowPeak = 0;
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = buffer.getChannelData(channel);
        for (let frame = windowStart; frame < buffer.length; frame++) {
            const abs = Math.abs(data[frame] ?? 0);
            if (abs > windowPeak) {
                windowPeak = abs;
            }
        }
    }
    const microFadeFrames = MICRO_FADE_SECONDS * buffer.sampleRate;
    return lastFrameAbs <= (windowPeak * MICRO_FADE_RESIDUAL_TOLERANCE) / microFadeFrames;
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
}): BouncedClipMicroFadeFlags {
    const audioClips = input.clips.filter((clip) => clip.type === 'audio' && !clip.muted);
    const audioClipCrossesStart = audioClips.some(
        (clip) => clip.startBeat < input.startBeat && clip.endBeat > input.startBeat
    );
    const audioClipCrossesEnd = audioClips.some(
        (clip) => clip.startBeat < input.endBeat && clip.endBeat > input.endBeat
    );
    const hasAudioClipEndingAtEnd = audioClips.some(
        (clip) => Math.abs(clip.endBeat - input.endBeat) <= CLIP_LOOP_WINDOW_BEAT_TOLERANCE
    );

    const skipMicroFadeIn =
        !audioClipCrossesStart && (isAudioFrameSilent(input.renderedBuffer, 0) || !input.hasPreEdgeSound);
    const skipMicroFadeOut =
        !audioClipCrossesEnd && hasRightEdgeMicroFadeOrSilence(input.renderedBuffer, hasAudioClipEndingAtEnd);

    return {
        ...(skipMicroFadeIn ? { skipMicroFadeIn: true } : {}),
        ...(skipMicroFadeOut ? { skipMicroFadeOut: true } : {}),
    };
}
