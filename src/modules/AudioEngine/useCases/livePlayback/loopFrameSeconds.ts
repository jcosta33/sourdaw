import { type LoopSeconds } from './loopSeamFrames';
import { secondsToFrames } from './secondsToFrames';

/** The loop as the engine plays it, on its whole frames, in seconds. */
export function loopFrameSeconds(loop: LoopSeconds, sampleRate: number): LoopSeconds {
    return {
        startSeconds: secondsToFrames(loop.startSeconds, sampleRate) / sampleRate,
        endSeconds: secondsToFrames(loop.endSeconds, sampleRate) / sampleRate,
    };
}
