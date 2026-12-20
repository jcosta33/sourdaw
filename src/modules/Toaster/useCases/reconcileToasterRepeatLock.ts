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
    const lostCapability =
        (session.lock.name === 'tune' && oldCaps.tune && !newCaps.tune) ||
        (session.lock.name === 'decay' && oldCaps.hit && !newCaps.hit);
    const rangeChanged =
        session.lock.name === 'decay' &&
        oldVoice.fmHat &&
        newVoice.fmHat &&
        oldVoice.open !== undefined &&
        newVoice.open !== undefined &&
        oldVoice.open !== newVoice.open;
    if (oldVoice.id !== newVoice.id || lostCapability || rangeChanged) {
        clearToasterRepeatLock(deviceId);
    }
}
