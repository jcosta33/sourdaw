import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { installFakeIndexedDb } from '../../../../__tests__/fakeIndexedDb';
import { createDefaultProductionBrief } from '../../../../models/ProductionBrief';
import { CURRENT_PROJECT_VERSION, type ProjectData } from '../../../../models/ProjectData';
import { getRecentProjects, recentProjectsStorage } from '../../../recentProjects/helpers';
import { loadRecentProject } from '../../../recentProjects/loadRecentProject';
import { unsavedClosedTakes } from '../../helpers/unsavedClosedTakes';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { saveProject } from '../saveProject';

import type { ProjectStoreState } from '../../../../stores/projectStore';

// save -> list -> load round-trip. saveProject is the producer the recent list
// depends on: it must write a flat-JSON ProjectData snapshot under the recent
// entry's key so loadRecentProject can reopen it. Real project storage (the
// IndexedDB double — since ADR 0013 the snapshot lives only there), real
// addToRecentProjects/getRecentProjects, real loadRecentProject read path —
// only CRDT persist, the serializer, the audio side effects, and store
// hydration are stubbed.

const CREATED_AT = 1700000000000;
const PROJECT_NAME = 'Round Trip Song';
const RECENT_KEY = `sourdaw:project:${CREATED_AT}`;

const documentIdentity = vi.hoisted(() => ({ epoch: 0 }));

const mocks = vi.hoisted(() => ({
    projectStoreValue: { value: null as ProjectStoreState | null },
    projectStoreSet: vi.fn<(value: ProjectStoreState) => void>(),
    persistCrdtProject: vi.fn<() => Promise<void>>(),
    captureProjectRevision: vi.fn<() => string>(),
    buildProjectData: vi.fn(),
    ensureCachedAudioBuffersDurable: vi.fn(() =>
        Promise.resolve({ status: 'durable' as const, isCurrent: () => true, release: vi.fn() })
    ),
    /** How many take commits have settled, as the Transport counts them. */
    takes: { settled: 0 },
    notifyUser: vi.fn<(message: string, level?: 'info' | 'success' | 'warning' | 'error') => void>(),
}));

vi.mock('../../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: (value: ProjectStoreState) => {
            mocks.projectStoreValue.value = value;
            mocks.projectStoreSet(value);
        },
    },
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
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => `document-identity-${documentIdentity.epoch}`),
    readOwnedProjectPublications: vi.fn(() => []),
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRevision: mocks.captureProjectRevision,
    compactProject: vi.fn().mockResolvedValue(undefined),
    persistCrdtProject: mocks.persistCrdtProject,
    projectActionHistoryToStore: vi.fn(),
    resetCrdtProject: vi.fn((_name: string, onAuthorityReplaced?: () => void) => {
        documentIdentity.epoch += 1;
        onAuthorityReplaced?.();
        return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
    }),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
    // Reached transitively through the load/save graph but never invoked by
    // these tests; enumerated so the mock still provides every export its graph
    // imports.
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    beginBranchSession: vi.fn(),
    createCrdtDoc: vi.fn(),
    endBranchSession: vi.fn(),
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(),
    removeCrdtDoc: vi.fn(),
    replaceCrdtDocInLineage: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    setupProjectionBridge: vi.fn(),
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: vi.fn() }));
vi.mock('../../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: vi.fn() }));

vi.mock('../buildPreparedProjectSaveData', () => ({
    buildPreparedProjectSaveData: async () => {
        const project = mocks.projectStoreValue.value;
        if (project) {
            mocks.projectStoreSet({ ...project, updatedAt: Date.now(), dirty: true });
        }
        const settledTakesAtSnapshot = mocks.takes.settled;
        const built = await mocks.buildProjectData();
        if (!built) {
            throw new Error('Project snapshot could not be built');
        }
        return { built, settledTakesAtSnapshot };
    },
}));

// loadRecentProject side effects — none touch the round-trip storage path.
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    defaultTransportState: { masterGain: 75, isPlaying: false },
    isTransportIdle: () => true,
    stopPlayback: vi.fn(),
    ensureTrackStrips: vi.fn(),
    countSettledTakes: () => mocks.takes.settled,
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
        captureLiveClapAuxReturnRemoval: vi.fn(() => null),
        clearParkedNativeClapAuxReturn: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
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
        exportCachedAudioBuffers: vi.fn(() => {
            throw new Error('Unexpected exportCachedAudioBuffers in this fixture');
        }),
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        forgetProjectLatchedPedals: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        cancelPendingAudioBufferImport: vi.fn(),
        clearRuntimeCachedAudioBuffers: vi.fn(),
        resetAudioGraph: vi.fn(),
        getAudioContext: vi.fn(),
        importCachedAudioBuffers: vi.fn().mockResolvedValue({ persist: () => Promise.resolve(true), publish: () => 0 }),
        prepareCachedAudioBuffersFromIdb: vi.fn().mockResolvedValue({ cancel: () => undefined, publish: () => 0 }),
        restoreCachedAudioBuffersFromIdb: vi.fn().mockResolvedValue(undefined),
        applyNoteExpression: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        getCompensationDelay: vi.fn(),
        getMixLatencySeconds: vi.fn(),
        getDefaultBendRangeSemitones: vi.fn(),
        getFactoryDrumKitByIndex: vi.fn(),
        ensureCachedAudioBuffersDurable: mocks.ensureCachedAudioBuffersDurable,
        isDeviceCarriedByNativeSession: () => false,
        sendNativeLiveMidiChannel: () => Promise.resolve(true),
        releaseNativeLiveHolds: () => Promise.resolve(),
        discardNativeLiveHoldReleases: () => Promise.resolve(),
        sendNativeLiveMidiControl: () => Promise.resolve(true),
        sendNativeLiveMidiNote: () => Promise.resolve(true),
        // Reached transitively through the load/save graph but never invoked by
        // these tests; enumerated so the mock still provides every export its graph
        // imports.
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        createRuntimeGraphTopologyFingerprint: vi.fn(),
        decodeAudioFile: vi.fn(),
        discardDecodedAudioFile: vi.fn(),
        ensureBusStrip: vi.fn(),
        garbageCollectCachedAudioBuffersByAge: vi.fn(),
        garbageCollectCachedAudioBuffersBySize: vi.fn(),
        garbageCollectFreezeAudioBuffers: vi.fn(),
        getCachedAudioBuffer: vi.fn(),
        restoreUnpinnedAudioBuffersFromIdb: vi.fn(),
        holdAudioBufferForSession: vi.fn(),
        getDeviceChainTailSeconds: vi.fn(),
        getFrozenTrackPrintedLatency: vi.fn(() => 0),
        getEngineState: vi.fn(),
        getRuntimeGraphRevision: vi.fn(),
        getTrackStrip: vi.fn(),
        initializeTrackStripFromSnapshot: vi.fn(),
        matchesRuntimeDeviceChainTopology: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(),
        nativeLiveGraphSessionSplice: vi.fn(),
        projectsToDifferentNativeBank: vi.fn(),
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
        stopTrackInputMonitoring: vi.fn(),
        unwireSidechainRoute: vi.fn(),
        updateDeviceBypass: vi.fn(),
        updateDeviceParam: vi.fn(),
        updateMidiFxBypass: vi.fn(),
        updateMidiFxParam: vi.fn(),
        wireSidechainRoute: vi.fn(),
    };
});
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    isAppActionConflictError: vi.fn(() => false),
    commitUndoEntry: vi.fn(),
    createUndoEntry: vi.fn(),
    reconcileSessionUndoForProject: vi.fn(() => {
        throw new Error('Unexpected reconcileSessionUndoForProject in this fixture');
    }),
    commitRedoInverseCapture: vi.fn(),
    readUndoEntryForInverse: vi.fn<typeof import('#/modules/Command/useCases').readUndoEntryForInverse>(() => null),

    getExecutableAppActionEffect: vi.fn(() => null),
    executeAppActionBatch: vi.fn(async () => ({ status: 'committed' as const, actions: [] })),
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
    clearUndoHistory: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    syncActionReplayMetadata: vi.fn(),
}));
vi.mock('#/modules/AudioEngine/stores', () => ({
    engineRtDiagnosticsStore: { value: null, subscribe: () => () => {} },
    audioBufferCache: { restoreFromIdb: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('../../helpers/hydrateArrangementStoreFromProjectData', () => ({
    hydrateArrangementStoreFromProjectData: vi.fn(),
}));
vi.mock('../../helpers/hydrateModuleStoresFromProjectData', () => ({
    hydrateModuleStoresFromProjectData: vi.fn(),
}));
vi.mock('../../helpers/resetModuleStoresToDefault', () => ({
    resetModuleStoresToDefault: vi.fn(),
}));
vi.mock('../../helpers/verifyAudioBufferReferences', () => ({
    verifyAudioBufferReferences: vi.fn(),
}));
vi.mock('../../fileIO/exportProjectFile', () => ({
    exportProjectFile: vi.fn(() => Promise.resolve('written')),
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

function makeProjectState(): ProjectStoreState {
    return {
        name: PROJECT_NAME,
        createdAt: CREATED_AT,
        updatedAt: CREATED_AT,
        keyRoot: 0,
        scaleName: 'major',
        tuning: { name: '12-TET', frequencies: [] },
        panLawDb: -3,
        dirty: true,
        loading: false,
        initialized: true,
        productionBrief: createDefaultProductionBrief(CREATED_AT),
    };
}

// Clearing through a helper keeps the test body free of a literal-null
// assignment that would otherwise narrow the store value to `null`.
function clearLiveProject(): void {
    mocks.projectStoreValue.value = null;
}

function makeProjectData(): ProjectData {
    const project = mocks.projectStoreValue.value;
    const createdAt = project?.createdAt ?? CREATED_AT;
    return {
        version: CURRENT_PROJECT_VERSION,
        meta: {
            // Required by isHydratableProjectData; this fixture predates
            // that hardening.
            projectId: project?.projectId ?? 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
            name: PROJECT_NAME,
            createdAt,
            updatedAt: createdAt,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        transport: {
            tempo: 120,
            timeSignatureNumerator: 4,
            timeSignatureDenominator: 4,
            loopStart: 0,
            loopEnd: 4,
            isLooping: false,
            metronomeEnabled: false,
            metronomeVolume: 0.8,
            punchInEnabled: false,
            punchInBeat: 0,
            punchOutBeat: 4,
            countInEnabled: false,
            countInBars: 1,
            preRollEnabled: false,
            preRollBars: 0,
            masterGain: 1,
        },
        arrangement: { tracks: [] },
        automation: { lanes: [] },
        midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
        mixer: { master: { gain: 0.8, pan: 0 }, buses: [] },
        markers: [],
        history: { checkpoints: [] },
    };
}

describe('saveProject -> recent list -> loadRecentProject round-trip', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        documentIdentity.epoch = 0;
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        installFakeIndexedDb();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        window.localStorage.clear();
        recentProjectsStorage.clear();
        mocks.projectStoreValue.value = makeProjectState();
        mocks.persistCrdtProject.mockResolvedValue(undefined);
        mocks.captureProjectRevision.mockReturnValue('saved-revision');
        mocks.buildProjectData.mockImplementation(async () => ({
            data: makeProjectData(),
            missingBufferCount: 0,
            requiredAudioBufferIds: [],
            snapshotRevision: 'saved-revision',
        }));
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('a saved project appears in the recent list and reopens with its name', async () => {
        void saveProject();

        // The recent entry only lands after CRDT persistence settles.
        await vi.waitFor(() => {
            expect(getRecentProjects()).toHaveLength(1);
        });

        const entry = getRecentProjects()[0];
        if (!entry) {
            throw new Error('expected a recent project entry');
        }
        expect(entry.key).toBe(RECENT_KEY);

        // Clear the live project so a successful load is observable as a refill.
        clearLiveProject();

        const ok = await loadRecentProject(entry.key);

        expect(ok).toBe('committed');
        expect(mocks.projectStoreValue.value).not.toBeNull();
        expect(mocks.projectStoreValue.value?.name).toBe(PROJECT_NAME);
    });

    // A take that a Save (or the autosave) already kept is not owed again, so
    // opening a recent project does not save the outgoing one a second time.
    // Every save builds exactly one snapshot, so the snapshot builds count the saves.
    it('does not save the outgoing project again for a take that a save kept before the load', async () => {
        mocks.takes.settled += 1;
        await expect(saveProject()).resolves.toBe(true);
        expect(mocks.buildProjectData).toHaveBeenCalledOnce();

        await expect(loadRecentProject(RECENT_KEY)).resolves.toBe('committed');

        expect(mocks.buildProjectData).toHaveBeenCalledOnce();
    });

    // The count is read with the save's snapshot, so a take that lands while the
    // save writes is not in what it wrote and is saved by the load's replacement.
    it('saves the outgoing project again for a take that landed while the earlier save was writing', async () => {
        mocks.ensureCachedAudioBuffersDurable.mockImplementationOnce(() => {
            mocks.takes.settled += 1;
            return Promise.resolve({ status: 'durable' as const, isCurrent: () => true, release: vi.fn() });
        });
        await expect(saveProject()).resolves.toBe(true);
        expect(mocks.buildProjectData).toHaveBeenCalledOnce();

        await expect(loadRecentProject(RECENT_KEY)).resolves.toBe('committed');

        expect(mocks.buildProjectData).toHaveBeenCalledTimes(2);
    });

    // The save reads the count before it writes, so a write that fails has kept
    // nothing: the take is still owed, and only a save that completes pays it.
    it('keeps a settled take owed when the save that read it fails, and clears it once a save completes', async () => {
        mocks.takes.settled += 1;
        // The first persist is the one-time project identity migration; the second is
        // the save's own durable write.
        mocks.persistCrdtProject
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('durable write failed'));

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.persistCrdtProject).toHaveBeenCalledTimes(2);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
        expect(unsavedClosedTakes.hasUnsaved()).toBe(true);

        await expect(saveProject()).resolves.toBe(true);
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);
    });

    it('refuses to overwrite a named snapshot key owned by a different projectId (#8460)', async () => {
        const createdAt = CREATED_AT + 1;
        const recentKey = `sourdaw:project:${createdAt}`;
        const savedProjectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const collidingProjectId = 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb';
        mocks.projectStoreValue.value = {
            ...makeProjectState(),
            createdAt,
            projectId: savedProjectId,
        };
        await expect(saveProject()).resolves.toBe(true);
        expect(getRecentProjects()[0]?.projectId).toBe(savedProjectId);

        mocks.projectStoreValue.value = {
            ...makeProjectState(),
            createdAt,
            name: 'Blank Boot Collision',
            projectId: collidingProjectId,
        };

        await expect(saveProject()).resolves.toBe(false);
        expect(mocks.buildProjectData).toHaveBeenCalledOnce();

        const entry = getRecentProjects()[0];
        expect(entry?.projectId).toBe(savedProjectId);
        expect(entry?.name).toBe(PROJECT_NAME);
        clearLiveProject();
        await expect(loadRecentProject(recentKey)).resolves.toBe('committed');
        const reopened = mocks.projectStoreValue.value;
        expect(reopened).not.toBeNull();
        expect(reopened.projectId).toBe(savedProjectId);
        expect(reopened.name).toBe(PROJECT_NAME);
    });

    it('refuses to overwrite a named IndexedDB snapshot owned by a different projectId even without a Recent entry (#8460)', async () => {
        const createdAt = CREATED_AT + 2;
        const recentKey = `sourdaw:project:${createdAt}`;
        const savedProjectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
        const collidingProjectId = 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb';
        mocks.projectStoreValue.value = {
            ...makeProjectState(),
            createdAt,
            projectId: savedProjectId,
        };
        await expect(saveProject()).resolves.toBe(true);
        recentProjectsStorage.clear();

        mocks.projectStoreValue.value = {
            ...makeProjectState(),
            createdAt,
            name: 'Blank Boot Collision',
            projectId: collidingProjectId,
        };

        await expect(saveProject()).resolves.toBe(false);

        clearLiveProject();
        await expect(loadRecentProject(recentKey)).resolves.toBe('committed');
        const reopened = mocks.projectStoreValue.value;
        expect(reopened.projectId).toBe(savedProjectId);
        expect(reopened.name).toBe(PROJECT_NAME);
    });
});
