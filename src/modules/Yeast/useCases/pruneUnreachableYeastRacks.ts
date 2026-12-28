import { LEGACY_SHARED_RACK_DEVICE_ID, readAllYeastRackEntries, removeYeastRacks } from '../stores/yeastStore';

import { readReachableYeastDeviceIds } from './readReachableYeastDeviceIds';
import { reconcileYeastGrooveAssignments } from './reconcileYeastGrooveAssignments';

/**
 * Retire every rack stored under a device no track, stored arrangement or undo entry can reach,
 * then reconcile the groove assignments against what remains. A removed device's rack stays while
 * an undo or redo entry can restore the device, so undo and redo keep working; once the entry is
 * gone the rack and the assignments of its groove processors are dropped. The parked legacy rack
 * is kept for the first future Yeast device to adopt, as migration requires.
 */
export function pruneUnreachableYeastRacks(): boolean {
    const reachable = readReachableYeastDeviceIds();
    const unreachableDeviceIds = readAllYeastRackEntries()
        .map((entry) => entry.deviceId)
        .filter((deviceId) => deviceId !== LEGACY_SHARED_RACK_DEVICE_ID && !reachable.has(deviceId));
    if (unreachableDeviceIds.length === 0) {
        return false;
    }
    removeYeastRacks(unreachableDeviceIds);
    reconcileYeastGrooveAssignments();
    return true;
}
