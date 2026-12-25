import { trackStore } from '#/modules/Arrangement/stores';
import { sidechainStore } from '#/modules/Routing/stores';

import { getTrackLatency } from './getTrackLatency';
import { type LatencyCompensationInput } from './LatencyCompensationInput';

export type RouteDelayOptions = {
    input?: LatencyCompensationInput;
    engineHostedStripIds?: ReadonlySet<string>;
    bypass?: boolean;
};

export type StripDownstreamLatenciesMs = {
    maxDownstreamMs: number;
    outputDownstreamMs: number;
    sendDownstreamMsByBusId: ReadonlyMap<string, number>;
};

export type RoundedRouteDelay = {
    frames: number;
    seconds: number;
};

export type StripRouteDelays = {
    outputDelaySeconds: number;
    sendDelaySecondsByBusId: ReadonlyMap<string, number>;
};

/**
 * Round a route delay in milliseconds to whole sample frames at `sampleRate`.
 * Non-finite, zero, or negative inputs collapse to zero frames / seconds.
 */
export function roundRouteDelayToWholeFrames(delayMs: number, sampleRate: number): RoundedRouteDelay {
    if (!Number.isFinite(delayMs) || delayMs <= 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        return { frames: 0, seconds: 0 };
    }
    const frames = Math.max(0, Math.round((delayMs / 1000) * sampleRate));
    const seconds = frames === 0 ? 0 : frames / sampleRate;
    return { frames, seconds };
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

export function getOutputRouteDelayMs(
    trackId: string,
    input?: LatencyCompensationInput,
    engineHostedStripIds?: ReadonlySet<string>
): number {
    const { maxDownstreamMs, outputDownstreamMs } = getStripDownstreamLatenciesMs(trackId, input, engineHostedStripIds);
    return Math.max(0, maxDownstreamMs - outputDownstreamMs);
}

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

export function getOutputRouteDelaySeconds(trackId: string, sampleRate: number, options?: RouteDelayOptions): number {
    if (options?.bypass) {
        return 0;
    }
    const delayMs = getOutputRouteDelayMs(trackId, options?.input, options?.engineHostedStripIds);
    return roundRouteDelayToWholeFrames(delayMs, sampleRate).seconds;
}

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
