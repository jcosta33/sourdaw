type RuntimeDeviceIdentity = Readonly<{
    id: string;
    type: string;
    externalInstanceId?: string;
    parameterIds: readonly string[];
}>;

export type DeviceChainDeltaOperation = 'add-device' | 'remove-device' | 'reorder-device' | 'replace-device-chain';

function isSameDevice(left: RuntimeDeviceIdentity, right: RuntimeDeviceIdentity): boolean {
    return (
        left.id === right.id &&
        left.type === right.type &&
        left.externalInstanceId === right.externalInstanceId &&
        left.parameterIds.length === right.parameterIds.length &&
        left.parameterIds.every((parameterId, index) => parameterId === right.parameterIds[index])
    );
}

function hasSingleDeviceAddition(
    before: readonly RuntimeDeviceIdentity[],
    after: readonly RuntimeDeviceIdentity[]
): boolean {
    if (after.length !== before.length + 1) {
        return false;
    }
    let beforeIndex = 0;
    let inserted = false;
    for (const candidate of after) {
        const expected = before[beforeIndex];
        if (expected && isSameDevice(candidate, expected)) {
            beforeIndex++;
            continue;
        }
        if (inserted || before.some((device) => device.id === candidate.id)) {
            return false;
        }
        inserted = true;
    }
    return inserted && beforeIndex === before.length;
}

function hasSingleDeviceMove(
    before: readonly RuntimeDeviceIdentity[],
    after: readonly RuntimeDeviceIdentity[]
): boolean {
    if (
        before.length !== after.length ||
        before.every((device, index) => {
            const target = after[index];
            return target !== undefined && isSameDevice(device, target);
        })
    ) {
        return false;
    }
    if (before.some((device) => !after.some((candidate) => isSameDevice(device, candidate)))) {
        return false;
    }
    for (let fromIndex = 0; fromIndex < before.length; fromIndex++) {
        const moved = before[fromIndex];
        if (!moved) {
            continue;
        }
        const withoutMoved = before.filter((_, index) => index !== fromIndex);
        for (let toIndex = 0; toIndex <= withoutMoved.length; toIndex++) {
            const candidate = [...withoutMoved];
            candidate.splice(toIndex, 0, moved);
            if (
                candidate.every((device, index) => {
                    const target = after[index];
                    return target !== undefined && isSameDevice(device, target);
                })
            ) {
                return true;
            }
        }
    }
    return false;
}

/** Matches compileRuntimeGraphDelta's exact operation classification for ordered device chains. */
export function selectDeviceChainDeltaOperation(
    before: readonly RuntimeDeviceIdentity[],
    after: readonly RuntimeDeviceIdentity[]
): DeviceChainDeltaOperation {
    if (hasSingleDeviceAddition(before, after)) {
        return 'add-device';
    }
    if (hasSingleDeviceAddition(after, before)) {
        return 'remove-device';
    }
    if (hasSingleDeviceMove(before, after)) {
        return 'reorder-device';
    }
    return 'replace-device-chain';
}
