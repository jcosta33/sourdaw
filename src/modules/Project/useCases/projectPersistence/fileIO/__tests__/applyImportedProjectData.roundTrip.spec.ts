import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { clipSelectionStore, defaultClipSelectionState, takeLaneStore, trackStore } from '#/modules/Arrangement/stores';
import { clearUndoHistory } from '#/modules/Command/useCases';
import { midiStore, selectMidiNotesForRecordingPass } from '#/modules/MIDI/stores';
import {
    clapAuxReturnWitnessStore,
    readClapAuxReturn,
    readClapAuxReturnWitness,
    readPersistedClapAuxReturn,
} from '#/modules/Routing/stores';
import { rememberClapAuxReturnWitness } from '#/modules/Routing/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';

import {
    CURRENT_PROJECT_VERSION,
    PAIRED_CLAP_RETURNS_PROJECT_VERSION,
    deriveDeterministicProjectId,
    type ProjectData,
    type ProjectTrack,
} from '../../../../models/ProjectData';
import {
    arrangementStore,
    defaultArrangementId,
    defaultArrangementStoreState,
} from '../../../../stores/arrangementStore';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { hydrateArrangementStoreFromProjectData } from '../../helpers/hydrateArrangementStoreFromProjectData';
import { normalizeLegacyProjectData } from '../../helpers/normalizeLegacyProjectData';
import { resetModuleStoresToDefault } from '../../helpers/resetModuleStoresToDefault';
import { runProjectLoadTransaction } from '../../helpers/runProjectLoadTransaction';
import { unsavedClosedTakes } from '../../helpers/unsavedClosedTakes';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { saveProject } from '../../saveProject/saveProject';
import { applyImportedProjectData } from '../applyImportedProjectData';
import { serializeProjectMidi } from '../serializeProjectMidi';

fillCommittedLoopSlotsPort();

registerDeviceEnginePorts();

// Capture the ids the owner restore use case is asked to load — the keystone consequence is
// that this list is NON-empty once the clip-shape mapping resolves bufferId.
// Declared via vi.hoisted so the hoisted vi.mock factory below can close over it.
type PrepareCachedAudioBuffersInput = {
    audioContext: object;
    bufferIds?: string[];
    shouldContinue?: () => boolean;
};

type ImportCachedAudioBuffersInput = {
    audioContext: object;
    buffers: Record<string, { sampleRate: number; numberOfChannels: number; channelData: string[] }>;
    cacheIds?: string[];
    shouldContinue?: () => boolean;
};

type PreparedAudioBuffers = { publish: () => number };
type PreparedStoredAudioBuffers = PreparedAudioBuffers & { cancel: () => void };
type PreparedImportedAudioBuffers = PreparedAudioBuffers & { persist: () => Promise<boolean> };

const {
    audioContext,
    compactProject,
    crdtAuthority,
    engineGraph,
    importCachedAudioBuffers,
    notifyUser,
    prepareCachedAudioBuffersFromIdb,
    persistCrdtProject,
    resetAudioGraph,
    resetCrdtProject,
    resetMidiState,
    restoreOldAudioGraph,
    setSidechainRoutes,
    startCrdtAutoSave,
    stopAllScheduled,
    stopAudioRecording,
    stopRecording,
    takesSettled,
} = vi.hoisted(() => {
    function prepared(): PreparedImportedAudioBuffers {
        return { persist: () => Promise.resolve(true), publish: () => 0 };
    }
    const engineGraph = { value: 'old-project' };
    const crdtAuthority = { value: 'Old Project', epoch: 0 };
    const resetAudioGraph = vi.fn(() => {
        engineGraph.value = 'empty';
    });
    const resetCrdtProject = vi.fn((name: string, onAuthorityReplaced?: () => void) => {
        crdtAuthority.value = name;
        crdtAuthority.epoch += 1;
        onAuthorityReplaced?.();
        return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
    });
    const restoreOldAudioGraph = vi.fn<(typeof import('#/modules/Transport/useCases'))['ensureTrackStrips']>(() => {
        engineGraph.value = 'old-project';
        return { status: 'ready', externalPluginActivations: [] };
    });
    return {
        audioContext: {},
        compactProject: vi.fn().mockResolvedValue(undefined),
        crdtAuthority,
        engineGraph,
        importCachedAudioBuffers: vi
            .fn<(input: ImportCachedAudioBuffersInput) => Promise<PreparedImportedAudioBuffers | null>>()
            .mockResolvedValue(prepared()),
        notifyUser: vi.fn(),
        prepareCachedAudioBuffersFromIdb: vi
            .fn<(input: PrepareCachedAudioBuffersInput) => Promise<PreparedStoredAudioBuffers | null>>()
            .mockResolvedValue({ cancel: () => undefined, publish: () => 0 }),
        persistCrdtProject: vi.fn().mockResolvedValue(undefined),
        resetAudioGraph,
        resetCrdtProject,
        resetMidiState: vi.fn(),
        restoreOldAudioGraph,
        setSidechainRoutes: vi.fn(),
        startCrdtAutoSave: vi.fn(() => vi.fn()),
        stopAllScheduled: vi.fn(),
        stopAudioRecording: vi.fn(),
        stopRecording: vi.fn(),
        /** How many take commits have settled, as the Transport counts them. */
        takesSettled: { value: 0 },
    };
});

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        cancelPendingAudioBufferImport: vi.fn(),
        getAudioContext: () => audioContext,
        getCachedAudioBuffer: () => null,
        importCachedAudioBuffers,
        prepareCachedAudioBuffersFromIdb,
        resetAudioGraph,
        stopAllScheduled,
        stopAudioRecording,
        cancelTrackAutomationRamps: vi.fn(),
    };
});
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/MIDI/useCases')>();
    return { ...actual, resetMidiState };
});
vi.mock('#/modules/Arrangement/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/useCases')>();
    return { ...actual, stopRecording };
});
// The project lifecycle registration reaches AiRuntime only to cancel agent
// runs on a reset, and this spec stubs the reset; the real AiRuntime barrel
// builds its tool catalog from Command exports the Command mock below omits.
vi.mock('#/modules/AiRuntime/useCases', () => ({ cancelActiveAgentRuns: vi.fn() }));
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    executeUserAppActionBatch: vi.fn(),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    createUserAppActionRefusalEpisodes: vi.fn(() => ({
        execute: vi.fn(async () => undefined),
        end: vi.fn(),
        endAll: vi.fn(),
    })),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    clearUndoHistory: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    isAppActionConflictError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    reconcileSessionUndoForProject: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    subscribeToProjectStoreProjections: vi.fn(() => () => undefined),
    getBranchesLostOnReplacement: () => ({ lost: [] }),
    projectRevisionMatchesLiveWithinProjection: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    settlePendingProjectWritesAndCaptureRevision: vi.fn(() => {
        throw new Error('Unexpected selection render admission in this fixture');
    }),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureDurableDocumentWitness: vi.fn(() => ''),
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    capturePendingProjectWriteWitness: vi.fn(() => ''),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => `document-identity-${crdtAuthority.epoch}`),
    readOwnedProjectPublications: vi.fn(() => []),
    whenProjectLoadsSettled: () => Promise.resolve(),
    captureRootDocumentHeads: vi.fn(() => []),
    readRootListItemWritesSince: vi.fn(() => ({ status: 'absent' as const })),
    captureProjectRevision: vi.fn(),
    exportRootCrdtDocument: vi.fn(() => null),
    captureCheckpointRoot: vi.fn(),
    inspectCheckpointRootMedia: vi.fn(),
    packageRootDocumentAsCopy: vi.fn(),
    compactProject,
    createCrdtDoc: vi.fn(),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    loadCrdtProject: vi.fn(),
    isNewerDocumentVersionError: vi.fn(() => false),
    prepareExternalProjectDocument: vi.fn(),
    compareStoredProjectWithExternal: vi.fn(),
    inspectStoredProjectCopy: vi.fn(() => Promise.resolve({ status: 'unavailable' as const })),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject,
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: vi.fn(),
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
    projectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    rootHeadsMatchLiveIgnoringSaveWrites: vi.fn(() => false),
    settledProjectRevisionMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    projectCrdtToStores: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    resetCrdtProject,
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    packageRootDocument: vi.fn(),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave,
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('#/modules/Routing/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Routing/useCases')>();
    return {
        rememberClapAuxReturnWitness: actual.rememberClapAuxReturnWitness,
        resetClapAuxReturnWitnesses: actual.resetClapAuxReturnWitnesses,
        restoreClapAuxReturnFromProject: actual.restoreClapAuxReturnFromProject,
        addSidechainRoute: vi.fn(),
        addSidechainRouteSnapshot: vi.fn(),
        readSidechainRouteSnapshot: vi.fn(),
        ensureBusStrip: vi.fn(),
        getAllSidechainRoutes: vi.fn(),
        getSidechainRoutesForTrack: vi.fn(),
        removeSend: vi.fn(),
        removeSidechainRoute: vi.fn(),
        removeSidechainRouteSnapshot: vi.fn(),
        restoreSidechainRoutes: vi.fn(),
        setBusGain: vi.fn(),
        setSend: vi.fn(),
        setSidechainRoutes,
        wireSidechainRoutes: vi.fn(),
    };
});
vi.mock('#/modules/Transport/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Transport/useCases')>();
    return {
        ...actual,
        countSettledTakes: () => takesSettled.value,
        ensureTrackStrips: restoreOldAudioGraph,
        restoreTimelineMapSnapshot: vi.fn(),
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser }));
// The §13.1 device-store reset runs before hydration; its per-device resets are
// not what this round-trip asserts (it checks the hydrated track/transport/midi/
// arrangement values), so stub it out to avoid pulling in every device store.
vi.mock('../../helpers/resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: vi.fn() }));
// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../../saveProject/saveProject', () => ({ saveProject: vi.fn() }));
vi.mock('../../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: vi.fn() }));
vi.mock('../../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: vi.fn() }));

function audioClip(id: string, bufferId: string): ProjectTrack['clips'][number] {
    return {
        id,
        trackId: 'track-audio',
        name: id,
        startBeat: 0,
        endBeat: 4,
        type: 'audio',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#fff',
        locked: false,
        muted: false,
        bufferId,
        sampleStartBeat: 1,
    };
}

function baseTrack(id: string, clips: ProjectTrack['clips']): ProjectTrack {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#fff',
        clips,
        devices: [],
        sends: [],
        midiFx: [],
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
        activeAlternativeId: `${id}-alt`,
        alternatives: [{ id: `${id}-alt`, name: 'Alt', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
    };
}

function makeProject(): ProjectData {
    const track = baseTrack('track-audio', [audioClip('clip-a', 'buf-1'), audioClip('clip-b', 'buf-2')]);
    track.frozen = true;
    track.frozenBufferId = 'buf-frozen';
    track.freezeState = { status: 'frozen', frozenBufferId: 'buf-frozen' };
    track.alternatives = [
        {
            id: 'track-audio-alt',
            name: 'Alternative',
            clips: [audioClip('clip-alt', 'buf-alt')],
        },
    ];
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            projectId: deriveDeterministicProjectId('1'),
            name: 'Round Trip',
            createdAt: 1,
            updatedAt: 2,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 137,
            timeSignatureNumerator: 3,
            timeSignatureDenominator: 4,
            loopStart: 4,
            loopEnd: 12,
            isLooping: true,
            metronomeEnabled: true,
            metronomeVolume: 0.7,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 16,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 2,
            masterGain: 64,
        },
        arrangement: {
            tracks: [track],
        },
        automation: { lanes: [] },
        midi: {
            notesByClipId: {
                'clip-midi': [
                    {
                        id: 'note-1',
                        pitch: 72,
                        startBeat: 0,
                        duration: 2,
                        velocity: 110,
                        probability: 100,
                        pressure: 0,
                        slide: 0,
                        pitchBend: 0,
                    },
                ],
            },
            ccByClipId: {
                'clip-midi': [{ beat: 0, controller: 7, value: 90, channel: 0 }],
            },
            pitchBendByClipId: {},
        },
        mixer: { master: { gain: 1, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

function makeOriginalVersion1RootProject(): {
    version: 1;
    name: string;
    createdAt: number;
    updatedAt: number;
    tracks: { tracks: ProjectTrack[]; selectedTrackId: string };
    transport: ProjectData['transport'];
    audioBuffers?: NonNullable<ProjectData['audioBuffers']>;
} {
    return {
        version: 1,
        name: 'Legacy Song',
        createdAt: 10,
        updatedAt: 20,
        tracks: {
            tracks: [baseTrack('track-audio', [audioClip('clip-a', 'buf-1')])],
            selectedTrackId: 'track-audio',
        },
        transport: makeProject().transport,
    };
}

const legacyEmbeddedPcm = {
    sampleRate: 48_000,
    numberOfChannels: 2,
    channelData: ['left-channel', 'right-channel'],
};

function frozenMidiTakeLanes(): NonNullable<ProjectData['takeLanes']> {
    return {
        lanes: [
            {
                id: 'frozen-lane',
                trackId: 'track-audio',
                takes: [
                    {
                        id: 'frozen-take',
                        clipId: 'clip-a',
                        name: 'Frozen MIDI',
                        startBeat: 0,
                        endBeat: 4,
                        selected: true,
                        sourceOffsetBeats: 1.25,
                        recordingPassIndex: 2,
                        midiSource: {
                            sourceClipId: 'clip-midi',
                            sourceEntryBeat: 5,
                            sourceEndBeat: 8,
                            phaseHeadBeat: 0.75,
                            passLengthBeats: 4,
                            rows: {
                                notes: {
                                    present: true,
                                    value: [
                                        {
                                            id: 'n1',
                                            pitch: 64,
                                            startBeat: 5.5,
                                            duration: 1,
                                            velocity: 91,
                                            recordingPassIndex: 2,
                                            pressure: 30,
                                            expression: { pressure: [{ offsetBeats: 0.25, value: 70 }] },
                                        },
                                        { id: 'n2', pitch: 67, startBeat: 6.5, duration: 0.5, velocity: 80 },
                                    ],
                                },
                                controlChanges: {
                                    present: true,
                                    value: [{ id: 'cc1', beat: 5.5, controller: 1, value: 55, channel: 0 }],
                                },
                                pitchBends: {
                                    present: true,
                                    value: [{ id: 'bend1', beat: 6, value: 2048, channel: 0 }],
                                },
                            },
                        },
                    },
                ],
                activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'frozen-take' }],
            },
        ],
    };
}

describe('applyImportedProjectData round-trip hydration', () => {
    beforeEach(() => {
        registerProjectLifecycle();
        fillTransportRegisteredPorts();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        engineGraph.value = 'old-project';
        crdtAuthority.value = 'Old Project';
        crdtAuthority.epoch = 0;
        importCachedAudioBuffers.mockClear();
        notifyUser.mockClear();
        prepareCachedAudioBuffersFromIdb.mockClear();
        setSidechainRoutes.mockClear();
        compactProject.mockClear();
        resetCrdtProject.mockClear();
        resetAudioGraph.mockClear();
        restoreOldAudioGraph.mockClear();
        persistCrdtProject.mockClear();
        startCrdtAutoSave.mockClear();
        resetMidiState.mockClear();
        stopAllScheduled.mockClear();
        stopAudioRecording.mockClear();
        stopRecording.mockClear();
        vi.mocked(resetModuleStoresToDefault).mockClear();
        vi.mocked(clearUndoHistory).mockClear();
        transportStore.set({ ...transportStore.value!, tempo: 120, isLooping: false });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
    });

    afterEach(() => {
        // Reset every global store this test mutated so the order of test files
        // cannot leak state into an unrelated suite.
        transportStore.set({ ...defaultTransportState });
        midiStore.set({ notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} });
        trackStore.set({ tracks: [], selectedTrackId: null });
        arrangementStore.set(structuredClone(defaultArrangementStoreState));
        takeLaneStore.set({ lanes: [] });
        clipSelectionStore.set(structuredClone(defaultClipSelectionState));
    });

    it('hydrates both stable CLAP returns from imported project data without a loaded output witness', async () => {
        const first = {
            busId: 'return-a',
            sourceTrackId: 'keys',
            deviceId: 'harness',
            pluginId: 'clap-harness',
            direction: 'output',
            portId: 42,
        } as const;
        const second = { ...first, busId: 'return-b', portId: 81 };
        const clapAuxReturn = [first, second] as const;
        rememberClapAuxReturnWitness(first, { instanceId: 'old-instance', layoutWitness: '57', name: 'Old return' });
        expect(clapAuxReturnWitnessStore.value?.size).toBe(1);

        await expect(
            applyImportedProjectData({
                data: { ...makeProject(), version: PAIRED_CLAP_RETURNS_PROJECT_VERSION, clapAuxReturn },
            })
        ).resolves.toBe(true);

        expect(readClapAuxReturn('return-a')).toEqual(first);
        expect(readClapAuxReturn('return-b')).toEqual(second);
        expect(readPersistedClapAuxReturn()).toEqual(clapAuxReturn);
        expect(readClapAuxReturnWitness(first)).toBeUndefined();
        expect(readClapAuxReturnWitness(second)).toBeUndefined();
        expect(clapAuxReturnWitnessStore.value?.size).toBe(0);
    });

    it('resolves clip bufferIds and stages them before project publication', async () => {
        await applyImportedProjectData({ data: makeProject() });

        expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1);
        const call = prepareCachedAudioBuffersFromIdb.mock.calls[0]?.[0];
        expect(call?.audioContext).toBe(audioContext);
        expect(call?.bufferIds).toEqual(['buf-frozen', 'buf-1', 'buf-2', 'buf-alt']);
        expect(call?.shouldContinue?.()).toBe(true);
        expect(resetCrdtProject).toHaveBeenCalledWith('Round Trip', expect.any(Function), expect.any(Function));
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({
            audioBufferId: 'buf-1',
            audioOffsetBeats: 1,
        });
        expect(trackStore.value?.tracks[0]?.clips[0]).not.toHaveProperty('bufferId');
        expect(trackStore.value?.tracks[0]?.clips[0]).not.toHaveProperty('sampleStartBeat');
        expect(trackStore.value?.tracks[0]?.alternatives[0]?.clips[0]).toMatchObject({
            audioBufferId: 'buf-alt',
            audioOffsetBeats: 1,
        });
    });

    it('publishes imported tracks only after their cached audio buffers finish restoring', async () => {
        let completeRestore: (() => void) | undefined;
        let buffersRestored = false;
        const persistEmbedded = vi.fn().mockResolvedValue(true);
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistEmbedded, publish: () => 0 });
        prepareCachedAudioBuffersFromIdb.mockImplementationOnce(
            () =>
                new Promise<PreparedStoredAudioBuffers>((resolve) => {
                    completeRestore = () => {
                        resolve({
                            cancel: () => undefined,
                            publish: () => {
                                buffersRestored = true;
                                return 2;
                            },
                        });
                    };
                })
        );
        const publicationStates: boolean[] = [];
        const unsubscribe = trackStore.subscribe((state) => {
            if (!state) {
                return;
            }
            if (state.tracks.some((track) => track.id === 'track-audio')) {
                publicationStates.push(buffersRestored);
            }
        });

        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };
        const applying = applyImportedProjectData({ data: project });
        await vi.waitFor(() => expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        expect(publicationStates).toEqual([]);
        expect(persistEmbedded).not.toHaveBeenCalled();
        const finishRestore = completeRestore;
        if (!finishRestore) {
            throw new Error('Expected pending audio-buffer restoration');
        }
        finishRestore();
        await applying;
        unsubscribe();

        expect(publicationStates).toEqual([true]);
        expect(persistEmbedded).toHaveBeenCalledTimes(1);
    });

    it('passes an empty buffer list when no clips reference buffers', async () => {
        const project = makeProject();
        project.arrangement.tracks = [baseTrack('track-audio', [])];

        await applyImportedProjectData({ data: project });

        expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1);
        const call = prepareCachedAudioBuffersFromIdb.mock.calls[0]?.[0];
        expect(call?.audioContext).toBe(audioContext);
        expect(call?.bufferIds).toEqual([]);
        expect(call?.shouldContinue?.()).toBe(true);
    });

    it('aborts before live publication when CRDT authority reset fails', async () => {
        trackStore.set({ tracks: [baseTrack('old-track', [])], selectedTrackId: null });
        engineGraph.value = 'old-project';
        crdtAuthority.value = 'Old Project';
        resetCrdtProject.mockImplementationOnce(() => {
            throw new Error('branch persistence failed');
        });

        await expect(applyImportedProjectData({ data: makeProject() })).resolves.toBe(false);

        expect(trackStore.value?.tracks[0]?.id).toBe('old-track');
        expect(engineGraph.value).toBe('old-project');
        expect(crdtAuthority.value).toBe('Old Project');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(resetAudioGraph).toHaveBeenCalledOnce();
        expect(restoreOldAudioGraph).toHaveBeenCalledOnce();
        // The previous session survives whole, transient flags included. This
        // line used to pin `{ loading: true, initialized: false }` — the flags
        // the aborted import had claimed on entry and never gave back, which
        // left the loading overlay up and `markDirty` permanently short-circuited.
        expect(projectStore.value).toMatchObject({ loading: false, initialized: true });
    });

    it('keeps the committed project live when post-commit embedded persistence fails', async () => {
        trackStore.set({ tracks: [baseTrack('old-track', [])], selectedTrackId: null });
        const persistEmbedded = vi.fn().mockResolvedValue(false);
        const publishEmbedded = vi.fn(() => 0);
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistEmbedded, publish: publishEmbedded });
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(true);

        expect(persistEmbedded).toHaveBeenCalledOnce();
        expect(publishEmbedded).toHaveBeenCalledOnce();
        expect(publishEmbedded.mock.invocationCallOrder[0]).toBeLessThan(persistEmbedded.mock.invocationCallOrder[0]!);
        expect(trackStore.value?.tracks[0]?.id).toBe('track-audio');
        expect(engineGraph.value).toBe('empty');
        expect(crdtAuthority.value).toBe('Round Trip');
        expect(resetAudioGraph).toHaveBeenCalledOnce();
        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(notifyUser).toHaveBeenCalledWith(
            'Project loaded with recovery errors. Save a new copy before closing.',
            'warning'
        );
    });

    it('starts CRDT autosave only after embedded buffers are durable', async () => {
        let finishPersistence: ((persisted: boolean) => void) | undefined;
        const persistEmbedded = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    finishPersistence = resolve;
                })
        );
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistEmbedded, publish: () => 0 });
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };

        const applying = applyImportedProjectData({ data: project });
        await vi.waitFor(() => expect(persistEmbedded).toHaveBeenCalledOnce());

        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        const completePersistence = finishPersistence;
        if (!completePersistence) {
            throw new Error('Expected embedded audio-buffer persistence to be pending');
        }
        completePersistence(true);
        await expect(applying).resolves.toBe(true);

        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(persistEmbedded.mock.invocationCallOrder[0]).toBeLessThan(
            startCrdtAutoSave.mock.invocationCallOrder[0]!
        );
    });

    it('reports success only after the replacement CRDT snapshot is durable', async () => {
        let finishCompaction: (() => void) | undefined;
        compactProject.mockImplementationOnce(
            () =>
                new Promise<void>((resolve) => {
                    finishCompaction = resolve;
                })
        );
        let settled = false;
        const applying = applyImportedProjectData({ data: makeProject() }).then((result) => {
            settled = true;
            return result;
        });

        await vi.waitFor(() => expect(compactProject).toHaveBeenCalledOnce());
        expect(settled).toBe(false);
        expect(startCrdtAutoSave).not.toHaveBeenCalled();

        const completeCompaction = finishCompaction;
        if (!completeCompaction) {
            throw new Error('Expected CRDT compaction to be pending');
        }
        completeCompaction();
        await expect(applying).resolves.toBe(true);
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('does not let a superseded replacement overwrite newer autosave ownership', async () => {
        let finishFirstPersistence: ((persisted: boolean) => void) | undefined;
        const persistFirst = vi.fn(
            () =>
                new Promise<boolean>((resolve) => {
                    finishFirstPersistence = resolve;
                })
        );
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistFirst, publish: () => 0 });
        const firstProject = makeProject();
        firstProject.meta.name = 'First Project';
        firstProject.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };
        const firstReplacement = applyImportedProjectData({ data: firstProject });
        await vi.waitFor(() => expect(persistFirst).toHaveBeenCalledOnce());

        const secondProject = makeProject();
        secondProject.meta.name = 'Second Project';
        await expect(applyImportedProjectData({ data: secondProject })).resolves.toBe(true);
        expect(crdtAuthority.value).toBe('Second Project');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();

        const completeFirstPersistence = finishFirstPersistence;
        if (!completeFirstPersistence) {
            throw new Error('Expected first embedded audio-buffer persistence to be pending');
        }
        completeFirstPersistence(true);
        await expect(firstReplacement).resolves.toBe(true);

        expect(crdtAuthority.value).toBe('Second Project');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('starts the committed project durability lifecycle', async () => {
        await expect(applyImportedProjectData({ data: makeProject() })).resolves.toBe(true);

        expect(trackStore.value?.tracks[0]?.id).toBe('track-audio');
        expect(engineGraph.value).toBe('empty');
        expect(crdtAuthority.value).toBe('Round Trip');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('keeps autosave stopped and marks durability pending when the initial CRDT snapshot fails', async () => {
        compactProject.mockRejectedValueOnce(new Error('storage unavailable'));

        await expect(applyImportedProjectData({ data: makeProject() })).resolves.toBe(true);

        expect(compactProject).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        expect(projectStore.value?.identityPersistencePending).toBe(true);
        expect(notifyUser).toHaveBeenCalledWith(
            'Project loaded with recovery errors. Save a new copy before closing.',
            'warning'
        );
    });

    it('does not reset or persist when a newer transaction supersedes the prepared load', async () => {
        let finishPreparation: (() => void) | undefined;
        const persistEmbedded = vi.fn().mockResolvedValue(true);
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistEmbedded, publish: () => 0 });
        prepareCachedAudioBuffersFromIdb.mockImplementationOnce(
            () =>
                new Promise<PreparedStoredAudioBuffers>((resolve) => {
                    finishPreparation = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };
        const loading = applyImportedProjectData({ data: project });
        await vi.waitFor(() => expect(finishPreparation).toBeDefined());
        const newerLoad = runProjectLoadTransaction();
        await newerLoad.prepare();
        newerLoad.activate();

        const completePreparation = finishPreparation;
        if (!completePreparation) {
            throw new Error('Expected audio-buffer preparation to be pending');
        }
        completePreparation();

        await expect(loading).resolves.toBe(false);
        expect(persistEmbedded).not.toHaveBeenCalled();
        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks).toEqual([]);
        expect(engineGraph.value).toBe('old-project');
        expect(crdtAuthority.value).toBe('Old Project');
    });

    it('waits for recording delivery before replacing the graph and project truth', async () => {
        let finishRecordingFlush: (() => void) | undefined;
        stopAudioRecording.mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finishRecordingFlush = resolve;
            })
        );
        trackStore.set({ tracks: [baseTrack('old-track', [])], selectedTrackId: null });
        transportStore.set({ ...transportStore.value!, isPlaying: true, isRecording: true });

        const applying = applyImportedProjectData({ data: makeProject() });
        await vi.waitFor(() => expect(stopAudioRecording).toHaveBeenCalledOnce());

        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.id).toBe('old-track');
        expect(crdtAuthority.value).toBe('Old Project');

        const completeRecordingFlush = finishRecordingFlush;
        if (!completeRecordingFlush) {
            throw new Error('Expected recording flush to be pending');
        }
        completeRecordingFlush();
        await expect(applying).resolves.toBe(true);

        expect(resetAudioGraph).toHaveBeenCalledOnce();
        expect(trackStore.value?.tracks[0]?.id).toBe('track-audio');
        expect(crdtAuthority.value).toBe('Round Trip');
    });

    it('does not replace project truth when superseded during recording delivery', async () => {
        let finishRecordingFlush: (() => void) | undefined;
        stopAudioRecording.mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finishRecordingFlush = resolve;
            })
        );
        trackStore.set({ tracks: [baseTrack('old-track', [])], selectedTrackId: null });
        transportStore.set({ ...transportStore.value!, isPlaying: true, isRecording: true });

        const applying = applyImportedProjectData({ data: makeProject() });
        await vi.waitFor(() => expect(stopAudioRecording).toHaveBeenCalledOnce());
        const newerLoad = runProjectLoadTransaction();
        await newerLoad.prepare();
        newerLoad.activate();

        const completeRecordingFlush = finishRecordingFlush;
        if (!completeRecordingFlush) {
            throw new Error('Expected recording flush to be pending');
        }
        completeRecordingFlush();
        await expect(applying).resolves.toBe(false);

        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(trackStore.value?.tracks[0]?.id).toBe('old-track');
        expect(crdtAuthority.value).toBe('Old Project');
    });

    it('finalizes recording before a failed graph reset restores the previous project', async () => {
        const order: string[] = [];
        const persistEmbedded = vi.fn(() => {
            order.push('persist');
            return Promise.resolve(true);
        });
        const publishEmbedded = vi.fn(() => {
            order.push('publish');
            return 1;
        });
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };
        importCachedAudioBuffers.mockResolvedValueOnce({ persist: persistEmbedded, publish: publishEmbedded });
        trackStore.set({ tracks: [baseTrack('old-track', [])], selectedTrackId: null });
        transportStore.set({
            ...transportStore.value!,
            isPlaying: true,
            isRecording: true,
            playheadPosition: 8,
        });
        resetAudioGraph.mockImplementationOnce(() => {
            order.push('reset');
            engineGraph.value = 'empty';
            throw new Error('audio reset failed');
        });

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(false);

        expect(order).toEqual(['reset']);
        expect(publishEmbedded).not.toHaveBeenCalled();
        expect(persistEmbedded).not.toHaveBeenCalled();
        expect(stopAudioRecording).toHaveBeenCalledOnce();
        expect(stopRecording).toHaveBeenCalledOnce();
        expect(stopAllScheduled).toHaveBeenCalled();
        expect(resetMidiState).toHaveBeenCalledOnce();
        expect(stopAudioRecording.mock.invocationCallOrder[0]).toBeLessThan(
            resetAudioGraph.mock.invocationCallOrder[0]!
        );
        expect(trackStore.value?.tracks[0]?.id).toBe('old-track');
        expect(transportStore.value).toMatchObject({ isPlaying: false, isRecording: false });
        expect(engineGraph.value).toBe('old-project');
        expect(crdtAuthority.value).toBe('Old Project');
        expect(restoreOldAudioGraph).toHaveBeenCalledOnce();
    });

    it('continues the committed replacement after a mid-commit store reset failure', async () => {
        vi.mocked(resetModuleStoresToDefault).mockImplementationOnce(() => {
            throw new Error('device store reset failed');
        });

        await expect(applyImportedProjectData({ data: makeProject() })).resolves.toBe(true);

        expect(trackStore.value?.tracks[0]?.id).toBe('track-audio');
        expect(engineGraph.value).toBe('empty');
        expect(crdtAuthority.value).toBe('Round Trip');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(restoreOldAudioGraph).not.toHaveBeenCalled();
    });

    it('hydrates the transport store from the imported transport block', async () => {
        await applyImportedProjectData({ data: makeProject() });

        const transport = transportStore.value!;
        expect(transport.tempo).toBe(137);
        expect(transport.timeSignatureNumerator).toBe(3);
        expect(transport.isLooping).toBe(true);
        expect(transport.loopEnd).toBe(12);
        expect(transport.masterGain).toBe(64);
    });

    it('hydrates the MIDI store (notes + CC) from the imported midi maps', async () => {
        await applyImportedProjectData({ data: makeProject() });

        const midi = midiStore.value!;
        expect(midi.notesByClipId['clip-midi']?.[0]?.pitch).toBe(72);
        const cc = midi.ccByClipId['clip-midi']?.[0];
        expect(cc?.controller).toBe(7);
        expect(cc?.value).toBe(90);
        // The serialized CC carried no id; hydration mints a deterministic one.
        expect(cc?.id).toBe('cc-clip-midi-0');
    });

    it('reopens a saved note with its recorded pressure, slide and bend curves unchanged', async () => {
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
        const project = makeProject();
        project.midi.notesByClipId['clip-midi'] = [note];

        await applyImportedProjectData({ data: project });

        expect(midiStore.value?.notesByClipId['clip-midi']).toEqual([note]);
    });

    it('imports a note without a bend or pressure as one, apart from stored zeros and set values', async () => {
        const base = { startBeat: 0, duration: 1, velocity: 100 };
        const project = makeProject();
        project.midi.notesByClipId['clip-midi'] = [
            { ...base, id: 'absent', pitch: 60 },
            { ...base, id: 'zero', pitch: 62, pressure: 0, pitchBend: 0 },
            { ...base, id: 'bent', pitch: 64, pressure: 80, pitchBend: -2048, pitchBendRangeSemitones: 12 },
        ];

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(true);

        const notes = midiStore.value?.notesByClipId['clip-midi'];
        expect(notes?.[0]).not.toHaveProperty('pitchBend');
        expect(notes?.[0]).not.toHaveProperty('pressure');
        expect(notes?.[1]).toMatchObject({ pitchBend: 0, pressure: 0 });
        expect(notes?.[2]).toMatchObject({ pitchBend: -2048, pressure: 80, pitchBendRangeSemitones: 12 });
    });

    it('exports and reimports recorded loop passes so a selected later pass plays only its own notes', async () => {
        const note = { duration: 1, velocity: 100 };
        const project = makeProject();
        project.midi = serializeProjectMidi({
            notesByClipId: {
                'clip-midi': [
                    { ...note, id: 'pass-0', pitch: 60, startBeat: 0, recordingPassIndex: 0 },
                    { ...note, id: 'pass-1', pitch: 62, startBeat: 4, recordingPassIndex: 1 },
                    { ...note, id: 'pass-2', pitch: 64, startBeat: 8, recordingPassIndex: 2 },
                    { ...note, id: 'drawn', pitch: 67, startBeat: 9 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const fileContent = JSON.stringify(project);
        const serialized: unknown = JSON.parse(fileContent);

        await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(true);

        const reopened = midiStore.value?.notesByClipId['clip-midi'] ?? [];
        expect(selectMidiNotesForRecordingPass(reopened, 2).map((recorded) => recorded.id)).toEqual([
            'pass-2',
            'drawn',
        ]);
    });

    it.each(['top-level', 'inactive saved arrangement'])(
        'rejects a malformed note recording pass in %s MIDI before replacement',
        async (route) => {
            hydrateArrangementStoreFromProjectData({ data: makeProject() });
            const before = {
                project: structuredClone(projectStore.value),
                tracks: structuredClone(trackStore.value),
                arrangements: structuredClone(arrangementStore.value),
                takes: structuredClone(takeLaneStore.value),
                midi: structuredClone(midiStore.value),
                epoch: crdtAuthority.epoch,
            };
            const project = makeProject();
            const notesByClipId = {
                'clip-a': [
                    { id: 'recorded', pitch: 60, startBeat: 0, duration: 1, velocity: 100, recordingPassIndex: -1 },
                ],
            };
            if (route === 'top-level') {
                project.midi = { ...project.midi, notesByClipId };
            } else {
                project.arrangements = [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', midi: { notesByClipId, ccByClipId: {}, pitchBendByClipId: {} } },
                ];
                project.activeArrangementId = 'first';
            }
            const fileContent = JSON.stringify(project);
            const serialized: unknown = JSON.parse(fileContent);

            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);

            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(resetAudioGraph).not.toHaveBeenCalled();
            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(clearUndoHistory).not.toHaveBeenCalled();
            expect(persistCrdtProject).not.toHaveBeenCalled();
            expect(crdtAuthority.epoch).toBe(before.epoch);
            expect(projectStore.value).toEqual(before.project);
            expect(trackStore.value).toEqual(before.tracks);
            expect(arrangementStore.value).toEqual(before.arrangements);
            expect(takeLaneStore.value).toEqual(before.takes);
            expect(midiStore.value).toEqual(before.midi);
        }
    );

    it('exposes the imported tracks on the active arrangement snapshot', async () => {
        await applyImportedProjectData({ data: makeProject() });

        const state = arrangementStore.value!;
        const active = state.arrangements.find((a) => a.id === state.activeArrangementId);
        expect(active?.tracks.tracks[0]?.clips.map((c) => c.id)).toEqual(['clip-a', 'clip-b']);
    });

    it.each(['top-level', 'saved arrangement'])(
        'imports selected canonical and legacy material unchanged from a %s JSON file',
        async (route) => {
            const project = makeProject();
            const legacy = { id: 'legacy', clipId: 'clip-a', name: 'Legacy', startBeat: 0, endBeat: 4, selected: true };
            const canonical = {
                ...legacy,
                id: 'canonical',
                sourceOffsetBeats: 4,
                sourceOffsetSeconds: 0.5,
                passAnchorSeconds: -2,
                passDepthSeconds: 2,
                passSourceEndSeconds: 4,
                passOriginBeat: 0,
                passOriginSourceSeconds: -1,
            };
            const takeLanes = {
                lanes: [
                    {
                        id: 'lane-1',
                        trackId: 'track-audio',
                        takes: [legacy, canonical],
                        activeCompRegions: [
                            { startBeat: 0, endBeat: 2, takeId: legacy.id },
                            { startBeat: 2, endBeat: 4, takeId: canonical.id },
                        ],
                    },
                ],
            };
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    {
                        id: 'saved',
                        name: 'Saved',
                        tracks: { tracks: project.arrangement.tracks, selectedTrackId: 'track-audio' },
                        takeLanes,
                    },
                ];
                project.activeArrangementId = 'saved';
            }
            const fileContent = JSON.stringify(project);
            const serialized: unknown = JSON.parse(fileContent);
            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(true);
            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(takeLaneStore.value).toEqual(takeLanes);
            const active = arrangementStore.value?.arrangements.find(
                (item) => item.id === arrangementStore.value?.activeArrangementId
            );
            expect(active?.takeLanes).toEqual(takeLanes);
            expect(trackStore.value?.tracks[0]?.clips[0]?.id).toBe(legacy.clipId);
            expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledOnce();
        }
    );

    it.each(['top-level', 'saved arrangement'] as const)(
        'hydrates a frozen selected MIDI source exactly from %s JSON',
        async (route) => {
            const project = makeProject();
            const takeLanes = frozenMidiTakeLanes();
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    {
                        id: 'saved',
                        name: 'Saved',
                        tracks: { tracks: project.arrangement.tracks, selectedTrackId: 'track-audio' },
                        takeLanes,
                    },
                ];
                project.activeArrangementId = 'saved';
            }
            const fileContent = JSON.stringify(project);
            const serialized: unknown = JSON.parse(fileContent);
            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(true);
            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(takeLaneStore.value).toEqual(takeLanes);
            const active = arrangementStore.value?.arrangements.find(
                (item) => item.id === arrangementStore.value?.activeArrangementId
            );
            expect(active?.takeLanes).toEqual(takeLanes);
        }
    );

    it.each(
        ['top-level', 'saved arrangement', 'inactive saved arrangement'].flatMap((route) =>
            ['source', 'pass identity'].map((defect) => ({ route, defect }))
        )
    )('rejects malformed frozen MIDI $defect in $route before replacement', async ({ route, defect }) => {
        hydrateArrangementStoreFromProjectData({ data: makeProject() });
        clipSelectionStore.set({ ...defaultClipSelectionState, selectedClipIds: ['clip-a'], selectedClipId: 'clip-a' });
        const before = {
            project: structuredClone(projectStore.value),
            tracks: structuredClone(trackStore.value),
            arrangements: structuredClone(arrangementStore.value),
            takes: structuredClone(takeLaneStore.value),
            selection: structuredClone(clipSelectionStore.value),
            midi: structuredClone(midiStore.value),
            epoch: crdtAuthority.epoch,
        };
        const project = makeProject();
        const takeLanes = frozenMidiTakeLanes();
        const laneContent = JSON.stringify(takeLanes);
        const serializedLanes = JSON.parse(laneContent);
        if (defect === 'source') {
            serializedLanes.lanes[0].takes[0].midiSource.rows.notes.present = false;
        } else {
            serializedLanes.lanes[0].takes[0].recordingPassIndex = -1;
        }
        if (route === 'top-level') {
            project.takeLanes = serializedLanes;
        } else {
            project.arrangements = [
                { id: 'first', name: 'First' },
                { id: 'saved', name: 'Saved', takeLanes: serializedLanes },
            ];
            project.activeArrangementId = route === 'inactive saved arrangement' ? 'first' : 'saved';
        }
        const fileContent = JSON.stringify(project);
        const serialized: unknown = JSON.parse(fileContent);
        await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(clearUndoHistory).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(crdtAuthority.epoch).toBe(before.epoch);
        expect(projectStore.value).toEqual(before.project);
        expect(trackStore.value).toEqual(before.tracks);
        expect(arrangementStore.value).toEqual(before.arrangements);
        expect(takeLaneStore.value).toEqual(before.takes);
        expect(clipSelectionStore.value).toEqual(before.selection);
        expect(midiStore.value).toEqual(before.midi);
    });

    it.each(
        ['top-level', 'saved arrangement', 'inactive saved arrangement'].flatMap((route) =>
            [
                { passAnchorSeconds: 1 },
                {
                    sourceOffsetSeconds: -1,
                    passAnchorSeconds: -2,
                    passDepthSeconds: 2,
                    passSourceEndSeconds: 4,
                    passOriginBeat: 0,
                    passOriginSourceSeconds: -1,
                },
                { passAnchorSeconds: -2, passDepthSeconds: 2, passSourceEndSeconds: 2 },
                { passAnchorSeconds: -2, passDepthSeconds: 2, passOriginBeat: 0 },
            ].map((placement) => ({ route, placement }))
        )
    )(
        'rejects malformed take placement $placement in $route before replacing the open project',
        async ({ route, placement }) => {
            const previousData = makeProject();
            previousData.takeLanes = {
                lanes: [
                    {
                        id: 'existing-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'existing-selected',
                                clipId: 'clip-a',
                                name: 'Keep selected material',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'existing-selected' }],
                    },
                ],
            };
            hydrateArrangementStoreFromProjectData({ data: previousData });
            expect(takeLaneStore.value).toEqual(previousData.takeLanes);
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipIds: ['clip-a'],
                selectedClipId: 'clip-a',
            });
            const previousSelection = structuredClone(clipSelectionStore.value);
            const previousEpoch = crdtAuthority.epoch;
            const previousProject = structuredClone(projectStore.value);
            const previousTracks = structuredClone(trackStore.value);
            const previousArrangement = structuredClone(arrangementStore.value);
            const previousTakes = structuredClone(takeLaneStore.value);
            const project = makeProject();
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'selected-take',
                                clipId: 'clip-a',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                                sourceOffsetBeats: 0,
                                ...placement,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected-take' }],
                    },
                ],
            };
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ];
                project.activeArrangementId = route === 'inactive saved arrangement' ? 'first' : 'saved';
            }
            const content = JSON.stringify(project);
            const serialized: unknown = JSON.parse(content);

            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);

            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(resetAudioGraph).not.toHaveBeenCalled();
            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
            expect(crdtAuthority.value).toBe('Old Project');
            expect(crdtAuthority.epoch).toBe(previousEpoch);
            expect(clearUndoHistory).not.toHaveBeenCalled();
            expect(persistCrdtProject).not.toHaveBeenCalled();
            expect(clipSelectionStore.value).toEqual(previousSelection);
            expect(projectStore.value).toEqual(previousProject);
            expect(trackStore.value).toEqual(previousTracks);
            expect(arrangementStore.value).toEqual(previousArrangement);
            expect(takeLaneStore.value).toEqual(previousTakes);
        }
    );

    it.each(
        ['top-level', 'saved arrangement', 'inactive saved arrangement'].flatMap((route) =>
            [
                { startBeat: -1, endBeat: 4 },
                { startBeat: 4, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'rejects malformed take time range from $startBeat to $endBeat in $route before replacing the open project',
        async ({ route, startBeat, endBeat }) => {
            const previousData = makeProject();
            previousData.takeLanes = {
                lanes: [
                    {
                        id: 'existing-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'existing-selected',
                                clipId: 'clip-a',
                                name: 'Keep selected material',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'existing-selected' }],
                    },
                ],
            };
            hydrateArrangementStoreFromProjectData({ data: previousData });
            expect(takeLaneStore.value).toEqual(previousData.takeLanes);
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipIds: ['clip-a'],
                selectedClipId: 'clip-a',
            });
            const previousEpoch = crdtAuthority.epoch;
            const previousProject = structuredClone(projectStore.value);
            const previousTracks = structuredClone(trackStore.value);
            const previousArrangement = structuredClone(arrangementStore.value);
            const previousTakes = structuredClone(takeLaneStore.value);
            const previousSelection = structuredClone(clipSelectionStore.value);
            const previousMidi = structuredClone(midiStore.value);
            const project = makeProject();
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'selected-take',
                                clipId: 'clip-a',
                                name: 'Selected',
                                startBeat,
                                endBeat,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'selected-take' }],
                    },
                ],
            };
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ];
                project.activeArrangementId = route === 'inactive saved arrangement' ? 'first' : 'saved';
            }
            const content = JSON.stringify(project);
            const serialized: unknown = JSON.parse(content);

            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);

            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(resetAudioGraph).not.toHaveBeenCalled();
            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
            expect(importCachedAudioBuffers).not.toHaveBeenCalled();
            expect(crdtAuthority.value).toBe('Old Project');
            expect(crdtAuthority.epoch).toBe(previousEpoch);
            expect(clearUndoHistory).not.toHaveBeenCalled();
            expect(persistCrdtProject).not.toHaveBeenCalled();
            expect(clipSelectionStore.value).toEqual(previousSelection);
            expect(projectStore.value).toEqual(previousProject);
            expect(trackStore.value).toEqual(previousTracks);
            expect(arrangementStore.value).toEqual(previousArrangement);
            expect(takeLaneStore.value).toEqual(previousTakes);
            expect(midiStore.value).toEqual(previousMidi);
        }
    );

    it.each(['top-level', 'inactive saved arrangement'] as const)(
        'imports a selected zero-length take range and its comp region from a %s JSON file',
        async (route) => {
            const project = makeProject();
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'zero-length-take',
                                clipId: 'clip-a',
                                name: 'Zero length',
                                startBeat: 2,
                                endBeat: 2,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 2, endBeat: 2, takeId: 'zero-length-take' }],
                    },
                ],
            };
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ];
                project.activeArrangementId = 'first';
            }
            const content = JSON.stringify(project);
            const serialized: unknown = JSON.parse(content);

            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(arrangementStore.value?.activeArrangementId).toBe(
                route === 'top-level' ? defaultArrangementId : 'first'
            );
            const currentTakeLanes = takeLaneStore.value;
            const savedTakeLanes = arrangementStore.value?.arrangements.find((item) => item.id === 'saved')?.takeLanes;
            expect(route === 'top-level' ? currentTakeLanes : savedTakeLanes).toEqual(takeLanes);
        }
    );

    it.each(
        ['top-level', 'saved arrangement', 'inactive saved arrangement'].flatMap((route) =>
            [
                { startBeat: -1, endBeat: 2 },
                { startBeat: 3, endBeat: 2 },
            ].map((range) => ({ route, ...range }))
        )
    )(
        'rejects malformed comp region time range from $startBeat to $endBeat in $route before replacing the open project',
        async ({ route, startBeat, endBeat }) => {
            const previousData = makeProject();
            previousData.takeLanes = {
                lanes: [
                    {
                        id: 'existing-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'existing-selected',
                                clipId: 'clip-a',
                                name: 'Keep selected material',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 4, takeId: 'existing-selected' }],
                    },
                ],
            };
            hydrateArrangementStoreFromProjectData({ data: previousData });
            expect(takeLaneStore.value).toEqual(previousData.takeLanes);
            clipSelectionStore.set({
                ...defaultClipSelectionState,
                selectedClipIds: ['clip-a'],
                selectedClipId: 'clip-a',
            });
            const previousEpoch = crdtAuthority.epoch;
            const previousProject = structuredClone(projectStore.value);
            const previousTracks = structuredClone(trackStore.value);
            const previousArrangement = structuredClone(arrangementStore.value);
            const previousTakes = structuredClone(takeLaneStore.value);
            const previousSelection = structuredClone(clipSelectionStore.value);
            const previousMidi = structuredClone(midiStore.value);
            const project = makeProject();
            const takeLanes = {
                lanes: [
                    {
                        id: 'take-lane',
                        trackId: 'track-audio',
                        takes: [
                            {
                                id: 'selected-take',
                                clipId: 'clip-a',
                                name: 'Selected',
                                startBeat: 0,
                                endBeat: 4,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat, endBeat, takeId: 'selected-take' }],
                    },
                ],
            };
            if (route === 'top-level') {
                project.takeLanes = takeLanes;
            } else {
                project.arrangements = [
                    { id: 'first', name: 'First' },
                    { id: 'saved', name: 'Saved', takeLanes },
                ];
                project.activeArrangementId = route === 'inactive saved arrangement' ? 'first' : 'saved';
            }
            const content = JSON.stringify(project);
            const serialized: unknown = JSON.parse(content);

            await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);

            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(resetAudioGraph).not.toHaveBeenCalled();
            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
            expect(importCachedAudioBuffers).not.toHaveBeenCalled();
            expect(crdtAuthority.value).toBe('Old Project');
            expect(crdtAuthority.epoch).toBe(previousEpoch);
            expect(clearUndoHistory).not.toHaveBeenCalled();
            expect(persistCrdtProject).not.toHaveBeenCalled();
            expect(clipSelectionStore.value).toEqual(previousSelection);
            expect(projectStore.value).toEqual(previousProject);
            expect(trackStore.value).toEqual(previousTracks);
            expect(arrangementStore.value).toEqual(previousArrangement);
            expect(takeLaneStore.value).toEqual(previousTakes);
            expect(midiStore.value).toEqual(previousMidi);
        }
    );

    it('rejects a MIDI clip carrying canonical audio source seconds in a JSON file without replacing the open project', async () => {
        hydrateArrangementStoreFromProjectData({ data: makeProject() });
        clipSelectionStore.set({
            ...defaultClipSelectionState,
            selectedClipIds: ['clip-a'],
            selectedClipId: 'clip-a',
        });
        const previousProject = structuredClone(projectStore.value);
        const previousTracks = structuredClone(trackStore.value);
        const previousArrangement = structuredClone(arrangementStore.value);
        const previousTakes = structuredClone(takeLaneStore.value);
        const previousSelection = structuredClone(clipSelectionStore.value);
        const previousMidi = structuredClone(midiStore.value);
        const previousTransport = structuredClone(transportStore.value);
        const previousEpoch = crdtAuthority.epoch;
        const project = makeProject();
        const clip = project.arrangement.tracks[0]?.clips[0];
        if (!clip) {
            throw new Error('Expected the project fixture to contain its first audio clip');
        }
        clip.type = 'midi';
        clip.audioOffsetSeconds = 0;
        const file = new File([JSON.stringify(project)], 'song.sourdaw', { type: 'application/json' });
        const serialized: unknown = JSON.parse(await file.text());

        await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(false);

        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
        expect(importCachedAudioBuffers).not.toHaveBeenCalled();
        expect(clearUndoHistory).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(engineGraph.value).toBe('old-project');
        expect(crdtAuthority.value).toBe('Old Project');
        expect(crdtAuthority.epoch).toBe(previousEpoch);
        expect(projectStore.value).toEqual(previousProject);
        expect(trackStore.value).toEqual(previousTracks);
        expect(arrangementStore.value).toEqual(previousArrangement);
        expect(takeLaneStore.value).toEqual(previousTakes);
        expect(clipSelectionStore.value).toEqual(previousSelection);
        expect(midiStore.value).toEqual(previousMidi);
        expect(transportStore.value).toEqual(previousTransport);
    });

    it('imports the equivalent MIDI clip without canonical audio source seconds from a JSON file', async () => {
        const project = makeProject();
        const clip = project.arrangement.tracks[0]?.clips[0];
        if (!clip) {
            throw new Error('Expected the project fixture to contain its first audio clip');
        }
        clip.type = 'midi';
        expect(clip).not.toHaveProperty('audioOffsetSeconds');
        const file = new File([JSON.stringify(project)], 'song.sourdaw', { type: 'application/json' });
        const serialized: unknown = JSON.parse(await file.text());

        await expect(applyImportedProjectData({ data: serialized })).resolves.toBe(true);

        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(resetAudioGraph).toHaveBeenCalledOnce();
        expect(crdtAuthority.value).toBe('Round Trip');
        expect(trackStore.value?.tracks[0]?.clips[0]).toMatchObject({ id: 'clip-a', type: 'midi' });
        expect(trackStore.value?.tracks[0]?.clips[0]).not.toHaveProperty('audioOffsetSeconds');
    });

    it('rejects malformed hydration data without resetting the live project', async () => {
        const malformedMidi = makeProject();
        Reflect.set(malformedMidi.midi.notesByClipId, 'clip-midi', null);
        const malformedExpression = makeProject();
        Reflect.set(malformedExpression.midi.notesByClipId['clip-midi']![0]!, 'expression', {
            pressure: { offsetBeats: 0.5, value: 90 },
        });
        const malformedMeta = makeProject();
        Reflect.deleteProperty(malformedMeta.meta, 'name');
        const malformedDevice = makeProject();
        Reflect.set(malformedDevice.arrangement.tracks[0]!.devices, 0, { id: 'device-without-runtime-contract' });
        const malformedAutomation = makeProject();
        Reflect.set(malformedAutomation.automation.lanes, 0, { points: [] });

        for (const malformed of [
            malformedMidi,
            malformedExpression,
            malformedMeta,
            malformedDevice,
            malformedAutomation,
        ]) {
            trackStore.set({ tracks: [], selectedTrackId: null });
            vi.mocked(resetModuleStoresToDefault).mockClear();
            prepareCachedAudioBuffersFromIdb.mockClear();

            await expect(applyImportedProjectData({ data: malformed })).resolves.toBe(false);

            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
            expect(trackStore.value).toEqual({ tracks: [], selectedTrackId: null });
        }
    });

    it('rejects embedded PCM that the audio owner cannot prepare', async () => {
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['malformed'] },
        };
        importCachedAudioBuffers.mockResolvedValueOnce(null);

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(false);

        expect(prepareCachedAudioBuffersFromIdb).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
    });

    it('imports embedded audio before restoring referenced buffers from IDB', async () => {
        const project = makeProject();
        project.audioBuffers = {
            'buf-1': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
        };

        await applyImportedProjectData({ data: project });

        const importInput = importCachedAudioBuffers.mock.calls[0]?.[0];
        expect(importInput).toMatchObject({
            audioContext,
            buffers: project.audioBuffers,
            cacheIds: ['buf-frozen', 'buf-1', 'buf-2', 'buf-alt'],
        });
        expect(importInput?.shouldContinue?.()).toBe(true);
        expect(importCachedAudioBuffers.mock.invocationCallOrder[0]).toBeLessThan(
            prepareCachedAudioBuffersFromIdb.mock.invocationCallOrder[0]!
        );
    });

    it('preserves saved arrangements from native project files', async () => {
        const project = makeProject();
        const first = structuredClone(defaultArrangementStoreState.arrangements[0]!);
        const second = structuredClone(first);
        first.id = 'verse';
        first.name = 'Verse';
        second.id = 'chorus';
        second.name = 'Chorus';
        second.tracks.tracks = [baseTrack('inactive-track', [audioClip('inactive-clip', 'inactive-buffer')])];
        project.arrangements = [first, second];
        project.activeArrangementId = second.id;

        await applyImportedProjectData({ data: project });

        expect(arrangementStore.value?.arrangements.map(({ id, name }) => ({ id, name }))).toEqual([
            { id: 'verse', name: 'Verse' },
            { id: 'chorus', name: 'Chorus' },
        ]);
        expect(arrangementStore.value?.activeArrangementId).toBe('chorus');
        expect(prepareCachedAudioBuffersFromIdb.mock.calls[0]?.[0]?.bufferIds).toEqual(['inactive-buffer']);
    });

    it('normalizes sparse version-1 tracks and preserves sparse arrangement records', async () => {
        const project = makeProject();
        const sparseTrack = {
            id: 'sparse-track',
            name: 'Sparse Track',
            kind: 'midi',
            showVariationLanes: true,
            clips: [
                {
                    id: 'sparse-midi-clip',
                    trackId: 'sparse-track',
                    name: 'Sparse MIDI',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'midi',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#fff',
                    locked: false,
                    muted: false,
                    notes: [{ id: 'sparse-note', pitch: 60, startBeat: 0, duration: 1, velocity: 100 }],
                },
            ],
        };
        Reflect.set(project.arrangement, 'tracks', [sparseTrack]);
        project.arrangements = [{ id: 'ideas', name: 'Ideas' }];
        project.activeArrangementId = 'ideas';

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(true);

        expect(trackStore.value?.tracks[0]).toMatchObject({
            id: 'sparse-track',
            alternatives: [{ id: 'sparse-track-alt-default', name: 'Alternative 1', clips: [] }],
            freezeState: { status: 'unfrozen' },
            showVariationLanes: true,
        });
        expect(arrangementStore.value?.arrangements[0]?.midi.notesByClipId['sparse-midi-clip']).toEqual([
            {
                id: 'sparse-note',
                pitch: 60,
                startBeat: 0,
                duration: 1,
                velocity: 100,
                probability: 100,
            },
        ]);
        expect(arrangementStore.value?.arrangements.map(({ id, name }) => ({ id, name }))).toEqual([
            { id: 'ideas', name: 'Ideas' },
        ]);
        const explicitMinimumProject = makeProject();
        explicitMinimumProject.arrangements = [{ id: 'ideas', name: 'Ideas' }];
        explicitMinimumProject.activeArrangementId = 'ideas';
        Reflect.set(explicitMinimumProject.arrangement, 'tracks', [
            {
                ...sparseTrack,
                clips: sparseTrack.clips.map((clip) => ({
                    ...clip,
                    notes: [{ ...clip.notes[0], slide: 0 }],
                })),
            },
        ]);
        await expect(applyImportedProjectData({ data: explicitMinimumProject })).resolves.toBe(true);
        expect(arrangementStore.value?.arrangements[0]?.midi.notesByClipId['sparse-midi-clip']?.[0]?.slide).toBe(0);
    });

    it('normalizes missing version-1 automation fields before strict validation', async () => {
        const project = makeProject();
        project.version = 1;
        Reflect.set(project, 'automation', {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'track-audio',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [{ beat: 0, value: 0.5, curve: 'linear' }],
                },
            ],
        });

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(true);

        const hydratedArrangement = arrangementStore.value?.arrangements[0];
        if (!hydratedArrangement) {
            throw new Error('expected a hydrated arrangement');
        }
        expect(hydratedArrangement.automation.lanes[0]).toMatchObject({
            points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
            objects: [],
            visible: true,
            enabled: true,
            collapsed: false,
            minValue: 0,
            maxValue: 1,
        });
    });

    it('loads a project written before virginTerritory was removed, and drops the field', async () => {
        // A file saved by an older build: the automation lane still carries the
        // retired `virginTerritory` flag. Removing the field made it an
        // unknown extra key rather than a required one, so the strict validator
        // must ignore it instead of rejecting the file — and it must not survive
        // into the hydrated store, or a re-save would write it back out.
        const project = makeProject();
        project.version = 1;
        Reflect.set(project, 'automation', {
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 'track-audio',
                    parameterId: 'gain',
                    parameterName: 'Gain',
                    points: [{ beat: 0, value: 0.5, curve: 'linear', tension: 0 }],
                    objects: [],
                    visible: true,
                    enabled: true,
                    collapsed: false,
                    virginTerritory: true,
                    minValue: 0,
                    maxValue: 1,
                },
            ],
        });

        await expect(applyImportedProjectData({ data: project })).resolves.toBe(true);

        const hydratedLane = arrangementStore.value?.arrangements[0]?.automation.lanes[0];
        expect(hydratedLane).toMatchObject({ id: 'lane-1', enabled: true, minValue: 0, maxValue: 1 });
        expect(hydratedLane).not.toHaveProperty('virginTerritory');
    });

    it('migrates the original version-1 root shape without losing owned state', async () => {
        const canonical = makeProject();
        const legacy = {
            version: 1,
            name: 'Legacy Song',
            createdAt: 10,
            updatedAt: 20,
            tracks: { tracks: canonical.arrangement.tracks, selectedTrackId: 'track-audio' },
            transport: canonical.transport,
            automation: canonical.automation,
            midi: canonical.midi,
            tempoMap: { changes: [{ id: 'tempo-1', beat: 0, tempo: 137, curve: 'linear' }] },
            timeSignatureMap: {
                changes: [{ id: 'meter-1', beat: 0, numerator: 3, denominator: 4 }],
            },
            markers: { markers: [{ id: 'marker-1', beat: 2, name: 'Verse', color: '#fff' }], sections: [] },
            takeLanes: { lanes: [] },
            sidechainRoutes: [
                {
                    id: 'route-1',
                    sourceTrackId: 'track-audio',
                    targetTrackId: 'track-bus',
                    targetDeviceId: 'compressor-1',
                    targetParameterId: 'threshold',
                    gain: 1,
                },
            ],
        };

        await expect(applyImportedProjectData({ data: legacy })).resolves.toBe(true);

        expect(arrangementStore.value?.activeArrangementId).toBe('legacy-arrangement');
        expect(trackStore.value?.selectedTrackId).toBe('track-audio');
        expect(arrangementStore.value?.arrangements[0]?.tempoMap?.changes).toEqual(legacy.tempoMap.changes);
        expect(arrangementStore.value?.arrangements[0]?.timeSignatureMap?.changes).toEqual(
            legacy.timeSignatureMap.changes
        );
        expect(setSidechainRoutes).toHaveBeenCalledWith(legacy.sidechainRoutes);
    });

    it('keeps embedded audio buffers when normalizing the original version-1 root shape', async () => {
        const legacy = makeOriginalVersion1RootProject();
        legacy.audioBuffers = { 'buf-1': legacyEmbeddedPcm };

        const normalized = normalizeLegacyProjectData(legacy);

        expect(normalized).toMatchObject({ audioBuffers: { 'buf-1': legacyEmbeddedPcm } });
        await expect(applyImportedProjectData({ data: normalized })).resolves.toBe(true);
    });

    it('imports the embedded audio buffers of the original version-1 root shape', async () => {
        const legacy = makeOriginalVersion1RootProject();
        legacy.audioBuffers = { 'buf-1': legacyEmbeddedPcm };

        await expect(applyImportedProjectData({ data: legacy })).resolves.toBe(true);

        expect(importCachedAudioBuffers).toHaveBeenCalledWith(
            expect.objectContaining({ buffers: { 'buf-1': legacyEmbeddedPcm } })
        );
    });

    it('does not add audioBuffers when normalizing the original version-1 root shape without embedded audio', () => {
        const legacy = makeOriginalVersion1RootProject();

        const normalized = normalizeLegacyProjectData(legacy);

        if (typeof normalized !== 'object' || normalized === null) {
            throw new Error('Expected normalizeLegacyProjectData to return the legacy project');
        }
        expect(Object.hasOwn(normalized, 'audioBuffers')).toBe(false);
    });

    it('preserves saved arrangements already present on the legacy root shape', async () => {
        const canonical = makeProject();
        const legacyTracks = { tracks: canonical.arrangement.tracks, selectedTrackId: 'track-audio' };
        const legacy = {
            version: 1,
            name: 'Legacy Arrangements',
            createdAt: 10,
            updatedAt: 20,
            tracks: legacyTracks,
            transport: canonical.transport,
            arrangements: [
                { id: 'verse', name: 'Verse', tracks: legacyTracks },
                { id: 'chorus', name: 'Chorus', tracks: legacyTracks },
            ],
            activeArrangementId: 'chorus',
        };

        await expect(applyImportedProjectData({ data: legacy })).resolves.toBe(true);

        expect(arrangementStore.value?.arrangements.map(({ id }) => id)).toEqual(['verse', 'chorus']);
        expect(arrangementStore.value?.activeArrangementId).toBe('chorus');
    });

    // A take closed into the open project after its last save; its save fails.
    describe('when a take the open project has not saved closed before the import', () => {
        const takeDiscardedNotice = 'Recording discarded — the take could not be saved to the project you are leaving.';

        beforeEach(() => {
            unsavedClosedTakes.acknowledgeAll();
            takesSettled.value += 1;
            vi.mocked(saveProject).mockReset();
            vi.mocked(saveProject).mockResolvedValue(false);
        });

        it('saves the outgoing project for it, and reports the take lost when that save fails', async () => {
            await expect(applyImportedProjectData({ data: makeProject() })).resolves.toBe(true);

            expect(saveProject).toHaveBeenCalledOnce();
            expect(notifyUser).toHaveBeenCalledWith(takeDiscardedNotice, 'warning');
        });

        // Don't Save: the user chose to drop the outgoing project, so saving it
        // would persist every edit they dropped, and the loss is what they asked for.
        it("neither saves the outgoing project nor reports the take after the user chose Don't Save", async () => {
            await expect(applyImportedProjectData({ data: makeProject(), outgoingProject: 'discard' })).resolves.toBe(
                true
            );

            expect(saveProject).not.toHaveBeenCalled();
            expect(notifyUser).not.toHaveBeenCalledWith(takeDiscardedNotice, 'warning');
        });
    });
});
