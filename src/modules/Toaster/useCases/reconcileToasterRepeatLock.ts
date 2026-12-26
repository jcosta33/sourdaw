import { type ToasterKit } from '../models/ToasterKit';

import { clearToasterRepeatLock } from './clearToasterRepeatLock';
import { getToasterPadCapabilities } from './getToasterPadCapabilities';
import { activeNoteRepeatSessions } from './noteRepeatState';
import { resolveToasterPadVoice } from './resolveToasterPadVoice';

export function reconcileToasterRepeatLock(deviceId: string, previous: ToasterKit, next: ToasterKit): void {
    const session = activeNoteRepeatSessions.get(deviceId);
    if (!session?.lock) {
        return;
    }
    const oldPad = previous.pads[session.padIndex];
    const newPad = next.pads[session.padIndex];
    if (!oldPad || !newPad) {
        return;
    }
    const oldVoice = resolveToasterPadVoice(previous, oldPad);
    const newVoice = resolveToasterPadVoice(next, newPad);
    if (oldVoice.id === undefined || newVoice.id === undefined) {
        return;
    }
    const oldCaps = getToasterPadCapabilities(previous, oldPad);
    const newCaps = getToasterPadCapabilities(next, newPad);
    const lostCapability = hasLostCapability(session.lock.name, oldCaps, newCaps);
    const rangeChanged = hasChangedDecayRange(session.lock.name, oldVoice, newVoice);
    if (oldVoice.id !== newVoice.id || lostCapability || rangeChanged) {
        clearToasterRepeatLock(deviceId);
    }
}

function hasLostCapability(
    name: string,
    previous: ReturnType<typeof getToasterPadCapabilities>,
    next: ReturnType<typeof getToasterPadCapabilities>
): boolean {
    return (name === 'tune' && previous.tune && !next.tune) || (name === 'decay' && previous.hit && !next.hit);
}

function hasChangedDecayRange(
    name: string,
    previous: ReturnType<typeof resolveToasterPadVoice>,
    next: ReturnType<typeof resolveToasterPadVoice>
): boolean {
    return (
        name === 'decay' &&
        previous.fmHat &&
        next.fmHat &&
        previous.open !== undefined &&
        next.open !== undefined &&
        previous.open !== next.open
    );
}
