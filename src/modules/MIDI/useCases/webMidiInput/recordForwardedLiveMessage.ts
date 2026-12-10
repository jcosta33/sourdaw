import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { CC_RESET_ALL_CONTROLLERS, HELD_PEDAL_CONTROLLERS } from '../../models/MidiControllerState';
import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

type ForwardedLiveMessage = Readonly<{
    trackId: string;
    deviceId: string;
    channel: number;
    message:
        | Readonly<{ kind: 'control-change'; controller: number; value: number }>
        | Readonly<{ kind: 'pitch-bend'; value: number }>
        | Readonly<{ kind: 'channel-pressure'; value: number }>;
}>;

type HoldTarget = Pick<ForwardedLiveHold, 'trackId' | 'deviceId' | 'channel'>;

function wheelHold(target: HoldTarget): ForwardedLiveHold {
    return { ...target, release: { kind: 'pitch-bend', value: PITCH_BEND_CENTER } };
}

function pedalHold(target: HoldTarget, controller: number): ForwardedLiveHold {
    return { ...target, release: { kind: 'control-change', controller, value: 0 } };
}

function recordHold(hold: ForwardedLiveHold, held: boolean): ForwardedLiveHold | null {
    const key = forwardedLiveHoldKey(hold);
    if (held) {
        forwardedLiveHoldState.set(key, hold);
        return hold;
    }
    forwardedLiveHoldState.delete(key);
    return null;
}

/**
 * Note what a live channel message just forwarded to a hosted device does to
 * what the player holds there (#7685): a pedal press or an off-centre bend sets
 * the entry, a lift or a centred bend clears it, and Reset All Controllers,
 * which the instrument answers by lifting its pedals and centring its wheel,
 * clears the channel's. All Notes Off does not: it releases notes but leaves a
 * pedal down and the wheel where it is, so they are still the ones to release
 * when input stops reaching the device.
 *
 * Answers the hold the message set, if it set one, so a forward the engine
 * refuses can take back exactly that entry.
 */
export function recordForwardedLiveMessage({ message, ...target }: ForwardedLiveMessage): ForwardedLiveHold | null {
    if (message.kind === 'pitch-bend') {
        return recordHold(wheelHold(target), message.value !== PITCH_BEND_CENTER);
    }
    if (message.kind !== 'control-change') {
        return null;
    }
    const { controller, value } = message;
    if (controller === CC_RESET_ALL_CONTROLLERS) {
        recordHold(wheelHold(target), false);
        for (const pedal of HELD_PEDAL_CONTROLLERS) {
            recordHold(pedalHold(target, pedal), false);
        }
        return null;
    }
    if (!HELD_PEDAL_CONTROLLERS.includes(controller)) {
        return null;
    }
    return recordHold(pedalHold(target, controller), !isPedalControllerLift(controller, value));
}
