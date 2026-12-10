import { logger } from '#/infra/logger/appLogger';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import type { ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;

async function sendReportingRefusal(send: LiveChannelSend, release: Parameters<LiveChannelSend>[0]): Promise<void> {
    try {
        if (await send(release)) {
            return;
        }
        logger.warn('[MIDI] A hosted instrument was not sent the release of a held pedal or wheel:', release);
    } catch (error) {
        logger.warn('[MIDI] Releasing a held pedal or wheel on a hosted instrument failed:', release, error);
    }
}

/**
 * Send a forwarded hold its release (a value-0 pedal or a centred bend) through
 * the live channel route (#7685), and report one the engine does not accept or
 * that cannot be sent: the instrument may still hold the pedal or the bend, and
 * nothing else will say so.
 */
export function sendForwardedLiveRelease(
    send: LiveChannelSend,
    { trackId, deviceId, channel, release }: ForwardedLiveHold
): void {
    void sendReportingRefusal(send, { trackId, deviceId, channel, message: release });
}
