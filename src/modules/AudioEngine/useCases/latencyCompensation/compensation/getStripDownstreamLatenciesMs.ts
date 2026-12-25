import { trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { getTrackLatency } from './getTrackLatency';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

export type StripDownstreamLatenciesMs = {
    maxDownstreamMs: number;
    outputDownstreamMs: number;
    sendDownstreamMsByBusId: ReadonlyMap<string, number>;
};

/**
 * Downstream latencies (in ms) for each outgoing route of a strip, computed in
 * one cycle-safe walk reusing `getTrackLatency` over `outputId`, `sends`, and
 * `sidechainRoutes` where `sourceTrackId === trackId`.
 */
export function getStripDownstreamLatenciesMs(
    trackId: string,
    input?: LatencyCompensationInput,
    engineHostedStripIds?: ReadonlySet<string>
): StripDownstreamLatenciesMs {
    const empty: StripDownstreamLatenciesMs = {
        maxDownstreamMs: 0,
        outputDownstreamMs: 0,
        sendDownstreamMsByBusId: new Map(),
    };
    const state = input ? { tracks: input.tracks } : trackStore.value;
    if (!state) {
        return empty;
    }

    const track = state.tracks.find((candidate) => candidate.id === trackId);
    if (!track) {
        return empty;
    }

    const visited = new Set<string>([trackId]);
    let outputDownstreamMs = 0;
    if (track.outputId && track.outputId !== 'hw_out') {
        outputDownstreamMs = getTrackLatency(
            track.outputId,
            visited,
            undefined,
            engineHostedStripIds,
            input
        ).totalLatencyMs;
    }

    let maxDownstreamMs = outputDownstreamMs;
    const sendDownstreamMsByBusId = new Map<string, number>();
    for (const send of track.sends) {
        const sendLatencyMs = getTrackLatency(
            send.busId,
            visited,
            undefined,
            engineHostedStripIds,
            input
        ).totalLatencyMs;
        const existing = sendDownstreamMsByBusId.get(send.busId);
        const resolved = existing === undefined ? sendLatencyMs : Math.max(existing, sendLatencyMs);
        sendDownstreamMsByBusId.set(send.busId, resolved);
        maxDownstreamMs = Math.max(maxDownstreamMs, resolved);
    }

    const sidechainRoutes = input?.routes ?? sidechainStore.value?.routes ?? [];
    for (const route of sidechainRoutes) {
        if (route.sourceTrackId !== trackId) {
            continue;
        }
        const targetLatencyMs = getTrackLatency(
            route.targetTrackId,
            visited,
            undefined,
            engineHostedStripIds,
            input
        ).totalLatencyMs;
        maxDownstreamMs = Math.max(maxDownstreamMs, targetLatencyMs);
    }

    return { maxDownstreamMs, outputDownstreamMs, sendDownstreamMsByBusId };
}
