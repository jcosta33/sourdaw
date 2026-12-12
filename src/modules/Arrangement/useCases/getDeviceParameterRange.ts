import { getPluginById } from '../models/DeviceParameter';
import { type DeviceParameter } from '../models/DeviceParameterTypes';
import { type Device } from '../models/Track';

import { getAllTracks } from './getAllTracks';
import { getAutomationDeviceDescriptor } from './getAutomationDeviceDescriptor';
import { getTrackById } from './getTrackById';

type GetDeviceParameterRangeInput = {
    deviceId: string;
    paramId: string;
    trackId?: string;
};

type DeviceParameterRange = {
    min: number;
    max: number;
    scaling: 'linear' | 'log';
};

function findDeviceById(deviceId: string, trackId?: string): Device | undefined {
    if (trackId) {
        const directMatch = getTrackById(trackId)?.devices.find((candidate) => candidate.id === deviceId);
        if (directMatch) {
            return directMatch;
        }
    }

    for (const track of getAllTracks()) {
        const match = track.devices.find((candidate) => candidate.id === deviceId);
        if (match) {
            return match;
        }
    }

    return undefined;
}

function findParameter(device: Device, paramId: string): DeviceParameter | undefined {
    if (device.externalInstanceId !== undefined) {
        return getAutomationDeviceDescriptor(device.type, device.externalInstanceId)?.parameters.find(
            (candidate) => candidate.id === paramId
        );
    }

    const descriptor = getPluginById(device.type) ?? getAutomationDeviceDescriptor(device.type);
    return descriptor?.parameters.find((candidate) => candidate.id === paramId);
}

/**
 * Resolve the declared physical `[min, max]` span and taper law for a device
 * parameter, regardless of whether it is automatable.
 *
 * Unlike `getAutomationParameterRange`, this covers non-automatable controls
 * (which a hardware knob or MIDI Learn binding may still drive) and accepts an
 * optional `trackId` hint because a `deviceParam` binding identifies its target
 * by `deviceId`.
 */
export function getDeviceParameterRange({
    deviceId,
    paramId,
    trackId,
}: GetDeviceParameterRangeInput): DeviceParameterRange | null {
    const device = findDeviceById(deviceId, trackId);
    if (!device) {
        return null;
    }

    const parameter = findParameter(device, paramId);
    if (
        !parameter ||
        !Number.isFinite(parameter.minValue) ||
        !Number.isFinite(parameter.maxValue) ||
        parameter.maxValue <= parameter.minValue
    ) {
        return null;
    }

    return {
        min: parameter.minValue,
        max: parameter.maxValue,
        scaling: parameter.scaling === 'log' ? 'log' : 'linear',
    };
}
