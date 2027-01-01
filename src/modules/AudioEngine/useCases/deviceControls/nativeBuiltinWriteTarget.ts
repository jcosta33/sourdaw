/**
 * The native built-in body a live parameter write to this device must ALSO
 * reach natively, or `null` when Web Audio alone owns the device right now
 * (#3893).
 *
 * This is additive, never exclusive: the caller keeps writing the Web Audio
 * node whatever this returns. Native sources need that node ready when their
 * Web Audio gates reopen at Stop. Downstream racks can still be processing
 * Web Audio sources while the native session sounds its own sources.
 *
 * Both halves have to hold. The device's type must name a body the engine
 * builds, because the vocabulary a write is spelled in belongs to the body
 * rather than to the caller; and the session must actually be carrying that
 * device, because a device the mapper degraded or one no splice has placed yet
 * is on project truth and not in the engine, so a native send would address a
 * device the engine does not hold.
 */

import { isDeviceCarriedByNativeSession } from '../livePlayback/isDeviceCarriedByNativeSession';
import { nativeBuiltinBody, type NativeBuiltinBody } from '../livePlayback/nativeBuiltinBodies';

import { deviceTypeOnStrip } from './deviceTypeOnStrip';

export function nativeBuiltinWriteTarget(
    trackId: string,
    deviceId: string,
    type = deviceTypeOnStrip(trackId, deviceId)
): NativeBuiltinBody | null {
    if (type === null) {
        return null;
    }
    const body = nativeBuiltinBody(type);
    if (!body) {
        return null;
    }
    return isDeviceCarriedByNativeSession(trackId, deviceId, 'signal-path') ? body : null;
}
