import { type Track } from '#/modules/Arrangement/stores';

import { type MappingTarget } from './removeMapping';

import { readModulationDisplayDependencies } from './readModulationDisplayDependencies';

export type ModulationDestination = {
    trackName: string;
    deviceName: string;
    paramName: string;
};

export function describeModulationDestination(tracks: Track[], mapping: MappingTarget): ModulationDestination | null {
    const track = tracks.find((candidate) => candidate.id === mapping.targetTrackId);
    const device = track?.devices.find((candidate) => candidate.id === mapping.targetDeviceId);
    if (!track || !device) {
        return null;
    }
    const paramName = readModulationDisplayDependencies().getParameterName(device.type, mapping.targetParamId);
    if (!paramName) {
        return null;
    }
    return { trackName: track.name, deviceName: device.name, paramName };
}

