import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { setMidiInputTrack as setWebMidiInputTrack } from '../../repositories/webMidi/lifecycle/setMidiInputTrack';

import { releaseForwardedLiveHolds } from './releaseForwardedLiveHolds';

export function setMidiInputTrack(
    ...args: Parameters<typeof setWebMidiInputTrack>
): ReturnType<typeof setWebMidiInputTrack> {
    // A pedal or wheel held on the old target's instrument never gets the
    // player's release once input goes to another track.
    if (getTargetTrackId() !== args[0]) {
        releaseForwardedLiveHolds();
    }
    return setWebMidiInputTrack(...args);
}
