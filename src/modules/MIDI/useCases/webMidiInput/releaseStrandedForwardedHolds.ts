import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState } from '../../repositories/webMidi/forwardedLiveHoldState';

import { sendForwardedLiveRelease } from './sendForwardedLiveRelease';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Release the pedals and the wheel the player holds on a device the track's
 * live input no longer reaches (#7685): its hosted sink moved, became a
 * built-in instrument or a MIDI transform device, or went away. Those are the
 * track's holds on any device other than its hosted sink, or on every device
 * when it has none. A value-0 pedal or a centred bend through the same route
 * frees the instrument's sustain, clears the engine's note and returns the old
 * instrument's pitch.
 */
export function releaseStrandedForwardedHolds(
    send: typeof sendNativeLiveMidiChannel,
    target: Readonly<{ trackId: string; hostedSinkId: string | null }>
): void {
    const stranded = Array.from(forwardedLiveHoldState.values()).filter(
        (hold) => hold.trackId === target.trackId && hold.deviceId !== target.hostedSinkId
    );
    for (const hold of stranded) {
        forwardedLiveHoldState.delete(forwardedLiveHoldKey(hold));
    }
    for (const hold of stranded) {
        sendForwardedLiveRelease(send, hold);
    }
}
