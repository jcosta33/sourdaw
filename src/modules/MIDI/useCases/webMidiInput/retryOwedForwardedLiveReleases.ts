import { logger } from '#/infra/logger/appLogger';

import { owedForwardedLiveReleaseState } from '../../repositories/webMidi/owedForwardedLiveReleaseState';

import type { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import type { ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

type LiveChannelSend = typeof sendNativeLiveMidiChannel;

async function resendOwedRelease(send: LiveChannelSend, key: string, hold: ForwardedLiveHold): Promise<void> {
    const { owed, retrying } = owedForwardedLiveReleaseState;
    retrying.add(hold);
    try {
        const { trackId, deviceId, channel, release } = hold;
        const accepted = await send({ trackId, deviceId, channel, message: release });
        if (accepted && owed.get(key) === hold) {
            owed.delete(key);
        }
    } catch (error) {
        // Still owed: its first failure was reported as a warning when it became owed.
        logger.debug('[MIDI] Sending an owed release again failed; it stays owed:', hold, error);
    } finally {
        retrying.delete(hold);
    }
}

/**
 * Send every owed release again (#7685) that is not already on its way. One
 * the engine takes is settled, unless a later message on that pedal or wheel
 * has replaced it since; one it refuses again stays owed, unreported, for the
 * next trigger: the next forwarded live message, a move of a hosted sink or of
 * the session's carried devices, an input reset or teardown, and the next graph
 * batch the engine accepts from any source.
 */
export function retryOwedForwardedLiveReleases(send: LiveChannelSend): void {
    for (const [key, hold] of owedForwardedLiveReleaseState.owed) {
        if (!owedForwardedLiveReleaseState.retrying.has(hold)) {
            void resendOwedRelease(send, key, hold);
        }
    }
}
