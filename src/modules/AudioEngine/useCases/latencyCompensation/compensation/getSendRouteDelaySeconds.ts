import { getSendRouteDelayMs } from './getSendRouteDelayMs';
import { type RouteDelayOptions } from './RouteDelayOptions';
import { roundRouteDelayToWholeFrames } from './roundRouteDelayToWholeFrames';

export function getSendRouteDelaySeconds(
    sourceTrackId: string,
    busId: string,
    sampleRate: number,
    options?: RouteDelayOptions
): number {
    if (options?.bypass) {
        return 0;
    }
    const delayMs = getSendRouteDelayMs(sourceTrackId, busId, options?.input, options?.engineHostedStripIds);
    return roundRouteDelayToWholeFrames(delayMs, sampleRate).seconds;
}
