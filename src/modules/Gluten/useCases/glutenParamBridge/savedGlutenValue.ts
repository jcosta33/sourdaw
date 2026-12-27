import { trackStore } from '#/modules/Arrangement/stores';

/** What the project saves for one of a device's parameters; `undefined` when it saves none. */
export function savedGlutenValue(deviceId: string, key: string): number | undefined {
    const devices = (trackStore.value?.tracks ?? []).flatMap((track) => track.devices);

    return devices.find((device) => device.id === deviceId)?.parameterValues[key];
}
