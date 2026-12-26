import { batchStoreUpdates } from '#/infra/store/createStore';

import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { readYeastDeviceRack } from './readYeastDeviceRack';
import { removeYeastGrooveAssignments } from './removeYeastGrooveAssignments';

/** Remove one processor, and its groove assignments, from `deviceId`'s rack (`null`: the active rack). */
export function removeYeastProcessor(
    deviceId: string | null,
    id: string,
    options?: { readonly deferRuntime?: boolean }
): boolean {
    const state = readYeastDeviceRack(deviceId);
    if (!state || !state.processors.some((processor) => processor.id === id)) {
        return false;
    }
    let grooveChanged = false;
    batchStoreUpdates(() => {
        const nextProcessors = state.processors.filter((processor) => processor.id !== id);
        let reconciled: boolean;
        if (options) {
            reconciled = commitYeastDeviceRack(deviceId, nextProcessors, options);
        } else {
            reconciled = commitYeastDeviceRack(deviceId, nextProcessors);
        }
        const removed = removeYeastGrooveAssignments(id);
        grooveChanged = reconciled || removed;
    });
    return grooveChanged;
}
