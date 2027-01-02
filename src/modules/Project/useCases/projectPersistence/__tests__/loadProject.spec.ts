import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommittedLoopSlotsPort } from '#/app/__tests__/fillCommittedLoopSlotsPort';
import { executeAppAction, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { branchStore } from '#/modules/CrdtDocument/stores';
import {
    createCrdtProject,
    loadCrdtProject,
    persistCrdtProject,
    projectCrdtToStores,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { projectStore, type ProjectStoreState } from '../../../stores/projectStore';
import { projectLoadEpoch, runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';
import { loadProject } from '../loadProject';
import { newProject } from '../newProject';
import { setProjectIdentityTransitionDependencies } from '../projectIdentityTransitionDependencies';
import { resetProjectIdentityTransitionDependencies } from '../resetProjectIdentityTransitionDependencies';
import { saveProject } from '../saveProject/saveProject';

fillCommittedLoopSlotsPort();

const CANONICAL_PROJECT_ID = '405e744b-dead-843a-9395-86fdcd66368c';

const mocks = vi.hoisted(() => ({
    projectStoreValue: {
        value: {
            projectId: '405e744b-dead-843a-9395-86fdcd66368c',
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: true,
        } as ProjectStoreState,
    },
    projectStoreSet: vi.fn(),
    createCrdtProject: vi.fn(),
    reconcileSessionUndoForProject: vi.fn(),
    captureDurableDocumentWitness: vi.fn(() => 'document-witness'),
    captureProjectIdentity: vi.fn<() => string>(() => 'document-identity'),
    captureProjectRootIdentity: vi.fn<() => string>(() => 'root-identity'),
    executeAppAction: vi.fn<
        (
            action: unknown,
            options?: { shouldExecute?: () => boolean; skipMacroRecording?: boolean; skipUndo?: boolean }
        ) => Promise<void>
    >(() => Promise.resolve()),
    getCrdtDoc: vi.fn((): { chordTrack?: unknown; tracks: { tracks: never[] } } => ({ tracks: { tracks: [] } })),
    loadCrdtProject: vi.fn(),
    persistCrdtProject: vi.fn(() => Promise.resolve()),
    projectCrdtToStores: vi.fn(),
    startCrdtAutoSave: vi.fn(() => vi.fn()),
    cancelPreparedBuffers: vi.fn(),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: vi.fn(), publish: vi.fn() })),
    resetModuleStores: vi.fn(),
    readLegacyChordTrackMigration: vi.fn(),
    resumeDurableAssetOwnerHandoffsAfterProjectLoad: vi.fn(
        (_authority: { ownerId: string; isCurrent: () => boolean; signal: AbortSignal }) => Promise.resolve()
    ),
    stopActiveAutoSave: vi.fn(),
    setAutoSaveHandle: vi.fn(),
    migrateActiveProjectIdentity: vi.fn(() => Promise.resolve(false)),
    importCachedAudioBuffers: vi.fn<
        (input?: {
            shouldContinue?: () => boolean;
        }) => Promise<{ cancel: () => void; publish: () => number | void; persist?: () => Promise<boolean> } | null>
    >(() => Promise.resolve({ cancel: vi.fn(), publish: vi.fn() })),
    clearRuntimeCachedAudioBuffers: vi.fn(() => Promise.resolve()),
    resetAudioGraph: vi.fn(),
    ensureAudioEngineInitialized: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    forgetProjectLatchedPedals: vi.fn(),
    compactProject: vi.fn(() => Promise.resolve()),
    restoreOriginalMedia: vi.fn(() => Promise.resolve()),
    activateOriginalMedia: vi.fn(() => Promise.resolve()),
    stopPlayback: vi.fn(() => Promise.resolve()),
    isTransportIdle: vi.fn(() => true),
    settledTakes: { value: 0 },
    ensureTrackStrips: vi.fn(() => ({ status: 'ready' })),
    unloadLoadedExternalPlugins: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
    settleProjectSwitchPluginTeardown: vi.fn(),
    saveProject: vi.fn(() => Promise.resolve(true)),
    notifyUser: vi.fn(),
}));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue.value;
        },
        set: mocks.projectStoreSet,
    },
}));
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    stopTrackInputMonitoring: vi.fn(),

    mirrorDeviceChainDelta: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    projectsToDifferentNativeBank: vi.fn(() => false),
    nativeLiveGraphSessionSplice: vi.fn(() => Promise.resolve({ outcome: 'skipped', reason: 'no session' })),
    discardDecodedAudioFile: vi.fn(),
    cancelPendingAudioBufferImport: vi.fn(),
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: mocks.importCachedAudioBuffers,
    clearRuntimeCachedAudioBuffers: mocks.clearRuntimeCachedAudioBuffers,
    resetAudioGraph: mocks.resetAudioGraph,
    ensureAudioEngineInitialized: mocks.ensureAudioEngineInitialized,
    forgetProjectLatchedPedals: mocks.forgetProjectLatchedPedals,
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
    removeTrackStrip: vi.fn(),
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
    captureProjectRootIdentity: mocks.captureProjectRootIdentity,
    captureProjectIdentity: mocks.captureProjectIdentity,
    readOwnedProjectPublications: vi.fn(() => []),
    createCrdtDoc: vi.fn(),
    createCrdtProject: mocks.createCrdtProject,
    compactProject: mocks.compactProject,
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
vi.mock('#/modules/Command/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Command/useCases')>()),
    reconcileSessionUndoForProject: mocks.reconcileSessionUndoForProject,
    executeAppAction: mocks.executeAppAction,
    executeAppActionBatch: vi.fn(),
    executeUserAppAction: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    isAppActionCommittedError: vi.fn(() => false),
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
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
vi.mock('../helpers/migrateModuleStoresAfterProjection', () => ({ migrateModuleStoresAfterProjection: vi.fn() }));
vi.mock('../helpers/resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: mocks.resetModuleStores }));
vi.mock('../helpers/stopActiveAutoSave', () => ({ stopActiveAutoSave: mocks.stopActiveAutoSave }));
vi.mock('../helpers/autoSaveHandle', () => ({ setAutoSaveHandle: mocks.setAutoSaveHandle }));
vi.mock('../migrateActiveProjectIdentity', () => ({
    migrateActiveProjectIdentity: mocks.migrateActiveProjectIdentity,
}));
vi.mock('../../../ports/projectOriginalMediaPort', () => ({
    projectOriginalMediaPort: {
        restore: mocks.restoreOriginalMedia,
        activate: mocks.activateOriginalMedia,
    },
}));
vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    countSettledTakes: () => mocks.settledTakes.value,
    ensureTrackStrips: mocks.ensureTrackStrips,
    isTransportIdle: mocks.isTransportIdle,
    stopPlayback: mocks.stopPlayback,
}));
vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    settleProjectSwitchPluginTeardown: mocks.settleProjectSwitchPluginTeardown,
    unloadPlugin: mocks.unloadLoadedExternalPlugins,
    unloadPluginsBeforeProjectSwitch: mocks.unloadPluginsBeforeProjectSwitch,
}));
vi.mock('../saveProject/saveProject', () => ({
    saveProject: mocks.saveProject,
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));
vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: mocks.notifyUser,
}));

describe('loadProject', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        branchStore.set(branchListFixture());
        projectLoadFailureStore.set(null);
        unsavedClosedTakes.acknowledgeAll();
        mocks.isTransportIdle.mockReturnValue(true);
        mocks.captureProjectIdentity.mockReturnValue('document-identity');
        mocks.captureProjectRootIdentity.mockReturnValue('root-identity');
        mocks.ensureAudioEngineInitialized.mockReset().mockResolvedValue(undefined);
        mocks.saveProject.mockImplementation(() => {
            unsavedClosedTakes.markSavedThrough(mocks.settledTakes.value);
            return Promise.resolve(true);
        });
        mocks.importCachedAudioBuffers.mockResolvedValue({ cancel: vi.fn(), publish: vi.fn() });
        mocks.projectStoreSet.mockImplementation((next: ProjectStoreState) => {
            mocks.projectStoreValue.value = next;
        });
        mocks.projectStoreValue.value = {
            projectId: CANONICAL_PROJECT_ID,
            loading: false,
            identityMigrationPending: false,
            identityPersistencePending: false,
            initialized: true,
        } as ProjectStoreState;
        mocks.loadCrdtProject.mockResolvedValue(true);
        mocks.persistCrdtProject.mockResolvedValue(undefined);
        mocks.createCrdtProject.mockResolvedValue(undefined);
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.getCrdtDoc.mockReturnValue({ tracks: { tracks: [] } });
        mocks.prepareCachedAudioBuffersFromIdb.mockResolvedValue({
            cancel: mocks.cancelPreparedBuffers,
            publish: vi.fn(),
        });
        mocks.readLegacyChordTrackMigration.mockReturnValue(null);
        mocks.migrateActiveProjectIdentity.mockResolvedValue(false);
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
            resumeDurableAssetOwnerHandoffsAfterProjectLoad: mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad,
        });
    });

    it('does not prepare a revoked initialization and permits a current successor', async () => {
        const transaction = runProjectLoadTransaction({ yieldToInFlight: true });
        const prepare = vi.spyOn(transaction, 'prepare');
        await expect(loadProject({ transaction, shouldContinue: () => false })).resolves.toBe(false);
        expect(prepare).not.toHaveBeenCalled();
        expect(loadCrdtProject).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        await expect(loadProject()).resolves.toBe(true);
    });

    it('settles a prepared admission when initialization is revoked during collaboration shutdown', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                entered.resolve();
                await release.promise;
            },
        });
        let live = true;
        const transaction = runProjectLoadTransaction({ yieldToInFlight: true });
        const activate = vi.spyOn(transaction, 'activate');
        const abandon = vi.spyOn(transaction, 'abandon');
        const loading = loadProject({ transaction, shouldContinue: () => live });
        await entered.promise;
        live = false;
        release.resolve();
        await expect(loading).resolves.toBe(false);
        expect(activate).not.toHaveBeenCalled();
        expect(abandon).toHaveBeenCalledOnce();
        expect(loadCrdtProject).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
        expect(mocks.reconcileSessionUndoForProject).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        await expect(loadProject()).resolves.toBe(true);
    });

    it('cancels staged legacy PCM when initialization is revoked before publication', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const publish = vi.fn();
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementationOnce(async () => {
            entered.resolve();
            await release.promise;
            return { cancel: mocks.cancelPreparedBuffers, publish };
        });
        let live = true;
        const loading = loadProject({
            transaction: runProjectLoadTransaction({ yieldToInFlight: true }),
            shouldContinue: () => live,
        });
        await entered.promise;
        live = false;
        release.resolve();
        await expect(loading).resolves.toBe(false);
        expect(mocks.cancelPreparedBuffers).toHaveBeenCalledOnce();
        expect(publish).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
        expect(mocks.reconcileSessionUndoForProject).not.toHaveBeenCalled();
        expect(mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        await expect(loadProject()).resolves.toBe(true);
    });

    it('revokes the live owner recovery callback when initialization is disposed', async () => {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let recovery: { ownerId: string; isCurrent: () => boolean; signal: AbortSignal } | undefined;
        mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad.mockImplementationOnce(async (authority) => {
            recovery = authority;
            entered.resolve();
            await release.promise;
        });
        let live = true;
        const loading = loadProject({
            transaction: runProjectLoadTransaction({ yieldToInFlight: true }),
            shouldContinue: () => live,
        });
        await entered.promise;
        expect(recovery?.ownerId).toBe(CANONICAL_PROJECT_ID);
        expect(recovery?.isCurrent()).toBe(true);
        live = false;
        expect(recovery?.isCurrent()).toBe(false);
        release.resolve();
        await expect(loading).resolves.toBe(false);
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        await expect(loadProject()).resolves.toBe(true);
    });

    it('should hydrate only after collaboration exits and persistence activates', async () => {
        await expect(loadProject()).resolves.toBe(true);

        expect(resetActionReplayAuthority).not.toHaveBeenCalled();
        expect(mocks.resetModuleStores).toHaveBeenCalledWith({
            resetGrooveTemplates: false,
            resetMidiState: false,
            resetYeastState: false,
        });
        expect(projectCrdtToStores).toHaveBeenCalledTimes(1);
        expect(mocks.reconcileSessionUndoForProject).toHaveBeenCalledTimes(1);
        expect(mocks.reconcileSessionUndoForProject).toHaveBeenCalledWith({
            projectId: CANONICAL_PROJECT_ID,
            captureWitness: mocks.captureDurableDocumentWitness,
        });
        expect(mocks.projectCrdtToStores.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.reconcileSessionUndoForProject.mock.invocationCallOrder[0]!
        );
        expect(startCrdtAutoSave).toHaveBeenCalledTimes(1);
        expect(mocks.migrateActiveProjectIdentity).toHaveBeenCalledTimes(1);
        expect(mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad).toHaveBeenCalledTimes(1);
        expect(mocks.projectCrdtToStores.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.migrateActiveProjectIdentity.mock.invocationCallOrder[0]!
        );
        expect(mocks.migrateActiveProjectIdentity.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad.mock.invocationCallOrder[0]!
        );
        const recoveryAuthority = mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad.mock.calls[0]?.[0];
        expect(recoveryAuthority?.ownerId).toBe(CANONICAL_PROJECT_ID);
        expect(recoveryAuthority?.isCurrent()).toBe(true);
        expect(recoveryAuthority?.signal.aborted).toBe(false);
    });

    it('publishes a directory-load transition before tearing down module stores', async () => {
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(loadProject({ directory, explicit: true })).resolves.toBe(true);

        const loadingCall = mocks.projectStoreSet.mock.calls.findIndex(([state]) => state.loading === true);
        expect(loadingCall).toBeGreaterThanOrEqual(0);
        expect(mocks.projectStoreSet.mock.invocationCallOrder[loadingCall]!).toBeLessThan(
            mocks.resetModuleStores.mock.invocationCallOrder[0]!
        );
    });

    it.each([
        { load: 'the start-up folder load', explicit: false, asked: 0 },
        { load: 'a folder the user chose', explicit: true, asked: 1 },
    ])('asks $asked times about other branches for $load', async ({ explicit, asked }) => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser).mockResolvedValue(true);
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        // An activated transaction that does not yield keeps explicit authority for
        // the rest of this module's life, which would stand later boot loads down.
        const transaction = runProjectLoadTransaction({ yieldToInFlight: true });

        await expect(loadProject({ directory, transaction, explicit })).resolves.toBe(true);

        expect(confirmUser).toHaveBeenCalledTimes(asked);
        expect(directory.commitDocument).toHaveBeenCalledOnce();
    });

    it('publishes an explicit CRDT-load transition before tearing down module stores', async () => {
        await expect(loadProject({ explicit: true })).resolves.toBe(true);

        expect(loadCrdtProject).toHaveBeenCalledWith(
            expect.objectContaining({ maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION })
        );
        const loadingCall = mocks.projectStoreSet.mock.calls.findIndex(([state]) => state.loading === true);
        expect(loadingCall).toBeGreaterThanOrEqual(0);
        expect(mocks.projectStoreSet.mock.invocationCallOrder[loadingCall]!).toBeLessThan(
            mocks.resetModuleStores.mock.invocationCallOrder[0]!
        );
    });

    it('adopts retained transition ownership after yielding prepare so an abort restores loading before the paused load settles', async () => {
        const firstEntered = Promise.withResolvers<void>();
        const firstGate = Promise.withResolvers<{ status: 'transport-active' }>();
        const firstDirectory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'First Directory',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(() => {
                firstEntered.resolve();
                return firstGate.promise;
            }),
        };
        const first = loadProject({ directory: firstDirectory, explicit: true });
        await firstEntered.promise;
        expect(projectStore.value).toMatchObject({ loading: true, initialized: true });

        mocks.importCachedAudioBuffers.mockResolvedValueOnce(null);
        const secondDirectory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Second Directory',
            createdAt: 2,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };
        const second = loadProject({ directory: secondDirectory, explicit: true });

        try {
            await expect(second).resolves.toBe(false);
            expect(projectStore.value).toMatchObject({ loading: false, initialized: true });
        } finally {
            firstGate.resolve({ status: 'transport-active' });
            await expect(first).resolves.toBe(false);
        }
    });

    it('lands on the launch screen without creating a document when persistence is empty', async () => {
        mocks.loadCrdtProject.mockResolvedValue(false);

        await expect(loadProject()).resolves.toBe(false);

        expect(createCrdtProject).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        // Loading is cleared so AppShell can present the LaunchScreen.
        expect(mocks.projectStoreSet).toHaveBeenCalledWith(expect.objectContaining({ loading: false }));
    });

    it('should preserve the current project when persistence loading fails', async () => {
        const failure = new Error('sanitization failed');
        mocks.loadCrdtProject.mockRejectedValue(failure);

        await expect(loadProject()).rejects.toBe(failure);

        expect(createCrdtProject).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
        expect(mocks.reconcileSessionUndoForProject).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        expect(projectStore.set).not.toHaveBeenCalled();
    });

    it('should ignore an older load that resolves after a newer load', async () => {
        let resolveFirst: ((loaded: boolean) => void) | undefined;
        let resolveSecond: ((loaded: boolean) => void) | undefined;
        mocks.loadCrdtProject
            .mockImplementationOnce(
                () =>
                    new Promise<boolean>((resolve) => {
                        resolveFirst = resolve;
                    })
            )
            .mockImplementationOnce(
                () =>
                    new Promise<boolean>((resolve) => {
                        resolveSecond = resolve;
                    })
            );

        const first = loadProject();
        await vi.waitFor(() => expect(loadCrdtProject).toHaveBeenCalledTimes(1));
        const second = loadProject();
        await vi.waitFor(() => expect(loadCrdtProject).toHaveBeenCalledTimes(2));
        resolveSecond?.(true);
        await expect(second).resolves.toBe(true);
        resolveFirst?.(true);
        await expect(first).resolves.toBe(false);

        expect(projectCrdtToStores).toHaveBeenCalledTimes(1);
        expect(startCrdtAutoSave).toHaveBeenCalledTimes(1);
    });

    it('should abort before repository load when collaboration shutdown fails', async () => {
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.reject(new Error('shutdown failed')),
        });

        await expect(loadProject()).resolves.toBe(false);

        expect(loadCrdtProject).not.toHaveBeenCalled();
        expect(createCrdtProject).not.toHaveBeenCalled();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
    });

    it('does not take the unconfigured leave path while identity-transition deps are withheld', async () => {
        resetProjectIdentityTransitionDependencies();
        const leaveCollaborationSession = vi.fn(() => Promise.resolve());

        const loading = loadProject();
        let settled: boolean | 'pending' = 'pending';
        void loading.then((value) => {
            settled = value;
        });
        await Promise.resolve();
        await Promise.resolve();

        expect(settled).toBe('pending');
        expect(loadCrdtProject).not.toHaveBeenCalled();

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession,
            resumeDurableAssetOwnerHandoffsAfterProjectLoad: mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad,
        });

        await expect(loading).resolves.toBe(true);
        expect(leaveCollaborationSession).toHaveBeenCalledOnce();
        expect(loadCrdtProject).toHaveBeenCalledOnce();
    });

    it('removes validated legacy chord data only after its restore action commits', async () => {
        let resolveCommit: (() => void) | undefined;
        const remove = vi.fn();
        const action = {
            type: 'restoreChordTrackState' as const,
            payload: {
                expected: { enabled: false, events: [] },
                replacement: { enabled: true, events: [] },
            },
        };
        mocks.readLegacyChordTrackMigration.mockReturnValue({ action, remove });
        mocks.executeAppAction.mockReturnValue(
            new Promise<void>((resolve) => {
                resolveCommit = resolve;
            })
        );

        const loading = loadProject();
        await vi.waitFor(() => expect(executeAppAction).toHaveBeenCalledOnce());
        expect(mocks.executeAppAction.mock.calls[0]?.[0]).toEqual(action);
        expect(mocks.executeAppAction.mock.calls[0]?.[1]).toMatchObject({
            skipMacroRecording: true,
            skipUndo: true,
        });
        expect(mocks.executeAppAction.mock.calls[0]?.[1]?.shouldExecute).toBeTypeOf('function');
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        resolveCommit?.();

        await expect(loading).resolves.toBe(true);
        expect(persistCrdtProject).toHaveBeenCalledOnce();
        expect(remove).toHaveBeenCalledOnce();
    });

    it('does not read or overwrite legacy chord data when CRDT truth already exists', async () => {
        mocks.getCrdtDoc.mockReturnValue({ tracks: { tracks: [] }, chordTrack: { enabled: false, events: {} } });

        await expect(loadProject()).resolves.toBe(true);

        expect(mocks.readLegacyChordTrackMigration).not.toHaveBeenCalled();
        expect(executeAppAction).not.toHaveBeenCalled();
    });

    it('preserves legacy chord data when the CRDT restore commit fails', async () => {
        const failure = new Error('commit failed');
        const remove = vi.fn();
        mocks.readLegacyChordTrackMigration.mockReturnValue({
            action: {
                type: 'restoreChordTrackState',
                payload: {
                    expected: { enabled: false, events: [] },
                    replacement: { enabled: true, events: [] },
                },
            },
            remove,
        });
        mocks.executeAppAction.mockRejectedValue(failure);

        await expect(loadProject()).rejects.toBe(failure);
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
    });

    it('preserves legacy chord data when durable CRDT persistence fails', async () => {
        const failure = new Error('persistence failed');
        const remove = vi.fn();
        mocks.readLegacyChordTrackMigration.mockReturnValue({
            action: {
                type: 'restoreChordTrackState',
                payload: {
                    expected: { enabled: false, events: [] },
                    replacement: { enabled: true, events: [] },
                },
            },
            remove,
        });
        mocks.persistCrdtProject.mockRejectedValue(failure);

        await expect(loadProject()).rejects.toBe(failure);
        expect(remove).not.toHaveBeenCalled();
    });

    it('invalidates owner recovery authority when a newer project transition supersedes the loaded identity', async () => {
        const recoveryGate = Promise.withResolvers<void>();
        let recoveryAuthority: { ownerId: string; isCurrent: () => boolean; signal: AbortSignal } | undefined;
        mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad.mockImplementationOnce((authority) => {
            recoveryAuthority = authority;
            return recoveryGate.promise;
        });

        const loading = loadProject();
        await vi.waitFor(() => expect(recoveryAuthority?.isCurrent()).toBe(true));
        const newerLoad = runProjectLoadTransaction({ yieldToInFlight: true });
        await newerLoad.prepare();
        newerLoad.activate();

        expect(recoveryAuthority?.isCurrent()).toBe(false);
        expect(recoveryAuthority?.signal.aborted).toBe(true);
        recoveryGate.resolve();
        await expect(loading).resolves.toBe(false);
    });

    it('reports a superseded load rather than a boot failure when a project transition breaks the identity migration', async () => {
        const migrationGate = Promise.withResolvers<boolean>();
        mocks.migrateActiveProjectIdentity.mockReturnValueOnce(migrationGate.promise);

        const loading = loadProject();
        await vi.waitFor(() => expect(mocks.migrateActiveProjectIdentity).toHaveBeenCalledTimes(1));

        // The user picks another legacy project off the LaunchScreen while the
        // boot restore's migration is persisting. That transition republishes
        // `projectMeta` wholesale, so the migration finds no canonical identity
        // and nothing it recognises as a successor, and throws.
        const newerLoad = runProjectLoadTransaction({ yieldToInFlight: true });
        await newerLoad.prepare();
        newerLoad.activate();
        migrationGate.reject(new Error('Minted project identity did not survive persistence'));

        await expect(loading).resolves.toBe(false);
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('fails the load when the identity migration throws and this project is still the current one', async () => {
        const failure = new Error('Minted project identity did not survive persistence');
        mocks.migrateActiveProjectIdentity.mockRejectedValueOnce(failure);

        await expect(loadProject()).rejects.toBe(failure);

        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('cancels a prepared buffer candidate when a newer project load supersedes it before publication', async () => {
        mocks.prepareCachedAudioBuffersFromIdb.mockImplementationOnce(async () => {
            const newerLoad = runProjectLoadTransaction();
            await newerLoad.prepare();
            newerLoad.activate();
            return { cancel: mocks.cancelPreparedBuffers, publish: vi.fn() };
        });

        await expect(loadProject()).resolves.toBe(false);

        expect(mocks.cancelPreparedBuffers).toHaveBeenCalledOnce();
        expect(projectCrdtToStores).not.toHaveBeenCalled();
    });

    it('stops autosave, stops playback, and tears down audio graph and plugins before committing an explicit directory load', async () => {
        const events: string[] = [];
        mocks.stopActiveAutoSave.mockImplementationOnce(() => {
            events.push('stop-autosave');
        });
        mocks.stopPlayback.mockImplementationOnce(() => {
            events.push('stop-playback');
            return Promise.resolve();
        });
        mocks.resetAudioGraph.mockImplementationOnce(() => {
            events.push('reset-graph');
        });
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementationOnce(() => {
            events.push('unload-plugins');
            return Promise.resolve();
        });
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                events.push('commit-document');
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);

        const commitIndex = events.indexOf('commit-document');
        expect(commitIndex).toBeGreaterThan(-1);
        expect(events.indexOf('stop-autosave')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('stop-autosave')).toBeLessThan(commitIndex);
        expect(events.indexOf('stop-playback')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('stop-playback')).toBeLessThan(commitIndex);
        expect(events.indexOf('reset-graph')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('reset-graph')).toBeLessThan(commitIndex);
        expect(events.indexOf('unload-plugins')).toBeGreaterThanOrEqual(0);
        expect(events.indexOf('unload-plugins')).toBeLessThan(commitIndex);
        expect(finalize).toHaveBeenCalledOnce();
        expect(mocks.projectCrdtToStores).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce());
        expect(mocks.ensureTrackStrips.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mocks.projectCrdtToStores.mock.invocationCallOrder[0]!
        );
        expect(mocks.ensureTrackStrips.mock.invocationCallOrder[0]!).toBeGreaterThan(
            finalize.mock.invocationCallOrder[0]!
        );
    });

    it('does not rebuild a different project when engine readiness settles after a folder load', async () => {
        let resolveReadiness: () => void = () => {};
        const readiness = new Promise<void>((resolve) => {
            resolveReadiness = resolve;
        });
        mocks.ensureAudioEngineInitialized.mockReturnValueOnce(readiness);
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);
        await vi.waitFor(() => expect(mocks.ensureAudioEngineInitialized).toHaveBeenCalledOnce());
        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();

        mocks.captureProjectRootIdentity.mockClear().mockReturnValue('replacement-root');
        resolveReadiness();
        await vi.waitFor(() => expect(mocks.captureProjectRootIdentity).toHaveBeenCalledOnce());
        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();
    });

    it('re-checks transport idle at the switch boundary and retries teardown until quiet', async () => {
        let attempts = 0;
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        mocks.isTransportIdle.mockReturnValueOnce(false).mockReturnValue(true);
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void; isQuietAtSwitch?: () => boolean }) => {
                attempts += 1;
                if (input?.isQuietAtSwitch && !input.isQuietAtSwitch()) {
                    return Promise.resolve({ status: 'transport-active' as const });
                }
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);

        expect(attempts).toBe(2);
        expect(mocks.stopPlayback).toHaveBeenCalledTimes(2);
        expect(mocks.resetAudioGraph).toHaveBeenCalledTimes(2);
        expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledTimes(2);
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('switched');
    });

    it('saves unsaved closed takes before committing an explicit directory load and warns if the save fails', async () => {
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.settledTakes.value += 1;
            return Promise.resolve();
        });
        mocks.saveProject.mockResolvedValueOnce(false);
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);

        expect(saveProject).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Recording discarded — the take could not be saved to the project you are leaving.',
            'warning'
        );
    });

    it.each(['persist', 'compact', 'migrate'] as const)(
        'clears loading and publishes projectLoadFailureStore when post-switch %s throws on a directory load',
        async (stage) => {
            const failure = new Error(`${stage} failed`);
            const finalize = vi.fn(() => Promise.resolve('authority-mismatch' as const));
            mocks.importCachedAudioBuffers.mockResolvedValueOnce({
                cancel: vi.fn(),
                publish: vi.fn(),
                persist:
                    stage === 'persist' ? vi.fn(() => Promise.reject(failure)) : vi.fn(() => Promise.resolve(true)),
            });
            if (stage === 'compact') {
                mocks.compactProject.mockRejectedValueOnce(failure);
            }
            if (stage === 'migrate') {
                mocks.migrateActiveProjectIdentity.mockRejectedValueOnce(failure);
            }
            const directory = {
                projectId: CANONICAL_PROJECT_ID,
                projectName: 'Directory project',
                createdAt: 1,
                decodedAudioBuffers: {},
                frozenAudioBuffers: {},
                media: new Map<string, Uint8Array>(),
                commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                    input?.onAuthorityReplaced?.();
                    return Promise.resolve({ status: 'replaced' as const, finalize });
                }),
            };

            await expect(
                loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
            ).rejects.toBe(failure);

            expect(projectStore.value?.loading).toBe(false);
            expect(projectLoadFailureStore.value).toMatchObject({
                projectName: 'Directory project',
                message: expect.any(String),
            });
            expect(finalize).toHaveBeenCalledOnce();
            expect(startCrdtAutoSave).not.toHaveBeenCalled();
        }
    );

    it('aborts without stopping autosave or tearing down the graph when superseded while awaiting the runtime transition lock', async () => {
        const releaseLock = await projectLoadEpoch.acquireRuntimeTransition();
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };
        const firstTransaction = runProjectLoadTransaction();
        const loading = loadProject({ directory, transaction: firstTransaction, explicit: true });
        await vi.waitFor(() => expect(mocks.importCachedAudioBuffers).toHaveBeenCalledOnce());

        // Supersede before the runtime transition lock is released.
        const secondTransaction = runProjectLoadTransaction();
        await secondTransaction.prepare();
        secondTransaction.activate();
        releaseLock();

        await expect(loading).resolves.toBe(false);
        expect(mocks.stopActiveAutoSave).not.toHaveBeenCalled();
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('restores audio graph, plugin teardown, autosave, and loading exactly once on a non-superseded refusal', async () => {
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(() =>
                Promise.resolve({ status: 'refused' as const, reason: 'authority-unavailable' as const })
            ),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).rejects.toThrow('Project directory replacement refused (authority-unavailable)');

        expect(projectStore.value?.loading).toBe(false);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('completes post-switch hydration and clears loading even when shouldProceed flips false at authority replacement', async () => {
        let proceed = true;
        mocks.importCachedAudioBuffers.mockImplementationOnce((input) => {
            let published = false;
            return Promise.resolve({
                cancel: vi.fn(),
                publish: () => {
                    if (input?.shouldContinue?.() === false) {
                        return 0;
                    }
                    published = true;
                    return 1;
                },
                persist: () => Promise.resolve(published),
            });
        });
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                // Mirrors `discardProjectChanges()` whose authority check flips false once the document identity moves.
                proceed = false;
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({
                directory,
                transaction: runProjectLoadTransaction(),
                explicit: true,
                shouldProceed: () => proceed,
            })
        ).resolves.toBe(true);

        expect(projectCrdtToStores).toHaveBeenCalledOnce();
        expect(projectStore.value?.loading).toBe(false);
        expect(mocks.activateOriginalMedia).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('restores outgoing flags, dirty state, graph, plugins, and autosave when shouldProceed flips false pre-switch with no successor transaction', async () => {
        let proceed = true;
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            dirty: false,
            loading: false,
            initialized: true,
        };
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.settledTakes.value += 1;
            return Promise.resolve();
        });
        mocks.saveProject.mockImplementationOnce(() => {
            // Simulate a failed outgoing save followed by user withdrawal before commit.
            proceed = false;
            return Promise.resolve(false);
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };

        await expect(
            loadProject({
                directory,
                transaction: runProjectLoadTransaction(),
                explicit: true,
                shouldProceed: () => proceed,
            })
        ).resolves.toBe(false);

        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.dirty).toBe(true);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('keeps a non-durable directory load open with identityPersistencePending, activates media, and skips autosave when finalize mismatches', async () => {
        const finalize = vi.fn(() => Promise.resolve('authority-mismatch' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>([['hash-1', new Uint8Array([1])]]),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);

        expect(projectStore.value?.loading).toBe(false);
        expect(projectStore.value?.identityPersistencePending).toBe(true);
        expect(mocks.activateOriginalMedia).toHaveBeenCalledWith(
            CANONICAL_PROJECT_ID,
            ['hash-1'],
            expect.any(Function)
        );
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('still clears loading and publishes projectLoadFailureStore when finalize rejects during post-switch error handling', async () => {
        const compactFailure = new Error('compact failed');
        const finalize = vi.fn(() => Promise.reject(new Error('lock manager failed')));
        mocks.compactProject.mockRejectedValueOnce(compactFailure);
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })).rejects.toBe(
            compactFailure
        );

        expect(finalize).toHaveBeenCalledOnce();
        expect(projectStore.value?.loading).toBe(false);
        expect(projectLoadFailureStore.value).toMatchObject({
            projectName: 'Directory project',
            message: expect.any(String),
        });
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('restores outgoing loading, audio graph, plugin teardown, and autosave when superseded after teardown begins', async () => {
        const firstTransaction = runProjectLoadTransaction();
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(async () => {
                // Supersede after stopPlayback, resetAudioGraph, unloadPluginsBeforeProjectSwitch, and claimLoadingTransition ran.
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                return { status: 'transport-active' as const };
            }),
        };

        await expect(loadProject({ directory, transaction: firstTransaction, explicit: true })).resolves.toBe(false);

        expect(projectStore.value?.loading).toBe(false);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('settles the abandoned directory reset when a throw occurs right after replaceCrdtProjectWithTransportStopped returns', async () => {
        const pedalFailure = new Error('pedal reset failed');
        const finalize = vi.fn(() => Promise.resolve('authority-mismatch' as const));
        mocks.forgetProjectLatchedPedals.mockImplementationOnce(() => {
            throw pedalFailure;
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })).rejects.toBe(
            pedalFailure
        );

        expect(finalize).toHaveBeenCalledOnce();
        expect(projectStore.value?.loading).toBe(false);
        expect(projectLoadFailureStore.value).toMatchObject({
            projectName: 'Directory project',
            message: expect.any(String),
        });
    });

    it('skips legacy chord track migration and persistence on a non-durable directory load', async () => {
        const remove = vi.fn();
        mocks.readLegacyChordTrackMigration.mockReturnValueOnce({
            action: { type: 'chordTrack/migrate' },
            remove,
        });
        const finalize = vi.fn(() => Promise.resolve('authority-mismatch' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>([['hash-1', new Uint8Array([1])]]),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(true);

        expect(projectStore.value?.identityPersistencePending).toBe(true);
        expect(mocks.activateOriginalMedia).toHaveBeenCalledOnce();
        expect(executeAppAction).not.toHaveBeenCalled();
        expect(persistCrdtProject).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('still settles plugin teardown and surfaces refusal when restorePreviousAudioGraph and startCrdtAutoSave throw', async () => {
        mocks.ensureTrackStrips.mockImplementationOnce(() => {
            throw new Error('strip restore failed');
        });
        mocks.startCrdtAutoSave.mockImplementationOnce(() => {
            throw new Error('autosave restart failed');
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(() =>
                Promise.resolve({ status: 'refused' as const, reason: 'authority-unavailable' as const })
            ),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).rejects.toThrow('Project directory replacement refused (authority-unavailable)');

        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(projectStore.value?.loading).toBe(false);
    });

    it('aborts without tearing down the graph or claiming loading when superseded during stopPlayback', async () => {
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            dirty: false,
            loading: false,
            initialized: true,
        };
        mocks.stopPlayback.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalled();
        expect(projectStore.value?.dirty).toBe(false);
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('restores audio graph, plugins, and autosave without claiming loading when superseded during unloadPluginsBeforeProjectSwitch', async () => {
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            dirty: false,
            loading: false,
            initialized: true,
        };
        mocks.unloadPluginsBeforeProjectSwitch.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        expect(directory.commitDocument).not.toHaveBeenCalled();
        expect(mocks.projectStoreSet).not.toHaveBeenCalled();
        expect(projectStore.value?.dirty).toBe(false);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('does not clobber a superseding transition projectStore flags or switched document runtime in restorePreSwitchState', async () => {
        const firstTransaction = runProjectLoadTransaction();
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(async () => {
                // Mirrors `newProject` / `replaceProjectData` claiming loading before awaiting `acquireRuntimeTransition`.
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                projectStore.set({
                    ...projectStore.value!,
                    loading: true,
                    initialized: false,
                });
                return { status: 'transport-active' as const };
            }),
        };

        await expect(loadProject({ directory, transaction: firstTransaction, explicit: true })).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({ loading: true, initialized: false });

        // When a non-directory successor already switched the CRDT document, skip outgoing graph/autosave restore too.
        vi.clearAllMocks();
        const secondDirectory = {
            ...directory,
            commitDocument: vi.fn(async () => {
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                mocks.captureProjectIdentity.mockReturnValue('successor-document-identity');
                projectStore.set({
                    ...projectStore.value!,
                    loading: false,
                    initialized: true,
                });
                return { status: 'transport-active' as const };
            }),
        };
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            loading: false,
            initialized: true,
        };
        mocks.captureProjectIdentity.mockReturnValue('outgoing-document-identity');

        await expect(
            loadProject({ directory: secondDirectory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();
        expect(mocks.settleProjectSwitchPluginTeardown).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('aborts without poisoning successor identityPersistencePending when superseded during finalizeDirectoryReset', async () => {
        const finalize = vi.fn(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            return 'superseded' as const;
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        expect(finalize).toHaveBeenCalledOnce();
        expect(projectStore.value?.identityPersistencePending).toBe(false);
        expect(mocks.migrateActiveProjectIdentity).not.toHaveBeenCalled();
    });

    it('stops non-directory loadProject before chord migration and autosave when getDurableProjectOwnerId returns undefined', async () => {
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            identityMigrationPending: true,
            loading: false,
            initialized: true,
        };
        mocks.readLegacyChordTrackMigration.mockReturnValueOnce({
            action: { type: 'chordTrack/migrate' },
            remove: vi.fn(),
        });

        await expect(loadProject({ transaction: runProjectLoadTransaction(), explicit: true })).resolves.toBe(false);

        expect(executeAppAction).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('handles post-switch commitDocument throws for both current and superseded loads', async () => {
        const commitFailure = new Error('commit blew up after install');
        const currentDirectory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.reject(commitFailure);
            }),
        };

        await expect(
            loadProject({ directory: currentDirectory, transaction: runProjectLoadTransaction(), explicit: true })
        ).rejects.toBe(commitFailure);
        expect(projectLoadFailureStore.value?.projectName).toBe('Directory project');

        projectLoadFailureStore.set(null);
        const supersededDirectory = {
            ...currentDirectory,
            commitDocument: vi.fn(async (input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                throw commitFailure;
            }),
        };

        await expect(
            loadProject({ directory: supersededDirectory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);
        expect(projectLoadFailureStore.value).toBeNull();
    });

    it('handles pre-switch stopPlayback throw when superseded vs current', async () => {
        const stopError = new Error('stopPlayback failed');
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };
        mocks.stopPlayback.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            throw stopError;
        });

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();

        mocks.stopPlayback.mockRejectedValueOnce(stopError);
        await expect(loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })).rejects.toBe(
            stopError
        );
    });

    it('handles directory audio preflight failure and supersession before switching', async () => {
        const mediaError = new Error('original media restore failed');
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(),
        };

        mocks.restoreOriginalMedia.mockRejectedValueOnce(mediaError);
        await expect(loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })).rejects.toBe(
            mediaError
        );

        mocks.restoreOriginalMedia.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            throw mediaError;
        });
        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        mocks.restoreOriginalMedia.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
        });
        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);
        expect(mocks.importCachedAudioBuffers).not.toHaveBeenCalled();
    });

    it('finalizes reset and aborts when superseded during compactProject or migrateActiveProjectIdentity', async () => {
        const finalize = vi.fn(() => Promise.resolve('finalized' as const));
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn((input?: { onAuthorityReplaced?: () => void }) => {
                input?.onAuthorityReplaced?.();
                return Promise.resolve({ status: 'replaced' as const, finalize });
            }),
        };

        mocks.compactProject.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
        });
        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);
        expect(finalize).toHaveBeenCalledOnce();

        mocks.migrateActiveProjectIdentity.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            return false;
        });
        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);
    });

    it('acknowledges unsaved closed takes on non-directory discard loads and returns false when loadCrdtProject throws after supersession', async () => {
        mocks.settledTakes.value += 1;
        await expect(
            loadProject({ transaction: runProjectLoadTransaction(), explicit: true, outgoingProject: 'discard' })
        ).resolves.toBe(true);
        expect(unsavedClosedTakes.hasUnsaved()).toBe(false);

        mocks.loadCrdtProject.mockImplementationOnce(async () => {
            const successor = runProjectLoadTransaction();
            await successor.prepare();
            successor.activate();
            throw new Error('crdt load failed after supersession');
        });
        await expect(loadProject({ transaction: runProjectLoadTransaction(), explicit: true })).resolves.toBe(false);
    });

    it('restores loading: false when superseded after settleClosedTakes saveProject rewrites projectStore', async () => {
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.settledTakes.value += 1;
            return Promise.resolve();
        });
        mocks.saveProject.mockImplementationOnce(() => {
            // Mirrors `saveProject` publishing updated metadata while preserving `loading: true, initialized: true`.
            projectStore.set({
                ...projectStore.value!,
                updatedAt: 12345,
                dirty: false,
            });
            unsavedClosedTakes.markSavedThrough(mocks.settledTakes.value);
            return Promise.resolve(true);
        });
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(async () => {
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                return { status: 'transport-active' as const };
            }),
        };

        await expect(
            loadProject({ directory, transaction: runProjectLoadTransaction(), explicit: true })
        ).resolves.toBe(false);

        expect(projectStore.value?.loading).toBe(false);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.settleProjectSwitchPluginTeardown).toHaveBeenCalledExactlyOnceWith('refused');
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('clears projectLoadFailureStore when a subsequent loadProject succeeds', async () => {
        projectLoadFailureStore.set({
            message: 'Previous load failed',
            projectName: 'Broken Project',
        });

        await expect(loadProject({ transaction: runProjectLoadTransaction(), explicit: true })).resolves.toBe(true);

        expect(projectLoadFailureStore.value).toBeNull();
    });

    it('restores inherited initialized: false after saveProject rewrites projectStore and shouldContinue flips false', async () => {
        mocks.projectStoreValue.value = {
            ...mocks.projectStoreValue.value,
            createdAt: 1,
            loading: false,
            initialized: true,
        };
        const olderEntered = Promise.withResolvers<void>();
        const olderShutdown = Promise.withResolvers<void>();
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => {
                olderEntered.resolve();
                return olderShutdown.promise;
            },
            resumeDurableAssetOwnerHandoffsAfterProjectLoad: mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad,
        });
        const first = newProject('First');
        await olderEntered.promise;
        expect(mocks.projectStoreValue.value).toMatchObject({ loading: true, initialized: false });

        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: () => Promise.resolve(),
            resumeDurableAssetOwnerHandoffsAfterProjectLoad: mocks.resumeDurableAssetOwnerHandoffsAfterProjectLoad,
        });
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.settledTakes.value += 1;
            return Promise.resolve();
        });
        mocks.saveProject.mockImplementationOnce(() => {
            projectStore.set({
                ...projectStore.value!,
                updatedAt: 12345,
                dirty: false,
            });
            unsavedClosedTakes.markSavedThrough(mocks.settledTakes.value);
            return Promise.resolve(true);
        });
        let keepGoing = true;
        const directory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Directory project',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(() => {
                keepGoing = false;
                return Promise.resolve({ status: 'transport-active' as const });
            }),
        };

        await expect(
            loadProject({
                directory,
                transaction: runProjectLoadTransaction(),
                explicit: true,
                shouldContinue: () => keepGoing,
            })
        ).resolves.toBe(false);

        olderShutdown.resolve();
        await expect(first).resolves.toBe(false);

        expect(mocks.projectStoreValue.value).toMatchObject({
            loading: false,
            initialized: true,
        });
    });

    it('captures retained transient flags when an overlapping directory load enters while an active claim is already loading', async () => {
        const firstEntered = Promise.withResolvers<void>();
        const firstGate = Promise.withResolvers<{ status: 'transport-active' }>();
        const firstDirectory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'First Directory',
            createdAt: 1,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(() => {
                firstEntered.resolve();
                return firstGate.promise;
            }),
        };
        const first = loadProject({
            directory: firstDirectory,
            transaction: runProjectLoadTransaction(),
            explicit: true,
        });
        await firstEntered.promise;
        expect(projectStore.value).toMatchObject({ loading: true, initialized: true });

        const secondDirectory = {
            projectId: CANONICAL_PROJECT_ID,
            projectName: 'Second Directory',
            createdAt: 2,
            decodedAudioBuffers: {},
            frozenAudioBuffers: {},
            media: new Map<string, Uint8Array>(),
            commitDocument: vi.fn(async () => {
                const successor = runProjectLoadTransaction();
                await successor.prepare();
                successor.activate();
                return { status: 'transport-active' as const };
            }),
        };
        const second = loadProject({
            directory: secondDirectory,
            transaction: runProjectLoadTransaction(),
            explicit: true,
        });
        try {
            await vi.waitFor(() => expect(mocks.importCachedAudioBuffers).toHaveBeenCalledTimes(2));
        } finally {
            firstGate.resolve({ status: 'transport-active' });
        }
        await expect(first).resolves.toBe(false);
        await expect(second).resolves.toBe(false);

        expect(projectStore.value?.loading).toBe(false);
    });
});
