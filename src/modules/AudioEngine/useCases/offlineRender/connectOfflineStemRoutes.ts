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

type FeederRouteContext = {
    offlineCtx: OfflineAudioContext;
    trackStripsById: ReadonlyMap<string, OfflineTrackStrip>;
    busTrackIds: ReadonlySet<string>;
    groupedPadIds?: ReadonlySet<string>;
    latency: LatencyCompensationInput;
    sum: ReturnType<typeof offlineDeterministicSum>;
};

function connectFeederOutput(feeder: StemRouteTrack, feederStrip: OfflineTrackStrip, ctx: FeederRouteContext): void {
    if (ctx.groupedPadIds?.has(feeder.id) || !feeder.outputId || feeder.outputId === feeder.id) {
        return;
    }
    const targetStrip = ctx.trackStripsById.get(feeder.outputId);
    if (!targetStrip) {
        return;
    }
    connectOfflineRouteWithDelay({
        context: ctx.offlineCtx,
        source: feederStrip.outputNode,
        destination: targetStrip.inputNode,
        delaySeconds: getOutputRouteDelaySeconds(feeder.id, ctx.offlineCtx.sampleRate, { input: ctx.latency }),
        sum: ctx.sum,
    });
}

function connectFeederSends(
    feeder: StemRouteTrack,
    feederStrip: OfflineTrackStrip,
    ctx: FeederRouteContext
): ReadonlyMap<string, AudioParam> | undefined {
    const sends = feeder.sends;
    if (!sends || sends.length === 0) {
        return undefined;
    }
    let sendParams: Map<string, AudioParam> | undefined;
    for (const send of sends) {
        if (!ctx.busTrackIds.has(send.busId) || send.busId === feeder.id) {
            continue;
        }
        const busStrip = ctx.trackStripsById.get(send.busId);
        if (!busStrip) {
            continue;
        }
        const sendGain = ctx.offlineCtx.createGain();
        sendGain.gain.value = Math.max(0, Math.min(1, send.level));
        const tapNode = send.preFader ? feederStrip.preFaderTap : feederStrip.outputNode;
        tapNode.connect(sendGain);
        connectOfflineRouteWithDelay({
            context: ctx.offlineCtx,
            source: sendGain,
            destination: busStrip.inputNode,
            delaySeconds: getSendRouteDelaySeconds(feeder.id, send.busId, ctx.offlineCtx.sampleRate, {
                input: ctx.latency,
            }),
            sum: ctx.sum,
        });
        if (!sendParams) {
            sendParams = new Map<string, AudioParam>();
        }
        sendParams.set(`send:${send.busId}`, sendGain.gain);
    }
    return sendParams;
}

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
    const ctx: FeederRouteContext = {
        offlineCtx,
        trackStripsById,
        busTrackIds,
        groupedPadIds,
        latency,
        sum: providedSum ?? offlineDeterministicSum(offlineCtx),
    };
    const sendAutomationParamsByTrack = new Map<string, ReadonlyMap<string, AudioParam>>();

    for (const feeder of auxiliaryTracks) {
        const feederStrip = trackStripsById.get(feeder.id);
        if (!feederStrip) {
            continue;
        }
        connectFeederOutput(feeder, feederStrip, ctx);
        const sendParams = connectFeederSends(feeder, feederStrip, ctx);
        if (sendParams) {
            sendAutomationParamsByTrack.set(feeder.id, sendParams);
        }
    }

    return sendAutomationParamsByTrack;
}
