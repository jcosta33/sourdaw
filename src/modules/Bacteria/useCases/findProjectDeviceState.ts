import { type DeviceStateChunk, trackStore } from '#/modules/Arrangement/stores';

/**
 * Read the raw `deviceState` chunk project truth holds for one device, or
 * `undefined` when the track store has not loaded or the device is absent.
 */
export function findProjectDeviceState(deviceId: string): DeviceStateChunk | undefined {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return undefined;
    }

    for (const track of tracks) {
        for (const device of track.devices) {
            if (device.id === deviceId) {
                return device.deviceState;
            }
        }
    }
    return undefined;
}
