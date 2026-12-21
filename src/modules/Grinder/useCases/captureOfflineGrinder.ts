import { getTrackStoreState } from '#/modules/Arrangement/useCases';
import { DEVICE_TYPE_IDS } from '#/utils/nativeDspDeviceTypes';

type GrinderDeviceInput = { parameterValues: Readonly<Record<string, unknown>> };

type CaptureOfflineGrinderInput = {
    deviceId: string;
    /** A supplied device (including null) never falls back to the live project. */
    device?: GrinderDeviceInput | null;
};

/** Detach persisted Grinder neural parameters before any offline setup can yield. */
export function captureOfflineGrinder({ deviceId, device }: CaptureOfflineGrinderInput) {
    let source = device;
    if (source === undefined) {
        const tracks = getTrackStoreState()?.tracks ?? [];
        for (const track of tracks) {
            source = track.devices.find(
                (candidate) => candidate.id === deviceId && candidate.type === DEVICE_TYPE_IDS.grinder
            );
            if (source) {
                break;
            }
        }
    }
    return source ? structuredClone({ parameterValues: source.parameterValues }) : null;
}
