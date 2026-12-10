import { createOfflineDeviceLatencyMismatchError } from '../../errors/OfflineDeviceLatencyMismatchError';
import { type Device } from '../../models/TrackViewTypes';
import { type AudioDeviceStrategy } from '../../repositories/deviceStrategy/AudioDeviceStrategy';

type CompensatedDeviceLatencyInput = {
    device: Pick<Device, 'id' | 'type' | 'name'>;
    strategy: Pick<AudioDeviceStrategy, 'offlineLatencySamples'>;
    sampleRate: number;
    /** The render's resolved figures, which its strips were delayed by. */
    deviceLatencyMs: ReadonlyMap<string, number> | undefined;
    trackLabel: string;
};

/** The frames the render delayed the other strips by for one device, from its resolved figure. */
export function readCompensatedFrames(
    deviceLatencyMs: ReadonlyMap<string, number> | undefined,
    deviceId: string,
    sampleRate: number
): number {
    return Math.round(((deviceLatencyMs?.get(deviceId) ?? 0) * sampleRate) / 1000);
}

/**
 * Refuse a render whose device answers with a latency other than the one the
 * render compensated it by. Only a device that reports its offline latency is
 * checked, and only where the render handed its figures to the chain build.
 */
export function assertCompensatedDeviceLatency({
    device,
    strategy,
    sampleRate,
    deviceLatencyMs,
    trackLabel,
}: CompensatedDeviceLatencyInput): void {
    const reportedFrames = strategy.offlineLatencySamples;
    if (reportedFrames === undefined || deviceLatencyMs === undefined) {
        return;
    }
    const compensatedFrames = readCompensatedFrames(deviceLatencyMs, device.id, sampleRate);
    if (compensatedFrames === reportedFrames) {
        return;
    }
    throw createOfflineDeviceLatencyMismatchError({
        deviceId: device.id,
        deviceType: device.type,
        deviceName: device.name,
        trackLabel,
        compensatedFrames,
        reportedFrames,
    });
}
