/** `seconds_to_frames` in `graph.rs`, the rounding the engine places a frame with. */
export function secondsToFrames(seconds: number, sampleRate: number): number {
    return Math.round(seconds * sampleRate);
}
