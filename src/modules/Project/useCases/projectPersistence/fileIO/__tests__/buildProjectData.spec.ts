import { beforeEach, describe, it, expect, vi } from 'vitest';

const syncCurrentArrangementToStoreMock = vi.hoisted(() => vi.fn());
const flushAutomergeStorageWritesMock = vi.hoisted(() => vi.fn());
const captureProjectRevisionMock = vi.hoisted(() => vi.fn<() => string>());
const getCrdtDocMock = vi.hoisted(() => vi.fn<(id: string) => { loopStation?: unknown } | undefined>());
vi.mock('../../../arrangement/syncCurrentArrangementToStore', () => ({
    syncCurrentArrangementToStore: syncCurrentArrangementToStoreMock,
}));
vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>()),
    flushAutomergeStorageWrites: flushAutomergeStorageWritesMock,
}));
const getAllSidechainRoutesMock = vi.hoisted(() => vi.fn<() => ProjectSidechainRoute[]>());
const clapAuxReturnStoreMock = vi.hoisted((): { value: { route: ProjectClapAuxReturn | null } } => ({
    value: { route: null },
}));
vi.mock('#/modules/Routing/stores', () => ({
    isSavedClapDetectorRoute: () => false,
    isSavedVst3DetectorRoute: () => false,
    sidechainStore: { value: { routes: [] } },
    readPersistedClapAuxReturn: () => clapAuxReturnStoreMock.value.route ?? undefined,
}));
vi.mock('#/modules/Routing/useCases', () => ({ getAllSidechainRoutes: getAllSidechainRoutesMock }));
const exportCachedAudioBuffersMock = vi.hoisted(() => vi.fn());
vi.mock('#/modules/AudioEngine/useCases', () => ({
    exportCachedAudioBuffers: exportCachedAudioBuffersMock,
    isMidiTransformDevice: (deviceType: string) => deviceType === 'yeast',
}));
const agentProjectRepairStateStoreMock = vi.hoisted((): { value: unknown } => ({ value: null }));
vi.mock('#/modules/CrdtDocument/stores', () => ({
    agentProjectRepairStateStore: agentProjectRepairStateStoreMock,
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureProjectRevision: captureProjectRevisionMock,
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: getCrdtDocMock,
}));

const trackStoreMock = vi.hoisted((): { value: { tracks: unknown[] } } => ({ value: { tracks: [] } }));
const mixerSnapshotStoreMock = vi.hoisted(() => ({
    value: {
        snapshots: [
            {
                id: 'mix-verse',
                name: 'Verse',
                createdAt: 3,
                channels: [{ trackId: 'master', gain: 0.65, pan: -15, muted: true, soloed: false }],
            },
        ],
    },
}));
vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: trackStoreMock,
    markerStore: { value: { markers: [] } },
    mixerSnapshotStore: mixerSnapshotStoreMock,
    takeLaneStore: { value: undefined },
    adjustmentLayerStore: { value: { layers: [] } },
    vcaGroupStore: { value: { groups: [] } },
    gainEnvelopeStore: { value: { envelopes: {} } },
    warpStateStore: { value: { states: {} } },
}));
vi.mock('#/modules/Automation/stores', () => ({
    automationStore: { value: { lanes: [] } },
    modulationStore: { value: { modulators: [] } },
}));
const chordTrackStoreMock = vi.hoisted(() => ({
    value: {
        enabled: true,
        events: [{ id: 'chord-1', beat: 0, root: 9, quality: 'minor' as const, duration: 4 }],
    },
}));
const midiStoreMock = vi.hoisted((): { value: Record<string, unknown> } => ({
    value: { probabilitySeed: 0xdecafbad, notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
}));
vi.mock('#/modules/MIDI/stores', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/stores')>()),
    chordTrackStore: chordTrackStoreMock,
    midiStore: midiStoreMock,
}));
vi.mock('#/modules/Transport/stores', () => ({
    transportStore: { value: { tempo: 120 } },
    tempoMapStore: { value: undefined },
    timeSignatureMapStore: { value: undefined },
}));
const yeastStoreMock = vi.hoisted((): { value: unknown } => ({ value: { processors: [], uiLevel: 1 } }));
// Per-device rack reads (issue #2422): keyed per test, empty rack for the rest.
const yeastRacksMock = vi.hoisted((): Record<string, { processors: unknown[] }> => ({}));
vi.mock('#/modules/Yeast/stores', () => ({
    yeastStore: yeastStoreMock,
    readYeastRack: (deviceId: string) => yeastRacksMock[deviceId] ?? { processors: [] },
}));
const productionBriefFixture = vi.hoisted(() => ({
    schemaVersion: 1 as const,
    id: 'production-brief',
    revision: 2,
    vision: 'Intimate verses',
    references: [],
    hardConstraints: [],
    preferences: [],
    sectionGoals: [],
    trackRoles: [],
    locks: [],
    decisions: [],
    unresolvedQuestions: [],
    sourceRunLinks: [{ id: 'source-link-2', sourceRunId: 'run-2', createdAt: 102 }],
    supersedesBriefId: null,
    supersededByBriefId: null,
    createdAt: 1,
    updatedAt: 2,
}));
const STORED_PROJECT_ID = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
const projectStoreMock = vi.hoisted((): { value: Record<string, unknown> } => ({ value: {} }));
vi.mock('../../../../stores/projectStore', () => ({
    projectStore: projectStoreMock,
}));

// The store mock's value is set per test; the real sanitizer stays importable
// because only the store binding is overridden.
const arrangementStoreMock = vi.hoisted((): { value: unknown } => ({ value: null }));
vi.mock('../../../../stores/arrangementStore', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../../stores/arrangementStore')>();
    return {
        ...actual,
        arrangementStore: arrangementStoreMock,
    };
});

import { midiLearnStore } from '#/modules/ControlSurface/stores';
import { setlistStore } from '#/modules/Setlist/stores';
import { readYeastRack } from '#/modules/Yeast/stores';

import { type ProjectClapAuxReturn, type ProjectSidechainRoute } from '../../../../models/ProjectData';
import { setlistProjection } from '../../../../ports/setlistProjection';
import { sanitize_arrangement_store_state } from '../../../../stores/arrangementStore';
import { buildProjectData } from '../buildProjectData';
import { cvGateProjection } from '../cvGateProjection';
import { midiLearnProjection } from '../midiLearnProjection';
import { rackProcessorReader } from '../rackProcessorReader';

// The composition root's rack reader over the doubled Yeast barrel, its MIDI
// learn projection over the live store, and a CV/gate projection holding no
// outputs: the registrars themselves cannot load while whole module barrels
// are mocked.
rackProcessorReader.configure({ readProcessors: (deviceId) => readYeastRack(deviceId).processors });
midiLearnProjection.configure({ readMidiLearn: () => midiLearnStore.value });
setlistProjection.configure({ readSetlist: () => setlistStore.value });
cvGateProjection.configure({ readCvGate: () => null });

// Minimal runtime track for the builder's walks (devices, clips,
// alternatives, freezeState). The Arrangement stores module is mocked here,
// so the real track factory is not importable without dragging the module
// graph through the mock.
function yeastDeviceTrack(trackId: string, deviceId: string): Record<string, unknown> {
    return {
        id: trackId,
        name: trackId,
        devices: [{ id: deviceId, name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} }],
        clips: [],
        alternatives: [],
        freezeState: { frozenBufferId: undefined },
    };
}

describe('buildProjectData', () => {
    beforeEach(() => {
        agentProjectRepairStateStoreMock.value = null;
        clapAuxReturnStoreMock.value = { route: null };
        getAllSidechainRoutesMock.mockReset();
        getAllSidechainRoutesMock.mockReturnValue([]);
        trackStoreMock.value.tracks = [];
        midiStoreMock.value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
        };
        for (const key of Object.keys(yeastRacksMock)) {
            delete yeastRacksMock[key];
        }
        syncCurrentArrangementToStoreMock.mockClear();
        flushAutomergeStorageWritesMock.mockClear();
        captureProjectRevisionMock.mockReset();
        captureProjectRevisionMock.mockReturnValue('snapshot-revision');
        getCrdtDocMock.mockReset();
        exportCachedAudioBuffersMock.mockReset();
        exportCachedAudioBuffersMock.mockResolvedValue({});
        Object.assign(productionBriefFixture, { id: 'production-brief', supersedesBriefId: null });
        projectStoreMock.value = {
            projectId: STORED_PROJECT_ID,
            name: 'P',
            createdAt: 1,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
            productionBrief: productionBriefFixture,
        };
    });

    it('reads committed slots from the active root and carries their PCM into the save census', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        const loopStation = {
            slots: [
                {
                    id: 'recorded-slot',
                    trackId: 'recorded-track',
                    row: 1,
                    column: 1,
                    lengthBeats: 3,
                    audioBufferId: 'loop-layer',
                    layers: [
                        {
                            id: 'loop-layer',
                            layerIndex: 0,
                            recordedAt: '2026-12-10T12:00:00.000Z',
                            muted: false,
                            volume: 1,
                        },
                    ],
                    volume: 0.75,
                    quantize: false,
                    fadeBeats: 0.25,
                },
            ],
        };
        getCrdtDocMock.mockReturnValue({ loopStation });
        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.data.loopStation).toEqual(loopStation);
        expect(getCrdtDocMock).toHaveBeenCalledExactlyOnceWith('root');
        expect(built?.requiredAudioBufferIds).toContain('loop-layer');
        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
    });

    it('saves an inactive arrangement after its malformed imported expression is excluded', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [
                {
                    id: 'inactive',
                    name: 'Inactive',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: {
                        notesByClipId: {
                            clip: [
                                {
                                    id: 'note',
                                    pitch: 60,
                                    startBeat: 0,
                                    duration: 2,
                                    velocity: 100,
                                    expression: { pressure: { offsetBeats: 1, value: 90 } },
                                },
                            ],
                        },
                        ccByClipId: {},
                        pitchBendByClipId: {},
                    },
                },
            ],
            activeArrangementId: 'elsewhere',
        });
        const built = await buildProjectData({ includeAudioBuffers: false });
        expect(built?.data).not.toHaveProperty('loopStation');
        expect(built?.data.arrangements?.[0]?.midi?.notesByClipId.clip?.[0]).not.toHaveProperty('expression');
    });

    it('refuses to serialize while raw CRDT project repair is required', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        agentProjectRepairStateStoreMock.value = {
            audioGraphValid: true,
            detectedRevision: 'revision-with-invalid-adjustment-layers',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };

        await expect(buildProjectData({ includeAudioBuffers: true })).resolves.toBeNull();

        expect(syncCurrentArrangementToStoreMock).not.toHaveBeenCalled();
        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
    });

    it('refuses to serialize when CRDT repair becomes required during audio export', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        let resolveAudioExport!: (buffers: Record<string, never>) => void;
        exportCachedAudioBuffersMock.mockReturnValue(
            new Promise<Record<string, never>>((resolve) => {
                resolveAudioExport = resolve;
            })
        );

        const buildPromise = buildProjectData({ includeAudioBuffers: true });
        await vi.waitFor(() => {
            expect(exportCachedAudioBuffersMock).toHaveBeenCalledTimes(1);
        });
        agentProjectRepairStateStoreMock.value = {
            audioGraphValid: true,
            detectedRevision: 'repair-entered-during-audio-export',
            inspectionAvailable: true,
            projectInvariantsValid: false,
            rawProjectRetained: true,
            repairCandidates: [
                {
                    kind: 'repair-project-invariants',
                    targetIds: ['@project/raw/adjustmentLayers'],
                },
            ],
            status: 'repair-required',
        };
        resolveAudioExport({});

        await expect(buildPromise).resolves.toBeNull();
    });

    it('refuses an audio export when project truth changes after snapshot construction', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        const pendingAudioExport = Promise.withResolvers<Record<string, never>>();
        exportCachedAudioBuffersMock.mockReturnValue(pendingAudioExport.promise);
        let revision = 'snapshot-revision';
        let pendingRevision: string | undefined;
        flushAutomergeStorageWritesMock.mockImplementation(() => {
            if (pendingRevision) {
                revision = pendingRevision;
            }
        });
        captureProjectRevisionMock.mockImplementation(() => revision);

        const buildPromise = buildProjectData({ includeAudioBuffers: true });
        await vi.waitFor(() => expect(exportCachedAudioBuffersMock).toHaveBeenCalledOnce());
        pendingRevision = 'newer-revision';
        pendingAudioExport.resolve({});

        await expect(buildPromise).resolves.toBeNull();
    });

    it('captures the snapshot revision after flushing the arrangement synchronization', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.snapshotRevision).toBe('snapshot-revision');
        const syncOrder = syncCurrentArrangementToStoreMock.mock.invocationCallOrder[0];
        const flushOrder = flushAutomergeStorageWritesMock.mock.invocationCallOrder[0];
        const captureOrder = captureProjectRevisionMock.mock.invocationCallOrder[0];
        expect(syncOrder ?? 0).toBeLessThan(flushOrder ?? 0);
        expect(flushOrder ?? 0).toBeLessThan(captureOrder ?? 0);
    });

    it('refuses a prepared snapshot when a deferred edit moves its exact revision', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        const preparedRevision = 'snapshot-revision';
        await expect(buildProjectData({ preparedRevision })).resolves.toHaveProperty(
            'snapshotRevision',
            preparedRevision
        );
        flushAutomergeStorageWritesMock.mockImplementationOnce(() => {
            captureProjectRevisionMock.mockReturnValue('later-revision');
        });

        await expect(buildProjectData({ preparedRevision })).resolves.toBeNull();
        expect(syncCurrentArrangementToStoreMock).not.toHaveBeenCalled();
    });

    // AC-5. `includeAudioBuffers: false` is the shape the live save uses: the
    // encoder is never entered and the snapshot carries no audio payload.
    // Mutation: making `includeAudioBuffers` unconditional (or defaulting the
    // audioBuffers assignment to the exporter regardless of the flag) reds
    // `expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled()`.
    it('never reaches the audio exporter when audio embedding is off', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
        expect(built?.data.audioBuffers).toBeUndefined();
        expect(built?.data.clapAuxReturn).toBeUndefined();
        expect(built?.missingBufferCount).toBe(0);
        expect(built?.snapshotRevision).toBe('snapshot-revision');
        expect(built?.data.meta.productionBrief).toEqual(productionBriefFixture);
        expect(built?.data.meta.productionBrief).not.toBe(productionBriefFixture);
    });

    it('writes stable CLAP auxiliary return intent alongside sidechains', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        const clapAuxReturn = {
            sourceTrackId: 'keys',
            deviceId: 'instrument',
            pluginId: 'clap-instrument',
            direction: 'output',
            portId: 12,
            busId: 'return',
        } as const;
        const sidechainRoutes = [
            {
                id: 'key-route',
                sourceTrackId: 'kick',
                targetTrackId: 'keys',
                targetDeviceId: 'compressor',
                targetParameterId: 'gain',
                gain: 1,
            },
        ];
        clapAuxReturnStoreMock.value = { route: clapAuxReturn };
        getAllSidechainRoutesMock.mockReturnValue(sidechainRoutes);

        const built = await buildProjectData();

        expect(built?.data).toMatchObject({ version: 2, clapAuxReturn, sidechainRoutes });

        const pair = [clapAuxReturn, { ...clapAuxReturn, busId: 'return-b', portId: 81 }] as const;
        clapAuxReturnStoreMock.value = { route: pair };
        const paired = await buildProjectData();
        expect(paired?.data).toMatchObject({ version: 3, clapAuxReturn: pair, sidechainRoutes });
    });

    it('reuses the stored project identity when the production brief identity changes', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        Object.assign(productionBriefFixture, {
            id: 'replacement-production-brief',
            supersedesBriefId: 'production-brief',
        });

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.data.meta.projectId).toBe(STORED_PROJECT_ID);
    });

    // Issue #2422: rack state is per device instance, and the file must carry
    // EVERY device's rack — writing only the active device's rack would make
    // a reopen silently discard every other rack. Mutation: reverting the
    // builder to the active-rack snapshot reds this test (one rack missing).
    it('writes every Yeast device rack, not just the active one', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        trackStoreMock.value.tracks = [
            yeastDeviceTrack('track-a', 'device-a'),
            yeastDeviceTrack('track-b', 'device-b'),
        ];
        const up = {
            id: 'transpose-up',
            type: 'transposer' as const,
            name: 'Up',
            bypassed: false,
            params: { semitones: 12 },
        };
        const down = {
            id: 'transpose-down',
            type: 'transposer' as const,
            name: 'Down',
            bypassed: false,
            params: { semitones: -12 },
        };
        yeastRacksMock['device-a'] = { processors: [up] };
        yeastRacksMock['device-b'] = { processors: [down] };

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.data.yeast).toEqual({
            racks: {
                'device-a': { processors: [up] },
                'device-b': { processors: [down] },
            },
        });
    });

    it('omits the yeast section when no device rack holds a processor', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        trackStoreMock.value.tracks = [yeastDeviceTrack('track-a', 'device-a')];

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.data.yeast).toBeUndefined();
    });

    it('refuses to serialize a version-2 snapshot before identity migration', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        projectStoreMock.value.projectId = undefined;

        await expect(buildProjectData({ includeAudioBuffers: false })).resolves.toBeNull();
        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
    });

    it('refuses to serialize while canonical identity persistence is pending', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        projectStoreMock.value.identityMigrationPending = true;

        await expect(buildProjectData({ includeAudioBuffers: false })).resolves.toBeNull();
        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
    });

    it('refuses a malformed identity before reaching the audio exporter', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        projectStoreMock.value.projectId = 'not-a-uuid';

        await expect(buildProjectData({ includeAudioBuffers: true })).resolves.toBeNull();
        expect(exportCachedAudioBuffersMock).not.toHaveBeenCalled();
    });

    // Presence pin for the assertion above (ADR 0015 rule 4): the opt-in shape
    // — the explicit `.sourdaw` export, now the only caller that asks for it —
    // really does reach the exporter and really does embed what it returns.
    // Without this, "no live path embeds audio" would be satisfiable by an
    // exporter that never runs at all.
    it('embeds the exporter output when audio embedding is on', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        exportCachedAudioBuffersMock.mockResolvedValue({
            'buffer-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['QUJD'] },
        });

        const built = await buildProjectData({ includeAudioBuffers: true });

        expect(exportCachedAudioBuffersMock).toHaveBeenCalledWith({ bufferIds: [] });
        expect(built?.data.audioBuffers).toEqual({
            'buffer-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['QUJD'] },
        });
    });

    it('binds only freeze-exclusive exports to the project envelope', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [
                {
                    id: 'arrangement-1',
                    name: 'Arrangement 1',
                    tracks: {
                        tracks: [
                            {
                                id: 'track-1',
                                freezeState: { status: 'frozen', frozenBufferId: 'freeze-track-1' },
                            },
                            {
                                id: 'track-2',
                                freezeState: { status: 'frozen', frozenBufferId: 'mixed-buffer' },
                                alternatives: [
                                    {
                                        id: 'alternative-2',
                                        name: 'Alternative 2',
                                        clips: [
                                            {
                                                id: 'alternative-clip-2',
                                                trackId: 'track-2',
                                                name: 'Inactive source',
                                                startBeat: 0,
                                                endBeat: 4,
                                                type: 'audio',
                                                audioBufferId: 'alternative-buffer',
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
                                clips: [
                                    {
                                        id: 'clip-2',
                                        trackId: 'track-2',
                                        name: 'Shared source',
                                        startBeat: 0,
                                        endBeat: 4,
                                        type: 'audio',
                                        audioBufferId: 'mixed-buffer',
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
                        selectedTrackId: null,
                    },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
                {
                    id: 'arrangement-2',
                    name: 'Inactive arrangement',
                    tracks: {
                        tracks: [
                            {
                                id: 'track-3',
                                freezeState: {
                                    status: 'frozen',
                                    frozenBufferId: 'inactive-arrangement-freeze',
                                },
                                alternatives: [],
                                clips: [
                                    {
                                        id: 'clip-3',
                                        trackId: 'track-3',
                                        name: 'Inactive arrangement source',
                                        startBeat: 0,
                                        endBeat: 4,
                                        type: 'audio',
                                        audioBufferId: 'inactive-arrangement-buffer',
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
                        selectedTrackId: null,
                    },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: 'arrangement-1',
        });
        const buffer = { sampleRate: 48_000, numberOfChannels: 1, channelData: ['QUJD'] };
        exportCachedAudioBuffersMock.mockResolvedValue({
            'alternative-buffer': buffer,
            'freeze-track-1': buffer,
            'inactive-arrangement-buffer': buffer,
            'inactive-arrangement-freeze': buffer,
            'mixed-buffer': buffer,
        });

        const built = await buildProjectData({ includeAudioBuffers: true });

        expect(built?.data.audioBuffers).toEqual({
            'alternative-buffer': buffer,
            'freeze-track-1': { ...buffer, freezeProjectId: 1 },
            'inactive-arrangement-buffer': buffer,
            'inactive-arrangement-freeze': { ...buffer, freezeProjectId: 1 },
            'mixed-buffer': buffer,
        });
        expect(new Set(built?.requiredAudioBufferIds)).toEqual(
            new Set([
                'alternative-buffer',
                'freeze-track-1',
                'inactive-arrangement-buffer',
                'inactive-arrangement-freeze',
                'mixed-buffer',
            ])
        );
        const inactiveArrangement = built?.data.arrangements?.find((arrangement) => arrangement.id === 'arrangement-2');
        if (!inactiveArrangement?.tracks) {
            throw new Error('expected the serialized inactive arrangement to retain its tracks');
        }
        expect(inactiveArrangement.tracks.tracks[0]?.freezeState.frozenBufferId).toBe('inactive-arrangement-freeze');
        expect(inactiveArrangement.tracks.tracks[0]?.clips[0]?.bufferId).toBe('inactive-arrangement-buffer');
    });

    it('serializes the mixer snapshot collection with its channel settings', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });

        const built = await buildProjectData({ includeAudioBuffers: false });

        expect(built?.data.mixerSnapshots).toEqual(mixerSnapshotStoreMock.value);
        expect(built?.data.mixerSnapshots).not.toBe(mixerSnapshotStoreMock.value);
    });

    it('serializes the current chord-track read contract into project truth', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });

        const built = await buildProjectData();

        expect(built?.data.chordTrack).toEqual(chordTrackStoreMock.value);
        expect(built?.data.chordTrack).not.toBe(chordTrackStoreMock.value);
        expect(built?.data.chordTrack?.events).not.toBe(chordTrackStoreMock.value.events);
    });

    it('persists durable Yeast processor identities without runtime state', async () => {
        arrangementStoreMock.value = sanitize_arrangement_store_state({
            arrangements: [],
            activeArrangementId: null,
        });
        trackStoreMock.value.tracks = [yeastDeviceTrack('track-yeast', 'device-durable')];
        yeastRacksMock['device-durable'] = {
            processors: [{ id: 'durable-groove', type: 'groove', name: 'Groove', bypassed: false }],
        };
        yeastStoreMock.value = {
            processors: [{ id: 'durable-groove', type: 'groove', name: 'Groove', bypassed: false }],
            uiLevel: 3,
            runtimeStatus: 'ready',
        };

        const built = await buildProjectData();

        expect(built?.data.yeast).toEqual({
            racks: {
                'device-durable': {
                    processors: [{ id: 'durable-groove', type: 'groove', name: 'Groove', bypassed: false }],
                },
            },
        });
        expect(built?.data.yeast).not.toHaveProperty('uiLevel');
        expect(built?.data.yeast).toMatchObject({
            racks: { 'device-durable': {} },
        });
        expect(built?.data.yeast).not.toMatchObject({
            racks: { 'device-durable': { runtimeStatus: expect.anything() } },
        });
    });

    it('does not throw on sanitizer-accepted minimal track rows inside an INACTIVE arrangement', async () => {
        // Inactive arrangements never pass through loadSnapshot()'s deep
        // validators, yet buildProjectData() iterates EVERY arrangement and
        // dereferences track.freezeState.frozenBufferId / track.clips /
        // track.alternatives. The sanitizer must therefore guarantee those
        // structural invariants on every track row it accepts.
        const corrupt = {
            arrangements: [
                {
                    id: 'active-arr',
                    name: 'Active',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
                {
                    id: 'inactive-arr',
                    name: 'Inactive',
                    // Minimal-but-identified track row: accepted by the
                    // sanitizer, previously crashed save/export.
                    tracks: { tracks: [{ id: 'track-only-id' }], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: 'active-arr',
        };

        arrangementStoreMock.value = sanitize_arrangement_store_state(corrupt);

        const built = await buildProjectData();

        expect(built).not.toBeNull();
        if (!built) {
            throw new Error('expected buildProjectData to produce data');
        }
        // The repaired row survived (not dropped) with safe structural defaults.
        const inactive = built.data.arrangements?.find((arr) => arr.id === 'inactive-arr');
        expect(inactive).toBeDefined();
        if (!inactive?.tracks) {
            throw new Error('expected the repaired inactive arrangement to keep its tracks');
        }
        expect(inactive.tracks.tracks.map((track) => track.id)).toEqual(['track-only-id']);
    });

    it('serializes arrangement MIDI maps without a stale project probability seed', async () => {
        arrangementStoreMock.value = {
            arrangements: [
                {
                    id: 'legacy-arrangement',
                    name: 'Legacy',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: {
                        probabilitySeed: 123,
                        notesByClipId: { legacy: [] },
                        ccByClipId: {},
                        pitchBendByClipId: {},
                    },
                },
            ],
            activeArrangementId: 'legacy-arrangement',
        };

        const built = await buildProjectData();
        const arrangementMidi = built?.data.arrangements?.[0]?.midi;

        expect(built?.data.midi.probabilitySeed).toBe(0xdecafbad);
        expect(arrangementMidi).toEqual({ notesByClipId: { legacy: [] }, ccByClipId: {}, pitchBendByClipId: {} });
        expect(arrangementMidi).not.toHaveProperty('probabilitySeed');
    });

    // The serialization route for the coordinate stamp: the live store's stamp
    // becomes the top-level midi block and every arrangement snapshot keeps
    // its own, so a reopened project restores stamped stores instead of
    // re-arming the legacy coordinate migration. Mutation: dropping the
    // arrangements-block stamp hunk reds the stamped-arrangement assertion
    // only; dropping serializeProjectMidi's passthrough reds both blocks.
    it('carries the clip-relative coordinate stamp into the top-level and per-arrangement midi blocks', async () => {
        arrangementStoreMock.value = {
            arrangements: [
                {
                    id: 'arrangement-stamped',
                    name: 'Stamped',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: {
                        notesByClipId: {},
                        ccByClipId: {},
                        pitchBendByClipId: {},
                        noteCoordinateFormat: 'clip-relative',
                    },
                },
                {
                    id: 'arrangement-legacy',
                    name: 'Legacy',
                    tracks: { tracks: [], selectedTrackId: null },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
            activeArrangementId: 'arrangement-stamped',
        };
        midiStoreMock.value = {
            probabilitySeed: 0xdecafbad,
            notesByClipId: {},
            ccByClipId: {},
            pitchBendByClipId: {},
            noteCoordinateFormat: 'clip-relative',
        };

        const built = await buildProjectData();

        expect(built?.data.midi.noteCoordinateFormat).toBe('clip-relative');
        const stamped = built?.data.arrangements?.find((arrangement) => arrangement.id === 'arrangement-stamped');
        const legacy = built?.data.arrangements?.find((arrangement) => arrangement.id === 'arrangement-legacy');
        expect(stamped?.midi).toHaveProperty('noteCoordinateFormat', 'clip-relative');
        expect(legacy?.midi).not.toHaveProperty('noteCoordinateFormat');
    });
});
