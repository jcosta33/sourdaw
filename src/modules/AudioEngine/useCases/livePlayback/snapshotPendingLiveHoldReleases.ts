/**
 * Read the live-hold releases still owed as commands, and how to settle them
 * once the engine has applied the batch carrying them (#7685).
 *
 * `settle` clears exactly the bits this snapshot named, so a release unioned in
 * while the batch was in flight stays owed.
 */

import { type AudioGraphLiveHold, type AudioGraphReleaseLiveHoldsCommand } from '../../models/AudioGraphBackend';

import {
    ALL_LIVE_HOLDS_MASK,
    LIVE_HOLD_BITS,
    LIVE_HOLD_CHANNEL_COUNT,
    pendingLiveHoldMasks,
} from './pendingLiveHoldReleaseState';

const LIVE_HOLDS: readonly AudioGraphLiveHold[] = ['sustain', 'sostenuto', 'soft', 'wheel'];

export type PendingLiveHoldReleases = Readonly<{
    commands: readonly AudioGraphReleaseLiveHoldsCommand[];
    settle: () => void;
}>;

function holdsOfMask(mask: number): Pick<AudioGraphReleaseLiveHoldsCommand, 'holds'> {
    if (mask === ALL_LIVE_HOLDS_MASK) {
        return {};
    }
    return { holds: LIVE_HOLDS.filter((hold) => (mask & LIVE_HOLD_BITS[hold]) !== 0) };
}

function commandsOfMasks(masks: Uint8Array): readonly AudioGraphReleaseLiveHoldsCommand[] {
    const [first] = masks;
    if (first !== undefined && first !== 0 && masks.every((mask) => mask === first)) {
        return [{ kind: 'release-live-holds', ...holdsOfMask(first) }];
    }
    return Array.from(masks, (mask, channel): AudioGraphReleaseLiveHoldsCommand | null =>
        mask === 0 ? null : { kind: 'release-live-holds', channel, ...holdsOfMask(mask) }
    ).filter((command) => command !== null);
}

export function snapshotPendingLiveHoldReleases(): PendingLiveHoldReleases {
    const sent = pendingLiveHoldMasks.slice();
    return {
        commands: commandsOfMasks(sent),
        settle: () => {
            for (let channel = 0; channel < LIVE_HOLD_CHANNEL_COUNT; channel += 1) {
                pendingLiveHoldMasks[channel] = (pendingLiveHoldMasks[channel] ?? 0) & ~(sent[channel] ?? 0);
            }
        },
    };
}
