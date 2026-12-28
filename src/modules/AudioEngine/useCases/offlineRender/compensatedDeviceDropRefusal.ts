import {
    createOfflineCompensatedDeviceDroppedError,
    type OfflineCompensatedDeviceDroppedError,
} from '../../errors/OfflineCompensatedDeviceDroppedError';
import { type Device } from '../../models/TrackViewTypes';

import { readCompensatedFrames } from './readCompensatedFrames';

type DroppedDeviceInput = {
    device: Pick<Device, 'id' | 'type' | 'name'>;
    /** The render's resolved figures, which its strips were delayed by. */
    deviceLatencyMs: ReadonlyMap<string, number> | undefined;
    sampleRate: number;
    contributesAudio: boolean;
    trackLabel: string;
    cause: unknown;
};

/**
 * The refusal for a device that failed to build after the render already
 * aligned the other strips to its latency, or nothing when dropping it leaves
 * the printed alignment intact: its strip reaches no output, or its figure
 * delays nothing by a whole frame.
 */
export function compensatedDeviceDropRefusal({
    device,
    deviceLatencyMs,
    sampleRate,
    contributesAudio,
    trackLabel,
    cause,
}: DroppedDeviceInput): OfflineCompensatedDeviceDroppedError | undefined {
    const compensatedFrames = readCompensatedFrames(deviceLatencyMs, device.id, sampleRate);
    if (contributesAudio && compensatedFrames > 0) {
        return createOfflineCompensatedDeviceDroppedError({
            deviceId: device.id,
            deviceType: device.type,
            deviceName: device.name,
            trackLabel,
            compensatedFrames,
            cause,
        });
    }
    return undefined;
}
