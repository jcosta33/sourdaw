import { type MaterializableRuntimeAction } from '../../models/ExecutableRuntimeAction';

/** Every parameter the batch writes, per device, so a write can see what a later one names. */
export function listBatchParameterWrites(
    actions: readonly MaterializableRuntimeAction[]
): ReadonlyMap<string, ReadonlySet<string>> {
    const writes = new Map<string, Set<string>>();
    for (const action of actions) {
        if (action.type === 'setDeviceParameter') {
            const { deviceId, paramId } = action.payload;
            writes.set(deviceId, (writes.get(deviceId) ?? new Set()).add(paramId));
        }
    }
    return writes;
}
