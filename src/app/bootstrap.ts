// registerDependencies owns app singleton construction; bootstrap wires those
// instances into module-owned dependency ports before runtime subscribers start.
import { setRuntimeLogger } from '#/infra/logger/runtimeLogger';
import { flushDeferredStorageNotice } from '#/infra/store/storage/storageFullNotice';
import { externalClientManifestPort } from '#/modules/AgentAdapters/useCases';
import { MIDI_TRANSFORM_IMPLEMENTATIONS } from '#/modules/AiGeneration/useCases';
import {
    beginMixAnalysis,
    assertCanonicalLlmActionStrategies,
    completeMixAnalysis,
    getAgentCapabilityCatalog,
    failMixAnalysis,
    initDiscardedUndoTracking,
    initializeVoiceInputAvailability,
    recoverInterruptedAgentRuns,
    recoverRetainedSectionRenderEffects,
    setVoiceToggleEventBus,
} from '#/modules/AiRuntime/useCases';
import { resolveEligibleDeviceWriteTarget } from '#/modules/Arrangement/stores';
import {
    clampDeviceParameterValue,
    getAllTracks,
    getAutomationParameterRange,
    getDeviceParameterRange,
    getPluginById,
    getPlannedDisplayTrackState,
    getAutomationParameterUnavailableReason,
    persistDevicePatch,
    quantiseDeviceParameterValue,
    setTrackGain as setTrackGainArrangement,
    setTrackPan as setTrackPanArrangement,
    createMappedDeviceParameterGesture,
    initStalenessDetection,
    initTimelineViewReconciliation,
    setArrangementEventBus,
    hostedPluginProjectIdentity,
    setClipAudioAssetStager,
    setTimeOperationDependencies,
    setVcaRuntimeProjectionDependencies,
} from '#/modules/Arrangement/useCases';
import { setMixAnalysisDisplayLifecycle } from '#/modules/AudioAnalysis/useCases';
import {
    captureDeviceParameterRuntimeWriteAuthority,
    buildLevainZoneTables,
    updateDeviceParam,
    engineParameterAdmissionRegistry,
    updateDevicePatch,
    getAudioContext,
    getCompensationDelay,
    getPanLawValue,
    recordNativeChainReleases,
    setPanLawValue,
    startMainThreadLongTaskObservation,
    stopAllScheduled,
} from '#/modules/AudioEngine/useCases';
import { stageAudioBufferAsset } from '#/modules/AudioRendering/useCases';
import { modulationDisplayPort } from '#/modules/Automation/ports';
import {
    captureTouchAutomationRecordingAuthority,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
    isValidAutomationTimeStateRestorePlan,
    recordAutomationValue,
    setAutomationRecordingDependencies,
    setAutomationParameterRangeResolver,
    setModulationDependencies,
} from '#/modules/Automation/useCases';
import { initBacteriaModAssignmentsPersistence, initBacteriaSubscribers } from '#/modules/Bacteria/useCases';
import { initBrowserAi, initRaveModels } from '#/modules/BrowserAi/useCases';
import {
    configureCollaborationAssetOwner,
    configurePreJoinBackupPort,
    configureSharedProjectOpener,
} from '#/modules/Collaboration/ports';
import {
    canExecuteCommandBatch,
    canMutateBranchMetadata,
    configureDurableAssetCommitProof,
    getAssetTransfer,
    leaveSessionForProjectSwitch,
} from '#/modules/Collaboration/useCases';
import { registerMidiTransforms } from '#/modules/Command/stores';
import {
    commandBatchPreflightPort,
    commandBatchPreviewPort,
    configureCommandBatchIdempotency,
    executeUserAppAction,
    getExecutableAppActionGroundingCatalog,
    registerProductionCommandHandlers,
    commandProjectDivergencePort,
    getVersionedCommandBatchCommitDisposition,
    commandRuntimeRepairPort,
    setCommandEventBus,
    syncActionReplayMetadata,
    resetActionReplayAuthority,
} from '#/modules/Command/useCases';
import { createMappedDeviceParameterCoordinator, setMidiLearnDependencies } from '#/modules/ControlSurface/useCases';
import {
    captureProjectRootIdentity,
    initBranchState,
    inspectAgentProjectDivergence,
    createCommandPreviewWorkspace,
    createCommandRecoveryWorkspace,
    subscribeToActiveRootInstallations,
    subscribeToPublishedActionHistory,
    registerCrdtStorageRuntime,
} from '#/modules/CrdtDocument/useCases';
import { setCrumbsEventBus } from '#/modules/Crumbs/stores';
import { initCrumbsDeviceStatePersistence, syncCrumbsNativeInstances } from '#/modules/Crumbs/useCases';
import { initElasticEditorSelectionFollow } from '#/modules/ElasticAudio/useCases';
import { findFermenterDevice, setFermenterMappedParam, setFermenterDependencies } from '#/modules/Fermenter/useCases';
import { initGrandBouleDocumentReconciliation } from '#/modules/GrandBoule/useCases';
import { initGrinderSubscribers } from '#/modules/Grinder/useCases';
import { configureLevainZoneTableBuilder } from '#/modules/Levain/ports';
import {
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
    isValidMidiTimeStateRestorePlan,
    setWebMidiRealtimeProcessor,
    setWebMidiRuntimeEventBus,
} from '#/modules/MIDI/useCases';
import { registerReleasedStripReportSink } from '#/modules/PluginHost/useCases';
import { getSettledProjectId, projectStore } from '#/modules/Project/stores';
import {
    agentCapabilityDiscoveryPort,
    createProjectBackup,
    getDurableProjectOwnerId,
    initGrooveTemplateDirtyTracking,
    initMissingMediaTracking,
    initPluginStateDirtyTracking,
    initProjectDirtyTracking,
    openProjectBackupAsCopy,
    openSharedProject,
    releaseProjectBackupPin,
    setProjectIdentityTransitionDependencies,
} from '#/modules/Project/useCases';
import { loopStationProjectRevisionStore } from '#/modules/SessionLauncher/stores';
import { resetLoopStationForProject, stopLoopsForRemovedTrack } from '#/modules/SessionLauncher/useCases';
import { setlistProjectRevisionStore } from '#/modules/Setlist/stores';
import { setSetlistEventBus } from '#/modules/Setlist/useCases';
import {
    initToasterKitPersistence,
    initToasterSubscribers,
    setToasterGrooveAssignmentExecutor,
} from '#/modules/Toaster/useCases';
import {
    getTransportState,
    initRecoverableRecordingTracking,
    prepareTimelineMapTimeOperation,
    prepareTimelineMapStateRestore,
    isValidTimelineMapStateRestorePlan,
    setStopPlaybackCallback,
    reconcileVcaRuntimeGain,
    stopPlayback,
    repairRuntimeGraphFromProject,
    forgetHeldSynthVoices,
} from '#/modules/Transport/useCases';
import { setWorkspaceEventBus } from '#/modules/WorkspaceShell/useCases';
import { setYeastEventBus } from '#/modules/Yeast/stores';
import { configureYeastRuntime, processRealtimeMidiInput } from '#/modules/Yeast/useCases';
import { normalizePanLawDb } from '#/utils/audioLevelLaw';
import { logCapabilities } from '#/utils/capabilities';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { captureCommandBatchPreflightState } from './captureCommandBatchPreflightState';
import { composeGrandBoule } from './composeGrandBoule';
import { configureAudioEngineRuntime } from './configureAudioEngineRuntime';
import { configureDeviceRuntimeSink } from './configureDeviceRuntimeSink';
import { configureOfflineRenderProjections } from './configureOfflineRenderProjections';
import { configureProjectOriginalMediaPort } from './configureProjectOriginalMediaPort';
import { getAgentProtocolManifest } from './getAgentProtocolManifest';
import { getProductionCommandHandlerMaps } from './getProductionCommandHandlerMaps';
import { initAudioBufferCacheAccess } from './initAudioBufferCacheAccess';
import { initCrumbsModePush } from './initCrumbsModePush';
import { initDeviceStateReconciliation } from './initDeviceStateReconciliation';
import { initHostedPluginTouchRecording } from './initHostedPluginTouchRecording';
import { initInputMonitoringProjectAccess } from './initInputMonitoringProjectAccess';
import { initLevainDeviceStateProjectAccess } from './initLevainDeviceStateProjectAccess';
import { initYeastRackReachability } from './initYeastRackReachability';
import { installPageLifecycleHandlers } from './installPageLifecycleHandlers';
import { registerCommandPorts } from './registerCommandPorts';
import { registerCompoundModulationRestore } from './registerCompoundModulationRestore';
import { eventBus, logger } from './registerDependencies';
import { registerDeviceEnginePorts } from './registerDeviceEnginePorts';
import { registerDeviceStatePorts } from './registerDeviceStatePorts';
import { registerKernelPorts } from './registerKernelPorts';
import { registerLiveMidiInputPorts } from './registerLiveMidiInputPorts';
import { registerProjectLifecycle } from './registerProjectLifecycle';
import { registerProjectSlotProjections } from './registerProjectSlotProjections';
import { registerSupportingServicePorts } from './registerSupportingServicePorts';

function formatPreJoinBackupSkipReason(
    reason: 'load-failed' | 'no-project' | 'loading' | 'recording' | 'unchanged' | 'superseded'
): string {
    switch (reason) {
        case 'recording':
            return 'recording was in progress';
        case 'loading':
            return 'the project was still loading';
        case 'no-project':
            return 'no project was open';
        case 'load-failed':
            return 'the project failed to load';
        case 'superseded':
            return 'the project changed while saving the snapshot';
        case 'unchanged':
            return 'no previous snapshot could be reused';
    }
}

function registerCorePorts(): void {
    // First, and before anything can read a branch id. Recovering the pre-session
    // branch state used to be a side effect of evaluating `branchStore.ts`, where a
    // refused `localStorage` write threw during module evaluation and stopped the
    // app booting outright — no app-level catch runs that early. It is an explicit
    // step of the composition root now, so a failure is reported and survivable.
    // See #1557.
    initBranchState();

    registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    registerProjectLifecycle();
    hostedPluginProjectIdentity.setProvider(getSettledProjectId);
    registerDeviceEnginePorts();
    registerSupportingServicePorts();
    registerKernelPorts();
    registerLiveMidiInputPorts();
    configureCommandBatchIdempotency({ canExecute: canExecuteCommandBatch });
    registerCommandPorts();
    configureAudioEngineRuntime();
    commandBatchPreflightPort.setProvider(captureCommandBatchPreflightState);
    // AiRuntime publishes the capability catalog and imports Project, so capability
    // discovery reaches it through the port the composition root registers.
    agentCapabilityDiscoveryPort.setProvider(() => getAgentCapabilityCatalog(getAgentProtocolManifest()));
    // The same manifest, so an external client is offered the operations this
    // build actually publishes and hears the rest as deferred.
    externalClientManifestPort.setProvider(getAgentProtocolManifest);
    commandProjectDivergencePort.setProvider(inspectAgentProjectDivergence);
    commandBatchPreviewPort.setProvider(createCommandPreviewWorkspace);
    commandBatchPreviewPort.setRecoveryProvider(createCommandRecoveryWorkspace);
    commandRuntimeRepairPort.setProvider(repairRuntimeGraphFromProject);
    subscribeToPublishedActionHistory({
        onHistory: syncActionReplayMetadata,
        onRootReplaced: resetActionReplayAuthority,
    });
    setRuntimeLogger(logger);
    configureCollaborationAssetOwner({
        captureOwnerId: getDurableProjectOwnerId,
    });
    configureDurableAssetCommitProof({
        getDisposition: getVersionedCommandBatchCommitDisposition,
    });
    configureSharedProjectOpener({ openSharedProject });
    configurePreJoinBackupPort({
        capturePreJoinBackup: async () => {
            const result = await createProjectBackup({
                reuseIfUnchanged: true,
                pinFromAutoPrune: true,
                notifyOnFailure: false,
            });
            if (result.status === 'created') {
                return {
                    status: 'captured',
                    backupId: result.backup.backupId,
                    capturedAt: result.backup.createdAt,
                };
            }
            if (result.status === 'failed') {
                return { status: 'unavailable', reason: result.message };
            }
            return { status: 'unavailable', reason: formatPreJoinBackupSkipReason(result.reason) };
        },
        openPreJoinBackupAsCopy: ({ backupId, copyLabel }) => openProjectBackupAsCopy(backupId, { copyLabel }),
        releasePreJoinBackupPin: (backupId) => {
            releaseProjectBackupPin(backupId);
        },
    });
}

function recoverInterruptedAgentWork(): void {
    void recoverInterruptedAgentRuns()
        .then(() => recoverRetainedSectionRenderEffects())
        .catch((error: unknown) => {
            logger.error(new Error('Interrupted AI runs could not be recovered during startup', { cause: error }));
        });
}

function wireModuleEventBuses(): void {
    setVcaRuntimeProjectionDependencies({ reconcileVcaRuntimeGain });
    registerDeviceStatePorts();
    setToasterGrooveAssignmentExecutor({ execute: executeUserAppAction });
    setArrangementEventBus(eventBus);
    setWorkspaceEventBus(eventBus);
    // Timeline drops of cached samples and generated AI renders must register
    // shareable bytes for their clips (#3759). The WAV encoder lives behind
    // AudioRendering's barrel, which Arrangement cannot import without a module
    // cycle, so the composition root supplies the stager.
    setClipAudioAssetStager(stageAudioBufferAsset);
    // An unload changes native strip state with no batch of its own to report it,
    // so PluginHost forwards the strips its own release touched here, the one
    // place that may cross from PluginHost's contract into AudioEngine's.
    // The queued write returns a promise the sink contract does not carry; ordering is
    // the queue's job, not the caller's, so the registration discards it explicitly.
    registerReleasedStripReportSink((reports) => {
        void recordNativeChainReleases(reports);
    });
    setCommandEventBus(eventBus);
    setSetlistEventBus(eventBus);
    setVoiceToggleEventBus(eventBus);
    void initializeVoiceInputAvailability();
    setMixAnalysisDisplayLifecycle({
        begin: beginMixAnalysis,
        complete: completeMixAnalysis,
        fail: failMixAnalysis,
    });
    setYeastEventBus(eventBus);
    setCrumbsEventBus(eventBus);
    configureYeastRuntime({
        panicOutputNotes: () => {
            stopAllScheduled();
            forgetHeldSynthVoices();
        },
    });
    configureLevainZoneTableBuilder(buildLevainZoneTables);
}

function wireMidiAndNotificationBuses(): void {
    setWebMidiRuntimeEventBus({ eventBus });
    setNotificationEventBus(eventBus);
    // Storage adapters cannot resolve `notifyUser` before this line: `inject`
    // caches the closure it builds on first call, and an unregistered token
    // resolves to the abstract class rather than throwing — so one pre-bootstrap
    // call would cache a bus with no `emit` and break every `notifyUser` site for
    // the life of the page. A store's constructor seed is exactly such a caller on
    // a sealed origin. Anything they had to hold is delivered here. See #1557.
    flushDeferredStorageNotice();
}

function configureProjectTimeAndIdentity(): void {
    setTimeOperationDependencies({
        savedRestorePlanValidators: {
            automation: isValidAutomationTimeStateRestorePlan,
            midi: isValidMidiTimeStateRestorePlan,
            timelineMap: isValidTimelineMapStateRestorePlan,
        },
        prepareAutomationTimeOperation,
        prepareAutomationTimeStateRestore,
        prepareMidiGlobalTimeTransaction,
        prepareMidiTimeStateRestore,
        prepareTimelineMapTimeOperation,
        prepareTimelineMapStateRestore,
    });
    configureProjectOriginalMediaPort();
    setProjectIdentityTransitionDependencies({
        leaveCollaborationSession: leaveSessionForProjectSwitch,
        resumeDurableAssetOwnerHandoffsAfterProjectLoad: async (authority) => {
            const isCurrentOwner = () =>
                !authority.signal.aborted && authority.isCurrent() && getDurableProjectOwnerId() === authority.ownerId;
            if (!isCurrentOwner()) {
                return;
            }
            const assetTransfer = getAssetTransfer();
            if (!assetTransfer) {
                throw new Error('Durable asset owner recovery is unavailable after project load');
            }
            if (!isCurrentOwner()) {
                return;
            }
            await assetTransfer.resumeDurableOwnerRebindsAfterProjectLoad({
                ownerId: authority.ownerId,
                isCurrent: isCurrentOwner,
                signal: authority.signal,
            });
        },
    });
}

function resolveDeviceParameterRangeForMidiLearn(input: {
    deviceId: string;
    paramId: string;
    trackId?: string;
}): { min: number; max: number; scaleMode: 'linear' | 'log' } | null {
    const range = getDeviceParameterRange(input);
    if (!range) {
        return null;
    }
    return { min: range.min, max: range.max, scaleMode: range.scaling };
}

function resolveFermenterParameterRangeForMidiLearn(
    paramId: string
): { min: number; max: number; scaleMode: 'linear' | 'log' } | null {
    const paramDef = getPluginById('fermenter')?.parameters.find((param) => param.id === paramId);
    if (
        !paramDef ||
        !Number.isFinite(paramDef.minValue) ||
        !Number.isFinite(paramDef.maxValue) ||
        paramDef.maxValue <= paramDef.minValue
    ) {
        return null;
    }
    return {
        min: paramDef.minValue,
        max: paramDef.maxValue,
        scaleMode: paramDef.scaling === 'log' ? 'log' : 'linear',
    };
}

function configureDeviceControlDependencies(): void {
    setFermenterDependencies({
        clampDeviceParameterValue,
        getAllTracks,
        persistDevicePatch,
        resolveEligibleDeviceWriteTarget,
        updateDeviceParam,
        updateDevicePatch,
    });

    setStopPlaybackCallback(() => {
        stopPlayback().catch((error: unknown) => {
            logger.error(new Error('Scheduler stop request failed', { cause: error }));
        });
    });

    setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);

    setAutomationRecordingDependencies({
        getAudioContext,
        getCompensationDelay,
    });

    registerCompoundModulationRestore();

    modulationDisplayPort.configure({
        getPlannedDisplayTrackState,
        getParameterName: (deviceType, parameterId) =>
            getPluginById(deviceType)?.parameters.find((parameter) => parameter.id === parameterId)?.name,
    });
    setModulationDependencies({
        resolveAutomationValues: engineParameterAdmissionRegistry.resolveAutomation,
        updateDeviceParam,
        getPluginParamRange: (deviceType, paramId) => {
            const descriptor = getPluginById(deviceType);
            const paramDef = descriptor?.parameters.find((param) => param.id === paramId);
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

    const beginMappedDeviceParameterGesture = createMappedDeviceParameterGesture({
        captureRuntimeAuthority: captureDeviceParameterRuntimeWriteAuthority,
        captureRecordingAuthority: captureTouchAutomationRecordingAuthority,
    });
    const mappedDeviceParameter = createMappedDeviceParameterCoordinator(beginMappedDeviceParameterGesture);
    setMidiLearnDependencies({
        setTrackGainArrangement,
        setTrackPanArrangement,
        setDeviceParameter: mappedDeviceParameter,
        setFermenterMappedParam,
        findFermenterDevice,
        recordAutomationValue,
        getTransportIsPlaying: () => getTransportState()?.isPlaying ?? false,
        getTransportPlayheadPosition: () => getTransportState()?.playheadPosition ?? 0,
        getAllTracks,
        resolveDeviceParameterRange: resolveDeviceParameterRangeForMidiLearn,
        resolveFermenterParameterRange: resolveFermenterParameterRangeForMidiLearn,
    });
}

function registerCommandHandlers(): void {
    assertCanonicalLlmActionStrategies(getExecutableAppActionGroundingCatalog());
    registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata }), {
        deferSessionRestore: true,
    });
    registerMidiTransforms(MIDI_TRANSFORM_IMPLEMENTATIONS);
}

function startDeviceStateSubscribers(): void {
    initToasterSubscribers({ eventBus, logger });
    // Registered after the lifecycle subscriber so a device's first appearance is
    // already carrying the kit read back from the document by the time this observes it.
    initToasterKitPersistence();
    // Levain observes committed device membership for pending identity changes.
    // The document reconciliation below refreshes loaded devices from project state.
    initLevainDeviceStateProjectAccess();
    initBacteriaSubscribers({ eventBus, logger });
    // Same shape and the same reason, subscriber first so the device's first
    // appearance already carries the routing table read back from the document:
    // `modAssignments` is a routing table, not a number `parameterValues` can hold.
    initBacteriaModAssignmentsPersistence();
    initGrinderSubscribers({ eventBus, logger });
    composeGrandBoule({ eventBus, logger });
    // Beside the load subscriber it mirrors: a peer's device-state commit, an undo,
    // or a bulk load rewrites the document without re-running any app action, so the
    // per-device store needs this document-origin trigger to stay out of the
    // stale-mirror window #4894 describes.
    initGrandBouleDocumentReconciliation();
    initCrumbsDeviceStatePersistence();
    // The same document-origin trigger the Grand Boule sweep uses, one home over:
    // a peer's Toaster kit, Levain instrument or Crumbs sample/mode commit, an
    // undo, or a bulk load rewrites the document without re-running any app
    // action, so a loaded device would keep its stale deviceState until reload
    // and its next local edit would commit that stale store over the peer's
    // change (#4764). Registered after the persistence subscribers so a device's
    // first appearance is already carrying what the document held.
    initDeviceStateReconciliation();
    // The strip half of every Crumbs mode change, panel and peer alike (#4764).
    // Registered after the persistence subscribers so a device's first appearance
    // is already carrying what the document held; the route's history and its
    // barrel-cycle home live on `initCrumbsModePush`.
    initCrumbsModePush(eventBus);
    // The native Crumbs instance follows the device's presence on the project, not
    // the panel's mount: the mapper splices a Crumbs device onto its strip by the
    // instance the engine holds, so a sampler whose window is shut would otherwise
    // leave its strip with no native body. Registered after the persistence
    // subscriber so a device's first appearance already carries the saved sample
    // this restores.
    syncCrumbsNativeInstances();
}

function startProjectObservers(): void {
    eventBus.on('track.removed', stopLoopsForRemovedTrack);
    let loopStationRoot = captureProjectRootIdentity();
    subscribeToActiveRootInstallations(() => {
        const installedRoot = captureProjectRootIdentity();
        if (installedRoot !== loopStationRoot) {
            loopStationRoot = installedRoot;
            resetLoopStationForProject();
        }
    });
    projectStore.subscribe((state) => {
        const nextPanLawDb = normalizePanLawDb(state?.panLawDb);
        if (nextPanLawDb !== getPanLawValue()) {
            setPanLawValue(nextPanLawDb);
        }
    });
    initStalenessDetection();
    initTimelineViewReconciliation();
    initElasticEditorSelectionFollow();
    initYeastRackReachability();
    initDiscardedUndoTracking();

    // Registered for the life of the process, so deadline-evidence reading has
    // main-thread long-task coverage from startup regardless of what is mounted.
    startMainThreadLongTaskObservation();
    initProjectDirtyTracking(loopStationProjectRevisionStore.subscribe, setlistProjectRevisionStore.subscribe);
    initMissingMediaTracking();
    initRecoverableRecordingTracking();
    initGrooveTemplateDirtyTracking();
    // Edits made inside a hosted plugin's own editor never pass through this app,
    // so no store changes and neither subscription above sees them.
    initPluginStateDirtyTracking();
}

function startBrowserAiProbes(): void {
    // Initialize browser AI module asynchronously — non-blocking, non-fatal.
    // Detects WebGPU capability and populates model registry from OPFS cache.
    initBrowserAi().catch((error: unknown) => {
        logger.warn(`Browser AI initialization failed (non-fatal): ${String(error)}`);
    });

    // Probe OPFS for RAVE model weights. Registers only what is actually there, so
    // the RAVE command-palette entries stay withheld until a model exists.
    initRaveModels().catch((error: unknown) => {
        logger.warn(`RAVE model presence probe failed (non-fatal): ${String(error)}`);
    });
}

/**
 * The composition root's one entry. `main.tsx` calls it once, when this
 * module's import resolves; importing the module fills nothing. Ports are
 * filled before the command handlers that read them are registered, and the
 * handlers before the subscribers that dispatch through them.
 */
export function bootstrapApplication(): void {
    logCapabilities();
    registerCorePorts();
    recoverInterruptedAgentWork();
    configureOfflineRenderProjections();
    wireModuleEventBuses();
    const disposeWebMidiRealtimeProcessor = setWebMidiRealtimeProcessor({ processor: processRealtimeMidiInput });
    wireMidiAndNotificationBuses();
    configureProjectTimeAndIdentity();
    initAudioBufferCacheAccess();
    initInputMonitoringProjectAccess();
    const disposePageLifecycleHandlers = installPageLifecycleHandlers({
        disposeWebMidiRealtimeProcessor,
        reattachWebMidiRealtimeProcessor: () => setWebMidiRealtimeProcessor({ processor: processRealtimeMidiInput }),
        logger,
    });
    import.meta.hot?.dispose(disposePageLifecycleHandlers);
    configureDeviceControlDependencies();
    initHostedPluginTouchRecording();
    configureDeviceRuntimeSink();
    registerCommandHandlers();
    startDeviceStateSubscribers();
    startProjectObservers();
    startBrowserAiProbes();
}
