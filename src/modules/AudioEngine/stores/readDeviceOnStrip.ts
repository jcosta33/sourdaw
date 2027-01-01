import { trackStore } from '#/modules/Arrangement/stores';

export function readDeviceOnStrip(trackId: string, deviceId: string) {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === trackId);
    return track?.devices.find((device) => device.id === deviceId);
}
