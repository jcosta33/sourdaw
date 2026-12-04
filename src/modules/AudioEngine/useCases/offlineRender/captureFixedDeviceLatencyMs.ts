import { type Track } from '#/modules/Arrangement/stores';

import { resolveLatentBuiltinDeviceType } from '../../models/LatentBuiltinDevices';
import { getFixedDeviceLatencyMs } from '../latencyCompensation/compensation/getFixedDeviceLatencyMs';

/**
 * Every device's latency that is not the render's to resolve, from what each
 * device type has by construction (`getFixedDeviceLatencyMs`) at the render's
 * rate, never from the live registry: a live report exists only once the
 * device's node has loaded and is cleared when it is destroyed, so a render
 * started before the load would compensate the device as 0 and the next
 * export would not match it. A latent built-in's figure is resolved from the
 * device's own parameters (`resolveOfflineDeviceLatency`), because its live
 * report may predate them.
 */
export function captureFixedDeviceLatencyMs(tracks: readonly Track[], sampleRate: number): Map<string, number> {
    const deviceLatencyMs = new Map<string, number>();
    for (const track of tracks) {
        for (const device of track.devices) {
            if (resolveLatentBuiltinDeviceType(device.type) === null) {
                deviceLatencyMs.set(device.id, getFixedDeviceLatencyMs(device.type, sampleRate));
            }
        }
    }
    return deviceLatencyMs;
}
