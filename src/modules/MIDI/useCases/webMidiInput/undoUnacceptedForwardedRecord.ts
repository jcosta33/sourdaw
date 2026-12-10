import { logger } from '#/infra/logger/appLogger';

import { forwardedLiveHoldKey } from '../../repositories/webMidi/forwardedLiveHoldKey';
import { forwardedLiveHoldState, type ForwardedLiveHold } from '../../repositories/webMidi/forwardedLiveHoldState';

import { oweForwardedLiveRelease } from './oweForwardedLiveRelease';

import type { ForwardedLiveRecord } from './recordForwardedLiveMessage';

function withdrawSetHold(set: ForwardedLiveHold | null): void {
    if (set && forwardedLiveHoldState.get(forwardedLiveHoldKey(set)) === set) {
        forwardedLiveHoldState.delete(forwardedLiveHoldKey(set));
    }
}

/**
 * Put a hold the refused message cleared back where the next release finds it:
 * held, while input still reaches its device; owed, once input has moved on,
 * because the release that ran meanwhile did not see it and no later one will.
 */
function restoreClearedHold(hold: ForwardedLiveHold, reachedByInput: (hold: ForwardedLiveHold) => boolean): void {
    const key = forwardedLiveHoldKey(hold);
    if (forwardedLiveHoldState.has(key)) {
        return;
    }
    if (reachedByInput(hold)) {
        forwardedLiveHoldState.set(key, hold);
        return;
    }
    if (oweForwardedLiveRelease(hold)) {
        const { trackId, deviceId, channel, release } = hold;
        logger.warn(
            '[MIDI] A hosted instrument input no longer reaches was not sent the release of a held pedal or wheel; it is owed:',
            { trackId, deviceId, channel, message: release }
        );
    }
}

/**
 * Owe again, unreported (it was reported when it first became owed), a release
 * the refused message replaced: the instrument never heard what replaced it.
 */
function restoreCancelledRelease(hold: ForwardedLiveHold): void {
    if (!forwardedLiveHoldState.has(forwardedLiveHoldKey(hold))) {
        oweForwardedLiveRelease(hold);
    }
}

/**
 * Put back what a forward the engine did not accept recorded (#7685): the
 * instrument never received it, so a press or a bend it set holds nothing, a
 * pedal or wheel its lift, recentre or Reset All Controllers cleared is still
 * held there, and a release it replaced is still owed. Each entry is touched
 * only while it is still what this message left: a later message on the same
 * pedal or wheel has recorded its own state, and its own answer settles it.
 */
export function undoUnacceptedForwardedRecord(
    { set, cleared, cancelled }: ForwardedLiveRecord,
    reachedByInput: (hold: ForwardedLiveHold) => boolean
): void {
    withdrawSetHold(set);
    for (const hold of cleared) {
        restoreClearedHold(hold, reachedByInput);
    }
    for (const hold of cancelled) {
        restoreCancelledRelease(hold);
    }
}
