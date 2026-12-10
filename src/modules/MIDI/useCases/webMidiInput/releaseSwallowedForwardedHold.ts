import { sendNativeLiveMidiChannel } from '#/modules/AudioEngine/useCases';
import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { CC_RESET_ALL_CONTROLLERS, HELD_PEDAL_CONTROLLERS } from '../../models/MidiControllerState';
import { type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

import { releaseMatchingForwardedHolds } from './releaseMatchingForwardedHolds';

type SwallowedMessage = Readonly<{
    channel: number;
    message:
        | Readonly<{ kind: 'control-change'; controller: number; value: number }>
        | Readonly<{ kind: 'pitch-bend'; value: number }>;
}>;

/** Whether `hold` is one the swallowed message would have let go of. */
function isLetGoBy({ message }: SwallowedMessage, { release }: ForwardedLiveHold): boolean {
    if (message.kind === 'pitch-bend') {
        return message.value === PITCH_BEND_CENTER && release.kind === 'pitch-bend';
    }
    if (message.controller === CC_RESET_ALL_CONTROLLERS) {
        return true;
    }
    return (
        HELD_PEDAL_CONTROLLERS.includes(message.controller) &&
        isPedalControllerLift(message.controller, message.value) &&
        release.kind === 'control-change' &&
        release.controller === message.controller
    );
}

/**
 * Release what the player let go of when a stop, a locate or a new input
 * session drops their lift, centred bend or Reset All Controllers unrun from
 * the channel's queue (#7685). A pedal or a wheel is physical state, so the
 * session ending must not swallow the player's release: each matching hold
 * on a hosted device is sent its value-0 pedal or centred bend and forgotten.
 */
export function releaseSwallowedForwardedHold(swallowed: SwallowedMessage): void {
    releaseMatchingForwardedHolds(
        sendNativeLiveMidiChannel,
        (hold) => hold.channel === swallowed.channel && isLetGoBy(swallowed, hold)
    );
}
