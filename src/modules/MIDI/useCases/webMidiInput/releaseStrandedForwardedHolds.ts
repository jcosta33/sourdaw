import { takeStrandedForwardedLiveHolds } from '../../repositories/webMidi/takeStrandedForwardedLiveHolds';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Release the pedals and the wheel the player holds on a device the track's
 * live input no longer reaches (#7685): its hosted sink moved, became a
 * built-in instrument or a MIDI transform device, or went away. A value-0 pedal
 * or a centred bend through the same route frees the instrument's sustain,
 * clears the engine's note and returns the old instrument's pitch.
 */
export function releaseStrandedForwardedHolds(
    send: typeof sendNativeLiveMidiChannel,
    target: Readonly<{ trackId: string; hostedSinkId: string | null }>
): void {
    const stranded = takeStrandedForwardedLiveHolds({ trackId: target.trackId, deviceId: target.hostedSinkId });
    for (const { deviceId, channel, release } of stranded) {
        void send({ trackId: target.trackId, deviceId, channel, message: release });
    }
}
