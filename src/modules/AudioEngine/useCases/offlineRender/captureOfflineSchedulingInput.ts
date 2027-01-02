import { gainEnvelopeStore, takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { automationStore } from '#/modules/Automation/stores';
import { sidechainStore } from '#/modules/Routing/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import { offlineDeviceParameterLawState } from '../../repositories/offlineScheduler/offlineDeviceParameterLawState';
import { type LatencyCompensationInput } from '../latencyCompensation/compensation/LatencyCompensationInput';

import { captureOfflineAudioBuffers } from './captureOfflineAudioBuffers';
import { captureOfflineRenderRuntimeInput } from './captureOfflineRenderRuntimeInput';
import { offlineRenderCapturePorts } from './offlineRenderCapturePorts';
import { type OfflineRenderProjectSource, type OfflineRenderRuntimeSource } from './OfflineRenderSource';
import { type SavedOfflineDetectorRoute } from './resolveSavedOfflineDetectorRoute';

type CapturedOfflineSchedulingInput = {
    buffers: ReturnType<typeof captureOfflineAudioBuffers>;
    latency: LatencyCompensationInput;
    savedDetectorRoute?: SavedOfflineDetectorRoute | null;
    takeLanes: OfflineRenderProjectSource['takeLanes'];
    gainEnvelopes: OfflineRenderProjectSource['gainEnvelopes'];
    automationLanes: OfflineRenderProjectSource['automationLanes'];
    scheduleGrainMs: number;
    deviceParameterLaw: {
        isAutomatable: typeof offlineDeviceParameterLawState.isAutomatable;
        clampValue: typeof offlineDeviceParameterLawState.clampValue;
        quantiseValue: typeof offlineDeviceParameterLawState.quantiseValue;
        acceptsExternalPluginParameter: typeof offlineDeviceParameterLawState.acceptsExternalPluginParameter;
        clampExternalPluginValue: typeof offlineDeviceParameterLawState.clampExternalPluginValue;
    };
};

function captureSavedDetectorRoute(project?: OfflineRenderProjectSource): SavedOfflineDetectorRoute | null {
    if (project !== undefined) {
        return structuredClone(project.clapDetectorRoute ?? project.vst3DetectorRoute ?? null);
    }
    const sidechain = sidechainStore.value;
    return structuredClone(sidechain?.clapDetectorRoute ?? sidechain?.vst3DetectorRoute ?? null);
}

function captureDeviceParameterLaw(
    project: OfflineRenderProjectSource | undefined,
    runtime: OfflineRenderRuntimeSource
): CapturedOfflineSchedulingInput['deviceParameterLaw'] {
    const law = {
        isAutomatable: offlineDeviceParameterLawState.isAutomatable,
        clampValue: offlineDeviceParameterLawState.clampValue,
        quantiseValue: offlineDeviceParameterLawState.quantiseValue,
        acceptsExternalPluginParameter: offlineDeviceParameterLawState.acceptsExternalPluginParameter,
        clampExternalPluginValue: offlineDeviceParameterLawState.clampExternalPluginValue,
    };
    if (offlineRenderCapturePorts.captureExternalPluginLaw) {
        Object.assign(law, offlineRenderCapturePorts.captureExternalPluginLaw(runtime.externalPluginParameters));
    } else if (project !== undefined) {
        law.acceptsExternalPluginParameter = null;
        law.clampExternalPluginValue = null;
    }
    return law;
}

/** PCM belongs to the request: cache eviction and in-place edits cannot alter a pending render. */
export function captureOfflineSchedulingInput(
    tracks: readonly Track[],
    project?: OfflineRenderProjectSource,
    runtime: OfflineRenderRuntimeSource = captureOfflineRenderRuntimeInput(tracks)
): CapturedOfflineSchedulingInput {
    const buffers = captureOfflineAudioBuffers(tracks, runtime.buffers);
    const routes = structuredClone(project ? project.sidechainRoutes : (sidechainStore.value?.routes ?? []));
    const latency: LatencyCompensationInput = {
        tracks,
        routes,
        deviceLatencyMs: new Map(runtime.deviceLatencyMs),
    };
    const transport = project ? project.transport : transportStore.value;
    const rawTakeLanes = project ? project.takeLanes : takeLaneStore.value;
    const rawGainEnvelopes = project ? project.gainEnvelopes : (gainEnvelopeStore.value?.envelopes ?? {});
    const rawAutomationLanes = project ? project.automationLanes : (automationStore.value?.lanes ?? []);
    return {
        buffers,
        latency,
        savedDetectorRoute: captureSavedDetectorRoute(project),
        takeLanes: structuredClone(rawTakeLanes),
        gainEnvelopes: structuredClone(rawGainEnvelopes),
        automationLanes: structuredClone(rawAutomationLanes),
        scheduleGrainMs: transport?.scheduleGrainMs ?? defaultTransportState.scheduleGrainMs,
        deviceParameterLaw: captureDeviceParameterLaw(project, runtime),
    };
}
