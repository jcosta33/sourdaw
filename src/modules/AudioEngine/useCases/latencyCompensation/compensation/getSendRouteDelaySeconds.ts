import { getSendRouteDelayMs } from './getSendRouteDelayMs';
import { roundRouteDelayToWholeFrames } from './roundRouteDelayToWholeFrames';
import { type RouteDelayOptions } from './RouteDelayOptions';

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
