import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { configureAutomergeStoragePort } from '#/infra/store/storage/createAutomergeStorage';
import {
    cancelPendingAudioBufferImport,
    getAudioContext,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import { clearUndoHistory, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { branchStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectIdentity,
    compactProject,
    createCrdtDoc,
    DOC_BRANCHES,
    projectActionHistoryToStore,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProject,
    resetCrdtProjectAuthority,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { unloadPlugin } from '#/modules/PluginHost/useCases';
import { defaultTransportState, transportStore } from '#/modules/Transport/stores';
import { stopPlayback } from '#/modules/Transport/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { readNamedProjectJson } from '../../../repositories/project/readNamedProjectJson';
import { readRecentProjectBranches } from '../../../repositories/project/readRecentProjectBranches';
import { writeProjectJson } from '../../../repositories/project/writeProjectJson';
import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { discardProjectChanges } from '../discardProjectChanges';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { saveProject } from '../saveProject/saveProject';

/** How many take commits have settled, as the Transport counts them. */
const takes = vi.hoisted(() => ({ settled: 0 }));

vi.mock('../../../repositories/project/readNamedProjectJson', () => ({ readNamedProjectJson: vi.fn() }));
vi.mock('../../../repositories/project/readRecentProjectBranches', () => ({ readRecentProjectBranches: vi.fn() }));
vi.mock('../../../repositories/project/writeProjectJson', () => ({ writeProjectJson: vi.fn() }));
vi.mock('../../recentProjects/helpers', () => ({ getRecentProjects: () => [] }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
// Discard/reset assertions spy through cancelPendingAudioBufferImport, getAudioContext,
// importCachedAudioBuffers, prepareCachedAudioBuffersFromIdb, and resetAudioGraph; every other
// AudioEngine key in this factory is an unread graph-coverage stub (`vi.fn()`).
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
        ensureAudioEngineInitialized: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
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
        stopTrackInputMonitoring: vi.fn(),

        startFaustNote: vi.fn(),
        takesCarriedNativeNotes: vi.fn(() => false),
        writeNativeBuiltinParameters: vi.fn(),
        mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        projectsToDifferentNativeBank: vi.fn(() => false),
        nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
        discardDecodedAudioFile: vi.fn(),
        cancelPendingAudioBufferImport: vi.fn(),
        getAudioContext: vi.fn(() => ({ id: 'audio' })),
        importCachedAudioBuffers: vi.fn(),
        prepareCachedAudioBuffersFromIdb: vi.fn(),
        resetAudioGraph: vi.fn(),
        addMidiFxToStrip: vi.fn(),
        analyzePitchForClip: vi.fn(),
        applyNoteExpression: vi.fn(),
        applyRuntimeGraphDelta: vi.fn(),
        AudioEngineToken: {},
        readAudioEngine: vi.fn(),
        cacheAudioBuffer: vi.fn(),
        clearReportedLatency: vi.fn(),
        clearRuntimeCachedAudioBuffers: vi.fn(),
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
        getMixLatencySeconds: vi.fn(),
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
    clearUndoHistory: vi.fn(),
    executeAppAction: vi.fn(),
    executeAppActionBatch: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    UNDO_CONFLICT: Symbol('UNDO_CONFLICT'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));
// The document, its revision and its identity are real: the discard's own writes (transport
// halt, loading flags) move the revision, and only a real root document shows that.
vi.mock('#/modules/CrdtDocument/useCases', async () => {
    const actual = await vi.importActual<typeof import('#/modules/CrdtDocument/useCases')>(
        '#/modules/CrdtDocument/useCases'
    );
    return {
        ...actual,
        commandSourcePublicationMatches: actual.commandSourcePublicationMatches,
        stageCommandSourcePublication: actual.stageCommandSourcePublication,
        hasForeignPendingProjectWrites: actual.hasForeignPendingProjectWrites,
        captureDurableDocumentWitness: actual.captureDurableDocumentWitness,
        captureProjectMutationAuthorization: actual.captureProjectMutationAuthorization,
        captureProjectRootIdentity: actual.captureProjectRootIdentity,
        captureProjectRevision: actual.captureProjectRevision,
        captureProjectIdentity: actual.captureProjectIdentity,
        readOwnedProjectPublications: actual.readOwnedProjectPublications,
        registerCrdtStorageRuntime: actual.registerCrdtStorageRuntime,
        resetCrdtProjectAuthority: actual.resetCrdtProjectAuthority,
        compactProject: vi.fn(),
        createCrdtDoc: actual.createCrdtDoc,
        DOC_BRANCHES: '__branches__',
        DOC_PREFIX_ROOT: 'root',
        getCrdtDoc: vi.fn(),
        getCrdtDocIds: vi.fn(),
        hasCrdtDoc: vi.fn(),
        mutateCrdtDoc: vi.fn(),
        persistCrdtProject: vi.fn(),
        beginBranchSession: vi.fn(),
        projectActionHistoryToStore: vi.fn(),
        projectRevisionMatchesLiveIgnoringCommandCheckpoint: vi.fn(() => true),
        removeCrdtDoc: actual.removeCrdtDoc,
        projectBranchSession: vi.fn(),
        replaceCrdtDoc: vi.fn(),
        replaceCrdtDocInLineage: vi.fn(),
        resetCrdtProject: vi.fn((_name: string, onAuthorityReplaced?: () => void) => {
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
        }),
        endBranchSession: vi.fn(),
        runCrdtPersistenceBarrier: vi.fn(),
        sanitizeIncomingCrdtDocument: vi.fn(),
        setupProjectionBridge: vi.fn(),
        startCrdtAutoSave: vi.fn(() => vi.fn()),
        subscribeToCrdtChanges: vi.fn(),
        waitForCrdtDocumentTransition: vi.fn(),
    };
});
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/PluginHost/useCases')>();
    return {
        captureExternalPluginAttachment: () => null,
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
        registerBuiltinFaustDSP: actual.registerBuiltinFaustDSP,
        setPluginBypass: actual.setPluginBypass,
        setPluginParameter: actual.setPluginParameter,
        isFaustInstrumentModule: vi.fn(() => false),
        registerFaustDSP: vi.fn(),
        unloadPlugin: vi.fn(),
        unloadPluginCarryingLiveState: vi.fn(),
        unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
        settleProjectSwitchPluginTeardown: vi.fn(),
        readExternalPluginStatesBeforeEngineRetire: vi.fn(),
        activateExternalPlugin: vi.fn(),
        reconcileExternalPluginState: vi.fn(() => Promise.resolve('not-loaded' as const)),
        recordAcceptedExternalPluginState: vi.fn(),
        clearExternalPluginRestoreFailure: vi.fn(),
        findSupportedPlugin: vi.fn(),
        hasUnresolvedExternalPluginRestoreFailure: vi.fn(() => false),
        restorePluginState: vi.fn(),
    };
});
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    ensureTrackStrips: vi.fn(),
    isTransportIdle: () => true,
    stopPlayback: vi.fn(),
    stopTrackInputMonitoring: vi.fn(),
    countSettledTakes: () => takes.settled,
}));
// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../saveProject/saveProject', () => ({ saveProject: vi.fn() }));
vi.mock('../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: vi.fn() }));
vi.mock('../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: vi.fn() }));
vi.mock('../helpers/hydrateModuleStoresFromProjectData', () => ({ hydrateModuleStoresFromProjectData: vi.fn() }));
vi.mock('../helpers/hydrateArrangementStoreFromProjectData', () => ({
    hydrateArrangementStoreFromProjectData: vi.fn(),
}));
vi.mock('../helpers/resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: vi.fn() }));
vi.mock('../helpers/verifyAudioBufferReferences', () => ({ verifyAudioBufferReferences: vi.fn() }));
vi.mock('#/infra/logger/appLogger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

/** A valid project id: the project slot of the real document drops anything else when it flushes. */
const originalProjectId = 'bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb';

const savedProject = JSON.stringify({
    version: CURRENT_PROJECT_VERSION,
    meta: {
        projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',
        name: 'Saved song',
        createdAt: 10,
        updatedAt: 11,
        keyRoot: 0,
        scaleName: 'major',
        tuning: { name: '12-TET', frequencies: [] },
    },
    arrangement: { tracks: [] },
    audioBuffers: {},
});

/** Long enough that every pending frame-flushed document write lands before the value resolves. */
const afterAFrame = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 60));

/** What a real stop publishes: it always writes the transport slot of the root document. */
function haltTransport(): void {
    transportStore.set({
        ...defaultTransportState,
        ...transportStore.value,
        isPlaying: false,
        isRecording: false,
        playheadPosition: 0,
    });
}

describe('discardProjectChanges real load path', () => {
    afterEach(() => {
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
    });

    beforeEach(() => {
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('discard real path test');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        branchStore.set(branchListFixture());
        vi.mocked(confirmUser).mockReset();
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        vi.mocked(saveProject).mockReset();
        vi.mocked(writeProjectJson).mockReset();
        vi.mocked(notifyUser).mockReset();
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            projectId: originalProjectId,
            name: 'Unsaved song',
            createdAt: 10,
            dirty: true,
            loading: false,
            initialized: true,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        vi.mocked(readNamedProjectJson).mockReset();
        vi.mocked(readRecentProjectBranches).mockReset().mockResolvedValue({ status: 'none' });
        vi.mocked(importCachedAudioBuffers)
            .mockReset()
            .mockResolvedValue({ persist: () => Promise.resolve(true), publish: () => 0 });
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockReset();
        vi.mocked(stopPlayback)
            .mockReset()
            .mockImplementation(() => {
                haltTransport();
                return Promise.resolve();
            });
        vi.mocked(unloadPlugin).mockReset().mockResolvedValue(undefined);
        vi.mocked(compactProject).mockReset().mockResolvedValue(undefined);
        vi.mocked(resetAudioGraph).mockReset();
        vi.mocked(cancelPendingAudioBufferImport).mockReset();
        vi.mocked(resetActionReplayAuthority).mockReset();
        vi.mocked(clearUndoHistory).mockReset();
        vi.mocked(projectActionHistoryToStore).mockReset();
        vi.mocked(resetCrdtProject).mockReset();
        vi.mocked(startCrdtAutoSave).mockReset().mockReturnValue(vi.fn());
        vi.mocked(getAudioContext).mockClear();
    });

    /** Holds the saved copy's load at its buffer preparation, where the project is published as loading. */
    async function holdTheSavedCopyLoad(): Promise<{ discard: Promise<boolean>; release: () => void }> {
        let release: (() => void) | undefined;
        vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);
        vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementation(
            () =>
                new Promise((resolve) => {
                    release = () => resolve({ cancel: vi.fn(), publish: () => 0 });
                })
        );
        const discard = discardProjectChanges();
        await vi.waitFor(() => expect(release).toBeDefined());
        return { discard, release: () => release?.() };
    }

    it('keeps the project, its playback and its loading flags when the user cancels deleting branches', async () => {
        branchStore.set(branchListFixture('Idea'));
        transportStore.set({ ...defaultTransportState, isPlaying: true });
        vi.mocked(confirmUser).mockResolvedValue(false);
        const leaveCollaborationSession = vi.fn(() => Promise.resolve());
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession });
        const projectBefore = projectStore.value;

        await expect(discardProjectChanges()).resolves.toBe(false);

        expect(confirmUser).toHaveBeenCalledOnce();
        expect(projectStore.value).toBe(projectBefore);
        expect(projectStore.value).toMatchObject({ loading: false, initialized: true, dirty: true });
        expect(transportStore.value?.isPlaying).toBe(true);
        expect(stopPlayback).not.toHaveBeenCalled();
        expect(leaveCollaborationSession).not.toHaveBeenCalled();
        expect(readNamedProjectJson).not.toHaveBeenCalled();
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('refuses when another project is published while the saved copy loads', async () => {
        const { discard, release } = await holdTheSavedCopyLoad();
        projectStore.set({ ...projectStore.value!, createdAt: 99, dirty: true });
        release();

        await expect(discard).resolves.toBe(false);
        expect(projectStore.value?.projectId).toBe(originalProjectId);
        expect(projectStore.value?.dirty).toBe(true);
        expect(resetCrdtProject).not.toHaveBeenCalled();
    });

    it('refuses when the root project document is replaced while the saved copy loads', async () => {
        const { discard, release } = await holdTheSavedCopyLoad();
        removeCrdtDoc('root');
        createCrdtDoc('root');
        release();

        await expect(discard).resolves.toBe(false);
        expect(projectStore.value?.dirty).toBe(true);
        expect(resetCrdtProject).not.toHaveBeenCalled();
    });

    /** The take a recording stop commits into the project being discarded. */
    function closeATakeDuringTheStop(): void {
        vi.mocked(stopPlayback).mockImplementation(() => {
            takes.settled++;
            haltTransport();
            return Promise.resolve();
        });
        vi.mocked(saveProject).mockResolvedValue(false);
        vi.mocked(resetCrdtProject).mockImplementation((_name, onAuthorityReplaced, isTransportQuiet) => {
            if (!isTransportQuiet?.()) {
                return Promise.resolve({ status: 'transport-active' });
            }
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
        });
    }

    it('replaces a never-saved project without saving it when a take closes during the stop', async () => {
        closeATakeDuringTheStop();
        vi.mocked(readNamedProjectJson).mockResolvedValue(null);

        await expect(discardProjectChanges()).resolves.toBe(true);

        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(saveProject).not.toHaveBeenCalled();
        expect(writeProjectJson).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(projectStore.value?.projectId).not.toBe(originalProjectId);
    });

    describe('with a project-load epoch already activated', () => {
        /** Any earlier load, New, template or import leaves its transition active. */
        async function activateAnEarlierTransition(): Promise<void> {
            const earlier = runProjectLoadTransaction();
            await expect(earlier.prepare()).resolves.toBe(true);
            expect(earlier.activate()).toBe(true);
        }

        function letTheLoadCommit(): void {
            vi.mocked(prepareCachedAudioBuffersFromIdb).mockResolvedValue({ cancel: vi.fn(), publish: () => 0 });
            vi.mocked(resetCrdtProject).mockImplementation((_name, onAuthorityReplaced) => {
                onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced', finalize: () => Promise.resolve('finalized') });
            });
        }

        beforeEach(async () => {
            letTheLoadCommit();
            await activateAnEarlierTransition();
        });

        it('restores the saved copy and leaves the project clean', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(projectStore.value?.name).toBe('Saved song');
            expect(projectStore.value?.dirty).toBe(false);
            expect(notifyUser).not.toHaveBeenCalled();
        });

        it('restores the saved copy after its own collaboration leave removes the branch document', async () => {
            createCrdtDoc(DOC_BRANCHES);
            setProjectIdentityTransitionDependencies({
                leaveCollaborationSession: () => {
                    // Leaving the session removes the branch document, moving
                    // the document-set identity epoch without replacing the root.
                    removeCrdtDoc(DOC_BRANCHES);
                    return Promise.resolve();
                },
            });
            vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);
            const documentIdentityBeforeLeave = captureProjectIdentity();

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(captureProjectIdentity()).not.toBe(documentIdentityBeforeLeave);
            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(projectStore.value?.name).toBe('Saved song');
            expect(projectStore.value?.dirty).toBe(false);
            expect(notifyUser).not.toHaveBeenCalled();
        });

        it('replaces a never-saved project with a fresh clean one', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValue(null);

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(projectStore.value?.projectId).not.toBe(originalProjectId);
            expect(projectStore.value?.dirty).toBe(false);
            expect(notifyUser).not.toHaveBeenCalled();
        });

        it('restores the saved copy when a take closes during the stop', async () => {
            closeATakeDuringTheStop();
            vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(saveProject).not.toHaveBeenCalled();
            expect(writeProjectJson).toHaveBeenCalledOnce();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(projectStore.value?.name).toBe('Saved song');
            expect(projectStore.value?.dirty).toBe(false);
        });

        /** Every wait the discard crosses spans frames, so the document's pending writes flush meanwhile. */
        function spanFramesEverywhere(): void {
            vi.mocked(stopPlayback).mockImplementation(async () => {
                await afterAFrame(undefined);
                haltTransport();
            });
            vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementation(() =>
                afterAFrame({ cancel: vi.fn(), publish: () => 0 })
            );
            vi.mocked(resetCrdtProject).mockImplementation(async (_name, onAuthorityReplaced) => {
                await afterAFrame(undefined);
                onAuthorityReplaced?.();
                return { status: 'replaced', finalize: () => Promise.resolve('finalized') };
            });
        }

        it('restores the saved copy when the stop, the load and the reset each span a frame', async () => {
            spanFramesEverywhere();
            vi.mocked(readNamedProjectJson).mockImplementation(() => afterAFrame(savedProject));

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(projectStore.value?.name).toBe('Saved song');
            expect(projectStore.value?.dirty).toBe(false);
        });

        it('replaces a never-saved project when the snapshot read and the reset each span a frame', async () => {
            spanFramesEverywhere();
            vi.mocked(readNamedProjectJson).mockImplementation(() => afterAFrame(null));

            await expect(discardProjectChanges()).resolves.toBe(true);

            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(notifyUser).not.toHaveBeenCalled();
            expect(projectStore.value?.projectId).not.toBe(originalProjectId);
            expect(projectStore.value?.dirty).toBe(false);
        });

        it('yields to a transition that starts and activates while the snapshot is read', async () => {
            let releaseRead: ((raw: string) => void) | undefined;
            vi.mocked(readNamedProjectJson).mockImplementation(
                () =>
                    new Promise((resolve) => {
                        releaseRead = resolve;
                    })
            );

            const discard = discardProjectChanges();
            await vi.waitFor(() => expect(releaseRead).toBeDefined());
            await activateAnEarlierTransition();
            releaseRead?.(savedProject);

            await expect(discard).resolves.toBe(false);
            expect(projectStore.value?.projectId).toBe(originalProjectId);
            expect(projectStore.value?.dirty).toBe(true);
            expect(resetCrdtProject).not.toHaveBeenCalled();
        });

        it('yields to a load allocated during the first read that activates during the saved-copy read', async () => {
            const reads: ((raw: string) => void)[] = [];
            vi.mocked(readNamedProjectJson).mockImplementation(
                () =>
                    new Promise((resolve) => {
                        reads.push(resolve);
                    })
            );

            const discard = discardProjectChanges();
            await vi.waitFor(() => expect(reads).toHaveLength(1));
            const openRecent = runProjectLoadTransaction();
            reads[0]?.(savedProject);
            await vi.waitFor(() => expect(reads).toHaveLength(2));
            await expect(openRecent.prepare()).resolves.toBe(true);
            expect(openRecent.activate()).toBe(true);
            reads[1]?.(savedProject);

            await expect(discard).resolves.toBe(false);
            expect(openRecent.isCurrent()).toBe(true);
            expect(projectStore.value?.name).toBe('Unsaved song');
            expect(resetCrdtProject).not.toHaveBeenCalled();
        });

        it('yields to a transition that prepares after the discard load has begun', async () => {
            let releasePreparation: (() => void) | undefined;
            vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);
            vi.mocked(prepareCachedAudioBuffersFromIdb).mockImplementation(
                () =>
                    new Promise((resolve) => {
                        releasePreparation = () => resolve({ cancel: vi.fn(), publish: () => 0 });
                    })
            );

            const discard = discardProjectChanges();
            await vi.waitFor(() => expect(projectStore.value?.loading).toBe(true));
            const newer = runProjectLoadTransaction();
            await expect(newer.prepare()).resolves.toBe(true);
            releasePreparation?.();

            await expect(discard).resolves.toBe(false);
            expect(projectStore.value?.name).not.toBe('Saved song');
            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(newer.activate()).toBe(true);
        });

        it('reports discard failure when superseded after authority switch before compaction', async () => {
            vi.mocked(readNamedProjectJson).mockResolvedValue(savedProject);
            let newer: ReturnType<typeof runProjectLoadTransaction> | undefined;
            vi.mocked(writeProjectJson).mockImplementationOnce(async () => {
                newer = runProjectLoadTransaction();
                await expect(newer.prepare()).resolves.toBe(true);
            });

            try {
                await expect(discardProjectChanges()).resolves.toBe(false);
                expect(compactProject).not.toHaveBeenCalled();
                expect(notifyUser).toHaveBeenCalledWith(
                    'Could not restore the last saved project state. Your changes were not discarded.',
                    'error'
                );
            } finally {
                newer?.abandon();
            }
        });
    });
});
