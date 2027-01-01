import { removeYeastRacks } from '../stores/yeastStore';

import { readUnreachableYeastDeviceIds } from './readUnreachableYeastDeviceIds';
import { reconcileYeastGrooveAssignments } from './reconcileYeastGrooveAssignments';

/**
 * Retire every rack stored under a device no track, stored arrangement or undo entry can reach,
 * then reconcile the groove assignments against what remains. A removed device's rack stays while
 * an undo or redo entry can restore the device, so undo and redo keep working; once the entry is
 * gone the rack and the assignments of its groove processors are dropped. The parked legacy rack
 * is kept for the first future Yeast device to adopt, as migration requires.
 *
 * Returns whether anything was pruned.
 */
export function pruneUnreachableYeastRacks(): boolean {
    const unreachableDeviceIds = readUnreachableYeastDeviceIds();
    if (unreachableDeviceIds.length === 0) {
        return false;
    }
    removeYeastRacks(unreachableDeviceIds);
    reconcileYeastGrooveAssignments();
    return true;
}
