import { describe, it, expect, vi, beforeEach } from 'vitest';

import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { addTrack, projectTrackToLiveStrip } from '#/modules/Arrangement/useCases';
import {
    clearRuntimeCachedAudioBuffers,
    ensureAudioEngineInitialized,
    forgetProjectLatchedPedals,
    resetAudioGraph,
} from '#/modules/AudioEngine/useCases';
import { undoHistoryStore } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    commitUndoEntry,
    createUndoEntry,
    reconcileSessionUndoForProject,
    stampSessionUndoWitness,
} from '#/modules/Command/useCases';
import {
    captureDurableDocumentWitness,
    captureProjectRootIdentity,
    compactProject,
    createCrdtProject,
    projectActionHistoryToStore,
    resetCrdtProject,
    startCrdtAutoSave,
} from '#/modules/CrdtDocument/useCases';
import { ensureTrackStrips, stopPlayback } from '#/modules/Transport/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { isCanonicalProjectId } from '../../../models/ProjectData';
import { projectDirectoryBinding } from '../../../repositories/project/projectDirectoryBinding';
import { removeProjectJson } from '../../../repositories/project/removeProjectJson';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { getDurableProjectOwnerId } from '../../getDurableProjectOwnerId';
import { approvedBranchLoss } from '../helpers/approvedBranchLoss';
import { resetModuleStoresToDefault } from '../helpers/resetModuleStoresToDefault';
import { runProjectLoadTransaction } from '../helpers/runProjectLoadTransaction';
import { unsavedClosedTakes } from '../helpers/unsavedClosedTakes';
import { newProject } from '../newProject';

type Deferred<T> = {
    promise: Promise<T>;
    resolve: (value: T) => void;
};

type MonitoredTrack = { id: string; inputMonitoring: 'on' | 'off' | 'auto'; inputId: string | null };

const pluginHostMocks = vi.hoisted(() => ({
    settleProjectSwitchPluginTeardown: vi.fn<(outcome: 'switched' | 'refused') => void>(),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

const resetMocks = vi.hoisted(() => ({
    resetCrdtProject: vi.fn(),
    finalize: vi.fn(),
}));

const branchMocks = vi.hoisted(() => ({
    lost: [] as { branchId: string; name: string }[],
}));

// `settled` counts the take commits that have settled, as the Transport does.
const takeMocks = vi.hoisted(() => ({
    state: { settled: 0 },
    saveProject: vi.fn(() => Promise.resolve(true)),
}));

const arrangementMocks = vi.hoisted(() => ({
    rearmInputMonitoring: vi.fn(),
    trackStoreValue: null as { tracks: MonitoredTrack[]; selectedTrackId: null } | null,
}));

const masterProjection = {
    acceptance: 'accepted',
    application: 'applied',
    correlation: { appRevision: 1, projectRevision: 'fixture-revision' },
    runtimeRevision: 2,
} as const;

function mockCreatedMaster() {
    const master = { id: 'fresh-master', name: 'Master', kind: 'master', outputId: 'hw_out' } as const;
    vi.mocked(addTrack, { partial: true }).mockReturnValueOnce(master);
    return master;
}

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/store/storage/createAutomergeStorage')>();
    return { ...actual, flushAutomergeStorageWrites: vi.fn(actual.flushAutomergeStorageWrites) };
});

function createDeferred<T>(): Deferred<T> {
    let resolveDeferred!: (value: T) => void;
    const promise = new Promise<T>((resolve) => {
        resolveDeferred = resolve;
    });

    return { promise, resolve: resolveDeferred };
}

// newProject imports ensureTrackStrips and stopPlayback; the reset helper hands a check built on isTransportIdle and countSettledTakes to the reset.
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    ensureTrackStrips: vi.fn(),
    isTransportIdle: vi.fn(() => true),
    stopPlayback: vi.fn(),
    countSettledTakes: () => takeMocks.state.settled,
}));

// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../saveProject/saveProject', () => ({ saveProject: takeMocks.saveProject }));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    cancelPendingAudioBufferImport: vi.fn(),
    clearRuntimeCachedAudioBuffers:
        vi.fn<typeof import('#/modules/AudioEngine/useCases').clearRuntimeCachedAudioBuffers>(),
    ensureAudioEngineInitialized: vi.fn<() => Promise<void>>(),
    forgetProjectLatchedPedals: vi.fn(),
    resetAudioGraph: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    settleProjectSwitchPluginTeardown: pluginHostMocks.settleProjectSwitchPluginTeardown,
    unloadPlugin: pluginHostMocks.unloadPlugin,
    unloadPluginsBeforeProjectSwitch: pluginHostMocks.unloadPluginsBeforeProjectSwitch,
    activateExternalPlugin: vi.fn(),
    findSupportedPlugin: vi.fn(),
    isFaustInstrumentModule: vi.fn(),
    registerFaustDSP: vi.fn(),
    resetExternalPluginRuntimeForGraphRebuild: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: vi.fn(() => 'fixture-witness'),
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    captureProjectRootIdentity: vi.fn(() => 'fixture-root'),
    captureProjectRevision: vi.fn(),
    compactProject: vi.fn().mockResolvedValue(undefined),
    createCrdtDoc: vi.fn(),
    createCrdtProject: vi.fn().mockResolvedValue(undefined),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: vi.fn(),
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    resetCrdtProject: resetMocks.resetCrdtProject,
    resetCrdtProjectAuthority: vi.fn(),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: vi.fn().mockReturnValue(() => {}),
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
    getBranchesLostOnReplacement: () => ({ lost: branchMocks.lost }),
}));

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));

vi.mock('../helpers/resetModuleStoresToDefault', () => ({
    resetModuleStoresToDefault: vi.fn(),
}));

// newProject imports runProjectLoadTransaction; activateNewProject uses projectLoadEpoch at runtime.
vi.mock('../helpers/runProjectLoadTransaction', async () => {
    const actual = await vi.importActual<typeof import('../helpers/runProjectLoadTransaction')>(
        '../helpers/runProjectLoadTransaction'
    );
    return {
        projectLoadEpoch: actual.projectLoadEpoch,
        runProjectLoadTransaction: vi.fn(() => ({
            prepare: vi.fn(() => Promise.resolve(true)),
            activate: vi.fn(() => true),
            abandon: vi.fn(),
            canActivate: () => true,
            isCurrent: () => true,
            signal: new AbortController().signal,
        })),
    };
});

// getDurableProjectOwnerId pulls getPluginById via semanticProjectIndex.
vi.mock('#/modules/Arrangement/useCases', () => ({
    addTrack: vi.fn(),
    getPluginById: vi.fn(),
    projectTrackToLiveStrip: vi.fn(),
    rearmInputMonitoring: arrangementMocks.rearmInputMonitoring,
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return arrangementMocks.trackStoreValue;
        },
    },
}));

vi.mock('#/modules/Command/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Command/useCases')>();
    return {
        ...actual,
        clearUndoHistory: vi.fn(actual.clearUndoHistory),
        reconcileSessionUndoForProject: vi.fn(actual.reconcileSessionUndoForProject),
        executeUserAppAction: vi.fn(),
        resetActionReplayAuthority: vi.fn(),
    };
});

vi.mock('../../../repositories/project/removeProjectJson', () => ({
    removeProjectJson: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

describe('newProject injectable', () => {
    beforeEach(() => {
        Container.clear();
        clearUndoHistory();
        sessionStorage.removeItem('sourdaw-undo-session');
        vi.clearAllMocks();
        branchMocks.lost = [];
        approvedBranchLoss.clear();
        vi.mocked(captureDurableDocumentWitness).mockReset().mockReturnValue('fixture-witness');
        vi.mocked(captureProjectRootIdentity).mockReset().mockReturnValue('fixture-root');
        vi.mocked(stopPlayback).mockResolvedValue(undefined);
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        takeMocks.saveProject.mockResolvedValue(true);
        pluginHostMocks.unloadPluginsBeforeProjectSwitch.mockResolvedValue(undefined);
        vi.mocked(clearRuntimeCachedAudioBuffers).mockReset().mockResolvedValue(undefined);
        vi.mocked(ensureAudioEngineInitialized).mockReset().mockResolvedValue(undefined);
        vi.mocked(addTrack).mockReset();
        vi.mocked(projectTrackToLiveStrip).mockReset().mockReturnValue(masterProjection);
        resetMocks.finalize.mockReset();
        resetMocks.finalize.mockResolvedValue('finalized');
        resetMocks.resetCrdtProject.mockReset();
        // A replacing reset always reports the point of no return, so the
        // default has to as well: every `authorityReplaced` branch depends on it.
        resetMocks.resetCrdtProject.mockImplementation((_name: string, onAuthorityReplaced?: () => void) => {
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: resetMocks.finalize });
        });
        projectLoadFailureStore.set(null);
        projectStore.set({
            ...structuredClone(defaultProjectStoreState),
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
        vi.mocked(ensureTrackStrips).mockReturnValue({ status: 'ready', externalPluginActivations: [] });
        arrangementMocks.rearmInputMonitoring.mockResolvedValue(undefined);
        arrangementMocks.trackStoreValue = null;
    });

    it('should forward to injected collaborators in fresh-project order', async () => {
        const master = mockCreatedMaster();
        const projectAtProjection = vi.fn(() => projectStore.value);
        vi.mocked(projectTrackToLiveStrip).mockImplementationOnce(() => {
            projectAtProjection();
            return masterProjection;
        });
        const activated = await newProject('Test');

        expect(activated).toBe(true);
        expect(runProjectLoadTransaction).toHaveBeenCalledTimes(1);
        expect(stopPlayback).toHaveBeenCalledTimes(1);
        expect(resetAudioGraph).toHaveBeenCalledTimes(1);
        expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledTimes(1);
        // The outgoing carries end at the switch itself, never at the teardown.
        expect(pluginHostMocks.unloadPlugin).not.toHaveBeenCalled();
        expect(pluginHostMocks.settleProjectSwitchPluginTeardown.mock.calls).toEqual([['switched']]);
        expect(resetModuleStoresToDefault).toHaveBeenCalledTimes(1);
        expect(resetModuleStoresToDefault).toHaveBeenCalledWith({ createNewMidiProbabilitySeed: true });
        expect(resetCrdtProject).toHaveBeenCalledWith('Test', expect.any(Function), expect.any(Function));
        // The fresh project owns the document from that call on, so the pedals
        // latched under the project just left are forgotten here and not at the
        // earlier graph reset, which an abort can still undo.
        expect(forgetProjectLatchedPedals).toHaveBeenCalledOnce();
        expect(vi.mocked(forgetProjectLatchedPedals).mock.invocationCallOrder[0]!).toBeGreaterThan(
            vi.mocked(resetCrdtProject).mock.invocationCallOrder[0]!
        );
        expect(compactProject).toHaveBeenCalledOnce();
        expect(createCrdtProject).not.toHaveBeenCalled();
        expect(projectActionHistoryToStore).toHaveBeenCalledTimes(1);
        expect(addTrack).toHaveBeenCalledWith({ name: 'Master', kind: 'master', select: false });
        expect(projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({ trackId: master.id });
        expect(projectAtProjection).toHaveReturnedWith(expect.objectContaining({ initialized: false, loading: true }));
        const creation = vi.mocked(addTrack).mock.invocationCallOrder[0]!;
        const drain = vi.mocked(flushAutomergeStorageWrites).mock.invocationCallOrder[0]!;
        const projection = vi.mocked(projectTrackToLiveStrip).mock.invocationCallOrder[0]!;
        expect(creation).toBeLessThan(drain);
        expect(drain).toBeLessThan(projection);
        expect(ensureTrackStrips).not.toHaveBeenCalled();
        expect(removeProjectJson).toHaveBeenCalledTimes(1);
        expect(clearRuntimeCachedAudioBuffers).toHaveBeenCalledTimes(1);
        expect(clearUndoHistory).toHaveBeenCalledTimes(1);
        expect(startCrdtAutoSave).toHaveBeenCalledTimes(1);
        // C3 — the replacement is not the durable project until the reset is
        // finalized, so autosave (which compacts) must not run before then.
        expect(resetMocks.finalize).toHaveBeenCalledOnce();
        expect(vi.mocked(compactProject).mock.invocationCallOrder[0]!).toBeLessThan(
            resetMocks.finalize.mock.invocationCallOrder[0]!
        );
        expect(resetMocks.finalize.mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(startCrdtAutoSave).mock.invocationCallOrder[0]!
        );
        expect(projectStore.value).toMatchObject({ identityPersistencePending: false });

        const remove_project_json_order = vi.mocked(removeProjectJson).mock.invocationCallOrder[0];
        const clear_audio_buffers_order = vi.mocked(clearRuntimeCachedAudioBuffers).mock.invocationCallOrder[0];
        const clear_undo_history_order = vi.mocked(clearUndoHistory).mock.invocationCallOrder[0];
        if (
            remove_project_json_order === undefined ||
            clear_audio_buffers_order === undefined ||
            clear_undo_history_order === undefined
        ) {
            throw new Error('expected removeProjectJson, clearRuntimeCachedAudioBuffers, and clearUndoHistory calls');
        }

        expect(clear_audio_buffers_order).toBeLessThan(remove_project_json_order);
        expect(clear_audio_buffers_order).toBeLessThan(clear_undo_history_order);
    });

    it('asks at the switch before a direct call deletes branches, and keeps the project on Cancel', async () => {
        branchMocks.lost = [{ branchId: 'idea', name: 'Idea' }];
        vi.mocked(confirmUser).mockResolvedValue(false);

        await expect(newProject('Unasked project')).resolves.toBe(false);

        expect(confirmUser).toHaveBeenCalledOnce();
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(resetMocks.finalize).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ name: 'Existing Project', initialized: true, loading: false });
    });

    it('replaces the project from a direct call once the user chose to delete the branches', async () => {
        mockCreatedMaster();
        branchMocks.lost = [{ branchId: 'idea', name: 'Idea' }];
        vi.mocked(confirmUser).mockResolvedValue(true);

        await expect(newProject('Approved project')).resolves.toBe(true);

        expect(confirmUser).toHaveBeenCalledOnce();
        expect(projectStore.value).toMatchObject({ name: 'Approved project' });
    });

    it('waits for audio readiness before activating, replacing authority or exposing the fresh Master', async () => {
        const master = mockCreatedMaster();
        const enrollment = createDeferred<void>();
        const prepare = vi.fn().mockResolvedValue(true);
        const activate = vi.fn(() => true);
        vi.mocked(runProjectLoadTransaction).mockReturnValueOnce({
            prepare,
            activate,
            abandon: vi.fn(),
            canActivate: () => true,
            isCurrent: () => true,
            signal: new AbortController().signal,
        });
        vi.mocked(ensureAudioEngineInitialized).mockReturnValueOnce(enrollment.promise);

        const activation = newProject('Awaiting Audio Project');
        try {
            await vi.waitFor(() => expect(ensureAudioEngineInitialized).toHaveBeenCalledOnce());
            expect(prepare).toHaveBeenCalledOnce();
            expect(activate).not.toHaveBeenCalled();
            expect(stopPlayback).not.toHaveBeenCalled();
            expect(resetAudioGraph).not.toHaveBeenCalled();
            expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
            expect(resetCrdtProject).not.toHaveBeenCalled();
            expect(projectTrackToLiveStrip).not.toHaveBeenCalled();
            expect(projectStore.value).toMatchObject({ name: 'Existing Project', initialized: false, loading: true });
        } finally {
            enrollment.resolve(undefined);
        }

        await expect(activation).resolves.toBe(true);
        expect(activate).toHaveBeenCalledOnce();
        expect(projectTrackToLiveStrip).toHaveBeenCalledExactlyOnceWith({ trackId: master.id });
        expect(projectStore.value).toMatchObject({ name: 'Awaiting Audio Project', initialized: true, loading: false });
    });

    it('preserves the project and undo ownership when initializing audio rejects', async () => {
        mockCreatedMaster();
        vi.mocked(ensureAudioEngineInitialized).mockRejectedValueOnce(new Error('Metering worklet unavailable'));

        await expect(newProject('Project without initial audio')).resolves.toBe(true);

        expect(projectTrackToLiveStrip).not.toHaveBeenCalled();
        expect(reconcileSessionUndoForProject).toHaveBeenCalledExactlyOnceWith({
            projectId: projectStore.value?.projectId,
            captureWitness: captureDurableDocumentWitness,
        });
        expect(compactProject).toHaveBeenCalledOnce();
        expect(resetMocks.finalize).toHaveBeenCalledOnce();
        expect(projectStore.value).toMatchObject({
            name: 'Project without initial audio',
            loading: false,
            initialized: true,
            identityPersistencePending: false,
        });
    });

    it('leaves a newer project in place when superseded while waiting for audio', async () => {
        const enrollment = createDeferred<void>();
        const owner = new AbortController();
        const olderAbandon = vi.fn();
        vi.mocked(runProjectLoadTransaction).mockReturnValueOnce({
            prepare: vi.fn().mockResolvedValue(true),
            activate: () => !owner.signal.aborted,
            abandon: olderAbandon,
            canActivate: () => !owner.signal.aborted,
            isCurrent: () => !owner.signal.aborted,
            signal: owner.signal,
        });
        vi.mocked(ensureAudioEngineInitialized).mockReturnValueOnce(enrollment.promise);

        const older = newProject('Waiting older project');
        try {
            await vi.waitFor(() => expect(ensureAudioEngineInitialized).toHaveBeenCalledOnce());
            owner.abort();
            await expect(newProject('Newer project')).resolves.toBe(true);
        } finally {
            enrollment.resolve(undefined);
        }
        await expect(older).resolves.toBe(false);

        expect(olderAbandon).toHaveBeenCalledOnce();
        expect(resetCrdtProject).toHaveBeenCalledExactlyOnceWith(
            'Newer project',
            expect.any(Function),
            expect.any(Function)
        );
        expect(projectStore.value).toMatchObject({ name: 'Newer project', initialized: true, loading: false });
    });

    it('skips the Master projection when the initial project writes fail to drain', async () => {
        mockCreatedMaster();
        vi.mocked(flushAutomergeStorageWrites).mockImplementationOnce(() => {
            throw new Error('Initial writes were refused');
        });

        await expect(newProject('Degraded project')).resolves.toBe(true);

        expect(projectTrackToLiveStrip).not.toHaveBeenCalled();
        expect(reconcileSessionUndoForProject).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ initialized: true, loading: false });
    });

    it.each([
        { acceptance: 'rejected', application: 'not-applied', reason: 'Master revision was refused' },
        {
            ...masterProjection,
            application: 'needs-reconcile',
            compensation: 'failed',
            reason: 'Master output needs repair',
        },
    ] as const)(
        'keeps workspace readiness and undo ownership with a $application Master projection',
        async (outcome) => {
            mockCreatedMaster();
            vi.mocked(projectTrackToLiveStrip).mockReturnValueOnce(outcome);

            await expect(newProject('Degraded project')).resolves.toBe(true);

            expect(projectTrackToLiveStrip).toHaveBeenCalledOnce();
            expect(reconcileSessionUndoForProject).toHaveBeenCalledExactlyOnceWith({
                projectId: projectStore.value?.projectId,
                captureWitness: captureDurableDocumentWitness,
            });
            expect(resetMocks.finalize).toHaveBeenCalledOnce();
            expect(projectStore.value).toMatchObject({ initialized: true, loading: false });
        }
    );

    it('awaits material retirement before durable identity removal and history transition', async () => {
        const retirement = createDeferred<void>();
        vi.mocked(clearRuntimeCachedAudioBuffers).mockReturnValueOnce(retirement.promise);
        const activation = newProject('Retiring Project');
        await vi.waitFor(() => expect(clearRuntimeCachedAudioBuffers).toHaveBeenCalledOnce());
        try {
            expect(resetCrdtProject).toHaveBeenCalledOnce();
            expect(removeProjectJson).not.toHaveBeenCalled();
            expect(clearUndoHistory).not.toHaveBeenCalled();
            expect(projectActionHistoryToStore).not.toHaveBeenCalled();
            expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
            expect(resetMocks.finalize).not.toHaveBeenCalled();
            expect(startCrdtAutoSave).not.toHaveBeenCalled();
        } finally {
            retirement.resolve(undefined);
        }
        await expect(activation).resolves.toBe(true);
        expect(removeProjectJson).toHaveBeenCalledOnce();
        expect(clearUndoHistory).toHaveBeenCalledOnce();
        expect(vi.mocked(clearRuntimeCachedAudioBuffers).mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(removeProjectJson).mock.invocationCallOrder[0]!
        );
        expect(vi.mocked(removeProjectJson).mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(clearUndoHistory).mock.invocationCallOrder[0]!
        );
    });

    it('clears the outgoing history and stamps the freshly installed project during its first compaction', async () => {
        const {
            captureDurableDocumentWitness: captureWitness,
            captureProjectRootIdentity: captureRootIdentity,
            createCrdtDoc,
            registerCrdtStorageRuntime,
            removeCrdtDoc,
        } = await vi.importActual<typeof import('#/modules/CrdtDocument/useCases')>('#/modules/CrdtDocument/useCases');
        const outgoingId = 'outgoing-project';
        reconcileSessionUndoForProject({ projectId: outgoingId, captureWitness });
        commitUndoEntry(
            createUndoEntry(
                'Outgoing edit',
                { type: 'setTrackColor', payload: { trackId: 'old', color: '#2468ac' } },
                null,
                'manual'
            )
        );
        expect(undoHistoryStore.value?.past.map((entry) => entry.label)).toEqual(['Outgoing edit']);

        vi.mocked(captureProjectRootIdentity).mockImplementation(captureRootIdentity);
        vi.mocked(captureDurableDocumentWitness).mockImplementation(captureWitness);
        resetMocks.resetCrdtProject.mockImplementationOnce((_name: string, onAuthorityReplaced?: () => void) => {
            removeCrdtDoc('root');
            createCrdtDoc('root');
            registerCrdtStorageRuntime();
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: resetMocks.finalize });
        });
        let firstWitness: string | undefined;
        vi.mocked(compactProject).mockImplementationOnce(async () => {
            flushAutomergeStorageWrites();
            stampSessionUndoWitness();
            firstWitness = sessionStorage.getItem('sourdaw-undo-session') ?? undefined;
        });

        try {
            await expect(newProject('Fresh project')).resolves.toBe(true);

            const publishedProjectId = projectStore.value?.projectId;
            expect(isCanonicalProjectId(publishedProjectId)).toBe(true);
            expect(publishedProjectId).not.toEqual(outgoingId);
            expect(undoHistoryStore.value).toEqual({ past: [], future: [] });
            expect(reconcileSessionUndoForProject).toHaveBeenLastCalledWith({
                projectId: publishedProjectId,
                captureWitness: captureDurableDocumentWitness,
            });
            expect(firstWitness).toBeDefined();
            expect(JSON.parse(firstWitness!)).toEqual({
                projectId: publishedProjectId,
                witness: captureWitness(),
                past: [],
                future: [],
            });
        } finally {
            flushAutomergeStorageWrites();
            configureAutomergeStoragePort(null);
            removeCrdtDoc('root');
        }
    });

    it('does not bind an identity when metadata did not install it', async () => {
        const set = projectStore.set.bind(projectStore);
        const publish = vi.spyOn(projectStore, 'set').mockImplementation((state) => {
            if (state?.name !== 'Unpublished project') {
                set(state);
            }
        });
        try {
            await expect(newProject('Unpublished project')).resolves.toBe(true);

            expect(projectStore.value?.name).toBe('Existing Project');
            expect(clearUndoHistory).toHaveBeenCalledOnce();
            expect(reconcileSessionUndoForProject).not.toHaveBeenCalled();
        } finally {
            publish.mockRestore();
        }
    });

    it('does not project the Master or bind history if a different root was installed during material retirement', async () => {
        mockCreatedMaster();
        vi.mocked(clearRuntimeCachedAudioBuffers).mockImplementationOnce(async () => {
            vi.mocked(captureProjectRootIdentity).mockReturnValue('replacement-root');
        });

        await expect(newProject('Superseded committed project')).resolves.toBe(true);

        expect(projectTrackToLiveStrip).not.toHaveBeenCalled();
        expect(reconcileSessionUndoForProject).not.toHaveBeenCalled();
    });

    it('mints unique canonical identities for projects created in the same millisecond', async () => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
        try {
            await expect(newProject('First')).resolves.toBe(true);
            const firstProjectId = projectStore.value?.projectId;

            await expect(newProject('Second')).resolves.toBe(true);
            const secondProjectId = projectStore.value?.projectId;

            expect(isCanonicalProjectId(firstProjectId)).toBe(true);
            expect(isCanonicalProjectId(secondProjectId)).toBe(true);
            expect(secondProjectId).not.toBe(firstProjectId);
        } finally {
            now.mockRestore();
        }
    });

    it('does not replace authority when superseded during native teardown', async () => {
        const unloading = createDeferred<void>();
        let isCurrent = true;
        vi.mocked(runProjectLoadTransaction).mockReturnValueOnce({
            prepare: vi.fn().mockResolvedValue(true),
            activate: vi.fn().mockReturnValue(true),
            abandon: vi.fn(),
            canActivate: () => isCurrent,
            isCurrent: () => isCurrent,
            signal: new AbortController().signal,
        });
        pluginHostMocks.unloadPluginsBeforeProjectSwitch.mockReturnValueOnce(unloading.promise);
        const activation = newProject('Older Project');
        await vi.waitFor(() => expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce());
        isCurrent = false;
        unloading.resolve(undefined);
        await expect(activation).resolves.toBe(false);
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        // The player stays in the old project, whose graph is rebuilt above, so
        // a damper still held must survive the abandoned activation.
        expect(forgetProjectLatchedPedals).not.toHaveBeenCalled();
        expect(clearUndoHistory).not.toHaveBeenCalled();
        expect(reconcileSessionUndoForProject).not.toHaveBeenCalled();
    });

    // Choosing the open project's Recent entry starts no transaction of its own,
    // so a New that has already activated stays current: only its caller's
    // check can tell it the user chose to stay.
    it('hands the previous project back when its caller withdraws it during native teardown', async () => {
        const unloading = createDeferred<void>();
        let isStillChosen = true;
        pluginHostMocks.unloadPluginsBeforeProjectSwitch.mockReturnValueOnce(unloading.promise);
        const activation = newProject('Withdrawn Project', { shouldProceed: () => isStillChosen });
        await vi.waitFor(() => expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce());
        isStillChosen = false;
        unloading.resolve(undefined);

        await expect(activation).resolves.toBe(false);
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        // The rebuild reactivates the outgoing plugins from the live state the
        // teardown carried, which the unkeyed unload would have dropped.
        expect(pluginHostMocks.unloadPlugin).not.toHaveBeenCalled();
        expect(pluginHostMocks.settleProjectSwitchPluginTeardown.mock.calls).toEqual([['refused']]);
        expect(pluginHostMocks.settleProjectSwitchPluginTeardown.mock.invocationCallOrder[0]!).toBeGreaterThan(
            vi.mocked(ensureTrackStrips).mock.invocationCallOrder[0]!
        );
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(projectStore.value).toMatchObject({
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
    });

    it('does not activate a project its caller withdrew before it began', async () => {
        await expect(newProject('Withdrawn Project', { shouldProceed: () => false })).resolves.toBe(false);

        expect(stopPlayback).not.toHaveBeenCalled();
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ name: 'Existing Project', loading: false, initialized: true });
    });

    it('bails before teardown when its caller withdraws it during stopPlayback', async () => {
        const playbackStop = createDeferred<void>();
        let isStillChosen = true;
        vi.mocked(stopPlayback).mockReturnValueOnce(playbackStop.promise);

        const activation = newProject('Withdrawn Project', { shouldProceed: () => isStillChosen });
        await vi.waitFor(() => expect(stopPlayback).toHaveBeenCalledOnce());
        isStillChosen = false;
        playbackStop.resolve(undefined);

        await expect(activation).resolves.toBe(false);
        expect(resetAudioGraph).not.toHaveBeenCalled();
        expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
        expect(pluginHostMocks.unloadPlugin).not.toHaveBeenCalled();
        expect(resetCrdtProject).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ name: 'Existing Project', loading: false, initialized: true });
    });

    it('hands the reset a switch check that reads its caller withdrawal', async () => {
        let isStillChosen = true;
        resetMocks.resetCrdtProject.mockImplementationOnce(
            (_name: string, _onAuthorityReplaced?: () => void, isQuietAtSwitch?: () => boolean) => {
                isStillChosen = false;
                if (isQuietAtSwitch?.() === false) {
                    return Promise.resolve({ status: 'transport-active' });
                }
                return Promise.resolve({ status: 'replaced', finalize: resetMocks.finalize });
            }
        );

        await expect(newProject('Withdrawn Project', { shouldProceed: () => isStillChosen })).resolves.toBe(false);

        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(forgetProjectLatchedPedals).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ name: 'Existing Project', loading: false, initialized: true });
    });

    // A Play or Record pressed while the reset awaits its durable steps is
    // rolling at the switch, and only the reset can see that; it refuses, and
    // this caller stops the transport and asks again.
    it('stops the transport and asks again when the reset finds it rolling', async () => {
        resetMocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(newProject('Quiet Project')).resolves.toBe(true);

        expect(resetCrdtProject).toHaveBeenCalledTimes(2);
        expect(vi.mocked(resetCrdtProject).mock.calls[1]![0]).toBe('Quiet Project');
        expect(stopPlayback).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = vi.mocked(resetCrdtProject).mock.invocationCallOrder;
        expect(vi.mocked(stopPlayback).mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(vi.mocked(stopPlayback).mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(forgetProjectLatchedPedals).toHaveBeenCalledOnce();
    });

    it('saves a take that its own first stop commits before the switch', async () => {
        vi.mocked(stopPlayback).mockImplementationOnce(() => {
            takeMocks.state.settled++;
            return Promise.resolve();
        });

        await expect(newProject('Quiet Project')).resolves.toBe(true);

        expect(takeMocks.saveProject).toHaveBeenCalledOnce();
        expect(takeMocks.saveProject.mock.invocationCallOrder[0]!).toBeLessThan(
            vi.mocked(resetCrdtProject).mock.invocationCallOrder[0]!
        );
    });

    it('acknowledges a take that closes while it discards the outgoing project, without saving it', async () => {
        vi.mocked(stopPlayback).mockImplementationOnce(() => {
            takeMocks.state.settled++;
            return Promise.resolve();
        });

        await expect(newProject('Untitled Project', { outgoingProject: 'discard' })).resolves.toBe(true);

        expect(takeMocks.saveProject).not.toHaveBeenCalled();
        expect(resetCrdtProject).toHaveBeenCalledOnce();
        const [, , isTransportQuiet] = vi.mocked(resetCrdtProject).mock.calls[0]!;
        expect(isTransportQuiet?.()).toBe(true);
    });

    it('resets the audio graph and unloads the plugins again before asking again after a refused reset', async () => {
        resetMocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(newProject('Quiet Project')).resolves.toBe(true);

        expect(resetAudioGraph).toHaveBeenCalledTimes(2);
        expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = vi.mocked(resetCrdtProject).mock.invocationCallOrder;
        expect(vi.mocked(resetAudioGraph).mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(vi.mocked(resetAudioGraph).mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(pluginHostMocks.unloadPluginsBeforeProjectSwitch.mock.invocationCallOrder[1]!).toBeLessThan(
            secondReset!
        );
    });

    it('keeps stopping and asking until the reset finds the transport idle', async () => {
        resetMocks.resetCrdtProject
            .mockResolvedValueOnce({ status: 'transport-active' })
            .mockResolvedValueOnce({ status: 'transport-active' });

        await expect(newProject('Quiet Project')).resolves.toBe(true);

        expect(resetCrdtProject).toHaveBeenCalledTimes(3);
        expect(stopPlayback).toHaveBeenCalledTimes(3);
    });

    it('does not replace authority when superseded while the refused roll is being stopped', async () => {
        const extraStop = createDeferred<undefined>();
        let isCurrent = true;
        vi.mocked(runProjectLoadTransaction).mockReturnValueOnce({
            prepare: vi.fn().mockResolvedValue(true),
            activate: vi.fn().mockReturnValue(true),
            abandon: vi.fn(),
            canActivate: () => isCurrent,
            isCurrent: () => isCurrent,
            signal: new AbortController().signal,
        });
        resetMocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        vi.mocked(stopPlayback).mockResolvedValueOnce(undefined).mockReturnValueOnce(extraStop.promise);

        const activation = newProject('Older Project');
        await vi.waitFor(() => expect(stopPlayback).toHaveBeenCalledTimes(2));
        isCurrent = false;
        extraStop.resolve(undefined);

        await expect(activation).resolves.toBe(false);
        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        expect(forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('hands the previous project back when the stop after a refused reset rejects', async () => {
        resetMocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        vi.mocked(stopPlayback)
            .mockResolvedValueOnce(undefined)
            .mockRejectedValueOnce(new Error('recorder flush failed'));

        await expect(newProject('Quiet Project')).resolves.toBe(false);

        expect(resetCrdtProject).toHaveBeenCalledOnce();
        expect(forgetProjectLatchedPedals).not.toHaveBeenCalled();
        expect(resetMocks.finalize).not.toHaveBeenCalled();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(projectStore.value).toMatchObject({
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
    });

    it('keeps previous authority and restores its graph when native plugin teardown fails', async () => {
        pluginHostMocks.unloadPluginsBeforeProjectSwitch.mockRejectedValueOnce(new Error('native teardown failed'));
        await expect(newProject('Test')).resolves.toBe(false);
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
    });

    it('restores the previous project when authority reset fails before commit', async () => {
        vi.mocked(resetCrdtProject).mockImplementationOnce(() => {
            throw new Error('CRDT setup failed');
        });

        const activated = await newProject('Broken Project');

        expect(activated).toBe(false);
        expect(projectStore.value).toMatchObject({
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
        expect(clearRuntimeCachedAudioBuffers).not.toHaveBeenCalled();
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('leaves the previous project dirty when a take its stop committed was not saved and the reset then fails', async () => {
        vi.mocked(stopPlayback).mockImplementationOnce(() => {
            // `loading` hides this commit from `markDirty`, as the take's own commit is.
            expect(projectStore.value?.loading).toBe(true);
            takeMocks.state.settled++;
            return Promise.resolve();
        });
        takeMocks.saveProject.mockResolvedValue(false);
        vi.mocked(resetCrdtProject).mockImplementationOnce(() => {
            throw new Error('CRDT setup failed');
        });

        await expect(newProject('Broken Project')).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Existing Project',
            loading: false,
            dirty: true,
        });
    });

    it('leaves the previous project clean when its save kept the take and the reset then fails', async () => {
        vi.mocked(stopPlayback).mockImplementationOnce(() => {
            takeMocks.state.settled++;
            return Promise.resolve();
        });
        takeMocks.saveProject.mockImplementation(() => {
            unsavedClosedTakes.markSavedThrough(takeMocks.state.settled);
            return Promise.resolve(true);
        });
        vi.mocked(resetCrdtProject).mockImplementationOnce(() => {
            throw new Error('CRDT setup failed');
        });

        await expect(newProject('Broken Project')).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({ name: 'Existing Project', loading: false, dirty: false });
    });

    // C1 — every refusal is decided before the switch, so the previous project
    // is still the live one and this is an ordinary abort.
    it('hands the previous project back when the reset is refused', async () => {
        vi.mocked(resetCrdtProject).mockResolvedValueOnce({ status: 'refused', reason: 'session-active' });

        await expect(newProject('Refused Project')).resolves.toBe(false);

        expect(projectStore.value).toMatchObject({
            name: 'Existing Project',
            loading: false,
            initialized: true,
        });
        expect(ensureTrackStrips).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(compactProject).not.toHaveBeenCalled();
        expect(resetMocks.finalize).not.toHaveBeenCalled();
        expect(projectLoadFailureStore.value).toBeNull();
    });

    it('re-arms input monitoring for an on track after restoring the previous project', async () => {
        vi.mocked(resetCrdtProject).mockResolvedValueOnce({ status: 'refused', reason: 'session-active' });
        arrangementMocks.trackStoreValue = {
            tracks: [
                { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
                { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
            ],
            selectedTrackId: null,
        };

        await expect(newProject('Refused Project')).resolves.toBe(false);

        // The reset released the capture and the abort rebuilt the previous
        // project's strips, so the restore hands the previous project's tracks
        // to the shared re-arm law — the single predicate that arms the 'on'
        // track and leaves the 'off' track alone.
        expect(arrangementMocks.rearmInputMonitoring).toHaveBeenCalledOnce();
        expect(arrangementMocks.rearmInputMonitoring).toHaveBeenCalledWith([
            { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
            { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
        ]);
    });

    it('does not re-arm when the previous graph restoration fails', async () => {
        vi.mocked(resetCrdtProject).mockResolvedValueOnce({ status: 'refused', reason: 'session-active' });
        arrangementMocks.trackStoreValue = {
            tracks: [{ id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' }],
            selectedTrackId: null,
        };
        vi.mocked(ensureTrackStrips).mockImplementationOnce(() => {
            throw new Error('strip rebuild failed');
        });

        await expect(newProject('Refused Project')).resolves.toBe(false);

        expect(arrangementMocks.rearmInputMonitoring).not.toHaveBeenCalled();
    });

    /**
     * C4 — past the point of no return the previous project is out of the
     * repository and out of the stores. Rebuilding its graph would only look
     * like a recovery, and restarting autosave would compact the empty project
     * over the user's own on disk, so the failure gets its own surface instead.
     */
    it('publishes a failure instead of a recovery when a step throws past the switch', async () => {
        vi.mocked(resetCrdtProject).mockImplementationOnce((_name, onAuthorityReplaced) => {
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: resetMocks.finalize });
        });
        vi.mocked(forgetProjectLatchedPedals).mockImplementationOnce(() => {
            throw new Error('latched pedal bookkeeping failed');
        });

        await expect(newProject('Lost Project')).resolves.toBe(false);

        expect(projectLoadFailureStore.value).toMatchObject({ projectName: 'Lost Project' });
        expect(ensureTrackStrips).not.toHaveBeenCalled();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();
        expect(projectStore.value).toMatchObject({ loading: true, initialized: false });
        // The marker is settled on every path past the switch, this one
        // included: an unsettled marker is what the next boot would have to
        // classify, and what would refuse the session's next reset.
        expect(resetMocks.finalize).toHaveBeenCalledOnce();
    });

    it('opens the new project and warns when the previous folder cannot be forgotten', async () => {
        mockCreatedMaster();
        vi.spyOn(projectDirectoryBinding, 'clearLastProjectDirectoryBinding').mockRejectedValueOnce(
            new Error('IndexedDB unavailable')
        );

        await expect(newProject('Test')).resolves.toBe(true);

        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'New project opened, but this browser could not update its startup folder.',
            'warning'
        );
    });

    /**
     * C6 — the first activation left the reset unfinalized. A second New
     * Project in the same session is an ordinary reset: it runs the whole
     * sequence again and finalizes, rather than being turned away.
     */
    it('activates a second project in the same session after the first reset could not finalize', async () => {
        vi.mocked(compactProject).mockRejectedValueOnce(new Error('initial compaction failed'));
        resetMocks.finalize.mockResolvedValueOnce('authority-mismatch');

        await expect(newProject('Unpersisted Project')).resolves.toBe(true);
        await expect(newProject('Second Project')).resolves.toBe(true);

        expect(resetCrdtProject).toHaveBeenCalledTimes(2);
        expect(resetMocks.finalize).toHaveBeenCalledTimes(2);
        expect(projectStore.value).toMatchObject({ name: 'Second Project', identityPersistencePending: false });
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    // C2 — a failed initial snapshot means nothing of the replacement reached
    // storage, so the reset cannot finalize and autosave must stay stopped:
    // starting it would compact this project over the user's own on disk.
    it('completes the committed project when initial compaction rejects after authority swaps', async () => {
        let activeAuthority = 'Existing Project';
        vi.mocked(resetCrdtProject).mockImplementationOnce((name) => {
            activeAuthority = name;
            return Promise.resolve({ status: 'replaced', finalize: resetMocks.finalize });
        });
        resetMocks.finalize.mockResolvedValue('authority-mismatch');
        vi.mocked(compactProject).mockImplementationOnce(() => {
            expect(activeAuthority).toBe('Degraded Project');
            return Promise.reject(new Error('initial compaction failed'));
        });

        const activated = await newProject('Degraded Project');

        expect(activated).toBe(true);
        expect(activeAuthority).toBe('Degraded Project');
        expect(resetModuleStoresToDefault).toHaveBeenCalledOnce();
        expect(projectStore.value).toMatchObject({
            name: 'Degraded Project',
            loading: false,
            initialized: true,
            identityPersistencePending: true,
        });
        expect(resetMocks.finalize).toHaveBeenCalledOnce();
        expect(startCrdtAutoSave).not.toHaveBeenCalled();

        const authorityOrder = vi.mocked(resetCrdtProject).mock.invocationCallOrder[0];
        const compactionOrder = vi.mocked(compactProject).mock.invocationCallOrder[0];
        const storeResetOrder = vi.mocked(resetModuleStoresToDefault).mock.invocationCallOrder[0];
        if (authorityOrder === undefined || compactionOrder === undefined || storeResetOrder === undefined) {
            throw new Error('expected authority, compaction, and project publication calls');
        }
        expect(storeResetOrder).toBeGreaterThan(authorityOrder);
        expect(compactionOrder).toBeGreaterThan(storeResetOrder);
    });

    it('keeps committed project authority published when a newer preparation fails during compaction', async () => {
        const compaction = createDeferred<void>();
        let latestTransition = 1;
        vi.mocked(runProjectLoadTransaction)
            .mockReturnValueOnce({
                prepare: vi.fn().mockResolvedValue(true),
                activate: vi.fn().mockReturnValue(true),
                abandon: vi.fn(),
                canActivate: () => latestTransition === 1,
                isCurrent: () => latestTransition === 1,
                signal: new AbortController().signal,
            })
            .mockReturnValueOnce({
                prepare: vi.fn().mockImplementation(() => {
                    latestTransition = 2;
                    return Promise.reject(new Error('newer preparation failed'));
                }),
                activate: vi.fn().mockReturnValue(false),
                abandon: vi.fn(),
                canActivate: () => true,
                isCurrent: () => false,
                signal: new AbortController().signal,
            });
        vi.mocked(compactProject).mockReturnValueOnce(compaction.promise);

        const committedActivation = newProject('Committed Project');
        await vi.waitFor(() => expect(compactProject).toHaveBeenCalledOnce());

        const failedNewerActivation = newProject('Failed Newer Project');
        await expect(failedNewerActivation).resolves.toBe(false);

        compaction.resolve(undefined);

        await expect(committedActivation).resolves.toBe(true);
        expect(projectStore.value).toMatchObject({
            name: 'Committed Project',
            loading: false,
            initialized: true,
        });
        expect(startCrdtAutoSave).toHaveBeenCalledOnce();

        const autosaveOrder = vi.mocked(startCrdtAutoSave).mock.invocationCallOrder[0];
        const compactionOrder = vi.mocked(compactProject).mock.invocationCallOrder[0];
        if (autosaveOrder === undefined || compactionOrder === undefined) {
            throw new Error('expected autosave and compaction calls');
        }
        // C3 — autosave belongs after the snapshot and its finalization, never
        // alongside the compare-and-swap that decides the reset's fate.
        expect(autosaveOrder).toBeGreaterThan(compactionOrder);
    });

    it('does not clear loading when an older activation is superseded', async () => {
        const playbackStop = createDeferred<void>();
        let isCurrent = true;
        vi.mocked(runProjectLoadTransaction).mockReturnValueOnce({
            prepare: vi.fn().mockResolvedValue(true),
            activate: vi.fn().mockReturnValue(true),
            abandon: vi.fn(),
            canActivate: () => isCurrent,
            isCurrent: () => isCurrent,
            signal: new AbortController().signal,
        });
        vi.mocked(stopPlayback).mockReturnValueOnce(playbackStop.promise);

        const activation = newProject('Older Project');
        await vi.waitFor(() => expect(stopPlayback).toHaveBeenCalledTimes(1));

        isCurrent = false;
        const newerLoadingState = {
            ...projectStore.value!,
            name: 'Newer Project',
            loading: true,
            initialized: false,
        };
        projectStore.set(newerLoadingState);
        playbackStop.resolve(undefined);

        await expect(activation).resolves.toBe(false);
        expect(projectStore.value).toBe(newerLoadingState);
    });

    it('withholds the durable owner identity until the initial compaction persists it', async () => {
        const compaction = createDeferred<void>();
        vi.mocked(compactProject).mockReturnValueOnce(compaction.promise);

        const activation = newProject('Barrier Project');
        await vi.waitFor(() => expect(compactProject).toHaveBeenCalledOnce());

        const publishedProjectId = projectStore.value?.projectId;
        expect(isCanonicalProjectId(publishedProjectId)).toBe(true);
        expect(projectStore.value).toMatchObject({ initialized: true, identityPersistencePending: true });
        expect(getDurableProjectOwnerId()).toBeUndefined();

        compaction.resolve(undefined);
        await expect(activation).resolves.toBe(true);

        expect(projectStore.value).toMatchObject({ identityPersistencePending: false });
        expect(getDurableProjectOwnerId()).toBe(publishedProjectId);
    });

    it('keeps the durable owner identity withheld when the initial compaction fails', async () => {
        vi.mocked(compactProject).mockRejectedValueOnce(new Error('initial compaction failed'));
        // Nothing of the replacement committed, so the reset cannot finalize.
        resetMocks.finalize.mockResolvedValue('authority-mismatch');

        await expect(newProject('Unpersisted Project')).resolves.toBe(true);

        expect(isCanonicalProjectId(projectStore.value?.projectId)).toBe(true);
        expect(projectStore.value).toMatchObject({ initialized: true, identityPersistencePending: true });
        expect(getDurableProjectOwnerId()).toBeUndefined();
    });

    it('does not clear the persistence barrier of a superseded project', async () => {
        const compaction = createDeferred<void>();
        let latestTransition = 1;
        vi.mocked(runProjectLoadTransaction)
            .mockReturnValueOnce({
                prepare: vi.fn().mockResolvedValue(true),
                activate: vi.fn().mockReturnValue(true),
                abandon: vi.fn(),
                canActivate: () => latestTransition === 1,
                isCurrent: () => latestTransition === 1,
                signal: new AbortController().signal,
            })
            .mockReturnValueOnce({
                prepare: vi.fn().mockResolvedValue(true),
                activate: vi.fn().mockReturnValue(true),
                abandon: vi.fn(),
                canActivate: () => true,
                isCurrent: () => true,
                signal: new AbortController().signal,
            });
        vi.mocked(compactProject).mockReturnValueOnce(compaction.promise);

        const firstActivation = newProject('First Project');
        await vi.waitFor(() => expect(compactProject).toHaveBeenCalledOnce());
        const firstProjectId = projectStore.value?.projectId;

        latestTransition = 2;
        await expect(newProject('Second Project')).resolves.toBe(true);
        expect(projectStore.value).toMatchObject({ name: 'Second Project', identityPersistencePending: false });

        compaction.resolve(undefined);
        await expect(firstActivation).resolves.toBe(true);

        expect(projectStore.value?.projectId).not.toBe(firstProjectId);
        expect(projectStore.value).toMatchObject({ name: 'Second Project', identityPersistencePending: false });
    });

    it('awaits outgoing native material completion before committed store publication', async () => {
        const entered = createDeferred<void>();
        const retirement = createDeferred<void>();
        vi.mocked(clearRuntimeCachedAudioBuffers).mockImplementationOnce(() => {
            entered.resolve();
            return retirement.promise;
        });
        const opening = newProject('After native readers');
        await entered.promise;
        expect(resetCrdtProject).toHaveBeenCalled();
        expect(resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(resetMocks.finalize).not.toHaveBeenCalled();
        retirement.resolve();
        await expect(opening).resolves.toBe(true);
        expect(projectStore.value?.name).toBe('After native readers');
    });

    it('keeps committed incoming authority and reports an asynchronous native retirement failure', async () => {
        vi.mocked(clearRuntimeCachedAudioBuffers).mockRejectedValueOnce(new Error('native last reader timed out'));
        await expect(newProject('Committed despite native failure')).resolves.toBe(true);
        expect(projectStore.value?.name).toBe('Committed despite native failure');
        expect(resetMocks.finalize).toHaveBeenCalledOnce();
        expect(reconcileSessionUndoForProject).not.toHaveBeenCalled();
    });
});
