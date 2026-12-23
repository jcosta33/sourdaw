import { MICRO_FADE_SECONDS } from '#/utils/clipFadeScheduleClamp';

export const EDGE_SILENCE_THRESHOLD = 1e-4;
const MICRO_FADE_RESIDUAL_TOLERANCE = 1.5;
const TAPER_RATIO_THRESHOLD = 0.5;

export type RenderedEdgeInfo = {
    hasPreEdgeSound: boolean;
    preEdgeMatchesMicroFadeOut: boolean;
};

/**
 * Checks whether a single channel's samples ending at `endExclusive` match a 3 ms linear
 * micro-fade-out: the final sample must sit near the linear residual and the final 1/6 of the
 * window must be noticeably quieter than the preceding 5/6 (rejecting abrupt hard stops).
 */
export function channelMatchesMicroFadeOutEnd(data: Float32Array, endExclusive: number, sampleRate: number): boolean {
    const lastIndex = endExclusive - 1;
    if (lastIndex < 0 || lastIndex >= data.length) {
        return true;
    }
    const lastFrameAbs = Math.abs(data[lastIndex] ?? 0);
    if (lastFrameAbs <= EDGE_SILENCE_THRESHOLD) {
        return true;
    }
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
    const headMean = headSum / headCount;
    const tailMean = tailSum / tailLength;
    return (
        lastFrameAbs <= (windowPeak * MICRO_FADE_RESIDUAL_TOLERANCE) / microFadeFrames &&
        tailMean < headMean * TAPER_RATIO_THRESHOLD
    );
}

/**
 * Inspects the frames immediately before `cropStartFrame` to distinguish real pre-edge sound from
 * silence or an adjacent audio clip's 3 ms linear fade-out residual.
 */
export function inspectRenderedPreEdge(buffer: AudioBuffer, cropStartFrame: number): RenderedEdgeInfo {
    if (cropStartFrame <= 0) {
        return { hasPreEdgeSound: false, preEdgeMatchesMicroFadeOut: false };
    }
    const checkStart = Math.max(0, cropStartFrame - 2);
    let hasPreEdgeSound = false;
    let preEdgeMatchesMicroFadeOut = true;
    for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
        const data = buffer.getChannelData(ch);
        let channelHasPreEdgeSound = false;
        for (let frame = checkStart; frame < cropStartFrame; frame++) {
            if (Math.abs(data[frame] ?? 0) > EDGE_SILENCE_THRESHOLD) {
                channelHasPreEdgeSound = true;
                break;
            }
        }
        if (!channelHasPreEdgeSound) {
            continue;
        }
        hasPreEdgeSound = true;
        if (preEdgeMatchesMicroFadeOut && !channelMatchesMicroFadeOutEnd(data, cropStartFrame, buffer.sampleRate)) {
            preEdgeMatchesMicroFadeOut = false;
        }
    }
    return {
        hasPreEdgeSound,
        preEdgeMatchesMicroFadeOut: hasPreEdgeSound && preEdgeMatchesMicroFadeOut,
    };
}

/** Returns true when either of the two frames immediately before `cropStartFrame` exceeds -80 dB. */
export function hasPreEdgeSoundInBuffer(buffer: AudioBuffer, cropStartFrame: number): boolean {
    return inspectRenderedPreEdge(buffer, cropStartFrame).hasPreEdgeSound;
}
