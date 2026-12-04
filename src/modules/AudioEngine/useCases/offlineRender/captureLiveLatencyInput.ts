import { trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { captureFixedDeviceLatencyMs } from './captureFixedDeviceLatencyMs';

/**
 * The compensation input of a render that reads the live session, ready for
 * `resolveOfflineDeviceLatency`: the session's tracks and sidechain routes,
 * and every figure that is not a latent built-in's.
 */
export function captureLiveLatencyInput(sampleRate: number): LatencyCompensationInput {
    const tracks = trackStore.value?.tracks ?? [];
    return {
        tracks,
        routes: sidechainStore.value?.routes ?? [],
        deviceLatencyMs: captureFixedDeviceLatencyMs(tracks, sampleRate),
    };
}
