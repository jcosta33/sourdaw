import { LEGACY_SHARED_RACK_DEVICE_ID, readAllYeastRackEntries } from '../stores/yeastStore';

import { readReachableYeastDeviceIds } from './readReachableYeastDeviceIds';

/**
 * Device ids of stored racks no live track, stored arrangement or undo entry can reach. The parked
 * legacy rack is kept for the first future Yeast device to adopt, as migration requires.
 */
export function readUnreachableYeastDeviceIds(): string[] {
    const reachable = readReachableYeastDeviceIds();
    return readAllYeastRackEntries()
        .map((entry) => entry.deviceId)
        .filter((deviceId) => deviceId !== LEGACY_SHARED_RACK_DEVICE_ID && !reachable.has(deviceId));
}
