import { getCompensationDelay } from './getCompensationDelay';
import { getOutputRouteDelayMs } from './getOutputRouteDelayMs';
import { getTrackLatency } from './getTrackLatency';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

/**
 * How far an offline print of one strip's output sits after its timeline
 * position, in seconds: the delay compensation holds the strip back by, plus the
 * latency of its own devices, which the print carries as real samples, plus any
 * output route delay holding the strip's output back to match deeper sends or
 * sidechain routes (unless `options.includeOutputRouteDelay` is `false`, e.g.
 * a `keepLive` freeze).
 *
 * The compensation is the strip's full-chain figure, because that is the delay
 * the strip is scheduled with whatever the print keeps. The device term counts
 * only what the print carries: `unprintedDeviceTypes` names the types a render
 * leaves out of the strip it builds. With none left out and equal routes the
 * shift equals the session depth minus what lies downstream of the strip.
 */
export function getPrintedLatencyShift(
    trackId: string,
    input?: LatencyCompensationInput,
    unprintedDeviceTypes?: readonly string[],
    options?: { includeOutputRouteDelay?: boolean }
): number {
    const compensationSeconds = getCompensationDelay(trackId, undefined, undefined, input);
    const { deviceLatencyMs } = getTrackLatency(trackId, new Set(), unprintedDeviceTypes, undefined, input);
    const routeDelaySeconds =
        options?.includeOutputRouteDelay === false ? 0 : getOutputRouteDelayMs(trackId, input) / 1000;
    return compensationSeconds + deviceLatencyMs / 1000 + routeDelaySeconds;
}
