/**
 * Forget the live-hold releases still owed, without sending them (#7685).
 *
 * For the moments the engine's record they address is gone or no longer the
 * session's: a project change, an abandoned or released session handle, a newly
 * installed session. A release is never resent into a session that did not hold
 * the claim it names.
 */

import { pendingLiveHoldMasks } from './pendingLiveHoldReleaseState';

export function clearPendingLiveHoldReleases(): void {
    pendingLiveHoldMasks.fill(0);
}
