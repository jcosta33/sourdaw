import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { readYeastDeviceRack } from './readYeastDeviceRack';

/** Move the processor at `fromIdx` to `toIdx` on `deviceId`'s rack (`null`: the active rack). */
export function reorderYeastProcessor(
    deviceId: string | null,
    fromIdx: number,
    toIdx: number,
    options?: { readonly deferRuntime?: boolean }
): boolean {
    const state = readYeastDeviceRack(deviceId);
    if (!state || fromIdx < 0 || fromIdx >= state.processors.length || toIdx < 0 || toIdx >= state.processors.length) {
        return false;
    }

    const processors = [...state.processors];
    const [moved] = processors.splice(fromIdx, 1);
    processors.splice(toIdx, 0, moved!);
    if (options) {
        return commitYeastDeviceRack(deviceId, processors, options);
    }
    return commitYeastDeviceRack(deviceId, processors);
}
