import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { readYeastDeviceRack } from './readYeastDeviceRack';

/** Set one processor's bypass flag on `deviceId`'s rack (`null`: the active rack). */
export function setYeastProcessorBypass(
    deviceId: string | null,
    id: string,
    bypassed: boolean,
    options?: { readonly deferRuntime?: boolean }
): boolean {
    const state = readYeastDeviceRack(deviceId);
    if (!state) {
        return false;
    }

    const processor = state.processors.find((entry) => entry.id === id);
    if (!processor) {
        return false;
    }
    const nextProcessors = state.processors.map((entry) => (entry.id === id ? { ...entry, bypassed } : entry));
    if (options) {
        return commitYeastDeviceRack(deviceId, nextProcessors, options);
    }
    return commitYeastDeviceRack(deviceId, nextProcessors);
}
