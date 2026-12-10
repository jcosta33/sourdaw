import { logger } from '#/infra/logger/appLogger';

import { oweForwardedLiveRelease } from './oweForwardedLiveRelease';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import type { ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;

async function sendOwingRefusal(send: LiveChannelSend, hold: ForwardedLiveHold): Promise<void> {
    const { trackId, deviceId, channel, release } = hold;
    const message = { trackId, deviceId, channel, message: release };
    try {
        if (await send(message)) {
            return;
        }
        if (oweForwardedLiveRelease(hold)) {
            logger.warn(
                '[MIDI] A hosted instrument was not sent the release of a held pedal or wheel; it is owed:',
                message
            );
        }
    } catch (error) {
        if (oweForwardedLiveRelease(hold)) {
            logger.warn(
                '[MIDI] Releasing a held pedal or wheel on a hosted instrument failed; it is owed:',
                message,
                error
            );
        }
    }
}

/**
 * Send a forwarded hold its release (a value-0 pedal or a centred bend) through
 * the live channel route (#7685). The instrument still holds the pedal or the
 * wheel when the engine does not take the release, so one it refuses, or that
 * no session is armed to carry, is reported once and owed: it is sent again on
 * each retry trigger (`retryOwedForwardedLiveReleases`) until the engine takes
 * it.
 */
export function sendForwardedLiveRelease(send: LiveChannelSend, hold: ForwardedLiveHold): void {
    void sendOwingRefusal(send, hold);
}
