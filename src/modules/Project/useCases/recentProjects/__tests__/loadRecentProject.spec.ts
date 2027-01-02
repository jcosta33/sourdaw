import { beforeEach, describe, expect, it, vi } from 'vitest';

import { defaultTrackState, trackStore } from '#/modules/Arrangement/stores';
import {
    getAudioContext,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import {
    compactProject,
    prepareExternalProjectDocument,
    resetCrdtProject,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { tempoProjectRevisionStore } from '#/modules/Transport/stores';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { createProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { readNamedProjectJson } from '../../../repositories/project/readNamedProjectJson';
import { readRecentProjectBranches } from '../../../repositories/project/readRecentProjectBranches';
import { writeProjectJson } from '../../../repositories/project/writeProjectJson';
import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { hydrateArrangementStoreFromProjectData } from '../../projectPersistence/helpers/hydrateArrangementStoreFromProjectData';
import { hydrateModuleStoresFromProjectData } from '../../projectPersistence/helpers/hydrateModuleStoresFromProjectData';
import { resetModuleStoresToDefault } from '../../projectPersistence/helpers/resetModuleStoresToDefault';
import { runProjectLoadTransaction } from '../../projectPersistence/helpers/runProjectLoadTransaction';
import { unsavedClosedTakes } from '../../projectPersistence/helpers/unsavedClosedTakes';
import { loadProject } from '../../projectPersistence/loadProject';
import { prepareProjectDirectoryRead } from '../../projectPersistence/projectDirectoryRead';
import { setProjectIdentityTransitionDependencies } from '../../projectPersistence/projectIdentityTransitionDependencies';
import { initProjectDirtyTracking } from '../../projectPersistence/saveProject/initProjectDirtyTracking';
import { saveProject } from '../../projectPersistence/saveProject/saveProject';
import { loadRecentProject } from '../loadRecentProject';

const documentIdentity = vi.hoisted(() => ({ epoch: 0 }));

const { audioContext } = vi.hoisted(() => ({
    audioContext: { id: 'audio-context' },
}));

vi.mock('../../../repositories/project/readNamedProjectJson', () => ({
    readNamedProjectJson: vi.fn(),
}));

vi.mock('../../../repositories/project/readRecentProjectBranches', () => ({
    readRecentProjectBranches: vi.fn(),
}));

vi.mock('../../../repositories/project/writeProjectJson', () => ({
    writeProjectJson: vi.fn(),
}));

const directoryMocks = vi.hoisted(() => ({
    bindProjectDirectoryRoot: vi.fn(() => Promise.resolve()),
    clearLastProjectDirectoryBinding: vi.fn(() => Promise.resolve()),
    loadProjectDirectoryBinding: vi.fn<
        (key: string) => Promise<{ projectId: string; recentKey: string; root: FileSystemDirectoryHandle } | null>
    >(() => Promise.resolve(null)),
    prepareProjectDirectoryRead: vi.fn(),
    loadProject: vi.fn(),
}));

vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        bindProjectDirectoryRoot: directoryMocks.bindProjectDirectoryRoot,
        clearLastProjectDirectoryBinding: directoryMocks.clearLastProjectDirectoryBinding,
        loadProjectDirectoryBinding: directoryMocks.loadProjectDirectoryBinding,
    },
}));
vi.mock('../../projectPersistence/projectDirectoryRead', () => ({
    prepareProjectDirectoryRead: directoryMocks.prepareProjectDirectoryRead,
}));
vi.mock('../../projectPersistence/loadProject', () => ({
    loadProject: directoryMocks.loadProject,
}));

// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../../projectPersistence/saveProject/saveProject', () => ({ saveProject: vi.fn() }));

/** How many take commits have settled, as the Transport counts them. */
const takes = vi.hoisted(() => ({ settled: 0 }));

vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    ensureTrackStrips: vi.fn(),
    isTransportIdle: () => true,
    stopPlayback: vi.fn(),
    countSettledTakes: () => takes.settled,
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
        rearmCommittedTrackInputMonitoring: vi.fn(async () => undefined),
        reconcileAutoInputMonitoring: vi.fn(),
        forgetProjectLatchedPedals: vi.fn(),
        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        cancelPendingAudioBufferImport: vi.fn(),
        resetAudioGraph: vi.fn(),
        getAudioContext: vi.fn(() => audioContext),
        importCachedAudioBuffers: vi.fn().mockResolvedValue({ persist: () => Promise.resolve(true), publish: () => 0 }),
        prepareCachedAudioBuffersFromIdb: vi.fn().mockResolvedValue({ cancel: () => undefined, publish: () => 0 }),
        applyNoteExpression: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        clearRuntimeCachedAudioBuffers: vi.fn(),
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
        // Reached transitively through the load graph but never invoked by these
        // tests; enumerated so the mock still provides every export its graph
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
    describeAppActionRefusal: vi.fn(),
    isAppActionAdmissionRefusal: vi.fn(),
    executeUserAppAction: vi.fn(),
    executeAppAction: vi.fn(),
    pushUndoEntry: vi.fn(),
    clearUndoHistory: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    executeAppActionBatch: vi.fn(),
    isAppActionCommittedError: vi.fn(() => false),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    syncActionReplayMetadata: vi.fn(),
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
    captureProjectMutationAuthorization: vi.fn(() => () => true),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    captureProjectIdentity: vi.fn<() => string>(() => `document-identity-${documentIdentity.epoch}`),
    readOwnedProjectPublications: vi.fn(() => []),
    compactProject: vi.fn().mockResolvedValue(undefined),
    persistCrdtProject: vi.fn().mockResolvedValue(undefined),
    prepareExternalProjectDocument: vi.fn(),
    resetCrdtProject: vi.fn((_name: string, onAuthorityReplaced?: () => void) => {
        documentIdentity.epoch += 1;
        onAuthorityReplaced?.();
        return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
    }),
    projectActionHistoryToStore: vi.fn(),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
    // Reached transitively through the load graph but never invoked by these
    // tests; enumerated so the mock still provides every export its graph
    // imports.
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    beginBranchSession: vi.fn(),
    captureProjectRevision: vi.fn(),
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
    subscribeToCrdtChanges: vi.fn(() => () => undefined),
    waitForCrdtDocumentTransition: vi.fn(),
}));
vi.mock('../../projectPersistence/helpers/autoSaveHandle', () => ({ setAutoSaveHandle: vi.fn() }));
vi.mock('../../projectPersistence/helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: vi.fn() }));
vi.mock('../../projectPersistence/helpers/hydrateModuleStoresFromProjectData', () => ({
    hydrateModuleStoresFromProjectData: vi.fn(),
}));
vi.mock('../../projectPersistence/helpers/hydrateArrangementStoreFromProjectData', () => ({
    hydrateArrangementStoreFromProjectData: vi.fn(),
}));
vi.mock('../../projectPersistence/helpers/resetModuleStoresToDefault', () => ({
    resetModuleStoresToDefault: vi.fn(),
}));
vi.mock('../../projectPersistence/helpers/verifyAudioBufferReferences', () => ({
    verifyAudioBufferReferences: vi.fn(),
}));
vi.mock('#/infra/logger/appLogger', () => ({
    logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

const validProjectData = {
    version: CURRENT_PROJECT_VERSION,
    meta: {
        // The validator requires a canonical project id; this fixture
        // predates that hardening and failed isHydratableProjectData
        // without it.
        projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        name: 'Large Project',
        createdAt: 1,
        updatedAt: 2,
        keyRoot: 0,
        scaleName: 'major',
        tuning: { name: '12-TET', frequencies: [] },
    },
    arrangement: { tracks: [] },
    audioBuffers: {
        'embedded-buffer': { sampleRate: 48_000, numberOfChannels: 1, channelData: ['encoded'] },
    },
};
const validProject = JSON.stringify(validProjectData);

describe('loadRecentProject', () => {
    beforeEach(() => {
        documentIdentity.epoch = 0;
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        vi.mocked(stopPlayback).mockReset();
        vi.mocked(saveProject).mockReset();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
        vi.mocked(readNamedProjectJson).mockReset();
        vi.mocked(readRecentProjectBranches).mockReset().mockResolvedValue({ status: 'none' });
        vi.mocked(prepareExternalProjectDocument).mockReset();
        vi.mocked(writeProjectJson).mockClear();
        vi.mocked(notifyUser).mockClear();
        directoryMocks.bindProjectDirectoryRoot.mockReset().mockResolvedValue(undefined);
        directoryMocks.loadProjectDirectoryBinding.mockReset().mockResolvedValue(null);
        directoryMocks.prepareProjectDirectoryRead.mockReset();
        directoryMocks.loadProject.mockReset();
        vi.mocked(startCrdtAutoSave).mockClear();
        vi.mocked(ensureTrackStrips).mockClear();
        vi.mocked(resetAudioGraph).mockReset();
        vi.mocked(hydrateModuleStoresFromProjectData).mockClear();
        vi.mocked(hydrateArrangementStoreFromProjectData).mockClear();
        vi.mocked(resetModuleStoresToDefault).mockReset();
        vi.mocked(getAudioContext).mockClear();
        vi.mocked(importCachedAudioBuffers)
            .mockReset()
            .mockResolvedValue({ persist: () => Promise.resolve(true), publish: () => 0 });
        vi.mocked(prepareCachedAudioBuffersFromIdb)
            .mockReset()
            .mockResolvedValue({ cancel: () => undefined, publish: () => 0 });
    });

    it('reports the load and warns when the previous folder cannot be forgotten', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        directoryMocks.clearLastProjectDirectoryBinding.mockRejectedValueOnce(new Error('IndexedDB unavailable'));

        await expect(loadRecentProject('sourdaw:project:Large Project')).resolves.toBe('committed');

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project opened, but this browser could not update its startup folder.',
            'warning'
        );
    });

    it('loads a named project that resolves only from the IndexedDB fallback', async () => {
        // readNamedProjectJson is the async, IDB-aware read: localStorage was
        // empty (quota-dropped dual-write) and the value came back from IDB.
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);

        const ok = await loadRecentProject('sourdaw:project:Large Project');
        expect(ok).toBe('committed');
        expect(readNamedProjectJson).toHaveBeenCalledWith('sourdaw:project:Large Project');
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledTimes(1);
        const arrangementHydration = vi.mocked(hydrateArrangementStoreFromProjectData).mock.calls[0]?.[0];
        expect(arrangementHydration?.data.version).toBe(CURRENT_PROJECT_VERSION);
        expect(arrangementHydration?.preserveSavedArrangements).toBe(true);
        expect(writeProjectJson).toHaveBeenCalledWith(validProject);
        expect(getAudioContext).toHaveBeenCalledTimes(1);
        const restoreInput = vi.mocked(prepareCachedAudioBuffersFromIdb).mock.calls[0]?.[0];
        expect(restoreInput?.audioContext).toBe(audioContext);
        expect(restoreInput?.shouldContinue?.()).toBe(true);
        const importInput = vi.mocked(importCachedAudioBuffers).mock.calls[0]?.[0];
        expect(importInput).toMatchObject({
            audioContext,
            buffers: validProjectData.audioBuffers,
        });
        expect(importInput?.shouldContinue?.()).toBe(true);
    });

    it('does not replace project truth when discard authority is revoked while its JSON read is pending', async () => {
        let resolveRead: ((value: string) => void) | undefined;
        let authorityCurrent = true;
        vi.mocked(resetCrdtProject).mockClear();
        vi.mocked(hydrateModuleStoresFromProjectData).mockClear();
        vi.mocked(readNamedProjectJson).mockImplementation(
            () =>
                new Promise<string>((resolve) => {
                    resolveRead = resolve;
                })
        );

        const load = loadRecentProject('discarded-project', { shouldProceed: () => authorityCurrent });
        await vi.waitFor(() => expect(readNamedProjectJson).toHaveBeenCalledWith('discarded-project'));
        authorityCurrent = false;
        if (!resolveRead) {
            throw new Error('Recent project JSON read did not start');
        }
        resolveRead(validProject);

        await expect(load).resolves.toBe('aborted');
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
    });

    /** The take a recording stop commits into the project being replaced. */
    function closeATakeDuringTheStop(): void {
        vi.mocked(stopPlayback).mockImplementation(() => {
            takes.settled++;
            return Promise.resolve();
        });
        vi.mocked(saveProject).mockResolvedValue(true);
    }

    it('saves the outgoing project when a take closes during the stop of an ordinary load', async () => {
        closeATakeDuringTheStop();
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);

        await expect(loadRecentProject('ordinary-load')).resolves.toBe('committed');

        expect(saveProject).toHaveBeenCalledOnce();
    });

    it('does not save the outgoing project when a discard load stops a recording that closes a take', async () => {
        closeATakeDuringTheStop();
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);

        await expect(loadRecentProject('discard-load', { outgoingProject: 'discard' })).resolves.toBe('committed');

        expect(saveProject).not.toHaveBeenCalled();
    });

    /**
     * A user's Stop turns the transport idle at once and lands the take's commit
     * afterwards, so a commit can settle while this load is still reading the
     * project it will open. The lifecycle itself is exercised by the
     * real-recording integration spec.
     */
    function settleATakeDuringTheRead(): void {
        vi.mocked(saveProject).mockResolvedValue(true);
        vi.mocked(readNamedProjectJson).mockImplementation(() => {
            takes.settled++;
            return Promise.resolve(validProject);
        });
    }

    it('saves the outgoing project when a take commit settles while the project is being read', async () => {
        settleATakeDuringTheRead();

        await expect(loadRecentProject('stop-during-read')).resolves.toBe('committed');

        expect(saveProject).toHaveBeenCalledOnce();
    });

    it('does not save the outgoing project when a take settles during the read of a discard load', async () => {
        settleATakeDuringTheRead();

        await expect(loadRecentProject('discard-during-read', { outgoingProject: 'discard' })).resolves.toBe(
            'committed'
        );

        expect(saveProject).not.toHaveBeenCalled();
    });

    it('keeps the committed project live when post-commit embedded persistence fails', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        const persistEmbedded = vi.fn().mockResolvedValue(false);
        const publishEmbedded = vi.fn(() => 0);
        vi.mocked(importCachedAudioBuffers).mockResolvedValueOnce({
            persist: persistEmbedded,
            publish: publishEmbedded,
        });

        await expect(loadRecentProject('embedded-persist-failure')).resolves.toBe('committed');

        expect(persistEmbedded).toHaveBeenCalledOnce();
        expect(publishEmbedded).toHaveBeenCalledOnce();
        expect(publishEmbedded.mock.invocationCallOrder[0]).toBeLessThan(persistEmbedded.mock.invocationCallOrder[0]!);
        expect(resetAudioGraph).toHaveBeenCalledOnce();
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledOnce();
    });

    it('starts the committed project durability lifecycle', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);

        await expect(loadRecentProject('crdt-persist-failure')).resolves.toBe('committed');

        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('rejects a committed load for durability-sensitive recovery when CRDT compaction fails', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        vi.mocked(compactProject).mockRejectedValueOnce(new Error('snapshot persistence failed'));

        await expect(loadRecentProject('durability-required', { requireDurable: true })).resolves.toBe('failed');
    });

    it('returns failed for a requireDurable load superseded after authority switch before compaction', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        vi.mocked(compactProject).mockClear();
        let newerLoad: ReturnType<typeof runProjectLoadTransaction> | undefined;
        vi.mocked(writeProjectJson).mockImplementationOnce(async () => {
            newerLoad = runProjectLoadTransaction();
            await newerLoad.prepare();
        });

        try {
            await expect(loadRecentProject('superseded-after-switch', { requireDurable: true })).resolves.toBe(
                'failed'
            );
            expect(compactProject).not.toHaveBeenCalled();
        } finally {
            newerLoad?.abandon();
        }
    });

    it('does not falsify a committed load when recent-project publication throws', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        vi.mocked(writeProjectJson).mockImplementationOnce(() => {
            throw new Error('recent JSON write failed');
        });

        await expect(loadRecentProject('recent-write-failure')).resolves.toBe('committed');

        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('fails and restores the previous graph when reset fails before state publication', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        const order: string[] = [];
        const persistEmbedded = vi.fn(() => {
            order.push('persist');
            return Promise.resolve(true);
        });
        const publishEmbedded = vi.fn(() => {
            order.push('publish');
            return 1;
        });
        vi.mocked(importCachedAudioBuffers).mockResolvedValueOnce({
            persist: persistEmbedded,
            publish: publishEmbedded,
        });
        vi.mocked(resetAudioGraph).mockImplementationOnce(() => {
            order.push('reset');
            throw new Error('graph reset failed');
        });

        await expect(loadRecentProject('reset-failure')).resolves.toBe('failed');

        expect(order).toEqual(['reset']);
        expect(publishEmbedded).not.toHaveBeenCalled();
        expect(persistEmbedded).not.toHaveBeenCalled();
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        // Restoring "the previous graph" includes the transient flags. This line
        // used to pin `{ loading: true, initialized: false }` — the flags the
        // aborted load claimed on entry and never gave back, which left the
        // loading overlay up and `markDirty` permanently short-circuited.
        expect(projectStore.value).toMatchObject({ loading: false, initialized: true });
    });

    it('returns aborted when replacement is superseded by shouldProceed returning false mid-flight', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        let completeRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementationOnce(
            () =>
                new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                    completeRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );

        let allowProceed = true;
        const loading = loadRecentProject('superseded-by-should-proceed', {
            shouldProceed: () => allowProceed,
        });
        await vi.waitFor(() => expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        allowProceed = false;
        completeRestore?.();

        await expect(loading).resolves.toBe('aborted');
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
    });

    it('returns aborted when another transition claims revocable authority during replacement', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        let completeRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementationOnce(
            () =>
                new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                    completeRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );

        const loading = loadRecentProject('superseded-by-authority');
        await vi.waitFor(() => expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        const newerLoad = runProjectLoadTransaction();
        await newerLoad.prepare();

        completeRestore?.();

        await expect(loading).resolves.toBe('aborted');
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
    });

    it('continues the committed replacement after a mid-commit store reset failure', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        vi.mocked(resetModuleStoresToDefault).mockImplementationOnce(() => {
            throw new Error('device store reset failed');
        });

        await expect(loadRecentProject('mid-commit-failure')).resolves.toBe('committed');

        expect(hydrateArrangementStoreFromProjectData).toHaveBeenCalledOnce();
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('restores only buffers referenced by the candidate project', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(
            JSON.stringify({
                ...validProjectData,
                arrangement: {
                    tracks: [
                        {
                            id: 'track-1',
                            name: 'Track 1',
                            kind: 'audio',
                            clips: [
                                {
                                    id: 'clip-1',
                                    trackId: 'track-1',
                                    name: 'Clip 1',
                                    type: 'audio',
                                    bufferId: 'candidate-buffer',
                                    startBeat: 0,
                                    endBeat: 1,
                                    fadeInBeats: 0,
                                    fadeOutBeats: 0,
                                    gain: 1,
                                    color: '#fff',
                                    locked: false,
                                    muted: false,
                                },
                            ],
                            alternatives: [],
                            freezeState: { status: 'unfrozen' },
                            midiFx: [],
                        },
                    ],
                },
            })
        );

        await expect(loadRecentProject('candidate')).resolves.toBe('committed');

        expect(vi.mocked(prepareCachedAudioBuffersFromIdb).mock.calls[0]?.[0]?.bufferIds).toEqual(['candidate-buffer']);
    });

    it('resets the per-device-instance stores (§13.1) before hydrating, to avoid leaking the previous project', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);

        const ok = await loadRecentProject('sourdaw:project:Large Project');

        expect(ok).toBe('committed');
        expect(resetModuleStoresToDefault).toHaveBeenCalledTimes(1);
        // The reset must precede hydration so device stores are blank before the
        // loaded project's non-device state is written over them.
        const resetOrder = vi.mocked(resetModuleStoresToDefault).mock.invocationCallOrder[0];
        const hydrateOrder = vi.mocked(hydrateModuleStoresFromProjectData).mock.invocationCallOrder[0];
        if (resetOrder === undefined || hydrateOrder === undefined) {
            throw new Error('expected both reset and hydration to have been called');
        }
        expect(resetOrder).toBeLessThan(hydrateOrder);
    });

    it('restores cached audio buffers before publishing hydrated tracks', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        let completeRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementationOnce(
            () =>
                new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                    completeRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );

        const loading = loadRecentProject('sourdaw:project:Large Project');
        await vi.waitFor(() => expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));

        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        const finishRestore = completeRestore;
        if (!finishRestore) {
            throw new Error('Expected pending audio-buffer restoration');
        }
        finishRestore();
        await expect(loading).resolves.toBe('committed');
        expect(resetModuleStoresToDefault).toHaveBeenCalledTimes(1);
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledTimes(1);
    });

    it('returns false when neither localStorage nor IndexedDB has the project', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(null);

        const ok = await loadRecentProject('missing');

        expect(ok).toBe('not-found');
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        // No project was replaced, so the device-store reset must not fire either.
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
    });

    /**
     * `aborted` tells the caller a newer transition owns the project now and it
     * should do nothing. A load that destroyed the previous session and then
     * failed is the opposite: nothing owns the project and no successor is
     * coming. Collapsing the two hid that from every caller.
     */
    it('reports a load that destroyed the session as failed, not aborted', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        vi.mocked(resetCrdtProject).mockImplementationOnce(
            (_name: string, onAuthorityReplaced?: () => void): Promise<never> => {
                onAuthorityReplaced?.();
                throw new DOMException('exceeded the quota', 'QuotaExceededError');
            }
        );

        await expect(loadRecentProject('reset-failure')).resolves.toBe('failed');
    });

    it('leaves the live project untouched when recent-project parsing fails', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue('{invalid-json');

        await expect(loadRecentProject('invalid')).resolves.toBe('failed');

        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
    });

    it('refuses a higher-version browser-stored project without writing or replacing and notifies the user', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValueOnce(
            JSON.stringify({ version: CURRENT_PROJECT_VERSION + 1, futureSchema: {} })
        );

        await expect(loadRecentProject('future-recent')).resolves.toBe('newer-version');

        expect(writeProjectJson).not.toHaveBeenCalled();
        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledWith(
            'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
            'error'
        );
    });

    it('returns newer-version and notifies when a recent directory was made with a newer Sourdaw', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-newer-version',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockRejectedValueOnce(
            createProjectVersionTooNewError('Project version 99 requires a newer version of Sourdaw')
        );
        try {
            await expect(loadRecentProject('dir-newer-version')).resolves.toBe('newer-version');
            expect(loadProject).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('supersedes an older overlapping load with the latest request', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        let completeFirstRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb)
            .mockImplementationOnce(
                () =>
                    new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                        completeFirstRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                    })
            )
            .mockResolvedValueOnce({ cancel: () => undefined, publish: () => 0 });

        const firstLoad = loadRecentProject('first-project');
        const secondLoad = loadRecentProject('second-project');
        await vi.waitFor(() => expect(completeFirstRestore).toBeDefined());

        const finishFirstRestore = completeFirstRestore;
        if (!finishFirstRestore) {
            throw new Error('Expected first project restoration to be pending');
        }
        finishFirstRestore();
        await expect(Promise.all([firstLoad, secondLoad])).resolves.toEqual(['aborted', 'committed']);

        expect(readNamedProjectJson).toHaveBeenCalledTimes(2);
        expect(readNamedProjectJson).toHaveBeenNthCalledWith(1, 'first-project');
        expect(readNamedProjectJson).toHaveBeenNthCalledWith(2, 'second-project');
    });

    it('keeps request order authoritative when an older project read resolves last', async () => {
        let finishFirstRead: (() => void) | undefined;
        vi.mocked(readNamedProjectJson).mockImplementation(
            (key) =>
                new Promise<string>((resolve) => {
                    if (key === 'first-project') {
                        finishFirstRead = () => resolve(validProject);
                        return;
                    }
                    resolve(validProject);
                })
        );

        const firstLoad = loadRecentProject('first-project');
        const secondLoad = loadRecentProject('second-project');
        await expect(secondLoad).resolves.toBe('committed');

        const finishRead = finishFirstRead;
        if (!finishRead) {
            throw new Error('Expected the first project read to be pending');
        }
        finishRead();

        await expect(firstLoad).resolves.toBe('aborted');
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledOnce();
    });

    it('does not publish after a newer project transition starts', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValue(validProject);
        let completeRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementationOnce(
            () =>
                new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                    completeRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );

        const loading = loadRecentProject('old-project');
        await vi.waitFor(() => expect(completeRestore).toBeDefined());
        const newerLoad = runProjectLoadTransaction();
        await newerLoad.prepare();
        newerLoad.activate();

        const finishRestore = completeRestore;
        if (!finishRestore) {
            throw new Error('Expected pending audio-buffer restoration');
        }
        finishRestore();

        await expect(loading).resolves.toBe('aborted');
        expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        expect(hydrateArrangementStoreFromProjectData).not.toHaveBeenCalled();
    });

    it('does not let a missing newer request cancel a valid prepared load', async () => {
        vi.mocked(readNamedProjectJson).mockImplementation((key) =>
            Promise.resolve(key === 'missing-project' ? null : validProject)
        );
        let completeRestore: (() => void) | undefined;
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementationOnce(
            () =>
                new Promise<{ cancel: () => void; publish: () => number }>((resolve) => {
                    completeRestore = () => resolve({ cancel: () => undefined, publish: () => 0 });
                })
        );

        const validLoad = loadRecentProject('valid-project');
        await vi.waitFor(() => expect(completeRestore).toBeDefined());
        await expect(loadRecentProject('missing-project')).resolves.toBe('not-found');

        const finishRestore = completeRestore;
        if (!finishRestore) {
            throw new Error('Expected pending audio-buffer restoration');
        }
        finishRestore();

        await expect(validLoad).resolves.toBe('committed');
        expect(hydrateModuleStoresFromProjectData).toHaveBeenCalledTimes(1);
    });

    it('returns failed for a requireDurable recent directory load when identityPersistencePending remains set', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-non-durable',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            projectName: validProjectData.meta.name,
            createdAt: validProjectData.meta.createdAt,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        });
        directoryMocks.loadProject.mockImplementationOnce(() => {
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: validProjectData.meta.projectId,
                loading: false,
                initialized: true,
                identityPersistencePending: true,
            });
            return Promise.resolve(true);
        });
        try {
            await expect(loadRecentProject('dir-non-durable', { requireDurable: true })).resolves.toBe('failed');
            expect(prepareProjectDirectoryRead).toHaveBeenCalledOnce();
            expect(loadProject).toHaveBeenCalledOnce();
            expect(directoryMocks.bindProjectDirectoryRoot).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('reports failed (not aborted) when loadProject throws post-switch after shouldProceed flips false', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        let stillOwnsOutgoing = true;
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-discard-post-switch-fail',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            projectName: validProjectData.meta.name,
            createdAt: validProjectData.meta.createdAt,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        });
        directoryMocks.loadProject.mockImplementationOnce(() => {
            // Mirrors `discardProjectChanges`: `shouldProceed` flips false once authority moves, then a post-switch step throws.
            stillOwnsOutgoing = false;
            return Promise.reject(new Error('compactProject failed after authority switch'));
        });
        try {
            await expect(
                loadRecentProject('dir-discard-post-switch-fail', {
                    outgoingProject: 'discard',
                    shouldProceed: () => stillOwnsOutgoing,
                })
            ).resolves.toBe('failed');
            expect(directoryMocks.bindProjectDirectoryRoot).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('captures directory durability synchronously before awaiting bookmark persistence', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-durable-race',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            projectName: validProjectData.meta.name,
            createdAt: validProjectData.meta.createdAt,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        });
        directoryMocks.loadProject.mockImplementationOnce(() => {
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: validProjectData.meta.projectId,
                loading: false,
                initialized: true,
                identityPersistencePending: false,
            });
            return Promise.resolve(true);
        });
        directoryMocks.bindProjectDirectoryRoot.mockImplementationOnce(() => {
            // A concurrent state change during bookmark persistence must not rewrite this load's durability result.
            projectStore.set({
                ...structuredClone(defaultProjectStoreState),
                projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb',
                loading: false,
                initialized: true,
                identityPersistencePending: true,
            });
            return Promise.resolve();
        });
        try {
            await expect(loadRecentProject('dir-durable-race', { requireDurable: true })).resolves.toBe('committed');
            expect(directoryMocks.bindProjectDirectoryRoot).toHaveBeenCalledOnce();
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('returns aborted without rebinding the folder when superseded before rememberRecentProjectDirectory runs', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-superseded',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            projectName: validProjectData.meta.name,
            createdAt: validProjectData.meta.createdAt,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        });
        directoryMocks.loadProject.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            return true;
        });
        try {
            await expect(loadRecentProject('dir-superseded', { requireDurable: true })).resolves.toBe('aborted');
            expect(directoryMocks.bindProjectDirectoryRoot).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('warns and still returns committed when remembering the opened recent directory bookmark rejects', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-bookmark-error',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            projectName: validProjectData.meta.name,
            createdAt: validProjectData.meta.createdAt,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        });
        directoryMocks.loadProject.mockResolvedValueOnce(true);
        directoryMocks.bindProjectDirectoryRoot.mockRejectedValueOnce(new Error('idb bookmark write failed'));
        try {
            await expect(loadRecentProject('dir-bookmark-error')).resolves.toBe('committed');
            expect(notifyUser).toHaveBeenCalledWith(
                'Project opened, but this browser could not remember its folder.',
                'warning'
            );
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('returns aborted when shouldProceed flips false during directory pre-read failure', async () => {
        const previousPicker = window.showDirectoryPicker;
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: vi.fn(),
        });
        let proceed = true;
        directoryMocks.loadProjectDirectoryBinding.mockResolvedValueOnce({
            projectId: validProjectData.meta.projectId,
            recentKey: 'dir-preread-abort',
            root: {} as FileSystemDirectoryHandle,
        });
        directoryMocks.prepareProjectDirectoryRead.mockImplementationOnce(() => {
            proceed = false;
            return Promise.reject(new Error('directory read cancelled'));
        });
        try {
            await expect(loadRecentProject('dir-preread-abort', { shouldProceed: () => proceed })).resolves.toBe(
                'aborted'
            );
            expect(loadProject).not.toHaveBeenCalled();
        } finally {
            Object.defineProperty(window, 'showDirectoryPicker', {
                configurable: true,
                value: previousPicker,
            });
        }
    });

    it('reflects an ordinary outgoing edit made during a pre-switch wait when the recent load fails', async () => {
        vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
        const bufferRead = Promise.withResolvers<{ cancel: () => void; publish: () => number } | null>();
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockReturnValueOnce(bufferRead.promise);

        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            name: 'Outgoing Project',
            loading: false,
            initialized: true,
            dirty: false,
        });
        trackStore.set(structuredClone(defaultTrackState));
        const stopDirtyTracking = initProjectDirtyTracking();
        try {
            const loading = loadRecentProject('failing-recent');
            await vi.waitFor(() => expect(prepareCachedAudioBuffersFromIdb).toHaveBeenCalledTimes(1));
            expect(projectStore.value).toMatchObject({ loading: true, initialized: false, dirty: false });

            trackStore.set({ ...structuredClone(defaultTrackState), selectedTrackId: 'edited-track' });
            tempoProjectRevisionStore.set((tempoProjectRevisionStore.value ?? 0) + 1);
            expect(projectStore.value?.dirty).toBe(false);

            bufferRead.reject(new Error('idb buffer read failed'));

            await expect(loading).resolves.toBe('failed');
            expect(projectStore.value).toMatchObject({
                name: 'Outgoing Project',
                loading: false,
                initialized: true,
                dirty: true,
            });
        } finally {
            stopDirtyTracking();
        }
    });

    describe('companion multi-branch bundle', () => {
        const branchState = {
            activeBranchId: 'dub',
            branches: [
                {
                    branchId: 'main',
                    name: 'Main',
                    rootDocId: 'branch_main',
                    sourceBranchId: null,
                    createdAt: 1,
                    createdFromHeads: [],
                    note: '',
                },
                {
                    branchId: 'dub',
                    name: 'Dub',
                    rootDocId: 'root',
                    sourceBranchId: 'main',
                    createdAt: 2,
                    createdFromHeads: [],
                    note: '',
                },
            ],
        };

        const validBundleRecord = {
            formatVersion: 1 as const,
            projectId: validProjectData.meta.projectId,
            updatedAt: validProjectData.meta.updatedAt,
            sdaw: new Uint8Array([1, 2, 3, 4]),
            branchState,
        };

        it('opens a multi-branch companion bundle via prepareExternalProjectDocument and loadProject', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({ status: 'ok', record: validBundleRecord });
            const commit = vi.fn();
            vi.mocked(prepareExternalProjectDocument).mockResolvedValueOnce({
                commit,
                rootMediaSlots: { tracks: null, arrangements: null },
            });
            directoryMocks.loadProject.mockImplementationOnce(() => {
                projectStore.set({
                    ...structuredClone(defaultProjectStoreState),
                    projectId: validProjectData.meta.projectId,
                    loading: false,
                    initialized: true,
                    identityPersistencePending: false,
                });
                return Promise.resolve(true);
            });

            await expect(loadRecentProject('multi-branch-key')).resolves.toBe('committed');

            expect(prepareExternalProjectDocument).toHaveBeenCalledExactlyOnceWith(
                validBundleRecord.sdaw,
                validBundleRecord.projectId,
                { maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION, branchState }
            );
            expect(loadProject).toHaveBeenCalledWith(
                expect.objectContaining({
                    explicit: true,
                    directory: expect.objectContaining({
                        projectId: validBundleRecord.projectId,
                        projectName: validProjectData.meta.name,
                        createdAt: validProjectData.meta.createdAt,
                        audioFromBrowserStorage: true,
                        commitDocument: commit,
                    }),
                })
            );
            expect(writeProjectJson).toHaveBeenCalledWith(validProject);
            expect(directoryMocks.clearLastProjectDirectoryBinding).toHaveBeenCalledWith(
                validProjectData.meta.projectId
            );
            expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        });

        it('returns newer-version and notifies when the companion branch bundle format is too new', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({ status: 'too-new', version: 2 });

            await expect(loadRecentProject('too-new-branches')).resolves.toBe('newer-version');

            expect(loadProject).not.toHaveBeenCalled();
            expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        });

        it('returns newer-version when prepareExternalProjectDocument rejects with a newer document version', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({ status: 'ok', record: validBundleRecord });
            vi.mocked(prepareExternalProjectDocument).mockRejectedValueOnce(
                createProjectVersionTooNewError('Document version 99 requires a newer version of Sourdaw')
            );

            await expect(loadRecentProject('newer-doc-version')).resolves.toBe('newer-version');

            expect(loadProject).not.toHaveBeenCalled();
            expect(notifyUser).toHaveBeenCalledWith(
                'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
                'error'
            );
        });

        it('returns failed without falling back to single-branch when companion branch bundle is invalid', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({
                status: 'invalid',
                reason: 'corrupt sdaw',
            });

            await expect(loadRecentProject('invalid-branches')).resolves.toBe('failed');

            expect(loadProject).not.toHaveBeenCalled();
            expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        });

        it('returns failed without falling back to single-branch when projectId mismatches', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({
                status: 'ok',
                record: { ...validBundleRecord, projectId: 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb' },
            });

            await expect(loadRecentProject('mismatched-branches')).resolves.toBe('failed');

            expect(prepareExternalProjectDocument).not.toHaveBeenCalled();
            expect(loadProject).not.toHaveBeenCalled();
            expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        });

        it('returns failed without falling back to single-branch when reading companion branches rejects', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockRejectedValueOnce(new Error('IndexedDB read error'));

            await expect(loadRecentProject('unreadable-branches')).resolves.toBe('failed');

            expect(loadProject).not.toHaveBeenCalled();
            expect(hydrateModuleStoresFromProjectData).not.toHaveBeenCalled();
        });

        it('returns failed for a requireDurable multi-branch load when identityPersistencePending remains set', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValueOnce(validProject);
            vi.mocked(readRecentProjectBranches).mockResolvedValueOnce({ status: 'ok', record: validBundleRecord });
            vi.mocked(prepareExternalProjectDocument).mockResolvedValueOnce({
                commit: vi.fn(),
                rootMediaSlots: { tracks: null, arrangements: null },
            });
            directoryMocks.loadProject.mockImplementationOnce(() => {
                projectStore.set({
                    ...structuredClone(defaultProjectStoreState),
                    projectId: validProjectData.meta.projectId,
                    loading: false,
                    initialized: true,
                    identityPersistencePending: true,
                });
                return Promise.resolve(true);
            });

            await expect(loadRecentProject('non-durable-branches', { requireDurable: true })).resolves.toBe('failed');
        });
    });
});
