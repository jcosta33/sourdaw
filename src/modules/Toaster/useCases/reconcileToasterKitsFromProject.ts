import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { getToasterLifecycleDeviceIds } from '../stores/toasterStore';

import { disposeToasterDevice } from './disposeToasterDevice';
import { reconcileToasterKitFromProject } from './reconcileToasterKitFromProject';

/**
 * Reconcile every loaded Toaster on the project from project truth (#4764),
 * and dispose any Toaster whose device is no longer present or eligible in `trackStore`.
 *
 * The per-device store is the session mirror and the per-device reconcile is
 * JSON-diff gated, so a device whose kit already matches the document costs one
 * chunk comparison and nothing else — which is what makes calling this on every
 * project-document change affordable. Same shape and the same reasoning as
 * `reconcileGrandBouleDevicesFromProject` (#4894).
 */
export function reconcileToasterKitsFromProject(): void {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return;
    }
    const activeToasterIds = new Set<string>();
    for (const track of tracks) {
        for (const device of track.devices) {
            if (device.type !== DEVICE_TYPE_IDS.toaster) {
                continue;
            }
            if (resolveEligibleDeviceWriteTarget(device.id).status !== 'eligible') {
                continue;
            }
            activeToasterIds.add(device.id);
            reconcileToasterKitFromProject(device.id);
        }
    }
    for (const deviceId of getToasterLifecycleDeviceIds()) {
        if (!activeToasterIds.has(deviceId)) {
            disposeToasterDevice(deviceId);
        }
    }
}
