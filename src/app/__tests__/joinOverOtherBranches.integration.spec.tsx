/**
 * Joining a session over a project that has other branches (#9081): the join asks before it
 * deletes them. Cancel keeps every branch and they still open after a restart; agreeing saves
 * the own project and joins.
 *
 * Composed here because the branches are made and opened through CrdtDocument's branch dialog.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    confirmUser: vi.fn<(options: ConfirmUserOptions) => Promise<boolean>>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));

async function boot() {
    const [
        project,
        projectStores,
        crdt,
        crdtStores,
        { BranchManagerDialog },
        command,
        arrangement,
        arrangementStores,
        transport,
        transportStores,
        collaborationPorts,
        audio,
        automerge,
        storage,
    ] = await Promise.all([
        import('#/modules/Project/useCases'),
        import('#/modules/Project/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/CrdtDocument/stores'),
        import('#/modules/CrdtDocument/presentations/views'),
        import('#/modules/Command/useCases'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/Transport/useCases'),
        import('#/modules/Transport/stores'),
        import('#/modules/Collaboration/ports'),
        import('#/modules/AudioEngine/useCases'),
        import('@automerge/automerge'),
        import('#/infra/store/storage/createAutomergeStorage'),
    ]);
    const [
        { fillCommandRegisteredPorts },
        { fillCrdtDocumentRegisteredPorts },
        { configureProjectOriginalMediaPort },
        { registerDeviceEnginePorts },
        { getProductionCommandHandlerMaps },
        { registerKernelPorts },
        { registerProjectSlotProjections },
        { registerProjectLifecycle },
        { registerLiveMidiInputPorts },
        { registerSupportingServicePorts },
    ] = await Promise.all([
        import('./fillCommandRegisteredPorts'),
        import('./fillCrdtDocumentRegisteredPorts'),
        import('../configureProjectOriginalMediaPort'),
        import('../registerDeviceEnginePorts'),
        import('../getProductionCommandHandlerMaps'),
        import('../registerKernelPorts'),
        import('../registerProjectSlotProjections'),
        import('../registerProjectLifecycle'),
        import('../registerLiveMidiInputPorts'),
        import('../registerSupportingServicePorts'),
    ]);

    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    // In the order the app's composition root starts up.
    crdt.initBranchState();
    crdt.registerCrdtStorageRuntime();
    registerProjectSlotProjections();
    registerProjectLifecycle();
    registerKernelPorts();
    configureProjectOriginalMediaPort();
    registerDeviceEnginePorts();
    registerSupportingServicePorts();
    registerLiveMidiInputPorts();
    arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
    command.registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    command.setActionHistoryMetadataPort({
        record: crdt.recordActionHistoryEntry,
        recordBatch: crdt.recordActionHistoryEntries,
        markReverted: crdt.markActionHistoryEntryReverted,
        clear: crdt.clearActionHistory,
    });
    crdt.sessionUndoWitnessStampPort.setProvider(command.stampSessionUndoWitness);
    collaborationPorts.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
    audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
    project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });

    return {
        project,
        projectStores,
        crdt,
        command,
        arrangementStores,
        transportStores,
        automerge,
        storage,
        BranchManagerDialog,
        branchStore: crdtStores.branchStore,
        /** Stop as a closing page does, which writes what autosave still holds. */
        async dispose() {
            window.dispatchEvent(new Event('pagehide'));
            await crdt.persistCrdtProject();
            await transport.stopPlayback();
        },
    };
}

type Runtime = Awaited<ReturnType<typeof boot>>;

let runtime: Runtime;

/** Restart the app over the same storage and run the start-up load. */
async function restart(): Promise<void> {
    await runtime.dispose();
    vi.resetModules();
    runtime = await boot();
    expect(await runtime.project.loadProject()).toBe(true);
}

function trackNames(): string[] {
    return (runtime.arrangementStores.trackStore.value?.tracks ?? []).map((track) => track.name);
}

async function addTrack(name: string): Promise<void> {
    await runtime.command.executeAppAction({ type: 'addTrack', payload: { name, kind: 'midi' } });
    runtime.storage.flushAutomergeStorageWrites();
}

async function createProject(name: string): Promise<void> {
    expect(await runtime.project.newProject(name)).toBe(true);
    await addTrack(`${name} track`);
}

/** Build the host's document, then leave the joiner's own project open. */
async function createHostThenOwn(): Promise<Uint8Array> {
    await createProject('Host');
    const root = runtime.crdt.getCrdtDoc(runtime.crdt.DOC_PREFIX_ROOT);
    if (!root) {
        throw new Error('Expected the host document');
    }
    const document = runtime.automerge.save(root);
    await createProject('Own');
    return document;
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

/** Every record of the stored project documents, or nothing when there is no such database. */
async function readStoredDocuments() {
    const name = 'sourdaw-crdt-docs';
    const known = await indexedDB.databases();
    if (!known.some((info) => info.name === name)) {
        return undefined;
    }
    const database = await settle(indexedDB.open(name));
    const stores = await Promise.all(
        Array.from(database.objectStoreNames, async (storeName) => {
            const store = database.transaction(storeName, 'readonly').objectStore(storeName);
            const [keys, values] = await Promise.all([settle(store.getAllKeys()), settle(store.getAll())]);
            return { storeName, keys, values };
        })
    );
    database.close();
    return stores;
}

function openBranchDialog() {
    const { BranchManagerDialog } = runtime;
    return render(<BranchManagerDialog onClose={() => undefined} />);
}

/** Fork through the dialog. The name field empties once the fork has finished. */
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
            throw new Error('Expected the new branch to be active');
        }
        return forkId;
    } finally {
        dialog.unmount();
    }
}

/** Click a branch row and wait until that branch is the open one and `expectTracks` holds. */
async function switchInDialog(name: string, branchId: string, expectTracks: () => void): Promise<void> {
    fireEvent.click(screen.getByRole('button', { name: `Switch to ${name}` }));
    await waitFor(
        () => {
            expect(runtime.branchStore.value?.activeBranchId).toBe(branchId);
            const activeLane = screen.getByText('You hear this one').closest('[aria-current="true"]');
            expect(activeLane).toHaveTextContent(name);
            expectTracks();
        },
        { timeout: 10_000 }
    );
    // The switch goes on saving after the list names the branch.
    await runtime.crdt.persistCrdtProject();
}

const blobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');

describe('joining a session over a project with other branches', () => {
    // One cold load of the whole app takes longer than the default hook limit.
    beforeEach(async () => {
        vi.resetModules();
        mocks.notifyUser.mockReset();
        mocks.confirmUser.mockReset().mockResolvedValue(false);
        localStorage.clear();
        sessionStorage.clear();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        // jsdom's Blob cannot be read, and saving a project reads one.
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
        installNativePreparationWorker();
        runtime = await boot();
    }, 60_000);

    afterEach(async () => {
        try {
            await runtime.dispose();
            await settleNativePreparationWorkers();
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
        'asks about the branches before changing anything, and Cancel keeps both branches',
        { timeout: 60_000 },
        async () => {
            const document = await createHostThenOwn();
            await runtime.crdt.whenBranchStateSettled();
            const forkId = await forkInDialog('Idea');
            await addTrack('Fork track');
            // Write what autosave is still waiting to, so that nothing but the join can change storage.
            window.dispatchEvent(new Event('pagehide'));
            await runtime.crdt.persistCrdtProject();
            const project = runtime.projectStores.projectStore.value;
            if (!project) {
                throw new Error('Expected the open project');
            }
            runtime.projectStores.projectStore.set({ ...project, dirty: true });
            const transport = runtime.transportStores.transportStore.value;
            if (!transport) {
                throw new Error('Expected the transport');
            }
            runtime.transportStores.transportStore.set({ ...transport, isPlaying: true });
            const branches = runtime.branchStore.value;
            const rootIdentity = runtime.crdt.captureProjectRootIdentity();
            const recent = runtime.project.getRecentProjects();
            const before = await readStoredDocuments();
            // Only what the join says counts.
            mocks.notifyUser.mockClear();

            expect(await runtime.project.openSharedProject({ document, shouldContinue: () => true })).toBe('stayed');

            expect(mocks.confirmUser).toHaveBeenCalledOnce();
            expect(mocks.confirmUser.mock.calls[0]?.[0]).toMatchObject({
                title: 'Leave “Own” and delete 1 branch?',
                confirmLabel: 'Delete branch',
            });
            expect(mocks.confirmUser.mock.calls[0]?.[0]?.fate?.removes.names?.map(({ name }) => name)).toEqual([
                '“Main”',
            ]);
            expect(mocks.notifyUser).not.toHaveBeenCalled();
            expect(runtime.branchStore.value?.branches.map((branch) => branch.name)).toEqual(['Main', 'Idea']);
            expect(trackNames()).toContain('Fork track');
            expect(trackNames()).not.toContain('Host track');
            expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
            expect(runtime.transportStores.transportStore.value?.isPlaying).toBe(true);
            expect(runtime.branchStore.value).toEqual(branches);
            expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootIdentity);
            expect(runtime.project.getRecentProjects()).toEqual(recent);
            expect(before).toBeDefined();
            expect(await readStoredDocuments()).toEqual(before);

            await restart();
            expect(runtime.projectStores.projectStore.value?.name).toBe('Own');
            expect(trackNames()).toContain('Fork track');
            const dialog = openBranchDialog();
            try {
                await switchInDialog('Main', 'main', () => {
                    expect(trackNames()).toContain('Own track');
                    expect(trackNames()).not.toContain('Fork track');
                });
                await switchInDialog('Idea', forkId, () => {
                    expect(trackNames()).toContain('Fork track');
                });
            } finally {
                dialog.unmount();
            }
        }
    );

    it(
        'joins after the user agrees to delete the branches, and keeps their own saved project',
        { timeout: 60_000 },
        async () => {
            const document = await createHostThenOwn();
            await runtime.crdt.whenBranchStateSettled();
            await forkInDialog('Idea');
            await addTrack('Fork track');
            window.dispatchEvent(new Event('pagehide'));
            await runtime.crdt.persistCrdtProject();
            const ownKey = runtime.project.getProjectSnapshotKey(
                runtime.projectStores.projectStore.value?.createdAt ?? 0
            );
            mocks.confirmUser.mockReset().mockResolvedValue(true);
            mocks.notifyUser.mockReset();

            expect(await runtime.project.openSharedProject({ document, shouldContinue: () => true })).toBe('opened');

            expect(mocks.confirmUser).toHaveBeenCalledOnce();
            expect(mocks.confirmUser.mock.calls[0]?.[0]?.title).toBe('Leave “Own” and delete 1 branch?');
            expect(runtime.projectStores.projectStore.value?.name).toBe('Host');
            expect(trackNames()).toContain('Host track');
            expect(trackNames()).not.toContain('Fork track');

            expect(runtime.project.getRecentProjects().some((entry) => entry.key === ownKey)).toBe(true);
            expect(await runtime.project.loadRecentProject(ownKey)).toBe('committed');
            expect(runtime.projectStores.projectStore.value?.name).toBe('Own');
            expect(trackNames()).toContain('Fork track');
        }
    );
});
