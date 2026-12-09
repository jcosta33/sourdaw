/**
 * Whether this session owns the device's source strip (#3568). Parameter
 * and bypass callers can also ask about racks fed by those sources.
 *
 * The chain record excludes a device the mapper degraded or a mid-roll insert
 * it has yet to place. During an optimistic claim the projected record stands
 * until the start receives the engine's reports.
 */

import { isDeviceHeldByNativeSession } from './isDeviceHeldByNativeSession';
import { nativeLiveGraphSession } from './nativeLiveGraphSessionState';

export function isDeviceCarriedByNativeSession(
    trackId: string,
    deviceId: string,
    scope: 'source' | 'signal-path' = 'source'
): boolean {
    const carried =
        nativeLiveGraphSession.carriedStripIds.has(trackId) ||
        (scope === 'signal-path' && nativeLiveGraphSession.downstreamStripIds.has(trackId));
    return carried && isDeviceHeldByNativeSession(trackId, deviceId);
}
