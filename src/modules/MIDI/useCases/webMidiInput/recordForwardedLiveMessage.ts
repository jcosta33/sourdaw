import { PITCH_BEND_CENTER } from '#/utils/midiData';
import { isPedalControllerLift } from '#/utils/pianoPedalController';

import { CC_RESET_ALL_CONTROLLERS, HELD_PEDAL_CONTROLLERS } from '../../models/MidiControllerState';
import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';
import { owedForwardedLiveReleaseState } from '../../repositories/webMidi/owedForwardedLiveReleaseState';

type ForwardedLiveMessage = Readonly<{
    trackId: string;
    deviceId: string;
    channel: number;
    message:
        | Readonly<{ kind: 'control-change'; controller: number; value: number }>
        | Readonly<{ kind: 'pitch-bend'; value: number }>
        | Readonly<{ kind: 'channel-pressure'; value: number }>;
}>;

/**
 * The hold a message set, if any, the holds it replaced or cleared, and the
 * owed releases it replaced.
 */
export type ForwardedLiveRecord = Readonly<{
    set: ForwardedLiveHold | null;
    cleared: readonly ForwardedLiveHold[];
    cancelled: readonly ForwardedLiveHold[];
}>;

type HoldTarget = Pick<ForwardedLiveHold, 'trackId' | 'deviceId' | 'channel'>;

const NOTHING_RECORDED: ForwardedLiveRecord = { set: null, cleared: [], cancelled: [] };

function wheelHold(target: HoldTarget): ForwardedLiveHold {
    return { ...target, release: { kind: 'pitch-bend', value: PITCH_BEND_CENTER } };
}

function pedalHold(target: HoldTarget, controller: number): ForwardedLiveHold {
    return { ...target, release: { kind: 'control-change', controller, value: 0 } };
}

/** Forget a release owed on the key: input reaches that pedal or wheel again, and this message replaces it. */
function cancelOwedRelease(key: string): ForwardedLiveHold[] {
    const owed = owedForwardedLiveReleaseState.owed.get(key);
    if (!owed) {
        return [];
    }
    owedForwardedLiveReleaseState.owed.delete(key);
    return [owed];
}

function recordHold(hold: ForwardedLiveHold, held: boolean): ForwardedLiveRecord {
    const key = forwardedLiveHoldKey(hold);
    const previous = forwardedLiveHoldState.get(key);
    const cleared = previous ? [previous] : [];
    const cancelled = cancelOwedRelease(key);
    if (held) {
        forwardedLiveHoldState.set(key, hold);
        return { set: hold, cleared, cancelled };
    }
    forwardedLiveHoldState.delete(key);
    return { set: null, cleared, cancelled };
}

function recordResetAllControllers(target: HoldTarget): ForwardedLiveRecord {
    const records = [wheelHold(target), ...HELD_PEDAL_CONTROLLERS.map((pedal) => pedalHold(target, pedal))].map(
        (hold) => recordHold(hold, false)
    );
    return {
        set: null,
        cleared: records.flatMap(({ cleared }) => cleared),
        cancelled: records.flatMap(({ cancelled }) => cancelled),
    };
}

/**
 * Note what a live channel message just forwarded to a hosted device does to
 * what the player holds there (#7685): a pedal press or an off-centre bend sets
 * the entry, a lift or a centred bend clears it, and Reset All Controllers,
 * which the instrument answers by lifting its pedals and centring its wheel,
 * clears the channel's. All Notes Off does not: it releases notes but leaves a
 * pedal down and the wheel where it is, so they are still the ones to release
 * when input stops reaching the device. Any of them replaces a release still
 * owed on the same pedal or wheel of that device, because input reaches it
 * again and the player's own message now says where it is.
 *
 * Answers what the message set, cleared and replaced, so a forward the engine
 * does not accept can put back exactly what it changed.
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
