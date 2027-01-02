import { type ReactElement } from 'react';

import { act, render, screen, fireEvent, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { TooltipProvider } from '#/components/ui/tooltip';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { trackStore } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    initializeTrackStripFromSnapshot,
    mirrorDeviceChainDelta,
    setTrackGain as engineSetTrackGain,
} from '#/modules/AudioEngine/useCases';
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
import { FADER_MAX_GAIN, faderValueToPosition } from '#/utils/audioLevelLaw';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { setNotificationEventBus } from '#/utils/Notification/notificationEventBus';

import { useTracks } from '../../../hooks/useTracks';
import { ExpandedChannelStrip } from '../ExpandedChannelStrip';

beforeEach(() => {
    fillCommandRegisteredPorts();

    // jsdom has no layout: give a fader's track the 100px that the pointer positions here assume.
    vi.spyOn(HTMLDivElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLDivElement) {
        if (this.dataset.role === 'fader-track') {
            return new DOMRect(0, 0, 40, 100);
        }
        return Element.prototype.getBoundingClientRect.call(this);
    });
});

/**
 * The mixer strip's own writes must reach the project the same way every other
 * surface's do.
 *
 * Deleting a track from the strip called the bare `removeTrack` use case, which
 * captures nothing, so the track and everything on it left the project
 * unrecoverably — while the identical delete from the timeline context menu or
 * the track list was one undo press away. Riding the fader wrote project truth
 * once per pointer sample and produced no history at all.
 *
 * The observables here are the project and the rendered strip, never a spy on a
 * use case: delete, press undo, and the strip is back on screen carrying its
 * clip and its device. #1550 is the reason the render is asserted as well as the
 * store — a guard that only read `trackStore` would pass even if the strip drew
 * stale state.
 *
 * Under the pointer stays real: Arrangement handlers (via `importActual` of
 * `getArrangementHandlers` / `setArrangementEventBus`), `executeAppAction`, a
 * real Automerge document, the real undo stack, the real `Fader`, and live
 * `setTrackGain` / `setTrackPan`. Graph-cut (non-spread listings, not fake handler maps): Metering views
 * (`LevelMeter` only), Arrangement/useCases, MIDI/useCases, Project/useCases,
 * Yeast/useCases, and Knead/useCases. The engine seam, confirm dialog, and
 * routing/event fan-out remain stubbed so the engine can be *counted* — it is
 * what proves the audio followed the fader mid-drag.
 */

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('#/utils/UI/useContextMenuDismiss', () => ({ useContextMenuDismiss: vi.fn() }));
// Non-spread listing of only LevelMeter — the barrel re-exports LUFS/goniometer/
// views that pull dozens of unread AudioEngine names into the graph.
vi.mock('#/modules/Metering/presentations/views', () => ({
    LevelMeter: ({ trackId }: { trackId: string | null }) => (
        <div data-testid="level-meter" data-track-id={trackId ?? ''} />
    ),
}));
// Non-spread cut of freeze/bounce AudioEngine walks — Arrangement names the
// strip graph and handler-map wiring import, plus captureArrangementToScratchPad,
// importAudioFile, importMidiFile, and setMarqueeSelection from WorkspaceShell
// handlers and related remaining-graph walkers.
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
// Non-spread listing of the MIDI names the checker graph imports plus the names
// live importActual Arrangement handlers call on this spec's delete/undo/fader
// path — not every MIDI barrel export.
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
// Non-spread listing of Project names WorkspaceShell handlers import — cuts
// persistence helpers that reset modules and pull AudioEngine cache APIs.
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
// Non-spread listing of the Yeast names this spec's graph imports (the rack
// hydration path, plus the rack-write use cases the Project template registry
// graph pulls in) — MixerConsole itself never imports Yeast/useCases.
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
// Non-spread listing of hydrateKneadFromTrackStore, which projectSlotProjections
// imports — the strip graph imports no Knead/useCases names.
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
        // Present only because the barrel-mock census requires every export of
        // `#/modules/AudioEngine/useCases`; nothing this suite exercises reads it,
        // so `false` is the value with no behaviour behind it.
        nativeLiveGraphSessionOffered: vi.fn(() => false),
        // The same census: the project session quiescer imports the disarm, and
        // this suite never reaches a session teardown.
        disarmRetrospectiveCapture: vi.fn(),
        // The same census: the runtime graph repair reads the attachment port,
        // and this suite never runs a repair.
        engineAttachmentTracking: { configure: vi.fn(), read: vi.fn() },
        openCachedAudioBufferHold: vi.fn(() => ({ retain: vi.fn(), release: vi.fn() })),
        takesCarriedNativeNotes: vi.fn(() => false),
        updateDeviceParam: vi.fn(),
        updateDeviceParameters: vi.fn(),
        holdWebFallbackDeviceParam: vi.fn(),
        getAudioContext: vi.fn(() => ({ currentTime: 0, sampleRate: 48000 })),
        // The rate `projectTrackToLiveStrip` activates external plugins at. It must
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
vi.mock('#/modules/Routing/useCases', () => ({
    prepareLiveClapAuxReturnRemoval: vi.fn(() => ({ reason: 'The selected CLAP return is unavailable.' })),
    captureClapAuxReturnProject: vi.fn(() => () => true),
    describeClapAuxReturnEndpointRefusal: vi.fn(() => 'The CLAP instrument is unavailable on its source track.'),
    getClapAuxReturn: vi.fn(() => null),
    rememberClapAuxReturnWitness: vi.fn(),
    addSidechainRoute: vi.fn(),
    addSidechainRouteSnapshot: vi.fn(),
    readSidechainRouteSnapshot: vi.fn(),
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
/**
 * The remove handlers publish `track.removed` through
 * the DI event bus, which only `bootstrap.ts` wires. The bus contract is a
 * use-case-private type, so it is reached through `Parameters<>` rather than a
 * re-export.
 */
const zeroLatencyContext = { baseLatency: 0, outputLatency: 0 } as unknown as AudioContext;

function getZeroLatencyContext(): AudioContext {
    return zeroLatencyContext;
}

function getZeroCompensationDelay(): number {
    return 0;
}

const stubArrangementEventBus: Parameters<typeof setArrangementEventBus>[0] = {
    emit: () => Promise.resolve(),
};

const unexpectedNotifications: Array<{ event: string; payload: unknown }> = [];
const recordUnexpectedNotification = (event: string, payload: unknown): Promise<void> => {
    unexpectedNotifications.push({ event, payload });
    return Promise.resolve();
};
let activeNotificationEmit: (event: string, payload: unknown) => Promise<void> = recordUnexpectedNotification;
const delegatingNotificationEventBus: Parameters<typeof setNotificationEventBus>[0] = {
    emit: (event, payload) => activeNotificationEmit(event, payload),
    on: () => () => undefined,
};

/**
 * Stands in for `actionHistoryStore`, which is an Automerge slot of the *root*
 * document — shared with every peer, capped at 200 entries, evicting oldest
 * first. Recording what reaches it is how the tests below can tell a local undo
 * entry apart from a claim on a collaborator's history panel.
 */
const sharedHistoryLabels: string[] = [];
const recordingActionHistoryMetadataPort = {
    record: (metadata: { label: string }) => {
        sharedHistoryLabels.push(metadata.label);
        return [];
    },
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const TRACK_ID = 'strip-track';
const OTHER_TRACK_ID = 'strip-track-that-stays';
const CLIP_ID = 'clip-on-the-strip-track';
const DEVICE_NAME = 'Gluten Bus Comp';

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
                clips: [
                    {
                        id: CLIP_ID,
                        trackId: TRACK_ID,
                        name: 'Take 3',
                        startBeat: 12,
                        endBeat: 20,
                        type: 'audio',
                        fadeInBeats: 0,
                        fadeOutBeats: 0,
                        gain: 1,
                        color: '#ff0000',
                        locked: false,
                        muted: false,
                    },
                ],
                devices: [
                    {
                        id: 'device-on-the-strip-track',
                        name: DEVICE_NAME,
                        type: 'gluten',
                        bypassed: false,
                        parameterValues: { ratio: 4 },
                    },
                ],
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
            {
                id: OTHER_TRACK_ID,
                name: 'Drums',
                kind: 'audio',
                muted: false,
                soloed: false,
                armed: false,
                gain: 0.8,
                pan: 0,
                color: '#00ff00',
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
                activeAlternativeId: 'alt-2',
                alternatives: [{ id: 'alt-2', name: 'Alternative 1', clips: [] }],
                vcaGroupId: null,
                midiOutputTrackId: null,
                followChordTrack: false,
            },
        ],
        selectedTrackId: TRACK_ID,
        ghostClips: [],
    });
}

/**
 * Stands in for `MixerPanel`'s strip row: subscribes to the track store exactly
 * as the panel does, so what the test sees on screen is what a re-render after
 * undo would actually put there.
 */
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

function trackIds(): string[] {
    return (trackStore.value?.tracks ?? []).map((track) => track.id);
}

function storedTrack(): { clips: unknown[]; devices: unknown[]; gain: number; pan: number } | undefined {
    const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
    if (!track) {
        return undefined;
    }
    return { clips: track.clips, devices: track.devices, gain: track.gain, pan: track.pan };
}

const BUS_ID = 'strip-bus';
const BUS_NAME = 'Vocal Bus';

function addBus(): void {
    const leadVocal = trackStore.value!.tracks.find((track) => track.id === TRACK_ID)!;
    trackStore.set({
        ...trackStore.value!,
        tracks: [
            ...trackStore.value!.tracks,
            {
                ...leadVocal,
                id: BUS_ID,
                name: BUS_NAME,
                kind: 'bus',
                clips: [],
                devices: [],
                activeAlternativeId: 'alt-bus',
                alternatives: [{ id: 'alt-bus', name: 'Alternative 1', clips: [] }],
            },
        ],
    });
}

function storedOutputId(): string | undefined {
    return trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.outputId;
}

function undoLabels(): string[] {
    return (undoStore.value?.past ?? []).map((entry) => entry.label);
}

function strip(): HTMLElement {
    return screen.getByRole('row', { name: 'Lead Vocal channel' });
}

function openStripMenu(): void {
    fireEvent.contextMenu(strip(), { clientX: 0, clientY: 0 });
}

const GAIN_LANE_ID = 'lane-gain-strip-track';

/**
 * The beat the stubbed engine's cursor reports to the gesture clock. #3799
 * stamps gesture samples from the moving playback clock, not the transport
 * store: during playback `playheadPosition` holds the beat playback *started*
 * at, so stamping from it collapses a whole ride onto one beat. The clock
 * source is the same injection seam `setAutomationRecordingDependencies`
 * uses, registered here the way `src/app/bootstrap.ts` registers it in
 * production.
 */
let reportedCursorBeat = 0;

/**
 * Arm a real automation recording session for the strip's gain: a lane to write
 * into, a rolling transport, and the latency-compensation seam the recorder
 * reads. `getMixLatencySeconds` is zero so a recorded beat is the playhead beat
 * and the assertions can name exact beats.
 */
function armGainAutomation(mode: 'write' | 'touch'): void {
    setAutomationRecordingDependencies({
        getAudioContext: getZeroLatencyContext,
        getMixLatencySeconds: getZeroCompensationDelay,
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

/**
 * Advance the moving playback clock the gesture capture reads. The transport
 * store is deliberately left alone: writing `playheadPosition` mid-playback is
 * the pre-#3799 stamping, so keeping the store parked at the playback-start
 * beat is what makes these assertions discriminate — a capture that regressed
 * to it would stamp the whole V onto beat 0 and lose the vertex.
 */
function movePlayheadTo(beat: number): void {
    reportedCursorBeat = beat;
}

function recordedGainPoints(): Array<{ beat: number; value: number }> {
    const lane = automationStore.value?.lanes.find((candidate) => candidate.id === GAIN_LANE_ID);
    return (lane?.points ?? []).map((point) => ({ beat: point.beat, value: point.value }));
}

function faderClientYForGain(gain: number): number {
    const startPosition = faderValueToPosition(0.8, 0, FADER_MAX_GAIN, 'gain');
    const targetPosition = faderValueToPosition(gain, 0, FADER_MAX_GAIN, 'gain');
    return 50 + (startPosition - targetPosition) * 100;
}

/**
 * A V-shaped ride: down to the floor and back up. A straight ramp would collapse
 * to its two endpoints under `simplifyGesturePoints`' RDP pass and could not
 * tell a recorded gesture apart from a recorded endpoint, which is the whole
 * question here. The vertex survives thinning, so its presence is the proof the
 * ride itself was recorded.
 */
function rideFaderInAVee(fader: HTMLElement): void {
    const cap = fader.querySelector('[data-role="fader-cap"]')!;
    fireEvent.pointerDown(cap, { button: 0, pointerId: 5, clientY: 50 });
    const samples: Array<[number, number]> = [
        [1, 0.6],
        [2, 0.4],
        [3, 0.2],
        [4, 0.4],
        [5, 0.6],
    ];
    for (const [beat, gain] of samples) {
        movePlayheadTo(beat);
        fireEvent.pointerMove(fader, { pointerId: 5, clientY: faderClientYForGain(gain) });
    }
    movePlayheadTo(6);
    fireEvent.pointerUp(fader, { pointerId: 5 });
}

describe('mixer strip writes reach the project through the recorded path', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('mixer strip undo');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(recordingActionHistoryMetadataPort);
        sharedHistoryLabels.length = 0;
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        setArrangementEventBus(stubArrangementEventBus);
        unexpectedNotifications.length = 0;
        activeNotificationEmit = recordUnexpectedNotification;
        setNotificationEventBus(delegatingNotificationEventBus);
        vi.mocked(confirmUser).mockResolvedValue(true);
        seedProject();
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        workspaceStore.set(defaultWorkspaceState);
        automationStore.set({ lanes: [] });
        transportStore.set({ ...defaultTransportState });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        expect(unexpectedNotifications).toEqual([]);
    });

    it('puts the track back with its clip and its device when the strip delete is undone', async () => {
        render(<MixerStripRow />);

        openStripMenu();
        fireEvent.click(screen.getByText('Remove Channel'));

        await vi.waitFor(() => {
            expect(trackIds()).toEqual([OTHER_TRACK_ID]);
        });
        expect(screen.queryByRole('row', { name: 'Lead Vocal channel' })).toBeNull();

        await undo();

        // Order matters: a restore that appended a bare track would satisfy
        // "the id is back" while losing the strip's position in the console.
        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
        expect(storedTrack()?.clips).toEqual([expect.objectContaining({ id: CLIP_ID, startBeat: 12, endBeat: 20 })]);
        expect(storedTrack()?.devices).toEqual([
            expect.objectContaining({ id: 'device-on-the-strip-track', name: DEVICE_NAME }),
        ]);

        // #1550: the strip has to *draw* the restored track, not merely have it
        // in the store. The device button is rendered from `track.devices`.
        await vi.waitFor(() => {
            expect(screen.getByRole('row', { name: 'Lead Vocal channel' })).toBeTruthy();
        });
        act(() => workspaceStore.set({ ...defaultWorkspaceState, mixerInsertsShown: true }));
        expect(screen.getByRole('button', { name: DEVICE_NAME })).toBeTruthy();
    });

    it('tells the user what the strip delete costs instead of calling it permanent', async () => {
        render(<MixerStripRow />);

        openStripMenu();
        fireEvent.click(screen.getByText('Remove Channel'));

        await vi.waitFor(() => {
            expect(vi.mocked(confirmUser)).toHaveBeenCalled();
        });
        expect(vi.mocked(confirmUser).mock.calls[0]![0]).toEqual({
            title: 'Delete “Lead Vocal”?',
            fate: {
                removes: { what: 'The track', detail: 'and what is on it: 1 clip and 1 device' },
                undo: 'Brings it all back, until you leave this arrangement, branch or project',
            },
            confirmLabel: 'Delete track',
            variant: 'danger',
        });
    });

    it('deletes nothing and records no history when the strip confirm is cancelled', async () => {
        vi.mocked(confirmUser).mockResolvedValue(false);
        render(<MixerStripRow />);

        openStripMenu();
        fireEvent.click(screen.getByText('Remove Channel'));

        await vi.waitFor(() => {
            expect(vi.mocked(confirmUser)).toHaveBeenCalled();
        });
        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
        expect(undoLabels()).toEqual([]);

        await undo();
        expect(trackIds()).toEqual([TRACK_ID, OTHER_TRACK_ID]);
    });

    it('commits one history entry for a whole fader drag and follows the fader while it moves', async () => {
        render(<MixerStripRow />);

        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });
        const cap = fader.querySelector('[data-role="fader-cap"]')!;
        // The strip's fader takes whatever height the strip leaves it.
        expect(fader).toHaveClass('flex-1', 'self-stretch');

        // Downward, so every sample stays inside `clampFaderGain`'s [0,
        // FADER_MAX_GAIN] — a clamped sample would hide a lost intermediate
        // value. Coordinates target raw amplitudes under the current travel law.
        fireEvent.pointerDown(cap, { button: 0, pointerId: 3, clientY: 50 });
        fireEvent.pointerMove(fader, { pointerId: 3, clientY: faderClientYForGain(0.6) });
        fireEvent.pointerMove(fader, { pointerId: 3, clientY: faderClientYForGain(0.4) });
        fireEvent.pointerMove(fader, { pointerId: 3, clientY: faderClientYForGain(0.2) });

        // Mid-gesture, before release: project truth is still where the gesture
        // started, nothing is on the stack yet, and the strip's dB readout has
        // nonetheless followed the thumb down to -14.0.
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(undoLabels()).toEqual([]);
        expect(within(strip()).getByText('−14.0')).toBeTruthy();
        // The fader itself, not only the readout beside it: `aria-valuenow` is
        // what a screen reader is told the control is currently set to.
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.2, 5);

        fireEvent.pointerUp(fader, { pointerId: 3 });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });

        // The audio followed under the thumb: one engine write per pointer
        // sample, each carrying that sample's value, not one write at the end.
        const engineGains = vi.mocked(engineSetTrackGain).mock.calls.map((call) => call[1]);
        expect(engineGains.length).toBeGreaterThanOrEqual(4);
        expect(engineGains[0]).toBeCloseTo(0.6, 5);
        expect(engineGains[1]).toBeCloseTo(0.4, 5);
        expect(engineGains[2]).toBeCloseTo(0.2, 5);

        // Project truth landed once, on the settled value.
        expect(storedTrack()?.gain).toBeCloseTo(0.2, 5);

        // And one press of undo returns the whole gesture to where it started,
        // not to the second-to-last pointer sample.
        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
    });

    it('coalesces a fader groove double-click jump and reset into a single undo step', async () => {
        render(<MixerStripRow />);

        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });

        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);

        fireEvent.pointerDown(fader, { button: 0, pointerId: 1, clientY: 70 });
        fireEvent.pointerUp(fader, { pointerId: 1 });
        fireEvent.doubleClick(fader);

        await vi.waitFor(() => {
            expect(storedTrack()?.gain).toBeCloseTo(1, 5);
            expect(undoLabels().length).toBe(2);
        });

        expect(storedTrack()?.gain).toBeCloseTo(1, 5);

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(undoLabels()).toEqual([]);

        await redo();
        expect(storedTrack()?.gain).toBeCloseTo(1, 5);
    });

    it('resets the channel fader from 0.8 to unity (1 / 0.0 dB) on double-click in a single undo entry', async () => {
        render(<MixerStripRow />);

        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(within(strip()).getByText('−1.9')).toBeTruthy();

        fireEvent.doubleClick(fader);

        await vi.waitFor(() => {
            expect(storedTrack()?.gain).toBeCloseTo(1, 5);
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        expect(within(strip()).getByText('0.0')).toBeTruthy();

        await undo();
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(within(strip()).getByText('−1.9')).toBeTruthy();
    });

    it('draws the pan gesture while it is in flight and commits it once', async () => {
        render(<MixerStripRow />);

        const knob = screen.getByRole('slider', { name: 'Lead Vocal pan' });

        fireEvent.pointerDown(knob, { button: 0, pointerId: 4, clientY: 100 });
        fireEvent.pointerMove(knob, { pointerId: 4, clientY: 90 });
        fireEvent.pointerMove(knob, { pointerId: 4, clientY: 80 });
        fireEvent.pointerMove(knob, { pointerId: 4, clientY: 70 });

        // The readout under the knob is the user's only view of where the
        // gesture is. Project truth deliberately has not moved yet, so a strip
        // that drew project truth would still say "C" here — the same class of
        // stale display as #1550, arrived at from the other side.
        expect(storedTrack()?.pan).toBe(0);
        expect(within(strip()).getByText('R20')).toBeTruthy();
        // The knob itself, not only the label beneath it: `aria-valuenow` is
        // what a screen reader is told the control is currently set to.
        expect(knob.getAttribute('aria-valuenow')).toBe('20');

        fireEvent.pointerUp(knob, { pointerId: 4 });

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track pan']);
        });
        expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.pan).toBe(20);

        await undo();
        expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.pan).toBe(0);
        expect(within(strip()).getByText('C')).toBeTruthy();
    });

    /**
     * A fader ride *is* the automation, not a value that happens to land at the
     * end of one. Every DAW that records mixer moves records the ride and then
     * offers to thin it — Pro Tools writes "a series of very small steps" and
     * ships Degree of Thinning; Live warns about envelopes with many
     * breakpoints "e.g., after recording automation" and ships Simplify
     * Envelope; REAPER ships point reduction; Logic records "any controller
     * movements" as nodes. This repo already agrees:
     * `flushPendingPoints.ts` thins on flush precisely so "a full-rate
     * fader/MIDI ride does not persist raw into project truth".
     *
     * Splitting the gesture from its commit must not throw the gesture away.
     */
    it('records the shape of a fader ride in touch mode, not just where it stopped', async () => {
        armGainAutomation('touch');
        render(<MixerStripRow />);

        rideFaderInAVee(screen.getByRole('slider', { name: 'Lead Vocal gain' }));

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });

        const points = recordedGainPoints();
        // The vertex is the ride. A lane holding only the release value cannot
        // contain it, and RDP keeps it because it is the turn.
        const vertex = points.find((point) => point.beat === 3);
        // Beat 3 is the bottom of the V (raw gain 0.2, the same value the
        // ceiling-sensitivity recalculation above uses), so the vertex lands
        // at the same 0.2 the other drag test settles on.
        expect(vertex?.value).toBeCloseTo(0.2, 5);
        // The ride spans the beats it was performed over rather than collapsing
        // onto the release beat.
        expect(points.filter((point) => point.beat >= 1 && point.beat <= 5).length).toBeGreaterThanOrEqual(3);
    });

    it('records the shape of a fader ride in write mode, not just where it stopped', async () => {
        armGainAutomation('write');
        render(<MixerStripRow />);

        rideFaderInAVee(screen.getByRole('slider', { name: 'Lead Vocal gain' }));

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });
        // Write mode holds its pass in the recording buffer until the transport
        // stops — that is where its flush lives, not on release.
        stopAutomationRecording();

        const points = recordedGainPoints();
        const vertex = points.find((point) => point.beat === 3);
        // Beat 3 is the bottom of the V (raw gain 0.2, the same value the
        // ceiling-sensitivity recalculation above uses), so the vertex lands
        // at the same 0.2 the other drag test settles on.
        expect(vertex?.value).toBeCloseTo(0.2, 5);
        expect(points.filter((point) => point.beat >= 1 && point.beat <= 5).length).toBeGreaterThanOrEqual(3);
    });

    /**
     * `releaseGainAutomation` fires synchronously on pointerup while the commit
     * that follows it is a dispatch — so a commit that records automation lands
     * *after* the release and re-arms the lane. `releaseTouchAutomation.ts`
     * exists to stop exactly that: a lane left armed keeps being skipped by
     * `applyAutomation` and the engine drifts off the curve until transport
     * stop.
     */
    it('leaves touch automation released after the gain commit has settled', async () => {
        armGainAutomation('touch');
        render(<MixerStripRow />);

        rideFaderInAVee(screen.getByRole('slider', { name: 'Lead Vocal gain' }));

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track gain']);
        });

        expect(isRecordingAutomation(TRACK_ID, 'gain')).toBe(false);
    });

    /**
     * The commit is asynchronous, so handing the display back to project truth
     * at dispatch time shows the pre-gesture value until the write lands — the
     * fader visibly snaps back for a frame at the end of every move.
     */
    it('does not snap the fader back to its pre-gesture value while the commit is in flight', async () => {
        render(<MixerStripRow />);

        const fader = screen.getByRole('slider', { name: 'Lead Vocal gain' });
        const cap = fader.querySelector('[data-role="fader-cap"]')!;
        fireEvent.pointerDown(cap, { button: 0, pointerId: 6, clientY: 50 });
        fireEvent.pointerMove(fader, { pointerId: 6, clientY: faderClientYForGain(0.4) });
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.4, 5);

        fireEvent.pointerUp(fader, { pointerId: 6 });

        // Read before awaiting anything: this is the frame the user sees between
        // releasing the fader and the write landing.
        expect(storedTrack()?.gain).toBeCloseTo(0.8, 5);
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.4, 5);
        expect(within(strip()).getByText('−8.0')).toBeTruthy();

        await vi.waitFor(() => {
            expect(storedTrack()?.gain).toBeCloseTo(0.4, 5);
        });
        expect(Number(fader.getAttribute('aria-valuenow'))).toBeCloseTo(0.4, 5);
    });

    /**
     * A hand on the M button during a mix is a performance, not an edit, and
     * `actionHistoryStore` is not a local scratchpad — it is an Automerge slot
     * of the *root* document, shared with every peer, capped at 200 and evicting
     * oldest first. A mixing pass measured at 7 entries, 6 of them toggles,
     * therefore spends a collaborator's 50-entry panel in about seven passes and
     * pushes their structural entries toward eviction, which revokes their
     * replay capability for the ones that vanish.
     *
     * So the toggle is dispatched with `skipUndo`: the write still runs inside
     * the Automerge transaction, so it syncs, persists and merges exactly as
     * before — only the history claim is declined.
     */
    it('mutes through the transaction without spending a shared history entry', async () => {
        render(<MixerStripRow />);

        fireEvent.click(screen.getByTestId(`channel-mute-${TRACK_ID}`));

        await vi.waitFor(() => {
            expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.muted).toBe(true);
        });
        expect(undoLabels()).toEqual([]);
        expect(sharedHistoryLabels).toEqual([]);

        // The button reflects it, so the toggle is not merely unrecorded — it
        // landed everywhere a peer would see it.
        expect(within(strip()).getByRole('button', { name: 'Unmute' })).toBeTruthy();
    });

    it('solos and solo-safes through the transaction without spending a shared history entry', async () => {
        render(<MixerStripRow />);

        fireEvent.click(screen.getByTestId(`channel-solo-${TRACK_ID}`), { metaKey: true });
        await vi.waitFor(() => {
            expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.soloed).toBe(true);
        });

        openStripMenu();
        fireEvent.click(screen.getByText('Solo Safe'));
        await vi.waitFor(() => {
            expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.soloSafe).toBe(true);
        });

        expect(undoLabels()).toEqual([]);
        expect(sharedHistoryLabels).toEqual([]);
    });

    /**
     * The handlers stay `undoable: true`. Declining the entry is the *surface's*
     * decision, so a mute the assistant or the command list issues is still an
     * edit and still reversible — which is the half of this that a blanket
     * `undoable: false` on the handler would have thrown away.
     */
    it('still records a mute issued as an ordinary action rather than as a performance', async () => {
        await executeAppAction({
            type: 'muteTrack',
            payload: { trackId: TRACK_ID, muted: true, expectedMuted: false },
        });

        expect(undoLabels()).toEqual(['Mute track']);
        expect(sharedHistoryLabels).toEqual(['Mute track']);

        await undo();
        expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.muted).toBe(false);
    });

    it('records a strip colour change and gives it back on undo', async () => {
        render(<MixerStripRow />);

        openStripMenu();
        const swatches = screen.getAllByLabelText(/^Set color /);
        fireEvent.click(swatches[1]!);

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track color']);
        });

        await undo();
        expect(trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID)?.color).toBe('#ff0000');
    });

    it("presses only the chip of the track's own colour in the strip menu", async () => {
        const chosen = 2;
        render(<MixerStripRow />);
        openStripMenu();
        fireEvent.click(screen.getAllByRole('button', { name: /^Set color / })[chosen]!);
        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track color']);
        });

        openStripMenu();
        const pressed = screen
            .getAllByRole('button', { name: /^Set color / })
            .map((chip) => chip.getAttribute('aria-pressed'));

        expect(pressed).toEqual(pressed.map((_, index) => String(index === chosen)));
        expect(pressed.length).toBeGreaterThan(chosen);
    });

    it('records an output change from the Out picker and gives it back on undo and redo', async () => {
        addBus();
        workspaceStore.set({ ...defaultWorkspaceState, mixerRoutingShown: true });
        render(<MixerStripRow />);

        fireEvent.keyDown(within(strip()).getByRole('button', { name: 'Master' }), { key: 'Enter' });
        fireEvent.click(screen.getByRole('menuitemradio', { name: BUS_NAME }));

        await vi.waitFor(() => {
            expect(undoLabels()).toEqual(['Set track output']);
        });
        expect(storedOutputId()).toBe(BUS_ID);

        await undo();
        expect(storedOutputId()).toBe('master');
        await vi.waitFor(() => {
            expect(within(strip()).getByRole('button', { name: 'Master' })).toBeInTheDocument();
        });

        await redo();
        expect(storedOutputId()).toBe(BUS_ID);
        await vi.waitFor(() => {
            expect(within(strip()).getByRole('button', { name: BUS_NAME })).toBeInTheDocument();
        });
    });

    describe('insert rows', () => {
        const notify = vi.fn<(event: string, payload: unknown) => Promise<undefined>>(async () => undefined);

        beforeEach(() => {
            activeNotificationEmit = notify;
            // A chain edit reads the mirror's promise. With no native session it settles as skipped.
            vi.mocked(mirrorDeviceChainDelta).mockResolvedValue({ outcome: 'skipped', reason: 'no session' });
            const devices = ['Delay', 'Chorus'].map((name) => ({
                id: `insert-${name}`,
                name,
                type: `builtin-${name.toLowerCase()}`,
                bypassed: false,
                parameterValues: {},
            }));
            trackStore.set({
                ...trackStore.value!,
                tracks: trackStore.value!.tracks.map((track) => {
                    if (track.id !== TRACK_ID) {
                        return track;
                    }
                    return { ...track, devices };
                }),
            });
            workspaceStore.set({ ...defaultWorkspaceState, mixerInsertsShown: true });
        });

        afterEach(() => {
            vi.mocked(mirrorDeviceChainDelta).mockReset();
        });

        /** The chain the engine was last asked to carry. */
        function mirroredInsertNames(): string[] | undefined {
            return vi.mocked(mirrorDeviceChainDelta).mock.lastCall?.[0].after.devices.map((device) => device.name);
        }

        function storedInserts(): Array<{ name: string; bypassed: boolean }> {
            const track = trackStore.value?.tracks.find((candidate) => candidate.id === TRACK_ID);
            return (track?.devices ?? []).map(({ name, bypassed }) => ({ name, bypassed }));
        }

        function storedInsertNames(): string[] {
            return storedInserts().map((insert) => insert.name);
        }

        function insertRow(name: string): HTMLElement {
            return within(strip()).getByRole('button', { name });
        }

        /** Carries a row to another by the pointer, as the browser would. */
        function dragRow(from: string, to: string): void {
            const data = new Map<string, string>();
            const dataTransfer = {
                setData: (type: string, value: string) => data.set(type, value),
                getData: (type: string) => data.get(type) ?? '',
            };
            fireEvent.dragStart(insertRow(from), { dataTransfer });
            fireEvent.drop(insertRow(to), { dataTransfer });
        }

        it.each([
            {
                route: 'the row menu',
                move: () => {
                    fireEvent.contextMenu(insertRow('Chorus'));
                    fireEvent.click(screen.getByRole('menuitem', { name: 'Move Up' }));
                },
            },
            { route: 'drag and drop', move: () => dragRow('Delay', 'Chorus') },
        ])('warns when a reorder by $route fails after it is committed', async ({ move }) => {
            render(<MixerStripRow />);
            vi.mocked(initializeTrackStripFromSnapshot).mockReturnValueOnce({
                acceptance: 'rejected',
                application: 'not-applied',
                reason: 'The engine refused the chain.',
            });

            move();

            await vi.waitFor(() => {
                expect(notify).toHaveBeenCalledExactlyOnceWith('ui.notify', {
                    message: 'The device was moved in the project, but completion needs attention.',
                    level: 'warning',
                    action: undefined,
                });
            });
            expect(storedInsertNames()).toEqual(['Chorus', 'Delay']);
        });

        it('warns when a bypass fails after it is committed', async () => {
            render(<MixerStripRow />);
            macroStore.set({ macros: [], recording: true, currentRecording: [] });
            const macroWrite = vi.spyOn(macroStore, 'set').mockImplementationOnce(() => {
                throw new Error('The macro recorder refused the step.');
            });

            fireEvent.doubleClick(insertRow('Delay'));

            await vi.waitFor(() => {
                expect(notify).toHaveBeenCalledExactlyOnceWith('ui.notify', {
                    message: 'The device bypass was changed in the project, but completion needs attention.',
                    level: 'warning',
                    action: undefined,
                });
            });
            expect(storedInserts()[0]).toEqual({ name: 'Delay', bypassed: true });
            macroWrite.mockRestore();
        });

        it('bypasses an insert in one undo step on a double click of its row', async () => {
            render(<MixerStripRow />);

            const row = insertRow('Delay');
            fireEvent.click(row);
            fireEvent.click(row);
            fireEvent.doubleClick(row);

            await vi.waitFor(() => {
                expect(storedInserts()[0]).toEqual({ name: 'Delay', bypassed: true });
            });
            expect(undoLabels()).toHaveLength(1);
            await vi.waitFor(() => {
                expect(insertRow('Delay')).toHaveAccessibleDescription('Bypassed');
            });
            expect(notify).not.toHaveBeenCalled();

            await undo();
            expect(storedInserts()[0]).toEqual({ name: 'Delay', bypassed: false });
        });

        it('removes an insert from the keyboard and brings it back on undo', async () => {
            render(<MixerStripRow />);
            const chain = structuredClone(storedTrack()?.devices);

            const row = insertRow('Delay');
            row.focus();
            fireEvent.keyDown(row, { key: 'F10', shiftKey: true });
            expect(screen.queryByText('Remove Channel')).toBeNull();
            fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));

            await vi.waitFor(() => {
                expect(storedInsertNames()).toEqual(['Chorus']);
            });
            await vi.waitFor(() => {
                expect(insertRow('Chorus')).toHaveFocus();
            });

            await undo();
            expect(storedInsertNames()).toEqual(['Delay', 'Chorus']);
            expect(storedTrack()?.devices).toEqual(chain);
            expect(mirroredInsertNames()).toEqual(['Delay', 'Chorus']);
            expect(notify).not.toHaveBeenCalled();
            await vi.waitFor(() => {
                expect(insertRow('Delay')).toBeInTheDocument();
            });
        });

        it('leaves the focus on the inserts after a Remove from a menu the pointer opened', async () => {
            render(<MixerStripRow />);

            fireEvent.contextMenu(insertRow('Delay'));
            fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
            const inserts = within(strip()).getByRole('region', { name: 'Inserts' });

            await vi.waitFor(() => {
                expect(inserts).toHaveFocus();
            });
            expect(storedInsertNames()).toEqual(['Chorus']);
            // The strip takes Space for itself only when the key is pressed on the strip.
            expect(fireEvent.keyDown(inserts, { key: ' ' })).toBe(true);
        });

        it.each([
            { moved: 'Chorus', entry: 'Move Up' },
            { moved: 'Delay', entry: 'Move Down' },
        ])('$entry from the menu of $moved reorders the chain in one undo step', async ({ moved, entry }) => {
            render(<MixerStripRow />);
            const chain = structuredClone(storedTrack()?.devices);

            fireEvent.contextMenu(insertRow(moved));
            expect(screen.queryByText('Remove Channel')).toBeNull();
            fireEvent.click(screen.getByRole('menuitem', { name: entry }));

            await vi.waitFor(() => {
                expect(storedInsertNames()).toEqual(['Chorus', 'Delay']);
            });
            expect(undoLabels()).toHaveLength(1);
            // The menu holds the focus until the row is in its new place, then gives it back.
            await vi.waitFor(() => {
                expect(insertRow(moved)).toHaveFocus();
            });
            expect(screen.queryByRole('menu')).not.toBeInTheDocument();

            await undo();
            expect(storedInsertNames()).toEqual(['Delay', 'Chorus']);
            expect(storedTrack()?.devices).toEqual(chain);
            expect(mirroredInsertNames()).toEqual(['Delay', 'Chorus']);
            expect(notify).not.toHaveBeenCalled();
        });
    });
});
