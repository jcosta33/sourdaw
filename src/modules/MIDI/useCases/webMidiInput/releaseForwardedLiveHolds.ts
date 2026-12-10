import { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { forwardedLiveHoldState } from '../../repositories/webMidi/forwardedLiveHoldState';

import { retryOwedForwardedLiveReleases } from './retryOwedForwardedLiveReleases';
import { sendForwardedLiveRelease } from './sendForwardedLiveRelease';

/**
 * Release every pedal and off-centre wheel the player holds on a hosted device
 * (#7685).
 *
 * The player's lift or recentre reaches the instrument only while input reaches
 * it, so when the target track changes, the input is reset or unplugged, or the
 * input is torn down, a pedal pressed there would stay held (and the engine
 * would go on treating it as the player's foot for every later stored press)
 * and a bent wheel would leave the instrument detuned. A value-0 pedal or a
 * centred bend through the same route frees the instrument's sustain, clears
 * the engine's mark and returns its pitch. A release still owed from an earlier
 * refusal is sent again first.
 */
export function releaseForwardedLiveHolds(): void {
    retryOwedForwardedLiveReleases(sendNativeLiveMidiChannel);
    const holds = [...forwardedLiveHoldState.values()];
    forwardedLiveHoldState.clear();
    for (const hold of holds) {
        sendForwardedLiveRelease(sendNativeLiveMidiChannel, hold);
    }
}
