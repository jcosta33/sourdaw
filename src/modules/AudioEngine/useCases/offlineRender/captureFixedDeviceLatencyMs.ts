import { type Track } from '#/modules/Arrangement/stores';

import { resolveLatentBuiltinDeviceType } from '../../models/LatentBuiltinDevices';
import { getDeviceLatencyMs } from '../latencyCompensation/compensation/getDeviceLatencyMs';

/**
 * Every device's latency that is not the render's to resolve. A latent
 * built-in's figure is resolved from the device's own parameters
 * (`resolveOfflineDeviceLatency`), because its live report may predate them.
 */
export function captureFixedDeviceLatencyMs(tracks: readonly Track[], sampleRate: number): Map<string, number> {
    const deviceLatencyMs = new Map<string, number>();
    for (const track of tracks) {
        for (const device of track.devices) {
            if (resolveLatentBuiltinDeviceType(device.type) === null) {
                deviceLatencyMs.set(device.id, getDeviceLatencyMs(device.id, device.type, sampleRate));
            }
        }
    }
    return deviceLatencyMs;
}
