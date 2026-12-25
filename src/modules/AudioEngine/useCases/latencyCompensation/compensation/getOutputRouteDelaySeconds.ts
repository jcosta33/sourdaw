import { getOutputRouteDelayMs } from './getOutputRouteDelayMs';
import { roundRouteDelayToWholeFrames } from './roundRouteDelayToWholeFrames';
import { type RouteDelayOptions } from './RouteDelayOptions';

export function getOutputRouteDelaySeconds(trackId: string, sampleRate: number, options?: RouteDelayOptions): number {
    if (options?.bypass) {
        return 0;
    }
    const delayMs = getOutputRouteDelayMs(trackId, options?.input, options?.engineHostedStripIds);
    return roundRouteDelayToWholeFrames(delayMs, sampleRate).seconds;
}
