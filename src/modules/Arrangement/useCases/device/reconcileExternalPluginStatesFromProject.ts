import { reconcileExternalPluginState } from '#/modules/PluginHost/useCases';

import { trackStore } from '../../stores/trackStore';

import { isExternalPluginDeviceType } from './externalPluginDeviceType';

function hasMatchingExternalStateChunk(deviceId: string, instanceId: string, stateChunk: string): boolean {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return false;
    }
    for (const track of tracks) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (!device) {
            continue;
        }
        return (
            isExternalPluginDeviceType(device.type) &&
            device.externalInstanceId === instanceId &&
            (device.externalStateChunk ?? '') === stateChunk
        );
    }
    return false;
}

/**
 * Reconcile every hosted plugin device in project truth with its live native
 * instance (including cleared chunks so stale collaborator notices retract).
 * Called from `initDeviceStateReconciliation` after document-origin CRDT changes.
 */
export function reconcileExternalPluginStatesFromProject(): void {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return;
    }

    for (const track of tracks) {
        for (const device of track.devices) {
            const instanceId = device.externalInstanceId;
            const pluginId = device.externalPluginId;
            if (!isExternalPluginDeviceType(device.type) || !instanceId || !pluginId) {
                continue;
            }
            const stateChunk = device.externalStateChunk ?? '';
            const deviceId = device.id;
            void reconcileExternalPluginState({
                instanceId,
                pluginId,
                pluginName: device.name,
                stateChunk,
                isCurrentStateChunk: () => hasMatchingExternalStateChunk(deviceId, instanceId, stateChunk),
            });
        }
    }
}
