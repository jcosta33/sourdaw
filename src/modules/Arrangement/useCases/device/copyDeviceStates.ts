import { copyDeviceState } from './copyDeviceState';

type DeviceIdentity = { id: string; type: string };

function rollBackInReverse(rollbacks: readonly (() => void)[]): void {
    for (const rollback of rollbacks.toReversed()) {
        try {
            rollback();
        } catch {
            // Best effort: a failed rollback must not mask the error that triggered it.
        }
    }
}

/**
 * Copies each device's module-kept state onto the copy at the same position, returning the rollbacks of
 * the copies that had state. When a copier throws, the copies already made are rolled back in reverse
 * order and the error propagates.
 */
export function copyDeviceStates(
    sourceDevices: readonly DeviceIdentity[],
    copiedDevices: readonly DeviceIdentity[]
): (() => void)[] {
    const rollbacks: (() => void)[] = [];
    try {
        for (const [index, device] of sourceDevices.entries()) {
            const copy = copiedDevices[index];
            const rollback = copy ? copyDeviceState(device, copy) : null;
            if (rollback) {
                rollbacks.push(rollback);
            }
        }
    } catch (error) {
        rollBackInReverse(rollbacks);
        throw error;
    }
    return rollbacks;
}
