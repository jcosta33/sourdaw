import { type Track } from '#/modules/Arrangement/stores';
import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../latencyCompensation/compensation/getSendRouteDelaySeconds';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { connectOfflineRouteWithDelay } from './connectOfflineRouteWithDelay';
import { type OfflineAdjustmentBus } from './createOfflineAdjustmentBusChain';
import { type OfflineTrackStrip } from './types';
import { wireAdjustmentBusChain } from './wireAdjustmentBusChain';

/**
 * Wire every track's output (with optional adjustment-layer buses) and send
 * edges inside a subgraph offline render, applying PDC route delays whenever
 * routes diverge.
 */
export function connectOfflineSubgraphRoutes(params: {
    offlineCtx: OfflineAudioContext;
    renderTracks: readonly Track[];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    adjustmentBusesByTrackId: ReadonlyMap<string, OfflineAdjustmentBus[]>;
    targetTrackId: string;
    printTrackIds: readonly string[];
    includeSends: boolean;
    keepLiveTargetMixer: boolean;
    latency: LatencyCompensationInput;
}): void {
    const {
        offlineCtx,
        renderTracks,
        trackStripsById,
        adjustmentBusesByTrackId,
        targetTrackId,
        printTrackIds,
        includeSends,
        keepLiveTargetMixer,
        latency,
    } = params;
    const sum = offlineDeterministicSum(offlineCtx);
    const sampleRate = offlineCtx.sampleRate;

    for (const track of renderTracks) {
        const strip = trackStripsById.get(track.id);
        if (!strip) {
            continue;
        }

        let destination: AudioNode | null = trackStripsById.get(track.outputId)?.inputNode ?? null;
        if (track.id === targetTrackId || printTrackIds.includes(track.id)) {
            destination = offlineCtx.destination;
        }
        if (destination) {
            const buses = adjustmentBusesByTrackId.get(track.id);
            const delaySeconds =
                track.id === targetTrackId && keepLiveTargetMixer
                    ? 0
                    : getOutputRouteDelaySeconds(track.id, sampleRate, { input: latency });
            if (buses) {
                let target: AudioNode = destination;
                if (delaySeconds > 0) {
                    const delayNode = offlineCtx.createDelay(Math.max(1, delaySeconds));
                    delayNode.delayTime.value = delaySeconds;
                    sum.connect(delayNode, destination);
                    target = delayNode;
                }
                wireAdjustmentBusChain(strip.outputNode, buses, target, offlineCtx);
            } else {
                connectOfflineRouteWithDelay({
                    context: offlineCtx,
                    source: strip.outputNode,
                    destination,
                    delaySeconds,
                    sum,
                });
            }
        }

        const sendsRendered = track.id === targetTrackId ? includeSends : true;
        if (!sendsRendered) {
            continue;
        }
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
                delaySeconds: getSendRouteDelaySeconds(track.id, send.busId, sampleRate, { input: latency }),
                sum,
            });
        }
    }
}
