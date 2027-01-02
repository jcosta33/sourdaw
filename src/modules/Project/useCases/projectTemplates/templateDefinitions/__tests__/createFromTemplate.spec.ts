import { beforeEach, describe, expect, it, vi } from 'vitest';

import { projectStore, type ProjectStoreState } from '../../../../stores/projectStore';
import { unsavedClosedTakes } from '../../../projectPersistence/helpers/unsavedClosedTakes';
import { createFromTemplate } from '../createFromTemplate';

type MonitoredTrack = { id: string; inputMonitoring: 'on' | 'off' | 'auto'; inputId: string | null };

const mocks = vi.hoisted(() => ({
    acquireRuntimeTransition: vi.fn(),
    clearUndoHistory: vi.fn(),
    compactProject: vi.fn(),
    createPopSongTemplate: vi.fn(),
    ensureTrackStrips: vi.fn(),
    executeAppAction: vi.fn(),
    forgetProjectLatchedPedals: vi.fn(),
    isAppActionCommittedError: vi.fn(),
    flushAutomergeStorageWrites: vi.fn(),
    newProject: vi.fn(),
    settleProjectSwitchPluginTeardown: vi.fn<(outcome: 'switched' | 'refused') => void>(),
    unloadPlugin: vi.fn(),
    unloadPluginsBeforeProjectSwitch: vi.fn(),
    projectActionHistoryToStore: vi.fn(),
    projectSet: vi.fn(),
    rearmInputMonitoring: vi.fn(),
    resetAudioGraph: vi.fn(),
    resetCrdtProject: vi.fn(),
    finalize: vi.fn(),
    /** The last value written through the project store double. */
    projectState: { value: null as Partial<ProjectStoreState> | null },
    trackStoreValue: { value: null as { tracks: MonitoredTrack[]; selectedTrackId: null } | null },
    resetModuleStoresToDefault: vi.fn(),
    setAutoSaveHandle: vi.fn(),
    startCrdtAutoSave: vi.fn(),
    stopActiveAutoSave: vi.fn(),
    stopPlayback: vi.fn(),
    transactionActivate: vi.fn(),
    transactionCanActivate: vi.fn(),
    transactionIsCurrent: vi.fn(),
    transactionPrepare: vi.fn(),
    runProjectLoadTransaction: vi.fn(),
    saveProject: vi.fn(),
    /** How many take commits have settled, as the Transport counts them. */
    takesSettled: { value: 0 },
    clearLastProjectDirectoryBinding: vi.fn<(projectId?: string) => Promise<void>>(),
    notifyUser: vi.fn(),
}));

vi.mock('../../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: { clearLastProjectDirectoryBinding: mocks.clearLastProjectDirectoryBinding },
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));

// ../helpers is mocked so this spec does not load the template catalog / Nebula Drift demo.
vi.mock('../helpers', () => ({
    templates: [
        {
            id: 'empty',
            executionBoundary: 'project-replacement',
            create: (options?: unknown) => mocks.newProject('Untitled', options),
        },
        {
            id: 'pop-song',
            name: 'Pop Song',
            executionBoundary: 'app-action',
            create: mocks.createPopSongTemplate,
        },
    ],
}));

vi.mock('#/modules/Arrangement/stores', () => ({
    trackStore: {
        get value() {
            return mocks.trackStoreValue.value;
        },
    },
}));

vi.mock('#/modules/Arrangement/useCases', () => ({
    rearmInputMonitoring: mocks.rearmInputMonitoring,
}));

vi.mock('#/modules/AudioEngine/useCases', () => ({
    forgetProjectLatchedPedals: mocks.forgetProjectLatchedPedals,
    resetAudioGraph: mocks.resetAudioGraph,
}));

vi.mock('#/modules/PluginHost/useCases', () => ({
    captureExternalPluginAttachment: () => null,
    settleProjectSwitchPluginTeardown: mocks.settleProjectSwitchPluginTeardown,
    unloadPlugin: mocks.unloadPlugin,
    unloadPluginsBeforeProjectSwitch: mocks.unloadPluginsBeforeProjectSwitch,
    activateExternalPlugin: vi.fn(),
    findSupportedPlugin: vi.fn(),
    registerFaustDSP: vi.fn(),
}));

vi.mock('#/modules/Command/useCases', () => ({
    clearUndoHistory: mocks.clearUndoHistory,
    executeAppAction: mocks.executeAppAction,
    executeUserAppAction: vi.fn(),
    isAppActionCommittedError: mocks.isAppActionCommittedError,
    REDO_NOT_APPLIED: Symbol('REDO_NOT_APPLIED'),
    pushUndoEntry: vi.fn(),
    syncActionReplayMetadata: vi.fn(),
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: vi.fn(() => ''),
    captureProjectRootIdentity: () => 'root-identity',
    durableDocumentMatchesLiveIgnoringSaveWrites: vi.fn(() => true),
    getBranchesLostOnReplacement: () => ({ lost: [] }),
    captureProjectRevision: vi.fn(),
    compactProject: mocks.compactProject,
    createCrdtDoc: vi.fn(),
    DOC_BRANCHES: '__branches__',
    DOC_PREFIX_ROOT: 'root',
    getCrdtDoc: vi.fn(),
    getCrdtDocIds: vi.fn(),
    hasCrdtDoc: vi.fn(),
    mutateCrdtDoc: vi.fn(),
    persistCrdtProject: vi.fn(),
    beginBranchSession: vi.fn(),
    projectActionHistoryToStore: mocks.projectActionHistoryToStore,
    removeCrdtDoc: vi.fn(),
    projectBranchSession: vi.fn(),
    replaceCrdtDoc: vi.fn(),
    resetCrdtProject: mocks.resetCrdtProject,
    resetCrdtProjectAuthority: vi.fn(),
    endBranchSession: vi.fn(),
    runCrdtPersistenceBarrier: vi.fn(),
    sanitizeIncomingCrdtDocument: vi.fn(),
    readDocumentOrigins: vi.fn(() => []),
    setupProjectionBridge: vi.fn(),
    startCrdtAutoSave: mocks.startCrdtAutoSave,
    subscribeToCrdtChanges: vi.fn(),
    waitForCrdtDocumentTransition: vi.fn(),
}));

vi.mock('#/modules/Transport/useCases', () => ({
    ensureTrackStrips: mocks.ensureTrackStrips,
    isTransportIdle: () => true,
    stopPlayback: mocks.stopPlayback,
    countSettledTakes: () => mocks.takesSettled.value,
    addTempoChange: vi.fn(),
    addTimeSignatureChange: vi.fn(),
    defaultTransportState: {},
    replaceTempoMap: vi.fn(),
    replaceTimeSignatureMap: vi.fn(),
}));

vi.mock('#/infra/store/storage/createAutomergeStorage', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return { ...actual, flushAutomergeStorageWrites: mocks.flushAutomergeStorageWrites };
});

vi.mock('../../../projectPersistence/newProject', () => ({
    newProject: mocks.newProject,
}));

vi.mock('../../../projectPersistence/helpers/autoSaveHandle', () => ({
    setAutoSaveHandle: mocks.setAutoSaveHandle,
}));

vi.mock('../../../projectPersistence/helpers/resetModuleStoresToDefault', () => ({
    resetModuleStoresToDefault: mocks.resetModuleStoresToDefault,
}));

vi.mock('../../../projectPersistence/helpers/runProjectLoadTransaction', () => ({
    projectLoadEpoch: { acquireRuntimeTransition: mocks.acquireRuntimeTransition },
    runProjectLoadTransaction: mocks.runProjectLoadTransaction,
}));

vi.mock('../../../projectPersistence/helpers/stopActiveAutoSave', () => ({
    stopActiveAutoSave: mocks.stopActiveAutoSave,
}));

// The reset helper saves the outgoing project when a take closed into it.
vi.mock('../../../projectPersistence/saveProject/saveProject', () => ({
    saveProject: mocks.saveProject,
}));

// Writes through, unlike a fixed getter: the durability barrier this file
// pins is the LAST write to the store, and a double that forgets every write
// cannot tell a raised barrier from a missing one.
vi.mock('#/modules/Project/stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectState.value;
        },
        set: mocks.projectSet,
    },
}));

describe('createFromTemplate', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        mocks.projectState.value = { name: 'Pop Song', initialized: false, loading: true };
        mocks.projectSet.mockImplementation((next: Partial<ProjectStoreState>) => {
            mocks.projectState.value = next;
        });
        mocks.createPopSongTemplate.mockResolvedValue(undefined);
        mocks.executeAppAction.mockResolvedValue(undefined);
        mocks.isAppActionCommittedError.mockReturnValue(false);
        mocks.newProject.mockResolvedValue(true);
        mocks.stopPlayback.mockResolvedValue(undefined);
        mocks.saveProject.mockResolvedValue(true);
        // Each case opens with a project that owes nothing for the takes before it.
        unsavedClosedTakes.acknowledgeAll();
        mocks.unloadPluginsBeforeProjectSwitch.mockResolvedValue(undefined);
        mocks.compactProject.mockResolvedValue(undefined);
        mocks.finalize.mockResolvedValue('finalized');
        // A replacing reset always reports the point of no return, so the
        // default has to as well: every `authorityReplaced` branch depends on it.
        mocks.resetCrdtProject.mockImplementation((_name: string, onAuthorityReplaced?: () => void) => {
            onAuthorityReplaced?.();
            return Promise.resolve({ status: 'replaced', finalize: mocks.finalize });
        });
        mocks.acquireRuntimeTransition.mockResolvedValue(() => {});
        mocks.startCrdtAutoSave.mockReturnValue({});
        mocks.transactionPrepare.mockResolvedValue(true);
        mocks.transactionActivate.mockReturnValue(true);
        mocks.transactionIsCurrent.mockReturnValue(true);
        mocks.transactionCanActivate.mockReturnValue(true);
        mocks.runProjectLoadTransaction.mockReturnValue({
            prepare: mocks.transactionPrepare,
            activate: mocks.transactionActivate,
            abandon: vi.fn(),
            isCurrent: mocks.transactionIsCurrent,
            canActivate: mocks.transactionCanActivate,
        });
        mocks.ensureTrackStrips.mockReturnValue({ status: 'ready', externalPluginActivations: [] });
        mocks.rearmInputMonitoring.mockResolvedValue(undefined);
        mocks.trackStoreValue.value = null;
        mocks.clearLastProjectDirectoryBinding.mockResolvedValue(undefined);
    });

    describe('forgetting the folder of the replaced project', () => {
        const buildTemplate = (): Promise<void> => {
            mocks.projectState.value = { ...mocks.projectState.value, projectId: 'template-project' };
            return Promise.resolve();
        };

        beforeEach(() => {
            mocks.projectState.value = { ...mocks.projectState.value, projectId: 'outgoing-project' };
            mocks.executeAppAction.mockImplementation(buildTemplate);
        });

        it('forgets the previous folder once the template is persisted', async () => {
            await expect(createFromTemplate('pop-song')).resolves.toBe(true);

            expect(mocks.clearLastProjectDirectoryBinding).toHaveBeenCalledExactlyOnceWith('template-project');
            expect(mocks.clearLastProjectDirectoryBinding.mock.invocationCallOrder[0]!).toBeGreaterThan(
                mocks.finalize.mock.invocationCallOrder[0]!
            );
        });

        it('forgets the previous folder when the template committed with recovery errors', async () => {
            const committedFailure = new Error('macro history failed after commit');
            mocks.executeAppAction.mockImplementation(async () => {
                await buildTemplate();
                throw committedFailure;
            });
            mocks.isAppActionCommittedError.mockImplementation((error) => error === committedFailure);

            await expect(createFromTemplate('pop-song')).resolves.toBe(true);

            expect(mocks.clearLastProjectDirectoryBinding).toHaveBeenCalledExactlyOnceWith('template-project');
        });

        // As New Project does: a committed project replaces the previous one
        // whether or not its first snapshot landed.
        it('forgets the previous folder when the committed template fails its first snapshot', async () => {
            mocks.compactProject.mockRejectedValue(new Error('initial compaction failed'));
            mocks.finalize.mockResolvedValue('authority-mismatch');

            await expect(createFromTemplate('pop-song')).resolves.toBe(false);

            expect(mocks.clearLastProjectDirectoryBinding).toHaveBeenCalledExactlyOnceWith('template-project');
        });

        it('creates the project and warns when the previous folder cannot be forgotten', async () => {
            mocks.clearLastProjectDirectoryBinding.mockRejectedValue(new Error('IndexedDB unavailable'));

            await expect(createFromTemplate('pop-song')).resolves.toBe(true);

            expect(mocks.notifyUser).toHaveBeenCalledExactlyOnceWith(
                'New project opened, but this browser could not update its startup folder.',
                'warning'
            );
        });

        it.each([
            ['its transition is refused', () => mocks.transactionPrepare.mockResolvedValue(false)],
            ['superseded while playback stops', () => mocks.transactionIsCurrent.mockReturnValueOnce(false)],
            [
                'superseded during native teardown',
                () => mocks.transactionIsCurrent.mockReturnValueOnce(true).mockReturnValueOnce(false),
            ],
            [
                'refused by the reset',
                () => mocks.resetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'reset-active' }),
            ],
            [
                'superseded during the template action',
                () =>
                    mocks.executeAppAction.mockImplementation(async () => {
                        await buildTemplate();
                        mocks.transactionIsCurrent.mockReturnValue(false);
                    }),
            ],
            [
                'superseded while the template persists',
                () =>
                    mocks.compactProject.mockImplementation(() => {
                        mocks.transactionIsCurrent.mockReturnValue(false);
                        return Promise.resolve();
                    }),
            ],
            [
                'failed before the template committed',
                () => mocks.executeAppAction.mockRejectedValue(new Error('template build failed')),
            ],
        ])('keeps the previous folder when the creation is %s', async (_case, arrange) => {
            arrange();

            await createFromTemplate('pop-song');

            expect(mocks.clearLastProjectDirectoryBinding).not.toHaveBeenCalled();
        });
    });

    it('rejects an unknown template before dispatch', async () => {
        const created = await createFromTemplate('unknown-template');

        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(created).toBe(false);
    });

    it('dispatches template construction through the action boundary', async () => {
        const created = await createFromTemplate('pop-song');

        expect(mocks.stopPlayback).toHaveBeenCalledOnce();
        expect(mocks.resetAudioGraph).toHaveBeenCalledOnce();
        expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce();
        // The outgoing carries end at the switch itself, never at the teardown.
        expect(mocks.unloadPlugin).not.toHaveBeenCalled();
        expect(mocks.settleProjectSwitchPluginTeardown.mock.calls).toEqual([['switched']]);
        expect(mocks.executeAppAction).toHaveBeenCalledWith(
            { type: 'createProjectFromTemplate', payload: { templateId: 'pop-song' } },
            { skipMacroRecording: true }
        );
        const actionOrder = mocks.executeAppAction.mock.invocationCallOrder[0];
        const resetOrder = mocks.resetAudioGraph.mock.invocationCallOrder[0];
        if (actionOrder === undefined || resetOrder === undefined) {
            throw new Error('expected reset and template action calls');
        }
        expect(actionOrder).toBeGreaterThan(resetOrder);
        expect(mocks.createPopSongTemplate).not.toHaveBeenCalled();
        expect(created).toBe(true);
    });

    /**
     * C4 — the action ran past the authority switch, so the previous project is
     * out of the stores: `ensureTrackStrips` reads a track store the projection
     * reset just emptied, and rebuilding from it would only look like a
     * recovery while autosave compacted the half-built template over the user's
     * project on disk.
     */
    it('converts a rejected template action to a failed outcome without a false recovery', async () => {
        mocks.executeAppAction.mockRejectedValue(new Error('device setup failed'));
        // The build died before any snapshot, so nothing of the template
        // reached storage and the reset cannot finalize.
        mocks.finalize.mockResolvedValue('authority-mismatch');

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);
        expect(mocks.resetAudioGraph).toHaveBeenCalledOnce();
        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();
        expect(mocks.startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('recovers when initial graph reset throws after partial teardown', async () => {
        mocks.resetAudioGraph.mockImplementationOnce(() => {
            throw new Error('partial teardown');
        });

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);
        expect(mocks.resetAudioGraph).toHaveBeenCalledTimes(2);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('keeps recovery failures inside the boolean outcome boundary', async () => {
        // Fails before the authority switch, which is the only point at which
        // there is a previous project left to rebuild.
        mocks.unloadPluginsBeforeProjectSwitch.mockRejectedValue(new Error('native teardown failed'));
        mocks.resetAudioGraph
            .mockImplementationOnce(() => undefined)
            .mockImplementationOnce(() => {
                throw new Error('recovery reset failed');
            });
        mocks.ensureTrackStrips.mockImplementationOnce(() => {
            throw new Error('strip rebuild failed');
        });

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);
        expect(mocks.resetAudioGraph).toHaveBeenCalledTimes(2);
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
    });

    /**
     * C4 — the template's writes did commit, so this project is the one the
     * user keeps: its branch list has to become durable and autosave has to
     * protect it from here. The previous project's graph is not restored, which
     * past the switch would only look like a recovery.
     */
    it('reports success when template truth committed before a degraded post-commit failure', async () => {
        const committedFailure = new Error('macro history failed after commit');
        mocks.executeAppAction.mockRejectedValue(committedFailure);
        mocks.isAppActionCommittedError.mockImplementation((error) => error === committedFailure);

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);
        expect(mocks.resetAudioGraph).toHaveBeenCalledOnce();
        expect(mocks.ensureTrackStrips).not.toHaveBeenCalled();
        expect(mocks.finalize).toHaveBeenCalledOnce();
        expect(mocks.startCrdtAutoSave).toHaveBeenCalledOnce();
    });

    it('lets project-replacement templates own the CRDT authority swap', async () => {
        await expect(createFromTemplate('empty')).resolves.toBe(true);

        expect(mocks.newProject).toHaveBeenCalledOnce();
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.runProjectLoadTransaction).not.toHaveBeenCalled();
        expect(mocks.resetModuleStoresToDefault).not.toHaveBeenCalled();
    });

    it('hands a project-replacement template its caller continuation check', async () => {
        const shouldProceed = (): boolean => true;

        await expect(createFromTemplate('empty', { shouldProceed })).resolves.toBe(true);

        expect(mocks.newProject).toHaveBeenCalledWith('Untitled', {
            outgoingProject: 'save-closed-takes',
            shouldProceed,
        });
    });

    it("hands a project-replacement template the caller's Don't Save choice", async () => {
        const shouldProceed = (): boolean => true;

        await expect(createFromTemplate('empty', { outgoingProject: 'discard', shouldProceed })).resolves.toBe(true);

        expect(mocks.newProject).toHaveBeenCalledWith('Untitled', { outgoingProject: 'discard', shouldProceed });
    });

    // Choosing the open project's Recent entry starts no transaction of its own,
    // so an activated template stays current: only its caller's check can tell
    // it the user chose to stay.
    it('hands the previous project back when its caller withdraws it during native teardown', async () => {
        const unloading = Promise.withResolvers<void>();
        let isStillChosen = true;
        mocks.unloadPluginsBeforeProjectSwitch.mockReturnValueOnce(unloading.promise);

        const creation = createFromTemplate('pop-song', { shouldProceed: () => isStillChosen });
        await vi.waitFor(() => expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce());
        isStillChosen = false;
        unloading.resolve();

        await expect(creation).resolves.toBe(false);
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        // The rebuild reactivates the outgoing plugins from the live state the
        // teardown carried, which the unkeyed unload would have dropped.
        expect(mocks.unloadPlugin).not.toHaveBeenCalled();
        expect(mocks.settleProjectSwitchPluginTeardown.mock.calls).toEqual([['refused']]);
        expect(mocks.settleProjectSwitchPluginTeardown.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mocks.ensureTrackStrips.mock.invocationCallOrder[0]!
        );
        expect(mocks.startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('does not activate a template its caller withdrew before it began', async () => {
        await expect(createFromTemplate('pop-song', { shouldProceed: () => false })).resolves.toBe(false);

        expect(mocks.transactionActivate).not.toHaveBeenCalled();
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
    });

    it('bails before teardown when its caller withdraws it during stopPlayback', async () => {
        const playbackStop = Promise.withResolvers<void>();
        let isStillChosen = true;
        mocks.stopPlayback.mockReturnValueOnce(playbackStop.promise);

        const creation = createFromTemplate('pop-song', { shouldProceed: () => isStillChosen });
        await vi.waitFor(() => expect(mocks.stopPlayback).toHaveBeenCalledOnce());
        isStillChosen = false;
        playbackStop.resolve();

        await expect(creation).resolves.toBe(false);
        expect(mocks.stopActiveAutoSave).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.unloadPluginsBeforeProjectSwitch).not.toHaveBeenCalled();
        expect(mocks.unloadPlugin).not.toHaveBeenCalled();
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('hands the reset a switch check that reads its caller withdrawal', async () => {
        let isStillChosen = true;
        mocks.resetCrdtProject.mockImplementationOnce(
            (_name: string, _onAuthorityReplaced?: () => void, isQuietAtSwitch?: () => boolean) => {
                isStillChosen = false;
                if (isQuietAtSwitch?.() === false) {
                    return Promise.resolve({ status: 'transport-active' });
                }
                return Promise.resolve({ status: 'replaced', finalize: mocks.finalize });
            }
        );

        await expect(createFromTemplate('pop-song', { shouldProceed: () => isStillChosen })).resolves.toBe(false);

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('runs the project-transition machinery before template construction', async () => {
        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.transactionPrepare).toHaveBeenCalledOnce();
        expect(mocks.transactionActivate).toHaveBeenCalledOnce();
        expect(mocks.stopActiveAutoSave).toHaveBeenCalledOnce();
        expect(mocks.resetCrdtProject).toHaveBeenCalledWith('Pop Song', expect.any(Function), expect.any(Function));
        // The template owns the document from that call on, so the pedals
        // latched under the project just left are forgotten here and not at the
        // earlier graph reset, which restoreAudioGraph can still undo.
        expect(mocks.forgetProjectLatchedPedals).toHaveBeenCalledOnce();
        expect(mocks.forgetProjectLatchedPedals.mock.invocationCallOrder[0]!).toBeGreaterThan(
            mocks.resetCrdtProject.mock.invocationCallOrder[0]!
        );
        expect(mocks.projectActionHistoryToStore).toHaveBeenCalledOnce();
        expect(mocks.resetModuleStoresToDefault).toHaveBeenCalledOnce();
        expect(mocks.clearUndoHistory).toHaveBeenCalledOnce();
        expect(mocks.startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(mocks.compactProject).toHaveBeenCalledOnce();

        // Transition machinery must land BEFORE the template action runs.
        const prepareOrder = mocks.transactionPrepare.mock.invocationCallOrder[0];
        const stopOrder = mocks.stopPlayback.mock.invocationCallOrder[0];
        const storeResetOrder = mocks.resetModuleStoresToDefault.mock.invocationCallOrder[0];
        const actionOrder = mocks.executeAppAction.mock.invocationCallOrder[0];
        const autosaveOrder = mocks.startCrdtAutoSave.mock.invocationCallOrder[0];
        if (
            prepareOrder === undefined ||
            stopOrder === undefined ||
            storeResetOrder === undefined ||
            actionOrder === undefined ||
            autosaveOrder === undefined
        ) {
            throw new Error('expected all transition steps to be called');
        }
        expect(stopOrder).toBeGreaterThan(prepareOrder);
        expect(storeResetOrder).toBeGreaterThan(stopOrder);
        expect(actionOrder).toBeGreaterThan(storeResetOrder);
        expect(autosaveOrder).toBeGreaterThan(actionOrder);
        // C3 — the template is not the durable project until the reset is
        // finalized, so autosave must not run before that answer.
        const compactionOrder = mocks.compactProject.mock.invocationCallOrder[0]!;
        const finalizeOrder = mocks.finalize.mock.invocationCallOrder[0]!;
        expect(finalizeOrder).toBeGreaterThan(compactionOrder);
        expect(autosaveOrder).toBeGreaterThan(finalizeOrder);
    });

    // C1 — every refusal is decided before the switch, so the previous project
    // is still the live one and this is an ordinary abort.
    it('restores the previous project when the reset is refused', async () => {
        mocks.resetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'reset-active' });

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        // A refusal at the reset keeps the outgoing project's carries, removal
        // carries included, for the graph rebuilt above.
        expect(mocks.unloadPlugin).not.toHaveBeenCalled();
        expect(mocks.settleProjectSwitchPluginTeardown.mock.calls).toEqual([['refused']]);
        expect(mocks.startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(mocks.compactProject).not.toHaveBeenCalled();
        expect(mocks.finalize).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('re-arms input monitoring for an on track after restoring the previous graph', async () => {
        mocks.resetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'reset-active' });
        mocks.trackStoreValue.value = {
            tracks: [
                { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
                { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
            ],
            selectedTrackId: null,
        };

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        // The reset released the capture and the abort rebuilt the previous
        // project's strips, so the restore hands the previous project's tracks
        // to the shared re-arm law — the single predicate that arms the 'on'
        // track and leaves the 'off' track alone.
        expect(mocks.rearmInputMonitoring).toHaveBeenCalledOnce();
        expect(mocks.rearmInputMonitoring).toHaveBeenCalledWith([
            { id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' },
            { id: 'off-1', inputMonitoring: 'off', inputId: 'in-2' },
        ]);
    });

    it('does not re-arm when the previous graph rebuild fails', async () => {
        mocks.resetCrdtProject.mockResolvedValue({ status: 'refused', reason: 'reset-active' });
        mocks.trackStoreValue.value = {
            tracks: [{ id: 'on-1', inputMonitoring: 'on', inputId: 'in-1' }],
            selectedTrackId: null,
        };
        mocks.ensureTrackStrips.mockImplementationOnce(() => {
            throw new Error('strip rebuild failed');
        });

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.rearmInputMonitoring).not.toHaveBeenCalled();
    });

    // C2 — nothing of the template reached storage, so the reset cannot
    // finalize and autosave must stay stopped: starting it would compact the
    // half-built template over the user's own project on disk.
    it('leaves autosave stopped when the initial snapshot fails to persist', async () => {
        mocks.compactProject.mockRejectedValue(new Error('initial compaction failed'));
        mocks.finalize.mockResolvedValue('authority-mismatch');

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.finalize).toHaveBeenCalledOnce();
        expect(mocks.startCrdtAutoSave).not.toHaveBeenCalled();
    });

    /**
     * C8 — the template is published either way, so an unfinalized reset
     * leaves a clean-looking workspace over storage that still holds the
     * previous project. The durability barrier is what stops a recovery caller
     * from closing that session, and only the normal save path clears it.
     */
    it('marks the template not durable when the reset cannot finalize', async () => {
        mocks.finalize.mockResolvedValue('authority-mismatch');

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.finalize).toHaveBeenCalledOnce();
        expect(projectStore.value?.identityPersistencePending).toBe(true);
        expect(projectStore.value?.initialized).toBe(true);
        expect(mocks.startCrdtAutoSave).not.toHaveBeenCalled();
    });

    it('returns false without teardown when the transition is superseded', async () => {
        mocks.transactionPrepare.mockResolvedValue(false);

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('bails before any teardown when superseded mid-flight during stopPlayback', async () => {
        mocks.transactionIsCurrent.mockReturnValueOnce(false);

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.stopPlayback).toHaveBeenCalledOnce();
        expect(mocks.stopActiveAutoSave).not.toHaveBeenCalled();
        expect(mocks.resetAudioGraph).not.toHaveBeenCalled();
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
        expect(mocks.resetModuleStoresToDefault).not.toHaveBeenCalled();
        expect(mocks.clearUndoHistory).not.toHaveBeenCalled();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
        expect(mocks.startCrdtAutoSave).not.toHaveBeenCalled();
        expect(mocks.compactProject).not.toHaveBeenCalled();
    });

    it('does not replace authority when superseded during native teardown', async () => {
        const unloading = Promise.withResolvers<void>();
        mocks.unloadPluginsBeforeProjectSwitch.mockReturnValueOnce(unloading.promise);
        mocks.transactionIsCurrent.mockReturnValueOnce(true).mockReturnValueOnce(false);

        const creation = createFromTemplate('pop-song');
        await vi.waitFor(() => expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledOnce());
        unloading.resolve();

        await expect(creation).resolves.toBe(false);
        expect(mocks.resetCrdtProject).not.toHaveBeenCalled();
        // The player stays in the old project, whose graph restoreAudioGraph
        // rebuilds above, so a damper still held must survive the abandoned
        // template creation.
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    // A Play or Record pressed while the reset awaits its durable steps is
    // rolling at the switch, and only the reset can see that; it refuses, and
    // this caller stops the transport and asks again.
    it('stops the transport and asks again when the reset finds it rolling', async () => {
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.resetCrdtProject).toHaveBeenCalledTimes(2);
        expect(mocks.stopPlayback).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = mocks.resetCrdtProject.mock.invocationCallOrder;
        expect(mocks.stopPlayback.mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(mocks.stopPlayback.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(mocks.forgetProjectLatchedPedals).toHaveBeenCalledOnce();
    });

    it('saves a take that its own first stop commits before the switch', async () => {
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.takesSettled.value++;
            return Promise.resolve();
        });

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(mocks.saveProject.mock.invocationCallOrder[0]!).toBeLessThan(
            mocks.resetCrdtProject.mock.invocationCallOrder[0]!
        );
    });

    // Don't Save drops the outgoing project, so a take its own stop commits is
    // acknowledged without the save that would persist every dropped edit.
    it("does not save the outgoing project for a take its own stop commits after the user chose Don't Save", async () => {
        mocks.stopPlayback.mockImplementationOnce(() => {
            mocks.takesSettled.value++;
            return Promise.resolve();
        });

        await expect(createFromTemplate('pop-song', { outgoingProject: 'discard' })).resolves.toBe(true);

        expect(mocks.saveProject).not.toHaveBeenCalled();
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
    });

    it('resets the audio graph and unloads the plugins again before asking again after a refused reset', async () => {
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.resetAudioGraph).toHaveBeenCalledTimes(2);
        expect(mocks.unloadPluginsBeforeProjectSwitch).toHaveBeenCalledTimes(2);
        const [firstReset, secondReset] = mocks.resetCrdtProject.mock.invocationCallOrder;
        expect(mocks.resetAudioGraph.mock.invocationCallOrder[1]!).toBeGreaterThan(firstReset!);
        expect(mocks.resetAudioGraph.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
        expect(mocks.unloadPluginsBeforeProjectSwitch.mock.invocationCallOrder[1]!).toBeLessThan(secondReset!);
    });

    it('keeps stopping and asking until the reset finds the transport idle', async () => {
        mocks.resetCrdtProject
            .mockResolvedValueOnce({ status: 'transport-active' })
            .mockResolvedValueOnce({ status: 'transport-active' });

        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.resetCrdtProject).toHaveBeenCalledTimes(3);
        expect(mocks.stopPlayback).toHaveBeenCalledTimes(3);
    });

    it('does not replace authority when superseded while the refused roll is being stopped', async () => {
        const extraStop = Promise.withResolvers<void>();
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockResolvedValueOnce(undefined).mockReturnValueOnce(extraStop.promise);

        const creation = createFromTemplate('pop-song');
        await vi.waitFor(() => expect(mocks.stopPlayback).toHaveBeenCalledTimes(2));
        mocks.transactionIsCurrent.mockReturnValue(false);
        extraStop.resolve();

        await expect(creation).resolves.toBe(false);
        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
    });

    it('restores the previous project when the stop after a refused reset rejects', async () => {
        mocks.resetCrdtProject.mockResolvedValueOnce({ status: 'transport-active' });
        mocks.stopPlayback.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('recorder flush failed'));

        await expect(createFromTemplate('pop-song')).resolves.toBe(false);

        expect(mocks.resetCrdtProject).toHaveBeenCalledOnce();
        expect(mocks.forgetProjectLatchedPedals).not.toHaveBeenCalled();
        expect(mocks.finalize).not.toHaveBeenCalled();
        expect(mocks.ensureTrackStrips).toHaveBeenCalledOnce();
        expect(mocks.startCrdtAutoSave).toHaveBeenCalledOnce();
        expect(mocks.executeAppAction).not.toHaveBeenCalled();
    });

    it('holds the runtime transition lease through the template action', async () => {
        const action = Promise.withResolvers<void>();
        const releaseRuntimeTransition = vi.fn();
        mocks.acquireRuntimeTransition.mockResolvedValueOnce(releaseRuntimeTransition);
        mocks.executeAppAction.mockReturnValueOnce(action.promise);
        // Asked after the stop, after the teardown, by the reset helper before its
        // first attempt, and last once the action has settled.
        mocks.transactionIsCurrent
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(true)
            .mockReturnValueOnce(false);
        const creation = createFromTemplate('pop-song');
        await vi.waitFor(() => expect(mocks.executeAppAction).toHaveBeenCalledOnce());
        expect(releaseRuntimeTransition).not.toHaveBeenCalled();
        action.resolve();
        await expect(creation).resolves.toBe(false);
        expect(releaseRuntimeTransition).toHaveBeenCalledOnce();
    });

    it('flushes pending CRDT writes after the store reset and before the async template action', async () => {
        // CC-10 regression: the pre-build resetModuleStoresToDefault writes an
        // empty tracks slot to the CRDT-backed trackStore OUTSIDE the action
        // transaction, scheduling an unscoped requestAnimationFrame flush. Because
        // the template handler is async, that deferred empty write can land AFTER
        // the rebuilt tracks, reverting the projection to an empty "Untitled
        // Project". createFromTemplate must commit that teardown baseline (flush)
        // between the reset and the rebuild action so no stale write survives.
        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        expect(mocks.flushAutomergeStorageWrites).toHaveBeenCalledTimes(2);

        const storeResetOrder = mocks.resetModuleStoresToDefault.mock.invocationCallOrder[0];
        const preActionFlushOrder = mocks.flushAutomergeStorageWrites.mock.invocationCallOrder[0];
        const postActionFlushOrder = mocks.flushAutomergeStorageWrites.mock.invocationCallOrder[1];
        const actionOrder = mocks.executeAppAction.mock.invocationCallOrder[0];
        if (
            storeResetOrder === undefined ||
            preActionFlushOrder === undefined ||
            postActionFlushOrder === undefined ||
            actionOrder === undefined
        ) {
            throw new Error('expected the store reset, flushes, and template action to all be called');
        }
        expect(preActionFlushOrder).toBeGreaterThan(storeResetOrder);
        expect(actionOrder).toBeGreaterThan(preActionFlushOrder);
        expect(postActionFlushOrder).toBeGreaterThan(actionOrder);
    });

    it('publishes workspace-ready only after the template action commits, never during the async build', async () => {
        // CC-10 (ready-before-settle): initProject deliberately leaves the project
        // not-ready during the async build; createFromTemplate is the single seam
        // that latches workspace-ready (initialized: true) — and only AFTER the
        // template action's writes (tracks + selection) have committed, so a track
        // the user clicks the instant the workspace paints is not clobbered by the
        // template's late-landing setTrackState (devices.spec.ts:11 under load).
        await expect(createFromTemplate('pop-song')).resolves.toBe(true);

        const readyCallIndex = mocks.projectSet.mock.calls.findIndex(
            (call) => (call[0] as { initialized?: boolean } | undefined)?.initialized === true
        );
        expect(readyCallIndex).toBeGreaterThanOrEqual(0);

        const readyOrder = mocks.projectSet.mock.invocationCallOrder[readyCallIndex];
        const actionOrder = mocks.executeAppAction.mock.invocationCallOrder[0];
        if (readyOrder === undefined || actionOrder === undefined) {
            throw new Error('expected the template action and the ready latch to both run');
        }
        expect(readyOrder).toBeGreaterThan(actionOrder);
    });
});
