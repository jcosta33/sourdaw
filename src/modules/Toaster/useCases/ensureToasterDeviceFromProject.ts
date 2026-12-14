import { resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { isToasterDeviceRetired, registerToasterDevice, toasterStore } from '../stores/toasterStore';

import { hydrateToasterKitFromProject } from './hydrateToasterKitFromProject';
import { observePublishedToasterKit } from './observePublishedToasterKit';

/**
 * Seed a Toaster device's session record from project truth when an eligible,
 * non-retired device mounts before optional audio-engine registration runs.
 *
 * Returns `true` when a session record was created, or `false` when the record
 * already exists, the device was retired, or the track target is ineligible.
 */
export function ensureToasterDeviceFromProject(deviceId: string): boolean {
    if (toasterStore.value?.[deviceId] !== undefined) {
        return false;
    }
    if (isToasterDeviceRetired(deviceId)) {
        return false;
    }

    const target = resolveEligibleDeviceWriteTarget(deviceId);
    if (target.status !== 'eligible') {
        return false;
    }

    const track = trackStore.value?.tracks.find((candidate) => candidate.id === target.trackId);
    const device = track?.devices.find((candidate) => candidate.id === deviceId);
    if (device?.type !== DEVICE_TYPE_IDS.toaster) {
        return false;
    }

    const persistedKit = hydrateToasterKitFromProject(deviceId);
    registerToasterDevice(deviceId, persistedKit ?? undefined);
    observePublishedToasterKit({ deviceId, trackId: target.trackId, initial: true });
    return true;
}
