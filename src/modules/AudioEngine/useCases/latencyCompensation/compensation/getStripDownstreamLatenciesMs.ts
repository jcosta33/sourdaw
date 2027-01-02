import { type Track, trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { getTrackLatency } from './getTrackLatency';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

function readTrackSends(track: Partial<Pick<Track, 'sends'>>): readonly Track['sends'][number][] {
    return track.sends ?? [];
}

export type StripDownstreamLatenciesMs = {
    maxDownstreamMs: number;
    outputDownstreamMs: number;
    sendDownstreamMsByBusId: ReadonlyMap<string, number>;
};

function readMaxSidechainDownstreamMs(params: {
    trackId: string;
    visited: Set<string>;
    input: LatencyCompensationInput | undefined;
    engineHostedStripIds: ReadonlySet<string> | undefined;
}): number {
    const { trackId, visited, input, engineHostedStripIds } = params;
    const sidechainRoutes = input?.routes ?? sidechainStore.value?.routes ?? [];
    let maxMs = 0;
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
        maxMs = Math.max(maxMs, targetLatencyMs);
    }
    return maxMs;
}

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
    const tracks = input ? input.tracks : trackStore.value?.tracks;
    const track = tracks?.find((candidate) => candidate.id === trackId);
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
    for (const send of readTrackSends(track)) {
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

    maxDownstreamMs = Math.max(
        maxDownstreamMs,
        readMaxSidechainDownstreamMs({ trackId, visited, input, engineHostedStripIds })
    );
    return { maxDownstreamMs, outputDownstreamMs, sendDownstreamMsByBusId };
}
