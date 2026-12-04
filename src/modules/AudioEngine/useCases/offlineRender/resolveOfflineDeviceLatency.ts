import { resolveLatentBuiltinDeviceType } from '../../models/LatentBuiltinDevices';
import { listOfflineReplayedParameters } from '../../models/OfflineParamReplay';
import { measureLatentDeviceLatency } from '../../repositories/deviceLatency/measureLatentDeviceLatency';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

/**
 * Settle the latency of every latent built-in device in a render's
 * compensation input at the render's rate, before anything reads it.
 *
 * Each figure comes from a throwaway engine of the device's type that receives
 * the parameters the render's own instance will receive, one engine at a time,
 * each freed before the next is built. Every parameter list is taken before
 * the first engine loads, so nothing the session does meanwhile reaches the
 * figure. A captured figure for such a device is replaced, never kept: the
 * live report it came from may predate the device's own parameters.
 */
export async function resolveOfflineDeviceLatency(
    latency: LatencyCompensationInput,
    sampleRate: number
): Promise<LatencyCompensationInput> {
    const latentDevices = latency.tracks.flatMap((track) =>
        track.devices.flatMap((device) => {
            const deviceType = resolveLatentBuiltinDeviceType(device.type);
            if (deviceType === null || device.bypassed) {
                return [];
            }
            const parameters = listOfflineReplayedParameters(device.type, device.parameterValues);
            return [{ deviceId: device.id, deviceType, parameters }];
        })
    );
    const deviceLatencyMs = new Map(latency.deviceLatencyMs);
    for (const { deviceId, deviceType, parameters } of latentDevices) {
        const frames = await measureLatentDeviceLatency(deviceType, parameters, sampleRate);
        deviceLatencyMs.set(deviceId, (frames / sampleRate) * 1000);
    }
    return { ...latency, deviceLatencyMs };
}
