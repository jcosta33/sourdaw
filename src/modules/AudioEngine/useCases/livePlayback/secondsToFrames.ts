/** Rounds a time to frames the way the native engine places a frame. */
export function secondsToFrames(seconds: number, sampleRate: number): number {
    return Math.round(seconds * sampleRate);
}
