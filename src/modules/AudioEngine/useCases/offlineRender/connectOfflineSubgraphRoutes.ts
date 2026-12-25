import { type Track } from '#/modules/Arrangement/stores';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../latencyCompensation/compensation/getSendRouteDelaySeconds';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { connectOfflineRouteWithDelay } from './connectOfflineRouteWithDelay';
import { type OfflineAdjustmentBus } from './createOfflineAdjustmentBusChain';
import { type OfflineTrackStrip } from './types';
import { wireAdjustmentBusChain } from './wireAdjustmentBusChain';

type OfflineSubgraphRoutesParams = {
    offlineCtx: OfflineAudioContext;
    renderTracks: readonly Track[];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    adjustmentBusesByTrackId: ReadonlyMap<string, OfflineAdjustmentBus[]>;
    targetTrackId: string;
    printTrackIds: readonly string[];
    includeSends: boolean;
    keepLiveTargetMixer: boolean;
    latency: LatencyCompensationInput;
};

function resolveOutputRouteDelaySeconds(
    params: OfflineSubgraphRoutesParams,
    track: Track,
    destination: AudioNode
): number {
    const isTargetToDestination = track.id === params.targetTrackId && destination === params.offlineCtx.destination;
    const skipTargetDelay =
        isTargetToDestination &&
        (params.keepLiveTargetMixer || (!params.includeSends && params.printTrackIds.length === 0));
    if (skipTargetDelay) {
        return 0;
    }
    return getOutputRouteDelaySeconds(track.id, params.offlineCtx.sampleRate, { input: params.latency });
}

function connectTrackOutput(
    params: OfflineSubgraphRoutesParams,
    track: Track,
    strip: OfflineTrackStrip,
    sum: ReturnType<typeof offlineDeterministicSum>
): void {
    const { offlineCtx, trackStripsById, adjustmentBusesByTrackId, targetTrackId, printTrackIds } = params;
    let destination: AudioNode | null = trackStripsById.get(track.outputId)?.inputNode ?? null;
    if (track.id === targetTrackId || printTrackIds.includes(track.id)) {
        destination = offlineCtx.destination;
    }
    if (!destination) {
        return;
    }
    const delaySeconds = resolveOutputRouteDelaySeconds(params, track, destination);
    const buses = adjustmentBusesByTrackId.get(track.id);
    if (!buses) {
        connectOfflineRouteWithDelay({
            context: offlineCtx,
            source: strip.outputNode,
            destination,
            delaySeconds,
            sum,
        });
        return;
    }
    let target: AudioNode = destination;
    if (delaySeconds > 0) {
        const delayNode = offlineCtx.createDelay(Math.max(1, delaySeconds));
        delayNode.delayTime.value = delaySeconds;
        sum.connect(delayNode, destination);
        target = delayNode;
    }
    wireAdjustmentBusChain(strip.outputNode, buses, target, offlineCtx);
}

function connectTrackSends(
    params: OfflineSubgraphRoutesParams,
    track: Track,
    strip: OfflineTrackStrip,
    sum: ReturnType<typeof offlineDeterministicSum>
): void {
    const { offlineCtx, trackStripsById, latency } = params;
    for (const send of track.sends) {
        const busStrip = trackStripsById.get(send.busId);
        if (!busStrip) {
            continue;
        }
        const sendGain = offlineCtx.createGain();
        sendGain.gain.value = Math.max(0, Math.min(1, send.level));
        const tapNode = send.preFader ? strip.preFaderTap : strip.outputNode;
        tapNode.connect(sendGain);
        connectOfflineRouteWithDelay({
            context: offlineCtx,
            source: sendGain,
            destination: busStrip.inputNode,
            delaySeconds: getSendRouteDelaySeconds(track.id, send.busId, offlineCtx.sampleRate, { input: latency }),
            sum,
        });
    }
}

/**
 * Wire every track's output (with optional adjustment-layer buses) and send
 * edges inside a subgraph offline render, applying PDC route delays whenever
 * routes diverge.
 */
export function connectOfflineSubgraphRoutes(params: OfflineSubgraphRoutesParams): void {
    const sum = offlineDeterministicSum(params.offlineCtx);
    for (const track of params.renderTracks) {
        const strip = params.trackStripsById.get(track.id);
        if (!strip) {
            continue;
        }
        connectTrackOutput(params, track, strip, sum);
        if (track.id === params.targetTrackId && !params.includeSends) {
            continue;
        }
        connectTrackSends(params, track, strip, sum);
    }
}
