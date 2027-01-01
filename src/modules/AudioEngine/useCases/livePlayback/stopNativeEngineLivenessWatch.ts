/**
 * End the native engine liveness watch.
 *
 * Idempotent: a no-op when no watch is running. Its only production caller is
 * the watch's own poll, retiring itself once neither a session nor an orphan
 * remains for it to act on.
 */

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function stopNativeEngineLivenessWatch(): void {
    if (nativeLiveGraphSession.livenessWatch === null) {
        return;
    }
    clearInterval(nativeLiveGraphSession.livenessWatch);
    nativeLiveGraphSession.livenessWatch = null;
}
