import { getHeads } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
    runWithAutomergeStorageTransaction,
} from '#/infra/store/storage/createAutomergeStorage';
import { automationStore, type AutomationStoreState } from '#/modules/Automation/stores';
import { clearHandlerRegistry, macroStore, registerHandlerMap, undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    executeAppActionBatch,
    resetActionReplayAuthority,
    setActionHistoryMetadataPort,
    undo,
} from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { LEGACY_MIDI_PROBABILITY_SEED, midiStore, type MidiStoreState } from '#/modules/MIDI/stores';
import { setMidiStoreState } from '#/modules/MIDI/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { setArrangementEventBus } from '../../../useCases/arrangementEventBus';
import { collaborationAssetTransfer } from '../../../useCases/collaborationAssetTransfer';
import { createImportedStemTracks } from '../../../useCases/stemImport/createImportedStemTracks';
import { handleDiscardImportedStemSet, handleImportStemSet } from '../handleImportStemSet';

beforeEach(() => {
    fillCommandRegisteredPorts();
});

const mocks = vi.hoisted(() => ({
    activateExternalPlugin: vi.fn<() => void>(),
    getTrackStrip: vi.fn(() => undefined),
    initializeTrackStripFromSnapshot: vi.fn(() => ({ acceptance: 'accepted', application: 'applied' })),
    promoteDurableStagedAsset: vi.fn(),
    promoteStagedAsset: vi.fn<(leaseId: string) => boolean>(),
    publishTrackRemoved: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    removeBusStrip: vi.fn<() => void>(),
    removeTrackStrip: vi.fn<() => void>(),
    reportLatency: vi.fn<() => void>(),
    getRuntimeGraphRevision: vi.fn(() => 0),
    resolveToasterPadBinding: vi.fn(() => null),
    setSend: vi.fn<() => void>(),
    setTrackGain: vi.fn<() => void>(),
    setTrackMute: vi.fn<() => void>(),
    setTrackOutput: vi.fn<() => void>(),
    setTrackPan: vi.fn<() => void>(),
    setTrackSoloGate: vi.fn<() => void>(),
    updateDeviceBypass: vi.fn<() => void>(),
    updateDeviceParam: vi.fn<() => void>(),
    wireSidechainRoutes: vi.fn<() => void>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        getSidechainTargetCapability: actual.getSidechainTargetCapability,
        findMidiTransformDevice: actual.findMidiTransformDevice,
        findPadOutputHost: actual.findPadOutputHost,
        hasPadOutputHost: actual.hasPadOutputHost,
        isMidiTransformDevice: actual.isMidiTransformDevice,
        hostsPadOutputs: actual.hostsPadOutputs,
        builtinSynthVoice: { read: vi.fn() },
        clearReportedLatency: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        getTrackStrip: mocks.getTrackStrip,
        initializeTrackStripFromSnapshot: mocks.initializeTrackStripFromSnapshot,
        removeBusStrip: mocks.removeBusStrip,
        removeTrackStrip: mocks.removeTrackStrip,
        stopTrackInputMonitoring: vi.fn(),
        reportLatency: mocks.reportLatency,
        getRuntimeGraphRevision: mocks.getRuntimeGraphRevision,
        resolveToasterPadBinding: mocks.resolveToasterPadBinding,
        setTrackGain: mocks.setTrackGain,
        setTrackVcaMultiplier: vi.fn(),
        setTrackMute: mocks.setTrackMute,
        setTrackOutput: mocks.setTrackOutput,
        setTrackPan: mocks.setTrackPan,
        setTrackSoloGate: mocks.setTrackSoloGate,
        updateDeviceBypass: mocks.updateDeviceBypass,
        updateDeviceParam: mocks.updateDeviceParam,
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        isBuiltinSynthDevice: actual.isBuiltinSynthDevice,
        isBypassedNoteReceiver: actual.isBypassedNoteReceiver,
        isDrumDevice: actual.isDrumDevice,
        resolveDrumKitBy: actual.resolveDrumKitBy,
        resolveDrumKitOutputGain: actual.resolveDrumKitOutputGain,
        resolveDrumKitVoice: actual.resolveDrumKitVoice,
        resolveLiveNoteControls: actual.resolveLiveNoteControls,
        resolveNoteReceivingInstrument: actual.resolveNoteReceivingInstrument,
    };
});
collaborationAssetTransfer.configure({
    current: () => ({
        stageLocalAsset: vi.fn(),
        promoteStagedAsset: mocks.promoteStagedAsset,
        releaseStagedAsset: vi.fn(),
        promoteDurableStagedAsset: mocks.promoteDurableStagedAsset,
        requestAsset: vi.fn(),
    }),
    isSessionActive: () => false,
});
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
        isFaustInstrumentModule: vi.fn(() => false),
        registerFaustDSP: vi.fn(),
        activateExternalPlugin: mocks.activateExternalPlugin,
        unloadPluginCarryingLiveState: vi.fn(() => Promise.resolve()),
        isFaustModule: actual.isFaustModule,
        findScannedPluginForDevice: actual.findScannedPluginForDevice,
        compileFaustDSP: actual.compileFaustDSP,
        createFaustNode: actual.createFaustNode,
        getFaustModuleLatencyMs: actual.getFaustModuleLatencyMs,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        markExternalPluginEngineAttached: actual.markExternalPluginEngineAttached,
        forgetRetiredPluginInstances: actual.forgetRetiredPluginInstances,
        readExternalPluginStatesBeforeEngineRetire: actual.readExternalPluginStatesBeforeEngineRetire,
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
    };
});
vi.mock('#/modules/Routing/useCases', () => ({
    getAllSidechainRoutes: () => [],
    removeSidechainRoute: () => null,
    setSend: mocks.setSend,
    wireSidechainRoutes: mocks.wireSidechainRoutes,
    hydrateSidechainRoutes: vi.fn(),
}));
vi.mock('../../../useCases/publishTrackRemoved', () => ({
    publishTrackRemoved: mocks.publishTrackRemoved,
}));

type ImportStemSetAction = Extract<AppAction, { type: 'importStemSet' }>;
type DiscardImportedStemSetAction = Extract<AppAction, { type: 'discardImportedStemSet' }>;

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const emptyMidiStoreState: MidiStoreState = {
    probabilitySeed: LEGACY_MIDI_PROBABILITY_SEED,
    notesByClipId: {},
    ccByClipId: {},
    pitchBendByClipId: {},
};

function createStemImportAction(): ImportStemSetAction {
    return {
        type: 'importStemSet',
        payload: {
            selectionId: 'selection-stems',
            groupName: 'Starter Stems',
            projectTempo: 120,
            folderId: 'folder-starter-stems',
            folderColor: '#445566',
            folderAlternativeId: 'alternative-folder-starter-stems',
            stems: [
                {
                    stemId: 'stem-kick-source',
                    sourceName: 'Kick.wav',
                    role: 'kick',
                    sourceTempo: 120,
                    durationSeconds: 8,
                    sourceBytes: 1024,
                    decodedBytes: 2048,
                    audioBufferId: 'buffer-kick',
                    assetHash: 'hash-kick',
                    assetLeaseId: 'lease-kick',
                    trackId: 'track-kick',
                    trackName: 'Kick',
                    trackGain: 0.85,
                    trackPan: 0,
                    trackColor: '#ff3355',
                    trackAlternativeId: 'alternative-track-kick',
                    clipId: 'clip-kick',
                },
                {
                    stemId: 'stem-vocal-source',
                    sourceName: 'Lead.wav',
                    role: 'lead-vocal',
                    sourceTempo: 120,
                    durationSeconds: 8,
                    sourceBytes: 2048,
                    decodedBytes: 4096,
                    audioBufferId: 'buffer-vocal',
                    assetHash: 'hash-vocal',
                    assetLeaseId: 'lease-vocal',
                    trackId: 'track-vocal',
                    trackName: 'Lead Vocal',
                    trackGain: 0.75,
                    trackPan: -0.1,
                    trackColor: '#33aaff',
                    trackAlternativeId: 'alternative-track-vocal',
                    clipId: 'clip-vocal',
                },
            ],
        },
    };
}

function requireTrackState() {
    const state = trackStore.value;
    if (!state) {
        throw new Error('Expected track store state');
    }
    return state;
}

function requireMidiState() {
    const state = midiStore.value;
    if (!state) {
        throw new Error('Expected MIDI store state');
    }
    return state;
}

function describeImportInverse(action: ImportStemSetAction): DiscardImportedStemSetAction {
    const inverse = handleImportStemSet.describe(action).inverseAction;
    if (!inverse || inverse.type !== 'discardImportedStemSet') {
        throw new Error('Expected discardImportedStemSet inverse');
    }
    return inverse;
}

async function applyStemImport(action: ImportStemSetAction): Promise<DiscardImportedStemSetAction> {
    const inverse = describeImportInverse(action);
    const result = await handleImportStemSet.execute(action);
    expect(result?.status).toBe('written');
    return inverse;
}

function validateDiscard(inverse: DiscardImportedStemSetAction): boolean | undefined {
    return handleDiscardImportedStemSet.validate?.(inverse, { actions: [inverse], actionIndex: 0 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readAuthoritativeProjectTruth(): Record<'tracks' | 'midi' | 'automation', unknown> {
    const document = getCrdtDoc<Record<string, unknown>>('root');
    if (!document) {
        throw new Error('Expected root CRDT document');
    }
    const parsed: unknown = JSON.parse(JSON.stringify(document));
    if (!isRecord(parsed)) {
        throw new Error('Expected serializable root CRDT document');
    }
    for (const slot of ['tracks', 'midi', 'automation'] as const) {
        if (!Object.hasOwn(parsed, slot)) {
            throw new Error(`Expected authoritative ${slot} slot`);
        }
    }
    return {
        tracks: parsed.tracks,
        midi: parsed.midi,
        automation: parsed.automation,
    };
}

function expectSeededAuthoritativeProjectTruth(truth: Record<'tracks' | 'midi' | 'automation', unknown>): void {
    expect(truth).toMatchObject({
        tracks: {
            tracks: [
                {
                    id: 'track-existing-midi',
                    clips: [{ id: 'clip-existing-midi', trackId: 'track-existing-midi', type: 'midi' }],
                },
            ],
        },
        midi: {
            notesByClipId: { 'clip-existing-midi': [{ id: 'note-existing-midi' }] },
            ccByClipId: { 'clip-existing-midi': [{ id: 'cc-existing-midi' }] },
            pitchBendByClipId: { 'clip-existing-midi': [{ id: 'bend-existing-midi' }] },
        },
        automation: {
            lanes: [
                {
                    id: 'automation-existing-midi-volume',
                    trackId: 'track-existing-midi',
                    clipId: 'clip-existing-midi',
                    points: [{ id: 'point-existing-midi' }],
                },
            ],
        },
    });
}

function seedUnrelatedProjectTruth(): void {
    const clip = ClipDummy.create({
        id: 'clip-existing-midi',
        trackId: 'track-existing-midi',
        name: 'Existing MIDI',
        type: 'midi',
        audioBufferId: undefined,
    });
    const track = TrackDummy.create({
        id: 'track-existing-midi',
        name: 'Existing MIDI',
        kind: 'midi',
        clips: [clip],
    });
    const automation: AutomationStoreState = {
        lanes: [
            {
                id: 'automation-existing-midi-volume',
                trackId: track.id,
                clipId: clip.id,
                parameterId: 'volume',
                parameterName: 'Volume',
                points: [{ id: 'point-existing-midi', beat: 1, value: 0.75, curve: 'linear', tension: 0 }],
                objects: [],
                visible: true,
                enabled: true,
                collapsed: false,
                minValue: 0,
                maxValue: 1,
            },
        ],
    };

    const seedTransaction = runWithAutomergeStorageTransaction(undefined, () => {
        trackStore.set({ tracks: [track], selectedTrackId: track.id, ghostClips: [] });
        setMidiStoreState({
            ...emptyMidiStoreState,
            notesByClipId: {
                [clip.id]: [{ id: 'note-existing-midi', pitch: 64, startBeat: 1, duration: 2, velocity: 96 }],
            },
            ccByClipId: {
                [clip.id]: [{ id: 'cc-existing-midi', controller: 1, value: 0.5, beat: 1, channel: 0 }],
            },
            pitchBendByClipId: {
                [clip.id]: [{ id: 'bend-existing-midi', value: 2048, beat: 1, channel: 0 }],
            },
        });
        automationStore.set(automation);
    });
    if (seedTransaction.status !== 'returned') {
        throw seedTransaction.error;
    }
    seedTransaction.commit();
}

function restoreCommittedTracks(tracks: ReturnType<typeof requireTrackState>['tracks']): void {
    const restoration = runWithAutomergeStorageTransaction(undefined, () => {
        trackStore.set({ ...requireTrackState(), tracks });
    });
    if (restoration.status !== 'returned') {
        throw restoration.error;
    }
    restoration.commit();
}

function committedTrackIds(): string[] {
    const document = getCrdtDoc<{ tracks?: { tracks: Array<{ id: string }> } }>('root');
    if (!document?.tracks) {
        throw new Error('Expected committed track state');
    }
    return document.tracks.tracks.map((track) => track.id);
}

describe('handleImportStemSet', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.promoteDurableStagedAsset.mockImplementation(async (leaseId: string, hash: string) => ({
            status: 'promoted',
            leaseId,
            hash,
        }));
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('import stem set handler test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap({
            importStemSet: handleImportStemSet,
            discardImportedStemSet: handleDiscardImportedStemSet,
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        setMidiStoreState(emptyMidiStoreState);
        automationStore.set({ lanes: [] });
    });

    afterEach(() => {
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        setMidiStoreState(emptyMidiStoreState);
        automationStore.set({ lanes: [] });
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    it.each(['afterCommit', 'afterAmbiguousCommit'] as const)(
        'retires imported-stem removal strips and events after root removal, phase=%s',
        async (phase) => {
            seedUnrelatedProjectTruth();
            const inverse = await applyStemImport(createStemImportAction());
            const result = await handleDiscardImportedStemSet.execute(inverse);
            expect(result?.status).toBe('written');
            const emitted = vi.fn(async () => undefined);
            setArrangementEventBus({ emit: emitted });
            mocks.removeTrackStrip.mockClear();
            mocks.removeBusStrip.mockClear();
            removeCrdtDoc('root');
            await result?.[phase]?.();
            expect(mocks.removeTrackStrip).not.toHaveBeenCalled();
            expect(mocks.removeBusStrip).not.toHaveBeenCalled();
            expect(emitted).not.toHaveBeenCalled();
        }
    );

    it('preserves restored stem tracks at the real committed-command boundary', async () => {
        const inverse = await applyStemImport(createStemImportAction());
        const restoredTracks = structuredClone(requireTrackState().tracks);
        const onCommitted = vi.fn(() => restoreCommittedTracks(restoredTracks));
        mocks.removeTrackStrip.mockClear();
        mocks.publishTrackRemoved.mockClear();

        await executeAppAction(inverse, { source: 'prompt', onCommitted });

        expect(onCommitted).toHaveBeenCalledOnce();
        expect(requireTrackState().tracks.map((track) => track.id)).toEqual(
            inverse.payload.stemTrackIds.concat(inverse.payload.folderId).sort()
        );
        expect(committedTrackIds()).toEqual(restoredTracks.map((track) => track.id));
        expect(mocks.removeTrackStrip).not.toHaveBeenCalled();
        expect(mocks.publishTrackRemoved).not.toHaveBeenCalled();
    });

    it.each(['afterCommit', 'afterAmbiguousCommit'] as const)(
        'preserves a restored sibling between awaited removal effects, phase=%s',
        async (phase) => {
            const inverse = await applyStemImport(createStemImportAction());
            const restoredTracks = structuredClone(requireTrackState().tracks);
            const result = await handleDiscardImportedStemSet.execute(inverse);
            expect(result?.status).toBe('written');
            mocks.removeTrackStrip.mockClear();
            mocks.publishTrackRemoved.mockClear();
            mocks.publishTrackRemoved.mockImplementationOnce(async () => {
                restoreCommittedTracks(restoredTracks.filter((track) => track.id !== 'track-kick'));
            });

            await result?.[phase]?.();

            expect(mocks.publishTrackRemoved).toHaveBeenCalledExactlyOnceWith({ trackId: 'track-kick' });
            expect(mocks.removeTrackStrip).toHaveBeenCalledExactlyOnceWith('track-kick');
            expect(requireTrackState().tracks.map((track) => track.id)).toEqual([
                'folder-starter-stems',
                'track-vocal',
            ]);
            expect(committedTrackIds()).toEqual(['folder-starter-stems', 'track-vocal']);
        }
    );

    it('admits a guarded stem import into an atomic batch and undo executes the inverse exactly', async () => {
        seedUnrelatedProjectTruth();
        const preImportTruth = {
            tracks: structuredClone(requireTrackState()),
            midi: structuredClone(requireMidiState()),
            automation: structuredClone(automationStore.value),
        };
        const preImportDocumentTruth = readAuthoritativeProjectTruth();
        expectSeededAuthoritativeProjectTruth(preImportDocumentTruth);
        const action = createStemImportAction();
        const preApplyInverse = describeImportInverse(action);

        expect(handleDiscardImportedStemSet.canReapplyAfterDivergence?.(preApplyInverse)).toBe(true);

        const result = await executeAppActionBatch([action], {
            source: 'prompt',
            requireCompensation: true,
        });

        expect(result).toMatchObject({ status: 'committed' });
        expect(requireTrackState().tracks.map((track) => track.id)).toEqual([
            'track-existing-midi',
            'folder-starter-stems',
            'track-kick',
            'track-vocal',
        ]);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(2);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledWith('lease-kick', 'hash-kick');
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledWith('lease-vocal', 'hash-vocal');
        expect(mocks.promoteStagedAsset).not.toHaveBeenCalled();

        await undo();

        expect(readAuthoritativeProjectTruth()).toEqual(preImportDocumentTruth);
        expect(requireTrackState()).toEqual(preImportTruth.tracks);
        expect(requireMidiState()).toEqual(preImportTruth.midi);
        expect(automationStore.value).toEqual(preImportTruth.automation);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(2);
        expect(mocks.publishTrackRemoved).toHaveBeenCalledTimes(3);
    });

    it('treats an identical decoded stem import retry as already applied without repeating effects', async () => {
        seedUnrelatedProjectTruth();
        const action = createStemImportAction();

        const first = await executeAppActionBatch([action], {
            source: 'prompt',
            requireCompensation: true,
        });
        expect(first).toMatchObject({ status: 'committed' });
        flushAutomergeStorageWrites();
        trackStore.hydrate();
        midiStore.hydrate();
        automationStore.hydrate();

        const durableDocument = getCrdtDoc<Record<string, unknown>>('root');
        if (!durableDocument) {
            throw new Error('Expected root CRDT document');
        }
        const beforeRetry = {
            heads: getHeads(durableDocument),
            document: JSON.stringify(durableDocument),
            history: structuredClone(undoHistoryStore.value),
            tracks: structuredClone(requireTrackState()),
            promotions: mocks.promoteDurableStagedAsset.mock.calls.length,
            projections: mocks.initializeTrackStripFromSnapshot.mock.calls.length,
        };

        const { folder, importedTracks } = createImportedStemTracks(action);
        expect(JSON.parse(JSON.stringify(requireTrackState().tracks.slice(1)))).toEqual(
            JSON.parse(JSON.stringify([folder, ...importedTracks]))
        );
        expect(handleImportStemSet.isNoop?.(action)).toBe(true);
        await executeAppAction(action, { source: 'prompt' });
        flushAutomergeStorageWrites();

        const afterRetryDocument = getCrdtDoc<Record<string, unknown>>('root');
        if (!afterRetryDocument) {
            throw new Error('Expected root CRDT document after retry');
        }
        expect(getHeads(afterRetryDocument)).toEqual(beforeRetry.heads);
        expect(JSON.stringify(afterRetryDocument)).toBe(beforeRetry.document);
        expect(undoHistoryStore.value).toEqual(beforeRetry.history);
        expect(requireTrackState()).toEqual(beforeRetry.tracks);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(beforeRetry.promotions);
        expect(mocks.initializeTrackStripFromSnapshot).toHaveBeenCalledTimes(beforeRetry.projections);

        const changedContent = {
            ...action,
            payload: {
                ...action.payload,
                stems: action.payload.stems.map((stem, index) => (index === 0 ? { ...stem, trackGain: 0.5 } : stem)),
            },
        };
        expect(handleImportStemSet.isNoop?.(changedContent)).toBe(false);

        const state = requireTrackState();
        trackStore.set({
            ...state,
            tracks: [state.tracks[0]!, state.tracks[2]!, state.tracks[1]!, state.tracks[3]!],
        });
        expect(handleImportStemSet.isNoop?.(action)).toBe(false);
    });

    it('retries an incomplete hash-bound durable promotion', async () => {
        const action = createStemImportAction();
        action.payload.stems = [action.payload.stems[0]!];
        const result = await handleImportStemSet.execute(action);

        mocks.promoteDurableStagedAsset
            .mockResolvedValueOnce({ status: 'failed', reason: 'lease-hash-mismatch' })
            .mockResolvedValue({ status: 'promoted', leaseId: 'lease-kick', hash: 'hash-kick' });

        await expect(result?.afterCommit?.()).rejects.toThrow('lease-hash-mismatch');
        await expect(result?.afterCommit?.()).resolves.toBeUndefined();

        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(2);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenNthCalledWith(1, 'lease-kick', 'hash-kick');
        expect(mocks.promoteDurableStagedAsset).toHaveBeenNthCalledWith(2, 'lease-kick', 'hash-kick');
        expect(mocks.promoteStagedAsset).not.toHaveBeenCalled();
    });

    it('declares manual repair when both post-commit attempts cannot prove exact recovery', async () => {
        const result = await handleImportStemSet.execute(createStemImportAction());

        expect(result).toMatchObject({
            status: 'written',
            postCommitEffect: { kind: 'external-effect', remediation: 'manual-repair' },
        });
    });

    it('commits stem import once and preserves a manual-repair pending effect when both deferred attempts fail', async () => {
        const document: Record<string, unknown> = {};
        let projectCommitCount = 0;
        const action = createStemImportAction();
        const onProjectCommitPrepared = vi.fn();
        flushAutomergeStorageWrites();
        configureAutomergeStoragePort({
            getDoc: () => document,
            getSemanticMessage: () => undefined,
            hasDoc: () => true,
            mutateDoc: ({ changeFn }) => {
                changeFn(document);
                projectCommitCount += 1;
            },
        });
        mocks.promoteDurableStagedAsset.mockResolvedValue({ status: 'failed', reason: 'asset promotion unavailable' });

        const result = await executeAppActionBatch([action], { onProjectCommitPrepared });

        expect(requireTrackState().tracks.map((track) => track.id)).toEqual([
            'folder-starter-stems',
            'track-kick',
            'track-vocal',
        ]);
        expect(document).toMatchObject({
            tracks: {
                tracks: [{ id: 'folder-starter-stems' }, { id: 'track-kick' }, { id: 'track-vocal' }],
            },
        });
        expect(projectCommitCount).toBe(1);
        expect(mocks.promoteDurableStagedAsset).toHaveBeenCalledTimes(4);
        expect(result).toMatchObject({
            status: 'committed-with-warning',
            warningDetails: [
                {
                    kind: 'external-effect',
                    pendingEffect: { kind: 'external-effect', remediation: 'manual-repair', state: 'pending' },
                },
            ],
        });
        expect(onProjectCommitPrepared).toHaveBeenCalledWith(
            expect.objectContaining({
                pendingEffects: [
                    expect.objectContaining({
                        kind: 'external-effect',
                        remediation: 'manual-repair',
                        state: 'pending',
                    }),
                ],
            })
        );
    });

    it('rejects guarded compensation after generated project truth diverges', async () => {
        const action = createStemImportAction();
        const inverse = await applyStemImport(action);
        const state = requireTrackState();

        trackStore.set({
            ...state,
            tracks: [
                ...state.tracks,
                TrackDummy.create({ id: 'collab-child', parentId: action.payload.folderId, clips: [] }),
            ],
        });

        expect(handleDiscardImportedStemSet.canReapplyAfterDivergence?.(inverse)).toBe(false);
        expect(validateDiscard(inverse)).toBe(false);
        expect(await handleDiscardImportedStemSet.execute(inverse)).toEqual({ status: 'conflict' });
        expect(requireTrackState().tracks.map((track) => track.id)).toEqual([
            'folder-starter-stems',
            'track-kick',
            'track-vocal',
            'collab-child',
        ]);
    });

    it('rejects guarded compensation after generated clip resources diverge', async () => {
        const action = createStemImportAction();
        const inverse = await applyStemImport(action);
        const midiState = requireMidiState();

        setMidiStoreState({
            ...midiState,
            notesByClipId: {
                ...midiState.notesByClipId,
                'clip-kick': [{ id: 'collab-note', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
            },
        });

        expect(handleDiscardImportedStemSet.canReapplyAfterDivergence?.(inverse)).toBe(false);
        expect(validateDiscard(inverse)).toBe(false);
        expect(await handleDiscardImportedStemSet.execute(inverse)).toEqual({ status: 'conflict' });
        expect(requireTrackState().tracks.map((track) => track.id)).toEqual([
            'folder-starter-stems',
            'track-kick',
            'track-vocal',
        ]);
        expect(requireMidiState().notesByClipId).toHaveProperty('clip-kick');
    });
});
