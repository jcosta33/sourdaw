import { readLastObservationSequence } from '#/infra/ordering/observationSequence';
import { refreshSidechainAlignment, scheduleAdjustmentLayers } from '#/modules/AudioEngine/useCases';
import { applyModulation, applyModulationToEngine } from '#/modules/Automation/useCases';

import {
    appliedAutomationBases,
    appliedAutomationWriteSequences,
    reassertedModulationLeaves,
} from '../scheduling/applyAutomation/appliedAutomationBases';
import { applyAutomation } from '../scheduling/applyAutomation/applyAutomation';
import { applyVcaGains } from '../scheduling/applyAutomation/applyVcaGains';
import { deviceReadBeatByTrack } from '../scheduling/applyAutomation/deviceReadBeatByTrack';

export function applyTickAutomationAndModulation(publishedBeat: number, discontinuityEpoch: number): void {
    // applyAutomation runs first and returns the tracks whose fader gain it
    // composed (VCA multiplier folded in); applyVcaGains then drives only the
    // VCA-member tracks it did NOT write, so the two never race the fader.
    // These appliers drive what is audible, so they follow the published
    // clock — the dying pass on a seam tick and while the seam is still
    // pending — not the scheduler's negative-phase integration.
    const beforeAutomation = readLastObservationSequence();
    const gainAutomatedTrackIds = applyAutomation(publishedBeat);
    applyVcaGains(gainAutomatedTrackIds);
    // FX-5 — same per-tick recompute discipline applyAutomation uses for its
    // compensation: a latency change anywhere (native plugin push, device
    // added/removed/bypassed) moves the sidechain key alignment within one
    // grain instead of holding a stale value for the rest of the session.
    refreshSidechainAlignment();
    applyModulation(publishedBeat);
    // Hand modulation the values applyAutomation just applied, so a
    // param both automated and modulated combines onto the value the engine
    // actually holds rather than a separately recomputed raw curve value.
    // deviceReadBeatByTrack keeps indexAutomatedBases's clip gate and curve
    // read on the same compensated clock applyAutomation used for its own
    // device-family lanes this tick (#4684).
    applyModulationToEngine(publishedBeat, discontinuityEpoch, appliedAutomationBases, {
        deviceReadBeats: deviceReadBeatByTrack,
        didWriteAutomation: (deviceId, parameterId) =>
            (appliedAutomationWriteSequences.get(deviceId)?.get(parameterId) ?? 0) > beforeAutomation &&
            !reassertedModulationLeaves.get(deviceId)?.has(parameterId),
    });
    scheduleAdjustmentLayers(publishedBeat);
}
