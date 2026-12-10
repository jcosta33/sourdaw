import { logger } from '#/infra/logger/appLogger';

import type { ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';
import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

/**
 * Send a forwarded hold its release (a value-0 pedal or a centred bend) through
 * the live channel route (#7685), and report one the engine does not accept or
 * that cannot be sent: the instrument may still hold the pedal or the bend, and
 * nothing else will say so.
 */
export function sendForwardedLiveRelease(
    send: typeof sendNativeLiveMidiChannel,
    { trackId, deviceId, channel, release }: ForwardedLiveHold
): void {
    const releaseMessage = { trackId, deviceId, channel, message: release };
    void send(releaseMessage).then(
        (accepted) => {
            if (!accepted) {
                logger.warn(
                    '[MIDI] A hosted instrument was not sent the release of a held pedal or wheel:',
                    releaseMessage
                );
            }
        },
        (error: unknown) => {
            logger.warn('[MIDI] Releasing a held pedal or wheel on a hosted instrument failed:', releaseMessage, error);
        }
    );
}
