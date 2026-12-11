/**
 * Let go the pedals and the wheel the player holds on the hosted instrument
 * live input reaches, when input stops reaching it (#7685).
 *
 * The engine owns what is held, so the renderer keeps no record of it: this
 * states only what to release (`channel` absent is all sixteen, `holds` absent
 * is all four) and the engine lifts what the player holds or put down.
 *
 * The request is unioned into the owed per-channel masks first and sent on the
 * session's own chain, so a refused batch keeps it owed. An owed release rides
 * ahead of the next live channel message in the same batch
 * ({@link sendNativeLiveMidiChannel}), so a re-press can never overtake the
 * release issued before it, and behind any other batch the engine accepts
 * ({@link flushPendingLiveHoldReleasesAfterApply}). It is cleared, never
 * resent into another session, when the project changes, the session is
 * abandoned or released, or the input is torn down.
 */

import { type AudioGraphLiveHold } from '../../models/AudioGraphBackend';

import { clearPendingLiveHoldReleases } from './clearPendingLiveHoldReleases';
import { nativeLiveGraphSession, queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import {
    ALL_LIVE_HOLDS_MASK,
    LIVE_HOLD_BITS,
    LIVE_HOLD_CHANNEL_COUNT,
    pendingLiveHoldMasks,
} from './pendingLiveHoldReleaseState';
import { snapshotPendingLiveHoldReleases } from './snapshotPendingLiveHoldReleases';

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

function unionIntoPending(release: NativeLiveHoldRelease): void {
    const mask = maskOfHolds(release.holds);
    for (let channel = 0; channel < LIVE_HOLD_CHANNEL_COUNT; channel += 1) {
        if (release.channel === undefined || release.channel === channel) {
            pendingLiveHoldMasks[channel] = (pendingLiveHoldMasks[channel] ?? 0) | mask;
        }
    }
}

/** One batch of what is owed. Runs on the session's chain. */
async function flushPendingLiveHoldReleases(): Promise<void> {
    const backend = nativeLiveGraphSession.backend;
    if (!backend) {
        // No session holds a claim to release.
        clearPendingLiveHoldReleases();
        return;
    }
    const owed = snapshotPendingLiveHoldReleases();
    if (owed.commands.length === 0) {
        return;
    }
    const result = await backend.apply({ schemaVersion: 1, commands: owed.commands });
    if (result.application === 'applied') {
        owed.settle();
    }
}

export function releaseNativeLiveHolds(input: NativeLiveHoldRelease): Promise<void> {
    unionIntoPending(input);
    return queueOnNativeLiveGraphSession(flushPendingLiveHoldReleases);
}

/**
 * Enqueue (never await: this runs inside a chain task) a flush after a batch
 * the engine applied, so a release a refused batch left owed is not stranded
 * until the next live message.
 */
export function flushPendingLiveHoldReleasesAfterApply(): void {
    if (pendingLiveHoldMasks.every((mask) => mask === 0)) {
        return;
    }
    void queueOnNativeLiveGraphSession(flushPendingLiveHoldReleases).catch(() => undefined);
}

/**
 * Forget what is still owed once everything queued ahead of this call, a
 * release attempt included, has run: the input's teardown, which must not
 * resend a release later.
 */
export function discardNativeLiveHoldReleases(): Promise<void> {
    return queueOnNativeLiveGraphSession(async () => {
        clearPendingLiveHoldReleases();
    });
}
