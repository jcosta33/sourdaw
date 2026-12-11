/**
 * Let go the pedals and the wheel the player holds on the hosted instrument
 * live input reaches, when input stops reaching it (#7685).
 *
 * The engine owns what is held, so the renderer keeps no record of it: this
 * states only what to release (`channel` absent is all sixteen, `holds` absent
 * is all four) and the engine lifts what the player holds or put down.
 *
 * The request joins the owed per-channel masks in its turn on the session's
 * own chain, so it follows every live message queued before it and precedes
 * every one queued after it, and a refused batch keeps it owed. Every snapshot
 * and settle of the masks runs inside one chain task, so nothing joins them
 * between a snapshot and its settle. An owed release rides
 * ahead of the next live channel message in the same batch
 * ({@link sendNativeLiveMidiChannel}), so a re-press can never overtake the
 * release issued before it, and behind any other batch the engine accepts
 * ({@link flushPendingLiveHoldReleasesAfterApply}). It is cleared, never
 * resent into another session, when the project changes, the session is
 * abandoned or released, or the input is torn down.
 */

import { type AudioGraphLiveHold } from '../../models/AudioGraphBackend';

import { flushPendingLiveHoldReleases } from './flushPendingLiveHoldReleases';
import { queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import {
    ALL_LIVE_HOLDS_MASK,
    LIVE_HOLD_BITS,
    LIVE_HOLD_CHANNEL_COUNT,
    pendingLiveHoldMasks,
} from './pendingLiveHoldReleaseState';

type NativeLiveHoldRelease = Readonly<{
    /** MIDI channel `0` through `15`; absent means all sixteen. */
    channel?: number;
    /** Absent means all four. */
    holds?: readonly AudioGraphLiveHold[];
}>;

function maskOfHolds(holds: readonly AudioGraphLiveHold[] | undefined): number {
    if (holds === undefined) {
        return ALL_LIVE_HOLDS_MASK;
    }
    return holds.reduce((mask, hold) => mask | LIVE_HOLD_BITS[hold], 0);
}

function unionIntoPending(release: NativeLiveHoldRelease): void {
    const mask = maskOfHolds(release.holds);
    for (let channel = 0; channel < LIVE_HOLD_CHANNEL_COUNT; channel += 1) {
        if (release.channel === undefined || release.channel === channel) {
            pendingLiveHoldMasks[channel] = (pendingLiveHoldMasks[channel] ?? 0) | mask;
        }
    }
}

function oweThenFlush(input: NativeLiveHoldRelease): Promise<void> {
    unionIntoPending(input);
    return flushPendingLiveHoldReleases();
}

export function releaseNativeLiveHolds(input: NativeLiveHoldRelease): Promise<void> {
    return queueOnNativeLiveGraphSession(() => oweThenFlush(input));
}
