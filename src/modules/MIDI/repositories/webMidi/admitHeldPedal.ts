import { clampSevenBit, isHeldPedalCc } from '../../models/MidiControllerState';

import { heldPedalState } from './heldPedalState';

function resolveHeldPedals(channel: number): Map<number, number> {
    const existing = heldPedalState.get(channel);
    if (existing) {
        return existing;
    }
    const created = new Map<number, number>();
    heldPedalState.set(channel, created);
    return created;
}

/**
 * Record a sustain, sostenuto or soft pedal position the input has received.
 *
 * Held pedals describe the physical controller, not the session, so they are
 * written when the message is admitted, in arrival order. Writing them from the
 * per-channel queue would let a session fence (transport reset, MPE toggle)
 * discard a queued lift or press and leave an earlier position standing to seed
 * the next take.
 */
export function admitHeldPedal(channel: number, cc: number, value: number): void {
    if (!isHeldPedalCc(cc)) {
        return;
    }
    resolveHeldPedals(channel).set(cc, clampSevenBit(value));
}
