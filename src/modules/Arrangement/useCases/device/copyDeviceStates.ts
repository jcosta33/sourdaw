import { copyDeviceState } from './copyDeviceState';

type DeviceIdentity = { id: string; type: string };

/**
 * Copies each device's module-kept state onto the copy at the same position, handing the caller each
 * copy's rollback as soon as the copy exists. When a later copier throws, the rollbacks of the copies
 * already made are with the caller and the error propagates.
 */
export function copyDeviceStates(
    sourceDevices: readonly DeviceIdentity[],
    copiedDevices: readonly DeviceIdentity[],
    onCopied: (rollback: () => void) => void
): void {
    for (const [index, device] of sourceDevices.entries()) {
        const copy = copiedDevices[index];
        const rollback = copy ? copyDeviceState(device, copy) : null;
        if (rollback) {
            onCopied(rollback);
        }
    }
}
