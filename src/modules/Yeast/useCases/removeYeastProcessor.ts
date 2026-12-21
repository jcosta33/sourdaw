import { batchStoreUpdates } from '#/infra/store/createStore';

import { commitYeastDeviceRack } from './commitYeastDeviceRack';
import { readYeastDeviceRack } from './readYeastDeviceRack';
import { removeYeastGrooveAssignments } from './removeYeastGrooveAssignments';

/** Remove one processor, and its groove assignments, from `deviceId`'s rack (`null`: the active rack). */
export function removeYeastProcessor(deviceId: string | null, id: string): boolean {
    const state = readYeastDeviceRack(deviceId);
    if (!state || !state.processors.some((processor) => processor.id === id)) {
        return false;
    }
    let grooveChanged = false;
    batchStoreUpdates(() => {
        const reconciled = commitYeastDeviceRack(
            deviceId,
            state.processors.filter((processor) => processor.id !== id)
        );
        const removed = removeYeastGrooveAssignments(id);
        grooveChanged = reconciled || removed;
    });
    return grooveChanged;
}
