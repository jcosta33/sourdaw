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
 * between a snapshot and its settle. A live channel message that lets something
 * go owes the same release itself, inside its own turn, when the engine refuses
 * or fails to take it ({@link sendNativeLiveMidiChannel}). An owed release rides
 * ahead of the next live channel message in the same batch
 * ({@link sendNativeLiveMidiChannel}), so a re-press can never overtake the
 * release issued before it, and behind any other batch the engine accepts
 * ({@link flushPendingLiveHoldReleasesAfterApply}). It is cleared, never
 * resent into another session, when the project changes, the session is
 * abandoned or released, or the input is torn down.
 */

import { flushPendingLiveHoldReleases } from './flushPendingLiveHoldReleases';
import { queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';
import { type NativeLiveHoldRelease, unionIntoPendingLiveHoldReleases } from './unionIntoPendingLiveHoldReleases';

function oweThenFlush(input: NativeLiveHoldRelease): Promise<void> {
    unionIntoPendingLiveHoldReleases(input);
    return flushPendingLiveHoldReleases();
}

export function releaseNativeLiveHolds(input: NativeLiveHoldRelease): Promise<void> {
    return queueOnNativeLiveGraphSession(() => oweThenFlush(input));
}
