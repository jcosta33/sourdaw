import { matchesCapturedDeviceStateFields } from '../../models/CapturedDevicePatchProjection';
import { type DevicePatchStateFieldScope } from '../../models/DevicePatchState';
import { type DeviceStateChunk } from '../../models/Track';

/**
 * Whether a device's current state matches a captured patch expectation inside
 * the fields the patch owns. Other `deviceState.data` keys validate independently.
 */
export function matchesDevicePatchState(
    current: DeviceStateChunk | null | undefined,
    expected: DeviceStateChunk | null,
    deviceStateDataKeys: DevicePatchStateFieldScope
): boolean {
    return matchesCapturedDeviceStateFields(current ?? null, expected, deviceStateDataKeys);
}
