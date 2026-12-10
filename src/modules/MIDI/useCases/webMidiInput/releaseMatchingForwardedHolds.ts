import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

import { sendForwardedLiveRelease } from './sendForwardedLiveRelease';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Send each forwarded hold `matches` picks its release (a value-0 pedal or a
 * centred bend) through the live channel route, and forget it (#7685).
 */
export function releaseMatchingForwardedHolds(
    send: typeof sendNativeLiveMidiChannel,
    matches: (hold: ForwardedLiveHold) => boolean
): void {
    const held = Array.from(forwardedLiveHoldState.values()).filter(matches);
    for (const hold of held) {
        forwardedLiveHoldState.delete(forwardedLiveHoldKey(hold));
    }
    for (const hold of held) {
        sendForwardedLiveRelease(send, hold);
    }
}
