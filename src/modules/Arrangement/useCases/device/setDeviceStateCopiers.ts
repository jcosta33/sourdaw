import { deviceStateCopiersByType, type DeviceStateCopier } from './deviceStateCopiers';

/** Replace the registered device-state copiers; see `deviceStateCopiersByType`. */
export function setDeviceStateCopiers(copiers: Readonly<Record<string, DeviceStateCopier>>): void {
    deviceStateCopiersByType.clear();
    for (const [deviceType, copier] of Object.entries(copiers)) {
        deviceStateCopiersByType.set(deviceType, copier);
    }
}
