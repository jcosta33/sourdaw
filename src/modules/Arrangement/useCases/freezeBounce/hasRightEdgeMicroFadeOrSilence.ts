import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

const EDGE_SILENCE_THRESHOLD = 1e-4;
const MICRO_FADE_RESIDUAL_TOLERANCE = 1.5;
const TAPER_RATIO_THRESHOLD = 0.5;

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
    if (buffer.length === 0 || buffer.numberOfChannels === 0) {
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
