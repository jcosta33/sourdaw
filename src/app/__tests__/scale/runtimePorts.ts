import { configureAudioEngineRuntime } from '#/app/configureAudioEngineRuntime';
import { configureDeviceRuntimeSink } from '#/app/configureDeviceRuntimeSink';
import { configureOfflineRenderProjections } from '#/app/configureOfflineRenderProjections';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { initAudioBufferCacheAccess } from '#/app/initAudioBufferCacheAccess';
import { initInputMonitoringProjectAccess } from '#/app/initInputMonitoringProjectAccess';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { createEventBus } from '#/infra/events/createEventBus';
import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import { type TrackRemovedPayload, type TrackSelectionChangedPayload } from '#/modules/Arrangement/events';
import {
    adjustmentLayerStore,
    defaultTrackState,
    gainEnvelopeStore,
    markerStore,
    takeLaneStore,
} from '#/modules/Arrangement/stores';
import {
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    getPluginById,
    quantiseDeviceParameterValue,
    setArrangementEventBus,
    setTrackStoreState,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    engineParameterAdmissionRegistry,
    updateDeviceParam,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import { setAutomationParameterRangeResolver, setModulationDependencies } from '#/modules/Automation/useCases';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commandDeviceVersionsPort,
    commandProjectRevisionPort,
    commandTrackDefaultsPort,
    productionBriefAdmissionPort,
    registerProductionCommandHandlers,
    setActionHistoryMetadataPort,
    undoRecordingSettlementPort,
    undoReplayPreparationPort,
} from '#/modules/Command/useCases';
import {
    agentProjectInspectionPort,
    captureProjectMutationAuthorization,
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
    sessionUndoWitnessStampPort,
} from '#/modules/CrdtDocument/useCases';
import { defaultMidiStoreState } from '#/modules/MIDI/stores';
import { setMidiStoreState } from '#/modules/MIDI/useCases';
import { defaultProjectStoreState, projectStore } from '#/modules/Project/stores';
import { setSidechainRoutes } from '#/modules/Routing/useCases';
import {
    defaultTransportState,
    playheadClockRef,
    setGestureClockSource,
    tempoMapStore,
    transportStore,
} from '#/modules/Transport/stores';
import { setActiveYeastDevice, yeastStore } from '#/modules/Yeast/stores';
import {
    type ConfirmPayload,
    type NotifyPayload,
    type PromptPayload,
    setNotificationEventBus,
} from '#/utils/Notification/notificationEventBus';

type NotificationEvents = { 'ui.notify': NotifyPayload; 'ui.confirm': ConfirmPayload; 'ui.prompt': PromptPayload };
type ArrangementEvents = {
    'track.removed': TrackRemovedPayload;
    'track.selectionChanged': TrackSelectionChangedPayload;
};

export function resetScaleStores(projectId: string, name: string, tempoBpm: number): void {
    setTrackStoreState(defaultTrackState);
    transportStore.set({ ...defaultTransportState, tempo: tempoBpm, playheadPosition: 0 });
    tempoMapStore.set({ changes: [] });
    automationStore.set({ lanes: [] });
    modulationStore.set({ modulators: [] });
    takeLaneStore.set({ lanes: [] });
    gainEnvelopeStore.set({ envelopes: {} });
    markerStore.set({ markers: [], sections: [] });
    adjustmentLayerStore.set({ layers: [] });
    setSidechainRoutes([]);
    setMidiStoreState(defaultMidiStoreState);
    setActiveYeastDevice(null);
    yeastStore.set({ processors: [], uiLevel: 1 });
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        projectId,
        name,
        loading: false,
        initialized: true,
    });
}

export function bootScaleRuntimePorts(): void {
    setNotificationEventBus(createEventBus<NotificationEvents>());
    setArrangementEventBus(createEventBus<ArrangementEvents>());
    setActionHistoryMetadataPort({
        record: () => [],
        markReverted: () => ({ status: 'unavailable' }),
        clear: () => undefined,
    });
    productionBriefAdmissionPort.setGuard(() => ({ allowsCurrent: () => true }));
    productionBriefAdmissionPort.setSubscription(() => () => undefined);
    undoReplayPreparationPort.setProvider(() => null);
    undoRecordingSettlementPort.setProvider(() => undefined);
    commandProjectRevisionPort.setProvider(() => 'scale-project-revision');
    commandProjectRevisionPort.setLiveMatchIgnoringSaveWrites((expected) => expected === 'scale-project-revision');
    commandProjectRevisionPort.configureMutationAuthority({
        revisionProvider: captureProjectRevision,
        captureMutationAuthorization: captureProjectMutationAuthorization,
    });
    commandDeviceVersionsPort.setDeviceTypeResolver(({ deviceIds }) =>
        Object.fromEntries(deviceIds.map((deviceId) => [deviceId, 'scale-device']))
    );
    commandDeviceVersionsPort.setResolver(() => 'scale-device-version');
    commandTrackDefaultsPort.setTrackColorProvider(() => '#64748b');
    sessionUndoWitnessStampPort.setProvider(() => undefined);
    agentProjectInspectionPort.setProvider(() => ({
        audioGraphValid: true,
        projectInvariantsValid: true,
        targetFingerprints: {},
    }));
    setGestureClockSource({
        getAudioTimeSeconds: () => playheadClockRef.audioTimeSeconds,
        readNativeCursorBeats: () => null,
    });
    initInputMonitoringProjectAccess();
    setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain: () => undefined });
    configureAutomergeStoragePort(null);
    resetCrdtProjectAuthority('project-scale-measurement');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    initAudioBufferCacheAccess();
    registerDeviceEnginePorts();
    configureDeviceRuntimeSink();
    configureOfflineRenderProjections();
    configureAudioEngineRuntime();
    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
    setModulationDependencies({
        resolveAutomationValues: engineParameterAdmissionRegistry.resolveAutomation,
        updateDeviceParam,
        getPluginParamRange: (deviceType, paramId) => {
            const paramDef = getPluginById(deviceType)?.parameters.find((param) => param.id === paramId);
            if (!paramDef) {
                return null;
            }
            return {
                min: paramDef.minValue,
                max: paramDef.maxValue,
                defaultValue: paramDef.defaultValue,
                automatable: paramDef.automatable,
            };
        },
        quantiseValue: quantiseDeviceParameterValue,
    });
    clearUndoHistory();
    clearHandlerRegistry();
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
}

export async function teardownScaleRuntimePorts(): Promise<void> {
    clearHandlerRegistry();
    clearUndoHistory();
    configureAutomergeStoragePort(null);
    await clearRuntimeCachedAudioBuffers();
    removeCrdtDoc('root');
}
