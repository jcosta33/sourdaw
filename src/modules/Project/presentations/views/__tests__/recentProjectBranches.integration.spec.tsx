import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    confirmUser: vi.fn<(options: ConfirmUserOptions) => Promise<boolean>>(),
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    clearRuntimeCachedAudioBuffers: vi.fn(),
    ensureAudioEngineInitialized: vi.fn(() => Promise.resolve()),
    exportCachedAudioBuffers: vi.fn(() => Promise.resolve({})),
    getAudioContext: vi.fn(() => ({})),
    importCachedAudioBuffers: vi.fn(() => Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })),
    prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
    resetAudioGraph: vi.fn(),
    setMasterGainValue: vi.fn(),
}));

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    reconcileRuntimeStripsFromProject: vi.fn(async () => ({ status: 'ready', failedTrackIds: [] })),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('../../../useCases/projectPersistence/saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));

async function boot() {
    const [
        { loadRecentProject },
        { buildProjectData },
        { getProjectSnapshotKey },
        { stopActiveAutoSave },
        { newProject },
        { setProjectIdentityTransitionDependencies },
        { initProjectDirtyTracking },
        { saveProject },
        { saveProjectBeforeReplacement },
        { projectOriginalMediaPort },
        { writeNamedProjectJsonByKey },
        { defaultProjectStoreState, projectStore },
        crdt,
        crdtStores,
        { BranchManagerDialog },
        command,
        commandStores,
        arrangement,
        arrangementStores,
        automation,
        midi,
        transport,
        workspaceShell,
        { Container },
        storage,
        { fillAudioEngineToken },
        { fillCommandRegisteredPorts },
        { fillCrdtDocumentRegisteredPorts },
        { registerKernelPorts },
        { registerProjectLifecycle },
        { registerProjectSlotProjections },
        { registerSupportingServicePorts },
    ] = await Promise.all([
        import('../../../useCases/recentProjects/loadRecentProject'),
        import('../../../useCases/projectPersistence/fileIO/buildProjectData'),
        import('../../../useCases/projectPersistence/getProjectSnapshotKey'),
        import('../../../useCases/projectPersistence/helpers/stopActiveAutoSave'),
        import('../../../useCases/projectPersistence/newProject'),
        import('../../../useCases/projectPersistence/projectIdentityTransitionDependencies'),
        import('../../../useCases/projectPersistence/saveProject/initProjectDirtyTracking'),
        import('../../../useCases/projectPersistence/saveProject/saveProject'),
        import('../../../useCases/projectPersistence/saveProject/saveProjectBeforeReplacement'),
        import('../../../ports/projectOriginalMediaPort'),
        import('../../../repositories/project/writeNamedProjectJsonByKey'),
        import('../../../stores/projectStore'),
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/CrdtDocument/stores'),
        import('#/modules/CrdtDocument/presentations/views'),
        import('#/modules/Command/useCases'),
        import('#/modules/Command/stores'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/Automation/useCases'),
        import('#/modules/MIDI/useCases'),
        import('#/modules/Transport/useCases'),
        import('#/modules/WorkspaceShell/useCases'),
        import('#/infra/di/Container'),
        import('#/infra/store/storage/createAutomergeStorage'),
        import('#/app/__tests__/fillAudioEngineToken'),
        import('#/app/__tests__/fillCommandRegisteredPorts'),
        import('#/app/__tests__/fillCrdtDocumentRegisteredPorts'),
        import('#/app/registerKernelPorts'),
        import('#/app/registerProjectLifecycle'),
        import('#/app/registerProjectSlotProjections'),
        import('#/app/registerSupportingServicePorts'),
    ]);

    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    Container.clear();
    fillAudioEngineToken();
    storage.configureAutomergeStoragePort(null);
    crdt.resetCrdtProjectAuthority('recent project branches integration');
    crdt.initBranchState();
    await crdt.whenBranchStateSettled();
    crdt.registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    registerProjectLifecycle();
    registerKernelPorts();
    registerSupportingServicePorts();
    automation.setAutomationParameterRangeResolver(
        arrangement.getAutomationParameterRange,
        arrangement.getAutomationParameterUnavailableReason
    );
    commandStores.clearHandlerRegistry();
    commandStores.registerHandlerMap(arrangement.getArrangementHandlers());
    commandStores.registerHandlerMap(transport.getTransportHandlers());
    commandStores.registerHandlerMap(automation.getAutomationHandlers());
    commandStores.registerHandlerMap(midi.getMidiNoteTransformHandlers());
    commandStores.registerHandlerMap(midi.getChordTrackHandlers());
    commandStores.registerHandlerMap({ saveProject: workspaceShell.getWorkspaceHandlers().saveProject });
    command.setActionHistoryMetadataPort({
        record: crdt.recordActionHistoryEntry,
        recordBatch: crdt.recordActionHistoryEntries,
        markReverted: crdt.markActionHistoryEntryReverted,
        clear: crdt.clearActionHistory,
    });
    command.clearUndoHistory();
    command.resetActionReplayAuthority();
    arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
    projectOriginalMediaPort.configure({
        capture: () => Promise.resolve({ media: new Map(), unavailable: [] }),
        restore: async () => undefined,
        activate: async () => undefined,
    });
    setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
    projectStore.set({ ...structuredClone(defaultProjectStoreState), loading: false, initialized: true });
    const stopProjectionBridge = crdt.setupProjectionBridge();
    const stopDirtyTracking = initProjectDirtyTracking();

    return {
        loadRecentProject,
        buildProjectData,
        getProjectSnapshotKey,
        newProject,
        saveProject,
        saveProjectBeforeReplacement,
        writeNamedProjectJsonByKey,
        projectStore,
        crdt,
        branchStore: crdtStores.branchStore,
        BranchManagerDialog,
        command,
        arrangementStores,
        storage,
        dispose() {
            stopDirtyTracking();
            stopProjectionBridge();
            stopActiveAutoSave();
            command.clearUndoHistory();
            command.resetActionReplayAuthority();
            commandStores.clearHandlerRegistry();
            Container.clear();
            storage.configureAutomergeStoragePort(null);
            crdt.removeCrdtDoc(crdt.DOC_PREFIX_ROOT);
        },
    };
}

type Runtime = Awaited<ReturnType<typeof boot>>;

let runtime: Runtime;

const blobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');

async function settleFrames(): Promise<void> {
    await new Promise((resolve) => requestAnimationFrame(resolve));
    runtime.storage.flushAutomergeStorageWrites();
}

function trackNames(): string[] {
    return (runtime.arrangementStores.trackStore.value?.tracks ?? []).map((track) => track.name);
}

async function addTrack(name: string): Promise<void> {
    await runtime.command.executeAppAction({ type: 'addTrack', payload: { name, kind: 'midi', select: false } });
    await settleFrames();
}

function openBranchDialog() {
    return render(<runtime.BranchManagerDialog onClose={() => undefined} />);
}

async function forkInDialog(name: string): Promise<string> {
    const dialog = openBranchDialog();
    try {
        const nameField = screen.getByRole('textbox', { name: 'New branch name' });
        fireEvent.change(nameField, { target: { value: name } });
        fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));
        await waitFor(
            () => {
                expect(runtime.branchStore.value?.activeBranchId).not.toBe('main');
                expect(nameField).toHaveValue('');
            },
            { timeout: 10_000 }
        );
        const forkId = runtime.branchStore.value?.activeBranchId;
        if (!forkId) {
            throw new Error('Expected forked branch to become active');
        }
        return forkId;
    } finally {
        dialog.unmount();
    }
}

async function switchInDialog(name: string, branchId: string, expectTracks: () => void): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: `Switch to ${name}` }));
    await waitFor(
        () => {
            expect(runtime.branchStore.value?.activeBranchId).toBe(branchId);
            expectTracks();
        },
        { timeout: 10_000 }
    );
    await runtime.crdt.persistCrdtProject();
}

async function deleteInDialog(name: string): Promise<void> {
    const dialog = openBranchDialog();
    try {
        mocks.confirmUser.mockResolvedValueOnce(true);
        fireEvent.click(screen.getByRole('button', { name: `Delete ${name}` }));
        await waitFor(
            () => {
                expect(runtime.branchStore.value?.branches.some((branch) => branch.name === name)).toBe(false);
            },
            { timeout: 10_000 }
        );
    } finally {
        dialog.unmount();
    }
}

describe('recent project multi-branch persistence integration', () => {
    let settleWorkers: () => Promise<void>;

    beforeEach(async () => {
        vi.resetModules();
        mocks.notifyUser.mockReset();
        mocks.confirmUser.mockReset().mockResolvedValue(false);
        localStorage.clear();
        sessionStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        Object.defineProperty(Blob.prototype, 'arrayBuffer', {
            configurable: true,
            writable: true,
            value(this: Blob) {
                return new Promise<ArrayBuffer>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result as ArrayBuffer);
                    reader.onerror = () => reject(reader.error ?? new Error('Blob read failed'));
                    reader.readAsArrayBuffer(this);
                });
            },
        });
        const workerHelper = await import('#/helpers/__tests__/nativePreparationWorker');
        workerHelper.installNativePreparationWorker();
        settleWorkers = workerHelper.settleNativePreparationWorkers;
        runtime = await boot();
    }, 60_000);

    afterEach(async () => {
        try {
            runtime.dispose();
            await settleWorkers();
        } finally {
            vi.unstubAllGlobals();
            if (blobArrayBuffer) {
                Object.defineProperty(Blob.prototype, 'arrayBuffer', blobArrayBuffer);
            } else {
                Reflect.deleteProperty(Blob.prototype, 'arrayBuffer');
            }
            localStorage.clear();
            sessionStorage.clear();
        }
    });

    it(
        'preserves all branches across save, replacement without prompting, and Recent reopen while Dub is active',
        { timeout: 60_000 },
        async () => {
            expect(await runtime.newProject('Song')).toBe(true);
            await addTrack('Main Track');
            const recentKey = runtime.getProjectSnapshotKey(runtime.projectStore.value!.createdAt);

            const dubId = await forkInDialog('Dub');
            await addTrack('Dub Extra');

            expect(await runtime.saveProject()).toBe(true);
            mocks.confirmUser.mockClear();

            expect(await runtime.saveProjectBeforeReplacement()).toBe('save-closed-takes');
            expect(mocks.confirmUser).not.toHaveBeenCalled();

            expect(await runtime.newProject('Other')).toBe(true);
            expect(mocks.confirmUser).not.toHaveBeenCalled();
            expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main']);

            expect(await runtime.loadRecentProject(recentKey)).toBe('committed');
            expect(runtime.projectStore.value?.name).toBe('Song');
            expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main', 'Dub']);
            expect(runtime.branchStore.value?.activeBranchId).toBe(dubId);
            expect(trackNames()).toContain('Main Track');
            expect(trackNames()).toContain('Dub Extra');

            const dialog = openBranchDialog();
            try {
                await switchInDialog('Main', 'main', () => {
                    expect(trackNames()).toContain('Main Track');
                    expect(trackNames()).not.toContain('Dub Extra');
                });
                await switchInDialog('Dub', dubId, () => {
                    expect(trackNames()).toContain('Dub Extra');
                });
            } finally {
                dialog.unmount();
            }
        }
    );

    it(
        'preserves an inactive Dub branch when saved from Main and restores Main active',
        { timeout: 60_000 },
        async () => {
            expect(await runtime.newProject('Song')).toBe(true);
            await addTrack('Main Track');
            const recentKey = runtime.getProjectSnapshotKey(runtime.projectStore.value!.createdAt);

            const dubId = await forkInDialog('Dub');
            await addTrack('Dub Extra');

            const dialog = openBranchDialog();
            try {
                await switchInDialog('Main', 'main', () => {
                    expect(trackNames()).toContain('Main Track');
                    expect(trackNames()).not.toContain('Dub Extra');
                });
            } finally {
                dialog.unmount();
            }

            expect(await runtime.saveProject()).toBe(true);
            expect(await runtime.saveProjectBeforeReplacement()).toBe('save-closed-takes');
            expect(mocks.confirmUser).not.toHaveBeenCalled();

            expect(await runtime.newProject('Other')).toBe(true);
            expect(await runtime.loadRecentProject(recentKey)).toBe('committed');

            expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main', 'Dub']);
            expect(runtime.branchStore.value?.activeBranchId).toBe('main');
            expect(trackNames()).toContain('Main Track');
            expect(trackNames()).not.toContain('Dub Extra');

            const reopenedDialog = openBranchDialog();
            try {
                await switchInDialog('Dub', dubId, () => {
                    expect(trackNames()).toContain('Dub Extra');
                });
            } finally {
                reopenedDialog.unmount();
            }
        }
    );

    it(
        'does not resurrect a deleted branch after re-saving as single-branch Main',
        { timeout: 60_000 },
        async () => {
            expect(await runtime.newProject('Song')).toBe(true);
            await addTrack('Main Track');
            const recentKey = runtime.getProjectSnapshotKey(runtime.projectStore.value!.createdAt);

            await forkInDialog('Dub');
            await addTrack('Dub Extra');
            expect(await runtime.saveProject()).toBe(true);

            const dialog = openBranchDialog();
            try {
                await switchInDialog('Main', 'main', () => {
                    expect(trackNames()).not.toContain('Dub Extra');
                });
            } finally {
                dialog.unmount();
            }

            await deleteInDialog('Dub');
            mocks.confirmUser.mockReset();

            expect(await runtime.saveProject()).toBe(true);
            expect(await runtime.newProject('Other')).toBe(true);
            expect(await runtime.loadRecentProject(recentKey)).toBe('committed');

            expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main']);
            expect(runtime.branchStore.value?.activeBranchId).toBe('main');
            expect(trackNames()).toContain('Main Track');
            expect(trackNames()).not.toContain('Dub Extra');
        }
    );

    it('opens a legacy single-branch Recent entry without a companion branch bundle', { timeout: 60_000 }, async () => {
        expect(await runtime.newProject('Legacy Song')).toBe(true);
        await addTrack('Legacy Track');
        const legacyKey = runtime.getProjectSnapshotKey(runtime.projectStore.value!.createdAt);
        const built = await runtime.buildProjectData();
        if (!built) {
            throw new Error('Expected built project snapshot');
        }

        expect(await runtime.newProject('Other')).toBe(true);
        await runtime.writeNamedProjectJsonByKey(legacyKey, JSON.stringify(built.data));

        expect(await runtime.loadRecentProject(legacyKey)).toBe('committed');
        expect(runtime.projectStore.value?.name).toBe('Legacy Song');
        expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main']);
        expect(trackNames()).toContain('Legacy Track');
    });
});
