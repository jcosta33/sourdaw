/**
 * Whether the native engine sounds any track, so that what Web Audio hears is
 * only part of the mix.
 *
 * It reads the claim that gates those tracks out of Web Audio, so it follows
 * which engine carries them and not what they measure. `audibleCarrier` is no
 * substitute: a stop leaves it set on the parked session while the claim is
 * released.
 */

import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function isNativeCarryingTracks(): boolean {
    return nativeLiveGraphSession.carriedStripIds.size > 0;
}
