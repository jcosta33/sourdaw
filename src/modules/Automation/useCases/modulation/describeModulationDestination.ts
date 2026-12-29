import { type Track } from '#/modules/Arrangement/stores';

import { type ModulatorMapping } from '../../models/Modulator';

import { readModulationDisplayDependencies } from './modulationDisplayDependencies';

export type ModulationDestination = {
    trackName: string;
    deviceName: string;
    paramName: string;
};

type MappingTarget = Pick<ModulatorMapping, 'targetTrackId' | 'targetDeviceId' | 'targetParamId'>;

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

export function formatModulationDestination(mapping: MappingTarget, destination: ModulationDestination | null): string {
    if (destination) {
        return `${destination.trackName} · ${destination.deviceName} · ${destination.paramName}`;
    }
    return `${mapping.targetTrackId} · ${mapping.targetDeviceId} · ${mapping.targetParamId} (unresolved)`;
}
