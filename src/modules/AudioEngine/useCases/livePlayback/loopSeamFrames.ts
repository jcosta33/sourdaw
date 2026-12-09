/**
 * Where a compensated strip's loop seam falls, in the engine's whole frames
 * (#7610). The one source every reader of the seam takes it from: the clip
 * split (`splitPlaybackAtLoopSeam`), the automation writer's loop span and
 * fold (`armNativeLiveAutomationWriter`), and so the frames the automation
 * producer stamps the loop's own start and end on.
 *
 * The engine loops on the region's rounded frames, so the loop is read there:
 * `startFrame` and `endFrame`. The delay is rounded once to whole frames,
 * `delayFrames`, and every delayed edge is a rounded edge plus it — the
 * delayed loop start (`cutFrame`) and the delayed loop end (`overhangEndFrame`).
 * The live automation producer is handed the region in whole frames
 * ({@link loopFrameSeconds}) and the delay in whole frames
 * ({@link wholeFrameDelaySeconds}), so on both of its routes (an `AudioParam`
 * write at the delayed second, and a `segments` write at the delayed offset
 * from the region's start frame) a write authored on frame `f` is stamped on
 * `f + delayFrames`: the loop start's own value on `cutFrame`, and a write on
 * or past the loop end on `overhangEndFrame` or later. A second formula for
 * either edge is a second answer to which frame it is.
 */

import { secondsToFrames } from './secondsToFrames';

export type LoopSeconds = Readonly<{ startSeconds: number; endSeconds: number }>;

export type LoopSeamFrames = Readonly<{
    startFrame: number;
    endFrame: number;
    lengthFrames: number;
    delayFrames: number;
    /** The delayed loop start: material before it was written ahead of the loop. */
    cutFrame: number;
    /** The delayed loop end, which the stretch past the loop end stops short of. */
    overhangEndFrame: number;
}>;

export function loopSeamFrames(loop: LoopSeconds, delaySeconds: number, sampleRate: number): LoopSeamFrames {
    const startFrame = secondsToFrames(loop.startSeconds, sampleRate);
    const endFrame = secondsToFrames(loop.endSeconds, sampleRate);
    const delayFrames = secondsToFrames(delaySeconds, sampleRate);
    return {
        startFrame,
        endFrame,
        lengthFrames: endFrame - startFrame,
        delayFrames,
        cutFrame: startFrame + delayFrames,
        overhangEndFrame: endFrame + delayFrames,
    };
}
