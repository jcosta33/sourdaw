import { secondsToFrames } from './secondsToFrames';

/**
 * A compensation delay as the whole frames the seam moves by, in seconds: the
 * delay the live automation producer places every write at, so a write
 * authored on frame `f` is stamped on `f + delayFrames` on either route and
 * the seam can tell the loop's own material from the loop end's by frame.
 */
export function wholeFrameDelaySeconds(delaySeconds: number, sampleRate: number): number {
    return secondsToFrames(delaySeconds, sampleRate) / sampleRate;
}
