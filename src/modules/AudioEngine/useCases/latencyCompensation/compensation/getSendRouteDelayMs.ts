import { getStripDownstreamLatenciesMs } from './getStripDownstreamLatenciesMs';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

export function getSendRouteDelayMs(
    sourceTrackId: string,
    busId: string,
    input?: LatencyCompensationInput,
    engineHostedStripIds?: ReadonlySet<string>
): number {
    const { maxDownstreamMs, sendDownstreamMsByBusId } = getStripDownstreamLatenciesMs(
        sourceTrackId,
        input,
        engineHostedStripIds
    );
    const sendDownstreamMs = sendDownstreamMsByBusId.get(busId);
    if (sendDownstreamMs === undefined) {
        return 0;
    }
    return Math.max(0, maxDownstreamMs - sendDownstreamMs);
}
