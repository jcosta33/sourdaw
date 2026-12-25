import { getOutputRouteDelayMs } from './getOutputRouteDelayMs';
import { type RouteDelayOptions } from './RouteDelayOptions';
import { roundRouteDelayToWholeFrames } from './roundRouteDelayToWholeFrames';

export function getOutputRouteDelaySeconds(trackId: string, sampleRate: number, options?: RouteDelayOptions): number {
    if (options?.bypass) {
        return 0;
    }
    const delayMs = getOutputRouteDelayMs(trackId, options?.input, options?.engineHostedStripIds);
    return roundRouteDelayToWholeFrames(delayMs, sampleRate).seconds;
}
