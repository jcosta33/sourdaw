import { copyDeviceState } from './copyDeviceState';

type DeviceIdentity = { id: string; type: string };

/** Copies each device's module-kept state onto the copy at the same position, returning the rollbacks of the copies that had state. */
export function copyDeviceStates(
    sourceDevices: readonly DeviceIdentity[],
    copiedDevices: readonly DeviceIdentity[]
): (() => void)[] {
    return sourceDevices.flatMap((device, index) => {
        const copy = copiedDevices[index];
        const rollback = copy ? copyDeviceState(device, copy) : null;
        return rollback ? [rollback] : [];
    });
}
