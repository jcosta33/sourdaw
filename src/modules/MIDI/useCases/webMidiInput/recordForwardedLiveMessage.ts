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

/** The hold a message set, if any, and the entries it replaced or cleared. */
export type ForwardedLiveRecord = Readonly<{
    set: ForwardedLiveHold | null;
    cleared: readonly ForwardedLiveHold[];
}>;

type HoldTarget = Pick<ForwardedLiveHold, 'trackId' | 'deviceId' | 'channel'>;

const NOTHING_RECORDED: ForwardedLiveRecord = { set: null, cleared: [] };

function wheelHold(target: HoldTarget): ForwardedLiveHold {
    return { ...target, release: { kind: 'pitch-bend', value: PITCH_BEND_CENTER } };
}

function pedalHold(target: HoldTarget, controller: number): ForwardedLiveHold {
    return { ...target, release: { kind: 'control-change', controller, value: 0 } };
}

function recordHold(hold: ForwardedLiveHold, held: boolean): ForwardedLiveRecord {
    const key = forwardedLiveHoldKey(hold);
    const previous = forwardedLiveHoldState.get(key);
    const cleared = previous ? [previous] : [];
    if (held) {
        forwardedLiveHoldState.set(key, hold);
        return { set: hold, cleared };
    }
    forwardedLiveHoldState.delete(key);
    return { set: null, cleared };
}

function recordResetAllControllers(target: HoldTarget): ForwardedLiveRecord {
    const records = [wheelHold(target), ...HELD_PEDAL_CONTROLLERS.map((pedal) => pedalHold(target, pedal))].map(
        (hold) => recordHold(hold, false)
    );
    return { set: null, cleared: records.flatMap(({ cleared }) => cleared) };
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
 * Answers the hold the message set and the entries it replaced or cleared, so
 * a forward the engine does not accept can put back exactly what it changed.
 */
export function recordForwardedLiveMessage({ message, ...target }: ForwardedLiveMessage): ForwardedLiveRecord {
    if (message.kind === 'pitch-bend') {
        return recordHold(wheelHold(target), message.value !== PITCH_BEND_CENTER);
    }
    if (message.kind !== 'control-change') {
        return NOTHING_RECORDED;
    }
    const { controller, value } = message;
    if (controller === CC_RESET_ALL_CONTROLLERS) {
        return recordResetAllControllers(target);
    }
    if (!HELD_PEDAL_CONTROLLERS.includes(controller)) {
        return NOTHING_RECORDED;
    }
    return recordHold(pedalHold(target, controller), !isPedalControllerLift(controller, value));
}
