import { batchStoreUpdates } from '#/infra/store/createStore';

import { createDurableYeastProcessors } from '../models/YeastProcessorProjection';
import { nonActiveYeastDeviceId, writeYeastRackForDevice, type YeastProcessorInfo } from '../stores/yeastStore';

import { commitYeastProjection } from './commitYeastProjection';
import { reconcileYeastGrooveAssignments } from './reconcileYeastGrooveAssignments';

/**
 * The one write path for the processors of `deviceId`'s rack. The active rack commits through
 * {@link commitYeastProjection}, which also feeds the runtime the panel plays. Another device's
 * rack is written under its own key in the open action's write, leaving the active device, the
 * visible rack and the runtime projection where they are; its params are normalized and groove
 * assignments reconciled exactly as for the active rack. Returns whether groove assignments changed.
 */
export function commitYeastDeviceRack(
    deviceId: string | null,
    processors: readonly YeastProcessorInfo[],
    options?: { readonly deferRuntime?: boolean }
): boolean {
    const otherDeviceId = nonActiveYeastDeviceId(deviceId);
    if (otherDeviceId === null) {
        return options ? commitYeastProjection(processors, options) : commitYeastProjection(processors);
    }
    let grooveChanged = false;
    batchStoreUpdates(() => {
        writeYeastRackForDevice(otherDeviceId, createDurableYeastProcessors(processors));
        grooveChanged = reconcileYeastGrooveAssignments();
    });
    return grooveChanged;
}
