import { type ReactElement } from 'react';

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { setTrackGain as engineSetTrackGain, setTrackPan as engineSetTrackPan } from '#/modules/AudioEngine/useCases';
import { automationStore } from '#/modules/Automation/stores';
import {
    isRecordingAutomation,
    setAutomationRecordingDependencies,
    stopAutomationRecording,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    getUndoRedoHandlers,
    redo,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { defaultTransportState, setGestureClockSource, transportStore } from '#/modules/Transport/stores';
import { defaultWorkspaceState, workspaceStore } from '#/modules/WorkspaceShell/stores';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { useTracks } from '../../../hooks/useTracks';
import { ExpandedChannelStrip } from '../ExpandedChannelStrip';

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('#/utils/UI/useContextMenuDismiss', () => ({ useContextMenuDismiss: vi.fn() }));
vi.mock('#/modules/Metering/presentations/views', () => ({
    LevelMeter: ({ trackId }: { trackId: string | null }) => (
        <div data-testid="level-meter" data-track-id={trackId ?? ''} />
    ),
}));
vi.mock('#/modules/Arrangement/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Arrangement/useCases')>(
        '#/modules/Arrangement/useCases'
    );
    return {
        ...actual,
        setClipAudioAssetStager: vi.fn(),
        stageAudioBufferAsset: vi.fn(),
        acceptsExternalPluginAutomationParameter: vi.fn(),
        addTake: vi.fn(),
        addTakeLane: vi.fn(),
        addTrack: vi.fn(),
        applySoloLogic: vi.fn(),
        captureArrangementToScratchPad: actual.captureArrangementToScratchPad,
        clampDeviceParameterValue: vi.fn(),
        clampExternalPluginAutomationValue: vi.fn(),
        compileLoadPresetActions: vi.fn(),
        compileReorderDevicesAction: actual.compileReorderDevicesAction,
        createTrack: vi.fn(),
        executeAddDeviceAction: actual.executeAddDeviceAction,
        executeRemoveDeviceAction: actual.executeRemoveDeviceAction,
        getArrangementHandlers: actual.getArrangementHandlers,
        getEffectiveGain: vi.fn(),
        getFactoryPresets: vi.fn(),
        getGainAtBeat: vi.fn(),
        getLastClipEndBeat: vi.fn(() => 0),
        getPlatformPlugins: actual.getPlatformPlugins,
        getPluginById: vi.fn(),
        getSynthParamsForTrack: vi.fn(),
        getTrackStoreState: vi.fn(),
        hydrateClipGainEnvelopes: vi.fn(),
        importAudioFile: actual.importAudioFile,
        importMidiFile: actual.importMidiFile,
        isDeviceParameterAutomatable: vi.fn(),
        projectTrackToLiveStrip: vi.fn(),
        quantiseDeviceParameterValue: vi.fn(),
        resetArrangementStoresForProject: vi.fn(),
        resolveClipsWithComping: vi.fn(),
        restoreAdjustmentLayerSnapshot: vi.fn(),
        restoreArrangementMetadataSnapshot: vi.fn(),
        restoreTrackSnapshot: vi.fn(),
        selectTrack: actual.selectTrack,
        setArrangementEventBus: actual.setArrangementEventBus,
        setMarqueeSelection: actual.setMarqueeSelection,
        setTrackGain: actual.setTrackGain,
        setTrackPan: actual.setTrackPan,
        setTrackState: vi.fn(),
        soloTrackExclusive: actual.soloTrackExclusive,
        startRecording: vi.fn(),
        stopRecording: vi.fn(),
        toggleInputMonitoring: actual.toggleInputMonitoring,
        updateClip: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/MIDI/useCases')>('#/modules/MIDI/useCases');
    return {
        readPianoRollSelection: actual.readPianoRollSelection,
        locatePianoRollSelectionWindows: actual.locatePianoRollSelectionWindows,
        projectPianoRollTakeNotes: actual.projectPianoRollTakeNotes,
        captureEventPositionAt: actual.captureEventPositionAt,
        prepareRecordedControllersCommit: actual.prepareRecordedControllersCommit,
        captureRecordedControllerRetirement: actual.captureRecordedControllerRetirement,
        replaceFrozenMidiTakeRow: actual.replaceFrozenMidiTakeRow,
        sealHeldRecordedMidiNotes: actual.sealHeldRecordedMidiNotes,
        snapshotMidiClipData: actual.snapshotMidiClipData,
        projectClipControllerEvents: vi.fn(),
        projectClipControllerRestore: vi.fn(),
        isExactMidiClipDataActionSnapshot: actual.isExactMidiClipDataActionSnapshot,
        isValidMidiClipGlueTransition: actual.isValidMidiClipGlueTransition,
        decodeMidiClipDataSnapshots: actual.decodeMidiClipDataSnapshots,
        projectChannelBend: vi.fn(),
        adaptGrooveTemplateForConsumer: vi.fn(),
        addChordEvent: vi.fn(),
        appendMidiNotes: vi.fn(),
        getMidiClipNotesSnapshot: vi.fn(),
        matchesArpeggioProjection: vi.fn(),
        areMidiNoteSnapshotsEqual: vi.fn(() => false),
        projectArpeggio: vi.fn(),
        readArpeggioSettings: vi.fn(),
        isValidMidiNoteSnapshot: actual.isValidMidiNoteSnapshot,
        projectSyncopatedArpeggio: actual.projectSyncopatedArpeggio,
        assignGrooveTemplate: vi.fn(),
        canPrepareMidiClipGlueState: vi.fn(),
        createGrooveTemplate: vi.fn(),
        downloadMidiFile: vi.fn(),
        commitRecordedControllers: vi.fn(),
        endRecordedControllerTake: vi.fn(() => Promise.resolve()),
        takePendingOverdubPass: () => null,
        discardRecordedControllers: vi.fn(),
        planRecordedControllers: vi.fn(),
        isOverdubLanding: () => false,
        countSettledOverdubPasses: () => 0,
        waitForOverdubLanding: () => Promise.resolve(),
        duplicateClipNotes: vi.fn(),
        duplicateMidiClipData: vi.fn(),
        getCanonicalGrooveTemplateKey: vi.fn(),
        getChordAtBeat: vi.fn(),
        getGrooveTemplate: vi.fn(),
        getMidiInputTrack: vi.fn(),
        getMidiInputTrackOwnerId: vi.fn(),
        getMidiInputTrackRevision: vi.fn(),
        getMidiStoreState: vi.fn(),
        getNotesForClip: vi.fn(() => []),
        getScopedGrooveAssignment: vi.fn(),
        getScopedGrooveConsumerId: vi.fn(),
        getStraightGrooveTemplateId: vi.fn(),
        hasActiveStepRecordingDependency: vi.fn(),
        hydrateGrooveTemplates: vi.fn(),
        hydrateMidiProjectState: vi.fn(),
        mergeImportedMidiClipNotes: vi.fn(),
        MIDI_EFFECT_FACTORIES: actual.MIDI_EFFECT_FACTORIES,
        midiClipGlueStateMatches: vi.fn(),
        midiClipSplitStateMatches: vi.fn(),
        migrateAbsoluteMidiNotes: vi.fn(),
        panicLiveNotes: vi.fn(),
        prepareMidiClipFanOutState: vi.fn(),
        prepareMidiClipGlueState: vi.fn(),
        prepareMidiClipSplit: vi.fn(),
        projectMidiClipWindow: vi.fn(),
        projectMidiClipPlayback: vi.fn(),
        projectClipMidiEvents: vi.fn(),
        projectCommittedGroove: vi.fn(),
        projectDrumPreviewCandidateNotes: actual.projectDrumPreviewCandidateNotes,
        projectMidiNotesByClipIdThroughRestores: vi.fn(),
        readLegacyChordTrackMigration: vi.fn(),
        readMidiFile: vi.fn(),
        removeMidiClipData: actual.removeMidiClipData,
        replaceChordTrackState: vi.fn(),
        resetMidiState: vi.fn(),
        resetMidiStoreForProject: vi.fn(),
        resolveMidiNoteArticulationId: vi.fn(),
        restoreGrooveAssignment: vi.fn(),
        restoreMidiClipData: vi.fn(),
        restoreMidiClipGlueState: vi.fn(),
        restoreMidiClipNotes: vi.fn(),
        restoreMidiClipSplitState: vi.fn(),
        serializeMidiStateForClips: vi.fn(),
        setMidiInputTrack: vi.fn(),
        setMidiStoreState: vi.fn(),
        setNotesForClip: vi.fn(),
        shouldPlayMidiEvent: vi.fn(),
        isMidiRowCoordinateCapture: vi.fn<typeof import('#/modules/MIDI/useCases').isMidiRowCoordinateCapture>(),
        prepareClipMidiRowCoordinateShift:
            vi.fn<typeof import('#/modules/MIDI/useCases').prepareClipMidiRowCoordinateShift>(),
        shiftClipMidiNotes: vi.fn(),
        splitMidiNotesAtBeat: vi.fn(),
        transposeForChordTrack: vi.fn(),
    };
});
vi.mock('#/modules/Project/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Project/useCases')>('#/modules/Project/useCases');
    return {
        captureProjectTransitionAuthority: vi.fn(() => ({ isCurrent: () => true })),
        exportProjectFile: actual.exportProjectFile,
        newProject: actual.newProject,
        pendingProjectReplacements: actual.pendingProjectReplacements,
        pickFiles: actual.pickFiles,
        prepareProjectSaveSnapshot: actual.prepareProjectSaveSnapshot,
        saveProject: actual.saveProject,
        saveProjectBeforeReplacement: actual.saveProjectBeforeReplacement,
    };
});
vi.mock('#/modules/Yeast/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Yeast/useCases')>('#/modules/Yeast/useCases');
    return {
        addYeastProcessor: actual.addYeastProcessor,
        hydrateYeastCrdtProjection: actual.hydrateYeastCrdtProjection,
        hydrateYeastState: vi.fn(),
        processYeastMidi: vi.fn(),
        setYeastProcessorParam: actual.setYeastProcessorParam,
        yeastPanic: vi.fn(),
    };
});
vi.mock('#/modules/Knead/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/Knead/useCases')>('#/modules/Knead/useCases');
    return {
        captureClipPitchAnalysis: vi.fn(),
        clearClipPitchAnalysis: vi.fn(),
        hydrateKneadFromTrackStore: actual.hydrateKneadFromTrackStore,
        restoreClipPitchAnalysis: vi.fn(),
    };
});
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        scheduleTrackVcaMultiplier: vi.fn(),
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        ensureAudioEngineInitialized: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        engineSampleRateOf: vi.fn((): number | null => null),
        acceptsSidechainInput: actual.acceptsSidechainInput,
        findPadOutputHost: actual.findPadOutputHost,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        hostsStoredControllers: actual.hostsStoredControllers,
        readStoredControllerDefault: actual.readStoredControllerDefault,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        captureCachedAudioBuffersForExport: vi.fn(() => Promise.resolve({})),
        openCachedAudioBufferExport: vi.fn(),
        commitPitchEdit: vi.fn(),
        captureOfflineRenderSessionSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        describeSubgraphPrintInput: vi.fn(),
        readLiveOfflineRenderProjectModels: vi.fn(),
        readLiveOfflineRenderSessionModels: vi.fn(),
        selectSubgraphPrintInput: vi.fn(),
        subgraphPrintInputsMatch: vi.fn(() => true),
        subscribeSubgraphPrintInputStores: vi.fn(() => () => undefined),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        isToasterDevice: actual.isToasterDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        suspendAutoInputMonitoring: vi.fn(() => vi.fn()),
        listLiveRuntimeGraphTopology: vi.fn(() => ({
            trackStripIds: [],
            busStripIds: [],
            sendEdges: [],
            sidechainEdges: [],
            getToasterPadBinding: () => undefined,
        })),
        removeSend: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        getAgentBuiltinDeviceRuntimeManifest: vi.fn(() => []),
        forgetProjectLatchedPedals: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),
        startFaustNote: vi.fn(),
        writeNativeBuiltinParameters: vi.fn(),
        claimNativeSessionRearm: vi.fn(() => null),
        nativeSessionRearmClaimHolds: vi.fn(() => false),
        nativeLiveGraphSessionOffered: vi.fn(() => false),
        disarmRetrospectiveCapture: vi.fn(),
        engineAttachmentTracking: { configure: vi.fn(), read: vi.fn() },
        openCachedAudioBufferHold: vi.fn(() => ({ retain: vi.fn(), release: vi.fn() })),
        takesCarriedNativeNotes: vi.fn(() => false),
        updateDeviceParam: vi.fn(),
        updateDeviceParameters: vi.fn(),
        holdWebFallbackDeviceParam: vi.fn(),
        getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
        getRuntimeGraphRevision: vi.fn(() => 0),
        initializeTrackStripFromSnapshot: vi.fn(() => ({
            acceptance: 'accepted' as const,
            application: 'applied' as const,
            correlation: { appRevision: 0, projectRevision: 'project-revision-1' },
            runtimeRevision: 1,
        })),
        getAudioDevices: vi.fn(() => Promise.resolve([])),
        getTrackPeakLevel: vi.fn(() => 0),
        getMasterPeakLevel: vi.fn(() => 0),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        ensureTrackStrip: vi.fn(),
        addDeviceToStrip: vi.fn(),
        updateDeviceBypass: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(() => null),
        setTrackOutput: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackSolo: vi.fn(),
        setTrackSoloGate: vi.fn(),
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        startNoteExpression: vi.fn(),
        advanceNoteExpression: vi.fn(),
        relocateNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
        AudioEngineToken: vi.fn(),
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        cancelPendingAudioBufferImport: vi.fn(),
        cancelTrackAutomationRamps: vi.fn(),
        clearReportedLatency: vi.fn(),
        clearRuntimeCachedAudioBuffers: vi.fn(),
        createBufferSource: vi.fn(),
        createNativeRecordingCaptureClock: vi.fn(() => ({
            admission: null,
            last: null,
            read: () => ({ carrier: 'browser' as const }),
        })),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        discardDecodedAudioFile: vi.fn(),
        ensureCachedAudioBuffersDurable: vi.fn(),
        exportCachedAudioBuffers: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        prepareAudioRecording: vi.fn(() => Promise.resolve(true)),
        armPreparedAudioRecordingStart: vi.fn(() => true),
        releasePreparedAudioRecording: vi.fn(),
        getCurrentTime: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getNoteExpressionDimensions: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getDrumKitByIndex: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getToasterDeviceControls: vi.fn(),
        getTrackStrip: vi.fn(),
        hasLiveNativeGraphSession: vi.fn(),
        importCachedAudioBuffers: vi.fn(),
        isDeviceCarriedByNativeSession: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(),
        prepareCachedAudioBuffersFromIdb: vi.fn(),
        readNativeEnginePlayheadSeconds: vi.fn(),
        readNativeEngineStatus: vi.fn(() => ({ audibleCarrier: false, diagnostics: null })),
        refreshSidechainAlignment: vi.fn(),
        registerScheduledSource: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        repositionNativeLiveGraphSession: vi.fn(),
        resetAudioGraph: vi.fn(),
        resumeEngine: vi.fn(),
        scheduleAdjustmentLayers: vi.fn(),
        scheduleClick: vi.fn(),
        scheduleFaustNote: vi.fn(),
        scheduleSendAutomation: vi.fn(),
        scheduleTrackGain: vi.fn(),
        scheduleTrackPan: vi.fn(),
        setMasterGainValue: vi.fn(),
        startAudioRecording: vi.fn(),
        startInputMonitoring: vi.fn(),
        startNativeLiveGraphSession: vi.fn(),
        stopAllScheduled: vi.fn(),
        stopAudioRecording: vi.fn(),
        stopInputMonitoring: vi.fn(),
        stopNativeLiveGraphSession: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        updateNativeLiveGraphSessionTransportMaps: vi.fn(),
        waitForDevices: vi.fn(),
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
vi.mock('#/modules/Routing/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Routing/useCases')>()),
    prepareLiveClapAuxReturnRemoval: vi.fn(() => ({ reason: 'The selected CLAP return is unavailable.' })),
    captureClapAuxReturnProject: vi.fn(() => () => true),
    describeClapAuxReturnEndpointRefusal: vi.fn(() => 'The CLAP instrument is unavailable on its source track.'),
    getClapAuxReturn: vi.fn(() => null),
    rememberClapAuxReturnWitness: vi.fn(),
    addSidechainRoute: vi.fn(),
    addSidechainRouteSnapshot: vi.fn(),
    ensureBusStrip: vi.fn(),
    getAllSidechainRoutes: vi.fn(() => []),
    getSidechainRoutesForTrack: vi.fn(),
    hydrateSidechainRoutes: vi.fn(),
    removeSend: vi.fn(),
    removeSidechainRoute: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    restoreSidechainRoutes: vi.fn(() => () => undefined),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    setSidechainRoutes: vi.fn(),
    wireSidechainRoutes: vi.fn(),
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        listClapAuxOutputs: vi.fn().mockResolvedValue({ outputs: [], reason: 'The plug-in is not loaded.' }),
        refreshExternalPluginTails: vi.fn(async () => {}),
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        buildPortablePluginId: actual.buildPortablePluginId,
        isSupportedPluginFormat: actual.isSupportedPluginFormat,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        getAgentDeviceFactoryManifest: vi.fn(() => ({ devices: [] })),
        activateExternalPlugin: vi.fn(() => Promise.resolve()),
        reconcileExternalPluginState: vi.fn(() => Promise.resolve('not-loaded' as const)),
        recordAcceptedExternalPluginState: vi.fn(),
        beginProjectSessionPluginRetirement: vi.fn(),
        clearExternalPluginRestoreFailure: vi.fn(),
        findSupportedPlugin: vi.fn(),
        hasUnresolvedExternalPluginRestoreFailure: vi.fn(() => false),
        isFaustInstrumentModule: vi.fn(),
        shouldWarnExternalPluginRestoreFailure: vi.fn(() => false),
        observeExternalPluginParameterEdits: vi.fn(),
        readPluginState: vi.fn(),
        readExternalPluginStateForCapture: vi.fn(() =>
            Promise.resolve({ status: 'preserve' as const, reason: 'not-loaded' as const })
        ),
        registerFaustDSP: vi.fn(),
        restorePluginState: vi.fn(),
        resetExternalPluginRuntimeForGraphRebuild: vi.fn(),
        settleProjectSwitchPluginTeardown: vi.fn(),
        unloadPlugin: vi.fn(),
        unloadPluginCarryingLiveState: vi.fn(),
        unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
        watchPluginStateDirty: vi.fn(),
    };
});

const TRACK_ID = 'strip-track';
const GAIN_LANE_ID = 'lane-gain-strip-track';

const stubArrangementEventBus: Parameters<typeof setArrangementEventBus>[0] = {
    emit: () => Promise.resolve(),
};

const unexpectedNotifications: Array<{ event: string; payload: unknown }> = [];
const recordingUnexpectedNotificationBus: Parameters<typeof setNotificationEventBus>[0] = {
    emit: (event, payload) => {
        unexpectedNotifications.push({ event, payload });
        return Promise.resolve();
    },
    on: () => () => undefined,
};

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const zeroLatencyContext = { baseLatency: 0, outputLatency: 0 } as unknown as AudioContext;

let reportedCursorBeat = 0;

function seedProject(): void {
    trackStore.set({
        tracks: [
            {
                id: TRACK_ID,
                name: 'Lead Vocal',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                color: '#ff0000',
                clips: [],
                devices: [],
                midiFx: [],
                sends: [],
                frozen: false,
                freezeState: { status: 'unfrozen' },
                parentId: null,
                collapsed: false,
                inputMonitoring: 'auto',
                hidden: false,
                disabled: false,
                height: 80,
                outputId: 'master',
                automationMode: 'read',
                groupId: null,
                soloSafe: false,
                notes: '',
                inputId: null,
                activeAlternativeId: 'alt-1',
                alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
}

const MixerStripRow = (): ReactElement => {
    const { tracks, selectedTrackId } = useTracks();
    return (
        <TooltipProvider>
            {tracks.map((track) => (
                <ExpandedChannelStrip
                    key={track.id}
                    track={track}
                    isSelected={track.id === selectedTrackId}
                    width="normal"
                />
            ))}
        </TooltipProvider>
    );
};

function storedTrack(): { gain: number; pan: number; name: string } | undefined {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
    if (!track) {
        return undefined;
    }
    return { gain: track.gain, pan: track.pan, name: track.name };
}

function undoLabels(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => entry.label);
}

function strip(): HTMLElement {
    return screen.getByRole('row', { name: 'Lead Vocal channel' });
}

function armGainAutomation(mode: 'write' | 'latch' | 'touch'): void {
    setAutomationRecordingDependencies({
        getAudioContext: () => zeroLatencyContext,
        getMixLatencySeconds: () => 0,
    });
    reportedCursorBeat = 0;
    setGestureClockSource({
        getAudioTimeSeconds: () => 0,
        readNativeCursorBeats: () => reportedCursorBeat,
    });
    automationStore.set({
        lanes: [
            {
                id: GAIN_LANE_ID,
                trackId: TRACK_ID,
                parameterId: 'gain',
                parameterName: 'Gain',
                points: [],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    });
    trackStore.set({
        ...trackStore.value!,
        tracks: (trackStore.value?.tracks ?? []).map((track) =>
            track.id === TRACK_ID ? { ...track, automationMode: mode } : track
        ),
    });
    transportStore.set({ ...defaultTransportState, isPlaying: true, tempo: 120, playheadPosition: 0 });
    flushAutomergeStorageWrites();
}

describe('mixer keyboard gesture coalescing and undo', () => {
    beforeEach(() => {
        fillCommandRegisteredPorts();
        vi.clearAllMocks();
        vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
            if (this.dataset.role === 'fader-track') {
                return new DOMRect(0, 0, 40, 100);
            }
            return Element.prototype.getBoundingClientRect.call(this);
        });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('mixer keyboard gesture undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setArrangementEventBus(stubArrangementEventBus);
        unexpectedNotifications.length = 0;
        setNotificationEventBus(recordingUnexpectedNotificationBus);
        seedProject();
    });

    afterEach(() => {
        cleanup();
        vi.restoreAllMocks();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        workspaceStore.set(defaultWorkspaceState);
        automationStore.set({ lanes: [] });
        transportStore.set(defaultTransportState);
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        expect(unexpectedNotifications).toEqual([]);
    });

    it('records 1 undo step for a held fader key (press + 10 repeats) and restores gain on undo', async () => {
        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        for (let i = 0; i < 10; i++) {
            fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
        }

        // Mid-hold: transient audio & display moved, project truth and undo history have not moved yet.
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(undoLabels()).toEqual([]);
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.69, 5);
        expect(vi.mocked(engineSetTrackGain).mock.calls.map((call) => call[1])).toHaveLength(11);

        fireEvent.keyUp(fader, { key: 'ArrowDown' });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        expect(storedTrack()?.gain).toBeCloseTo(0.69, 5);

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.8, 5);

        await redo();
        expect(storedTrack()?.gain).toBeCloseTo(0.69, 5);
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.69, 5);
    });

    it('records 2 separate undo steps for two separate fader taps', async () => {
        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyUp(fader, { key: 'ArrowDown' });
        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyUp(fader, { key: 'ArrowDown' });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain', 'Set track gain']);
        });
        expect(storedTrack()?.gain).toBeCloseTo(0.78, 5);

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.79, 5);

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
    });

    it('records 1 undo step for a held pan knob key (press + 8 repeats) and restores pan on undo', async () => {
        render(<MixerStripRow />);
        const knob = screen.getByRole('slider', { name: 'Lead Vocal pan' });

        fireEvent.keyDown(knob, { key: 'ArrowRight' });
        for (let i = 0; i < 8; i++) {
            fireEvent.keyDown(knob, { key: 'ArrowRight', repeat: true });
        }

        expect(storedTrack()?.pan).toBe(0);
        expect(undoLabels()).toEqual([]);
        expect(Number(knob.getAttribute('aria-valuenow'))).toBeCloseTo(4.5, 5);
        expect(within(strip()).getByText('R5')).toBeTruthy();
        expect(vi.mocked(engineSetTrackPan).mock.calls.map((call) => call[1])).toHaveLength(9);

        fireEvent.keyUp(knob, { key: 'ArrowRight' });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track pan']);
        });
        expect(storedTrack()?.pan).toBeCloseTo(4.5, 5);

        await undo();
        expect(storedTrack()?.pan).toBe(0);
        expect(within(strip()).getByText('C')).toBeTruthy();
    });

    it('records 1 undo step when switching direction without releasing held slider keys', async () => {
        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        fireEvent.keyDown(fader, { key: 'ArrowUp' });
        fireEvent.keyDown(fader, { key: 'ArrowUp', repeat: true });
        fireEvent.keyDown(fader, { key: 'ArrowUp', repeat: true });
        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyUp(fader, { key: 'ArrowUp' });

        expect(undoLabels()).toEqual([]);
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);

        fireEvent.keyUp(fader, { key: 'ArrowDown' });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        expect(storedTrack()?.gain).toBeCloseTo(0.82, 5);

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
    });

    it('settles a held fader gesture before Cmd+Z undo instead of undoing an earlier edit', async () => {
        await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Edited Name' } });
        expect(undoLabels()).toEqual(['Rename track to "Edited Name"']);

        const onWindowKeyDown = (event: KeyboardEvent): void => {
            if (event.metaKey && event.key.toLowerCase() === 'z') {
                void undo();
            }
        };
        window.addEventListener('keydown', onWindowKeyDown);
        try {
            render(<MixerStripRow />);
            const fader = screen.getByRole('slider', { name: 'Edited Name gain' });

            fireEvent.keyDown(fader, { key: 'ArrowDown' });
            fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
            fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
            expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);

            await act(async () => {
                fireEvent.keyDown(fader, { key: 'z', metaKey: true });
                await vi.waitFor(() => {
                    expect(undoStore.value?.future).toHaveLength(1);
                });
            });

            // The earlier rename stays intact; the settled fader gesture was undone to 0.8.
            expect(storedTrack()?.name).toBe('Edited Name');
            expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
            expect(undoLabels()).toEqual(['Rename track to "Edited Name"']);
            expect(undoStore.value?.future[0]?.label).toBe('Set track gain');

            await redo();
            expect(storedTrack()?.gain).toBeCloseTo(0.77, 5);
        } finally {
            window.removeEventListener('keydown', onWindowKeyDown);
        }
    });

    it('commits a held fader gesture once on blur/focus loss', async () => {
        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
        expect(undoLabels()).toEqual([]);

        fireEvent.blur(fader);

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        expect(storedTrack()?.gain).toBeCloseTo(0.78, 5);

        fireEvent.keyUp(fader, { key: 'ArrowDown' });
        expect(undoLabels()).toEqual(['Set track gain']);
    });

    it.each(['latch', 'write'] as const)(
        'records transient automation points as one ride in %s mode while holding ArrowDown and commits once on release',
        async (mode) => {
            armGainAutomation(mode);
            render(<MixerStripRow />);
            const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

            // Advance cursor beats unevenly so an interior knee survives RDP thinning (tolerance 0.01)
            // and proves intermediate transient points were captured during the hold.
            reportedCursorBeat = 1;
            fireEvent.keyDown(fader, { key: 'ArrowDown' });
            for (let i = 1; i <= 10; i++) {
                reportedCursorBeat = 1 + i * 0.1;
                fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
            }
            reportedCursorBeat = 10;
            fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });

            expect(undoLabels()).toEqual([]);
            expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);

            reportedCursorBeat = 11;
            fireEvent.keyUp(fader, { key: 'ArrowDown' });

            await vi.waitFor(() => {
                expect(undoLabels()).toEqual(['Set track gain']);
            });
            expect(storedTrack()?.gain).toBeCloseTo(0.68, 5);

            stopAutomationRecording();
            const points = automationStore.value?.lanes.find((lane) => lane.id === GAIN_LANE_ID)?.points ?? [];
            expect(points.length).toBeGreaterThanOrEqual(3);
            expect(points.some((point) => point.beat > 1 && point.beat < 10)).toBe(true);
            expect(points.at(-1)?.value).toBeCloseTo(0.68, 5);
        }
    );

    it('keeps touch automation armed across Shift release and direction switches until final keyup', async () => {
        armGainAutomation('touch');
        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        reportedCursorBeat = 1;
        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
        expect(isRecordingAutomation(TRACK_ID, 'gain')).toBe(true);

        reportedCursorBeat = 2;
        fireEvent.keyDown(fader, { key: 'Shift' });
        fireEvent.keyDown(fader, { key: 'ArrowDown', shiftKey: true, repeat: true });
        fireEvent.keyUp(fader, { key: 'Shift' });
        expect(isRecordingAutomation(TRACK_ID, 'gain')).toBe(true);

        reportedCursorBeat = 3;
        fireEvent.keyDown(fader, { key: 'ArrowUp' });
        fireEvent.keyUp(fader, { key: 'ArrowUp' });
        expect(isRecordingAutomation(TRACK_ID, 'gain')).toBe(true);
        expect(undoLabels()).toEqual([]);

        reportedCursorBeat = 4;
        fireEvent.keyUp(fader, { key: 'ArrowDown' });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        expect(isRecordingAutomation(TRACK_ID, 'gain')).toBe(false);
        expect(storedTrack()?.gain).toBeCloseTo(0.79, 5);
    });

    it('settles an active held fader gesture when programmatic undo() runs directly without Cmd+Z', async () => {
        await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Edited Name' } });
        expect(undoLabels()).toEqual(['Rename track to "Edited Name"']);

        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Edited Name gain' });

        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);

        await undo();

        expect(storedTrack()?.name).toBe('Edited Name');
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(undoLabels()).toEqual(['Rename track to "Edited Name"']);
        expect(undoStore.value?.future[0]?.label).toBe('Set track gain');

        await redo();
        expect(storedTrack()?.gain).toBeCloseTo(0.78, 5);
    });

    it('completes executeAppAction({ type: "undo" }) without self-deadlocking', async () => {
        registerHandlerMap(getUndoRedoHandlers());
        await executeAppAction({ type: 'renameTrack', payload: { trackId: TRACK_ID, name: 'Before Undo' } });
        expect(storedTrack()?.name).toBe('Before Undo');

        render(<MixerStripRow />);
        const fader = screen.getByRole('slider', { name: 'Before Undo gain' });

        fireEvent.keyDown(fader, { key: 'ArrowDown' });
        fireEvent.keyDown(fader, { key: 'ArrowDown', repeat: true });

        await executeAppAction({ type: 'undo' });

        expect(storedTrack()?.name).toBe('Before Undo');
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(undoLabels()).toEqual(['Rename track to "Before Undo"']);
        expect(undoStore.value?.future[0]?.label).toBe('Set track gain');
    });
});
