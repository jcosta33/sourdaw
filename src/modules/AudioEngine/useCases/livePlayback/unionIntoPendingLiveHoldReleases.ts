import { type AudioGraphLiveHold } from '../../models/AudioGraphBackend';

import {
    ALL_LIVE_HOLDS_MASK,
    LIVE_HOLD_BITS,
    LIVE_HOLD_CHANNEL_COUNT,
    pendingLiveHoldMasks,
} from './pendingLiveHoldReleaseState';

export type NativeLiveHoldRelease = Readonly<{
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

/** Join a release to the owed per-channel masks. Runs inside one session chain task. */
export function unionIntoPendingLiveHoldReleases(release: NativeLiveHoldRelease): void {
    const mask = maskOfHolds(release.holds);
    for (let channel = 0; channel < LIVE_HOLD_CHANNEL_COUNT; channel += 1) {
        if (release.channel === undefined || release.channel === channel) {
            pendingLiveHoldMasks[channel] = (pendingLiveHoldMasks[channel] ?? 0) | mask;
        }
    }
}
