export type RoundedRouteDelay = {
    frames: number;
    seconds: number;
};

/**
 * Round a route delay in milliseconds to whole sample frames at `sampleRate`.
 * Non-finite, zero, or negative inputs collapse to zero frames / seconds.
 */
export function roundRouteDelayToWholeFrames(delayMs: number, sampleRate: number): RoundedRouteDelay {
    if (!Number.isFinite(delayMs) || delayMs <= 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        return { frames: 0, seconds: 0 };
    }
    const frames = Math.max(0, Math.round((delayMs / 1000) * sampleRate));
    const seconds = frames === 0 ? 0 : frames / sampleRate;
    return { frames, seconds };
}
