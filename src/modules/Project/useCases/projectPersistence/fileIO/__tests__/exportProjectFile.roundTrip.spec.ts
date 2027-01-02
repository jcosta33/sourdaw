import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { trackStore } from '#/modules/Arrangement/stores';
import { normalizeTrack } from '#/modules/Arrangement/useCases';
import { openCachedAudioBufferExport } from '#/modules/AudioEngine/useCases';
import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    agentProjectInspectionPort,
    createCrdtDoc,
    hasCrdtDoc,
    mutateCrdtDoc,
    projectCrdtToStores,
    removeCrdtDoc,
} from '#/modules/CrdtDocument/useCases';
import { cvGateStore } from '#/modules/CvGate/stores';
import { midiStore } from '#/modules/MIDI/stores';
import { clapAuxReturnStore } from '#/modules/Routing/stores';
import { setlistStore } from '#/modules/Setlist/stores';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { installFakeIndexedDb } from '../../../../__tests__/fakeIndexedDb';
import { captureWrittenPortableBundle } from '../../../../__tests__/portableBundleTestHelper';
import { NAMED_PROJECT_KEY_PREFIX, type ProjectData } from '../../../../models/ProjectData';
import { setlistProjection } from '../../../../ports/setlistProjection';
import { downloadProjectFile } from '../../../../repositories/project/downloadProjectFile';
import { arrangementStore, defaultArrangementStoreState } from '../../../../stores/arrangementStore';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';
import { saveProject } from '../../saveProject/saveProject';
import { buildProjectData } from '../buildProjectData';
import { cvGateProjection } from '../cvGateProjection';
import { exportProjectFile } from '../exportProjectFile';
import { hydrateProjectMidi } from '../hydrateProjectMidi';
import { midiLearnProjection } from '../midiLearnProjection';

// Heavy / side-effecting boundaries — stubbed so the export runs deterministically
// against the real stores we seed below. vi.mock is hoisted above these imports.
const exportReadersMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../repositories/project/downloadProjectFile', () => ({
    downloadProjectFile: vi.fn(() => Promise.resolve({ status: 'written' as const, fileName: 'Project.sourdaw' })),
}));
vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({ syncCurrentArrangementToStore: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
function rejectLoopStationRuntime(): never {
    throw new Error('Unexpected Loop Station playback or capture in the Project export fixture');
}

// The save reads the settled-take count with its snapshot; no take is recorded here.
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    beatAtSecondsFromAnchor: vi.fn(rejectLoopStationRuntime),
    countSettledTakes: () => 0,
    createMusicalPositionProjector: vi.fn(rejectLoopStationRuntime),
    secondsBetweenBeats: vi.fn(rejectLoopStationRuntime),
}));
vi.mock('#/modules/Routing/useCases', () => ({
    addSidechainRouteSnapshot: vi.fn(),
    readSidechainRouteSnapshot: vi.fn(),
    ensureBusStrip: vi.fn(),
    getAllSidechainRoutes: () => [],
    getSidechainRoutesForTrack: vi.fn(),
    hydrateSidechainRoutes: vi.fn(),
    removeSend: vi.fn(),
    removeSidechainRoute: vi.fn(),
    removeSidechainRouteSnapshot: vi.fn(),
    restoreSidechainRoutes: vi.fn(),
    setBusGain: vi.fn(),
    setSend: vi.fn(),
    wireSidechainRoutes: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        readSoloWithheldPadIndexes: actual.readSoloWithheldPadIndexes,
        initializeRetiredCrumbsFromSnapshot: vi.fn(),
        engineParameterAdmissionRegistry: actual.engineParameterAdmissionRegistry,
        setTrackVcaMultiplier: vi.fn(),
        isNativeProgrammeOutputOwned: () => false,
        requestNativeLiveClipMove: vi.fn(),
        resolveStoredControllerHosting: actual.resolveStoredControllerHosting,
        engineSampleRateOf: vi.fn((): number | null => null),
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
        openCachedAudioBufferExport: vi.fn(({ bufferIds }: { bufferIds: string[] }) => ({
            exportBuffers: () => exportReadersMock({ bufferIds }),
            release: () => undefined,
        })),
        exportCachedAudioBuffers: vi.fn().mockResolvedValue({}),
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createNativeRecordingCaptureClock: vi.fn(rejectLoopStationRuntime),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        ensureCachedAudioBuffersDurable: vi.fn(() =>
            Promise.resolve({ status: 'durable' as const, isCurrent: () => true, release: vi.fn() })
        ),
        getAudioContext: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getFactoryDrumKitByIndex: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        playLoopStationBuffer: vi.fn(rejectLoopStationRuntime),
        removeBusStrip: vi.fn(),
        removeMidiFxFromStrip: vi.fn(),
        removeTrackStrip: vi.fn(),
        deactivateTrackStrip: vi.fn(),
        renderTrackSubgraphOffline: vi.fn(),
        reportLatency: vi.fn(),
        resolveToasterPadBinding: vi.fn(),
        setTrackGain: vi.fn(),
        setTrackMute: vi.fn(),
        setTrackOutput: vi.fn(),
        setTrackPan: vi.fn(),
        setTrackSoloGate: vi.fn(),
        startInputMonitoring: vi.fn(),
        startLoopStationCapture: vi.fn(rejectLoopStationRuntime),
        stopInputMonitoring: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
    };
});
const persistCrdtProjectMock = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    persistCrdtProject: persistCrdtProjectMock,
}));

async function writtenBundle() {
    return captureWrittenPortableBundle(vi.mocked(downloadProjectFile).mock.calls[0]![0].writeBundle);
}

async function written(): Promise<ProjectData> {
    return (await writtenBundle()).snapshot;
}

function seedSavableProject(createdAt: number): void {
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        createdAt,
        dirty: true,
        loading: false,
        name: 'Repair Required',
        projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        updatedAt: createdAt,
    });
}

function configurePassingProjectInspection(): void {
    agentProjectInspectionPort.setProvider(() => ({
        audioGraphValid: true,
        projectInvariantsValid: true,
        targetFingerprints: {},
    }));
}

function replaceRootWithMalformedAdjustmentLayers(): void {
    if (hasCrdtDoc('root')) {
        removeCrdtDoc('root');
    }
    createCrdtDoc('root');
    mutateCrdtDoc<Record<string, unknown>>({
        id: 'root',
        changeFn: (draft) => {
            draft.adjustmentLayers = {
                layers: [
                    {
                        id: 'layer-foreign',
                        name: 'Foreign layer',
                        effectType: 'eq',
                        parameters: [
                            {
                                name: 'Low Gain',
                                value: 0,
                                min: -12,
                                max: 12,
                                unit: 'dB',
                                futurePeerField: true,
                            },
                        ],
                        affectedTrackIds: [],
                        insertionIndex: 0,
                        regions: [],
                        enabled: true,
                        mix: 0.5,
                        color: '#ffffff',
                    },
                ],
            };
        },
    });
}

// The composition root's MIDI learn and CV/gate projections over the live
// stores: the registrar itself cannot load while whole module barrels are
// mocked.
midiLearnProjection.configure({ readMidiLearn: () => midiLearnStore.value });
setlistProjection.configure({ readSetlist: () => setlistStore.value });
cvGateProjection.configure({ readCvGate: () => cvGateStore.value });

describe('exportProjectFile round-trip shape', () => {
    beforeEach(() => {
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false });
        projectLoadFailureStore.set(null);
        registerProjectSlotProjections();
        vi.mocked(downloadProjectFile).mockClear();
        vi.mocked(notifyUser).mockClear();
        vi.mocked(openCachedAudioBufferExport).mockClear();
        exportReadersMock.mockReset();
        exportReadersMock.mockResolvedValue({});
        persistCrdtProjectMock.mockReset();
        persistCrdtProjectMock.mockResolvedValue(undefined);
        trackStore.set({
            tracks: [
                normalizeTrack({
                    id: 'track-audio',
                    name: 'Audio',
                    kind: 'audio',
                    clips: [
                        {
                            id: 'clip-a',
                            trackId: 'track-audio',
                            name: 'take',
                            startBeat: 0,
                            endBeat: 4,
                            type: 'audio',
                            audioBufferId: 'buf-1',
                            audioOffsetBeats: 2,
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#fff',
                            locked: false,
                            muted: false,
                        },
                    ],
                }),
            ],
            selectedTrackId: null,
        });
        midiStore.set({
            probabilitySeed: 3_735_928_559,
            notesByClipId: {
                'clip-midi': [{ id: 'note-1', pitch: 64, startBeat: 0, duration: 1, velocity: 100 }],
            },
            ccByClipId: { 'clip-midi': [{ id: 'cc-1', controller: 1, value: 50, beat: 0, channel: 0 }] },
            pitchBendByClipId: {},
        });
        transportStore.set({ ...transportStore.value!, tempo: 99 });
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
    });

    afterEach(() => {
        agentProjectRepairStateStore.set(null);
        if (hasCrdtDoc('root')) {
            removeCrdtDoc('root');
        }
        trackStore.set({ tracks: [], selectedTrackId: null });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        transportStore.set({ ...defaultTransportState });
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        projectStore.set(structuredClone(defaultProjectStoreState));
        vi.unstubAllGlobals();
    });

    it('exports singleton and paired CLAP intents in the lowest readable file version', async () => {
        const first = {
            busId: 'return-a',
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-harness',
            direction: 'output',
            portId: 42,
        } as const;
        const second = { ...first, busId: 'return-b', portId: 81 };
        const previous = clapAuxReturnStore.value;
        try {
            clapAuxReturnStore.set({ routesByBusId: { [first.busId]: first } });
            await exportProjectFile();
            const single = await written();
            expect(single.version).toBe(2);
            expect(single.clapAuxReturn).toEqual(first);
            expect(isHydratableProjectData(single)).toBe(true);

            vi.mocked(downloadProjectFile).mockClear();
            clapAuxReturnStore.set({ routesByBusId: { [first.busId]: first, [second.busId]: second } });
            await exportProjectFile();
            const paired = await written();
            expect(paired.version).toBe(3);
            expect(paired.clapAuxReturn).toEqual([first, second]);
            expect(isHydratableProjectData(paired)).toBe(true);
        } finally {
            clapAuxReturnStore.set(previous);
        }
    });

    it('writes the serialized bufferId/sampleStartBeat — not the runtime audioBufferId', async () => {
        await exportProjectFile();

        const clip = (await written()).arrangement.tracks[0]?.clips[0];
        expect(clip?.bufferId).toBe('buf-1');
        expect(clip?.sampleStartBeat).toBe(2);
        expect((clip as Record<string, unknown>).audioBufferId).toBeUndefined();
    });

    it('populates the exported MIDI maps from the MIDI store (no longer hard-coded empty)', async () => {
        await exportProjectFile();

        const midi = (await written()).midi;
        expect(midi.notesByClipId['clip-midi']?.[0]?.pitch).toBe(64);
        expect(midi.ccByClipId['clip-midi']?.[0]?.controller).toBe(1);
        expect(midi.probabilitySeed).toBe(3_735_928_559);
    });

    it('exports recorded per-note curves that read back into the MIDI store unchanged', async () => {
        const note = {
            id: 'note-curves',
            pitch: 60,
            startBeat: 0,
            duration: 2,
            velocity: 100,
            probability: 100,
            pressure: 10,
            slide: 40,
            pitchBend: 0,
            pitchBendRangeSemitones: 48,
            expression: {
                pressure: [
                    { offsetBeats: 1, value: 90 },
                    { offsetBeats: 1.8, value: 20 },
                ],
                slide: [{ offsetBeats: 1, value: 64 }],
                pitchBend: [
                    { offsetBeats: 0.5, value: 4096 },
                    { offsetBeats: 1.5, value: 0 },
                ],
            },
        };
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: { 'clip-midi': [note] },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        await exportProjectFile();

        const saved = (await written()).midi;
        expect(saved.notesByClipId['clip-midi']).toEqual([note]);
        expect(hydrateProjectMidi(saved).notesByClipId['clip-midi']).toEqual([note]);
    });

    it('exports a note without a bend or pressure as one, apart from stored zeros and set values', async () => {
        const base = { startBeat: 0, duration: 1, velocity: 100 };
        midiStore.set({
            probabilitySeed: 1,
            notesByClipId: {
                'clip-midi': [
                    { ...base, id: 'absent', pitch: 60 },
                    { ...base, id: 'zero', pitch: 62, pressure: 0, pitchBend: 0 },
                    { ...base, id: 'bent', pitch: 64, pressure: 80, pitchBend: -2048, pitchBendRangeSemitones: 12 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });

        await exportProjectFile();

        const saved = (await written()).midi;
        for (const notes of [saved.notesByClipId['clip-midi'], hydrateProjectMidi(saved).notesByClipId['clip-midi']]) {
            expect(notes?.[0]).not.toHaveProperty('pitchBend');
            expect(notes?.[0]).not.toHaveProperty('pressure');
            expect(notes?.[1]).toMatchObject({ pitchBend: 0, pressure: 0 });
            expect(notes?.[2]).toMatchObject({ pitchBend: -2048, pressure: 80, pitchBendRangeSemitones: 12 });
        }
    });

    it('writes the live transport tempo into the export', async () => {
        await exportProjectFile();
        expect((await written()).transport.tempo).toBe(99);
    });

    it('should export cached audio buffers collected from current tracks and all arrangements', async () => {
        const current_track = normalizeTrack({
            id: 'track-current',
            name: 'Current',
            kind: 'audio',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-current-freeze' },
            clips: [
                {
                    id: 'clip-current',
                    trackId: 'track-current',
                    name: 'current take',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: 'buf-current-clip',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
            alternatives: [
                {
                    id: 'alt-current',
                    name: 'Current Alt',
                    clips: [
                        {
                            id: 'clip-current-alt',
                            trackId: 'track-current',
                            name: 'current alt',
                            startBeat: 4,
                            endBeat: 8,
                            type: 'audio',
                            audioBufferId: 'buf-current-alt',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#fff',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
        });
        const arrangement_track = normalizeTrack({
            id: 'track-arrangement',
            name: 'Arrangement',
            kind: 'audio',
            freezeState: { status: 'frozen', frozenBufferId: 'buf-arrangement-freeze' },
            clips: [
                {
                    id: 'clip-arrangement',
                    trackId: 'track-arrangement',
                    name: 'arrangement take',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    audioBufferId: 'buf-arrangement-clip',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                },
            ],
            alternatives: [
                {
                    id: 'alt-arrangement',
                    name: 'Arrangement Alt',
                    clips: [
                        {
                            id: 'clip-arrangement-alt',
                            trackId: 'track-arrangement',
                            name: 'arrangement alt',
                            startBeat: 4,
                            endBeat: 8,
                            type: 'audio',
                            audioBufferId: 'buf-arrangement-alt',
                            fadeInBeats: 0,
                            fadeOutBeats: 0,
                            gain: 1,
                            color: '#fff',
                            locked: false,
                            muted: false,
                        },
                    ],
                },
            ],
        });
        const cached_samples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        const cached_buffer = {
            sampleRate: 48_000,
            numberOfChannels: 1,
            length: cached_samples.length,
            readChannelSlice: (_ch: number, start: number, count: number) =>
                cached_samples.subarray(start, start + count),
        };
        exportReadersMock.mockResolvedValue({
            'buf-current-clip': cached_buffer,
            'buf-arrangement-alt': cached_buffer,
        });
        trackStore.set({ tracks: [current_track], selectedTrackId: null });
        arrangementStore.set({
            arrangements: [
                {
                    id: 'arrangement-a',
                    name: 'Arrangement A',
                    tracks: { tracks: [arrangement_track], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
                {
                    id: 'arrangement-live',
                    name: 'Arrangement Live',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: 'arrangement-live',
        });
        const arrangementStoreBefore = arrangementStore.value;

        await exportProjectFile();
        expect(arrangementStore.value).toBe(arrangementStoreBefore);

        const expected_buffer_ids = [
            'buf-current-freeze',
            'buf-current-clip',
            'buf-current-alt',
            'buf-arrangement-freeze',
            'buf-arrangement-clip',
            'buf-arrangement-alt',
        ];
        const export_input = vi.mocked(openCachedAudioBufferExport).mock.calls[0]?.[0];
        expect(export_input?.bufferIds).toEqual(expect.arrayContaining(expected_buffer_ids));
        expect(export_input?.bufferIds).toHaveLength(expected_buffer_ids.length);
        const bundle = await writtenBundle();
        const activeArrangement = bundle.snapshot.arrangements?.find(
            (arrangement) => arrangement.id === bundle.snapshot.activeArrangementId
        );
        expect(activeArrangement?.tracks?.tracks).toEqual(bundle.snapshot.arrangement.tracks);
        expect(activeArrangement?.tracks?.tracks.map((track) => track.id)).toEqual(['track-current']);
        expect(bundle.manifest.assets).toHaveLength(1);
        expect(bundle.manifest.assets[0]?.bufferIds).toEqual(['buf-current-clip', 'buf-arrangement-alt']);
        expect(bundle.manifest.missingBufferIds).toEqual(
            expect.arrayContaining([
                'buf-current-freeze',
                'buf-current-alt',
                'buf-arrangement-freeze',
                'buf-arrangement-clip',
            ])
        );
        const saved_arrangement_clip = bundle.snapshot.arrangements?.[0]?.tracks?.tracks[0]?.clips[0];
        expect(saved_arrangement_clip).toMatchObject({ bufferId: 'buf-arrangement-clip' });
        expect(saved_arrangement_clip).not.toHaveProperty('audioBufferId');
        expect(notifyUser).toHaveBeenCalledWith(
            'Project exported to "Project.sourdaw", but 4 audio files could not be bundled — the project may not play back correctly on another machine.',
            'warning'
        );
    });

    it('blocks save and export snapshots after malformed raw adjustment layers enter CRDT repair', async () => {
        const createdAt = 1_700_000_000_000;
        const recentKey = `${NAMED_PROJECT_KEY_PREFIX}${createdAt}`;
        const indexedDb = installFakeIndexedDb();
        seedSavableProject(createdAt);
        configurePassingProjectInspection();
        replaceRootWithMalformedAdjustmentLayers();

        projectCrdtToStores();

        expect(agentProjectRepairStateStore.value).toMatchObject({
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        });
        await expect(buildProjectData({ includeAudioBuffers: false })).resolves.toBeNull();

        await exportProjectFile();

        expect(downloadProjectFile).not.toHaveBeenCalled();

        await expect(saveProject()).resolves.toBe(false);

        expect(persistCrdtProjectMock).not.toHaveBeenCalled();
        expect(indexedDb.values.has(recentKey)).toBe(false);
    });
});
