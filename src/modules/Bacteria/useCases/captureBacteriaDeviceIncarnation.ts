import { trackStore } from '#/modules/Arrangement/stores';
import { captureDevicePatchCommitValidation } from '#/modules/Arrangement/useCases';

export function captureBacteriaDeviceIncarnation(deviceId: string) {
    const tracks = (trackStore.value?.tracks ?? []).filter((track) =>
        track.devices.some((device) => device.id === deviceId && device.type === 'bacteria')
    );
    if (tracks.length !== 1 || !tracks[0]) {
        return null;
    }
    const authority = captureDevicePatchCommitValidation({
        trackId: tracks[0].id,
        deviceId,
        parameterIds: [],
        requireCurrentProjection: true,
    });
    return authority?.isCurrent() ? authority : null;
}
