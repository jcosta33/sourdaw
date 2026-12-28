import { type LoopPassRegion } from './delayedLoopPassPlacement';
import { firstAdmittedSeconds } from './firstAdmittedSeconds';
import { secondsToFrames } from './secondsToFrames';

type AdmittedSpan = Readonly<{ startSeconds: number; endSeconds: number }>;

/**
 * The span one strip's notes are admitted against, by written time.
 *
 * Straight through, a note is admitted by where it sounds, so the span moves by
 * the delay. A looping pass admits the loop's own material whole, because what
 * the delay pushes past the loop end wraps to the next pass's start, and the
 * lead-in the delay carries into the loop only when the pass enters from before
 * the loop start. The span is moved by the delay's whole frames, on frames.
 */
export function admissionSpan(
    span: AdmittedSpan,
    delayFrames: number,
    sampleRate: number,
    loop?: LoopPassRegion | null
): AdmittedSpan {
    const startSeconds = firstAdmittedSeconds(span.startSeconds, delayFrames, sampleRate, loop?.startSeconds ?? null);
    if (!loop) {
        const endFrame = secondsToFrames(span.endSeconds, sampleRate);
        return { startSeconds, endSeconds: (endFrame - delayFrames) / sampleRate };
    }
    return { startSeconds, endSeconds: loop.endSeconds };
}
