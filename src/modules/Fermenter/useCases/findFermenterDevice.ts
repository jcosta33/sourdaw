import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

/** The first Fermenter device in a track's device list, or `undefined` when the track holds none. */
export function findFermenterDevice<Device extends { readonly type: string }>(
    devices: readonly Device[]
): Device | undefined {
    return devices.find((device) => device.type === DEVICE_TYPE_IDS.fermenter);
}
