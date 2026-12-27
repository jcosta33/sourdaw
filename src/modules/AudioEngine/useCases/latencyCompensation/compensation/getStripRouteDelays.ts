import { getStripDownstreamLatenciesMs } from './getStripDownstreamLatenciesMs';
import { roundRouteDelayToWholeFrames } from './roundRouteDelayToWholeFrames';
import { type RouteDelayOptions } from './RouteDelayOptions';

export type StripRouteDelays = {
    outputDelaySeconds: number;
    sendDelaySecondsByBusId: ReadonlyMap<string, number>;
};

/**
 * Compute output and send route delays for one strip in a single downstream walk.
 */
export function getStripRouteDelays(
    trackId: string,
    sampleRate: number,
    options?: RouteDelayOptions
): StripRouteDelays {
    if (options?.bypass) {
        return { outputDelaySeconds: 0, sendDelaySecondsByBusId: new Map() };
    }
    const { maxDownstreamMs, outputDownstreamMs, sendDownstreamMsByBusId } = getStripDownstreamLatenciesMs(
        trackId,
        options?.input,
        options?.engineHostedStripIds
    );
    const outputDelaySeconds = roundRouteDelayToWholeFrames(
        Math.max(0, maxDownstreamMs - outputDownstreamMs),
        sampleRate
    ).seconds;
    const sendDelaySecondsByBusId = new Map<string, number>();
    for (const [busId, sendDownstreamMs] of sendDownstreamMsByBusId) {
        sendDelaySecondsByBusId.set(
            busId,
            roundRouteDelayToWholeFrames(Math.max(0, maxDownstreamMs - sendDownstreamMs), sampleRate).seconds
        );
    }
    return { outputDelaySeconds, sendDelaySecondsByBusId };
}
