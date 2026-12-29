import { type ModulationDestination } from './describeModulationDestination';
import { type MappingTarget } from './removeMapping';

export function formatModulationDestination(mapping: MappingTarget, destination: ModulationDestination | null): string {
    if (destination) {
        return `${destination.trackName} · ${destination.deviceName} · ${destination.paramName}`;
    }
    return `${mapping.targetTrackId} · ${mapping.targetDeviceId} · ${mapping.targetParamId} (unresolved)`;
}
