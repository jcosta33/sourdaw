import { setMidiInputTrack as setWebMidiInputTrack } from '../../repositories/webMidi/lifecycle/setMidiInputTrack';

import { releaseHoldsOnHostedSinkMove } from './releaseHoldsOnHostedSinkMove';

/**
 * Point the live input at a track, and release what the player holds on the
 * hosted instrument the input no longer reaches when that moves its sink.
 */
export function setMidiInputTrack(
    ...args: Parameters<typeof setWebMidiInputTrack>
): ReturnType<typeof setWebMidiInputTrack> {
    setWebMidiInputTrack(...args);
    releaseHoldsOnHostedSinkMove();
}
