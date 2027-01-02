import { trackStore, type Device } from '#/modules/Arrangement/stores';

/** Look up a persisted Levain device on the current project by id. */
export function findProjectLevainDevice(deviceId: string): Device | undefined {
    const tracks = trackStore.value?.tracks;
    if (!tracks) {
        return undefined;
    }
    for (const track of tracks) {
        const device = track.devices.find((candidate) => candidate.id === deviceId);
        if (device?.type === 'levain') {
            return device;
        }
    }
    return undefined;
}
