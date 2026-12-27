import { offlineDeterministicSum } from '#/utils/offlineDeterministicSum';

import { getOutputRouteDelaySeconds } from '../latencyCompensation/compensation/getOutputRouteDelaySeconds';
import { getSendRouteDelaySeconds } from '../latencyCompensation/compensation/getSendRouteDelaySeconds';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { connectOfflineRouteWithDelay } from './connectOfflineRouteWithDelay';
import { type OfflineTrackStrip } from './types';

type StemRouteTrack = {
    id: string;
    outputId?: string;
    sends?: readonly { busId: string; level: number; preFader: boolean }[];
};

type ConnectOfflineStemRoutesInput = {
    offlineCtx: OfflineAudioContext;
    auxiliaryTracks: readonly StemRouteTrack[];
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    busTrackIds: ReadonlySet<string>;
    groupedPadIds?: ReadonlySet<string>;
    latency: LatencyCompensationInput;
    sum?: ReturnType<typeof offlineDeterministicSum>;
};

/**
 * Wire internal output and send routes for auxiliary feeder tracks inside a
 * stem's `OfflineAudioContext`, keeping feeder outputs away from
 * `offlineCtx.destination`. Returns per-track send `AudioParam` maps keyed by
 * `send:<busId>` for send-level automation.
 */
export function connectOfflineStemRoutes({
    offlineCtx,
    auxiliaryTracks,
    trackStripsById,
    busTrackIds,
    groupedPadIds,
    latency,
    sum: providedSum,
}: ConnectOfflineStemRoutesInput): Map<string, ReadonlyMap<string, AudioParam>> {
    const sum = providedSum ?? offlineDeterministicSum(offlineCtx);
    const sendAutomationParamsByTrack = new Map<string, ReadonlyMap<string, AudioParam>>();

    for (const feeder of auxiliaryTracks) {
        const feederStrip = trackStripsById.get(feeder.id);
        if (!feederStrip) {
            continue;
        }

        if (!groupedPadIds?.has(feeder.id) && feeder.outputId && feeder.outputId !== feeder.id) {
            const targetStrip = trackStripsById.get(feeder.outputId);
            if (targetStrip) {
                connectOfflineRouteWithDelay({
                    context: offlineCtx,
                    source: feederStrip.outputNode,
                    destination: targetStrip.inputNode,
                    delaySeconds: getOutputRouteDelaySeconds(feeder.id, offlineCtx.sampleRate, { input: latency }),
                    sum,
                });
            }
        }

        let sendParams: Map<string, AudioParam> | undefined;
        for (const send of feeder.sends ?? []) {
            if (!busTrackIds.has(send.busId) || send.busId === feeder.id) {
                continue;
            }
            const busStrip = trackStripsById.get(send.busId);
            if (!busStrip) {
                continue;
            }
            const sendGain = offlineCtx.createGain();
            sendGain.gain.value = Math.max(0, Math.min(1, send.level));
            const tapNode = send.preFader ? feederStrip.preFaderTap : feederStrip.outputNode;
            tapNode.connect(sendGain);
            connectOfflineRouteWithDelay({
                context: offlineCtx,
                source: sendGain,
                destination: busStrip.inputNode,
                delaySeconds: getSendRouteDelaySeconds(feeder.id, send.busId, offlineCtx.sampleRate, {
                    input: latency,
                }),
                sum,
            });
            if (!sendParams) {
                sendParams = new Map<string, AudioParam>();
            }
            sendParams.set(`send:${send.busId}`, sendGain.gain);
        }

        if (sendParams) {
            sendAutomationParamsByTrack.set(feeder.id, sendParams);
        }
    }

    return sendAutomationParamsByTrack;
}
