import { secondsToFrames } from './secondsToFrames';

/**
 * The first written time a strip's material is admitted from, for a pass that
 * starts at `startSeconds`. Straight through, that is where it sounds, moved by
 * the delay's whole frames. A looping pass that enters at or past the loop
 * start admits nothing written before it; one that enters before it carries the
 * delay's lead-in into the loop. The one rule the programme's admission and the
 * entry chase's fold boundary share.
 */
export function firstAdmittedSeconds(
    startSeconds: number,
    delayFrames: number,
    sampleRate: number,
    loopStartSeconds: number | null
): number {
    const startFrame = secondsToFrames(startSeconds, sampleRate);
    const writtenStartSeconds = (startFrame - delayFrames) / sampleRate;
    if (loopStartSeconds === null) {
        return writtenStartSeconds;
    }
    const entersFromBefore = startFrame < secondsToFrames(loopStartSeconds, sampleRate);
    return entersFromBefore ? writtenStartSeconds : loopStartSeconds;
}
