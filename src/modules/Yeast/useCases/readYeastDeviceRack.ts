import {
    nonActiveYeastDeviceId,
    readYeastRack,
    yeastDeviceIdsInProjectOrder,
    yeastStore,
    type YeastState,
} from '../stores/yeastStore';

/**
 * The rack an edit addressed to `deviceId` reads: the active rack's live view, or another
 * device's rack including what the open action has already written to it. `null` when the
 * store has not hydrated, or the device is not in the project (a deleted device keeps its
 * stored rack, which no edit may write).
 */
export function readYeastDeviceRack(deviceId: string | null): YeastState | null {
    if (deviceId === null) {
        return yeastStore.value;
    }
    if (!yeastStore.value || !yeastDeviceIdsInProjectOrder().includes(deviceId)) {
        return null;
    }
    const otherDeviceId = nonActiveYeastDeviceId(deviceId);
    if (otherDeviceId === null) {
        return yeastStore.value;
    }
    return readYeastRack(otherDeviceId);
}
