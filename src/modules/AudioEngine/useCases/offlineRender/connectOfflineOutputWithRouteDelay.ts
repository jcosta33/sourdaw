import { type offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { connectOfflineRouteWithDelay } from './connectOfflineRouteWithDelay';

/** Connect a strip's output to its context destination, holding it by its computed output route delay. */
export function connectOfflineOutputWithRouteDelay(
    context: OfflineAudioContext,
    trackId: string,
    source: AudioNode,
    options: { latency: LatencyCompensationInput; sum?: ReturnType<typeof offlineDeterministicSum> }
): DelayNode | undefined {
    const delaySeconds = getOutputRouteDelaySeconds(trackId, context.sampleRate, { input: options.latency });
    return connectOfflineRouteWithDelay({
        context,
        source,
        destination: context.destination,
        delaySeconds,
        sum: options.sum,
    });
}
