import { type DeviceStateChunk, type TrackStoreState } from '#/modules/Arrangement/stores';
import { getCrdtDoc } from '#/modules/CrdtDocument/useCases';

/** Read the published document rather than the possibly optimistic track projection. */
export function findPublishedDeviceState(deviceId: string): DeviceStateChunk | undefined {
    const root = getCrdtDoc<{ tracks: Pick<TrackStoreState, 'tracks'> }>('root');
    return root?.tracks?.tracks.find((track) => track.devices.some((device) => device.id === deviceId))?.devices.find(
        (device) => device.id === deviceId
    )?.deviceState;
}
