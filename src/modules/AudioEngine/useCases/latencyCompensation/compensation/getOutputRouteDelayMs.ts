import { getStripDownstreamLatenciesMs } from './getStripDownstreamLatenciesMs';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

export function getOutputRouteDelayMs(
    trackId: string,
    input?: LatencyCompensationInput,
    engineHostedStripIds?: ReadonlySet<string>
): number {
    const { maxDownstreamMs, outputDownstreamMs } = getStripDownstreamLatenciesMs(trackId, input, engineHostedStripIds);
    return Math.max(0, maxDownstreamMs - outputDownstreamMs);
}
