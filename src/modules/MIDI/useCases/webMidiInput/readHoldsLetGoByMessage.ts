import { type sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';

import { readPedalLift } from './readPedalLift';
import { type LiveHoldRelease } from './releaseLiveHoldsReportingFailure';

const CC_RESET_ALL_CONTROLLERS = 121;
const PITCH_BEND_CENTRE = 8192;

/**
 * What a live channel message lets go on its channel, as the holds to release,
 * or `null` when it lets go nothing: a pedal lift, Reset All Controllers (every
 * hold, so no holds named), or a bend back at its centre.
 */
export function readHoldsLetGoByMessage(
    message: Parameters<typeof sendNativeLiveMidiChannel>[0]['message']
): Pick<LiveHoldRelease, 'holds'> | null {
    if (message.kind === 'channel-pressure') {
        return null;
    }
    if (message.kind === 'pitch-bend') {
        return message.value === PITCH_BEND_CENTRE ? { holds: ['wheel'] } : null;
    }
    if (message.controller === CC_RESET_ALL_CONTROLLERS) {
        return {};
    }
    return readPedalLift(message.controller, message.value);
}
