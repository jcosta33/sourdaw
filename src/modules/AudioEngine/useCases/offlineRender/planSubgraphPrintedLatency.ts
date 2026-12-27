import { type Track } from '#/modules/Arrangement/stores';

import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { planPrintedLatencyFrames } from './planPrintedLatencyFrames';
import { unprintedDeviceTypes } from './unprintedDeviceTypes';

type PlanSubgraphPrintedLatencyInput = Readonly<{
    /** Whether the caller renders the delay its print carries, cropped from the head or past the end. */
    printsLatency: boolean;
    targetTrackId: string;
    renderTracks: readonly Track[];
    includeInserts: boolean;
    /** Include the target strip's output route delay in the printed shift (defaults to `true`). */
    includeOutputRouteDelay?: boolean;
    /** The device latencies the render aligns its strips by, latent built-ins resolved. */
    latency: LatencyCompensationInput;
    sampleRate: number;
    baseFrameCount: number;
    onWarning?: (message: string) => void;
}>;

/**
 * The frames a subgraph render adds for the delay its print carries: none unless the caller asks,
 * else the target's printed shift, which leaves out the devices the print does not carry.
 */
export function planSubgraphPrintedLatency({
    printsLatency,
    targetTrackId,
    renderTracks,
    includeInserts,
    includeOutputRouteDelay,
    latency,
    sampleRate,
    baseFrameCount,
    onWarning,
}: PlanSubgraphPrintedLatencyInput): number {
    if (!printsLatency) {
        return 0;
    }
    const targetDevices = renderTracks.find((track) => track.id === targetTrackId)?.devices ?? [];
    return planPrintedLatencyFrames({
        trackId: targetTrackId,
        latency,
        unprintedDeviceTypes: unprintedDeviceTypes(targetDevices, includeInserts),
        includeOutputRouteDelay,
        sampleRate,
        baseFrameCount,
        onWarning,
    });
}
