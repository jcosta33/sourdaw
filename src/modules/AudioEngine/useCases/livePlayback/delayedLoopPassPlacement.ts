/**
 * Where material a strip's latency compensation delays sounds inside a looping
 * pass (#7444).
 *
 * The engine loops a timeline, so the same frames replay on every pass, while a
 * compensation delay is a delay line: what goes in near the loop end comes out
 * after the seam, at the start of the next pass, and what goes in before the
 * loop start comes out inside it only on the pass that played the lead-in. A
 * placement therefore says which passes the material belongs to as well as
 * where it sounds:
 *
 * - `every-pass`: the loop's own material the delay keeps inside the loop, and
 *   everything when nothing loops or nothing is delayed.
 * - `entry-pass`: material written before the loop start whose delayed frame
 *   stays before the loop end. Only the pass that enters the loop from before
 *   it plays that stretch of the timeline.
 * - `post-entry-pass`: lead-in material written before the loop start whose
 *   delayed frame reaches or passes the loop end, folded modulo the loop length
 *   to sound once on the pass after the entry pass.
 * - `later-passes`: loop material the delay pushes past the loop end, placed at
 *   `loopStart + overshoot`. The pass that wrote it has ended by then, so it
 *   sounds on every pass after the first.
 */

import { secondsToFrames } from './secondsToFrames';

/** The passes a delayed piece of material sounds on. */
export type LoopPassScope = 'every-pass' | 'entry-pass' | 'post-entry-pass' | 'later-passes';

export type LoopPassPlacement = Readonly<{ time: number; scope: LoopPassScope }>;

/** The looped stretch of the engine clock, half-open. */
export type LoopPassRegion = Readonly<{ startSeconds: number; endSeconds: number }>;

/**
 * Place material written at `writtenSeconds` once `delayFrames` whole frames
 * of compensation delay it, inside the passes of `loop` (or none).
 *
 * Decided and placed on whole frames: the delay arrives already whole (the
 * caller converted it once), and the written time and the loop bounds each
 * become a frame once, so material on the loop start's own frame (a loop start
 * chase and the stored messages it follows) is the loop's whatever its
 * sub-frame seconds, and material whose delayed frame is the loop end's is past
 * it, which a sum of seconds can put a float step short of it.
 *
 * The overshoot past the loop end is folded by the loop's length, so a delay
 * longer than the loop still lands on the pass grid.
 */
export function placeDelayedInLoopPass(
    writtenSeconds: number,
    delayFrames: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): LoopPassPlacement {
    if (delayFrames === 0) {
        return { time: writtenSeconds, scope: 'every-pass' };
    }
    const writtenFrame = secondsToFrames(writtenSeconds, sampleRate);
    const delayedFrame = writtenFrame + delayFrames;
    const delayed = delayedFrame / sampleRate;
    if (!loop) {
        return { time: delayed, scope: 'every-pass' };
    }
    const loopStartFrame = secondsToFrames(loop.startSeconds, sampleRate);
    const loopEndFrame = secondsToFrames(loop.endSeconds, sampleRate);
    if (delayedFrame < loopEndFrame) {
        return { time: delayed, scope: writtenFrame < loopStartFrame ? 'entry-pass' : 'every-pass' };
    }
    const overshootFrames = (delayedFrame - loopEndFrame) % (loopEndFrame - loopStartFrame);
    return {
        time: (loopStartFrame + overshootFrames) / sampleRate,
        scope: writtenFrame < loopStartFrame ? 'post-entry-pass' : 'later-passes',
    };
}
