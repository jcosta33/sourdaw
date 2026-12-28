import { type AdjustmentLayer, type Track } from '#/modules/Arrangement/stores';

import { createOfflineAdjustmentBusChain, type OfflineAdjustmentBus } from './createOfflineAdjustmentBusChain';
import { resolveTrackAdjustmentComposition } from './offlineAdjustmentLayers';
import { type TargetMixerDisposition } from './projectStripTrack';

type PlanSubgraphAdjustmentBusesInput = Readonly<{
    layers: readonly AdjustmentLayer[];
    renderTracks: readonly Track[];
    targetTrackId: string;
    targetMixer: TargetMixerDisposition;
    includeAutomation: boolean;
    spanStartBeat: number;
    spanEndBeat: number;
    allTrackIds: readonly string[];
    offlineCtx: OfflineAudioContext;
    onWarning?: (message: string) => void;
}>;

function trackReceivesSubgraphAdjustmentLayers(
    trackId: string,
    targetTrackId: string,
    targetMixer: TargetMixerDisposition,
    includeAutomation: boolean
): boolean {
    return !(trackId === targetTrackId && (targetMixer === 'keepLive' || !includeAutomation));
}

type CompositionByTrackId = ReturnType<typeof buildCompositionsByTrackId>;

function buildCompositionsByTrackId(input: PlanSubgraphAdjustmentBusesInput) {
    return new Map(
        input.renderTracks.map((track) => [
            track.id,
            resolveTrackAdjustmentComposition({
                layers: input.layers,
                trackId: track.id,
                allTrackIds: input.allTrackIds,
                spanStartBeat: input.spanStartBeat,
                spanEndBeat: input.spanEndBeat,
            }),
        ])
    );
}

function warnMovingDspSkipped(input: PlanSubgraphAdjustmentBusesInput, state: { warned: boolean }): void {
    if (state.warned) {
        return;
    }
    state.warned = true;
    input.onWarning?.(
        'A DSP adjustment layer that fades across this bounce is skipped; only steady layers render offline.'
    );
}

/**
 * One snapshot of the adjustment-layer stack's per-track compositions and DSP bus
 * chains over the subgraph span. Both `keepLive` and `!includeAutomation` leave
 * the target's strip live on replay, so its layers are not baked into the print.
 */
export function planSubgraphAdjustmentBuses(input: PlanSubgraphAdjustmentBusesInput) {
    const compositionsByTrackId: CompositionByTrackId = buildCompositionsByTrackId(input);
    function trackReceivesAdjustmentLayers(trackId: string): boolean {
        return trackReceivesSubgraphAdjustmentLayers(
            trackId,
            input.targetTrackId,
            input.targetMixer,
            input.includeAutomation
        );
    }
    const adjustmentBusesByTrackId = new Map<string, OfflineAdjustmentBus[]>();
    const warnState = { warned: false };
    for (const track of input.renderTracks) {
        const composition = compositionsByTrackId.get(track.id);
        if (!composition || composition.dsp.length === 0 || !trackReceivesAdjustmentLayers(track.id)) {
            continue;
        }
        // A steady layer renders through its own bus chain; a moving blend is skipped, loudly.
        const steadyDsp = composition.dsp.filter((layer) => layer.constant);
        if (steadyDsp.length !== composition.dsp.length) {
            warnMovingDspSkipped(input, warnState);
        }
        if (steadyDsp.length === 0) {
            continue;
        }
        adjustmentBusesByTrackId.set(
            track.id,
            createOfflineAdjustmentBusChain({ context: input.offlineCtx, layers: steadyDsp })
        );
    }
    return { compositionsByTrackId, adjustmentBusesByTrackId, trackReceivesAdjustmentLayers };
}
