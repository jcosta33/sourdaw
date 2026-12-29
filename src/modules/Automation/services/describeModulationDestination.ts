import { type Track } from '#/modules/Arrangement/stores';
import { getPluginById } from '#/modules/Arrangement/useCases';

import { type ModulatorMapping } from '../models/Modulator';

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
    const param = getPluginById(device.type)?.parameters.find((candidate) => candidate.id === mapping.targetParamId);
    if (!param) {
        return null;
    }
    return { trackName: track.name, deviceName: device.name, paramName: param.name };
}

export function formatModulationDestination(
    mapping: MappingTarget,
    destination: ModulationDestination | null
): string {
    if (destination) {
        return `${destination.trackName} · ${destination.deviceName} · ${destination.paramName}`;
    }
    return `${mapping.targetTrackId} · ${mapping.targetDeviceId} · ${mapping.targetParamId} (unresolved)`;
}
