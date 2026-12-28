import { getCompensationDelay } from '../latencyCompensation/compensation/getCompensationDelay';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

/** Combine this track's latency compensation with any dynamics-compressor warmup pre-roll. */
export function resolveTrackCompensationDelay(
    trackId: string,
    compensationInput: LatencyCompensationInput | undefined,
    warmupDelaySeconds = 0
): number {
    return getCompensationDelay(trackId, undefined, undefined, compensationInput) + warmupDelaySeconds;
}
