import { clampClipFadeInDurationSeconds } from '#/utils/clipFadeScheduleClamp';

type ResolveCapturedLoopTailFramesInput = {
    loopFrames: number;
    compensationSeconds: number;
    sampleRate: number;
};

/** Return the extra capture frames needed after the musical loop end for latency and seam crossfading. */
export function resolveCapturedLoopTailFrames({
    loopFrames,
    compensationSeconds,
    sampleRate,
}: ResolveCapturedLoopTailFramesInput): number | null {
    if (
        !Number.isSafeInteger(loopFrames) ||
        loopFrames <= 0 ||
        !Number.isFinite(compensationSeconds) ||
        compensationSeconds < 0 ||
        !Number.isFinite(sampleRate) ||
        sampleRate <= 0
    ) {
        return null;
    }
    const shiftFrames = Math.round(compensationSeconds * sampleRate);
    const fadeFrames = Math.floor(clampClipFadeInDurationSeconds(0, (loopFrames - 1) / sampleRate) * sampleRate);
    if (shiftFrames >= fadeFrames) {
        return shiftFrames;
    }
    return shiftFrames + fadeFrames;
}
