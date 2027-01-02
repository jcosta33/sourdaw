import { beforeEach, describe, expect, it, vi } from 'vitest';

type MonitoredTrack = { id: string; inputMonitoring: 'on' | 'off' | 'auto'; inputId: string | null };

const {
    mockLogger,
    mockBatchStoreUpdates,
    mockClearRuntimeCachedAudioBuffers,
    mockForgetProjectLatchedPedals,
    mockGetAudioContext,
    mockImportCachedAudioBuffers,
    mockCancelPreparedStoredBuffers,
    mockPrepareCachedAudioBuffersFromIdb,
    mockResetAudioGraph,
    mockClearUndoHistory,
    mockCompactProject,
    mockProjectActionHistoryToStore,
    mockResetCrdtProject,
    mockFinalizeReset,
    mockStartCrdtAutoSave,
    mockUnloadLoadedExternalPlugins,
    mockUnloadPlugin,
    mockSettleProjectSwitchPluginTeardown,
    mockEnsureTrackStrips,
    mockStopPlayback,
    mockNotifyUser,
    mockProjectStore,
    mockProjectLoadFailureStore,
    mockAutoSaveHandle,
    mockStopActiveAutoSave,
    mockHydrateArrangement,
    mockHydrateModuleStores,
    mockResetModuleStores,
    mockVerifyAudioBufferReferences,
    mockRearmInputMonitoring,
    mockSaveProject,
    mockTakesSettled,
    mockTrackStoreValue,
} = vi.hoisted(() => ({
    mockLogger: { error: vi.fn(), warn: vi.fn() },
    mockBatchStoreUpdates: vi.fn((fn: () => void) => fn()),
    mockClearRuntimeCachedAudioBuffers: vi.fn(),
    mockForgetProjectLatchedPedals: vi.fn(),
    mockGetAudioContext: vi.fn(() => ({ sampleRate: 44100 })),
    mockImportCachedAudioBuffers: vi.fn(() =>
        Promise.resolve({ publish: vi.fn(), persist: () => Promise.resolve(true) })
    ),
    mockCancelPreparedStoredBuffers: vi.fn(),
    mockPrepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: vi.fn(), publish: vi.fn() })),
    mockResetAudioGraph: vi.fn(),
    mockClearUndoHistory: vi.fn(),
    mockCompactProject: vi.fn(() => Promise.resolve()),
    mockProjectActionHistoryToStore: vi.fn(),
    mockResetCrdtProject: vi.fn(),
    mockFinalizeReset: vi.fn(),
    mockStartCrdtAutoSave: vi.fn(() => 'auto-save-handle'),
    mockUnloadLoadedExternalPlugins: vi.fn(() => Promise.resolve()),
    mockUnloadPlugin: vi.fn(() => Promise.resolve()),
    mockSettleProjectSwitchPluginTeardown: vi.fn<(outcome: 'switched' | 'refused') => void>(),
    mockEnsureTrackStrips: vi.fn(),
    mockStopPlayback: vi.fn(() => Promise.resolve()),
    mockNotifyUser: vi.fn(),
    mockProjectStore: {
        value: null as Record<string, unknown> | null,
        set: vi.fn<(state: Record<string, unknown>) => void>(),
    },
    mockProjectLoadFailureStore: {
        value: null as Record<string, unknown> | null,
        set: vi.fn(),
    },
    mockAutoSaveHandle: { setAutoSaveHandle: vi.fn() },
    mockStopActiveAutoSave: vi.fn(),
    mockHydrateArrangement: vi.fn(),
    mockHydrateModuleStores: vi.fn(),
    mockResetModuleStores: vi.fn(),
    mockVerifyAudioBufferReferences: vi.fn(),
    mockRearmInputMonitoring: vi.fn(),
    mockSaveProject: vi.fn(),
    /** How many take commits have settled, as the Transport counts them. */
    mockTakesSettled: { value: 0 },
    mockTrackStoreValue: { value: null as { tracks: MonitoredTrack[]; selectedTrackId: null } | null },
}));

vi.mock('#/infra/logger/appLogger', () => ({ logger: mockLogger }));
vi.mock('#/infra/store/createStore', () => ({ batchStoreUpdates: mockBatchStoreUpdates }));
vi.mock('#/modules/Arrangement/stores', () => ({
    // Admission belongs to the caller; this helper imports its shape only.
    isValidTakePlacement: vi.fn(() => {
        throw new Error('Unexpected take placement admission in a helper lifecycle test');
    }),
    isValidTakeRange: vi.fn(() => {
        throw new Error('Unexpected take range admission in a helper lifecycle test');
    }),
    trackStore: {
        get value() {
            return mockTrackStoreValue.value;
        },
    },
}));
vi.mock('#/modules/Arrangement/useCases', () => ({
    rearmInputMonitoring: mockRearmInputMonitoring,
}));
vi.mock('#/modules/AudioEngine/useCases', () => ({
    clearRuntimeCachedAudioBuffers: mockClearRuntimeCachedAudioBuffers,
    forgetProjectLatchedPedals: mockForgetProjectLatchedPedals,
    getAudioContext: mockGetAudioContext,
    importCachedAudioBuffers: mockImportCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb: mockPrepareCachedAudioBuffersFromIdb,
    resetAudioGraph: mockResetAudioGraph,
    cancelPendingAudioBufferImport: vi.fn(),
}));
vi.mock('#/modules/Command/useCases', () => ({
    clearUndoHistory: mockClearUndoHistory,
    executeUserAppAction: vi.fn(),
    resetActionReplayAuthority: vi.fn(),
}));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectRootIdentity: () => 'root-identity',
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    getBranchesLostOnReplacement: () => ({ lost: [] }),
    compactProject: mockCompactProject,
    projectActionHistoryToStore: mockProjectActionHistoryToStore,
    resetCrdtProject: mockResetCrdtProject,
    startCrdtAutoSave: mockStartCrdtAutoSave,
}));
vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    settleProjectSwitchPluginTeardown: mockSettleProjectSwitchPluginTeardown,
    unloadPlugin: mockUnloadPlugin,
    unloadPluginsBeforeProjectSwitch: mockUnloadLoadedExternalPlugins,
}));
vi.mock('#/modules/Transport/useCases', () => ({
    preferencesSeededTransportState: vi.fn(),
    ensureTrackStrips: mockEnsureTrackStrips,
    isTransportIdle: () => true,
    stopPlayback: mockStopPlayback,
    countSettledTakes: () => mockTakesSettled.value,
}));
// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../../saveProject/saveProject', () => ({ saveProject: mockSaveProject }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mockNotifyUser }));
vi.mock('../../../../stores/projectStore', () => ({ projectStore: mockProjectStore }));
vi.mock('../../../../stores/projectLoadFailureStore', () => ({ projectLoadFailureStore: mockProjectLoadFailureStore }));
vi.mock('../autoSaveHandle', () => mockAutoSaveHandle);
vi.mock('../stopActiveAutoSave', () => ({ stopActiveAutoSave: mockStopActiveAutoSave }));
vi.mock('../hydrateArrangementStoreFromProjectData', () => ({
    hydrateArrangementStoreFromProjectData: mockHydrateArrangement,
}));
vi.mock('../hydrateModuleStoresFromProjectData', () => ({
    hydrateModuleStoresFromProjectData: mockHydrateModuleStores,
}));
vi.mock('../resetModuleStoresToDefault', () => ({ resetModuleStoresToDefault: mockResetModuleStores }));
vi.mock('../verifyAudioBufferReferences', () => ({ verifyAudioBufferReferences: mockVerifyAudioBufferReferences }));

import { createDefaultProductionBrief } from '../../../../models/ProductionBrief';
import { captureProjectTransitionAuthority } from '../../captureProjectTransitionAuthority';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { replaceProjectData } from '../replaceProjectData';
import { runProjectLoadTransaction } from '../runProjectLoadTransaction';
import { unsavedClosedTakes } from '../unsavedClosedTakes';

import type { HydratableProjectData, HydratableProjectTrack } from '../isHydratableProjectData';
import type { ProjectLoadTransaction } from '../runProjectLoadTransaction';

function makeData(referencedBufferId?: string): HydratableProjectData {
    const tracks: HydratableProjectTrack[] = [];
    if (referencedBufferId) {
        tracks.push({
            id: 'track-1',
            name: 'Track 1',
            kind: 'audio',
            clips: [
                {
                    id: 'clip-1',
                    trackId: 'track-1',
                    name: 'Clip 1',
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio',
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#ffffff',
                    locked: false,
                    muted: false,
                    bufferId: referencedBufferId,
                },
            ],
        });
    }
    return {
        version: 1,
        meta: {
            name: 'Test Project',
            createdAt: 1,
            updatedAt: 2,
            keyRoot: 0,
            scaleName: 'major',
            tuning: { name: '12-TET', frequencies: [] },
        },
        arrangement: { tracks },
    };
}

function makeTransaction(overrides: Partial<ProjectLoadTransaction> = {}): ProjectLoadTransaction {
    const { signal = new AbortController().signal, ...transactionOverrides } = overrides;
    return {
        prepare: () => Promise.resolve(true),
        activate: () => true,
        abandon: vi.fn(),
        canActivate: () => true,
        isCurrent: () => true,
        signal,
        ...transactionOverrides,
    };
}

/** The outcomes the replacement settled the plugin teardown's carries with, in order. */
function settledPluginTeardowns(): string[] {
    return mockSettleProjectSwitchPluginTeardown.mock.calls.map(([outcome]) => outcome);
}

describe('replaceProjectData', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockProjectStore.set.mockReset();
        mockProjectStore.value = null;
        mockImportCachedAudioBuffers.mockResolvedValue({ publish: vi.fn(), persist: () => Promise.resolve(true) });
        mockPrepareCachedAudioBuffersFromIdb.mockResolvedValue({
            cancel: mockCancelPreparedStoredBuffers,
            publish: vi.fn(),
        });
        mockStopPlayback.mockResolvedValue(undefined);
        mockSaveProject.mockResolvedValue(true);
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        mockCompactProject.mockResolvedValue(undefined);
        mockStartCrdtAutoSave.mockReturnValue('handle');
        mockFinalizeReset.mockResolvedValue('finalized');
        // A replacing reset always reports the point of no return, so the
        // default has to as well: every `authorityReplaced` branch depends on it.
        mockResetCrdtProject.mockImplementation((_name: string, onAuthorityReplaced?: () => void) => {
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: mockFinalizeReset });
        });
        mockUnloadLoadedExternalPlugins.mockResolvedValue(undefined);
        mockEnsureTrackStrips.mockReturnValue({ status: 'ready', externalPluginActivations: [] });
        mockRearmInputMonitoring.mockResolvedValue(undefined);
        mockTrackStoreValue.value = null;
    });

    it('aborts when transaction.prepare returns false', async () => {
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ prepare: () => Promise.resolve(false) }),
        });
        expect(result.status).toBe('aborted');
        expect(mockClearRuntimeCachedAudioBuffers).not.toHaveBeenCalled();
    });

    it('aborts when transaction.activate returns false', async () => {
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ activate: () => false }),
        });
        expect(result.status).toBe('aborted');
    });

    it('settles a real prepared replacement withdrawn before activation', async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const active = runProjectLoadTransaction();
        expect(await active.prepare()).toBe(true);
        expect(active.activate()).toBe(true);
        const oldAuthority = captureProjectTransitionAuthority();
        const retainedProject = { name: 'Retained', initialized: true, loading: false };
        mockProjectStore.value = retainedProject;
        let proceed = true;
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                proceed = false;
            },
        });
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: runProjectLoadTransaction(),
            shouldProceed: () => proceed,
        });
        expect(result.status).toBe('aborted');
        expect(mockResetCrdtProject).not.toHaveBeenCalled();
        expect(mockProjectStore.value).toBe(retainedProject);
        expect(oldAuthority.isCurrent()).toBe(false);
        expect(captureProjectTransitionAuthority().isCurrent()).toBe(true);
    });

    it('restores retained loading flags after a real replacement preparation rejects', async () => {
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: async () => undefined });
        const active = runProjectLoadTransaction();
        expect(await active.prepare()).toBe(true);
        expect(active.activate()).toBe(true);
        const oldAuthority = captureProjectTransitionAuthority();
        mockProjectStore.value = { name: 'Retained', initialized: true, loading: false };
        mockProjectStore.set.mockImplementation((state) => {
            mockProjectStore.value = state;
        });
        const failure = new Error('collaboration shutdown rejected');
        setProjectIdentityTransitionDependencies({
            leaveCollaborationSession: async () => {
                throw failure;
            },
        });
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: runProjectLoadTransaction(),
        });
        expect(result.status).toBe('aborted');
        expect(mockResetCrdtProject).not.toHaveBeenCalled();
        expect(mockProjectStore.value).toMatchObject({ name: 'Retained', initialized: true, loading: false });
        expect(oldAuthority.isCurrent()).toBe(false);
        expect(captureProjectTransitionAuthority().isCurrent()).toBe(true);
    });

    it('does not switch project authority after an external discard authority is revoked during preparation', async () => {
        let allowed = true;
        mockPrepareCachedAudioBuffersFromIdb.mockImplementation(async () => {
            allowed = false;
            return { cancel: mockCancelPreparedStoredBuffers, publish: vi.fn() };
        });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            shouldProceed: () => allowed,
            transaction: makeTransaction(),
        });

        expect(result.status).toBe('aborted');
        expect(mockResetCrdtProject).not.toHaveBeenCalled();
    });

    it('aborts when transaction.prepare throws', async () => {
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ prepare: () => Promise.reject(new Error('IDB failed')) }),
        });
        expect(result.status).toBe('aborted');
        expect(mockLogger.error).toHaveBeenCalled();
    });

    it('sets loading state on project store before preparation', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true };
        await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });
        // First set call should mark loading: true
        const firstCall = mockProjectStore.set.mock.calls[0]?.[0];
        expect(firstCall).toMatchObject({ loading: true, initialized: false });
    });

    it('commits successfully when all steps pass', async () => {
        const storedPublish = vi.fn();
        const embeddedPublish = vi.fn();
        mockPrepareCachedAudioBuffersFromIdb.mockResolvedValue({
            cancel: mockCancelPreparedStoredBuffers,
            publish: storedPublish,
        });
        mockImportCachedAudioBuffers.mockResolvedValue({
            publish: embeddedPublish,
            persist: () => Promise.resolve(true),
        });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData('shared-buffer'),
            transaction: makeTransaction(),
        });
        expect(result.status).toBe('committed');
        if (result.status === 'committed') {
            expect(result.degraded).toBe(false);
            expect(result.durable).toBe(true);
        }
        expect(mockStopPlayback).toHaveBeenCalled();
        expect(mockResetAudioGraph).toHaveBeenCalled();
        expect(mockUnloadLoadedExternalPlugins).toHaveBeenCalledOnce();
        // The outgoing carries end at the switch itself, never at the teardown.
        expect(mockUnloadPlugin).not.toHaveBeenCalled();
        expect(settledPluginTeardowns()).toEqual(['switched']);
        // Second argument is the point-of-no-return callback the abort path
        // uses to tell a recoverable failure from an unrecoverable one; the third
        // is the transport check the reset makes at the switch.
        expect(mockResetCrdtProject).toHaveBeenCalledWith('Test Project', expect.any(Function), expect.any(Function));
        // The loaded project owns the document from that call on, so the pedals
        // latched under the project just left are forgotten here and not at the
        // earlier graph reset, which an abort can still undo.
        expect(mockForgetProjectLatchedPedals).toHaveBeenCalledOnce();
        expect(mockForgetProjectLatchedPedals.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mockResetCrdtProject.mock.invocationCallOrder[0]!
        );
        expect(mockResetModuleStores).toHaveBeenCalled();
        expect(mockHydrateArrangement).toHaveBeenCalled();
        expect(mockClearUndoHistory).toHaveBeenCalled();
        expect(mockClearRuntimeCachedAudioBuffers).toHaveBeenCalledOnce();
        expect(mockClearRuntimeCachedAudioBuffers).toHaveBeenCalledWith({ retainedIds: ['shared-buffer'] });
        expect(mockClearRuntimeCachedAudioBuffers.mock.invocationCallOrder[0]).toBeLessThan(
            storedPublish.mock.invocationCallOrder[0]!
        );
        expect(mockClearRuntimeCachedAudioBuffers.mock.invocationCallOrder[0]).toBeLessThan(
            embeddedPublish.mock.invocationCallOrder[0]!
        );
        // C3 — the durability lifecycle starts only once the reset is
        // finalized: an autosave compacting before then would move the durable
        // authority past the one the reset recorded.
        expect(mockFinalizeReset).toHaveBeenCalledOnce();
        expect(mockFinalizeReset.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mockCompactProject.mock.invocationCallOrder[0]!
        );
        expect(mockAutoSaveHandle.setAutoSaveHandle.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mockFinalizeReset.mock.invocationCallOrder[0]!
        );
    });

    it('hydrates the saved production brief as project truth', async () => {
        const productionBrief = {
            ...createDefaultProductionBrief(1),
            revision: 2,
            vision: 'Intimate verses',
            sourceRunLinks: [{ id: 'source-link-2', sourceRunId: 'run-2', createdAt: 102 }],
            updatedAt: 2,
        };
        const data = makeData();
        data.meta.productionBrief = productionBrief;

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data,
            transaction: makeTransaction(),
        });

        expect(result.status).toBe('committed');
        expect(mockProjectStore.set).toHaveBeenCalledWith(expect.objectContaining({ productionBrief }));
    });

    it('hydrates the canonical project identity from the saved envelope', async () => {
        const data = makeData();
        data.version = 2;
        data.meta.projectId = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data,
            transaction: makeTransaction(),
        });

        expect(result.status).toBe('committed');
        expect(mockProjectStore.set).toHaveBeenCalledWith(
            expect.objectContaining({ projectId: 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa' })
        );
    });

    it('does not replace authority when superseded during native teardown', async () => {
        const unloading = Promise.withResolvers<void>();
        let isCurrent = true;
        mockUnloadLoadedExternalPlugins.mockReturnValueOnce(unloading.promise);

        const replacement = replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ isCurrent: () => isCurrent }),
        });
        await vi.waitFor(() => expect(mockUnloadLoadedExternalPlugins).toHaveBeenCalledOnce());
        isCurrent = false;
        unloading.resolve();

        await expect(replacement).resolves.toEqual({ status: 'aborted' });
        expect(mockResetCrdtProject).not.toHaveBeenCalled();
        expect(mockEnsureTrackStrips).toHaveBeenCalledOnce();
        // The rebuild reactivates the outgoing plugins from the live state the
        // teardown carried, which the unkeyed unload would have dropped.
        expect(mockUnloadPlugin).not.toHaveBeenCalled();
        expect(settledPluginTeardowns()).toEqual(['refused']);
        expect(mockSettleProjectSwitchPluginTeardown.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mockEnsureTrackStrips.mock.invocationCallOrder[0]!
        );
        // The player stays in the old project, whose graph is rebuilt above, so
        // a damper still held must survive the abandoned load.
        expect(mockForgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    // A Play or Record pressed while the reset awaits its durable steps is
    // rolling at the switch, and only the reset can see that; it refuses, and
    // this caller stops the transport and asks again.
    it('stops the transport and asks again when the reset finds it rolling', async () => {
        mockResetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(
            replaceProjectData({ context: 'loadRecentProject', data: makeData(), transaction: makeTransaction() })
        ).resolves.toMatchObject({ status: 'committed' });

        expect(mockResetCrdtProject).toHaveBeenCalledTimes(2);
        expect(mockStopPlayback).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = mockResetCrdtProject.mock.invocationCallOrder;
        expect(mockStopPlayback.mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(mockStopPlayback.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(mockForgetProjectLatchedPedals).toHaveBeenCalledOnce();
    });

    it('saves a take that its own first stop commits before the switch', async () => {
        mockStopPlayback.mockImplementationOnce(() => {
            mockTakesSettled.value++;
            return Promise.resolve();
        });

        await expect(
            replaceProjectData({ context: 'loadRecentProject', data: makeData(), transaction: makeTransaction() })
        ).resolves.toMatchObject({ status: 'committed' });

        expect(mockSaveProject).toHaveBeenCalledOnce();
        expect(mockSaveProject.mock.invocationCallOrder[0]!).toBeLessThan(
            mockResetCrdtProject.mock.invocationCallOrder[0]!
        );
    });

    it('resets the audio graph and unloads the plugins again before asking again after a refused reset', async () => {
        mockResetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(
            replaceProjectData({ context: 'loadRecentProject', data: makeData(), transaction: makeTransaction() })
        ).resolves.toMatchObject({ status: 'committed' });

        expect(mockResetAudioGraph).toHaveBeenCalledTimes(2);
        expect(mockUnloadLoadedExternalPlugins).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = mockResetCrdtProject.mock.invocationCallOrder;
        expect(mockResetAudioGraph.mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(mockResetAudioGraph.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(mockUnloadLoadedExternalPlugins.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
    });

    it('keeps stopping and asking until the reset finds the transport idle', async () => {
        mockResetCrdtProject
            .mockResolvedValueOnce({ status: 'transport-active' })
            .mockResolvedValueOnce({ status: 'transport-active' });

        await expect(
            replaceProjectData({ context: 'loadRecentProject', data: makeData(), transaction: makeTransaction() })
        ).resolves.toMatchObject({ status: 'committed' });

        expect(mockResetCrdtProject).toHaveBeenCalledTimes(3);
        expect(mockStopPlayback).toHaveBeenCalledTimes(3);
    });

    it('does not replace authority when superseded while the refused roll is being stopped', async () => {
        const extraStop = Promise.withResolvers<void>();
        let isCurrent = true;
        mockResetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mockStopPlayback.mockResolvedValueOnce(undefined).mockReturnValueOnce(extraStop.promise);

        const replacement = replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ isCurrent: () => isCurrent }),
        });
        await vi.waitFor(() => expect(mockStopPlayback).toHaveBeenCalledTimes(2));
        isCurrent = false;
        extraStop.resolve();

        await expect(replacement).resolves.toEqual({ status: 'aborted' });
        expect(mockResetCrdtProject).toHaveBeenCalledOnce();
        expect(mockForgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('does not replace authority when the caller withdraws its consent while the refused roll is being stopped', async () => {
        const extraStop = Promise.withResolvers<void>();
        let allowed = true;
        mockResetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mockStopPlayback.mockResolvedValueOnce(undefined).mockReturnValueOnce(extraStop.promise);

        const replacement = replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
            shouldProceed: () => allowed,
        });
        await vi.waitFor(() => expect(mockStopPlayback).toHaveBeenCalledTimes(2));
        allowed = false;
        extraStop.resolve();

        await expect(replacement).resolves.toEqual({ status: 'aborted' });
        expect(mockResetCrdtProject).toHaveBeenCalledOnce();
        expect(mockForgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('hands the previous project back when the stop after a refused reset rejects', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true, loading: false };
        mockResetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mockStopPlayback.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('recorder flush failed'));

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(mockResetCrdtProject).toHaveBeenCalledOnce();
        expect(mockForgetProjectLatchedPedals).not.toHaveBeenCalled();
        expect(mockFinalizeReset).not.toHaveBeenCalled();
        expect(mockEnsureTrackStrips).toHaveBeenCalledOnce();
        expect(mockAutoSaveHandle.setAutoSaveHandle).toHaveBeenCalledOnce();
        expect(mockProjectLoadFailureStore.set).not.toHaveBeenCalled();
    });

    it('cancels the stored-buffer candidate when playback shutdown fails before publication', async () => {
        mockStopPlayback.mockRejectedValueOnce(new Error('stop failed'));

        await expect(
            replaceProjectData({
                context: 'loadRecentProject',
                data: makeData('stored-buffer'),
                transaction: makeTransaction(),
            })
        ).resolves.toEqual({ status: 'aborted' });

        expect(mockCancelPreparedStoredBuffers).toHaveBeenCalledOnce();
        expect(mockResetCrdtProject).not.toHaveBeenCalled();
    });
    /**
     * The marker is settled on every path past the authority switch, this one
     * included: the loaded project never became durable, and finalization is
     * what records that where the next boot reads it.
     */
    it('settles the reset when a step throws past the authority switch', async () => {
        mockProjectActionHistoryToStore.mockImplementationOnce(() => {
            throw new Error('action history projection failed');
        });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result.status).toBe('failed');
        expect(mockFinalizeReset).toHaveBeenCalledOnce();
        expect(mockStartCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('returns degraded=true when a committed step fails', async () => {
        mockHydrateArrangement.mockImplementation(() => {
            throw new Error('hydrate failed');
        });
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });
        expect(result.status).toBe('committed');
        if (result.status === 'committed') {
            expect(result.degraded).toBe(true);
            expect(result.durable).toBe(true);
        }
        expect(mockNotifyUser).toHaveBeenCalledWith(
            'Project loaded with recovery errors. Save a new copy before closing.',
            'warning'
        );
    });

    it('reports a committed replacement as non-durable only when CRDT snapshot compaction fails', async () => {
        // The published project the barrier is raised on; the store mock does
        // not feed its own writes back, so this stands in for it.
        mockProjectStore.value = { name: 'Test Project', identityPersistencePending: false };
        mockCompactProject.mockRejectedValueOnce(new Error('snapshot persistence failed'));
        // Nothing of the replacement reached storage, so the reset cannot
        // finalize and the marker stays for the next boot to classify.
        mockFinalizeReset.mockResolvedValue('authority-mismatch');

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result).toMatchObject({ status: 'committed', degraded: true, durable: false });
        // C2 — the marker is settled either way, and autosave stays stopped
        // because this project is not the durable one.
        expect(mockFinalizeReset).toHaveBeenCalledOnce();
        expect(mockAutoSaveHandle.setAutoSaveHandle).not.toHaveBeenCalled();
        expect(mockProjectStore.set).toHaveBeenCalledWith(
            expect.objectContaining({ identityPersistencePending: true })
        );
    });

    // C1 — every refusal is decided before the switch, so the previous project
    // is still the live one and this is an ordinary abort.
    it('hands the previous project back when the reset is refused', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true, loading: false };
        mockResetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'lock-unavailable' });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        expect(mockEnsureTrackStrips).toHaveBeenCalledOnce();
        // A refusal at the reset keeps the outgoing project's carries, removal
        // carries included, for the graph rebuilt above.
        expect(mockUnloadPlugin).not.toHaveBeenCalled();
        expect(settledPluginTeardowns()).toEqual(['refused']);
        expect(mockAutoSaveHandle.setAutoSaveHandle).toHaveBeenCalledOnce();
        expect(mockCompactProject).not.toHaveBeenCalled();
        expect(mockFinalizeReset).not.toHaveBeenCalled();
        expect(mockProjectLoadFailureStore.set).not.toHaveBeenCalled();
    });

    it('re-arms input monitoring for an on track and not for an off track after restoring the previous graph', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true, loading: false };
        mockTrackStoreValue.value = {
            tracks: [
                { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
                { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
            ],
            selectedTrackId: null,
        };
        mockResetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'lock-unavailable' });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result).toEqual({ status: 'aborted' });
        // The reset released the capture and the abort rebuilt the previous
        // project's strips, so the restore hands the previous project's tracks
        // to the shared re-arm law — the single predicate that arms the 'on'
        // track and leaves the 'off' track alone.
        expect(mockRearmInputMonitoring).toHaveBeenCalledOnce();
        expect(mockRearmInputMonitoring).toHaveBeenCalledWith([
            { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
            { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
        ]);
    });

    it('does not re-arm when the previous graph restoration fails', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true, loading: false };
        mockTrackStoreValue.value = {
            tracks: [{ id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' }],
            selectedTrackId: null,
        };
        mockEnsureTrackStrips.mockImplementationOnce(() => {
            throw new Error('strip rebuild failed');
        });
        mockResetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'lock-unavailable' });

        await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(mockRearmInputMonitoring).not.toHaveBeenCalled();
    });

    it('does not re-arm when the previous graph restoration reports a failed strip rebuild', async () => {
        mockProjectStore.value = { name: 'Old', initialized: true, loading: false };
        mockTrackStoreValue.value = {
            tracks: [{ id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' }],
            selectedTrackId: null,
        };
        mockEnsureTrackStrips.mockReturnValueOnce({
            status: 'failed',
            reason: 'The project has an ambiguous bus owner',
        });
        mockResetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'lock-unavailable' });

        await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(mockRearmInputMonitoring).not.toHaveBeenCalled();
    });

    /**
     * C2/C4 — a reset that cannot finalize leaves the loaded project
     * non-durable: the durability barrier stays raised and autosave stays
     * stopped even though the snapshot itself landed.
     */
    it('withholds durability when the snapshot landed but the reset did not finalize', async () => {
        mockFinalizeReset.mockResolvedValue('authority-mismatch');

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });

        expect(result).toMatchObject({ status: 'committed', durable: false });
        expect(mockAutoSaveHandle.setAutoSaveHandle).not.toHaveBeenCalled();
        expect(mockLogger.error).toHaveBeenCalled();
    });

    it('reports non-durable without mutating project state when superseded after commit before compaction', async () => {
        mockHydrateArrangement.mockImplementationOnce(() => undefined);
        mockProjectStore.value = { name: 'Test Project', identityPersistencePending: false };
        let isCurrent = true;

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            afterCommit: () => {
                isCurrent = false;
            },
            transaction: makeTransaction({ isCurrent: () => isCurrent }),
        });

        expect(mockCompactProject).not.toHaveBeenCalled();
        expect(mockFinalizeReset).toHaveBeenCalledOnce();
        expect(mockAutoSaveHandle.setAutoSaveHandle).not.toHaveBeenCalled();
        expect(mockProjectStore.set).not.toHaveBeenCalledWith(
            expect.objectContaining({ identityPersistencePending: true })
        );
        expect(result).toEqual({ status: 'committed', degraded: false, durable: false });
    });

    it('reports durable when compaction succeeded before supersession during reset finalization', async () => {
        mockHydrateArrangement.mockImplementationOnce(() => undefined);
        let isCurrent = true;
        mockFinalizeReset.mockImplementationOnce(() => {
            isCurrent = false;
            return Promise.resolve('finalized');
        });

        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction({ isCurrent: () => isCurrent }),
        });

        expect(mockCompactProject).toHaveBeenCalledOnce();
        expect(mockFinalizeReset).toHaveBeenCalledOnce();
        expect(result).toEqual({ status: 'committed', degraded: false, durable: true });
        expect(mockAutoSaveHandle.setAutoSaveHandle).not.toHaveBeenCalled();
    });

    it('aborts when embedded buffer import returns null', async () => {
        vi.mocked(mockImportCachedAudioBuffers).mockResolvedValue(null as never);
        const result = await replaceProjectData({
            context: 'loadRecentProject',
            data: makeData(),
            transaction: makeTransaction(),
        });
        expect(result.status).toBe('aborted');
    });
});
