import { getTargetTrackId } from '../../repositories/webMidi/getTargetTrackId';
import { setMidiInputTrack as setWebMidiInputTrack } from '../../repositories/webMidi/lifecycle/setMidiInputTrack';

import { releaseForwardedLivePedals } from './releaseForwardedLivePedals';

export function setMidiInputTrack(
    ...args: Parameters<typeof setWebMidiInputTrack>
): ReturnType<typeof setWebMidiInputTrack> {
    // A pedal held on the old target's instrument never gets the player's lift
    // once input goes to another track.
    if (getTargetTrackId() !== args[0]) {
        releaseForwardedLivePedals();
    }
    return setWebMidiInputTrack(...args);
}
