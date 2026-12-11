import { clearPendingLiveHoldReleases } from './clearPendingLiveHoldReleases';
import { queueOnNativeLiveGraphSession } from './nativeLiveGraphSessionState';

/**
 * Forget what is still owed once everything queued ahead of this call, a
 * release attempt included, has run: the input's teardown, which must not
 * resend a release later.
 */
export function discardNativeLiveHoldReleases(): Promise<void> {
    return queueOnNativeLiveGraphSession(() => {
        clearPendingLiveHoldReleases();
        return Promise.resolve();
    });
}
