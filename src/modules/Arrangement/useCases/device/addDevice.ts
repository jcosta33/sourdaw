import { notifyUser } from '#/utils/Notification/notifyUser';

import { composeAddedDeviceParameterValues } from '../../models/composeAddedDeviceParameterValues';
import { isDeviceSupportedOnCurrentPlatform, type PluginDescriptor } from '../../models/DeviceParameter';
import { projectUsesEntityId } from '../../models/ProjectEntityIds';
import { type DeviceStateChunk } from '../../models/Track';
import { getTrackState } from '../../repositories/track/getTrackState';
import { updateTrack } from '../../repositories/track/updateTrack';
import { getTrackEligibility } from '../../stores/trackEligibility';
import { type Device } from '../../stores/trackStore';

import { findAddedDevicePlugin } from './findAddedDevicePlugin';

function nextDeviceId(): string {
    return `device-${crypto.randomUUID().slice(0, 8)}`;
}

function createAddedDevice({
    id,
    deviceType,
    displayName,
    plugin,
    initialInternalParameterValues,
    initialDeviceState,
}: {
    id: string;
    deviceType: string;
    displayName?: string;
    plugin?: PluginDescriptor;
    initialInternalParameterValues?: Readonly<Record<string, number>>;
    initialDeviceState?: DeviceStateChunk;
}): Device {
    const parameterValues = composeAddedDeviceParameterValues(plugin, initialInternalParameterValues);
    const device: Device = {
        id,
        name: displayName ?? (plugin ? plugin.name : deviceType),
        type: plugin ? plugin.id : deviceType,
        bypassed: false,
        parameterValues,
    };
    if (initialDeviceState !== undefined) {
        device.deviceState = structuredClone(initialDeviceState);
    }
    return device;
}

/** Internal project writer for registered Arrangement handlers. It has no runtime effects. */
export function writeDeviceToProject(
    trackId: string,
    deviceType: string,
    displayName?: string,
    deviceId?: string,
    deviceIndex?: number,
    initialInternalParameterValues?: Readonly<Record<string, number>>,
    initialDeviceState?: DeviceStateChunk
): Device | null {
    const state = getTrackState();
    if (!state) {
        return null;
    }
    const matchingTracks = state.tracks.filter((candidate) => candidate.id === trackId);
    if (matchingTracks.length !== 1) {
        return null;
    }
    const resolvedDeviceId = deviceId ?? nextDeviceId();
    if (projectUsesEntityId(state, resolvedDeviceId)) {
        return null;
    }
    const track = matchingTracks[0];
    if (!track || !getTrackEligibility(track.kind).acceptsDeviceAdd) {
        return null;
    }
    const insertionIndex = deviceIndex ?? track.devices.length;
    if (!Number.isInteger(insertionIndex) || insertionIndex < 0 || insertionIndex > track.devices.length) {
        return null;
    }
    if (!isDeviceSupportedOnCurrentPlatform(deviceType)) {
        notifyUser(`"${deviceType}" is not available and was not added.`, 'error');
        return null;
    }
    const device = createAddedDevice({
        id: resolvedDeviceId,
        deviceType,
        displayName,
        plugin: findAddedDevicePlugin(deviceType),
        initialInternalParameterValues,
        initialDeviceState,
    });
    const afterTrack = {
        ...track,
        devices: [...track.devices.slice(0, insertionIndex), device, ...track.devices.slice(insertionIndex)],
    };
    updateTrack(trackId, () => afterTrack);
    return device;
}
