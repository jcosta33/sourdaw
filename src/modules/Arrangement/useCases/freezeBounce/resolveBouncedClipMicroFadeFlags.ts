import { CLIP_LOOP_WINDOW_BEAT_TOLERANCE } from '#/utils/clipLoopOrigin';

import { type Clip } from '../../models/Track';

import { hasRightEdgeMicroFadeOrSilence } from './hasRightEdgeMicroFadeOrSilence';

const EDGE_SILENCE_THRESHOLD = 1e-4;

export type BouncedClipMicroFadeFlags = {
    skipMicroFadeIn?: true;
    skipMicroFadeOut?: true;
};

function isAudioFrameSilent(buffer: AudioBuffer, frameIndex: number, threshold = EDGE_SILENCE_THRESHOLD): boolean {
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

    const flags: BouncedClipMicroFadeFlags = {};
    if (skipMicroFadeIn) {
        flags.skipMicroFadeIn = true;
    }
    if (skipMicroFadeOut) {
        flags.skipMicroFadeOut = true;
    }
    return flags;
}
