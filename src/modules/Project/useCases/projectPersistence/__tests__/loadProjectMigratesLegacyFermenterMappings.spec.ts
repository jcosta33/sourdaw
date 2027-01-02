/**
 * `loadProject` runs `migrateModuleStoresAfterProjection()` inside its hydration
 * batch. This spec observes the production wiring directly:
 * `migrateModuleStoresAfterProjection` and `registerProjectLifecycle` stay
 * unmocked, while `projectCrdtToStores` seeds the projected tracks and legacy
 * MIDI Learn mappings into the real stores before the migration executes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    getCrdtDoc: vi.fn((): { chordTrack?: unknown; tracks: { tracks: never[] } } => ({
        chordTrack: undefined,
        tracks: { tracks: [] },
    })),
    loadCrdtProject: vi.fn(() => Promise.resolve(true)),
    persistCrdtProject: vi.fn(() => Promise.resolve()),
    projectCrdtToStores: vi.fn(),
    captureDurableDocumentWitness: vi.fn(() => ''),
    createCrdtProject: vi.fn(() => Promise.resolve()),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: vi.fn(), publish: vi.fn() })),
    resetModuleStores: vi.fn(),
    readLegacyChordTrackMigration: vi.fn(() => undefined),
    stopActiveAutoSave: vi.fn(),
    setAutoSaveHandle: vi.fn(),
    verifyAudioBufferReferences: vi.fn(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    stopTrackInputMonitoring: vi.fn(),
    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    projectsToDifferentNativeBank: vi.fn(() => false),
    nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    discardDecodedAudioFile: vi.fn(),
    cancelPendingAudioBufferImport: vi.fn(),
    getAudioContext: vi.fn(() => ({ sampleRate: 44_100 })),
    prepareCachedAudioBuffersFromIdb: mocks.prepareCachedAudioBuffersFromIdb,
    addMidiFxToStrip: vi.fn(),
    analyzePitchForClip: vi.fn(),
    applyRuntimeGraphDelta: vi.fn(),
    AudioEngineToken: {},
    cacheAudioBuffer: vi.fn(),
    clearReportedLatency: vi.fn(),
    createRuntimeGraphTopologyFingerprint: vi.fn(),
    decodeAudioFile: vi.fn(),
    ensureBusStrip: vi.fn(),
    garbageCollectCachedAudioBuffersByAge: vi.fn(),
    garbageCollectCachedAudioBuffersBySize: vi.fn(),
    garbageCollectFreezeAudioBuffers: vi.fn(),
    getCachedAudioBuffer: vi.fn(),
    getCompensationDelay: vi.fn(),
    getDeviceChainTailSeconds: vi.fn(),
    getEngineState: vi.fn(),
    getRuntimeGraphRevision: vi.fn(),
    getTrackStrip: vi.fn(),
    initializeTrackStripFromSnapshot: vi.fn(),
    matchesRuntimeDeviceChainTopology: vi.fn(),
    removeBusStrip: vi.fn(),
    removeMidiFxFromStrip: vi.fn(),
    removeSend: vi.fn(),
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
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    commandSourcePublicationMatches: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').commandSourcePublicationMatches
    >(() => false),
    stageCommandSourcePublication: vi.fn<
        typeof import('#/modules/CrdtDocument/useCases').stageCommandSourcePublication
    >(() => () => undefined),
    hasForeignPendingProjectWrites: vi.fn(() => false),
    captureDurableDocumentWitness: mocks.captureDurableDocumentWitness,
    captureProjectMutationAuthorization: vi.fn<() => () => boolean>(() => () => false),
    captureProjectRevision: vi.fn(),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => 'document-identity'),
    readOwnedProjectPublications: vi.fn(() => []),
    createCrdtDoc: vi.fn(),
    createCrdtProject: mocks.createCrdtProject,
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: mocks.getCrdtDoc,
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    loadCrdtProject: mocks.loadCrdtProject,
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: mocks.persistCrdtProject,
    beginBranchSession: vi.fn(),
    projectCrdtToStores: mocks.projectCrdtToStores,
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: mocks.startCrdtAutoSave,
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('#/modules/MIDI/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/MIDI/useCases')>()),
    appendMidiNotes: vi.fn(),
    arpeggiate: vi.fn(),
    canPrepareMidiClipGlueState: vi.fn(),
    downloadMidiFile: vi.fn(),
    duplicateClipNotes: vi.fn(),
    duplicateMidiClipData: vi.fn(),
    getMidiInputTrack: vi.fn(),
    getMidiInputTrackOwnerId: vi.fn(),
    getMidiInputTrackRevision: vi.fn(),
    getMidiStoreState: vi.fn(),
    hasActiveStepRecordingDependency: vi.fn(),
    mergeImportedMidiClipNotes: vi.fn(),
    migrateAbsoluteMidiNotes: vi.fn(),
    midiClipGlueStateMatches: vi.fn(),
    midiClipSplitStateMatches: vi.fn(),
    prepareMidiClipFanOutState: vi.fn(),
    prepareMidiClipGlueState: vi.fn(),
    prepareMidiClipSplit: vi.fn(),
    projectMidiNotesByClipIdThroughRestores: vi.fn(() => ({})),
    readLegacyChordTrackMigration: mocks.readLegacyChordTrackMigration,
    readMidiFile: vi.fn(),
    removeMidiClipData: vi.fn(),
    restoreMidiClipData: vi.fn(),
    restoreMidiClipGlueState: vi.fn(),
    restoreMidiClipNotes: vi.fn(),
    restoreMidiClipSplitState: vi.fn(),
    serializeMidiStateForClips: vi.fn(),
    setMidiInputTrack: vi.fn(),
    setNotesForClip: vi.fn(),
    splitMidiNotesAtBeat: vi.fn(),
}));
vi.mock('../helpers/resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: mocks.resetModuleStores }));
vi.mock('../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: mocks.stopActiveAutoSave }));
vi.mock('../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: mocks.setAutoSaveHandle }));
vi.mock('../helpers/verifyAudioBufferReferences', () => ({
    verifyAudioBufferReferences: mocks.verifyAudioBufferReferences,
}));

import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { defaultTrackState, trackStore, type Track } from '#/modules/Arrangement/stores';
import { createTrack } from '#/modules/Arrangement/useCases';
import { midiLearnStore, sanitizeMidiLearnState } from '#/modules/ControlSurface/stores';
import { setMidiLearnDependencies } from '#/modules/ControlSurface/useCases';
import { findFermenterDevice } from '#/modules/Fermenter/useCases';

import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { loadProject } from '../loadProject';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';

const PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';

function fermenterTrack(trackId: string, deviceId: string): Track {
    return {
        ...createTrack({ id: trackId, name: trackId, kind: 'midi' }),
        devices: [{ id: deviceId, name: deviceId, type: 'fermenter', bypassed: false, parameterValues: {} }],
    };
}

describe('loadProject runs post-projection legacy Fermenter MIDI learn migration', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        registerProjectLifecycle();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        setMidiLearnDependencies({
            setTrackGainArrangement: vi.fn(),
            setTrackPanArrangement: vi.fn(),
            setDeviceParameter: vi.fn(),
            setFermenterMappedParam: vi.fn(),
            findFermenterDevice,
            recordAutomationValue: vi.fn(),
            getTransportIsPlaying: () => false,
            getTransportPlayheadPosition: () => 0,
            getAllTracks: () => trackStore.value?.tracks ?? [],
            resolveDeviceParameterRange: () => null,
            resolveFermenterParameterRange: () => null,
        });
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: undefined,
            loading: true,
            initialized: false,
        });
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.getCrdtDoc.mockReturnValue({ chordTrack: undefined, tracks: { tracks: [] } });
    });

    afterEach(() => {
        midiLearnStore.set(sanitizeMidiLearnState(undefined));
        trackStore.set(defaultTrackState);
    });

    it('binds legacy fermenterGlobalParam mappings lacking deviceId to the first Fermenter on load', async () => {
        mocks.projectCrdtToStores.mockImplementation(() => {
            const current = projectStore.value ?? defaultProjectStoreState;
            projectStore.set({ ...current, projectId: PROJECT_ID });
            trackStore.set({
                ...defaultTrackState,
                tracks: [fermenterTrack('track-1', 'ferm1'), fermenterTrack('track-2', 'ferm2')],
            });
            midiLearnStore.set({
                ...sanitizeMidiLearnState(undefined),
                mappings: [
                    {
                        id: 'legacy-map',
                        channel: 0,
                        cc: 10,
                        targetType: 'fermenterGlobalParam',
                        paramId: 'oscLevel',
                        minValue: 0,
                        maxValue: 1,
                    },
                ],
            });
        });

        await expect(loadProject()).resolves.toBe(true);

        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({
                id: 'legacy-map',
                targetType: 'fermenterGlobalParam',
                deviceId: 'ferm1',
                paramId: 'oscLevel',
            }),
        ]);
    });

    it('leaves already-bound fermenterGlobalParam mappings untouched on load', async () => {
        mocks.projectCrdtToStores.mockImplementation(() => {
            const current = projectStore.value ?? defaultProjectStoreState;
            projectStore.set({ ...current, projectId: PROJECT_ID });
            trackStore.set({
                ...defaultTrackState,
                tracks: [fermenterTrack('track-1', 'ferm1'), fermenterTrack('track-2', 'ferm2')],
            });
            midiLearnStore.set({
                ...sanitizeMidiLearnState(undefined),
                mappings: [
                    {
                        id: 'bound-map',
                        channel: 0,
                        cc: 11,
                        targetType: 'fermenterGlobalParam',
                        deviceId: 'ferm2',
                        paramId: 'oscLevel',
                        minValue: 0,
                        maxValue: 1,
                    },
                ],
            });
        });

        await expect(loadProject()).resolves.toBe(true);

        expect(midiLearnStore.value?.mappings).toEqual([
            expect.objectContaining({
                id: 'bound-map',
                targetType: 'fermenterGlobalParam',
                deviceId: 'ferm2',
                paramId: 'oscLevel',
            }),
        ]);
    });
});
