import { getPluginById } from '#/modules/Arrangement/useCases';

import { type Modulator, type ModulatorKind, type ModulatorMapping } from '../../models/Modulator';

import { type TrackRef } from './AddMappingPicker';

export const KIND_LABELS: Record<ModulatorKind, string> = {
    lfo: 'LFO',
    envelope: 'Envelope',
    step: 'Step',
};

export type DestinationLabel = {
    trackName: string;
    deviceName: string;
    paramName: string;
};

export type MappingTableRow = {
    modulator: Modulator;
    mapping: ModulatorMapping;
    destination: DestinationLabel | null;
};

export function describeDestination(tracks: TrackRef[], mapping: ModulatorMapping): DestinationLabel | null {
    const track = tracks.find((t) => t.id === mapping.targetTrackId);
    if (!track) {
        return null;
    }
    const device = track.devices.find((d) => d.id === mapping.targetDeviceId);
    if (!device) {
        return null;
    }
    const descriptor = getPluginById(device.type);
    const param = descriptor?.parameters.find((p) => p.id === mapping.targetParamId);
    if (!param) {
        return null;
    }
    return {
        trackName: track.name,
        deviceName: device.name,
        paramName: param.name,
    };
}
