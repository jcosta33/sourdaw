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
 * - `entry-pass`: material written before the loop start. Only the pass that
 *   enters the loop from before it plays that stretch of the timeline.
 * - `later-passes`: loop material the delay pushes past the loop end, placed at
 *   `loopStart + overshoot`. The pass that wrote it has ended by then, so it
 *   sounds on every pass after the first.
 */

import { secondsToFrames } from './secondsToFrames';

/** The passes a delayed piece of material sounds on. */
export type LoopPassScope = 'every-pass' | 'entry-pass' | 'later-passes';

export type LoopPassPlacement = Readonly<{ time: number; scope: LoopPassScope }>;

/** The looped stretch of the engine clock, half-open. */
export type LoopPassRegion = Readonly<{ startSeconds: number; endSeconds: number }>;

/**
 * Place material written at `writtenSeconds` once `delaySeconds` of
 * compensation delays it, inside the passes of `loop` (or none).
 *
 * Whether it was written ahead of the loop is decided on whole frames, so
 * material on the loop start's own frame (a loop start chase and the stored
 * messages it follows) is the loop's, whatever its sub-frame seconds.
 *
 * The overshoot past the loop end is folded by the loop's length, so a delay
 * longer than the loop still lands on the pass grid.
 */
export function placeDelayedInLoopPass(
    writtenSeconds: number,
    delaySeconds: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): LoopPassPlacement {
    const delayed = writtenSeconds + delaySeconds;
    if (!loop || delaySeconds === 0) {
        return { time: delayed, scope: 'every-pass' };
    }
    if (secondsToFrames(writtenSeconds, sampleRate) < secondsToFrames(loop.startSeconds, sampleRate)) {
        return { time: delayed, scope: 'entry-pass' };
    }
    if (delayed < loop.endSeconds) {
        return { time: delayed, scope: 'every-pass' };
    }
    const loopSeconds = loop.endSeconds - loop.startSeconds;
    return { time: loop.startSeconds + ((delayed - loop.endSeconds) % loopSeconds), scope: 'later-passes' };
}
