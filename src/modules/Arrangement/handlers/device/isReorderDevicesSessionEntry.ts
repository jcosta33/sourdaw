import { type AppAction, type HandlerSessionActionEntry } from '#/utils/handlerContract';

type ReorderPayload = Extract<AppAction, { type: 'reorderDevices' }>['payload'];
type Topology = ReorderPayload['expectedBefore'];
type TopologyDevice = Topology['devices'][number];

function areTopologyDevicesEqual(actual: TopologyDevice, expected: TopologyDevice): boolean {
    return (
        actual.id === expected.id &&
        actual.type === expected.type &&
        actual.externalInstanceId === expected.externalInstanceId &&
        actual.parameterIds.length === expected.parameterIds.length &&
        actual.parameterIds.every((id, index) => id === expected.parameterIds[index])
    );
}

function areTopologyDeviceListsEqual(actual: readonly TopologyDevice[], expected: readonly TopologyDevice[]): boolean {
    if (actual.length !== expected.length) {
        return false;
    }
    return expected.every((device, index) => {
        const candidate = actual[index];
        return candidate !== undefined && areTopologyDevicesEqual(candidate, device);
    });
}

function moveTopologyDevices(
    before: readonly TopologyDevice[],
    deviceId: string,
    targetIndex: number
): readonly TopologyDevice[] | null {
    const sourceIndices = findDeviceIndices(before, deviceId);
    const sourceIndex = sourceIndices[0];
    if (
        sourceIndices.length !== 1 ||
        sourceIndex === undefined ||
        !Number.isInteger(targetIndex) ||
        targetIndex < 0 ||
        targetIndex >= before.length
    ) {
        return null;
    }
    const devices = [...before];
    const [moved] = devices.splice(sourceIndex, 1);
    if (!moved) {
        return null;
    }
    devices.splice(targetIndex, 0, moved);
    return devices;
}

function findDeviceIndices(topologyDevices: readonly TopologyDevice[], deviceId: string): number[] {
    const indices: number[] = [];
    for (const [index, device] of topologyDevices.entries()) {
        if (device.id === deviceId) {
            indices.push(index);
        }
    }
    return indices;
}

function isExpectedReorderInverse(forward: ReorderPayload, inverse: ReorderPayload): boolean {
    const beforeDevices = forward.expectedBefore.devices;
    const sourceIndices = findDeviceIndices(beforeDevices, forward.deviceId);
    const sourceIndex = sourceIndices[0];
    if (sourceIndices.length !== 1 || sourceIndex === undefined || inverse.targetIndex !== sourceIndex) {
        return false;
    }
    const expectedDevices = moveTopologyDevices(beforeDevices, forward.deviceId, forward.targetIndex);
    if (!expectedDevices) {
        return false;
    }
    const actualBefore = inverse.expectedBefore;
    return (
        actualBefore.id === forward.expectedBefore.id &&
        actualBefore.kind === forward.expectedBefore.kind &&
        areTopologyDeviceListsEqual(actualBefore.devices, expectedDevices)
    );
}

/**
 * `reorderDevices` omits `redoAction` so redo replays the forward topology move, and its inverse
 * restores the original device index from the post-move `expectedBefore` chain without revision pin.
 */
export function isReorderDevicesSessionEntry(entry: HandlerSessionActionEntry): boolean {
    const { action, inverseAction, redoAction } = entry;
    if (action.type !== 'reorderDevices') {
        return false;
    }
    if (inverseAction === null) {
        return redoAction === undefined;
    }
    if (inverseAction.type !== 'reorderDevices' || redoAction !== undefined) {
        return false;
    }
    const inverse = inverseAction.payload;
    if (inverse.trackId !== action.payload.trackId || inverse.deviceId !== action.payload.deviceId) {
        return false;
    }
    if (inverse.expectedProjectRevision !== undefined) {
        return false;
    }
    return isExpectedReorderInverse(action.payload, inverse);
}
