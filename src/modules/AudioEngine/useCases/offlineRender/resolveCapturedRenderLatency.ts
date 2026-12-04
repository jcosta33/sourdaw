import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { resolveOfflineDeviceLatency } from './resolveOfflineDeviceLatency';

type CapturedRender = {
    sampleRate: number;
    scheduling: { latency: LatencyCompensationInput };
};

/** A captured render whose compensation input holds every latent device's resolved figure. */
export async function resolveCapturedRenderLatency<Captured extends CapturedRender>(
    captured: Captured
): Promise<Captured> {
    const latency = await resolveOfflineDeviceLatency(captured.scheduling.latency, captured.sampleRate);
    return { ...captured, scheduling: { ...captured.scheduling, latency } };
}
