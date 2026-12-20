/**
 * Split one compensated clip playback at the loop seam it meets (#7610).
 *
 * A compensated strip plays its material `d` seconds late. With a loop
 * `[start, end)` active, each pass plays the loop's own material delayed by
 * `d`, the way every DAW's delay compensation keeps a loop seamless:
 *
 * - material whose original position lies in the loop plays on every pass at
 *   its position + `d`; the part the delay pushes past the loop end lands at
 *   the loop start of every pass a wrap began, at `start + overshoot`, and
 *   never on the pass the transport entered on, which had no pass before it;
 * - material from before the loop start that the delay carries into the loop
 *   plays only on that entry pass;
 * - material at or past the loop end keeps its place, where only a transport
 *   that is not looping reaches it.
 *
 * The engine cuts a playback at the seam itself (its playhead jumps back), so
 * each part's `passScope` says which passes it sounds on. A delay as long as
 * the loop or longer pushes material more than a whole pass on; it still
 * lands on the next pass, at its overshoot taken modulo the loop length,
 * because the engine knows passes as "entry" and "after a wrap" and not by
 * number.
 *
 * Every part is a window onto the one playback: it carries the playback's own
 * fields unchanged, the one command an uncut clip would be, plus the stretch
 * of it that sounds (`window.fromFrame`, `window.toFrame`, counted from its
 * first frame) and where (`window.atFrame`). The engine evaluates the fades,
 * the source read and the gain at the part's position inside the whole
 * playback, so a fade that spans a cut keeps its slope across it and a short
 * tail wrapped from inside a fade out stays as quiet as it was.
 *
 * The cuts are made in the engine's whole frames, from the seam geometry the
 * automation writer folds on too (`loopSeamFrames`): the delayed loop start is
 * one frame both parts meeting there share, and the stretch past the loop end
 * ends at the delayed loop end, so after a fold it meets the part that starts
 * at the delayed loop start. The parts hold the frames the uncut playback
 * would, as the engine places it: from the rounded start, for the rounded
 * length.
 */

import { type AudioGraphClipPassScope, type AudioGraphClipPlayback } from '../../models/AudioGraphBackend';

import { floorDivideFrames } from './floorDivideFrames';
import { loopSeamFrames, type LoopSeamFrames, type LoopSeconds } from './loopSeamFrames';
import { secondsToFrames } from './secondsToFrames';

export type SplitPlaybackAtLoopSeamInput = Readonly<{
    playback: AudioGraphClipPlayback;
    /** The delay already in `playback.startTime`, in seconds. */
    delaySeconds: number;
    /** The active loop on the same clock as the playback, or `null`. */
    loop: LoopSeconds | null;
    /** The engine's rate: every cut is made in its whole frames. */
    sampleRate: number;
}>;

type Part = Readonly<{
    /** Where the part sits on the delayed timeline, before any wrap. */
    fromFrame: number;
    toFrame: number;
    /** Where the part sounds; differs from `fromFrame` only for a wrap. */
    atFrame: number;
    scope: AudioGraphClipPassScope;
}>;

function windowPlayback(
    playback: AudioGraphClipPlayback,
    part: Part,
    headFrame: number,
    sampleRate: number
): AudioGraphClipPlayback {
    return {
        ...playback,
        window: {
            fromFrame: part.fromFrame - headFrame,
            toFrame: part.toFrame - headFrame,
            atFrame: part.atFrame,
            sampleRate,
        },
        passScope: part.scope,
    };
}

/**
 * The parts of `[fromFrame, toFrame)` past the loop end, each moved to the
 * loop start plus its overshoot modulo the loop length, split where that
 * modulo turns. The passes it crosses are counted once, as an integer range
 * of pass indices, so the parts tile the stretch and their number is the
 * number of passes crossed.
 */
function wrappedParts(fromFrame: number, toFrame: number, seam: LoopSeamFrames): Part[] {
    const { startFrame, endFrame, lengthFrames } = seam;
    if (fromFrame >= toFrame) {
        return [];
    }
    const firstPass = floorDivideFrames(fromFrame - endFrame, lengthFrames);
    const lastPass = floorDivideFrames(toFrame - 1 - endFrame, lengthFrames);
    const parts: Part[] = [];
    for (let pass = firstPass; pass <= lastPass; pass++) {
        const passStartFrame = endFrame + pass * lengthFrames;
        const partFromFrame = Math.max(fromFrame, passStartFrame);
        parts.push({
            fromFrame: partFromFrame,
            toFrame: Math.min(toFrame, passStartFrame + lengthFrames),
            atFrame: startFrame + partFromFrame - passStartFrame,
            scope: 'after-wrap',
        });
    }
    return parts;
}

export function splitPlaybackAtLoopSeam(input: SplitPlaybackAtLoopSeamInput): AudioGraphClipPlayback[] {
    const { playback, delaySeconds, loop, sampleRate } = input;
    if (!loop || delaySeconds <= 0) {
        return [playback];
    }
    const seam = loopSeamFrames(loop, delaySeconds, sampleRate);
    // A loop of no length has no seam to cross; the engine refuses one too.
    if (seam.lengthFrames <= 0) {
        return [playback];
    }
    const headFrame = secondsToFrames(playback.startTime, sampleRate);
    const tailFrame = headFrame + secondsToFrames(playback.durationSeconds, sampleRate);
    const entryEnd = Math.min(tailFrame, seam.cutFrame);
    const reachesIntoLoop = headFrame < entryEnd && entryEnd > seam.startFrame;
    const wrapFrom = Math.max(headFrame, seam.cutFrame, seam.endFrame);
    const wrapTo = Math.min(tailFrame, seam.overhangEndFrame);
    if (!reachesIntoLoop && wrapFrom >= wrapTo) {
        return [playback];
    }

    const parts: Part[] = [];
    if (headFrame < entryEnd) {
        parts.push({
            fromFrame: headFrame,
            toFrame: entryEnd,
            atFrame: headFrame,
            scope: reachesIntoLoop ? 'entry-pass' : 'every-pass',
        });
    }
    const everyFrom = Math.max(headFrame, seam.cutFrame);
    if (everyFrom < tailFrame) {
        parts.push({ fromFrame: everyFrom, toFrame: tailFrame, atFrame: everyFrom, scope: 'every-pass' });
    }
    parts.push(...wrappedParts(wrapFrom, wrapTo, seam));
    return parts.map((part) => windowPlayback(playback, part, headFrame, sampleRate));
}
