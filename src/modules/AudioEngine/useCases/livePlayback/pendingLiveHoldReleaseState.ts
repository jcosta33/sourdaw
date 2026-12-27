/**
 * The live-hold releases the session owes the engine, per MIDI channel (#7685).
 *
 * A fixed set of sixteen masks rather than a queue: each channel's mask is the
 * union of the holds some release asked to let go and the engine has not yet
 * accepted one for, so nothing grows and nothing is dropped. The engine owns
 * what is held; this records only what was asked of it and not yet answered.
 */

import { type AudioGraphLiveHold } from '../../models/AudioGraphBackend';

export const LIVE_HOLD_BITS: Readonly<Record<AudioGraphLiveHold, number>> = {
    sustain: 1,
    sostenuto: 2,
    soft: 4,
    wheel: 8,
};

export const ALL_LIVE_HOLDS_MASK = 15;

export const LIVE_HOLD_CHANNEL_COUNT = 16;

export const pendingLiveHoldMasks = new Uint8Array(LIVE_HOLD_CHANNEL_COUNT);
