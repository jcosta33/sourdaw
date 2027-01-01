import { createHash } from 'node:crypto';

import { type ReactNode } from 'react';

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asBaseAudioContext, createMockAudioContext, MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type Track } from '#/modules/Arrangement/stores';
import { defaultEngineRtDiagnosticsState, engineRtDiagnosticsStore } from '#/modules/AudioEngine/stores';
import { type ModulationStoreState } from '#/modules/Automation/stores';
import { setModulationDependencies } from '#/modules/Automation/useCases';
import { externalPluginTailStore } from '#/modules/PluginHost/stores';
import { isNativeProjectRuntimeAvailable } from '#/modules/Project/useCases';
import { measureIntegratedLoudness } from '#/utils/audioMetering/measureIntegratedLoudness';
import { measureTruePeak } from '#/utils/audioMetering/measureTruePeak';

import { installStemSpoolStorage } from '../../../__tests__/installStemSpoolStorage';
import { type ExportByteWriter, type ExportEncodeResult } from '../../../models/ExportAudioSource';
import { loadExportSettings } from '../../../useCases/loadExportSettings';
import * as normalizationUseCase from '../../../useCases/normalizeExportBuffer';
import { renderToClip } from '../../../useCases/renderToClip';
import { saveExportSettings } from '../../../useCases/saveExportSettings';
import { ExportDialog } from '../ExportDialog';
import { useDetectedTail } from '../useDetectedTail';

type TrackStoreSubscribe = (typeof import('#/modules/Arrangement/stores'))['trackStore']['subscribe'];

type TestClip = {
    id: string;
    trackId: string;
    name: string;
    startBeat: number;
    endBeat: number;
    type: 'audio';
    audioBufferId?: string;
    fadeInBeats: number;
    fadeOutBeats: number;
    gain: number;
    color: string;
    locked: boolean;
    muted: boolean;
};

type TestTrack = {
    id: string;
    name: string;
    kind: Track['kind'];
    clips: TestClip[];
    muted?: boolean;
    disabled?: boolean;
    sends?: Track['sends'];
    freezeState?: Track['freezeState'];
};

type TestTrackStoreState = {
    tracks: TestTrack[];
    selectedTrackId: string | null;
    ghostClips: TestClip[];
};

type TestStore<TData> = {
    value: TData;
};

type TestTrackStore = TestStore<TestTrackStoreState> & {
    subscribe: TrackStoreSubscribe;
};

type TestTransportState = {
    loopStart: number;
    loopEnd: number;
};

type TestClipSelectionState = {
    marqueeSelection: null;
};

type TestAutomationState = {
    lanes: Array<{ trackId: string; parameterId: string; enabled: boolean }>;
};

type TestSoloModeState = {
    soloMode: 'sip' | 'pfl';
};

type TestMidiNote = { id: string };

type TestMidiState = {
    notesByClipId: Record<string, TestMidiNote[]>;
};

type TestToasterPatternOutsideArrangement = { trackId: string; trackName: string; deviceName: string };

type WavEncoder = (typeof import('../../../repositories/audioEncoders/wavEncoder'))['audioBufferToWav'];
type Mp3Encoder = (typeof import('../../../useCases/audioBufferToMp3'))['audioBufferToMp3'];
type FlacEncoder = (typeof import('../../../repositories/audioEncoders/flacEncoder'))['audioBufferToFlac'];
type RenderOffline = (typeof import('#/modules/AudioEngine/useCases'))['renderOffline'];
type ExportStems = (typeof import('#/modules/AudioEngine/useCases'))['exportStems'];
type DetectRenderTail = (typeof import('#/modules/AudioEngine/useCases'))['getAutoDetectedTailSeconds'];
type RestoreAudioBuffers = (typeof import('#/modules/AudioEngine/useCases'))['restoreCachedAudioBuffersFromIdb'];
type EncodeWav = (...args: Parameters<WavEncoder>) => Promise<Uint8Array>;
type EncodeMp3 = (...args: Parameters<Mp3Encoder>) => Promise<Uint8Array>;
type EncodeFlac = (...args: Parameters<FlacEncoder>) => Promise<Uint8Array>;
type EncodeOgg = (
    source: Parameters<WavEncoder>[0],
    progress: Parameters<WavEncoder>[2],
    writer: ExportByteWriter,
    signal?: AbortSignal
) => Promise<ExportEncodeResult>;
type Commit = () => Promise<void>;
type OfflineRenderOptions = Parameters<RenderOffline>[0];
type Deferred<TValue> = {
    promise: Promise<TValue>;
    resolve: (value: TValue) => void;
    reject: (error: Error) => void;
};

type ExportDialogMocks = {
    audioContext: BaseAudioContext | null;
    encodeWav: ReturnType<typeof vi.fn<EncodeWav>>;
    encodeMp3: ReturnType<typeof vi.fn<EncodeMp3>>;
    encodeFlac: ReturnType<typeof vi.fn<EncodeFlac>>;
    encodeVorbis: ReturnType<typeof vi.fn<EncodeOgg>>;
    encodeOpus: ReturnType<typeof vi.fn<EncodeOgg>>;
    /** The gain the next WAV, MP3 or FLAC writer says it applied to keep its file from clipping. */
    resolveOverGain: ReturnType<typeof vi.fn<() => number>>;
    commit: ReturnType<typeof vi.fn<Commit>>;
    getAudioContext: ReturnType<typeof vi.fn<() => BaseAudioContext | null>>;
    getAutoDetectedTailSeconds: ReturnType<typeof vi.fn>;
    engineSampleRateOf: ReturnType<
        typeof vi.fn<(diagnostics: { nativeEngineObserved: boolean } | null) => number | null>
    >;
    isExportActive: ReturnType<typeof vi.fn<() => boolean>>;
    listToasterPatternsOutsideArrangement: ReturnType<
        typeof vi.fn<(input: unknown) => TestToasterPatternOutsideArrangement[]>
    >;
    loggerError: ReturnType<typeof vi.fn>;
    loggerWarn: ReturnType<typeof vi.fn>;
    midiStore: TestStore<TestMidiState>;
    notifyUser: ReturnType<typeof vi.fn>;
    refreshExternalPluginTails: ReturnType<typeof vi.fn<() => Promise<void>>>;
    renderOffline: ReturnType<typeof vi.fn<RenderOffline>>;
    restoreCachedAudioBuffersFromIdb: ReturnType<typeof vi.fn<RestoreAudioBuffers>>;
    selectNativeAudioExportFile: ReturnType<typeof vi.fn>;
    trackStore: TestTrackStore;
    transportStore: TestStore<TestTransportState>;
    useStore: ReturnType<typeof vi.fn<(store: TestStore<unknown>, defaultValue?: unknown) => unknown>>;
    clipSelectionStore: TestStore<TestClipSelectionState>;
    automationStore: TestStore<TestAutomationState>;
    modulationStore: TestStore<ModulationStoreState | null>;
    soloModeStore: TestStore<TestSoloModeState>;
    writeNativeAudioMixdownFile: ReturnType<
        typeof vi.fn<(input: { bytes: Uint8Array; format: string; selectedFilePath: string }) => Promise<void>>
    >;
    exportStems: ReturnType<typeof vi.fn<ExportStems>>;
    registerReportPair: ReturnType<typeof vi.fn<(audioName: string, reportName: string) => void>>;
    selectNativeAudioExportDirectory: ReturnType<typeof vi.fn>;
    writeNativeAudioStemFile: ReturnType<
        typeof vi.fn<(input: { bytes: Uint8Array; directoryPath: string; fileName: string }) => Promise<void>>
    >;
};

const mocks = vi.hoisted((): ExportDialogMocks => {
    const trackStore: TestTrackStore = {
        value: { tracks: [], selectedTrackId: null, ghostClips: [] },
        subscribe: vi.fn<TrackStoreSubscribe>((_callback) => () => {}),
    };
    const transportStore: TestStore<TestTransportState> = {
        value: { loopStart: 0, loopEnd: 0 },
    };
    const clipSelectionStore: TestStore<TestClipSelectionState> = {
        value: { marqueeSelection: null },
    };
    const automationStore: TestStore<TestAutomationState> = { value: { lanes: [] } };
    const modulationStore: TestStore<ModulationStoreState | null> = { value: null };
    const soloModeStore: TestStore<TestSoloModeState> = { value: { soloMode: 'sip' } };
    const midiStore: TestStore<TestMidiState> = { value: { notesByClipId: {} } };

    return {
        audioContext: null,
        encodeWav: vi.fn<EncodeWav>(),
        encodeMp3: vi.fn<EncodeMp3>(),
        encodeFlac: vi.fn<EncodeFlac>(),
        encodeVorbis: vi.fn<EncodeOgg>(async (_source, _progress, writer) => {
            await writer.write(new Uint8Array([10]));
            return { overGain: 1 };
        }),
        encodeOpus: vi.fn<EncodeOgg>(async (_source, _progress, writer) => {
            await writer.write(new Uint8Array([11]));
            return { overGain: 1 };
        }),
        resolveOverGain: vi.fn<() => number>(() => 1),
        commit: vi.fn<Commit>(async () => {}),
        getAudioContext: vi.fn<() => BaseAudioContext | null>(() => null),
        getAutoDetectedTailSeconds: vi.fn(() => ({ seconds: 2, uncappedSeconds: 2, clamped: false })),
        // Stands in for the diagnostics-to-rate rule: an observed engine renders at 48 kHz.
        engineSampleRateOf: vi.fn((diagnostics: { nativeEngineObserved: boolean } | null) =>
            diagnostics?.nativeEngineObserved ? 48_000 : null
        ),
        isExportActive: vi.fn(() => false),
        listToasterPatternsOutsideArrangement: vi.fn<(input: unknown) => TestToasterPatternOutsideArrangement[]>(
            () => []
        ),
        loggerError: vi.fn(),
        loggerWarn: vi.fn(),
        midiStore,
        notifyUser: vi.fn(),
        refreshExternalPluginTails: vi.fn<() => Promise<void>>(async () => {}),
        renderOffline: vi.fn<RenderOffline>(),
        restoreCachedAudioBuffersFromIdb: vi.fn<RestoreAudioBuffers>(),
        selectNativeAudioExportFile: vi.fn(),
        trackStore,
        transportStore,
        useStore: vi.fn((store: TestStore<unknown>, defaultValue?: unknown) => store.value ?? defaultValue),
        clipSelectionStore,
        automationStore,
        modulationStore,
        soloModeStore,
        writeNativeAudioMixdownFile: vi.fn(),
        exportStems: vi.fn<ExportStems>(),
        registerReportPair: vi.fn<(audioName: string, reportName: string) => void>(),
        selectNativeAudioExportDirectory: vi.fn(),
        writeNativeAudioStemFile:
            vi.fn<(input: { bytes: Uint8Array; directoryPath: string; fileName: string }) => Promise<void>>(),
    };
});

const audioBufferToMp3 = mocks.encodeMp3;
const audioBufferToFlac = mocks.encodeFlac;

function initializeNativeWriterMocks(): void {
    mocks.commit.mockReset().mockResolvedValue(undefined);
    mocks.writeNativeAudioMixdownFile.mockReset().mockResolvedValue(undefined);
    mocks.writeNativeAudioStemFile.mockReset().mockResolvedValue(undefined);
}

vi.mock('#/components/ui/dialog', () => ({
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    // The corner close belongs to the real dialog; here only the footer's keys are under test.
    DialogClose: () => null,
    DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: {
        error: mocks.loggerError,
        warn: mocks.loggerWarn,
    },
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: mocks.useStore,
}));

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        readSoloWithheldPadTrackIds: actual.readSoloWithheldPadTrackIds,
        readSoloPadWithholding: actual.readSoloPadWithholding,
        getHeldClips: actual.getHeldClips,
        sanitizeTrackSnapshot: vi.fn(),
        isFrozenTrackRefusingRecording: actual.isFrozenTrackRefusingRecording,
        clampDeviceParamWrite: actual.clampDeviceParamWrite,
        clipHasActiveGainEnvelope: actual.clipHasActiveGainEnvelope,
        deriveEffectiveAudibility: actual.deriveEffectiveAudibility,
        deriveVcaMultiplier: actual.deriveVcaMultiplier,
        findActiveVcaTrack: actual.findActiveVcaTrack,
        getGainEnvelopeSeries: actual.getGainEnvelopeSeries,
        shouldCreateLiveTrackStrip: actual.shouldCreateLiveTrackStrip,
        activeRecordingRef: { current: [] },
        readMusicalRangeInputs: vi.fn(() => []),
        defaultTrackState: { tracks: [], selectedTrackId: null, ghostClips: [] },
        trackStore: mocks.trackStore,
        defaultClipSelectionState: { selectedClipId: null, selectedClipIds: [], marqueeSelection: null },
        clipSelectionStore: mocks.clipSelectionStore,
        defaultSoloModeState: { soloMode: 'sip' },
        soloModeStore: mocks.soloModeStore,
        // Not exercised by this spec — stubbed only because this spec's module graph
        // reaches these transitively (through unrelated use cases that share the
        // barrel) and the widened barrel-mock-coverage gate (`stores`) treats every
        // reachable import as required, even one only read inside a function body
        // this spec's tests never call.
        persistDeviceParam: vi.fn(),
        readMusicalRange: vi.fn(),
        resolveEligibleDeviceWriteTarget: vi.fn(),
        getTrackEligibility: vi.fn(),
        gainEnvelopeStore: { value: null },
        warpStateStore: { value: null },
        getWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').getWarpState>(() => ({
            enabled: false,
            markers: [],
            stretchMode: 'repitch',
            originalTempo: null,
        })),
        getStoredWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').getStoredWarpState>(() => undefined),
        setWarpState: vi.fn<typeof import('#/modules/Arrangement/stores').setWarpState>(() => {
            throw new Error('Unexpected warp-state mutation in this fixture');
        }),
        addWarpMarker: vi.fn<typeof import('#/modules/Arrangement/stores').addWarpMarker>(() => {
            throw new Error('Unexpected warp-marker mutation in this fixture');
        }),
        markerStore: { value: null },
        resolveEligibleClipWriteTarget: vi.fn(),
        updateClipInStore: vi.fn(),
        appendClipToTrack: vi.fn(),
        takeLaneStore: { value: null },
        vcaGroupStore: { value: null },
        adjustmentLayerStore: { value: null },
    };
});

vi.mock('#/modules/MIDI/stores', async (importOriginal) => {
    const {
        frozenMidiTakeOccurrenceOriginBeat,
        frozenMidiTakeRepeats,
        frozenMidiTakeSourceBeat,
        isFrozenMidiTakeSource,
        isValidMidiNoteExpression,
        projectFrozenMidiTakeWindow,
        resolveFrozenMidiControllerPasses,
        sanitizeMidiStoreState,
        selectMidiNotesForRecordingPass,
    } = await importOriginal<typeof import('#/modules/MIDI/stores')>();
    return {
        frozenMidiTakeOccurrenceOriginBeat,
        frozenMidiTakeRepeats,
        frozenMidiTakeSourceBeat,
        projectFrozenMidiTakeWindow,
        resolveFrozenMidiControllerPasses,
        selectMidiNotesForRecordingPass,
        isFrozenMidiTakeSource,
        isValidMidiNoteExpression,
        sanitizeMidiStoreState,
        defaultMidiStoreState: { notesByClipId: {} },
        midiStore: mocks.midiStore,
        // Not exercised by this spec — stubbed only because this spec's module graph
        // reaches these transitively (through unrelated use cases that share the
        // barrel), same reasoning as the Arrangement/stores stubs above.
        isValidMidiProbabilitySeed: vi.fn(),
        chordTrackStore: { value: null },
        grooveTemplateStore: { value: null },
    };
});

// Fully mocked (not spread from importOriginal): the real barrel reaches
// toasterSubscriber → AudioEngine/useCases (already exhaustively mocked
// above), so loading it for real here would require widening that mock too.
vi.mock('#/modules/Toaster/useCases', () => ({
    compileToasterTrackStackActions: vi.fn(),
    getDefaultPadNames: vi.fn(),
    getToasterPresetDeviceState: vi.fn(),
    prepareOfflineToaster: vi.fn(),
    projectToasterKitToNativePatch: vi.fn(),
    initToasterSubscribers: vi.fn(),
    initToasterKitPersistence: vi.fn(),
    getToasterPresets: vi.fn(),
    setToasterGrooveAssignmentExecutor: vi.fn(),
    listToasterPatternsOutsideArrangement: mocks.listToasterPatternsOutsideArrangement,
}));

// Only the refresh is replaced: one case loads the real AudioEngine, which needs the
// rest of this barrel. The refresh's own behaviour is pinned in PluginHost; this spec
// observes only when the dialog asks for it.
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    refreshExternalPluginTails: mocks.refreshExternalPluginTails,
}));

vi.mock('#/modules/Automation/stores', () => ({
    automationStore: mocks.automationStore,
    // Not exercised by this spec — stubbed for the same reason as above.
    modulationStore: mocks.modulationStore,
}));

// Export assertions spy through the `mocks.*` bindings below; every other
// AudioEngine key in this factory is an unread graph-coverage stub (`vi.fn()`
// and `AudioEngineToken: {}`).
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        isNativeProgrammeOutputOwned: () => false,
        setTrackVcaMultiplier: vi.fn(),
        requestNativeLiveClipMove: vi.fn(),
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        acceptsSidechainInput: actual.acceptsSidechainInput,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        hostsPadOutputs: actual.hostsPadOutputs,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        isMidiTransformDevice: actual.isMidiTransformDevice,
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
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
        openCachedAudioBufferHold: vi.fn(() => {
            throw new Error('Unexpected audio buffer residency hold in this fixture');
        }),
        captureOfflineRenderProjectSource: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        captureOfflineRenderRuntimeInput: vi.fn(() => {
            throw new Error('Unexpected selection render capture in this fixture');
        }),
        builtinSynthVoice: { read: vi.fn() },
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        cancelExport: vi.fn(),
        exportStems: async (options: Parameters<ExportStems>[0]) => {
            const stems: Map<string, AudioBuffer> = await mocks.exportStems(options);
            await options.onStemPlan?.([...stems.keys()], STEM_SHAPE);
            let index = 0;
            for (const [id, buffer] of stems) {
                await options.onStem?.(id, buffer, index++, stems.size);
            }
            return new Map();
        },
        getAudioContext: mocks.getAudioContext,
        getAutoDetectedTailSeconds: mocks.getAutoDetectedTailSeconds,
        engineSampleRateOf: mocks.engineSampleRateOf,
        isExportActive: mocks.isExportActive,
        renderOffline: async (options: Parameters<RenderOffline>[0]) => {
            const buffer = await mocks.renderOffline(options);
            await options.onRendered?.(buffer);
            return buffer;
        },
        restoreCachedAudioBuffersFromIdb: mocks.restoreCachedAudioBuffersFromIdb,
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        ensureBusStrip: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getEngineState: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeSend: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        stopInputMonitoring: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});

// UI controllers retain their encoding pause points. The connected memory and codec specs own
// real streaming allocations, packet boundaries and bytes; these controllers teach each UI outcome.
vi.mock('../../../repositories/audioEncoders/wavEncoder', () => ({
    audioBufferToWav: async (
        buffer: Parameters<EncodeWav>[0],
        depth: Parameters<EncodeWav>[1],
        onProgress: Parameters<EncodeWav>[2],
        dither: Parameters<EncodeWav>[3],
        writer?: ExportByteWriter
    ) => {
        const bytes = await mocks.encodeWav(buffer, depth, onProgress, dither);
        writer?.checkCancelled?.();
        if (writer) {
            await writer.write(bytes);
            return { overGain: mocks.resolveOverGain() };
        }
        return bytes.buffer;
    },
}));
vi.mock('../../../useCases/audioBufferToMp3', () => ({
    audioBufferToMp3: async (
        buffer: Parameters<EncodeMp3>[0],
        rate: Parameters<EncodeMp3>[1],
        progress: Parameters<EncodeMp3>[2],
        dither: Parameters<EncodeMp3>[3],
        metadata: Parameters<EncodeMp3>[4],
        writer?: ExportByteWriter
    ) => {
        const bytes: Uint8Array = await mocks.encodeMp3(buffer, rate, progress, dither, metadata);
        writer?.checkCancelled?.();
        if (writer) {
            await writer.write(bytes);
            return { overGain: mocks.resolveOverGain() };
        }
        return bytes;
    },
}));
vi.mock('../../../repositories/audioEncoders/flacEncoder', () => ({
    audioBufferToFlac: async (
        buffer: Parameters<EncodeFlac>[0],
        depth: Parameters<EncodeFlac>[1],
        progress: Parameters<EncodeFlac>[2],
        dither: Parameters<EncodeFlac>[3],
        writer?: ExportByteWriter
    ) => {
        const bytes: Uint8Array = await mocks.encodeFlac(buffer, depth, progress, dither);
        writer?.checkCancelled?.();
        if (writer) {
            await writer.write(bytes);
            return { overGain: mocks.resolveOverGain() };
        }
        return bytes;
    },
}));
vi.mock('../../../repositories/audioEncoders/vorbisEncoder', () => ({ audioBufferToVorbis: mocks.encodeVorbis }));
vi.mock('../../../repositories/audioEncoders/opusEncoder', () => ({ audioBufferToOpus: mocks.encodeOpus }));
vi.mock('../../../repositories/audioExport/streamExportToNative', () => ({
    streamExportToNative: async (input: {
        directoryPath?: string;
        selectedFilePath?: string;
        checkCancelled: () => void;
    }) => ({
        async beginFile(name: string) {
            let bytes = new Uint8Array();
            return {
                writer: {
                    checkCancelled: input.checkCancelled,
                    write: async (chunk: Uint8Array) => {
                        const joined = new Uint8Array(bytes.length + chunk.length);
                        joined.set(bytes);
                        joined.set(chunk, bytes.length);
                        bytes = joined;
                    },
                },
                finish: async () => {
                    input.checkCancelled();
                    if (input.directoryPath) {
                        await mocks.writeNativeAudioStemFile({
                            bytes,
                            directoryPath: input.directoryPath,
                            fileName: name,
                        });
                    } else {
                        if (!input.selectedFilePath) {
                            throw new Error('No native export destination was selected.');
                        }
                        const format = name.slice(name.lastIndexOf('.') + 1);
                        if (!format) {
                            throw new Error('Missing native export format.');
                        }
                        await mocks.writeNativeAudioMixdownFile({
                            bytes,
                            selectedFilePath: input.selectedFilePath,
                            format,
                        });
                    }
                    input.checkCancelled();
                },
            };
        },
        registerReportPair: (audioName: string, reportName: string) => {
            input.checkCancelled();
            mocks.registerReportPair(audioName, reportName);
        },
        commit: async (begin: () => void) => {
            input.checkCancelled();
            begin();
            await mocks.commit();
        },
        abort: async () => {},
    }),
}));

// Partial mock: the dialog now also reaches Arrangement's use-case barrel for
// device tail declarations, which pulls in MIDI/Transport consumers that need
// the real module's other exports.
vi.mock('#/modules/Transport/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/stores')>()),
    defaultTransportState: { loopStart: 0, loopEnd: 0 },
    transportStore: mocks.transportStore,
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

vi.mock('../../../useCases/audioExport/selectNativeAudioExportDirectory', () => ({
    selectNativeAudioExportDirectory: mocks.selectNativeAudioExportDirectory,
}));

vi.mock('../../../useCases/audioExport/selectNativeAudioExportFile', () => ({
    selectNativeAudioExportFile: mocks.selectNativeAudioExportFile,
}));

vi.mock('../../../useCases/audioExport/writeNativeAudioMixdownFile', () => ({
    writeNativeAudioMixdownFile: mocks.writeNativeAudioMixdownFile,
}));

vi.mock('../../../useCases/renderToClip', () => ({
    renderToClip: vi.fn(),
}));

vi.mock('#/modules/Project/useCases', () => ({
    isNativeProjectRuntimeAvailable: vi.fn(() => true),
}));

vi.mock('../../../useCases/loadExportSettings', () => ({
    loadExportSettings: vi.fn(() => ({
        formats: ['wav'],
        sampleRate: 44100,
        bitDepth: 24,
        mp3BitRate: 128,
        dither: 'random',
        normalization: 'off',
    })),
}));

vi.mock('../../../useCases/saveExportSettings', () => ({
    saveExportSettings: vi.fn(),
}));

function createClip(input: { id: string; audioBufferId?: string; startBeat?: number; endBeat?: number }): TestClip {
    return {
        id: input.id,
        trackId: 'track-1',
        name: input.id,
        startBeat: input.startBeat ?? 0,
        endBeat: input.endBeat ?? 4,
        type: 'audio',
        audioBufferId: input.audioBufferId,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#ff0000',
        locked: false,
        muted: false,
    };
}

function setProjectClips(clips: TestClip[]): void {
    mocks.trackStore.value = {
        tracks: [
            {
                id: 'track-1',
                name: 'Track 1',
                kind: 'audio',
                clips,
                sends: [],
            },
        ],
        selectedTrackId: 'track-1',
        ghostClips: [],
    };
}

function setProjectTracks(tracks: TestTrack[]): void {
    mocks.trackStore.value = {
        tracks: tracks.map((track) => ({ ...track, sends: track.sends ?? [] })),
        selectedTrackId: tracks[0]?.id ?? null,
        ghostClips: [],
    };
}

async function startRenderToClip(): Promise<number> {
    vi.mocked(renderToClip).mockResolvedValue({ trackId: 'track-1', clipId: 'clip-new', audioBufferId: 'rendered-1' });
    fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));

    await waitFor(() => {
        expect(renderToClip).toHaveBeenCalledTimes(1);
    });
    const renderedWith: { tailSeconds?: unknown } | undefined = mocks.renderOffline.mock.calls[0]?.[0];
    const renderedTail = renderedWith?.tailSeconds;
    if (typeof renderedTail !== 'number') {
        throw new TypeError('expected renderOffline to receive a numeric tailSeconds');
    }
    return renderedTail;
}

function createDeferred<TValue>(): Deferred<TValue> {
    let settle: (value: TValue) => void = () => {
        throw new Error('Deferred was not initialised');
    };
    let fail: (error: Error) => void = () => {
        throw new Error('Deferred was not initialised');
    };
    const promise = new Promise<TValue>((resolve, reject) => {
        settle = resolve;
        fail = reject;
    });
    return { promise, resolve: settle, reject: fail };
}

type RenderCallbacks = Required<Pick<OfflineRenderOptions, 'onProgress' | 'onWarning'>>;

/** A committed export reads finished, once, and nothing re-reports it as cancelled. */
async function expectSucceededExportState(): Promise<void> {
    await waitFor(() => {
        expect(screen.getByText(/Export complete/)).toBeInTheDocument();
    });
    expect(screen.queryByText('Export cancelled.')).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByRole('button', { name: /^close$/i })).toBeInTheDocument();
    expect(mocks.notifyUser.mock.calls.filter((call) => call[1] === 'success')).toHaveLength(1);
    // Outlast the cancelled-state unlock delay: a late reset would land here.
    await new Promise((resolve) => setTimeout(resolve, 1700));
    expect(screen.queryByText('Export cancelled.')).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
}

/** A WAV encoder that finishes its pass: real encoders end by reporting progress 1. */
function encodeWavReportingDone(): void {
    mocks.encodeWav.mockImplementation((_buffer, _depth, onProgress) => {
        onProgress?.(1);
        return Promise.resolve(new Uint8Array([1, 2, 3]));
    });
}

/** A cancelled export reads cancelled, never finished, and hands the dialog back for a new export. */
async function expectCancelledExportState(startButtonName: string | RegExp = /export (mixdown|stems)/i): Promise<void> {
    await waitFor(() => {
        expect(screen.getByText('Export cancelled.')).toBeInTheDocument();
    });
    expect(Number(screen.getByRole('progressbar').getAttribute('aria-valuenow'))).toBeLessThan(100);
    await waitFor(
        () => {
            expect(screen.getByRole('button', { name: startButtonName })).toBeEnabled();
        },
        { timeout: 4000 }
    );
    expect(screen.queryByRole('button', { name: /^close$/i })).not.toBeInTheDocument();
}

async function startMixdownExport(): Promise<void> {
    render(<ExportDialog open={true} onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

    await waitFor(() => {
        expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
    });
}

const podcastEpisode = { title: 'Épisode 🌊', artist: 'José', description: '音楽 et voix' };

function createPodcastFixture(sampleRate = 44100): AudioBuffer {
    const buffer = MockAudioBuffer.create(2, sampleRate, sampleRate);
    for (let channel = 0; channel < 2; channel++) {
        const data = buffer.getChannelData(channel);
        for (let index = 0; index < data.length; index++) {
            data[index] = 0.03 * Math.sin((2 * Math.PI * (channel === 0 ? 1000 : 500) * index) / sampleRate);
        }
    }
    return buffer;
}

function editTarget(name: string): void {
    const targets = screen.getByRole('list', { name: 'Delivery targets' });
    fireEvent.click(within(targets).getByRole('button', { name }));
}

function selectPodcastEpisode(): void {
    editTarget('Podcast RSS MP3');
    fireEvent.change(screen.getByRole('textbox', { name: 'Episode title' }), {
        target: { value: podcastEpisode.title },
    });
    fireEvent.change(screen.getByRole('textbox', { name: 'Artist' }), { target: { value: podcastEpisode.artist } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), {
        target: { value: podcastEpisode.description },
    });
}

function expectPodcastBytes(bytes: Uint8Array, metadata: { title: string; artist: string; description: string }): void {
    const decoder = new TextDecoder();
    expect(Array.from(bytes.subarray(0, 6))).toEqual([73, 68, 51, 4, 0, 0]);
    const sizeAt = (offset: number): number => {
        const values = Array.from(bytes.subarray(offset, offset + 4));
        expect(values.every((value) => value < 128)).toBe(true);
        return values.reduce((size, value) => size * 128 + value, 0);
    };
    const end = 10 + sizeAt(6);
    let offset = 10;
    const frames: Record<string, Uint8Array> = {};
    while (offset < end) {
        const id = decoder.decode(bytes.subarray(offset, offset + 4));
        const size = sizeAt(offset + 4);
        expect(Array.from(bytes.subarray(offset + 8, offset + 10))).toEqual([0, 0]);
        frames[id] = bytes.subarray(offset + 10, offset + 10 + size);
        offset += 10 + size;
    }
    expect(offset).toBe(end);
    expect(Object.keys(frames)).toEqual(['TIT2', 'TPE1', 'COMM']);
    expect(frames.TIT2![0]).toBe(3);
    expect(decoder.decode(frames.TIT2!.subarray(1))).toBe(metadata.title);
    expect(frames.TPE1![0]).toBe(3);
    expect(decoder.decode(frames.TPE1!.subarray(1))).toBe(metadata.artist);
    expect(Array.from(frames.COMM!.subarray(0, 5))).toEqual([3, 117, 110, 100, 0]);
    expect(decoder.decode(frames.COMM!.subarray(5))).toBe(metadata.description);
    expect(bytes.length - end).toBeGreaterThan(1000);
    expect(bytes[end]).toBe(255);
    expect(bytes[end + 1]! & 0xe0).toBe(0xe0);
}

/** The shape the render announces before the first stem; matches the 128-frame stereo stems below. */
const STEM_SHAPE = { frameCount: 128, channelCount: 2 };

describe('ExportDialog', () => {
    // A scaled stem set is held in temporary storage before it is written.
    let stemStorage: ReturnType<typeof installStemSpoolStorage>;

    afterEach(() => stemStorage.restore());

    beforeEach(() => {
        stemStorage = installStemSpoolStorage();
        vi.clearAllMocks();
        mocks.audioContext = asBaseAudioContext(createMockAudioContext());
        mocks.getAudioContext.mockImplementation(() => mocks.audioContext);
        mocks.getAutoDetectedTailSeconds.mockReturnValue({ seconds: 2, uncappedSeconds: 2, clamped: false });
        mocks.restoreCachedAudioBuffersFromIdb.mockResolvedValue(0);
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.wav');
        mocks.renderOffline.mockResolvedValue(MockAudioBuffer.create(2, 128, 44100));
        mocks.encodeWav.mockResolvedValue(new Uint8Array([1, 2, 3]));
        mocks.encodeMp3.mockResolvedValue(new Uint8Array([4, 5, 6]));
        mocks.encodeFlac.mockResolvedValue(new Uint8Array([7, 8, 9]));
        mocks.resolveOverGain.mockReset().mockReturnValue(1);
        initializeNativeWriterMocks();
        mocks.selectNativeAudioExportDirectory.mockResolvedValue('/tmp/sourdaw-stems');
        mocks.automationStore.value = { lanes: [] };
        mocks.soloModeStore.value = { soloMode: 'sip' };
        mocks.midiStore.value = { notesByClipId: {} };
        mocks.listToasterPatternsOutsideArrangement.mockReturnValue([]);
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        setProjectClips([
            createClip({ id: 'clip-1', audioBufferId: 'buffer-1' }),
            createClip({ id: 'clip-2', audioBufferId: 'buffer-2' }),
        ]);
    });

    it('names the title, modes, and primary action by the export task alone', () => {
        render(<ExportDialog open onClose={vi.fn()} />);

        expect(screen.getByRole('heading', { name: 'Export audio' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Mixdown' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Stems' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: 'Render to clip' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Export mixdown' })).toBeInTheDocument();
        expect(screen.queryByText(/The Sourdaw bakery/)).not.toBeInTheDocument();
    });

    it('checks exactly the chosen export type', () => {
        render(<ExportDialog open onClose={vi.fn()} />);
        const checked = () =>
            ['Mixdown', 'Stems', 'Render to clip'].map((name) =>
                screen.getByRole('radio', { name }).getAttribute('aria-checked')
            );
        expect(checked()).toEqual(['true', 'false', 'false']);

        fireEvent.click(screen.getByRole('radio', { name: 'Stems' }));
        expect(checked()).toEqual(['false', 'true', 'false']);

        fireEvent.click(screen.getByRole('radio', { name: 'Render to clip' }));
        expect(checked()).toEqual(['false', 'false', 'true']);

        fireEvent.click(screen.getByRole('radio', { name: 'Mixdown' }));
        expect(checked()).toEqual(['true', 'false', 'false']);
    });

    it.each([
        { group: 'Sample Rate', names: ['44.1k', '48.0k', '88.2k', '96.0k'], chosen: '44.1k', next: '96.0k' },
        { group: 'Bit Depth', names: ['16-bit', '24-bit', '32-bit'], chosen: '24-bit', next: '16-bit' },
        { group: 'Dither', names: ['Random', 'Repeatable', 'Off'], chosen: 'Random', next: 'Off' },
        { group: 'MP3 Quality', names: ['96k', '128k', '192k', '320k'], chosen: '128k', next: '320k' },
        { group: 'Loudness', names: ['As mixed', '−14 LUFS'], chosen: 'As mixed', next: '−14 LUFS' },
    ])('checks only the chosen $group radio and moves the check', ({ group, names, chosen, next }) => {
        render(<ExportDialog open onClose={vi.fn()} />);
        fireEvent.click(screen.getByTestId('export-format-mp3'));
        const radios = () => within(screen.getByRole('radiogroup', { name: group }));
        const checked = () =>
            names.filter((name) => radios().getByRole('radio', { name }).getAttribute('aria-checked') === 'true');
        const unchecked = () =>
            names.filter((name) => radios().getByRole('radio', { name }).getAttribute('aria-checked') === 'false');
        expect(checked()).toEqual([chosen]);
        expect(unchecked()).toEqual(names.filter((name) => name !== chosen));

        fireEvent.click(radios().getByRole('radio', { name: next }));

        expect(checked()).toEqual([next]);
        expect(unchecked()).toEqual(names.filter((name) => name !== next));
    });

    it('moves and chooses with the arrow keys inside a settings group', async () => {
        render(<ExportDialog open onClose={vi.fn()} />);
        const channels = within(screen.getByRole('radiogroup', { name: 'Output channels' }));
        const stereo = channels.getByRole('radio', { name: 'Stereo' });
        act(() => stereo.focus());

        fireEvent.keyDown(stereo, { key: 'ArrowLeft' });

        await waitFor(() => expect(channels.getByRole('radio', { name: 'Mono' })).toBeChecked());
        expect(vi.mocked(saveExportSettings).mock.calls.at(-1)![0]).toMatchObject({ channels: 1 });
    });

    it('writes the shown bit depth when it is chosen again while FLAC hides the stored 32-bit', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['flac'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });
        render(<ExportDialog open onClose={vi.fn()} />);
        expect(screen.getByRole('radio', { name: '24-bit' })).toBeChecked();

        fireEvent.click(screen.getByRole('radio', { name: '24-bit' }));

        expect(vi.mocked(saveExportSettings).mock.calls.at(-1)![0]).toMatchObject({ bitDepth: 24 });
    });

    it.each([
        'Spotify stereo master',
        'Apple Music stereo master',
        'YouTube audio master for video',
        'Podcast RSS MP3',
        'Game Audio PCM',
    ])('shows no line claiming a loudness target for %s in As mixed', (target) => {
        render(<ExportDialog open onClose={vi.fn()} />);
        editTarget(target);

        fireEvent.click(screen.getByRole('radio', { name: 'As mixed' }));

        const section = screen.getByRole('group', { name: 'Format' }).closest('section');
        const lines = Array.from(section?.querySelectorAll('p') ?? [], (line) => line.textContent);
        expect(lines).not.toHaveLength(0);
        expect(lines.filter((line) => /LUFS|peak targets|targets apply|before encoding/i.test(line))).toEqual([]);
    });

    it('lists Custom first and ticks its box whenever no other target is ticked', () => {
        render(<ExportDialog open onClose={vi.fn()} />);
        const targets = within(screen.getByRole('list', { name: 'Delivery targets' }));
        const custom = targets.getByRole('checkbox', { name: 'Export Custom' });
        expect(targets.getAllByRole('checkbox')[0]).toBe(custom);
        expect(custom).toBeChecked();

        fireEvent.click(custom);
        expect(custom).toBeChecked();

        fireEvent.click(targets.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
        expect(custom).not.toBeChecked();

        editTarget('Custom');
        expect(custom).toBeChecked();
        expect(targets.getByRole('checkbox', { name: 'Export Game Audio PCM' })).not.toBeChecked();
    });

    it.each([
        { mode: 'mixdown' as const, suggestedName: /^Sourdaw_Mixdown_\d+\.wav$/, extra: 'none' },
        { mode: 'mixdown' as const, suggestedName: /^Sourdaw_Mixdown_\d+\.zip$/, extra: 'mp3' },
        { mode: 'mixdown' as const, suggestedName: /^Sourdaw_Mixdown_\d+\.zip$/, extra: 'mixed-rates' },
        { mode: 'stems' as const, suggestedName: /^Sourdaw_Stems_\d+\.zip$/, extra: 'none' },
    ])('names the browser $mode destination with $extra', async ({ mode, suggestedName, extra }) => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        mocks.exportStems.mockImplementation(async (options) => {
            await options.onStemPlan?.(['track-1'], STEM_SHAPE);
            await options.onStem?.('track-1', MockAudioBuffer.create(2, 128, 44100), 0, 1);
            return new Map();
        });
        const picker = vi.fn().mockResolvedValue({
            createWritable: async () => ({
                write: async () => {},
                close: async () => {},
                abort: async () => {},
            }),
        });
        vi.stubGlobal('showSaveFilePicker', picker);

        try {
            render(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: '44.1k' }));
            if (extra === 'mp3') {
                fireEvent.click(screen.getByTestId('export-format-mp3'));
            }
            if (extra === 'mixed-rates') {
                fireEvent.click(screen.getByRole('checkbox', { name: 'Export YouTube audio master for video' }));
                fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
                fireEvent.click(screen.getByRole('radio', { name: '44.1k' }));
            }
            if (mode === 'stems') {
                fireEvent.click(screen.getByTestId('export-mode-stems'));
            }
            fireEvent.click(screen.getByRole('button', { name: `Export ${mode}` }));

            await waitFor(() => expect(screen.getByText('Export complete.')).toBeInTheDocument());
            expect(picker).toHaveBeenCalledWith(
                expect.objectContaining({ suggestedName: expect.stringMatching(suggestedName) })
            );
            const mixOptions = expect.objectContaining({
                sampleRate: extra === 'mixed-rates' ? 48_000 : 44_100,
                bandLimitUnityAudioClips: extra !== 'mixed-rates',
            });
            const expectedMixCalls = mode === 'mixdown' ? [mixOptions] : [];
            const expectedStemOptions = mode === 'stems' ? [false] : [];
            expect(mocks.renderOffline.mock.calls.map(([options]) => options)).toEqual(expectedMixCalls);
            expect(
                mocks.exportStems.mock.calls.map(([options]) => Object.hasOwn(options, 'bandLimitUnityAudioClips'))
            ).toEqual(expectedStemOptions);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('offers browser codecs without PCM precision controls and restores the stored preference', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['ogg', 'opus'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'seeded',
            normalization: 'off',
        });
        render(<ExportDialog open onClose={vi.fn()} />);
        expect(screen.getByTestId('export-format-ogg')).toBeChecked();
        expect(screen.getByTestId('export-format-opus')).toBeChecked();
        expect(screen.getByRole('radiogroup', { name: 'Sample Rate' })).toHaveAccessibleDescription(
            /Opus is always 48 kHz/
        );
        expect(screen.queryByRole('radio', { name: /^32-bit$/ })).not.toBeInTheDocument();
        expect(screen.queryByRole('radio', { name: /^Repeatable$/ })).not.toBeInTheDocument();
        expect(screen.getByRole('radio', { name: /^As mixed$/ })).toHaveClass('bg-choice-fill', 'daw-forced-on');
        expect(screen.getByRole('radio', { name: / LUFS$/ })).not.toHaveClass('daw-forced-on');
        fireEvent.click(screen.getByTestId('export-format-wav'));
        expect(screen.getByRole('radio', { name: /^32-bit$/ })).toBeInTheDocument();
        expect(vi.mocked(saveExportSettings).mock.calls.at(-1)![0]).toMatchObject({ bitDepth: 32, dither: 'seeded' });
    });
    it('draws no empty key group under Bit depth or Dither when only Vorbis and Opus are chosen', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['ogg', 'opus'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'seeded',
            normalization: 'off',
        });
        render(<ExportDialog open onClose={vi.fn()} />);

        const emptySlots = Array.from(document.querySelectorAll('[data-slot="key-slot"]')).filter(
            (slot) => slot.querySelector('button') === null
        );
        expect(emptySlots).toEqual([]);
    });
    it.each(['mixdown', 'stems'] as const)(
        'keeps the selected render rate and prepares browser codecs through the %s caller',
        async (mode) => {
            vi.mocked(loadExportSettings).mockReturnValueOnce({
                formats: ['ogg', 'opus'],
                sampleRate: 44100,
                bitDepth: 24,
                mp3BitRate: 128,
                dither: 'none',
                normalization: 'off',
            });
            const buffer = MockAudioBuffer.create(2, 137, 44100);
            if (mode === 'mixdown') {
                mocks.renderOffline.mockResolvedValueOnce(buffer);
            } else {
                mocks.exportStems.mockImplementationOnce(async (options) => {
                    if (typeof options !== 'object' || !options.onStem) {
                        throw new Error('Missing awaited stem consumer');
                    }
                    await options.onStemPlan?.(['track-1'], STEM_SHAPE);
                    await options.onStem('track-1', buffer, 0, 1);
                    return new Map();
                });
            }
            render(<ExportDialog open onClose={vi.fn()} />);
            if (mode === 'stems') {
                fireEvent.click(screen.getByTestId('export-mode-stems'));
            }
            fireEvent.click(
                screen.getByRole('button', { name: mode === 'stems' ? /export stems/i : /export mixdown/i })
            );
            await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
            expect(mode === 'stems' ? mocks.exportStems : mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ sampleRate: 44100 })
            );
            expect(mocks.encodeVorbis).toHaveBeenCalledWith(
                expect.objectContaining({ sampleRate: 44100, length: 137 }),
                expect.any(Function),
                expect.any(Object),
                expect.any(AbortSignal)
            );
            expect(mocks.encodeOpus).toHaveBeenCalledWith(
                expect.objectContaining({ sampleRate: 48000, length: Math.round((137 * 48000) / 44100) }),
                expect.any(Function),
                expect.any(Object),
                expect.any(AbortSignal)
            );
        }
    );
    it('exports Podcast RSS MP3 with real audio and Unicode tags to the native file', async () => {
        const real = await vi.importActual<typeof import('../../../useCases/audioBufferToMp3')>(
            '../../../useCases/audioBufferToMp3'
        );
        vi.mocked(audioBufferToMp3).mockImplementationOnce(real.audioBufferToMp3);
        const buffer = MockAudioBuffer.create(2, 44100, 44100);
        for (let channel = 0; channel < 2; channel++) {
            const data = buffer.getChannelData(channel);
            for (let index = 0; index < data.length; index++) {
                data[index] = 0.03 * Math.sin((2 * Math.PI * (channel === 0 ? 1000 : 500) * index) / 44100);
            }
        }
        const originalSample = buffer.getChannelData(0)[11]!;
        mocks.renderOffline.mockResolvedValueOnce(buffer);
        const normalize = vi.spyOn(normalizationUseCase, 'normalizeExportBuffer');
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        editTarget('Podcast RSS MP3');
        fireEvent.change(screen.getByRole('textbox', { name: 'Episode title' }), { target: { value: 'Épisode 🌊' } });
        fireEvent.change(screen.getByRole('textbox', { name: 'Artist' }), { target: { value: 'José' } });
        fireEvent.change(screen.getByRole('textbox', { name: 'Description' }), { target: { value: '音楽 et voix' } });
        expect(screen.getByRole('spinbutton', { name: 'Target loudness' })).toHaveAttribute('aria-valuenow', '-16');
        expect(screen.getByRole('radio', { name: 'Stereo' })).toBeChecked();
        expect(screen.getByRole('radio', { name: 'Stereo' })).toHaveAccessibleDescription('Stereo (2 channels)');
        fireEvent.click(screen.getByRole('radio', { name: 'Repeatable' }));
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1));
        expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
        expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 44100 }));
        expect(normalize).toHaveBeenCalledWith(
            expect.objectContaining({
                targetLufs: -16,
                ceilingDbTp: -1,
                apply: false,
                measurements: { integratedLufs: expect.any(Number), truePeak: expect.any(Number) },
            })
        );
        expect(normalize.mock.calls[0]![0].buffer).toBe(buffer);
        expect(audioBufferToMp3).toHaveBeenCalledWith(
            expect.objectContaining({ length: buffer.length, gain: expect.any(Number) }),
            192,
            expect.any(Function),
            expect.objectContaining({ mode: 'tpdf', seed: expect.any(Number) }),
            { title: 'Épisode 🌊', artist: 'José', description: '音楽 et voix' }
        );
        expect(buffer.getChannelData(0)[11]).toBe(originalSample);
        const encodedSource = mocks.encodeMp3.mock.calls[0]![0];
        const channels = [0, 1].map((channel) =>
            Float32Array.from(buffer.getChannelData(channel), (sample) => sample * (encodedSource.gain ?? 1))
        );
        expect(measureIntegratedLoudness({ channels, length: buffer.length, sampleRate: 44100 })).toBeCloseTo(-16, 1);
        expect(20 * Math.log10(measureTruePeak({ channels, length: buffer.length }))).toBeLessThanOrEqual(-1);
        const { bytes, format } = mocks.writeNativeAudioMixdownFile.mock.calls[0]![0];
        expect(format).toBe('mp3');
        expect(bytes).toEqual(await vi.mocked(audioBufferToMp3).mock.results[0]!.value);
        expectPodcastBytes(bytes, { title: 'Épisode 🌊', artist: 'José', description: '音楽 et voix' });
        normalize.mockRestore();
    });

    it('reinitializes queued native writer and commit overrides before a fresh export', async () => {
        const unusedWriter = createDeferred<void>();
        const unusedCommit = createDeferred<void>();
        mocks.writeNativeAudioMixdownFile.mockReturnValueOnce(unusedWriter.promise);
        mocks.commit.mockReturnValueOnce(unusedCommit.promise);

        try {
            initializeNativeWriterMocks();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

            await waitFor(() => {
                expect(screen.getByText(/Export complete/)).toBeInTheDocument();
            });
            expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1);
            expect(mocks.commit).toHaveBeenCalledTimes(1);
        } finally {
            await act(async () => {
                unusedWriter.resolve();
                unusedCommit.resolve();
            });
        }
    });

    it('delivers the real Podcast MP3 bytes through the browser picker', async () => {
        const real = await vi.importActual<typeof import('../../../useCases/audioBufferToMp3')>(
            '../../../useCases/audioBufferToMp3'
        );
        vi.mocked(audioBufferToMp3).mockImplementationOnce(real.audioBufferToMp3);
        mocks.renderOffline.mockResolvedValueOnce(createPodcastFixture());
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        const write = vi.fn<(bytes: Uint8Array) => Promise<void>>().mockResolvedValue(undefined);
        const close = vi.fn().mockResolvedValue(undefined);
        const abort = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({
                createWritable: () => Promise.resolve({ write, close, abort }),
            })
        );
        const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:podcast');
        const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            selectPodcastEpisode();
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(screen.getByText(/Export complete/)).toBeInTheDocument());
            expect(write).toHaveBeenCalledTimes(1);
            expect(write.mock.calls[0]![0]).toEqual(await vi.mocked(audioBufferToMp3).mock.results[0]!.value);
            expectPodcastBytes(write.mock.calls[0]![0], podcastEpisode);
            expect(close).toHaveBeenCalledTimes(1);
            expect(abort).not.toHaveBeenCalled();
            expect(createUrl).not.toHaveBeenCalled();
            expect(click).not.toHaveBeenCalled();
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
            expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        } finally {
            createUrl.mockRestore();
            click.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it('keeps individual Podcast overrides and snapshots metadata and loudness before the destination await', async () => {
        const real = await vi.importActual<typeof import('../../../useCases/audioBufferToMp3')>(
            '../../../useCases/audioBufferToMp3'
        );
        vi.mocked(audioBufferToMp3).mockImplementationOnce(real.audioBufferToMp3);
        const buffer = createPodcastFixture(48000);
        mocks.renderOffline.mockResolvedValueOnce(buffer);
        const destination = createDeferred<string>();
        mocks.selectNativeAudioExportFile.mockReturnValueOnce(destination.promise);
        const normalize = vi.spyOn(normalizationUseCase, 'normalizeExportBuffer');
        try {
            const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
            selectPodcastEpisode();
            fireEvent.click(screen.getByRole('radio', { name: '48.0k' }));
            fireEvent.click(screen.getByRole('radio', { name: '320k' }));
            fireEvent.click(screen.getByRole('radio', { name: /^Off$/ }));
            fireEvent.change(screen.getByRole('spinbutton', { name: 'Target loudness' }), { target: { value: '-20' } });
            view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);
            expect(screen.getByRole('spinbutton', { name: 'Target loudness' })).toHaveAttribute('aria-valuenow', '-20');
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);
            fireEvent.change(screen.getByRole('textbox', { name: 'Episode title' }), {
                target: { value: 'Later edit' },
            });
            fireEvent.change(screen.getByRole('spinbutton', { name: 'Target loudness' }), { target: { value: '-24' } });
            act(() => destination.resolve('/tmp/podcast-snapshot.mp3'));
            await waitFor(() => expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1));
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
            expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 48000 }));
            expect(normalize).toHaveBeenCalledWith(
                expect.objectContaining({
                    targetLufs: -20,
                    ceilingDbTp: -1,
                    apply: false,
                    measurements: { integratedLufs: expect.any(Number), truePeak: expect.any(Number) },
                })
            );
            expect(normalize.mock.calls[0]![0].buffer).toBe(buffer);
            expect(audioBufferToMp3).toHaveBeenCalledWith(
                expect.objectContaining({ length: buffer.length, gain: expect.any(Number) }),
                320,
                expect.any(Function),
                { mode: 'none' },
                podcastEpisode
            );
            expectPodcastBytes(mocks.writeNativeAudioMixdownFile.mock.calls[0]![0].bytes, podcastEpisode);
            expect(
                measureIntegratedLoudness({
                    channels: [0, 1].map((channel) =>
                        Float32Array.from(
                            buffer.getChannelData(channel),
                            (sample) => sample * (mocks.encodeMp3.mock.calls[0]![0].gain ?? 1)
                        )
                    ),
                    length: buffer.length,
                    sampleRate: 48000,
                })
            ).toBeCloseTo(-20, 1);
        } finally {
            normalize.mockRestore();
        }
    });

    it('does not tag a non-MP3 override and offers targets for stems but not Render to clip', async () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        selectPodcastEpisode();
        fireEvent.click(screen.getByTestId('export-format-wav'));
        fireEvent.click(screen.getByTestId('export-format-mp3'));
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1));
        expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledWith(
            expect.objectContaining({ format: 'wav', bytes: new Uint8Array([1, 2, 3]) })
        );
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('export-mode-stems'));
        expect(screen.getByRole('list', { name: 'Delivery targets' })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
        expect(screen.queryByRole('list', { name: 'Delivery targets' })).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox', { name: 'Episode title' })).not.toBeInTheDocument();
    });

    it('rejects oversized Unicode metadata before selecting a file, rendering or encoding', async () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        selectPodcastEpisode();
        fireEvent.change(screen.getByRole('textbox', { name: 'Episode title' }), {
            target: { value: '🌊'.repeat(1025) },
        });
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(await screen.findByText('Episode title must be at most 4096 UTF-8 bytes.')).toBeInTheDocument();
        expect(mocks.selectNativeAudioExportFile).not.toHaveBeenCalled();
        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
    });

    it('does not commit a completed real Podcast encoding after cancellation', async () => {
        const real = await vi.importActual<typeof import('../../../useCases/audioBufferToMp3')>(
            '../../../useCases/audioBufferToMp3'
        );
        const encoded = createDeferred<void>();
        const release = createDeferred<void>();
        vi.mocked(audioBufferToMp3).mockImplementationOnce(async (...args: Parameters<EncodeMp3>) => {
            const bytes = await real.audioBufferToMp3(...args);
            expectPodcastBytes(bytes, podcastEpisode);
            encoded.resolve();
            await release.promise;
            return bytes;
        });
        mocks.renderOffline.mockResolvedValueOnce(createPodcastFixture());
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        selectPodcastEpisode();
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await act(async () => encoded.promise);
        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        act(() => release.resolve());
        await waitFor(() => expect(screen.getByText('Export cancelled.')).toBeInTheDocument());
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
    });

    it('should restore referenced clip buffers through the AudioEngine owner use case before mixdown export', async () => {
        await startMixdownExport();

        expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledWith({
            audioContext: mocks.audioContext,
            bufferIds: ['buffer-1', 'buffer-2'],
        });
    });

    it.each(['mixdown', 'stem'] as const)('restores frozen print IDs before %s export', async (mode) => {
        const restoring = createDeferred<number>();
        mocks.restoreCachedAudioBuffersFromIdb.mockReturnValue(restoring.promise);
        setProjectTracks([
            {
                id: 'audio-track',
                name: 'Audio',
                kind: 'audio',
                clips: [
                    createClip({ id: 'clip-1', audioBufferId: 'clip-pcm' }),
                    createClip({ id: 'clip-2', audioBufferId: 'clip-pcm' }),
                ],
            },
            {
                id: 'frozen-track',
                name: 'Frozen',
                kind: 'audio',
                clips: [createClip({ id: 'original-clip', audioBufferId: 'original-clip-pcm' })],
                freezeState: { status: 'frozen', frozenBufferId: 'freeze-print-pcm' },
            },
            {
                id: 'stale-track',
                name: 'Stale',
                kind: 'audio',
                clips: [],
                freezeState: { status: 'stale', frozenBufferId: 'stale-print-pcm' },
            },
        ]);
        const stemBuffer = MockAudioBuffer.create(2, 128, 44100);
        mocks.exportStems.mockResolvedValue(new Map([['frozen-track', stemBuffer]]));

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        if (mode === 'stem') {
            fireEvent.click(screen.getByTestId('export-mode-stems'));
        }
        fireEvent.click(screen.getByRole('button', { name: mode === 'stem' ? /export stems/i : /export mixdown/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));
        const callsWhileRestoring = {
            mixdown: mocks.renderOffline.mock.calls.length,
            stems: mocks.exportStems.mock.calls.length,
            wav: mocks.encodeWav.mock.calls.length,
            mp3: mocks.encodeMp3.mock.calls.length,
            flac: mocks.encodeFlac.mock.calls.length,
            commit: mocks.commit.mock.calls.length,
        };

        await act(async () => restoring.resolve(0));
        await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(screen.getByRole('radio', { name: /stems/i })).toBeEnabled());
        expect(screen.getByText(/Export complete/)).toBeInTheDocument();
        expect(callsWhileRestoring).toEqual({ mixdown: 0, stems: 0, wav: 0, mp3: 0, flac: 0, commit: 0 });
        const expectedStemCount = mode === 'stem' ? 1 : 0;
        const expectedMixCount = mode === 'stem' ? 0 : 1;
        expect(mocks.exportStems).toHaveBeenCalledTimes(expectedStemCount);
        expect(mocks.renderOffline).toHaveBeenCalledTimes(expectedMixCount);
        expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledWith({
            audioContext: mocks.audioContext,
            bufferIds: ['clip-pcm', 'clip-pcm', 'original-clip-pcm', 'freeze-print-pcm'],
        });
    });

    it('rehydrates ordinary and active frozen PCM from cold storage before encoding mixdown and stems', async () => {
        const owner = await vi.importActual<typeof import('#/modules/AudioEngine/useCases')>(
            '#/modules/AudioEngine/useCases'
        );
        const wav = await vi.importActual<typeof import('../../../repositories/audioEncoders/wavEncoder')>(
            '../../../repositories/audioEncoders/wavEncoder'
        );
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        vi.stubGlobal('indexedDB', new IDBFactory());
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('sourdaw-audio', 1);
            request.onupgradeneeded = () => {
                request.result.createObjectStore('buffers');
                request.result.createObjectStore('bufferMeta');
            };
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
        const ordinary = new Float32Array([0.125, -0.125, 0.25, -0.25]);
        const frozen = new Float32Array([0.5, -0.5, 0.375, -0.375]);
        const transaction = db.transaction(['buffers', 'bufferMeta'], 'readwrite');
        for (const [id, pcm] of [
            ['cold-clip', ordinary],
            ['cold-frozen', frozen],
            ['cold-stale', frozen],
        ] as const) {
            transaction.objectStore('buffers').put({ sampleRate: 44100, numberOfChannels: 1, channelData: [pcm] }, id);
            transaction
                .objectStore('bufferMeta')
                .put({ lastAccessed: 100, sizeInBytes: pcm.byteLength, persistenceRevision: id }, id);
        }
        await new Promise<void>((resolve, reject) => {
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
            transaction.onerror = () => reject(transaction.error);
        });
        db.close();
        const requirePcm = (id: string) => {
            const buffer = owner.getCachedAudioBuffer({ bufferId: id });
            if (!buffer) {
                throw new Error(`Cold export source ${id} was not restored.`);
            }
            return buffer;
        };
        try {
            for (const mode of ['mixdown', 'stems'] as const) {
                await owner.clearRuntimeCachedAudioBuffers();
                expect(owner.getCachedAudioBuffer({ bufferId: 'cold-frozen' })).toBeNull();
                setProjectTracks([
                    {
                        id: 'ordinary',
                        name: 'Ordinary',
                        kind: 'audio',
                        clips: [createClip({ id: 'cold-clip', audioBufferId: 'cold-clip' })],
                    },
                    {
                        id: 'frozen',
                        name: 'Frozen',
                        kind: 'audio',
                        clips: [],
                        freezeState: { status: 'frozen', frozenBufferId: 'cold-frozen' },
                    },
                    {
                        id: 'stale',
                        name: 'Stale',
                        kind: 'audio',
                        clips: [],
                        freezeState: { status: 'stale', frozenBufferId: 'cold-stale' },
                    },
                ]);
                mocks.restoreCachedAudioBuffersFromIdb.mockImplementationOnce(owner.restoreCachedAudioBuffersFromIdb);
                mocks.encodeWav.mockImplementation(
                    async (...args) => new Uint8Array(await wav.audioBufferToWav(...args))
                );
                if (mode === 'mixdown') {
                    mocks.renderOffline.mockImplementationOnce(async () => {
                        const clip = requirePcm('cold-clip');
                        const print = requirePcm('cold-frozen');
                        const mix = MockAudioBuffer.create(1, frozen.length, 44100);
                        mix.getChannelData(0).set(
                            print.getChannelData(0).map((sample, frame) => sample + clip.getChannelData(0)[frame]!)
                        );
                        return mix;
                    });
                } else {
                    mocks.exportStems.mockImplementationOnce(
                        async () =>
                            new Map([
                                ['ordinary', requirePcm('cold-clip')],
                                ['frozen', requirePcm('cold-frozen')],
                            ])
                    );
                }
                const view = render(<ExportDialog open onClose={vi.fn()} />);
                if (mode === 'stems') {
                    fireEvent.click(screen.getByTestId('export-mode-stems'));
                }
                fireEvent.click(
                    screen.getByRole('button', { name: mode === 'stems' ? /export stems/i : /export mixdown/i })
                );
                await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(mode === 'mixdown' ? 1 : 2));
                expect(Array.from(requirePcm('cold-clip').getChannelData(0))).toEqual(Array.from(ordinary));
                expect(Array.from(requirePcm('cold-frozen').getChannelData(0))).toEqual(Array.from(frozen));
                expect(owner.getCachedAudioBuffer({ bufferId: 'cold-stale' })).toBeNull();
                let bytes: Uint8Array;
                if (mode === 'mixdown') {
                    bytes = mocks.writeNativeAudioMixdownFile.mock.lastCall![0].bytes;
                } else {
                    bytes = mocks.writeNativeAudioStemFile.mock.calls.find(
                        ([entry]) => entry.fileName === 'Frozen.wav'
                    )![0].bytes;
                }
                const decoded = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const expected = mode === 'mixdown' ? frozen[0]! + ordinary[0]! : frozen[0]!;
                const firstSample =
                    (decoded.getUint8(44) | (decoded.getUint8(45) << 8) | (decoded.getInt8(46) << 16)) / 8388608;
                expect(firstSample).toBeCloseTo(expected, 5);
                view.unmount();
            }
        } finally {
            await owner.clearRuntimeCachedAudioBuffers();
            vi.unstubAllGlobals();
            mocks.encodeWav.mockReset().mockResolvedValue(new Uint8Array([1, 2, 3]));
        }
    });

    it.each([true, false])(
        'retains the release rack through an asynchronous render with auto tail %s',
        async (autoTail) => {
            const store = mocks.modulationStore;
            const rack: ModulationStoreState['modulators'] = [
                {
                    id: 'lfo',
                    name: 'Release',
                    trackId: 'track-1',
                    kind: 'lfo',
                    config: { kind: 'lfo', waveform: 'square', rate: 2, sync: true, phase: 0, depth: 1 },
                    mappings: [
                        { targetTrackId: 'track-1', targetDeviceId: 'synth-1', targetParamId: 'release', amount: 1 },
                    ],
                    enabled: true,
                },
            ];
            Object.assign(mocks.trackStore.value.tracks[0]!, {
                devices: [{ id: 'synth-1', type: 'builtin-synth', parameterValues: { release: 0.3 } }],
            });
            store.value = { modulators: rack };
            setModulationDependencies({
                updateDeviceParam: () => {},
                getPluginParamRange: () => ({ min: 0.001, max: 5, defaultValue: 0.3, automatable: true }),
                quantiseValue: ({ value }) => value,
            });
            mocks.getAutoDetectedTailSeconds.mockImplementation((input: Parameters<DetectRenderTail>[0]) => {
                const seconds = input.modulatorPlans?.some((plan) => plan.parameterId === 'release' && plan.canIncrease)
                    ? 5
                    : 0;
                return { seconds, uncappedSeconds: seconds, clamped: false };
            });
            mocks.renderOffline.mockImplementationOnce(async () => {
                store.value = { modulators: [] };
                await Promise.resolve();
                return MockAudioBuffer.create(2, 128, 44100);
            });
            try {
                render(<ExportDialog open={true} onClose={vi.fn()} />);
                if (!autoTail) {
                    fireEvent.click(screen.getByRole('checkbox', { name: /auto-detect/i }));
                    fireEvent.change(screen.getByRole('spinbutton', { name: /tail seconds/i }), {
                        target: { value: '1.5' },
                    });
                }
                fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
                await waitFor(() => expect(screen.getByText('Export complete.')).toBeInTheDocument());
                expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
                expect(mocks.renderOffline).toHaveBeenCalledWith(
                    expect.objectContaining({ tailSeconds: autoTail ? 5 : 1.5, modulators: rack })
                );
                const passed = mocks.renderOffline.mock.calls[0]![0].modulators;
                expect(passed).not.toBe(rack);
                expect(store.value?.modulators).toEqual([]);
            } finally {
                store.value = null;
            }
        }
    );

    it('uses the detected project tail for a default mixdown export', async () => {
        mocks.getAutoDetectedTailSeconds.mockReturnValue({
            seconds: 9.25,
            uncappedSeconds: 9.25,
            clamped: false,
        });

        await startMixdownExport();

        expect(screen.getByRole('checkbox', { name: /auto-detect/i })).toBeChecked();
        expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: 9.25 }));
        expect(mocks.getAutoDetectedTailSeconds).toHaveBeenCalledTimes(2);
    });

    it('sizes the render from the tail the hosted plugins report when the export starts', async () => {
        // The dialog is open and the label shows the load-time figure; the
        // plugin is then switched to a longer preset, which only a re-read sees.
        let hostedTailSeconds = 2;
        mocks.getAutoDetectedTailSeconds.mockImplementation(() => ({
            seconds: hostedTailSeconds,
            uncappedSeconds: hostedTailSeconds,
            clamped: false,
        }));
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        expect(mocks.refreshExternalPluginTails).toHaveBeenCalledTimes(1);
        const hostAnswer = Promise.withResolvers<void>();
        mocks.refreshExternalPluginTails.mockReturnValueOnce(hostAnswer.promise);

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        // The export has prepared everything but the tail, and the host has not answered:
        // a render started now would be sized from the stale figure.
        await waitFor(() => expect(mocks.refreshExternalPluginTails).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));
        expect(mocks.renderOffline).not.toHaveBeenCalled();
        hostedTailSeconds = 20;
        hostAnswer.resolve();

        await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
        expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: 20 }));
    });

    /**
     * One hosted instance: the estimate follows only the snapshot the dialog hands
     * over, as the real detector does, so the label and the render can only agree
     * through what the dialog subscribed to and what it reads at export start.
     */
    async function followHostedSnapshots(): Promise<void> {
        const { useStore: subscribeToStore } =
            await vi.importActual<typeof import('#/infra/store/useStore')>('#/infra/store/useStore');
        mocks.getAutoDetectedTailSeconds.mockImplementation(
            (input: {
                hostedTailSamplesByInstanceId: Readonly<Record<string, number>>;
                engineSampleRate: number | null;
            }) => {
                const frames = input.hostedTailSamplesByInstanceId['inst-1'] ?? 0;
                const seconds = input.engineSampleRate === null ? 0 : frames / input.engineSampleRate;
                return { seconds, uncappedSeconds: seconds, clamped: false };
            }
        );
        mocks.useStore.mockImplementation((store: TestStore<unknown>, defaultValue?: unknown) => {
            if (Object.is(store, externalPluginTailStore)) {
                return subscribeToStore(externalPluginTailStore);
            }
            if (Object.is(store, engineRtDiagnosticsStore)) {
                return subscribeToStore(engineRtDiagnosticsStore);
            }
            return store.value ?? defaultValue;
        });
    }

    function stopFollowingHostedSnapshots(): void {
        // A mounted dialog would call fewer hooks once the subscribing mock is gone, so it goes first.
        cleanup();
        externalPluginTailStore.set({ tailSamplesByInstanceId: {} });
        engineRtDiagnosticsStore.set(defaultEngineRtDiagnosticsState);
        mocks.useStore.mockImplementation(
            (store: TestStore<unknown>, defaultValue?: unknown) => store.value ?? defaultValue
        );
    }

    it('repaints the locked tail field from the hosted tail store and sizes the render from the same figure', async () => {
        const hostedRate = 48_000;
        await followHostedSnapshots();
        engineRtDiagnosticsStore.set({ ...defaultEngineRtDiagnosticsState, nativeEngineObserved: true });
        externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 3 * hostedRate } });
        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            const tail = screen.getByRole('spinbutton', { name: /tail seconds/i });
            expect(tail).toBeDisabled();
            expect(tail).toHaveValue(3);

            act(() => {
                externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 10 * hostedRate } });
            });

            await waitFor(() => expect(tail).toHaveValue(10));
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
            expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: 10 }));
        } finally {
            stopFollowingHostedSnapshots();
        }
    });

    it('repaints the locked tail field when the engine rate its frames are read in changes', async () => {
        await followHostedSnapshots();
        externalPluginTailStore.set({ tailSamplesByInstanceId: { 'inst-1': 5 * 48_000 } });
        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            // No engine yet: the figure has no rate to be read in.
            expect(document.getElementById('export-tail-notice')).toHaveTextContent('2.00 s minimum (0.00 s detected)');
            expect(screen.getByRole('spinbutton', { name: /tail seconds/i })).toHaveValue(2);

            act(() => {
                engineRtDiagnosticsStore.set({ ...defaultEngineRtDiagnosticsState, nativeEngineObserved: true });
            });

            await waitFor(() => expect(screen.getByRole('spinbutton', { name: /tail seconds/i })).toHaveValue(5));
            expect(screen.queryByText('2.00 s minimum (0.00 s detected)')).not.toBeInTheDocument();
        } finally {
            stopFollowingHostedSnapshots();
        }
    });

    it('re-reads the project snapshot for tail detection after async export preparation', async () => {
        let finishRestore: (() => void) | undefined;
        mocks.restoreCachedAudioBuffersFromIdb.mockImplementation(
            () =>
                new Promise<number>((resolve) => {
                    finishRestore = () => resolve(0);
                })
        );
        mocks.getAutoDetectedTailSeconds.mockImplementation((input: { tracks?: readonly TestTrack[] }) => {
            const isUpdated = input.tracks?.some((track) => track.id === 'late-track') ?? false;
            const seconds = isUpdated ? 11 : 2;
            return { seconds, uncappedSeconds: seconds, clamped: false };
        });

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        setProjectTracks([
            {
                id: 'late-track',
                name: 'Late Track',
                kind: 'audio',
                clips: [createClip({ id: 'late-clip', endBeat: 64 })],
            },
        ]);
        mocks.soloModeStore.value = { soloMode: 'pfl' };
        mocks.automationStore.value = {
            lanes: [{ trackId: 'late-track', parameterId: 'delay-1:delayMix', enabled: true }],
        };
        finishRestore?.();

        await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
        expect(mocks.getAutoDetectedTailSeconds).toHaveBeenLastCalledWith(
            expect.objectContaining({
                tracks: mocks.trackStore.value.tracks,
                soloMode: 'pfl',
                automationLanes: mocks.automationStore.value.lanes,
            })
        );
        expect(mocks.renderOffline).toHaveBeenCalledWith(
            expect.objectContaining({ durationBeats: 64, tailSeconds: 11 })
        );
    });

    it('preserves the previous two-second safety floor when detection returns zero', async () => {
        mocks.getAutoDetectedTailSeconds.mockReturnValue({ seconds: 0, uncappedSeconds: 0, clamped: false });

        await startMixdownExport();

        expect(document.getElementById('export-tail-notice')).toHaveTextContent('2.00 s minimum (0.00 s detected)');
        expect(screen.getByRole('spinbutton', { name: /tail seconds/i })).toHaveValue(2);
        expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: 2 }));
    });

    it('allows a manual tail up to the declared 60-second limit when auto-detect is disabled', async () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('checkbox', { name: /auto-detect/i }));
        fireEvent.change(screen.getByRole('spinbutton', { name: /tail seconds/i }), { target: { value: '60' } });
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: 60 }));
        });
    });

    it('hands Render to clip the manual tail the render carried', async () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('checkbox', { name: /auto-detect/i }));
        fireEvent.change(screen.getByRole('spinbutton', { name: /tail seconds/i }), { target: { value: '7.5' } });

        const renderedTail = await startRenderToClip();

        expect(renderedTail).toBeGreaterThan(0);
        expect(renderToClip).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: renderedTail }));
    });

    it('hands Render to clip the auto-detected tail the render carried', async () => {
        mocks.getAutoDetectedTailSeconds.mockReturnValue({ seconds: 9.25, uncappedSeconds: 9.25, clamped: false });
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        const renderedTail = await startRenderToClip();

        expect(renderedTail).toBeGreaterThan(0);
        expect(renderToClip).toHaveBeenCalledWith(expect.objectContaining({ tailSeconds: renderedTail }));
    });

    it.each([44_100, 96_000])(
        'renders Render to clip at the project AudioContext sample rate even when Mixdown is %i Hz',
        async (mixdownSampleRate) => {
            vi.mocked(loadExportSettings).mockReturnValueOnce({
                formats: ['wav'],
                sampleRate: mixdownSampleRate,
                bitDepth: 24,
                mp3BitRate: 128,
                dither: 'random',
                normalization: 'off',
            });
            const ctx = createMockAudioContext();
            ctx.sampleRate = 48_000;
            mocks.audioContext = asBaseAudioContext(ctx);
            render(<ExportDialog open={true} onClose={vi.fn()} />);

            await startRenderToClip();

            expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 48_000 }));
            expect(mocks.renderOffline.mock.calls[0]![0]).not.toHaveProperty('bandLimitUnityAudioClips');
        }
    );

    it('chooses the next available render range with the Down arrow key', async () => {
        const noLoop = mocks.transportStore.value;
        mocks.transportStore.value = { loopStart: 0, loopEnd: 8 };

        try {
            render(<ExportDialog open onClose={vi.fn()} />);
            const range = screen.getByRole('radiogroup', { name: 'Render range' });
            const whole = within(range).getByRole('radio', { name: 'Whole project' });

            whole.focus();
            fireEvent.keyDown(whole, { key: 'ArrowDown' });

            await waitFor(() => expect(within(range).getByRole('radio', { name: /^Loop region/ })).toBeChecked());
        } finally {
            mocks.transportStore.value = noLoop;
        }
    });

    it('offers an available unchosen render range and quiets an unavailable one', () => {
        const noLoop = mocks.transportStore.value;
        mocks.transportStore.value = { loopStart: 0, loopEnd: 8 };

        try {
            render(<ExportDialog open onClose={vi.fn()} />);
            const range = screen.getByRole('radiogroup', { name: 'Render range' });
            const available = within(range).getByRole('radio', { name: /^Loop region \(beat/ });
            const unavailable = within(range).getByRole('radio', { name: 'Marquee selection (none)' });

            expect(available).not.toBeChecked();
            expect(available).toBeEnabled();
            expect(available).toHaveClass('text-choice-idle', 'hover:bg-choice-fill-hover');
            expect(unavailable).toBeDisabled();
            expect(unavailable).toHaveClass('daw-key-quiet', 'disabled:pointer-events-none');
        } finally {
            mocks.transportStore.value = noLoop;
        }
    });

    it('takes every format box out of use and quiets its row while an export runs', async () => {
        let finishRestore: (() => void) | undefined;
        mocks.restoreCachedAudioBuffersFromIdb.mockImplementation(
            () =>
                new Promise<number>((resolve) => {
                    finishRestore = () => resolve(0);
                })
        );
        render(<ExportDialog open onClose={vi.fn()} />);
        const cards = () => ['wav', 'mp3', 'flac'].map((format) => screen.getByTestId(`export-format-${format}`));
        for (const card of cards()) {
            expect(card).toBeEnabled();
        }

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        for (const card of cards()) {
            expect(card).toBeDisabled();
            expect(card.closest('label')).toHaveClass('text-label-unavailable');
        }
        expect(screen.getByTestId('export-format-wav')).toBeChecked();
        finishRestore?.();
        await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
    });

    it('keeps the length on a range key readable while an export runs', async () => {
        let finishRestore: (() => void) | undefined;
        mocks.restoreCachedAudioBuffersFromIdb.mockImplementation(
            () =>
                new Promise<number>((resolve) => {
                    finishRestore = () => resolve(0);
                })
        );
        render(<ExportDialog open onClose={vi.fn()} />);
        const range = screen.getByRole('radiogroup', { name: 'Render range' });
        // The usable range's length: its own state leaves it on, the export turns it off.
        const key = within(range).getByRole('radio', { name: 'Whole project' });
        expect(key.querySelector('span')).not.toHaveClass('text-text-secondary!');

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        expect(key.querySelector('span')).toHaveClass('text-text-secondary!');
        expect(key).not.toHaveClass('text-text-secondary!');
        finishRestore?.();
        await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
    });

    it('keeps the edited delivery target readable while an export quiets the others', async () => {
        let finishRestore: (() => void) | undefined;
        mocks.restoreCachedAudioBuffersFromIdb.mockImplementation(
            () =>
                new Promise<number>((resolve) => {
                    finishRestore = () => resolve(0);
                })
        );
        render(<ExportDialog open onClose={vi.fn()} />);
        const edited = screen.getByRole('button', { name: 'Custom', current: true });
        const editedName = within(edited).getByText('Custom');
        const otherName = screen.getByText('Spotify stereo master', { selector: 'span' });
        expect(editedName).not.toHaveClass('text-text-secondary');
        expect(otherName).not.toHaveClass('text-label-unavailable');

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        expect(edited).toBeDisabled();
        expect(editedName).toHaveClass('text-text-secondary', 'forced-colors:text-[CanvasText]');
        expect(editedName).not.toHaveClass('text-label-unavailable');
        expect(otherName).toHaveClass('text-label-unavailable');
        expect(otherName).not.toHaveClass('text-text-secondary');
        finishRestore?.();
        await waitFor(() => expect(mocks.renderOffline).toHaveBeenCalledTimes(1));
    });

    it('quiets the names beside boxes that cannot be used while exporting', async () => {
        let finishRestore: (() => void) | undefined;
        mocks.restoreCachedAudioBuffersFromIdb.mockImplementation(
            () =>
                new Promise<number>((resolve) => {
                    finishRestore = () => resolve(0);
                })
        );
        setProjectTracks([{ id: 'track-kick', name: 'Kick', kind: 'audio', clips: [] }]);
        render(<ExportDialog open onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
        const names = () =>
            ['Auto-detect', 'Spotify stereo master', 'Game Audio PCM', 'WAV loudness reports'].map((name) =>
                screen.getByText(name, { selector: 'span' })
            );
        for (const name of names()) {
            expect(name).not.toHaveClass('text-label-unavailable');
        }

        fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
        await waitFor(() => expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        for (const name of names()) {
            expect(name).toHaveClass('text-label-unavailable');
        }
        finishRestore?.();
        await waitFor(() => expect(mocks.exportStems).toHaveBeenCalledTimes(1));
    });

    describe('the Whole project range', () => {
        const exportWithoutTail = async (mode: RegExp, action: string): Promise<void> => {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('checkbox', { name: /auto-detect/i }));
            fireEvent.change(screen.getByRole('spinbutton', { name: /tail seconds/i }), { target: { value: '0' } });
            fireEvent.click(screen.getByRole('radio', { name: mode }));
            fireEvent.click(screen.getByRole('button', { name: action }));
            await waitFor(() => {
                expect(mocks.renderOffline.mock.calls.length + mocks.exportStems.mock.calls.length).toBe(1);
            });
        };

        // Four bars of 3/4 are 12 quarter-note beats.
        const fourBarsOfThreeFour = () => [createClip({ id: 'four-bars', startBeat: 0, endBeat: 12 })];

        it('ends a Render to clip of a short arrangement at its last clip', async () => {
            setProjectClips(fourBarsOfThreeFour());
            vi.mocked(renderToClip).mockResolvedValue({
                trackId: 'track-1',
                clipId: 'clip-new',
                audioBufferId: 'rendered-1',
            });

            await exportWithoutTail(/^render to clip$/i, 'Render to clip');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 12, tailSeconds: 0 })
            );
            await waitFor(() => {
                expect(renderToClip).toHaveBeenCalledWith(expect.objectContaining({ startBeat: 0, endBeat: 12 }));
            });
        });

        it('ends a mixdown of a short arrangement at its last clip', async () => {
            setProjectClips(fourBarsOfThreeFour());

            await exportWithoutTail(/^mixdown$/i, 'Export mixdown');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 12, tailSeconds: 0 })
            );
        });

        it('ends stems of a short arrangement at its last clip', async () => {
            setProjectClips(fourBarsOfThreeFour());
            mocks.exportStems.mockResolvedValue(new Map());

            await exportWithoutTail(/^stems$/i, 'Export stems');

            expect(mocks.exportStems).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 12, tailSeconds: 0 })
            );
        });

        it('ends a longer arrangement at its last clip', async () => {
            setProjectClips([createClip({ id: 'long', startBeat: 0, endBeat: 24 })]);

            await exportWithoutTail(/^mixdown$/i, 'Export mixdown');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 24 })
            );
        });

        it('renders 16 beats when the tracks hold no clips', async () => {
            setProjectClips([]);

            await exportWithoutTail(/^mixdown$/i, 'Export mixdown');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 16 })
            );
        });

        const runInlineRenderToClipPass = async (): Promise<{
            durationBeats: number;
            tailSeconds: number;
            endBeat: number;
        }> => {
            vi.mocked(renderToClip).mockClear();
            mocks.renderOffline.mockClear();
            const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
            try {
                fireEvent.click(screen.getByRole('radio', { name: /^render to clip$/i }));
                fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
                await waitFor(() => {
                    expect(renderToClip).toHaveBeenCalledTimes(1);
                });
            } finally {
                view.unmount();
            }
            const offlineArgs = mocks.renderOffline.mock.calls[0]?.[0];
            const clipArgs = vi.mocked(renderToClip).mock.calls[0]?.[0];
            if (!offlineArgs || !clipArgs || typeof offlineArgs.tailSeconds !== 'number') {
                throw new Error('expected inline render to call renderOffline and renderToClip');
            }
            return {
                durationBeats: offlineArgs.durationBeats,
                tailSeconds: offlineArgs.tailSeconds,
                endBeat: clipArgs.endBeat,
            };
        };

        it('does not lengthen a second whole-project inline render when the first print track is muted', async () => {
            // 16 beats (8 s at 120 BPM) plus the 2 s minimum tail: detection finds
            // 0.3 s, which the 2 s floor raises to 2 s on every pass.
            mocks.getAutoDetectedTailSeconds.mockReturnValue({ seconds: 0.3, uncappedSeconds: 0.3, clamped: false });
            vi.mocked(renderToClip).mockResolvedValue({
                trackId: 'print-track-1',
                clipId: 'print-clip-1',
                audioBufferId: 'print-buffer-1',
            });
            const sourceTrack = {
                id: 'source-track',
                name: 'Source',
                kind: 'audio' as const,
                clips: [createClip({ id: 'source-clip', endBeat: 16 })],
            };
            setProjectTracks([sourceTrack]);

            const first = await runInlineRenderToClipPass();
            expect(first).toEqual({ durationBeats: 16, endBeat: 16, tailSeconds: 2 });

            // The first print placed 10 s of audio (beat 20 at 120 BPM) on its own
            // track; the user mutes that print before printing unchanged material.
            setProjectTracks([
                sourceTrack,
                {
                    id: 'print-track-1',
                    name: 'Print 1',
                    kind: 'audio',
                    muted: true,
                    clips: [createClip({ id: 'print-clip-1', endBeat: 20 })],
                },
            ]);

            const second = await runInlineRenderToClipPass();
            expect(second).toEqual(first);
        });

        it('ignores a muted track and muted clips for the whole-project end when mute is honored', async () => {
            setProjectTracks([
                {
                    id: 'source-track',
                    name: 'Source',
                    kind: 'audio',
                    clips: [
                        createClip({ id: 'source-clip', endBeat: 16 }),
                        { ...createClip({ id: 'muted-clip', endBeat: 40 }), muted: true },
                    ],
                },
                {
                    id: 'muted-track',
                    name: 'Muted',
                    kind: 'audio',
                    muted: true,
                    clips: [createClip({ id: 'muted-track-clip', endBeat: 32 })],
                },
            ]);

            await exportWithoutTail(/^mixdown$/i, 'Export mixdown');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 16 })
            );
        });

        it('keeps a muted track with a pre-fader bus send in the whole-project end when mute is honored', async () => {
            // A muted track's direct output is silenced by postFaderGain, but its
            // pre-fader send still feeds the bus, so its clip still sounds to beat 32.
            setProjectTracks([
                {
                    id: 'source-track',
                    name: 'Source',
                    kind: 'audio',
                    clips: [createClip({ id: 'source-clip', endBeat: 16 })],
                },
                {
                    id: 'cue-source-track',
                    name: 'Cue source',
                    kind: 'audio',
                    muted: true,
                    sends: [{ busId: 'bus-1', level: 1, preFader: true }],
                    clips: [createClip({ id: 'cue-source-clip', endBeat: 32 })],
                },
                {
                    id: 'bus-1',
                    name: 'Bus 1',
                    kind: 'bus',
                    clips: [],
                },
            ]);

            await exportWithoutTail(/^mixdown$/i, 'Export mixdown');

            expect(mocks.renderOffline).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 32 })
            );
        });

        it('keeps muted tracks in the whole-project end for stems, which render muted tracks', async () => {
            setProjectTracks([
                {
                    id: 'source-track',
                    name: 'Source',
                    kind: 'audio',
                    clips: [createClip({ id: 'source-clip', endBeat: 16 })],
                },
                {
                    id: 'muted-track',
                    name: 'Muted',
                    kind: 'audio',
                    muted: true,
                    clips: [createClip({ id: 'muted-track-clip', endBeat: 32 })],
                },
            ]);
            mocks.exportStems.mockResolvedValue(new Map());

            await exportWithoutTail(/^stems$/i, 'Export stems');

            expect(mocks.exportStems).toHaveBeenCalledWith(
                expect.objectContaining({ startBeat: 0, durationBeats: 32 })
            );
        });
    });

    it('should pass undefined buffer ids when no clips reference audio buffers', async () => {
        setProjectClips([createClip({ id: 'clip-without-buffer' })]);

        await startMixdownExport();

        expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledWith({
            audioContext: mocks.audioContext,
            bufferIds: undefined,
        });
    });

    it('keeps the undefined restoration fallback for a frozen-only project without clip buffer IDs', async () => {
        setProjectTracks([
            {
                id: 'frozen-track',
                name: 'Frozen',
                kind: 'audio',
                clips: [createClip({ id: 'clip-without-buffer' })],
                freezeState: { status: 'frozen', frozenBufferId: 'freeze-print-pcm' },
            },
        ]);

        await startMixdownExport();

        expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledWith({
            audioContext: mocks.audioContext,
            bufferIds: undefined,
        });
    });

    it('should write two same-named stems to distinct filenames instead of overwriting one (OE-2 wiring guard)', async () => {
        setProjectTracks([
            { id: 'track-bass-a', name: 'Bass', kind: 'audio', clips: [] },
            { id: 'track-bass-b', name: 'Bass', kind: 'audio', clips: [] },
        ]);
        const stemBuffer = MockAudioBuffer.create(2, 128, 44100);
        mocks.exportStems.mockResolvedValue(
            new Map([
                ['track-bass-a', stemBuffer],
                ['track-bass-b', stemBuffer],
            ])
        );

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
        fireEvent.click(screen.getByRole('button', { name: /export stems/i }));

        await waitFor(() => {
            expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(2);
        });

        const fileNames = mocks.writeNativeAudioStemFile.mock.calls.map((call) => call[0].fileName);
        // Both stems must land on disk under distinct names — the collision would otherwise
        // overwrite the first 'Bass.wav' with the second.
        expect(new Set(fileNames).size).toBe(2);
        expect(fileNames).toContain('Bass.wav');
    });

    it('writes nothing for the format being encoded, or any later format, when Cancel is pressed during encoding', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav', 'mp3'],
            sampleRate: 44100,
            bitDepth: 24,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });
        const encoding = createDeferred<Uint8Array>();
        mocks.encodeWav.mockReturnValue(encoding.promise);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            encoding.resolve(new Uint8Array([1, 2, 3]));
        });

        // A cancelled export unlocks the dialog after a short readable delay.
        await waitFor(
            () => {
                expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
            },
            { timeout: 4000 }
        );
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
    });

    it('writes no further stem file when Cancel is pressed while a stem is encoding', async () => {
        setProjectTracks([
            { id: 'track-bass', name: 'Bass', kind: 'audio', clips: [] },
            { id: 'track-lead', name: 'Lead', kind: 'audio', clips: [] },
        ]);
        const stemBuffer = MockAudioBuffer.create(2, 128, 44100);
        mocks.exportStems.mockResolvedValue(
            new Map([
                ['track-bass', stemBuffer],
                ['track-lead', stemBuffer],
            ])
        );
        const encoding = createDeferred<Uint8Array>();
        mocks.encodeWav.mockReturnValue(encoding.promise);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
        fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            encoding.resolve(new Uint8Array([1, 2, 3]));
        });

        await waitFor(
            () => {
                expect(screen.getByRole('button', { name: /export stems/i })).toBeEnabled();
            },
            { timeout: 4000 }
        );
        expect(mocks.writeNativeAudioStemFile).not.toHaveBeenCalled();
        expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
    });

    it('encodes no later format when Cancel is pressed while an earlier format is being written', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav', 'mp3'],
            sampleRate: 44100,
            bitDepth: 24,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });
        const writing = createDeferred<void>();
        mocks.writeNativeAudioStemFile.mockReturnValueOnce(writing.promise);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            writing.resolve();
        });

        await waitFor(
            () => {
                expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
            },
            { timeout: 4000 }
        );
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(1);
        expect(mocks.writeNativeAudioStemFile.mock.calls[0]?.[0]).toEqual({
            bytes: new Uint8Array([1, 2, 3]),
            directoryPath: '/tmp/sourdaw-stems',
            fileName: expect.stringMatching(/\.wav$/u),
        });
    });

    it('aborts the browser save instead of committing it when Cancel is pressed while the file is being opened', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        encodeWavReportingDone();
        const opening = createDeferred<void>();
        const writable = {
            write: vi.fn(() => Promise.resolve()),
            close: vi.fn(() => Promise.resolve()),
            abort: vi.fn(() => Promise.resolve()),
        };
        const createWritable = vi.fn(async () => {
            await opening.promise;
            return writable;
        });
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockResolvedValue({ createWritable }));

        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(createWritable).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                opening.resolve();
            });

            await expectCancelledExportState();
            expect(writable.abort).toHaveBeenCalledTimes(1);
            expect(writable.write).not.toHaveBeenCalled();
            expect(writable.close).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
            expect(screen.queryByText(/Export complete/)).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('aborts the browser save instead of closing it when Cancel is pressed while the file is being written', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        encodeWavReportingDone();
        const writing = createDeferred<void>();
        const writable = {
            write: vi.fn(() => writing.promise),
            close: vi.fn(() => Promise.resolve()),
            abort: vi.fn(() => Promise.resolve()),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn(() => Promise.resolve(writable)) })
        );

        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(writable.write).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                writing.resolve();
            });

            await expectCancelledExportState();
            expect(writable.abort).toHaveBeenCalledTimes(1);
            expect(writable.close).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
            expect(screen.queryByText(/Export complete/)).not.toBeInTheDocument();
        } finally {
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('ends succeeded, and only succeeded, when Cancel is pressed while the browser save is closing', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        encodeWavReportingDone();
        const closing = createDeferred<void>();
        const writable = {
            write: vi.fn(() => Promise.resolve()),
            close: vi.fn(() => closing.promise),
            abort: vi.fn(() => Promise.resolve()),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn(() => Promise.resolve(writable)) })
        );

        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(writable.close).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                closing.resolve();
            });

            await waitFor(() => {
                expect(screen.getByText(/Export complete/)).toBeInTheDocument();
            });
            // The file was committed, so the export is finished and nothing re-reports it as cancelled.
            expect(screen.queryByText('Export cancelled.')).not.toBeInTheDocument();
            expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
            expect(screen.getByRole('button', { name: /^close$/i })).toBeInTheDocument();
            expect(mocks.notifyUser.mock.calls.filter((call) => call[1] === 'success')).toHaveLength(1);
            expect(writable.abort).not.toHaveBeenCalled();
            // Outlast the cancelled-state unlock delay: a reset would land here.
            await new Promise((resolve) => setTimeout(resolve, 1700));
            expect(screen.queryByText('Export cancelled.')).not.toBeInTheDocument();
            expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
        } finally {
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('expects no render started and no notification when browser save-picker rejects with AbortError', async () => {
        vi.useFakeTimers();
        try {
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
            const abortError = new Error('The user aborted the save dialog.');
            abortError.name = 'AbortError';
            const picker = vi.fn().mockRejectedValue(abortError);
            vi.stubGlobal('showSaveFilePicker', picker);

            try {
                render(<ExportDialog open={true} onClose={vi.fn()} />);
                fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

                // Wait for the picker to be called and drain all timers to completion.
                await act(async () => {
                    await vi.runAllTimersAsync();
                });

                // Verify the picker was called once.
                expect(picker).toHaveBeenCalledTimes(1);

                // No render started, so renderOffline should not have been called.
                expect(mocks.renderOffline).not.toHaveBeenCalled();
                // No notification should be sent.
                expect(mocks.notifyUser).not.toHaveBeenCalled();
                // Dialog should remain ready for a new export.
                expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
            } finally {
                vi.unstubAllGlobals();
                vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
            }
        } finally {
            vi.useRealTimers();
        }
    });

    // A native write cannot be recalled: the file lands at the chosen path, so the export succeeded.
    it('ends succeeded when Cancel arrives after native batch commit initiation', async () => {
        encodeWavReportingDone();
        const committing = createDeferred<void>();
        mocks.commit.mockReturnValueOnce(committing.promise);
        render(<ExportDialog open onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            committing.resolve();
        });
        await expectSucceededExportState();
    });

    it('ends cancelled before the native batch commit when Cancel is pressed during the final staging write', async () => {
        encodeWavReportingDone();
        const writing = createDeferred<void>();
        mocks.writeNativeAudioMixdownFile.mockReturnValueOnce(writing.promise);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            writing.resolve();
        });

        await expectCancelledExportState();
        expect(mocks.commit).not.toHaveBeenCalled();
    });

    describe('stem export Cancel during a native write', () => {
        const startTwoStemExport = async (): Promise<void> => {
            encodeWavReportingDone();
            setProjectTracks([
                { id: 'track-bass', name: 'Bass', kind: 'audio', clips: [] },
                { id: 'track-lead', name: 'Lead', kind: 'audio', clips: [] },
            ]);
            const stemBuffer = MockAudioBuffer.create(2, 128, 44100);
            mocks.exportStems.mockResolvedValue(
                new Map([
                    ['track-bass', stemBuffer],
                    ['track-lead', stemBuffer],
                ])
            );
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
        };

        it('ends cancelled when it lands during the last staged stem file', async () => {
            const writingLast = createDeferred<void>();
            mocks.writeNativeAudioStemFile.mockResolvedValueOnce(undefined).mockReturnValueOnce(writingLast.promise);
            await startTwoStemExport();
            await waitFor(() => {
                expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(2);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                writingLast.resolve();
            });

            await expectCancelledExportState();
            expect(mocks.commit).not.toHaveBeenCalled();
        });

        // The final file is the last format of the last stem, not the last stem's first format.
        const useWavAndMp3 = (): void => {
            vi.mocked(loadExportSettings).mockReturnValueOnce({
                formats: ['wav', 'mp3'],
                sampleRate: 44100,
                bitDepth: 24,
                mp3BitRate: 128,
                dither: 'random',
                normalization: 'off',
            });
            vi.mocked(audioBufferToMp3).mockResolvedValue(new Uint8Array([4, 5, 6]));
        };

        it('ends cancelled when it lands during the last stem WAV and its MP3 is still to come', async () => {
            useWavAndMp3();
            const writingLastWav = createDeferred<void>();
            mocks.writeNativeAudioStemFile
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(undefined)
                .mockReturnValueOnce(writingLastWav.promise);
            await startTwoStemExport();
            await waitFor(() => {
                expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(3);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                writingLastWav.resolve();
            });

            await expectCancelledExportState();
            // Only the first stem's MP3 was encoded, and the last stem's MP3 was never written.
            expect(audioBufferToMp3).toHaveBeenCalledTimes(1);
            expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(3);
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        });

        it('ends cancelled when it lands during the last staged stem MP3', async () => {
            useWavAndMp3();
            const writingLastMp3 = createDeferred<void>();
            mocks.writeNativeAudioStemFile
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce(undefined)
                .mockReturnValueOnce(writingLastMp3.promise);
            await startTwoStemExport();
            await waitFor(() => {
                expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(4);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                writingLastMp3.resolve();
            });

            await expectCancelledExportState();
            expect(mocks.commit).not.toHaveBeenCalled();
            expect(audioBufferToMp3).toHaveBeenCalledTimes(2);
        });

        it('stops the later stems and ends cancelled when it lands during an earlier stem file', async () => {
            const writingFirst = createDeferred<void>();
            mocks.writeNativeAudioStemFile.mockReturnValueOnce(writingFirst.promise);
            await startTwoStemExport();
            await waitFor(() => {
                expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                writingFirst.resolve();
            });

            await expectCancelledExportState();
            expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(1);
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        });
    });

    it('reports a render stopped by the Cancel as cancelled, not as a failed export', async () => {
        const rendering = createDeferred<AudioBuffer>();
        mocks.renderOffline.mockReturnValue(rendering.promise);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
        });

        fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
        await act(async () => {
            rendering.reject(new Error('Export cancelled'));
        });

        await expectCancelledExportState();
        expect(screen.queryByText('Export cancelled')).not.toBeInTheDocument();
        expect(screen.queryByText('Export failed.')).not.toBeInTheDocument();
        expect(mocks.loggerError).not.toHaveBeenCalled();
    });

    describe('a Cancel that has ended the export', () => {
        const stemTracks: TestTrack[] = [
            { id: 'track-bass', name: 'Bass', kind: 'audio', clips: [] },
            { id: 'track-lead', name: 'Lead', kind: 'audio', clips: [] },
        ];

        const startStemExport = (): void => {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
        };

        const holdRender = <TValue,>(setReturnValue: (promise: Promise<TValue>) => void) => {
            const rendering = createDeferred<TValue>();
            setReturnValue(rendering.promise);
            return rendering;
        };

        // The callbacks the dialog really handed the render: a late report goes through these.
        const renderCallbacks = (renderedWith: OfflineRenderOptions | undefined): RenderCallbacks => {
            const { onProgress, onWarning } = renderedWith ?? {};
            if (!onProgress || !onWarning) {
                throw new TypeError('expected the render to receive onProgress and onWarning');
            }
            return { onProgress, onWarning };
        };

        const cancelRenderInFlight = async <TValue,>(
            assertRenderStarted: () => void,
            getRenderOptions: () => OfflineRenderOptions | undefined,
            rendering: Deferred<TValue>
        ): Promise<RenderCallbacks> => {
            await waitFor(assertRenderStarted);
            const callbacks = renderCallbacks(getRenderOptions());
            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                rendering.reject(new Error('Export cancelled'));
            });
            await waitFor(() => {
                expect(screen.getByText('Export cancelled.')).toBeInTheDocument();
            });
            return callbacks;
        };

        const cancelStemExportWhileRendering = async (): Promise<RenderCallbacks> => {
            setProjectTracks(stemTracks);
            const rendering = holdRender<Map<string, AudioBuffer>>((promise) => {
                mocks.exportStems.mockReturnValue(promise);
            });
            startStemExport();
            return cancelRenderInFlight(
                () => expect(mocks.exportStems).toHaveBeenCalledTimes(1),
                () => {
                    const renderedWith = mocks.exportStems.mock.calls[0]?.[0];
                    return typeof renderedWith === 'number' ? undefined : renderedWith;
                },
                rendering
            );
        };

        const cancelMixdownWhileRendering = async (): Promise<RenderCallbacks> => {
            const rendering = holdRender<AudioBuffer>((promise) => {
                mocks.renderOffline.mockReturnValue(promise);
            });
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            return cancelRenderInFlight(
                () => expect(mocks.renderOffline).toHaveBeenCalledTimes(1),
                () => {
                    const renderedWith = mocks.renderOffline.mock.calls[0]?.[0];
                    return typeof renderedWith === 'number' ? undefined : renderedWith;
                },
                rendering
            );
        };

        const cancelClipRenderWhileRendering = async (): Promise<RenderCallbacks> => {
            const rendering = holdRender<AudioBuffer>((promise) => {
                mocks.renderOffline.mockReturnValue(promise);
            });
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
            fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
            return cancelRenderInFlight(
                () => expect(mocks.renderOffline).toHaveBeenCalledTimes(1),
                () => {
                    const renderedWith = mocks.renderOffline.mock.calls[0]?.[0];
                    return typeof renderedWith === 'number' ? undefined : renderedWith;
                },
                rendering
            );
        };

        const expectCancelledStateHeld = async (startButtonName?: string | RegExp): Promise<void> => {
            expect(screen.getByText('Export cancelled.')).toBeInTheDocument();
            expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
            expect(mocks.loggerWarn).not.toHaveBeenCalledWith('plugin missing');
            await expectCancelledExportState(startButtonName);
        };

        it('keeps the cancelled state when a stem that was past its last checkpoint reports progress', async () => {
            const { onProgress } = await cancelStemExportWhileRendering();

            act(() => {
                onProgress(0.5);
            });

            expect(screen.queryByText('Rendering stems…')).not.toBeInTheDocument();
            await expectCancelledStateHeld();
        });

        it('drops a stem warning reported after the export was cancelled', async () => {
            const { onWarning } = await cancelStemExportWhileRendering();

            act(() => {
                onWarning('plugin missing');
            });

            expect(mocks.loggerWarn).not.toHaveBeenCalledWith('plugin missing');
            await expectCancelledStateHeld();
        });

        it('keeps the cancelled state when the mixdown reports progress after the cancel', async () => {
            const { onProgress } = await cancelMixdownWhileRendering();

            act(() => {
                onProgress(0.5);
            });

            expect(screen.queryByText('Rendering mixdown…')).not.toBeInTheDocument();
            await expectCancelledStateHeld();
        });

        it('drops a mixdown warning reported after the export was cancelled', async () => {
            const { onWarning } = await cancelMixdownWhileRendering();

            act(() => {
                onWarning('plugin missing');
            });

            expect(mocks.loggerWarn).not.toHaveBeenCalledWith('plugin missing');
            await expectCancelledStateHeld();
        });

        it('keeps the cancelled state when the clip render reports progress after the cancel', async () => {
            vi.mocked(renderToClip).mockResolvedValue({
                trackId: 'track-1',
                clipId: 'clip-new',
                audioBufferId: 'rendered-1',
            });
            const { onProgress } = await cancelClipRenderWhileRendering();

            act(() => {
                onProgress(0.5);
            });

            expect(screen.queryByText('Rendering clip…')).not.toBeInTheDocument();
            await expectCancelledStateHeld('Render to clip');
        });

        it('drops a clip render warning reported after the export was cancelled', async () => {
            const { onWarning } = await cancelClipRenderWhileRendering();

            act(() => {
                onWarning('plugin missing');
            });

            expect(mocks.loggerWarn).not.toHaveBeenCalledWith('plugin missing');
            await expectCancelledStateHeld('Render to clip');
        });

        it('keeps the progress bar down when an encoder reports progress after the cancel', async () => {
            const encoding = createDeferred<Uint8Array>();
            mocks.encodeWav.mockReturnValue(encoding.promise);
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
            });
            const reportEncoding = mocks.encodeWav.mock.calls[0]?.[2];
            if (!reportEncoding) {
                throw new TypeError('expected encodeWav to receive a progress callback');
            }
            act(() => {
                reportEncoding(0.5);
            });
            expect(screen.getByText('Encoding Custom (WAV)…')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                encoding.resolve(new Uint8Array([1, 2, 3]));
            });
            await waitFor(() => {
                expect(screen.getByText('Export cancelled.')).toBeInTheDocument();
            });

            act(() => {
                reportEncoding(0.5);
            });

            await expectCancelledStateHeld();
        });

        it('draws Cancel export as the ordinary key, not as a red one', async () => {
            await cancelStemExportWhileRendering();

            const cancelExportKey = screen.getByRole('button', { name: 'Cancel export' });

            expect(cancelExportKey).toHaveAttribute('data-variant', 'default');
            expect(cancelExportKey.className).not.toMatch(/red-\d/u);
        });

        it('keeps "Export cancelled." when Cancel export is pressed again during the unlock delay', async () => {
            await cancelStemExportWhileRendering();

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));

            expect(screen.getByText('Export cancelled.')).toBeInTheDocument();
            expect(screen.queryByText('Cancelling export…')).not.toBeInTheDocument();
            await expectCancelledExportState();
        });
    });

    it.each([
        [true, 'mixdown'],
        [false, 'mixdown'],
        [true, 'stems'],
        [false, 'stems'],
    ] as const)('saves no file after a named Faust refusal (native=%s, mode=%s)', async (native, mode) => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(native);
        const message = 'Track "Delay Bus" could not render device "Tape Delay": worklet module unavailable';
        mocks.renderOffline.mockRejectedValue(new Error(message));
        mocks.exportStems.mockRejectedValue(new Error(message));
        const write = vi.fn(async () => {});
        const abort = vi.fn(async () => {});
        const createWritable = vi.fn(async () => ({ write, close: async () => {}, abort }));
        const showSaveFilePicker = vi.fn().mockResolvedValue({ createWritable });
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
        const clickDownload = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        try {
            if (mode === 'mixdown') {
                await startMixdownExport();
            } else {
                setProjectTracks([{ id: 'delay', name: 'Delay Bus', kind: 'audio', clips: [] }]);
                render(<ExportDialog open={true} onClose={vi.fn()} />);
                fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
                fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            }
            await waitFor(() => {
                expect(screen.getByText(message)).toBeInTheDocument();
            });
            expect(mocks.encodeWav).not.toHaveBeenCalled();
            expect(audioBufferToMp3).not.toHaveBeenCalled();
            expect(audioBufferToFlac).not.toHaveBeenCalled();
            expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
            expect(mocks.writeNativeAudioStemFile).not.toHaveBeenCalled();
            expect(createWritable).toHaveBeenCalledTimes(native ? 0 : 1);
            expect(write).not.toHaveBeenCalled();
            expect(abort).toHaveBeenCalledTimes(native ? 0 : 1);
            expect(clickDownload).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        } finally {
            clickDownload.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it('never lets the shown progress fall as a mixdown goes from rendering into encoding', async () => {
        const rendering = createDeferred<AudioBuffer>();
        mocks.renderOffline.mockReturnValue(rendering.promise);
        const encoding = createDeferred<Uint8Array>();
        mocks.encodeWav.mockReturnValue(encoding.promise);
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
        });
        const renderedWith: Partial<RenderCallbacks> | undefined = mocks.renderOffline.mock.calls[0]?.[0];
        const shown = () => Number(screen.getByRole('progressbar').getAttribute('aria-valuenow'));
        const seen: number[] = [];
        const record = (report: () => void) => {
            act(report);
            seen.push(shown());
        };

        record(() => renderedWith?.onProgress?.(0.5));
        record(() => renderedWith?.onProgress?.(1));
        record(() => renderedWith?.onProgress?.(0.2));
        await act(async () => {
            rendering.resolve(MockAudioBuffer.create(2, 128, 44100));
        });
        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });
        const reportEncoding = mocks.encodeWav.mock.calls[0]?.[2];
        record(() => reportEncoding?.(0));
        record(() => reportEncoding?.(0.5));
        record(() => reportEncoding?.(1));

        expect(seen).toEqual([30, 60, 60, 60, 80, 99]);

        await act(async () => {
            encoding.resolve(new Uint8Array([1, 2, 3]));
        });
        await waitFor(() => {
            expect(screen.getByText('Export complete.')).toBeInTheDocument();
        });
        expect(shown()).toBe(100);
    });

    it('climbs strictly while unheld stems take turns at rendering and encoding', async () => {
        setProjectTracks([
            { id: 'bass', name: 'Bass', kind: 'audio', clips: [] },
            { id: 'keys', name: 'Keys', kind: 'audio', clips: [] },
        ]);
        const stems = createDeferred<Map<string, AudioBuffer>>();
        const first = createDeferred<Uint8Array>();
        const second = createDeferred<Uint8Array>();
        mocks.encodeWav.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        let reportRender: (fraction: number) => void = () => {};
        let takeStem: (id: string, index: number) => void = () => {};
        const stemsTaken: unknown[] = [];
        mocks.exportStems.mockImplementation(async (options) => {
            reportRender = (fraction) => options.onProgress?.(fraction);
            takeStem = (id, index) => {
                stemsTaken.push(options.onStem?.(id, MockAudioBuffer.create(2, 128, 44100), index, 2));
            };
            await options.onStemPlan?.(['bass', 'keys'], STEM_SHAPE);
            return stems.promise;
        });
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
        fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));
        fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
        await waitFor(() => {
            expect(mocks.exportStems).toHaveBeenCalledTimes(1);
        });
        const step = () => within(screen.getByRole('group', { name: 'Export progress' })).getByRole('status');
        const seen: number[] = [];
        const record = (report: () => void) => {
            act(report);
            seen.push(Number(screen.getByRole('progressbar').getAttribute('aria-valuenow')));
        };
        const encodeStem = async (id: string, index: number) => {
            await act(async () => takeStem(id, index));
            await waitFor(() => {
                expect(mocks.encodeWav).toHaveBeenCalledTimes(index + 1);
            });
            const report = mocks.encodeWav.mock.calls[index]?.[2];
            record(() => report?.(0.5));
            record(() => report?.(1));
        };

        record(() => reportRender(0.25));
        await encodeStem('bass', 0);
        await act(async () => first.resolve(new Uint8Array([1])));
        record(() => reportRender(0.5));
        record(() => reportRender(0.75));
        expect(step().textContent).toBe('Rendering stems…');
        await encodeStem('keys', 1);
        expect(step()).toHaveTextContent('Encoding Custom (WAV)…');

        expect(seen).toEqual([13, 25, 38, 50, 63, 75, 88]);

        await act(async () => {
            second.resolve(new Uint8Array([2]));
            stems.resolve(new Map());
            await Promise.all(stemsTaken);
        });
    });

    it('does not carry the last file name into a later render to clip', async () => {
        const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(screen.getByText('sourdaw-export.wav')).toBeInTheDocument();
        });
        view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);
        const restoring = createDeferred<number>();
        mocks.restoreCachedAudioBuffersFromIdb.mockReturnValue(restoring.promise);

        fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
        fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
        await screen.findByText('Preparing export…');

        expect(screen.queryByText('sourdaw-export.wav')).not.toBeInTheDocument();
        await act(async () => restoring.resolve(0));
    });

    it('names the file being written beside the step, whole in its tooltip', async () => {
        const encoding = createDeferred<Uint8Array>();
        mocks.encodeWav.mockReturnValue(encoding.promise);
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });
        act(() => {
            mocks.encodeWav.mock.calls[0]?.[2]?.(0.5);
        });

        const fileName = screen.getByText('sourdaw-export.wav');
        expect(fileName).toHaveAttribute('title', 'sourdaw-export.wav');
        expect(fileName).toHaveClass('truncate', 'text-screen-label');
        expect(screen.getByText('Encoding Custom (WAV)…')).toHaveClass('text-screen-lit');
        const progress = screen.getByRole('group', { name: 'Export progress' });
        expect(within(progress).getByRole('status')).toHaveTextContent('Encoding Custom (WAV)…sourdaw-export.wav');

        await act(async () => {
            encoding.resolve(new Uint8Array([1, 2, 3]));
        });
    });

    it('shows the progress and warnings a live mixdown render reports', async () => {
        const rendering = createDeferred<AudioBuffer>();
        mocks.renderOffline.mockReturnValue(rendering.promise);
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
        });
        const renderedWith: Partial<RenderCallbacks> | undefined = mocks.renderOffline.mock.calls[0]?.[0];
        const { onProgress, onWarning } = renderedWith ?? {};
        if (!onProgress || !onWarning) {
            throw new TypeError('expected renderOffline to receive onProgress and onWarning');
        }

        act(() => {
            onProgress(0.5);
            onWarning('plugin missing');
        });

        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30');
        expect(screen.getByText('Rendering mixdown…')).toBeInTheDocument();
        expect(mocks.loggerWarn).toHaveBeenCalledWith('plugin missing');

        await act(async () => {
            rendering.resolve(MockAudioBuffer.create(2, 128, 44100));
        });

        await expectSucceededExportState();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Export warning: plugin missing', 'warning');
    });

    it('does not animate the fill width as it follows the number, since each update would restart it from 0', async () => {
        const rendering = createDeferred<AudioBuffer>();
        mocks.renderOffline.mockReturnValue(rendering.promise);
        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
        });
        const renderedWith: Partial<RenderCallbacks> | undefined = mocks.renderOffline.mock.calls[0]?.[0];

        act(() => {
            renderedWith?.onProgress?.(0.5);
        });

        const fill = screen.getByRole('progressbar').firstElementChild;
        expect(fill).toHaveStyle({ width: '30%' });
        expect(fill?.className).not.toMatch(/(?:^|\s)transition(?:-all|-\[width\])?(?:\s|$)/u);

        await act(async () => {
            rendering.resolve(MockAudioBuffer.create(2, 128, 44100));
        });
        await waitFor(() => {
            expect(screen.getByText(/Export complete/)).toBeInTheDocument();
        });
    });

    describe('a Cancel pressed while the buffers are still being restored', () => {
        it('starts no mixdown render', async () => {
            const restoring = createDeferred<number>();
            mocks.restoreCachedAudioBuffersFromIdb.mockReturnValue(restoring.promise);
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1);
            });
            expect(screen.getByText('Preparing export…')).toBeInTheDocument();

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                restoring.resolve(0);
            });

            await expectCancelledExportState();
            expect(mocks.renderOffline).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        });

        it('starts no stem export', async () => {
            const restoring = createDeferred<number>();
            mocks.restoreCachedAudioBuffersFromIdb.mockReturnValue(restoring.promise);
            setProjectTracks([
                { id: 'track-bass', name: 'Bass', kind: 'audio', clips: [] },
                { id: 'track-lead', name: 'Lead', kind: 'audio', clips: [] },
            ]);
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            await waitFor(() => {
                expect(mocks.restoreCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                restoring.resolve(0);
            });

            await expectCancelledExportState();
            expect(mocks.exportStems).not.toHaveBeenCalled();
            expect(mocks.writeNativeAudioStemFile).not.toHaveBeenCalled();
        });
    });

    it('reports a failed browser save as an error even when Cancel was pressed while it was closing', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        encodeWavReportingDone();
        const closing = createDeferred<void>();
        const writable = {
            write: vi.fn(() => Promise.resolve()),
            close: vi.fn(() => closing.promise),
            abort: vi.fn(() => Promise.resolve()),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi.fn().mockResolvedValue({ createWritable: vi.fn(() => Promise.resolve(writable)) })
        );

        try {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => {
                expect(writable.close).toHaveBeenCalledTimes(1);
            });

            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                closing.reject(new Error('Disk full'));
            });

            await waitFor(() => {
                expect(screen.getByText('Disk full')).toBeInTheDocument();
            });
            expect(mocks.loggerError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Export failed' }));
            expect(screen.queryByText('Export cancelled.')).not.toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /^close$/i })).not.toBeInTheDocument();
            expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        } finally {
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('still writes every format when no Cancel is pressed', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav', 'mp3'],
            sampleRate: 44100,
            bitDepth: 24,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });
        vi.mocked(audioBufferToMp3).mockResolvedValue(new Uint8Array([4, 5, 6]));

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(2);
        });
        expect(mocks.renderOffline).toHaveBeenCalledWith(
            expect.objectContaining({ sampleRate: 44_100, bandLimitUnityAudioClips: false })
        );
        expect(mocks.writeNativeAudioStemFile.mock.calls.map((call) => call[0].fileName.slice(-4))).toEqual([
            '.wav',
            '.mp3',
        ]);
        expect(mocks.writeNativeAudioStemFile.mock.calls.map((call) => call[0].bytes)).toEqual([
            new Uint8Array([1, 2, 3]),
            new Uint8Array([4, 5, 6]),
        ]);
        expect(
            mocks.writeNativeAudioStemFile.mock.calls.every((call) => call[0].directoryPath === '/tmp/sourdaw-stems')
        ).toBe(true);
    });

    it('should stop offering 32-bit once FLAC is selected instead of downgrading it (OE-8)', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav', 'flac'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });

        render(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(screen.queryByRole('radio', { name: '32-bit' })).toBeNull();
        expect(screen.getByRole('radio', { name: '24-bit' })).toBeInTheDocument();
        expect(screen.getByRole('radio', { name: '16-bit' })).toBeInTheDocument();
    });

    it('should encode FLAC at the selected bit depth rather than a hardcoded 16 (OE-8)', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['flac'],
            sampleRate: 44100,
            bitDepth: 24,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });
        vi.mocked(audioBufferToFlac).mockResolvedValue(new Uint8Array([7, 7, 7]));
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.flac');

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(audioBufferToFlac).toHaveBeenCalledTimes(1);
        });
        expect(vi.mocked(audioBufferToFlac).mock.calls[0]![1]).toBe(24);
    });

    it('should hand the encoder a seeded dither when repeatable export is selected', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav'],
            sampleRate: 44100,
            bitDepth: 16,
            mp3BitRate: 128,
            dither: 'seeded',
            normalization: 'off',
        });
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.wav');

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });
        // Without a seed reaching the encoder the export still succeeds, it is
        // just irreproducible — so the seed itself is the assertion.
        const ditherArgument = mocks.encodeWav.mock.calls[0]![3] as { mode: string; seed?: number };
        expect(ditherArgument.mode).toBe('tpdf');
        expect(typeof ditherArgument.seed).toBe('number');
    });

    it('should hand the encoder an off-dither setting for a bit-exact bounce', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav'],
            sampleRate: 44100,
            bitDepth: 16,
            mp3BitRate: 128,
            dither: 'none',
            normalization: 'off',
        });
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.wav');

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });
        expect(mocks.encodeWav.mock.calls[0]![3]).toEqual({ mode: 'none' });
    });

    it('should normalize the exported audio to the loudness target when R128 is selected', async () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav'],
            sampleRate: 44100,
            bitDepth: 24,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'r128',
        });

        // One second of a -20 dBFS 1 kHz tone: long enough for the gating
        // blocks, and a known loudness to correct from.
        const buffer = MockAudioBuffer.create(2, 44100, 44100);
        const amplitude = 10 ** (-20 / 20);
        for (let channel = 0; channel < 2; channel++) {
            const samples = buffer.getChannelData(channel);
            for (let index = 0; index < samples.length; index++) {
                samples[index] = amplitude * Math.sin((2 * Math.PI * 1000 * index) / 44100);
            }
        }
        mocks.renderOffline.mockResolvedValue(buffer);
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.wav');

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });

        let encodedPeak = 0;
        const encodedChannel = buffer.getChannelData(0);
        for (const sample of encodedChannel) {
            encodedPeak = Math.max(encodedPeak, Math.abs(sample * (mocks.encodeWav.mock.calls[0]![0].gain ?? 1)));
        }

        // -20 LUFS raised to the -14 LUFS target is +6 dB, so the -20 dBFS tone
        // should now peak near -14 dBFS. The true-peak ceiling is -1 dBTP and is
        // nowhere near binding here.
        expect(20 * Math.log10(encodedPeak)).toBeCloseTo(-14, 1);
    });

    it('should leave the exported audio at its authored level when normalization is off', async () => {
        const buffer = MockAudioBuffer.create(2, 44100, 44100);
        const amplitude = 10 ** (-20 / 20);
        for (let channel = 0; channel < 2; channel++) {
            const samples = buffer.getChannelData(channel);
            for (let index = 0; index < samples.length; index++) {
                samples[index] = amplitude * Math.sin((2 * Math.PI * 1000 * index) / 44100);
            }
        }
        mocks.renderOffline.mockResolvedValue(buffer);
        mocks.selectNativeAudioExportFile.mockResolvedValue('/tmp/sourdaw-export.wav');

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(mocks.encodeWav).toHaveBeenCalledTimes(1);
        });

        let encodedPeak = 0;
        for (const sample of buffer.getChannelData(0)) {
            encodedPeak = Math.max(encodedPeak, Math.abs(sample));
        }

        // Default is 'off': the mix keeps the level it was authored at.
        expect(20 * Math.log10(encodedPeak)).toBeCloseTo(-20, 1);
    });

    it('should stop offering 32-bit when FLAC is toggled on while 32-bit is chosen (OE-8)', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        expect(screen.getByRole('radio', { name: '32-bit' })).toBeInTheDocument();

        fireEvent.click(screen.getByRole('checkbox', { name: /flac/i }));

        expect(screen.queryByRole('radio', { name: '32-bit' })).toBeNull();
        expect(screen.getByRole('radio', { name: '24-bit' })).toBeInTheDocument();
    });

    it('should keep the stored 32-bit preference intact across a FLAC toggle on and off (OE-8)', () => {
        vi.mocked(loadExportSettings).mockReturnValueOnce({
            formats: ['wav'],
            sampleRate: 44100,
            bitDepth: 32,
            mp3BitRate: 128,
            dither: 'random',
            normalization: 'off',
        });

        render(<ExportDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('checkbox', { name: /flac/i }));
        fireEvent.click(screen.getByRole('checkbox', { name: /flac/i }));

        // Withdrawing an option while FLAC is on must not rewrite what the user
        // chose: unchecking FLAC has to restore 32-bit, in the UI and on disk.
        expect(screen.getByRole('radio', { name: '32-bit' })).toBeInTheDocument();
        const persistedDepths = vi.mocked(saveExportSettings).mock.calls.map((call) => call[0].bitDepth);
        expect(persistedDepths).toEqual([32, 32]);
    });

    it('renders one advisory per Toaster pattern the selector reports and keeps Start enabled', () => {
        mocks.listToasterPatternsOutsideArrangement.mockReturnValue([
            { trackId: 'track-1', trackName: 'Drums', deviceName: 'Toaster' },
        ]);

        render(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(
            screen.getByText(
                'Toaster "Toaster" on "Drums" has a sequencer pattern that is not in the arrangement. Use To timeline on the device to include it in the export.'
            )
        ).toBeInTheDocument();
        // Non-blocking: the advisory never disables Start.
        expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
    });

    it('renders no advisory when the selector reports no pattern outside the arrangement', () => {
        mocks.listToasterPatternsOutsideArrangement.mockReturnValue([]);

        render(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(screen.queryByText(/has a sequencer pattern that is not in the arrangement/i)).not.toBeInTheDocument();
    });

    it('starts fresh on reopen after a completed export so a second export is possible', async () => {
        // AppShell keeps the dialog mounted and toggles only `open`; the rerender
        // pair below reproduces exactly that close-then-reopen sequence.
        const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(screen.getByText(/Export complete/)).toBeInTheDocument();
        });

        view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(screen.queryByText(/Export complete/)).not.toBeInTheDocument();
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /^close$/i })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
    });

    it('does not let a completed export auto-close a dialog reopened within the timer window', async () => {
        // The success auto-close timer is armed by the finishing export; closing
        // and reopening inside its window starts a new session, and the stale
        // timer must not fire onClose against that fresh session.
        const onClose = vi.fn();
        const view = render(<ExportDialog open={true} onClose={onClose} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(screen.getByText(/Export complete/)).toBeInTheDocument();
        });

        view.rerender(<ExportDialog open={false} onClose={onClose} />);
        view.rerender(<ExportDialog open={true} onClose={onClose} />);

        await new Promise((resolve) => {
            setTimeout(resolve, 2600);
        });
        expect(onClose).not.toHaveBeenCalled();
    });

    it('starts fresh on reopen after a failed export so no stale error remains', async () => {
        mocks.writeNativeAudioMixdownFile.mockRejectedValueOnce(new Error('disk full'));
        const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(screen.getByText('disk full')).toBeInTheDocument();
        });

        view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(screen.queryByText('disk full')).not.toBeInTheDocument();
        expect(screen.queryByText('Export failed.')).not.toBeInTheDocument();
        expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
    });

    it('renders the failure status beside the error when an export fails', async () => {
        mocks.writeNativeAudioMixdownFile.mockRejectedValueOnce(new Error('disk full'));

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(screen.getByText('Export failed.')).toBeInTheDocument();
        });
        expect(screen.getByText('disk full')).toBeInTheDocument();
    });

    it('wraps a long failure message and scrolls it instead of clipping it', async () => {
        // Native write failures carry the command plus the full output path. jsdom
        // cannot measure wrapping, so the observable is the classes that decide it.
        mocks.writeNativeAudioMixdownFile.mockRejectedValueOnce(
            new Error(
                'Bake failed: sourdaw-mixdown exited 1 while writing "/Users/musician/Bounces/My Song (final mix) 2026-10-07.wav"'
            )
        );

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        const errorNode = await screen.findByText(/Bake failed:/);
        const alert = screen.getByRole('alert');
        expect(alert).toContainElement(errorNode);
        expect(errorNode).toHaveClass('break-words');
        expect(errorNode.className).not.toMatch(/truncate|line-clamp|whitespace-nowrap/u);
        expect(alert).toHaveClass('max-h-[min(8rem,25dvh)]', 'overflow-y-auto');
    });

    it('holds the foot readout to its minimum height in the ready layout', () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        const summary = screen.getByRole('group', { name: 'Export summary' });
        expect(summary.firstElementChild).toHaveClass('min-h-16');
    });

    it('holds the foot readout to the same minimum height during a retry flight after a failed export', async () => {
        mocks.writeNativeAudioMixdownFile.mockRejectedValueOnce(new Error('disk full'));
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(screen.getByText('disk full')).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await screen.findByRole('progressbar');
        const progress = screen.getByRole('group', { name: 'Export progress' });
        expect(progress.firstElementChild).toHaveClass('min-h-16');
    });

    it('paints the export progress fill in forced colours, where its lit background is dropped', async () => {
        mocks.writeNativeAudioMixdownFile.mockRejectedValueOnce(new Error('disk full'));
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(screen.getByText('disk full')).toBeInTheDocument();
        });

        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        const track = await screen.findByRole('progressbar');
        expect(track.firstElementChild).toHaveClass('forced-colors:bg-[Highlight]');
    });

    // A caller's shadow replaces the key's own, and in light the pressed gradient equals the resting one.
    it('leaves the Export key its own shadow, so a press shows', () => {
        render(<ExportDialog open={true} onClose={vi.fn()} />);

        const key = screen.getByTestId('export-start');
        const shadows = key.className.split(' ').filter((name) => /(^|:)shadow-/u.test(name));

        expect(key).toBeEnabled();
        // The pressed rule carries the deeper shadow (controlContrast.spec), and no caller class replaces it.
        expect(key).toHaveClass('daw-brass', 'active:daw-brass-pressed');
        expect(shadows).toEqual([]);
    });

    it('detects no tail while it is closed, and detects it again each time it opens', () => {
        const view = render(<ExportDialog open={false} onClose={vi.fn()} />);

        expect(mocks.getAutoDetectedTailSeconds).not.toHaveBeenCalled();

        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);
        expect(mocks.getAutoDetectedTailSeconds).toHaveBeenCalled();

        mocks.getAutoDetectedTailSeconds.mockClear();
        view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
        expect(mocks.getAutoDetectedTailSeconds).not.toHaveBeenCalled();

        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);
        expect(mocks.getAutoDetectedTailSeconds).toHaveBeenCalled();
    });

    it('holds the last detected tail while closed, and measures again on reopening', () => {
        const input = { enabled: true, honorMuted: true, tracks: [], soloMode: 'sip' as const, automationLanes: [] };
        const { result, rerender } = renderHook((live: boolean) => useDetectedTail({ ...input, live }), {
            initialProps: true,
        });
        mocks.getAutoDetectedTailSeconds.mockReturnValue({ seconds: 5, uncappedSeconds: 5, clamped: false });

        rerender(false);
        expect(result.current?.seconds).toBe(2);

        rerender(true);
        expect(result.current?.seconds).toBe(5);
    });

    it('names the clip target in the foot, and says when the chosen track no longer exists', () => {
        const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
        const summary = () => screen.getByRole('group', { name: 'Export summary' });
        expect(summary()).toHaveTextContent('New audio track');

        fireEvent.change(screen.getByLabelText('Target track'), { target: { value: 'track-1' } });
        expect(summary()).toHaveTextContent('Track 1');

        setProjectTracks([]);
        view.rerender(<ExportDialog open={true} onClose={vi.fn()} />);

        expect(summary()).toHaveTextContent('Missing track');
        expect(summary()).not.toHaveTextContent('New audio track');
        expect(screen.getByLabelText('Target track')).toHaveDisplayValue('Missing track');
    });

    it('surfaces a native destination error without rendering and allows retry', async () => {
        mocks.selectNativeAudioExportFile.mockRejectedValueOnce(new Error('Permission denied'));

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));

        await waitFor(() => {
            expect(screen.getByText('Permission denied')).toBeInTheDocument();
        });
        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Permission denied', 'error');
        expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
        expect(screen.queryByText(/Export complete/)).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('export-start'));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
    });

    it.each([
        { destinationType: 'file', formats: ['wav'] as const, path: '/tmp/sourdaw-export.wav' },
        { destinationType: 'directory', formats: ['wav', 'mp3'] as const, path: '/tmp/sourdaw-mixdown' },
    ])(
        'keeps the original export cancellable after a repeated start during native $destinationType selection',
        async ({ destinationType, formats, path }) => {
            vi.mocked(loadExportSettings).mockReturnValueOnce({
                formats: [...formats],
                sampleRate: 44100,
                bitDepth: 24,
                mp3BitRate: 128,
                dither: 'random',
                normalization: 'off',
            });
            const destination = createDeferred<string | null>();
            const picker =
                destinationType === 'file' ? mocks.selectNativeAudioExportFile : mocks.selectNativeAudioExportDirectory;
            picker.mockReturnValue(destination.promise);
            const encoding = createDeferred<Uint8Array>();
            mocks.encodeWav.mockReturnValue(encoding.promise);

            const view = render(<ExportDialog open={true} onClose={vi.fn()} />);
            try {
                const start = screen.getByTestId('export-start');
                act(() => {
                    fireEvent.click(start);
                    fireEvent.click(start);
                });
                expect(picker).toHaveBeenCalledTimes(1);
                expect(mocks.renderOffline).not.toHaveBeenCalled();

                await act(async () => destination.resolve(path));
                await waitFor(() => expect(mocks.encodeWav).toHaveBeenCalledTimes(1));
                expect(mocks.renderOffline).toHaveBeenCalledTimes(1);

                fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
                await act(async () => encoding.resolve(new Uint8Array([1, 2, 3])));
                expect(await screen.findByText('Export cancelled.')).toBeInTheDocument();

                expect(mocks.commit).not.toHaveBeenCalled();
                expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
                expect(mocks.encodeMp3).not.toHaveBeenCalled();
                expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
            } finally {
                view.unmount();
                await act(async () => {
                    destination.resolve(null);
                    encoding.resolve(new Uint8Array());
                });
            }
        }
    );

    it('retires a pending native destination when Cancel closes the dialog', async () => {
        const destination = createDeferred<string | null>();
        mocks.selectNativeAudioExportFile.mockReturnValueOnce(destination.promise);
        const onClose = vi.fn();
        const view = render(<ExportDialog open={true} onClose={onClose} />);
        selectPodcastEpisode();
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(onClose).toHaveBeenCalledTimes(1);
        view.rerender(<ExportDialog open={false} onClose={onClose} />);
        await act(async () => destination.resolve('/tmp/retired-podcast.mp3'));

        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('does not let an older native destination start an export in a reopened dialog', async () => {
        const destination = createDeferred<string | null>();
        const currentDestination = createDeferred<string | null>();
        mocks.selectNativeAudioExportFile
            .mockReturnValueOnce(destination.promise)
            .mockReturnValueOnce(currentDestination.promise);
        const onClose = vi.fn();
        const view = render(<ExportDialog open={true} onClose={onClose} />);
        selectPodcastEpisode();
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        view.rerender(<ExportDialog open={false} onClose={onClose} />);
        view.rerender(<ExportDialog open={true} onClose={onClose} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(2);
        await act(async () => destination.resolve('/tmp/older-podcast.mp3'));

        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(audioBufferToMp3).not.toHaveBeenCalled();
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        fireEvent.click(screen.getByTestId('export-start'));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(2);
        await act(async () => currentDestination.resolve('/tmp/current-podcast.mp3'));
        await waitFor(() => expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1));
        expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledWith(
            expect.objectContaining({ selectedFilePath: '/tmp/current-podcast.mp3' })
        );
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalledWith(
            expect.objectContaining({ selectedFilePath: '/tmp/older-podcast.mp3' })
        );
    });

    it('does not show an older native picker error in a reopened dialog', async () => {
        const destination = createDeferred<string | null>();
        const currentDestination = createDeferred<string | null>();
        mocks.selectNativeAudioExportFile
            .mockReturnValueOnce(destination.promise)
            .mockReturnValueOnce(currentDestination.promise);
        const onClose = vi.fn();
        const view = render(<ExportDialog open={true} onClose={onClose} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        view.rerender(<ExportDialog open={false} onClose={onClose} />);
        view.rerender(<ExportDialog open={true} onClose={onClose} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(2);
        await act(async () => destination.reject(new Error('Older picker failure')));

        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(mocks.writeNativeAudioMixdownFile).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByText('Older picker failure')).not.toBeInTheDocument();
        await act(async () => currentDestination.resolve('/tmp/current-after-error.wav'));
        await waitFor(() => expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledTimes(1));
        expect(mocks.writeNativeAudioMixdownFile).toHaveBeenCalledWith(
            expect.objectContaining({ selectedFilePath: '/tmp/current-after-error.wav' })
        );
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Older picker failure', 'error');
    });

    it('reports a browser picker failure visibly before restoring or rendering any audio', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        vi.stubGlobal('showSaveFilePicker', vi.fn().mockRejectedValue(new Error('Save picker failed')));
        const createObjectURL = vi.spyOn(URL, 'createObjectURL');
        try {
            render(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(screen.getByText('Save picker failed')).toBeInTheDocument());
            expect(mocks.renderOffline).not.toHaveBeenCalled();
            expect(mocks.restoreCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
            expect(createObjectURL).not.toHaveBeenCalled();
            expect(mocks.notifyUser).toHaveBeenCalledWith('Save picker failed', 'error');
        } finally {
            createObjectURL.mockRestore();
            vi.unstubAllGlobals();
        }
    });

    it.each(['resolve', 'reject'] as const)(
        'aborts a browser destination immediately when Cancel interrupts a pending write that later %s',
        async (settlement) => {
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
            const pendingWrite = createDeferred<void>();
            const writable = {
                write: vi.fn(() => pendingWrite.promise),
                close: vi.fn().mockResolvedValue(undefined),
                abort: vi.fn().mockResolvedValue(undefined),
            };
            vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => writable }));
            const view = render(<ExportDialog open onClose={vi.fn()} />);
            let settled = false;
            try {
                fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
                await waitFor(() => expect(writable.write).toHaveBeenCalledTimes(1));

                fireEvent.click(screen.getByRole('button', { name: 'Cancel export' }));

                await waitFor(() => expect(writable.abort).toHaveBeenCalledTimes(1));
                await waitFor(() => expect(screen.getByText('Export cancelled.')).toBeInTheDocument());
                expect(writable.close).not.toHaveBeenCalled();
                expect(mocks.notifyUser).not.toHaveBeenCalledWith('Audio exported', 'success');

                await act(async () => {
                    settled = true;
                    if (settlement === 'resolve') {
                        pendingWrite.resolve();
                    } else {
                        pendingWrite.reject(new Error('Late sink failure'));
                    }
                    await pendingWrite.promise.catch(() => undefined);
                });
                expect(writable.close).not.toHaveBeenCalled();
                expect(screen.queryByText('Late sink failure')).not.toBeInTheDocument();
            } finally {
                if (!settled) {
                    pendingWrite.resolve();
                }
                view.unmount();
                vi.unstubAllGlobals();
            }
        }
    );

    it('closes a dialog with a blocked browser write without affecting its reopened export', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        const oldWrite = createDeferred<void>();
        const oldWritable = {
            write: vi.fn(() => oldWrite.promise),
            close: vi.fn().mockResolvedValue(undefined),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        const currentWritable = {
            write: vi.fn().mockResolvedValue(undefined),
            close: vi.fn().mockResolvedValue(undefined),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        const picker = vi
            .fn()
            .mockResolvedValueOnce({ createWritable: async () => oldWritable })
            .mockResolvedValueOnce({ createWritable: async () => currentWritable });
        vi.stubGlobal('showSaveFilePicker', picker);
        const view = render(<ExportDialog open onClose={vi.fn()} />);
        try {
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(oldWritable.write).toHaveBeenCalledTimes(1));

            view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
            await waitFor(() => expect(oldWritable.abort).toHaveBeenCalledTimes(1));
            view.rerender(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(currentWritable.close).toHaveBeenCalledTimes(1));
            expect(mocks.notifyUser).toHaveBeenCalledWith('Audio exported', 'success');

            await act(async () => {
                oldWrite.reject(new Error('Retired sink failure'));
                await oldWrite.promise.catch(() => undefined);
            });
            expect(oldWritable.close).not.toHaveBeenCalled();
            expect(currentWritable.close).toHaveBeenCalledTimes(1);
            expect(screen.getByText('Export complete.')).toBeInTheDocument();
            expect(screen.queryByText('Retired sink failure')).not.toBeInTheDocument();
        } finally {
            oldWrite.resolve();
            view.unmount();
            vi.unstubAllGlobals();
        }
    });

    it('keeps a reopened export pending when an older browser close finishes', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        const oldClosing = createDeferred<void>();
        const currentClosing = createDeferred<void>();
        const oldWritable = {
            write: vi.fn().mockResolvedValue(undefined),
            close: vi.fn(() => oldClosing.promise),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        const currentWritable = {
            write: vi.fn().mockResolvedValue(undefined),
            close: vi.fn(() => currentClosing.promise),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        vi.stubGlobal(
            'showSaveFilePicker',
            vi
                .fn()
                .mockResolvedValueOnce({ createWritable: async () => oldWritable })
                .mockResolvedValueOnce({ createWritable: async () => currentWritable })
        );
        const onClose = vi.fn();
        const view = render(<ExportDialog open onClose={onClose} />);
        try {
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(oldWritable.close).toHaveBeenCalledTimes(1));
            view.rerender(<ExportDialog open={false} onClose={onClose} />);
            view.rerender(<ExportDialog open onClose={onClose} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(currentWritable.close).toHaveBeenCalledTimes(1));
            const pendingProgress = screen.getByRole('progressbar').getAttribute('aria-valuenow');
            expect(screen.getByText('Rendering mixdown…')).toBeInTheDocument();

            vi.useFakeTimers();
            await act(async () => {
                oldClosing.resolve();
                await oldClosing.promise;
            });
            expect(screen.queryByText(/Export complete/)).not.toBeInTheDocument();
            expect(screen.getByText('Rendering mixdown…')).toBeInTheDocument();
            expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', pendingProgress);
            expect(screen.getByRole('button', { name: /cancel export/i })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /export mixdown/i })).not.toBeInTheDocument();
            expect(mocks.notifyUser).not.toHaveBeenCalledWith(expect.anything(), 'success');
            await act(async () => vi.advanceTimersByTimeAsync(2500));
            expect(onClose).not.toHaveBeenCalled();
            expect(oldWritable.abort).not.toHaveBeenCalled();
            expect(currentWritable.abort).not.toHaveBeenCalled();

            await act(async () => {
                currentClosing.resolve();
                await currentClosing.promise;
            });
            expect(screen.getByText('Export complete.')).toBeInTheDocument();
            expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
            expect(screen.getByRole('button', { name: /^close$/i })).toBeInTheDocument();
            expect(mocks.notifyUser.mock.calls.filter((call) => call[1] === 'success')).toHaveLength(1);
            await act(async () => vi.advanceTimersByTimeAsync(2500));
            expect(onClose).toHaveBeenCalledTimes(1);
        } finally {
            oldClosing.resolve();
            currentClosing.resolve();
            view.unmount();
            vi.unstubAllGlobals();
            vi.clearAllTimers();
            vi.useRealTimers();
        }
    });

    it('logs an older cleanup failure without replacing a reopened export failure', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        const oldWrite = createDeferred<void>();
        const oldAbort = createDeferred<void>();
        const oldWritable = {
            write: vi.fn(() => oldWrite.promise),
            close: vi.fn().mockResolvedValue(undefined),
            abort: vi.fn(() => oldAbort.promise),
        };
        vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => oldWritable }));
        const view = render(<ExportDialog open onClose={vi.fn()} />);
        try {
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(oldWritable.write).toHaveBeenCalledTimes(1));

            view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
            await waitFor(() => expect(oldWritable.abort).toHaveBeenCalledTimes(1));

            const freshWritable = {
                write: vi.fn().mockRejectedValue(new Error('Fresh export failure')),
                close: vi.fn().mockResolvedValue(undefined),
                abort: vi.fn().mockResolvedValue(undefined),
            };
            vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => freshWritable }));
            view.rerender(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await waitFor(() => expect(screen.getByText('Fresh export failure')).toBeInTheDocument());

            await act(async () => {
                oldAbort.reject(new Error('Retired cleanup failure'));
                await oldAbort.promise.catch(() => undefined);
            });
            await waitFor(() => {
                expect(mocks.loggerError).toHaveBeenCalledWith(
                    expect.objectContaining({ message: 'Export cleanup failed' })
                );
            });

            expect(screen.getByText('Fresh export failure')).toBeInTheDocument();
            expect(screen.queryByText('Retired cleanup failure')).not.toBeInTheDocument();
        } finally {
            oldWrite.resolve();
            oldAbort.resolve();
            view.unmount();
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('does not let a cancelled older session unlock a reopened export at its timer deadline', async () => {
        vi.useFakeTimers();
        const oldRendering = createDeferred<AudioBuffer>();
        const oldRenderStarted = createDeferred<void>();
        mocks.renderOffline.mockImplementationOnce(() => {
            oldRenderStarted.resolve();
            return oldRendering.promise;
        });
        const view = render(<ExportDialog open onClose={vi.fn()} />);
        const currentWrite = createDeferred<void>();
        const currentWriteStarted = createDeferred<void>();
        const currentWritable = {
            write: vi.fn(() => {
                currentWriteStarted.resolve();
                return currentWrite.promise;
            }),
            close: vi.fn().mockResolvedValue(undefined),
            abort: vi.fn().mockResolvedValue(undefined),
        };
        try {
            fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
            fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
            await act(async () => oldRenderStarted.promise);
            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => {
                oldRendering.reject(new Error('Export cancelled'));
                await oldRendering.promise.catch(() => undefined);
            });
            await vi.waitFor(() => expect(screen.getByText('Export cancelled.')).toBeInTheDocument());
            expect(screen.getByRole('button', { name: /cancel export/i })).toBeInTheDocument();

            view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
            vi.stubGlobal('showSaveFilePicker', async () => ({ createWritable: async () => currentWritable }));
            view.rerender(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /mixdown/i }));
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await act(async () => currentWriteStarted.promise);

            expect(screen.getByRole('button', { name: /cancel export/i })).toBeInTheDocument();
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1500);
            });

            expect(screen.getByRole('button', { name: /cancel export/i })).toBeInTheDocument();
            expect(screen.queryByRole('button', { name: /export mixdown/i })).not.toBeInTheDocument();
            expect(currentWritable.close).not.toHaveBeenCalled();
        } finally {
            currentWrite.resolve();
            view.unmount();
            vi.unstubAllGlobals();
            vi.clearAllTimers();
            vi.useRealTimers();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    describe('the timers an export session arms', () => {
        const startFakeTimerSession = (): void => {
            vi.useFakeTimers();
        };

        const finishFakeTimerSession = (): void => {
            vi.clearAllTimers();
            vi.useRealTimers();
        };

        // Flushes React inside act on every poll, so the awaited update is never an unwrapped one.
        const waitForUnderFakeTimers = (assertion: () => void): Promise<void> =>
            vi.waitFor(async () => {
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(0);
                });
                assertion();
            });

        const findTextUnderFakeTimers = (text: string | RegExp): Promise<void> =>
            waitForUnderFakeTimers(() => expect(screen.getByText(text)).toBeInTheDocument());

        const completeExport = async (): Promise<void> => {
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await findTextUnderFakeTimers(/Export complete/);
        };

        it('leaves no pending auto-close and never closes after the open dialog unmounts', async () => {
            startFakeTimerSession();
            try {
                const onClose = vi.fn();
                const view = render(<ExportDialog open onClose={onClose} />);
                await completeExport();
                expect(vi.getTimerCount()).toBeGreaterThan(0);

                view.unmount();
                expect(vi.getTimerCount()).toBe(0);

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(2600);
                });
                expect(onClose).not.toHaveBeenCalled();
            } finally {
                finishFakeTimerSession();
            }
        });

        it('leaves no pending Render to clip auto-close and never closes after the open dialog unmounts', async () => {
            startFakeTimerSession();
            try {
                const onClose = vi.fn();
                vi.mocked(renderToClip).mockResolvedValue({
                    trackId: 'track-1',
                    clipId: 'clip-new',
                    audioBufferId: 'rendered-1',
                });
                const view = render(<ExportDialog open onClose={onClose} />);
                fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
                fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
                await waitForUnderFakeTimers(() =>
                    expect(mocks.notifyUser).toHaveBeenCalledWith('Rendered audio placed as a new clip', 'success')
                );
                expect(vi.getTimerCount()).toBeGreaterThan(0);

                view.unmount();
                expect(vi.getTimerCount()).toBe(0);

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(1600);
                });
                expect(onClose).not.toHaveBeenCalled();
            } finally {
                finishFakeTimerSession();
            }
        });

        it('drops the pending auto-close when the dialog closes, and keeps a reopened session open', async () => {
            startFakeTimerSession();
            try {
                const onClose = vi.fn();
                const view = render(<ExportDialog open onClose={onClose} />);
                await completeExport();
                expect(vi.getTimerCount()).toBeGreaterThan(0);

                view.rerender(<ExportDialog open={false} onClose={onClose} />);
                expect(vi.getTimerCount()).toBe(0);
                view.rerender(<ExportDialog open onClose={onClose} />);

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(2600);
                });
                expect(onClose).not.toHaveBeenCalled();
                expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
            } finally {
                finishFakeTimerSession();
            }
        });

        it('still auto-closes a session that stays open for the full success window', async () => {
            startFakeTimerSession();
            try {
                const onClose = vi.fn();
                render(<ExportDialog open onClose={onClose} />);
                await completeExport();

                await act(async () => {
                    await vi.advanceTimersByTimeAsync(2400);
                });
                expect(onClose).not.toHaveBeenCalled();
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(200);
                });
                expect(onClose).toHaveBeenCalledTimes(1);
            } finally {
                finishFakeTimerSession();
            }
        });

        it.each([
            ['Render to clip', /render to clip/i, 'Render to clip'],
            ['mixdown', /^Mixdown$/i, /export mixdown/i],
        ])(
            'leaves no pending unlock when the dialog unmounts in the cancelled %s window',
            async (_mode, modeButton, startButton) => {
                startFakeTimerSession();
                const rendering = createDeferred<AudioBuffer>();
                const renderStarted = createDeferred<void>();
                mocks.renderOffline.mockImplementationOnce(() => {
                    renderStarted.resolve();
                    return rendering.promise;
                });
                const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
                try {
                    const view = render(<ExportDialog open onClose={vi.fn()} />);
                    fireEvent.click(screen.getByRole('radio', { name: modeButton }));
                    fireEvent.click(screen.getByRole('button', { name: startButton }));
                    await act(async () => renderStarted.promise);
                    fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
                    await act(async () => {
                        rendering.reject(new Error('Export cancelled'));
                        await rendering.promise.catch(() => undefined);
                    });
                    await findTextUnderFakeTimers('Export cancelled.');
                    expect(vi.getTimerCount()).toBeGreaterThan(0);

                    view.unmount();
                    expect(vi.getTimerCount()).toBe(0);

                    await act(async () => {
                        await vi.advanceTimersByTimeAsync(1600);
                    });
                    expect(consoleError).not.toHaveBeenCalled();
                } finally {
                    consoleError.mockRestore();
                    finishFakeTimerSession();
                }
            }
        );

        it('arms no unlock when the dialog unmounts while the cancelled render is still unwinding', async () => {
            startFakeTimerSession();
            const rendering = createDeferred<AudioBuffer>();
            const renderStarted = createDeferred<void>();
            mocks.renderOffline.mockImplementationOnce(() => {
                renderStarted.resolve();
                return rendering.promise;
            });
            try {
                const view = render(<ExportDialog open onClose={vi.fn()} />);
                fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
                fireEvent.click(screen.getByRole('button', { name: 'Render to clip' }));
                await act(async () => renderStarted.promise);

                view.unmount();
                await act(async () => {
                    rendering.reject(new Error('Export cancelled'));
                    await rendering.promise.catch(() => undefined);
                });
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                finishFakeTimerSession();
            }
        });
    });

    it('retires a pending browser destination when the dialog closes and reopens', async () => {
        vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(false);
        const destination = createDeferred<FileSystemFileHandle>();
        const showSaveFilePicker = vi.fn().mockReturnValue(destination.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
        try {
            const onClose = vi.fn();
            const view = render(<ExportDialog open={true} onClose={onClose} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            expect(showSaveFilePicker).toHaveBeenCalledTimes(1);

            view.rerender(<ExportDialog open={false} onClose={onClose} />);
            view.rerender(<ExportDialog open={true} onClose={onClose} />);
            const writable = {
                write: vi.fn().mockResolvedValue(undefined),
                close: vi.fn().mockResolvedValue(undefined),
                abort: vi.fn().mockResolvedValue(undefined),
            };
            const createWritable = vi.fn().mockResolvedValue(writable);
            await act(async () => destination.resolve({ createWritable } as unknown as FileSystemFileHandle));

            await waitFor(() => expect(writable.abort).toHaveBeenCalledTimes(1));
            expect(mocks.renderOffline).not.toHaveBeenCalled();
            expect(audioBufferToMp3).not.toHaveBeenCalled();
            expect(writable.write).not.toHaveBeenCalled();
            expect(writable.close).not.toHaveBeenCalled();
            expect(mocks.notifyUser).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
        } finally {
            vi.unstubAllGlobals();
            vi.mocked(isNativeProjectRuntimeAvailable).mockReturnValue(true);
        }
    });

    it('stops before rendering when destination selection is aborted', async () => {
        const abortError = new Error('The user aborted a request.');
        abortError.name = 'AbortError';
        let rejectSelection: (error: Error) => void = () => {
            throw new Error('Destination selection was not started');
        };
        const selection = new Promise<string | null>((_resolve, reject) => {
            rejectSelection = reject;
        });
        mocks.selectNativeAudioExportFile.mockReturnValue(selection);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);
        });

        await act(async () => {
            rejectSelection(abortError);
        });

        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByText('The user aborted a request.')).not.toBeInTheDocument();
        expect(screen.queryByText('Export failed.')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
    });

    it('can retry after dismissing native destination selection without rendering', async () => {
        let resolveSelection: (path: string | null) => void = () => {
            throw new Error('Destination selection was not started');
        };
        const selection = new Promise<string | null>((resolve) => {
            resolveSelection = resolve;
        });
        mocks.selectNativeAudioExportFile.mockReturnValueOnce(selection);

        render(<ExportDialog open={true} onClose={vi.fn()} />);
        fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
        await waitFor(() => {
            expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(1);
        });

        await act(async () => {
            resolveSelection(null);
        });

        expect(mocks.renderOffline).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(screen.queryByText('Export failed.')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /export mixdown/i })).toBeEnabled();
        fireEvent.click(screen.getByTestId('export-start'));
        expect(mocks.selectNativeAudioExportFile).toHaveBeenCalledTimes(2);
        await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
    });

    describe('independent delivery target controls', () => {
        it('exposes all five families and preserves edits when switching, adding, removing and rerendering', () => {
            const view = render(<ExportDialog open onClose={() => {}} />);
            const names = [
                'Spotify stereo master',
                'Apple Music stereo master',
                'YouTube audio master for video',
                'Podcast RSS MP3',
                'Game Audio PCM',
            ];
            for (const name of names) {
                expect(screen.getByRole('checkbox', { name: `Export ${name}` })).toBeInTheDocument();
            }
            editTarget('Podcast RSS MP3');
            fireEvent.click(screen.getByRole('radio', { name: '48.0k' }));
            fireEvent.change(screen.getByRole('spinbutton', { name: 'Target loudness' }), { target: { value: '-20' } });
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
            fireEvent.click(screen.getByRole('radio', { name: 'Mono' }));
            editTarget('Podcast RSS MP3');
            expect(screen.getByRole('radio', { name: '48.0k' })).toBeChecked();
            expect(screen.getByRole('spinbutton', { name: 'Target loudness' })).toHaveAttribute('aria-valuenow', '-20');
            view.rerender(<ExportDialog open onClose={() => {}} />);
            editTarget('Game Audio PCM');
            expect(screen.getByRole('radio', { name: 'Mono' })).toBeChecked();
            fireEvent.click(screen.getByRole('button', { name: 'Reset this target' }));
            expect(screen.getByRole('radio', { name: 'Stereo' })).toBeChecked();
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
            expect(screen.getByRole('checkbox', { name: 'Export Podcast RSS MP3' })).toBeChecked();
        });
        /** The ceiling field stands only beside a loudness target. */
        function renderWithLoudnessTarget(): void {
            render(<ExportDialog open onClose={() => {}} />);
            fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));
            vi.mocked(saveExportSettings).mockClear();
        }

        it('keeps the last true peak ceiling when the field is emptied', () => {
            renderWithLoudnessTarget();
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            fireEvent.change(ceiling, { target: { value: '-3' } });
            expect(vi.mocked(saveExportSettings).mock.calls.at(-1)![0]).toMatchObject({ ceilingDbTp: -3 });
            vi.mocked(saveExportSettings).mockClear();
            fireEvent.change(ceiling, { target: { value: '' } });
            expect(saveExportSettings).not.toHaveBeenCalled();
            const emptied = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            expect(emptied).toHaveAttribute('aria-valuenow', '-3');
            fireEvent.blur(emptied);
            expect(emptied).toHaveValue('−3.0');
        });

        it('shows a true minus sign and takes a typed or pasted hyphen or minus sign', () => {
            renderWithLoudnessTarget();
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            expect(ceiling).toHaveAttribute('inputmode', 'decimal');
            expect(ceiling).toHaveAttribute('aria-valuetext', '−1.0');
            fireEvent.focus(ceiling);

            fireEvent.change(ceiling, { target: { value: '-' } });
            expect(ceiling).toHaveValue('−');
            expect(ceiling).toHaveAttribute('aria-valuenow', '-1');

            fireEvent.change(ceiling, { target: { value: '-3' } });
            expect(ceiling).toHaveValue('−3');
            expect(ceiling).toHaveAttribute('aria-valuenow', '-3');

            fireEvent.change(ceiling, { target: { value: '−4.5' } });
            expect(ceiling).toHaveValue('−4.5');
            expect(vi.mocked(saveExportSettings).mock.calls.at(-1)![0]).toMatchObject({ ceilingDbTp: -4.5 });

            for (const refused of ['−4.5x', '-21', '5']) {
                fireEvent.change(ceiling, { target: { value: refused } });
                expect(ceiling).toHaveValue('−4.5');
            }

            fireEvent.change(ceiling, { target: { value: '-3' } });
            expect(ceiling).toHaveValue('−3');
            fireEvent.blur(ceiling);
            expect(ceiling).toHaveValue('−3.0');
        });

        it('leaves the text and a select-all alone on focus, and restores them when input is refused', () => {
            renderWithLoudnessTarget();
            const ceiling: HTMLInputElement = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            ceiling.setSelectionRange(0, ceiling.value.length);

            fireEvent.focus(ceiling);

            expect(ceiling).toHaveValue('−1.0');
            expect([ceiling.selectionStart, ceiling.selectionEnd]).toEqual([0, 4]);

            ceiling.setSelectionRange(1, 3);
            fireEvent.keyDown(ceiling, { key: 'x' });
            fireEvent.change(ceiling, { target: { value: '−x0' } });
            expect(ceiling).toHaveValue('−1.0');
            expect([ceiling.selectionStart, ceiling.selectionEnd]).toEqual([1, 3]);

            ceiling.setSelectionRange(0, 4);
            fireEvent.paste(ceiling);
            fireEvent.change(ceiling, { target: { value: 'loud' } });
            expect(ceiling).toHaveValue('−1.0');
            expect([ceiling.selectionStart, ceiling.selectionEnd]).toEqual([0, 4]);
        });

        it('restores the selection made without a key or a paste when input is refused', () => {
            renderWithLoudnessTarget();
            const ceiling: HTMLInputElement = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            act(() => ceiling.focus());
            ceiling.setSelectionRange(1, 3);
            fireEvent.mouseUp(ceiling);

            fireEvent.change(ceiling, { target: { value: 'loud' } });

            expect([ceiling.selectionStart, ceiling.selectionEnd]).toEqual([1, 3]);
        });

        it('refuses a drop of its own dragged text and takes a drop from elsewhere', () => {
            renderWithLoudnessTarget();
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            const dataTransfer = { dropEffect: 'move' };

            fireEvent.dragStart(ceiling);

            expect(fireEvent.drop(ceiling, { dataTransfer })).toBe(false);
            expect(dataTransfer.dropEffect).toBe('none');

            fireEvent.dragEnd(ceiling);

            expect(fireEvent.drop(ceiling, { dataTransfer })).toBe(true);
        });

        it('does not step when a modifier is held with an arrow key', () => {
            renderWithLoudnessTarget();
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });

            for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
                fireEvent.keyDown(ceiling, { key: 'ArrowUp', [modifier]: true });
                fireEvent.keyDown(ceiling, { key: 'ArrowDown', [modifier]: true });
            }

            expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
            expect(saveExportSettings).not.toHaveBeenCalled();
        });

        it('steps a loudness field with the arrow keys and holds it at its limits', () => {
            renderWithLoudnessTarget();
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            fireEvent.focus(ceiling);

            fireEvent.keyDown(ceiling, { key: 'ArrowUp' });
            expect(ceiling).toHaveAttribute('aria-valuenow', '-0.9');
            expect(ceiling).toHaveValue('−0.9');

            fireEvent.keyDown(ceiling, { key: 'ArrowDown' });
            fireEvent.keyDown(ceiling, { key: 'ArrowDown' });
            expect(ceiling).toHaveAttribute('aria-valuenow', '-1.1');

            fireEvent.change(ceiling, { target: { value: '0' } });
            fireEvent.keyDown(ceiling, { key: 'ArrowUp' });
            expect(ceiling).toHaveAttribute('aria-valuenow', '0');

            fireEvent.change(ceiling, { target: { value: '-20' } });
            fireEvent.keyDown(ceiling, { key: 'ArrowDown' });
            expect(ceiling).toHaveAttribute('aria-valuenow', '-20');
        });
        it('captures all target overrides before the directory await and renders only once at their maximum rate', async () => {
            const destination = createDeferred<string>();
            mocks.selectNativeAudioExportDirectory.mockReturnValueOnce(destination.promise);
            mocks.renderOffline.mockResolvedValueOnce(createPodcastFixture(48000));
            render(<ExportDialog open onClose={() => {}} />);
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export YouTube audio master for video' }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
            fireEvent.click(screen.getByRole('radio', { name: 'Mono' }));
            fireEvent.click(screen.getByRole('radio', { name: '44.1k' }));
            fireEvent.click(screen.getByTestId('export-start'));
            expect(mocks.selectNativeAudioExportDirectory).toHaveBeenCalledTimes(1);
            expect(mocks.selectNativeAudioExportFile).not.toHaveBeenCalled();
            // Controls still edit the next draft while the destination chooser owns its await.
            fireEvent.click(screen.getByRole('radio', { name: 'Stereo' }));
            fireEvent.click(screen.getByRole('radio', { name: '96.0k' }));
            act(() => destination.resolve('/tmp/multi-target'));
            await waitFor(() => expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(2));
            expect(mocks.renderOffline).toHaveBeenCalledTimes(1);
            expect(mocks.renderOffline).toHaveBeenCalledWith(expect.objectContaining({ sampleRate: 48000 }));
            const game = mocks.encodeWav.mock.calls[1]![0];
            expect(game).toMatchObject({ sampleRate: 44100, numberOfChannels: 1, length: 44100 });
            const names = mocks.writeNativeAudioStemFile.mock.calls.map((call) => call[0].fileName);
            expect(names[0]).toMatch(/__youtube-audio-master\.wav$/);
            expect(names[1]).toMatch(/__game-audio-pcm\.wav$/);
        });
        it('refuses an unresolved source rate and the known LAME96 stereo rate change before storage or render', async () => {
            mocks.getAudioContext.mockReturnValue(null);
            render(<ExportDialog open onClose={() => {}} />);
            editTarget('Spotify stereo master');
            fireEvent.click(screen.getByTestId('export-start'));
            expect(await screen.findByText(/source sample rate/i)).toBeInTheDocument();
            expect(mocks.selectNativeAudioExportFile).not.toHaveBeenCalled();
            editTarget('Custom');
            selectPodcastEpisode();
            fireEvent.click(screen.getByRole('radio', { name: '96k' }));
            fireEvent.click(screen.getByTestId('export-start'));
            await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/96.*stereo/i));
            expect(mocks.selectNativeAudioExportFile).not.toHaveBeenCalled();
            expect(mocks.selectNativeAudioExportDirectory).not.toHaveBeenCalled();
            expect(mocks.renderOffline).not.toHaveBeenCalled();
        });
    });

    describe('WAV loudness reports', () => {
        async function encodeRealWav(): Promise<void> {
            const { audioBufferToWav: realWav } = await vi.importActual<
                typeof import('../../../repositories/audioEncoders/wavEncoder')
            >('../../../repositories/audioEncoders/wavEncoder');
            mocks.encodeWav.mockImplementation(
                async (buffer, depth, progress, dither) =>
                    new Uint8Array(await realWav(buffer, depth, progress, dither))
            );
        }

        function twoStems(): void {
            setProjectTracks([
                { id: 'track-kick', name: 'Kick', kind: 'audio', clips: [] },
                { id: 'track-snare', name: 'Snare', kind: 'audio', clips: [] },
            ]);
            mocks.exportStems.mockResolvedValue(
                new Map([
                    ['track-kick', createPodcastFixture(44100)],
                    ['track-snare', createPodcastFixture(44100)],
                ])
            );
        }

        function writtenFile(fileName: string): Uint8Array {
            const call = mocks.writeNativeAudioStemFile.mock.calls.find(([written]) => written.fileName === fileName);
            if (!call) {
                throw new Error(`${fileName} was not written.`);
            }
            return call[0].bytes;
        }

        it('is off by default and writes only the WAV stems', async () => {
            twoStems();
            await encodeRealWav();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            expect(screen.getByRole('checkbox', { name: 'WAV loudness reports' })).not.toBeChecked();
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            await expectSucceededExportState();
            expect(mocks.writeNativeAudioStemFile.mock.calls.map(([written]) => written.fileName)).toEqual([
                'Kick.wav',
                'Snare.wav',
            ]);
            expect(mocks.registerReportPair).not.toHaveBeenCalled();
            expect(screen.getByText(/Export complete/).textContent).toBe('Export complete.');
            expect(mocks.notifyUser).toHaveBeenCalledWith('Audio exported', 'success');
        });

        it('writes a report of the exact WAV beside each stem and counts them on completion', async () => {
            twoStems();
            await encodeRealWav();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'WAV loudness reports' }));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            await expectSucceededExportState();
            expect(mocks.writeNativeAudioStemFile.mock.calls.map(([written]) => written.fileName)).toEqual([
                'Kick.wav',
                'Kick.wav.loudness.json',
                'Snare.wav',
                'Snare.wav.loudness.json',
            ]);
            expect(mocks.registerReportPair.mock.calls).toEqual([
                ['Kick.wav', 'Kick.wav.loudness.json'],
                ['Snare.wav', 'Snare.wav.loudness.json'],
            ]);
            const wav = writtenFile('Kick.wav');
            const report: unknown = JSON.parse(new TextDecoder().decode(writtenFile('Kick.wav.loudness.json')));
            expect(report).toMatchObject({
                stemId: 'track-kick',
                audioFile: 'Kick.wav',
                wav: { bytes: wav.length, md5: createHash('md5').update(wav).digest('hex') },
                integrated: { unit: 'LUFS' },
                maxShortTerm: { unit: 'LUFS' },
                maxMomentary: { unit: 'LUFS' },
                truePeak: { unit: 'dBTP' },
            });
            expect(screen.getByText(/2 WAV loudness reports/)).toBeInTheDocument();
            expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringMatching(/2 WAV loudness reports/), 'success');
        });

        it('refuses an MP3 beside the WAV stems with reports before choosing a destination or rendering', async () => {
            twoStems();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'WAV loudness reports' }));
            fireEvent.click(screen.getByTestId('export-format-mp3'));
            fireEvent.click(screen.getByTestId('export-start'));
            // Once as the box's caption and once as the refusal.
            await waitFor(() =>
                expect(screen.getAllByText(/WAV loudness reports need a Stems export/)).toHaveLength(2)
            );
            expect(mocks.selectNativeAudioExportDirectory).not.toHaveBeenCalled();
            expect(mocks.selectNativeAudioExportFile).not.toHaveBeenCalled();
            expect(mocks.exportStems).not.toHaveBeenCalled();
            expect(mocks.renderOffline).not.toHaveBeenCalled();
            expect(mocks.writeNativeAudioStemFile).not.toHaveBeenCalled();
        });

        it('ignores a tick left from Stems in a mixdown and keeps it for Stems', async () => {
            twoStems();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'WAV loudness reports' }));
            fireEvent.click(screen.getByRole('radio', { name: /mixdown/i }));
            expect(screen.queryByRole('checkbox', { name: 'WAV loudness reports' })).not.toBeInTheDocument();
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            expect(screen.getByRole('checkbox', { name: 'WAV loudness reports' })).toBeChecked();

            fireEvent.click(screen.getByRole('radio', { name: /mixdown/i }));
            fireEvent.click(screen.getByTestId('export-format-mp3'));
            fireEvent.click(screen.getByTestId('export-format-wav'));
            fireEvent.click(screen.getByTestId('export-start'));
            await expectSucceededExportState();
            expect(screen.queryByText(/WAV loudness reports need a Stems export/)).not.toBeInTheDocument();
            expect(mocks.registerReportPair).not.toHaveBeenCalled();
            expect(mocks.writeNativeAudioStemFile).not.toHaveBeenCalled();
        });

        it('offers no reports for Render to clip', () => {
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /render to clip/i }));
            expect(screen.queryByRole('checkbox', { name: 'WAV loudness reports' })).not.toBeInTheDocument();
        });

        it('locks the box for MP3 only at 96 kHz, which the export plan refuses for its rate first', () => {
            twoStems();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByTestId('export-format-mp3'));
            fireEvent.click(screen.getByTestId('export-format-wav'));
            fireEvent.click(screen.getByRole('radio', { name: '96.0k' }));

            const reports = screen.getByRole('checkbox', { name: 'WAV loudness reports' });
            expect(reports).toBeDisabled();
            expect(reports).toHaveAccessibleDescription(/^WAV loudness reports need a Stems export/);
        });

        it('locks the box with the reason while the formats cannot carry reports, and lets a tick be cleared', () => {
            twoStems();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            const reports = () => screen.getByRole('checkbox', { name: 'WAV loudness reports' });

            fireEvent.click(screen.getByTestId('export-format-mp3'));
            expect(reports()).toBeDisabled();
            expect(reports()).toHaveAccessibleDescription(/^WAV loudness reports need a Stems export/);

            fireEvent.click(screen.getByTestId('export-format-mp3'));
            fireEvent.click(reports());
            fireEvent.click(screen.getByTestId('export-format-mp3'));
            expect(reports()).toBeChecked();
            expect(reports()).toBeEnabled();

            fireEvent.click(reports());
            expect(reports()).not.toBeChecked();
            expect(reports()).toBeDisabled();
        });

        it('keeps focus on a box cleared while its formats cannot carry reports, and locks it on leaving', () => {
            twoStems();
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            const reports = screen.getByRole('checkbox', { name: 'WAV loudness reports' });
            fireEvent.click(reports);
            fireEvent.click(screen.getByTestId('export-format-mp3'));

            act(() => reports.focus());
            fireEvent.click(reports);

            expect(reports).not.toBeChecked();
            expect(reports).toHaveFocus();
            expect(reports).toHaveAttribute('aria-disabled', 'true');

            // It stays reachable, but it cannot be ticked again.
            fireEvent.click(reports);
            expect(reports).not.toBeChecked();

            act(() => reports.blur());
            expect(reports).toBeDisabled();
        });

        it('says the export is incomplete when a reported export fails', async () => {
            twoStems();
            await encodeRealWav();
            mocks.writeNativeAudioStemFile.mockRejectedValueOnce(new Error('disk full'));
            render(<ExportDialog open={true} onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: /stems/i }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'WAV loudness reports' }));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            expect(await screen.findByText('Export incomplete: disk full')).toBeInTheDocument();
            expect(mocks.commit).not.toHaveBeenCalled();
        });
    });

    describe('Fidelity loudness field labels and copy', () => {
        function describedElements(input: HTMLElement): HTMLElement[] {
            const ids = (input.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
            return ids
                .map((id) => document.getElementById(id))
                .filter((element): element is HTMLElement => element !== null);
        }

        function describedText(input: HTMLElement): string {
            return describedElements(input)
                .map((element) => element.textContent ?? '')
                .join(' ')
                .replaceAll(/\s+/g, ' ')
                .trim();
        }

        function describedUnit(input: HTMLElement, unit: string): HTMLElement {
            const units = describedElements(input).filter((element) => element.textContent?.trim() === unit);
            expect(units).toHaveLength(1);
            const described = units[0];
            expect(described).toBeDefined();
            if (described === undefined) {
                throw new Error(`Expected one ${unit} description for the field`);
            }
            return described;
        }

        function visibleLabel(input: HTMLElement): HTMLLabelElement {
            expect(input.id).not.toBe('');
            const label = document.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`);
            expect(label).not.toBeNull();
            expect(label).toBeVisible();
            return label!;
        }

        it('offers no ceiling, loudness sentence or loudness description in As mixed', () => {
            render(<ExportDialog open onClose={vi.fn()} />);

            expect(screen.getByRole('radio', { name: 'As mixed' })).toBeChecked();
            expect(screen.queryByRole('spinbutton', { name: 'True peak ceiling' })).not.toBeInTheDocument();
            expect(screen.queryByRole('spinbutton', { name: 'Target loudness' })).not.toBeInTheDocument();
            expect(screen.queryByText(/No loudness gain is applied/)).not.toBeInTheDocument();
            expect(screen.queryByText(/Measures programme loudness/)).not.toBeInTheDocument();
            expect(screen.getByRole('radiogroup', { name: 'Loudness' })).not.toHaveAttribute('aria-describedby');
        });

        it('labels the true peak ceiling beside a loudness target', () => {
            render(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));

            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            expect(ceiling).toHaveAccessibleName('True peak ceiling');
            expect(ceiling).toHaveAttribute('aria-valuemin', '-20');
            expect(ceiling).toHaveAttribute('aria-valuemax', '0');
            expect(ceiling).toHaveAttribute('aria-valuenow', '-1');
            expect(ceiling).toHaveDisplayValue('−1.0');

            const label = visibleLabel(ceiling);
            expect(label).toHaveTextContent('True peak ceiling');
            const unit = describedUnit(ceiling, 'dBTP');
            expect(unit).toBeVisible();
            expect(unit.parentElement).toBe(ceiling.parentElement);

            expect(describedText(ceiling)).toContain('dBTP');
            expect(describedText(ceiling)).toContain('Measures programme loudness and inter-sample peaks');
            expect(ceiling).toHaveAccessibleDescription(/dBTP/);
            expect(ceiling).toHaveAccessibleDescription(/reach −14 LUFS without exceeding −1\.0 dBTP/);
        });

        it('labels Target loudness when −14 LUFS is selected and keeps the copy in step with edits', () => {
            render(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));

            const target = screen.getByRole('spinbutton', { name: 'Target loudness' });
            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            expect(target).toHaveAccessibleName('Target loudness');
            expect(target).toHaveAttribute('aria-valuemin', '-70');
            expect(target).toHaveAttribute('aria-valuemax', '-1');
            expect(target).toHaveAttribute('aria-valuenow', '-14');
            expect(ceiling).toHaveAccessibleName('True peak ceiling');

            const targetLabel = visibleLabel(target);
            expect(targetLabel).toHaveTextContent('Target loudness');
            const targetUnit = describedUnit(target, 'LUFS');
            expect(targetUnit).toBeVisible();
            expect(targetUnit.parentElement).toBe(target.parentElement);
            const ceilingUnit = describedUnit(ceiling, 'dBTP');
            expect(ceilingUnit).toBeVisible();

            expect(describedText(target)).toContain('LUFS');
            expect(describedText(target)).toContain('Measures programme loudness and inter-sample peaks');
            expect(target).toHaveAccessibleDescription(/LUFS/);
            expect(target).toHaveAccessibleDescription(/reach −14 LUFS without exceeding −1\.0 dBTP/);
            expect(ceiling).toHaveAccessibleDescription(/dBTP/);
            expect(ceiling).toHaveAccessibleDescription(/reach −14 LUFS without exceeding −1\.0 dBTP/);

            const copy = document.getElementById('export-loudness-help');
            expect(screen.getByRole('button', { name: 'About Loudness' }).closest('label')).toBeNull();
            expect(copy).toHaveTextContent(
                'Measures programme loudness and inter-sample peaks, then applies one gain to reach −14 LUFS without exceeding −1.0 dBTP.'
            );

            fireEvent.change(target, { target: { value: '-20' } });
            expect(target).toHaveAttribute('aria-valuenow', '-20');
            expect(copy).toHaveTextContent(
                'Measures programme loudness and inter-sample peaks, then applies one gain to reach −20 LUFS without exceeding −1.0 dBTP.'
            );
            expect(target).toHaveAccessibleDescription(/reach −20 LUFS without exceeding −1\.0 dBTP/);

            fireEvent.change(ceiling, { target: { value: '-3' } });
            expect(ceiling).toHaveAttribute('aria-valuenow', '-3');
            expect(copy).toHaveTextContent(
                'Measures programme loudness and inter-sample peaks, then applies one gain to reach −20 LUFS without exceeding −3.0 dBTP.'
            );
            expect(ceiling).toHaveAccessibleDescription(/reach −20 LUFS without exceeding −3\.0 dBTP/);
        });

        it('removes both loudness fields in As mixed and remembers the ceiling', () => {
            render(<ExportDialog open onClose={vi.fn()} />);
            fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));
            fireEvent.change(screen.getByRole('spinbutton', { name: 'True peak ceiling' }), {
                target: { value: '-3' },
            });
            fireEvent.click(screen.getByRole('radio', { name: 'As mixed' }));

            expect(screen.queryByRole('spinbutton', { name: 'Target loudness' })).not.toBeInTheDocument();
            expect(screen.queryByText('Target loudness')).not.toBeInTheDocument();
            expect(screen.queryByText(/Measures programme loudness/)).not.toBeInTheDocument();
            expect(screen.queryByRole('spinbutton', { name: 'True peak ceiling' })).not.toBeInTheDocument();

            fireEvent.click(screen.getByRole('radio', { name: '−14 LUFS' }));

            const ceiling = screen.getByRole('spinbutton', { name: 'True peak ceiling' });
            expect(ceiling).toHaveAttribute('aria-valuenow', '-3');
        });
    });

    describe('files turned down to avoid clipping', () => {
        const HINT = 'To keep the original level, export a 32-bit WAV with loudness set to As mixed.';
        const gainFor = (decibels: number): number => 10 ** (-decibels / 20);
        const summary = (): HTMLElement => screen.getByTestId('export-lowered-summary');

        // jsdom has no scrollIntoView of its own.
        const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
        const scrollIntoView = vi.fn<HTMLElement['scrollIntoView']>();
        beforeEach(() => {
            Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
                configurable: true,
                value: scrollIntoView,
            });
        });
        afterEach(() => {
            if (originalScrollIntoView) {
                Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView);
            } else {
                Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
            }
        });
        const listedFiles = (): (string | null)[] =>
            within(screen.getByRole('list', { name: 'Files turned down' }))
                .getAllByRole('listitem')
                .map((item) => item.textContent);

        const expectNoNotice = (): void => {
            expect(summary()).toHaveTextContent('');
            expect(screen.queryByRole('list', { name: 'Files turned down' })).not.toBeInTheDocument();
            expect(screen.queryByText(HINT)).not.toBeInTheDocument();
        };

        const startStems = (names: readonly string[], onClose: () => void = vi.fn()) => {
            setProjectTracks(names.map((name) => ({ id: name, name, kind: 'audio', clips: [] })));
            const buffer = MockAudioBuffer.create(2, 128, 44100);
            mocks.exportStems.mockResolvedValue(new Map(names.map((name) => [name, buffer])));
            const view = render(<ExportDialog open onClose={onClose} />);
            fireEvent.click(screen.getByTestId('export-mode-stems'));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            return view;
        };

        const startMixdown = (onClose: () => void = vi.fn()) => {
            const view = render(<ExportDialog open onClose={onClose} />);
            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            return view;
        };

        const completed = () => waitFor(() => expect(screen.getByText('Export complete.')).toBeInTheDocument());

        /** Fake timers must be installed before the export arms its auto-close. */
        const completeUnderFakeTimers = async (onClose: () => void): Promise<void> => {
            startMixdown(onClose);
            await vi.waitFor(async () => {
                await act(async () => {
                    await vi.advanceTimersByTimeAsync(0);
                });
                expect(screen.getByText('Export complete.')).toBeInTheDocument();
            });
            await act(async () => {
                await vi.advanceTimersByTimeAsync(2600);
            });
        };

        it('lists each lowered stem and its amount, leaving out the untouched one', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(5.8)).mockReturnValueOnce(1);
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(5.8));

            startStems(['Kick', 'Snare', 'Hat']);
            await completed();

            expect(summary().textContent).toBe(
                "2 files were turned down by 5.8 dB so their peaks don't clip. Their balance is unchanged."
            );
            expect(listedFiles()).toEqual(['Kick.wav5.8 dB', 'Hat.wav5.8 dB']);
            expect(screen.getByText(HINT)).toBeInTheDocument();
        });

        it('counts a single lowered stem in the singular', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(5.8));

            startStems(['Kick', 'Snare']);
            await completed();

            expect(summary().textContent).toBe("1 file was turned down so its peaks don't clip.");
            expect(listedFiles()).toEqual(['Kick.wav5.8 dB']);
        });

        it.each([
            { gain: gainFor(4.8), amount: '4.8 dB' },
            { gain: 0.999999, amount: 'less than 0.1 dB' },
        ])('describes a single-file mixdown lowered by $amount without naming it', async ({ gain, amount }) => {
            mocks.resolveOverGain.mockReturnValueOnce(gain);

            startMixdown();
            await completed();

            expect(summary().textContent).toBe(`This export was turned down by ${amount} so its peaks don't clip.`);
            expect(screen.queryByRole('list', { name: 'Files turned down' })).not.toBeInTheDocument();
            expect(screen.queryByText(/Sourdaw_Mixdown/)).not.toBeInTheDocument();
            expect(screen.getByText(HINT)).toBeInTheDocument();
        });

        it('names the lowered files of a mixdown written in two formats', async () => {
            vi.mocked(loadExportSettings).mockReturnValueOnce({
                formats: ['wav', 'mp3'],
                sampleRate: 44100,
                bitDepth: 24,
                mp3BitRate: 128,
                dither: 'random',
                normalization: 'off',
            });
            mocks.resolveOverGain.mockReturnValue(gainFor(3));

            startMixdown();
            await completed();

            expect(summary().textContent).toBe("2 files were turned down so their peaks don't clip.");
            expect(listedFiles()).toEqual([
                expect.stringMatching(/^Sourdaw_Mixdown_\d+\.wav3\.0 dB$/),
                expect.stringMatching(/^Sourdaw_Mixdown_\d+\.mp33\.0 dB$/),
            ]);
        });

        it('names the lowered files of a mixdown sent to two delivery targets with one format each', async () => {
            mocks.renderOffline.mockResolvedValueOnce(createPodcastFixture(48000));
            mocks.resolveOverGain.mockReturnValue(gainFor(3));
            render(<ExportDialog open onClose={() => {}} />);
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export YouTube audio master for video' }));
            fireEvent.click(screen.getByRole('checkbox', { name: 'Export Game Audio PCM' }));
            // The YouTube preset normalises, and only an As mixed target can be turned down.
            editTarget('YouTube audio master for video');
            fireEvent.click(screen.getByRole('radio', { name: 'As mixed' }));

            fireEvent.click(screen.getByTestId('export-start'));
            await completed();

            expect(summary().textContent).toBe("2 files were turned down so their peaks don't clip.");
            expect(listedFiles()).toEqual([
                expect.stringMatching(/__youtube-audio-master\.wav3\.0 dB$/),
                expect.stringMatching(/__game-audio-pcm\.wav3\.0 dB$/),
            ]);
        });

        it('keeps one status region, empty before the export and holding only the summary after it', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(5.8));
            setProjectTracks([{ id: 'Kick', name: 'Kick', kind: 'audio', clips: [] }]);
            mocks.exportStems.mockResolvedValue(new Map([['Kick', MockAudioBuffer.create(2, 128, 44100)]]));
            render(<ExportDialog open onClose={vi.fn()} />);
            const region = summary();
            expect(region).toHaveAttribute('role', 'status');
            expectNoNotice();

            fireEvent.click(screen.getByTestId('export-mode-stems'));
            fireEvent.click(screen.getByRole('button', { name: /export stems/i }));
            await completed();

            expect(summary()).toBe(region);
            expect(region.textContent).toBe("1 file was turned down so its peaks don't clip.");
        });

        it('shows nothing until the export has been committed', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            const committing = createDeferred<void>();
            mocks.commit.mockReturnValueOnce(committing.promise);

            startMixdown();
            await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));
            expectNoNotice();
            await act(async () => committing.resolve());

            expect(summary()).toHaveTextContent('turned down by 4.8 dB');
        });

        it('shows nothing and still closes itself when nothing was lowered', async () => {
            vi.useFakeTimers();
            try {
                const onClose = vi.fn();
                await completeUnderFakeTimers(onClose);

                expectNoNotice();
                expect(onClose).toHaveBeenCalledTimes(1);
            } finally {
                vi.clearAllTimers();
                vi.useRealTimers();
            }
        });

        it('stays open for the reader when a file was lowered', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            vi.useFakeTimers();
            try {
                const onClose = vi.fn();
                await completeUnderFakeTimers(onClose);

                expect(onClose).not.toHaveBeenCalled();
                expect(summary()).toHaveTextContent('turned down by 4.8 dB');
                expect(mocks.notifyUser).toHaveBeenCalledWith('Audio exported', 'success');
            } finally {
                vi.clearAllTimers();
                vi.useRealTimers();
            }
        });

        it('scrolls the notice into view once when a file was lowered, leaving focus where it was', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            const view = render(<ExportDialog open onClose={vi.fn()} />);
            const focused = screen.getByRole('checkbox', { name: /auto-detect/i });
            focused.focus();
            expect(scrollIntoView).not.toHaveBeenCalled();

            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await completed();
            view.rerender(<ExportDialog open onClose={vi.fn()} />);

            expect(scrollIntoView).toHaveBeenCalledTimes(1);
            expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' });
            expect(scrollIntoView.mock.contexts[0]).toBe(summary().parentElement);
            expect(document.activeElement).toBe(focused);
        });

        it('does not scroll when nothing was lowered', async () => {
            startMixdown();
            await completed();

            expect(scrollIntoView).not.toHaveBeenCalled();
        });

        it('shows nothing when the export is cancelled after a file was lowered', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            const writingSecond = createDeferred<void>();
            mocks.writeNativeAudioStemFile.mockResolvedValueOnce(undefined).mockReturnValueOnce(writingSecond.promise);

            startStems(['Kick', 'Snare']);
            await waitFor(() => expect(mocks.writeNativeAudioStemFile).toHaveBeenCalledTimes(2));
            fireEvent.click(screen.getByRole('button', { name: /cancel export/i }));
            await act(async () => writingSecond.resolve());

            await waitFor(() => expect(screen.getByText('Export cancelled.')).toBeInTheDocument());
            expectNoNotice();
        });

        it.each([
            {
                failing: 'a later file',
                arrange: () =>
                    mocks.writeNativeAudioStemFile
                        .mockResolvedValueOnce(undefined)
                        .mockRejectedValueOnce(new Error('disk full')),
            },
            { failing: 'the commit', arrange: () => mocks.commit.mockRejectedValueOnce(new Error('disk full')) },
        ])('shows nothing when $failing fails after a file was lowered', async ({ arrange }) => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            arrange();

            startStems(['Kick', 'Snare']);

            await waitFor(() => expect(screen.getByText('Export failed.')).toBeInTheDocument());
            expectNoNotice();
        });

        it('clears the notice on reopen, and a following export shows none of it', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            const view = startMixdown();
            await completed();
            expect(summary()).toHaveTextContent('turned down by 4.8 dB');

            view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
            view.rerender(<ExportDialog open onClose={vi.fn()} />);
            expectNoNotice();

            fireEvent.click(screen.getByRole('button', { name: /export mixdown/i }));
            await completed();
            expectNoNotice();
        });

        it('does not show a closed session its files after the dialog is reopened', async () => {
            mocks.resolveOverGain.mockReturnValueOnce(gainFor(4.8));
            const committing = createDeferred<void>();
            mocks.commit.mockReturnValueOnce(committing.promise);
            const view = startMixdown();
            await waitFor(() => expect(mocks.commit).toHaveBeenCalledTimes(1));

            view.rerender(<ExportDialog open={false} onClose={vi.fn()} />);
            view.rerender(<ExportDialog open onClose={vi.fn()} />);
            await act(async () => committing.resolve());

            expectNoNotice();
        });
    });
});
