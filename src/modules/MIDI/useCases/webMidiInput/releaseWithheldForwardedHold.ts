import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState } from '../../repositories/webMidi/forwardedLiveHoldState';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Release the pedal a controller holds on a hosted instrument once its
 * messages stop going through to it (#7685): MIDI Learn took the controller
 * as a mapping, or a mapping owns it and drives a parameter instead. The
 * player's own lift is one of those messages, so it would never reach the
 * instrument. The value-0 lift goes through the same route as every other
 * release, and the hold is forgotten.
 */
export function releaseWithheldForwardedHold(
    send: typeof sendNativeLiveMidiChannel,
    withheld: Readonly<{ channel: number; controller: number }>
): void {
    const held = Array.from(forwardedLiveHoldState.values()).filter(
        ({ channel, release }) =>
            channel === withheld.channel &&
            release.kind === 'control-change' &&
            release.controller === withheld.controller
    );
    for (const hold of held) {
        forwardedLiveHoldState.delete(forwardedLiveHoldKey(hold));
    }
    for (const { trackId, deviceId, channel, release } of held) {
        void send({ trackId, deviceId, channel, message: release });
    }
}
