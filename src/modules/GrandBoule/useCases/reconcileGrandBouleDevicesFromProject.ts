import { trackStore, type Track } from '#/modules/Arrangement/stores';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

import { readGrandBouleDeviceState } from '../models/GrandBouleDeviceState';

import { reconcileGrandBouleDeviceStateFromProject } from './reconcileGrandBouleDeviceStateFromProject';

/**
 * Reconcile every Grand Boule device on the project from project truth.
 *
 * Compare saved voicing with the prior project projection so unrelated edits
 * do not overwrite native automation with an unchanged preset.
 */
export function reconcileGrandBouleDevicesFromProject(previousTracks?: readonly Track[]): void {
    const tracks = trackStore.value?.tracks ?? [];
    const previousById = new Map(previousTracks?.map((track) => [track.id, track]));
    for (const track of tracks) {
        const previousTrack = previousById.get(track.id);
        for (const device of track.devices) {
            if (device.type !== DEVICE_TYPE_IDS.grandBoule) {
                continue;
            }
            const previous = previousTrack?.devices.find(
                (candidate) => candidate.id === device.id && candidate.type === DEVICE_TYPE_IDS.grandBoule
            );
            reconcileGrandBouleDeviceStateFromProject(
                device.id,
                previous ? { previous: readGrandBouleDeviceState(previous.deviceState).parameters } : 'restore'
            );
        }
    }
}
