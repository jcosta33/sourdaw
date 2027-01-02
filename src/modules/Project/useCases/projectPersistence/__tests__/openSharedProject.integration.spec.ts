/**
 * Joining a session with an unrelated project open (#9081): the open project is saved and left,
 * the shared one opens, and nothing the joiner had is overwritten.
 *
 * Project, CrdtDocument, Command, Arrangement and Transport run for real over fake IndexedDB.
 * The folder links are held in memory, because directory handles cannot be cloned into it.
 */
import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { RECENT_PROJECTS_KEY } from '../../../models/ProjectData';

type FolderLink = { projectId: string; recentKey: string; root: { name: string } };

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn<(message: string, level: string) => void>(),
    confirmUser: vi.fn<(options: ConfirmUserOptions) => Promise<boolean>>(),
    leaveCollaborationSession: vi.fn<() => Promise<void>>(),
    openProjectDirectory: vi.fn(),
    failWriteOf: null as ((key: string) => boolean) | null,
    beforeWrite: null as ((key: string) => void) | null,
    beforeFolderClear: null as (() => Promise<void>) | null,
    failLinkRestore: false,
    afterNamedProjectRead: null as ((key: string) => Promise<void> | void) | null,
    links: new Map<string, FolderLink>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('../../../repositories/project/projectDirectory', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../repositories/project/projectDirectory')>();
    return { projectDirectory: { ...actual.projectDirectory, write: () => Promise.resolve() } };
});
vi.mock('../../../repositories/project/readNamedProjectJsonOrThrow', () => ({
    readNamedProjectJsonOrThrow: async (key: string) => {
        const actual = await vi.importActual<
            typeof import('../../../repositories/project/readNamedProjectJsonOrThrow')
        >('../../../repositories/project/readNamedProjectJsonOrThrow');
        const json = await actual.readNamedProjectJsonOrThrow(key);
        await mocks.afterNamedProjectRead?.(key);
        return json;
    },
}));
vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        beginProjectDirectorySelection: () => Promise.reject(new DOMException('No picker', 'AbortError')),
        cachedProjectDirectoryRoot: (projectId: string) => mocks.links.get(projectId)?.root ?? null,
        rememberProjectDirectoryRoot: () => undefined,
        loadProjectDirectoryRoot: (projectId: string) => Promise.resolve(mocks.links.get(projectId)?.root ?? null),
        loadProjectDirectoryBinding: (key: string) => Promise.resolve(mocks.links.get(key) ?? null),
        bindProjectDirectoryRoot: (projectId: string, root: { name: string }, recentKey: string) => {
            const link = { projectId, recentKey, root };
            mocks.links.set(projectId, link);
            mocks.links.set(`recent:${recentKey}`, link);
            mocks.links.set('last', link);
            return Promise.resolve();
        },
        clearLastProjectDirectoryBinding: (projectId?: string) => {
            mocks.links.delete('last');
            if (projectId) {
                mocks.links.delete(projectId);
            }
            return Promise.resolve();
        },
        detachProjectDirectoryLinks: async (projectId: string, recentKey: string) => {
            await mocks.beforeFolderClear?.();
            const previous = [projectId, `recent:${recentKey}`].flatMap((key) => {
                const link = mocks.links.get(key);
                mocks.links.delete(key);
                return link ? [{ key, link }] : [];
            });
            const last = mocks.links.get('last');
            if (last && (last.projectId === projectId || last.recentKey === recentKey)) {
                previous.push({ key: 'last', link: last });
                mocks.links.delete('last');
            }
            return {
                removedProjectLink: previous.some(({ key }) => key !== 'last'),
                restore: () => {
                    if (mocks.failLinkRestore) {
                        return Promise.reject(new Error('The link could not be written'));
                    }
                    for (const { key, link } of previous) {
                        if (!mocks.links.has(key)) {
                            mocks.links.set(key, link);
                        }
                    }
                    return Promise.resolve();
                },
            };
        },
        openProjectDirectory: mocks.openProjectDirectory,
    },
}));

const HOST_CREATED_AT = 1_700_000_000_000;
const OWN_CREATED_AT = 1_700_000_000_500;

async function boot() {
    const [
        { fillCommandRegisteredPorts },
        { fillCrdtDocumentRegisteredPorts },
        { project, projectStores, recentProjectsStorage, defaultMissingMediaStoreState },
        crdt,
        crdtStores,
        command,
        arrangement,
        arrangementStores,
        transport,
        transportStores,
        collaboration,
        collaborationPorts,
        audio,
        automerge,
        storage,
    ] = await Promise.all([
        import('#/app/__tests__/fillCommandRegisteredPorts'),
        import('#/app/__tests__/fillCrdtDocumentRegisteredPorts'),
        Promise.all([
            import('../../recentProjects/helpers'),
            import('../getProjectSnapshotKey'),
            import('../loadProject'),
            import('../../recentProjects/loadRecentProject'),
            import('../saveProject/renameProject'),
            import('../saveProject/saveProject'),
            import('../../setProjectKeyRoot'),
            import('../../setProjectScaleName'),
            import('../helpers/verifyAudioBufferReferences'),
            import('../saveProject/initProjectDirtyTracking'),
            import('../../getDurableProjectOwnerId'),
            import('../durableOwnership/collectDurableOwnedAudioBufferIds'),
            import('../projectIdentityTransitionDependencies'),
            import('../../../stores/projectStore'),
            import('../../../stores/projectLoadFailureStore'),
            import('../../../stores/missingMediaStore'),
        ]).then(
            ([
                { getRecentProjects, recentProjectsStorage },
                { getProjectSnapshotKey },
                { loadProject },
                { loadRecentProject },
                { renameProject },
                { saveProject },
                { setProjectKeyRoot },
                { setProjectScaleName },
                { verifyAudioBufferReferences },
                { initProjectDirtyTracking },
                { getDurableProjectOwnerId },
                { collectDurableOwnedAudioBufferIds },
                { setProjectIdentityTransitionDependencies },
                { projectStore },
                { projectLoadFailureStore },
                { defaultMissingMediaStoreState, missingMediaStore },
            ]) => ({
                project: {
                    getProjectSnapshotKey,
                    getRecentProjects,
                    loadProject,
                    loadRecentProject,
                    renameProject,
                    saveProject,
                    setProjectKeyRoot,
                    setProjectScaleName,
                    verifyAudioBufferReferences,
                    initProjectDirtyTracking,
                    getDurableProjectOwnerId,
                    collectDurableOwnedAudioBufferIds,
                    setProjectIdentityTransitionDependencies,
                },
                projectStores: {
                    projectStore,
                    projectLoadFailureStore,
                    missingMediaStore,
                },
                recentProjectsStorage,
                defaultMissingMediaStoreState,
            })
        ),
        import('#/modules/CrdtDocument/useCases'),
        import('#/modules/CrdtDocument/stores'),
        import('#/modules/Command/useCases'),
        import('#/modules/Arrangement/useCases'),
        import('#/modules/Arrangement/stores'),
        import('#/modules/Transport/useCases'),
        import('#/modules/Transport/stores'),
        import('#/modules/Collaboration/useCases'),
        import('#/modules/Collaboration/ports'),
        import('#/modules/AudioEngine/useCases'),
        import('@automerge/automerge'),
        import('#/infra/store/storage/createAutomergeStorage'),
    ]);
    const [
        { projectOriginalMediaPort },
        { openSharedProject },
        { resetModuleStoresToDefault },
        { createFreshProjectMetadata },
        { readNamedProjectJson },
        { writeNamedProjectJsonByKey },
        { stopActiveAutoSave },
        { pendingProjectReplacements },
        { unsavedClosedTakes },
        { storageSupport },
        { runProjectLoadTransaction },
    ] = await Promise.all([
        import('../../../ports/projectOriginalMediaPort'),
        import('../openSharedProject'),
        import('../helpers/resetModuleStoresToDefault'),
        import('../../createFreshProjectMetadata'),
        import('../../../repositories/project/readNamedProjectJson'),
        import('../../../repositories/project/writeNamedProjectJsonByKey'),
        import('../helpers/stopActiveAutoSave'),
        import('../pendingProjectReplacements'),
        import('../helpers/unsavedClosedTakes'),
        import('../../../repositories/project/storageSupport'),
        import('../helpers/runProjectLoadTransaction'),
    ]);
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
    projectOriginalMediaPort.configure({
        capture: collaboration.captureProjectOriginalMedia,
        restore: collaboration.restoreProjectOriginalMedia,
        activate: collaboration.activateProjectOriginalMedia,
    });
    const { registerDeviceEnginePorts } = await import('#/app/registerDeviceEnginePorts');
    registerDeviceEnginePorts();
    arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
    const { getProductionCommandHandlerMaps } = await import('#/app/getProductionCommandHandlerMaps');
    command.registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
    command.setActionHistoryMetadataPort({
        record: crdt.recordActionHistoryEntry,
        recordBatch: crdt.recordActionHistoryEntries,
        markReverted: crdt.markActionHistoryEntryReverted,
        clear: crdt.clearActionHistory,
    });
    crdt.sessionUndoWitnessStampPort.setProvider(command.stampSessionUndoWitness);
    const stopHistoryMirror = crdtStores.actionHistoryStore.subscribe((state) =>
        command.syncActionReplayMetadata(state?.entries ?? [])
    );
    crdt.registerCrdtStorageRuntime();
    // As the app wires it, so that a join which dirtied its own saved project would stop here.
    const stopDirtyTracking = project.initProjectDirtyTracking();
    crdt.branchSwitchTransport.configure({
        isIdle: transport.isTransportIdle,
        stop: transport.stopPlayback,
        hasActiveRecording: transport.hasActiveRecording,
        stopRecording: transport.stopActiveRecording,
    });
    const { registerProjectSlotProjections } = await import('#/app/registerProjectSlotProjections');
    registerProjectSlotProjections();
    const { registerProjectLifecycle } = await import('#/app/registerProjectLifecycle');
    registerProjectLifecycle();
    const { registerSupportingServicePorts } = await import('#/app/registerSupportingServicePorts');
    registerSupportingServicePorts();
    collaborationPorts.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
    audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
    project.setProjectIdentityTransitionDependencies({
        leaveCollaborationSession: mocks.leaveCollaborationSession,
    });

    return {
        project,
        projectStores,
        branchStore: crdtStores.branchStore,
        crdt,
        command,
        arrangement,
        arrangementStores,
        transport,
        transportStores,
        audio,
        automerge,
        storage,
        openSharedProject,
        resetModuleStoresToDefault,
        createFreshProjectMetadata,
        readNamedProjectJson,
        writeNamedProjectJsonByKey,
        stopActiveAutoSave,
        pendingProjectReplacements,
        unsavedClosedTakes,
        storageSupport,
        recentProjectsStorage,
        defaultMissingMediaStoreState,
        runProjectLoadTransaction,
        originalMediaPort: projectOriginalMediaPort,
        async dispose() {
            stopActiveAutoSave();
            await transport.stopPlayback();
            stopDirtyTracking();
            stopHistoryMirror();
        },
    };
}

type Runtime = Awaited<ReturnType<typeof boot>>;

let runtime: Runtime;

async function createProject(name: string, createdAt: number): Promise<string> {
    runtime.crdt.resetCrdtProjectAuthority(name);
    runtime.resetModuleStoresToDefault();
    runtime.command.clearUndoHistory();
    const metadata = runtime.createFreshProjectMetadata({ name, loading: false, initialized: true });
    runtime.projectStores.projectStore.set({ ...metadata, createdAt, updatedAt: createdAt });
    await runtime.command.executeAppAction({ type: 'addTrack', payload: { name: `${name} track`, kind: 'midi' } });
    runtime.storage.flushAutomergeStorageWrites();
    if (!metadata.projectId) {
        throw new Error('Expected a project id');
    }
    return metadata.projectId;
}

async function addHostNote(): Promise<void> {
    const track = runtime.arrangementStores.trackStore.value!.tracks.find((entry) => entry.name === 'Host track')!;
    await runtime.command.executeAppAction({
        type: 'addClip',
        payload: { id: 'host-clip', trackId: track.id, startBeat: 0, endBeat: 4, name: 'Host clip', type: 'midi' },
    });
    await runtime.command.executeAppAction({
        type: 'addNotes',
        payload: {
            clipId: 'host-clip',
            notes: [{ id: 'host-note', pitch: 60, startBeat: 0, duration: 1, velocity: 90 }],
        },
    });
}

/** Put audio into storage by the route a recording takes; it stays in the runtime cache. */
async function storeAudio(bufferId: string, samples: number[]): Promise<void> {
    const buffer = new MockAudioBuffer({ numberOfChannels: 1, length: samples.length, sampleRate: 48_000 });
    buffer.getChannelData(0).set(samples);
    runtime.audio.cacheAudioBuffer({ buffer, bufferId });
    const receipt = await runtime.audio.ensureCachedAudioBuffersDurable([bufferId]);
    if (receipt.status !== 'durable') {
        throw new Error(`Expected ${bufferId} to be stored`);
    }
    receipt.release();
}

/** A clip on a new track. Unless the case stores it, this machine does not hold its audio. */
async function addHostAudioClip(audioBufferId = 'not-yet-arrived'): Promise<void> {
    const name = `Host audio ${audioBufferId}`;
    await runtime.command.executeAppAction({ type: 'addTrack', payload: { name, kind: 'audio' } });
    const track = runtime.arrangementStores.trackStore.value!.tracks.find((entry) => entry.name === name)!;
    await runtime.command.executeAppAction({
        type: 'addClip',
        payload: {
            trackId: track.id,
            startBeat: 0,
            endBeat: 4,
            name: 'Host take',
            type: 'audio',
            audioBufferId,
        },
    });
}

type CreateHostThenOwnInput = {
    ownCreatedAt?: number;
    seedHost?: () => Promise<void>;
    /** Leave a saved version under the host's key, as an earlier copy of the project would. */
    saveHost?: boolean;
};

/** Build the host's document, then leave the joiner's own project open. */
async function createHostThenOwn(input: CreateHostThenOwnInput = {}) {
    const hostId = await createProject('Host', HOST_CREATED_AT);
    await input.seedHost?.();
    runtime.storage.flushAutomergeStorageWrites();
    if (input.saveHost && !(await runtime.project.saveProject())) {
        throw new Error('Expected the host project to be saved');
    }
    const root = runtime.crdt.getCrdtDoc(runtime.crdt.DOC_PREFIX_ROOT);
    if (!root) {
        throw new Error('Expected the host document');
    }
    const document = runtime.automerge.save(root);
    const ownCreatedAt = input.ownCreatedAt ?? OWN_CREATED_AT;
    const ownId = await createProject('Own', ownCreatedAt);
    return {
        hostId,
        ownId,
        document,
        hostKey: runtime.project.getProjectSnapshotKey(HOST_CREATED_AT),
        ownKey: runtime.project.getProjectSnapshotKey(ownCreatedAt),
    };
}

function join(document: Uint8Array, shouldContinue: () => boolean = () => true) {
    return runtime.openSharedProject({ document, shouldContinue });
}

function openName(): string | undefined {
    return runtime.projectStores.projectStore.value?.name;
}

function trackNames(): string[] {
    return (runtime.arrangementStores.trackStore.value?.tracks ?? []).map((track) => track.name);
}

async function savedProject(key: string) {
    const json = await runtime.readNamedProjectJson(key);
    if (json === null) {
        return null;
    }
    const data: {
        meta: { name: string };
        arrangement: { tracks: { name: string; clips: unknown[] }[] };
    } = JSON.parse(json);
    return {
        name: data.meta.name,
        trackNames: data.arrangement.tracks.map((track) => track.name),
        clipCount: data.arrangement.tracks.flatMap((track) => track.clips).length,
    };
}

function recentKey(name: string): string {
    const entry = runtime.project.getRecentProjects().find((recent) => recent.name === name);
    if (!entry) {
        throw new Error(`Expected a Recent entry named ${name}`);
    }
    return entry.key;
}

function recentNames(): string[] {
    return runtime.project.getRecentProjects().map((recent) => recent.name);
}

function recordWrittenKeys(): string[] {
    const keys: string[] = [];
    mocks.beforeWrite = (key) => {
        keys.push(key);
    };
    return keys;
}

function armOwnTrack(): void {
    const state = runtime.arrangementStores.trackStore.value!;
    runtime.arrangementStores.trackStore.set({
        ...state,
        tracks: state.tracks.map((track) => (track.name === 'Own track' ? { ...track, armed: true } : track)),
    });
}

/** A MIDI take the transport is recording, open until something stops it. */
function openMidiTake(): void {
    armOwnTrack();
    runtime.arrangement.startRecording(4);
    const transport = runtime.transportStores.transportStore.value!;
    runtime.transportStores.transportStore.set({ ...transport, isRecording: true });
    runtime.storage.flushAutomergeStorageWrites();
}

type Disk = {
    databases: {
        name: string;
        version: number;
        stores: {
            name: string;
            keyPath: string | string[] | null;
            autoIncrement: boolean;
            indexes: { name: string; keyPath: string | string[]; unique: boolean; multiEntry: boolean }[];
            records: { key: IDBValidKey; value: unknown }[];
        }[];
    }[];
    local: [string, string][];
    links: [string, FolderLink][];
};

function settle<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

function committed(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    });
}

/** The app holds its connections open, so the stores are emptied where they are. */
async function emptyDatabases(): Promise<void> {
    for (const info of await indexedDB.databases()) {
        const database = await settle(indexedDB.open(info.name!));
        for (const name of Array.from(database.objectStoreNames)) {
            const transaction = database.transaction(name, 'readwrite');
            transaction.objectStore(name).clear();
            await committed(transaction);
        }
        database.close();
    }
}

/** What a process that stopped now would leave behind. */
async function captureDisk(): Promise<Disk> {
    const databases: Disk['databases'] = [];
    for (const info of await indexedDB.databases()) {
        const database = await settle(indexedDB.open(info.name!));
        const stores: Disk['databases'][number]['stores'] = [];
        for (const name of Array.from(database.objectStoreNames)) {
            const store = database.transaction(name, 'readonly').objectStore(name);
            const [keys, values] = await Promise.all([settle(store.getAllKeys()), settle(store.getAll())]);
            const indexes = Array.from(store.indexNames, (indexName) => {
                const { keyPath, unique, multiEntry } = database
                    .transaction(name, 'readonly')
                    .objectStore(name)
                    .index(indexName);
                return { name: indexName, keyPath, unique, multiEntry };
            });
            stores.push({
                name,
                keyPath: store.keyPath,
                autoIncrement: store.autoIncrement,
                indexes,
                records: keys.map((key, index) => ({ key, value: values[index] })),
            });
        }
        databases.push({ name: database.name, version: database.version, stores });
        database.close();
    }
    const local = Array.from({ length: localStorage.length }, (_, index): [string, string] => {
        const key = localStorage.key(index)!;
        return [key, localStorage.getItem(key)!];
    });
    return { databases, local, links: [...mocks.links] };
}

async function restoreDisk(disk: Disk): Promise<void> {
    vi.stubGlobal('indexedDB', new IDBFactory());
    for (const source of disk.databases) {
        const request = indexedDB.open(source.name, source.version);
        request.onupgradeneeded = () => {
            for (const stored of source.stores) {
                const created = request.result.createObjectStore(stored.name, {
                    keyPath: stored.keyPath,
                    autoIncrement: stored.autoIncrement,
                });
                for (const { name, keyPath, unique, multiEntry } of stored.indexes) {
                    created.createIndex(name, keyPath, { unique, multiEntry });
                }
            }
        };
        const database = await settle(request);
        for (const stored of source.stores) {
            const transaction = database.transaction(stored.name, 'readwrite');
            const store = transaction.objectStore(stored.name);
            for (const record of stored.records) {
                if (stored.keyPath === null) {
                    store.put(record.value, record.key);
                } else {
                    store.put(record.value);
                }
            }
            await committed(transaction);
        }
        database.close();
    }
    localStorage.clear();
    for (const [key, value] of disk.local) {
        localStorage.setItem(key, value);
    }
    mocks.links.clear();
    for (const [key, link] of disk.links) {
        mocks.links.set(key, link);
    }
}

/** Restart the app over what was on disk and run the start-up load. */
async function startUpFrom(disk: Disk): Promise<{ name: string | undefined; tracks: string[] }> {
    await runtime.dispose();
    vi.resetModules();
    await restoreDisk(disk);
    runtime = await boot();
    // As the app's composition root does, before the start-up load.
    runtime.crdt.initBranchState();
    expect(await runtime.project.loadProject()).toBe(true);
    return { name: openName(), tracks: trackNames() };
}

const spies: { mockRestore: () => void }[] = [];

function resetMocks(): void {
    mocks.notifyUser.mockReset();
    mocks.confirmUser.mockReset().mockResolvedValue(false);
    mocks.leaveCollaborationSession.mockReset().mockResolvedValue(undefined);
    mocks.openProjectDirectory.mockReset().mockResolvedValue({});
    mocks.failWriteOf = null;
    mocks.beforeWrite = null;
    mocks.beforeFolderClear = null;
    mocks.failLinkRestore = false;
    mocks.afterNamedProjectRead = null;
    mocks.links.clear();
}

/** Watch named-project writes at the database, which every loaded copy of the app reaches. */
function interceptNamedProjectWrites(): void {
    const put = FakeObjectStore.prototype.put;
    const spy = vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['put']>
    ) {
        const key = args[1];
        if (this.name === 'projects' && typeof key === 'string' && key.startsWith('sourdaw:project:')) {
            mocks.beforeWrite?.(key);
            if (mocks.failWriteOf?.(key)) {
                throw new DOMException('Project storage is full', 'QuotaExceededError');
            }
        }
        return put.apply(this, args);
    });
    spies.push(spy);
}

/** A fresh copy of the app over an empty disk. */
async function bootOverEmptyDisk(): Promise<void> {
    vi.resetModules();
    resetMocks();
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
    Object.defineProperty(window, 'showDirectoryPicker', {
        configurable: true,
        value: () => Promise.reject(new DOMException('No picker', 'AbortError')),
    });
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
}

async function shutDown(): Promise<void> {
    await runtime.dispose();
    await settleNativePreparationWorkers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'showDirectoryPicker');
}

/** Put back everything a case can change in the running app. */
async function resetRunningApp(): Promise<void> {
    resetMocks();
    runtime.pendingProjectReplacements.withdraw();
    await runtime.transport.stopPlayback();
    runtime.stopActiveAutoSave();
    runtime.crdt.resetCrdtProjectAuthority('Between cases');
    runtime.resetModuleStoresToDefault();
    runtime.command.clearUndoHistory();
    runtime.unsavedClosedTakes.acknowledgeAll();
    runtime.projectStores.projectLoadFailureStore.set(null);
    runtime.projectStores.missingMediaStore.set(runtime.defaultMissingMediaStoreState);
    await emptyDatabases();
    runtime.storageSupport.setCachedJson(null);
    runtime.recentProjectsStorage.set(null);
    localStorage.clear();
    sessionStorage.clear();
}

async function afterCase(): Promise<void> {
    for (const spy of spies.splice(0)) {
        spy.mockRestore();
    }
    await settleNativePreparationWorkers();
}

describe('openSharedProject', () => {
    // One cold load of the whole app takes longer than the default hook limit.
    beforeAll(bootOverEmptyDisk, 60_000);

    beforeEach(async () => {
        await resetRunningApp();
        interceptNamedProjectWrites();
    });

    afterEach(afterCase);

    afterAll(shutDown);

    it("opens the shared project and keeps the joiner's own saved in Recent, even when not marked unsaved", async () => {
        const { document, ownKey } = await createHostThenOwn();
        const store = runtime.projectStores.projectStore;
        store.set({ ...store.value!, dirty: false });

        expect(await join(document)).toBe('opened');

        expect(openName()).toBe('Host');
        expect(trackNames()).toContain('Host track');
        expect(trackNames()).not.toContain('Own track');
        expect(recentKey('Own')).toBe(ownKey);
        expect(await runtime.project.loadRecentProject(ownKey)).toBe('committed');
        expect(trackNames()).toContain('Own track');
    });

    it('keeps the session for its own switch and leaves it for an ordinary one', async () => {
        const { document, ownKey } = await createHostThenOwn();

        expect(await join(document)).toBe('opened');
        expect(mocks.leaveCollaborationSession).not.toHaveBeenCalled();

        expect(await runtime.project.loadRecentProject(ownKey)).toBe('committed');
        expect(mocks.leaveCollaborationSession).toHaveBeenCalledOnce();
    });

    it('changes nothing when the joiner cancels after their project could not be saved', async () => {
        const { document } = await createHostThenOwn();
        mocks.failWriteOf = () => true;
        const rootBefore = runtime.crdt.captureProjectRootIdentity();

        expect(await join(document)).toBe('stayed');

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(openName()).toBe('Own');
        expect(trackNames()).toContain('Own track');
        expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootBefore);
    });

    it("opens the shared project when the save fails and the joiner chooses Don't Save", async () => {
        const { document } = await createHostThenOwn();
        mocks.failWriteOf = () => true;
        mocks.confirmUser.mockResolvedValue(true);

        expect(await join(document)).toBe('opened-without-saving');

        expect(openName()).toBe('Host');
        expect(trackNames()).toContain('Host track');
    });

    it("stays in the open project when it is edited after choosing Don't Save", async () => {
        const { document } = await createHostThenOwn();
        mocks.failWriteOf = () => true;
        mocks.confirmUser.mockResolvedValue(true);
        mocks.beforeFolderClear = async () => {
            await runtime.command.executeAppAction({ type: 'addTrack', payload: { name: 'Late track', kind: 'midi' } });
        };

        expect(await join(document)).toBe('stayed');

        expect(openName()).toBe('Own');
        expect(trackNames()).toContain('Late track');
        expect(trackNames()).not.toContain('Host track');
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it("stays in the open project when it is edited after choosing Don't Save while its own version is kept", async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        expect(await runtime.project.saveProject()).toBe(true);
        // Leave the outgoing save failing, but let the copy of its saved version be written.
        mocks.failWriteOf = (key) => key === hostKey;
        mocks.confirmUser.mockResolvedValue(true);
        let edited = false;
        mocks.afterNamedProjectRead = async (key) => {
            if (key !== hostKey || edited) {
                return;
            }
            edited = true;
            await runtime.command.executeAppAction({ type: 'addTrack', payload: { name: 'Late track', kind: 'midi' } });
        };

        expect(await join(document)).toBe('stayed');

        expect(edited).toBe(true);
        expect(openName()).toBe('Own');
        expect(trackNames()).toContain('Late track');
        expect(trackNames()).not.toContain('Host track');
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it.each(['rename', 'key root', 'scale'] as const)(
        "stays when a direct project %s edit waits for its frame after choosing Don't Save",
        async (edit) => {
            const { document } = await createHostThenOwn();
            mocks.failWriteOf = () => true;
            mocks.confirmUser.mockResolvedValue(true);
            spies.push(vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1));
            mocks.beforeFolderClear = async () => {
                if (edit === 'rename') {
                    runtime.project.renameProject("Renamed after Don't Save");
                } else if (edit === 'key root') {
                    runtime.project.setProjectKeyRoot(5);
                } else {
                    runtime.project.setProjectScaleName('dorian');
                }
            };

            expect(await join(document)).toBe('stayed');

            expect(openName()).toBe(edit === 'rename' ? "Renamed after Don't Save" : 'Own');
            expect(runtime.projectStores.projectStore.value?.keyRoot).toBe(edit === 'key root' ? 5 : 0);
            expect(runtime.projectStores.projectStore.value?.scaleName).toBe(edit === 'scale' ? 'dorian' : 'chromatic');
            expect(trackNames()).toContain('Own track');
            expect(trackNames()).not.toContain('Host track');
            expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Save failed — your latest changes could not be persisted.',
                'error'
            );
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
                'warning'
            );
        }
    );

    it('stays when a direct project edit lands after the real load has begun, before its frame', async () => {
        const { document } = await createHostThenOwn();
        mocks.failWriteOf = () => true;
        mocks.confirmUser.mockResolvedValue(true);
        spies.push(vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(1));
        const restore = runtime.originalMediaPort.restore;
        spies.push(
            vi.spyOn(runtime.originalMediaPort, 'restore').mockImplementation(async (...args) => {
                await restore(...args);
                runtime.project.renameProject('Renamed while loading');
            })
        );

        expect(await join(document)).toBe('stayed');

        expect(openName()).toBe('Renamed while loading');
        expect(trackNames()).toContain('Own track');
        expect(trackNames()).not.toContain('Host track');
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Save failed — your latest changes could not be persisted.',
            'error'
        );
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('copies an own version under the same key, which survives the shared project being saved', async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });

        expect(await join(document)).toBe('opened');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your own version of "Own" was kept as "Own (before joining)". Find it in Recent.',
            'info'
        );
        expect(recentNames()).toEqual(['Own (before joining)']);
        expect(await runtime.project.saveProject()).toBe(true);
        expect(recentNames()).toContain('Host');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
        const copyKey = recentKey('Own (before joining)');
        expect(copyKey).not.toBe(hostKey);
        expect(await runtime.project.loadRecentProject(copyKey)).toBe('committed');
        expect(openName()).toBe('Own (before joining)');
        expect(trackNames()).toContain('Own track');
    });

    it('removes a Recent-only own owner at the shared key so the shared project can save', async () => {
        const { document, hostKey, ownId } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        runtime.recentProjectsStorage.set([{ name: 'Own', key: hostKey, updatedAt: Date.now(), projectId: ownId }]);
        mocks.failWriteOf = () => true;
        mocks.confirmUser.mockResolvedValue(true);

        expect(await join(document)).toBe('opened-without-saving');

        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)).toBeUndefined();
        mocks.failWriteOf = null;
        expect(await runtime.project.saveProject()).toBe(true);
        expect(recentNames()).toContain('Host');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
    });

    it('removes a differing Recent owner while keeping a same-project Host snapshot', async () => {
        const { document, hostKey, ownId } = await createHostThenOwn({
            saveHost: true,
            ownCreatedAt: HOST_CREATED_AT,
        });
        runtime.recentProjectsStorage.set([{ name: 'Own', key: hostKey, updatedAt: Date.now(), projectId: ownId }]);
        mocks.confirmUser.mockResolvedValue(true);

        expect(await join(document)).toBe('opened-without-saving');

        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)).toBeUndefined();
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
        expect(await runtime.project.saveProject()).toBe(true);
        expect(recentNames()).toContain('Host');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
    });

    it('surfaces a stale snapshot cleanup failure and clears it on the next save', async () => {
        const { document, hostKey, ownId } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        const putIndexedDbBatch = runtime.storageSupport.putIndexedDbBatch;
        let failSnapshotDelete = false;
        let failedOnce = false;
        spies.push(
            vi.spyOn(runtime.storageSupport, 'putIndexedDbBatch').mockImplementation(
                async (writes, deletes = []) => {
                    if (failSnapshotDelete && deletes.includes(hostKey) && !failedOnce) {
                        failedOnce = true;
                        throw new Error('IndexedDB delete failed');
                    }
                    return putIndexedDbBatch(writes, deletes);
                }
            )
        );
        mocks.beforeFolderClear = async () => {
            failSnapshotDelete = true;
        };

        expect(await join(document)).toBe('opened');

        expect(failedOnce).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'The shared project opened, but the saved version from before joining could not be cleared. Saving it may be refused; try joining again if your next save fails.',
            'error'
        );
        expect(await runtime.readNamedProjectJson(hostKey)).not.toBeNull();
        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)?.projectId).toBe(ownId);

        expect(await runtime.project.saveProject()).toBe(true);

        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)?.projectId).not.toBe(ownId);
        expect(recentNames()).toContain('Host');
        expect(recentNames()).toContain('Own (before joining)');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
    });

    it('surfaces a stale Recent cleanup failure and clears it on the next save', async () => {
        const { document, hostKey, ownId } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        let armRecentFailure = false;
        let failRecentWrite = false;
        let failedOnce = false;
        const setItem = Storage.prototype.setItem;
        spies.push(
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
                this: Storage,
                key: string,
                value: string
            ) {
                if (failRecentWrite && !failedOnce && key === RECENT_PROJECTS_KEY) {
                    failedOnce = true;
                    throw new DOMException('Recent is full', 'QuotaExceededError');
                }
                setItem.call(this, key, value);
            })
        );
        mocks.beforeFolderClear = async () => {
            armRecentFailure = true;
        };
        mocks.afterNamedProjectRead = (key) => {
            if (armRecentFailure && key === hostKey) {
                failRecentWrite = true;
            }
        };

        expect(await join(document)).toBe('opened');

        expect(failedOnce).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'The shared project opened, but the saved version from before joining could not be cleared. Saving it may be refused; try joining again if your next save fails.',
            'error'
        );
        expect(await runtime.readNamedProjectJson(hostKey)).not.toBeNull();
        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)?.projectId).toBe(ownId);

        expect(await runtime.project.saveProject()).toBe(true);

        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)?.projectId).not.toBe(ownId);
        expect(recentNames()).toContain('Host');
        expect(recentNames()).toContain('Own (before joining)');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
    });

    it('stops before the switch when the own version cannot be copied', async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        mocks.failWriteOf = (key) => key !== hostKey;

        expect(await join(document)).toBe('failed');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped: your own saved version could not be kept.',
            'error'
        );
        expect(openName()).toBe('Own');
        expect((await savedProject(hostKey))?.trackNames).toContain('Own track');
    });

    it('never writes over a stored version it cannot read', async () => {
        const { document, hostKey } = await createHostThenOwn();
        await runtime.writeNamedProjectJsonByKey(hostKey, 'not a project');
        // Don't Save, so that a failed pre-save could not end the join before the copy step.
        mocks.confirmUser.mockResolvedValue(true);

        expect(await join(document)).toBe('failed');

        expect(await runtime.readNamedProjectJson(hostKey)).toBe('not a project');
        expect(openName()).toBe('Own');
    });

    it('stops before the switch when the stored version cannot be read', async () => {
        const { document, hostKey } = await createHostThenOwn({ saveHost: true });
        const stored = await runtime.readNamedProjectJson(hostKey);
        const rootBefore = runtime.crdt.captureProjectRootIdentity();
        const get = FakeObjectStore.prototype.get;
        const failingRead = vi.spyOn(FakeObjectStore.prototype, 'get').mockImplementation(function (
            this: IDBObjectStore,
            ...args: Parameters<IDBObjectStore['get']>
        ) {
            if (this.name === 'projects' && args[0] === hostKey) {
                throw new DOMException('The record cannot be read', 'UnknownError');
            }
            return get.apply(this, args);
        });
        spies.push(failingRead);

        expect(await join(document)).toBe('failed');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped: your own saved version could not be kept.',
            'error'
        );
        expect(openName()).toBe('Own');
        expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootBefore);
        failingRead.mockRestore();
        expect(stored).not.toBeNull();
        expect(await runtime.readNamedProjectJson(hostKey)).toBe(stored);
    });

    it('stops before the switch when the copy cannot be listed in Recent', async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        const writtenKeys = recordWrittenKeys();
        const setItem = Storage.prototype.setItem;
        spies.push(
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
                this: Storage,
                key: string,
                value: string
            ) {
                if (value.includes('(before joining)')) {
                    throw new DOMException('Recent is full', 'QuotaExceededError');
                }
                setItem.call(this, key, value);
            })
        );

        expect(await join(document)).toBe('failed');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped: your own saved version could not be kept.',
            'error'
        );
        expect(openName()).toBe('Own');
        const copyKey = writtenKeys.find((key) => key !== hostKey)!;
        expect(await runtime.readNamedProjectJson(copyKey)).toBeNull();
        expect((await savedProject(hostKey))?.trackNames).toContain('Own track');
    });

    it('leaves a full Recent list as it was when the copy is discarded', async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        const others = Array.from({ length: 9 }, (_, index) => ({
            name: `Other ${index}`,
            key: `sourdaw:project:${index}`,
            updatedAt: index,
        }));
        runtime.recentProjectsStorage.set([{ name: 'Own', key: hostKey, updatedAt: 1 }, ...others]);
        let wanted = true;
        mocks.beforeFolderClear = () => {
            wanted = false;
            return Promise.resolve();
        };

        expect(await join(document, () => wanted)).toBe('superseded');

        expect(runtime.project.getRecentProjects().map((entry) => entry.key)).toEqual([
            hostKey,
            ...others.map((entry) => entry.key),
        ]);
    });

    it('says that the folder copy of the shared project was not changed', async () => {
        const { document, hostId, hostKey } = await createHostThenOwn();
        const link = { projectId: hostId, recentKey: hostKey, root: { name: 'host-folder' } };
        mocks.links.set(hostId, link);
        mocks.links.set(`recent:${hostKey}`, link);
        runtime.recentProjectsStorage.set([{ name: 'Host folder', key: hostKey, updatedAt: 1 }]);

        expect(await join(document)).toBe('opened');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your own copy of "Host folder" in its folder was not changed. Use Open Project Folder to open it.',
            'info'
        );
    });

    it('names the shared project when a full Recent list dropped its folder entry', async () => {
        const { document, hostId, hostKey } = await createHostThenOwn();
        const link = { projectId: hostId, recentKey: hostKey, root: { name: 'host-folder' } };
        mocks.links.set(hostId, link);
        mocks.links.set(`recent:${hostKey}`, link);
        const others = Array.from({ length: 9 }, (_, index) => ({
            name: `Other ${index}`,
            key: `sourdaw:project:${index}`,
            updatedAt: index,
        }));
        runtime.recentProjectsStorage.set([...others, { name: 'Host folder', key: hostKey, updatedAt: 1 }]);

        expect(await join(document)).toBe('opened');

        expect(recentNames()).not.toContain('Host folder');
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your own copy of "Host" in its folder was not changed. Use Open Project Folder to open it.',
            'info'
        );
    });

    it('tells the user when a removed folder link cannot be restored', async () => {
        const { document, hostId, hostKey } = await createHostThenOwn();
        const link = { projectId: hostId, recentKey: hostKey, root: { name: 'host-folder' } };
        mocks.links.set(hostId, link);
        mocks.links.set(`recent:${hostKey}`, link);
        runtime.recentProjectsStorage.set([{ name: 'Host folder', key: hostKey, updatedAt: 1 }]);
        mocks.failLinkRestore = true;
        let wanted = true;
        mocks.beforeFolderClear = () => {
            wanted = false;
            return Promise.resolve();
        };

        expect(await join(document, () => wanted)).toBe('superseded');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'The folder link of "Host folder" could not be restored. Use Open Project Folder to open it again.',
            'warning'
        );
    });

    it('stays in the open project when its save cannot be added to Recent', async () => {
        const { document } = await createHostThenOwn();
        const setItem = Storage.prototype.setItem;
        spies.push(
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
                this: Storage,
                key: string,
                value: string
            ) {
                if (key === RECENT_PROJECTS_KEY) {
                    throw new DOMException('Recent is full', 'QuotaExceededError');
                }
                setItem.call(this, key, value);
            })
        );

        expect(await join(document)).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped: "Own" was saved but could not be added to Recent. Your project is still open.',
            'error'
        );
        expect(openName()).toBe('Own');
        expect(trackNames()).toContain('Own track');
        expect(trackNames()).not.toContain('Host track');
    });

    it('stays in the open project when it is edited after the save', async () => {
        const { document } = await createHostThenOwn();
        mocks.beforeFolderClear = async () => {
            await runtime.command.executeAppAction({ type: 'addTrack', payload: { name: 'Late track', kind: 'midi' } });
        };

        expect(await join(document)).toBe('stayed');

        expect(openName()).toBe('Own');
        expect(trackNames()).toContain('Late track');
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('asks again for a branch added after approval, and keeps every branch on Cancel', async () => {
        const { document } = await createHostThenOwn();
        runtime.branchStore.set(branchListFixture('Idea'));
        mocks.confirmUser.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        const rootBefore = runtime.crdt.captureProjectRootIdentity();
        mocks.beforeFolderClear = async () => {
            const state = runtime.branchStore.value!;
            runtime.branchStore.set({
                ...state,
                branches: [
                    ...state.branches,
                    { ...state.branches[1]!, branchId: 'late', name: 'Late', rootDocId: 'branch_late' },
                ],
            });
        };

        expect(await join(document)).toBe('stayed');

        expect(mocks.confirmUser).toHaveBeenCalledTimes(2);
        expect(mocks.confirmUser.mock.calls[0]?.[0].title).toBe('Leave “Own” and delete 1 branch?');
        expect(mocks.confirmUser.mock.calls[1]?.[0]).toMatchObject({
            title: 'Leave “Own” and delete 2 branches?',
            confirmLabel: 'Delete branches',
        });
        expect(mocks.confirmUser.mock.calls[1]?.[0].fate?.removes.names?.map(({ name }) => name)).toEqual([
            '“Idea”',
            '“Late”',
        ]);
        expect(openName()).toBe('Own');
        expect(runtime.branchStore.value?.branches.map(({ name }) => name)).toEqual(['Main', 'Idea', 'Late']);
        expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootBefore);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('removes the folder links of the shared project, so its Save reaches no old folder', async () => {
        const { document, hostId, hostKey } = await createHostThenOwn();
        const link = { projectId: hostId, recentKey: hostKey, root: { name: 'old-folder' } };
        mocks.links.set(hostId, link);
        mocks.links.set(`recent:${hostKey}`, link);

        expect(await join(document)).toBe('opened');
        expect(await runtime.project.saveProject()).toBe(true);

        expect(mocks.links.has(hostId)).toBe(false);
        expect(mocks.links.has(`recent:${hostKey}`)).toBe(false);
        expect(mocks.openProjectDirectory).not.toHaveBeenCalled();
    });

    it("leaves another project's last folder binding in place when the shared project opens", async () => {
        const { document, hostId, hostKey, ownId, ownKey } = await createHostThenOwn();
        const hostLink = { projectId: hostId, recentKey: hostKey, root: { name: 'old-folder' } };
        const ownLink = { projectId: ownId, recentKey: ownKey, root: { name: 'own-folder' } };
        mocks.links.set(hostId, hostLink);
        mocks.links.set(`recent:${hostKey}`, hostLink);
        mocks.links.set('last', ownLink);

        expect(await join(document)).toBe('opened');

        expect(mocks.links.get('last')).toBe(ownLink);
        expect(mocks.links.has(hostId)).toBe(false);
        expect(mocks.links.has(`recent:${hostKey}`)).toBe(false);
    });

    it("puts the open project's folder links back when the shared project does not open", async () => {
        const { document, ownId, ownKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        const ownRoot = { name: 'own-folder' };
        // The host's document carries the same id as the open project, as two copies of one project do.
        const loaded = runtime.automerge.load<{ projectMeta: { projectId: string } }>(document);
        const hostDocument = runtime.automerge.save(
            runtime.automerge.change(loaded, (draft) => {
                draft.projectMeta.projectId = ownId;
            })
        );
        mocks.links.set(ownId, { projectId: ownId, recentKey: ownKey, root: ownRoot });
        mocks.links.set(`recent:${ownKey}`, { projectId: ownId, recentKey: ownKey, root: ownRoot });
        let wanted = true;
        mocks.beforeFolderClear = () => {
            wanted = false;
            return Promise.resolve();
        };
        const writtenKeys = recordWrittenKeys();

        expect(await join(hostDocument, () => wanted)).toBe('superseded');

        expect(openName()).toBe('Own');
        expect(mocks.links.get(ownId)?.root).toBe(ownRoot);
        expect(mocks.links.get(`recent:${ownKey}`)?.root).toBe(ownRoot);
        const copyKey = writtenKeys.find((key) => key !== ownKey)!;
        expect(await runtime.readNamedProjectJson(copyKey)).toBeNull();
        expect(recentNames()).not.toContain('Own (before joining)');
        expect((await savedProject(ownKey))?.trackNames).toContain('Own track');
    });

    it('leaves no copy and says nothing when the stored version holds the same content', async () => {
        const { document, hostKey, ownKey } = await createHostThenOwn({ seedHost: addHostNote, saveHost: true });
        const writtenKeys = recordWrittenKeys();

        expect(await join(document)).toBe('opened');

        const copyKeys = writtenKeys.filter((key) => key !== ownKey && key !== hostKey);
        expect(copyKeys).toHaveLength(1);
        expect(await runtime.readNamedProjectJson(copyKeys[0]!)).toBeNull();
        expect(await runtime.readNamedProjectJson(hostKey)).not.toBeNull();
        expect(recentNames()).toContain('Host');
        expect(recentNames()).not.toContain('Host (before joining)');
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('keeps the copy when one note differs from the shared project', async () => {
        const { document, hostKey } = await createHostThenOwn({ seedHost: addHostNote, saveHost: true });
        const stored = (await runtime.readNamedProjectJson(hostKey))!;
        const changed = stored.replaceAll('"pitch":60', '"pitch":61');
        expect(changed).not.toBe(stored);
        await runtime.writeNamedProjectJsonByKey(hostKey, changed);

        expect(await join(document)).toBe('opened');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your own version of "Host" was kept as "Host (before joining)". Find it in Recent.',
            'info'
        );
        expect(await runtime.readNamedProjectJson(recentKey('Host (before joining)'))).toContain('"pitch":61');
    });

    it('still names the kept copy and lets Save succeed when the shared project fails to load after the switch', async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        spies.push(
            vi
                .spyOn(runtime.crdt, 'compactProject')
                .mockImplementationOnce(() => Promise.reject(new Error('Storage is full')))
        );

        expect(await join(document)).toBe('failed');

        // The load's own surface tells the failure, so the one toast is about the copy.
        expect(runtime.projectStores.projectLoadFailureStore.value).not.toBeNull();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Your own version of "Own" was kept as "Own (before joining)". Find it in Recent.',
            'info'
        );
        expect((await savedProject(recentKey('Own (before joining)')))?.trackNames).toContain('Own track');

        // Save is unavailable while the load-failure surface is showing.
        runtime.projectStores.projectLoadFailureStore.set(null);
        expect(await runtime.project.saveProject()).toBe(true);
        expect((await savedProject(hostKey))?.trackNames).toEqual(['Host track']);
    });

    it('reports no missing audio for a shared project, whose audio is still on the way', async () => {
        const { document } = await createHostThenOwn({ seedHost: addHostAudioClip });

        expect(await join(document)).toBe('opened');

        const clips = runtime.arrangementStores.trackStore.value!.tracks.flatMap((track) => track.clips);
        expect(clips.map((clip) => clip.audioBufferId)).toContain('not-yet-arrived');
        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('keeps undo, redo and later scans quiet while shared audio is still arriving', async () => {
        const { document } = await createHostThenOwn({ seedHost: addHostAudioClip });
        expect(await join(document)).toBe('opened');
        // Let the join's replacement persistence land before the user's first edit.
        runtime.storage.flushAutomergeStorageWrites();
        const hostTrack = runtime.arrangementStores.trackStore.value!.tracks.find(
            (track) => track.name === 'Host audio not-yet-arrived'
        )!;
        const hostClip = hostTrack.clips.find((clip) => clip.audioBufferId === 'not-yet-arrived')!;
        const hostTrackClips = () =>
            runtime.arrangementStores.trackStore.value!.tracks.find((track) => track.id === hostTrack.id)!.clips;
        mocks.notifyUser.mockClear();

        await runtime.command.executeAppAction({ type: 'removeClip', payload: { clipId: hostClip.id } });
        await runtime.command.undo();

        expect(hostTrackClips().map((clip) => clip.id)).toContain(hostClip.id);
        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        await runtime.command.executeAppAction({
            type: 'addClip',
            payload: {
                id: 'redo-arriving-audio',
                trackId: hostTrack.id,
                startBeat: 8,
                endBeat: 12,
                name: 'Redo take',
                type: 'audio',
                audioBufferId: 'redo-not-yet-arrived',
            },
        });
        await runtime.command.undo();
        expect(hostTrackClips().map((clip) => clip.id)).not.toContain('redo-arriving-audio');
        await runtime.command.redo();

        expect(hostTrackClips().map((clip) => clip.id)).toContain('redo-arriving-audio');
        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();

        runtime.project.verifyAudioBufferReferences();

        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('reports missing audio again when the shared document is later opened from a folder', async () => {
        const { document, hostId } = await createHostThenOwn({ seedHost: addHostAudioClip });
        expect(await join(document)).toBe('opened');
        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        const { sdaw } = runtime.crdt.packageRootDocument(document);
        const prepared = await runtime.crdt.prepareExternalProjectDocument(sdaw, hostId);
        mocks.notifyUser.mockClear();

        const loaded = await runtime.project.loadProject({
            directory: {
                projectId: hostId,
                projectName: 'Host',
                createdAt: HOST_CREATED_AT,
                decodedAudioBuffers: {},
                frozenAudioBuffers: {},
                media: new Map(),
                commitDocument: prepared.commit,
            },
            explicit: true,
            transaction: runtime.runProjectLoadTransaction(),
        });

        expect(loaded).toBe(true);
        expect(runtime.projectStores.missingMediaStore.value?.items).toMatchObject([{ bufferId: 'not-yet-arrived' }]);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Missing audio buffers'), 'warning');
    });

    it.each([
        { where: 'only in storage', resident: false },
        { where: 'already loaded', resident: true },
    ])('plays the audio this browser holds for a shared project, $where', async ({ resident }) => {
        const { document } = await createHostThenOwn({
            seedHost: async () => {
                await addHostAudioClip();
                await addHostAudioClip('held-take');
            },
        });
        // Stored audio is rebuilt through the context, which the suite's audio mock does not do.
        Object.assign(runtime.audio.getAudioContext(), { createBuffer: MockAudioBuffer.create });
        await storeAudio('held-take', [0.25, -0.5, 0.75]);
        await storeAudio('own-take', [0.5]);
        await runtime.audio.clearRuntimeCachedAudioBuffers(resident ? { retainedIds: ['held-take', 'own-take'] } : {});
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: 'held-take' }) !== null).toBe(resident);

        expect(await join(document)).toBe('opened');

        const held = runtime.audio.getCachedAudioBuffer({ bufferId: 'held-take' });
        expect(Array.from(held?.getChannelData(0) ?? [])).toEqual([0.25, -0.5, 0.75]);
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: 'not-yet-arrived' })).toBeNull();
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: 'own-take' })).toBeNull();
        expect(runtime.projectStores.missingMediaStore.value?.items).toEqual([]);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('still reports missing audio when the same document is opened from a folder', async () => {
        const { document, hostId } = await createHostThenOwn({ seedHost: addHostAudioClip });
        const { sdaw } = runtime.crdt.packageRootDocument(document);
        const prepared = await runtime.crdt.prepareExternalProjectDocument(sdaw, hostId);

        const loaded = await runtime.project.loadProject({
            directory: {
                projectId: hostId,
                projectName: 'Host',
                createdAt: HOST_CREATED_AT,
                decodedAudioBuffers: {},
                frozenAudioBuffers: {},
                media: new Map(),
                commitDocument: prepared.commit,
            },
            explicit: true,
            // As Open Project Folder does. Without one a load is the start-up load, which yields.
            transaction: runtime.runProjectLoadTransaction(),
        });

        expect(loaded).toBe(true);
        expect(runtime.projectStores.missingMediaStore.value?.items).toMatchObject([{ bufferId: 'not-yet-arrived' }]);
        expect(mocks.notifyUser).toHaveBeenCalledWith(expect.stringContaining('Missing audio buffers'), 'warning');
    });

    it('changes nothing when the join is withdrawn before the switch', async () => {
        const { document, hostKey } = await createHostThenOwn();
        const rootBefore = runtime.crdt.captureProjectRootIdentity();
        let wanted = true;
        mocks.beforeWrite = () => {
            wanted = false;
        };

        expect(await join(document, () => wanted)).toBe('superseded');

        expect(openName()).toBe('Own');
        expect(runtime.crdt.captureProjectRootIdentity()).toBe(rootBefore);
        expect(await runtime.readNamedProjectJson(hostKey)).toBeNull();
        expect(mocks.confirmUser).not.toHaveBeenCalled();
    });

    it('finishes hydrating and clears loading when the join is withdrawn after the switch', async () => {
        const { document, hostId } = await createHostThenOwn();
        let wanted = true;
        let sawHostWhileLoading = false;
        const stopWatching = runtime.projectStores.projectStore.subscribe((state) => {
            if (state?.loading && state.projectId === hostId) {
                sawHostWhileLoading = true;
                wanted = false;
            }
        });

        let outcome: Awaited<ReturnType<typeof join>>;
        try {
            outcome = await join(document, () => wanted);
        } finally {
            stopWatching();
        }

        expect(sawHostWhileLoading).toBe(true);
        expect(outcome).toBe('opened');
        expect(openName()).toBe('Host');
        expect(trackNames()).toContain('Host track');
        expect(runtime.projectStores.projectStore.value?.loading).toBe(false);
    });

    it("keeps a take that is still recording in the joiner's own saved project", async () => {
        const { document, ownKey } = await createHostThenOwn();
        openMidiTake();

        expect(await join(document)).toBe('opened');

        expect(await savedProject(ownKey)).toMatchObject({ name: 'Own', clipCount: 1 });
        expect(openName()).toBe('Host');
    });

    it('stays in the open project when a take finishes after the save', async () => {
        const { document } = await createHostThenOwn();
        mocks.beforeFolderClear = () => {
            openMidiTake();
            return Promise.resolve();
        };

        expect(await join(document)).toBe('stayed');

        expect(openName()).toBe('Own');
        expect(runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)).toHaveLength(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('a recording finished while the shared project was opening'),
            'warning'
        );
    });
});

// Restarting replaces the running app, so this case has its own runtime.
describe('openSharedProject across a restart', () => {
    beforeEach(async () => {
        await bootOverEmptyDisk();
        interceptNamedProjectWrites();
    }, 60_000);

    afterEach(async () => {
        await afterCase();
        await shutDown();
    });

    // Longer than the default: the case loads the whole app three more times.
    it('shows one complete project after a stop at each point of the switch', { timeout: 120_000 }, async () => {
        const { document } = await createHostThenOwn();
        let afterSave: Disk | undefined;
        let beforePersistence: Disk | undefined;
        mocks.beforeFolderClear = async () => {
            afterSave = await captureDisk();
        };
        const compactProject = runtime.crdt.compactProject;
        spies.push(
            vi.spyOn(runtime.crdt, 'compactProject').mockImplementationOnce(async () => {
                beforePersistence = await captureDisk();
                await compactProject();
            })
        );

        expect(await join(document)).toBe('opened');
        const afterPersistence = await captureDisk();
        mocks.beforeFolderClear = null;

        const first = await startUpFrom(afterSave!);
        expect(first.name).toBe('Own');
        expect(first.tracks).toContain('Own track');
        expect(first.tracks).not.toContain('Host track');

        const second = await startUpFrom(beforePersistence!);
        expect(second.name).toBe('Own');
        expect(second.tracks).toContain('Own track');
        expect(second.tracks).not.toContain('Host track');

        const third = await startUpFrom(afterPersistence);
        expect(third.name).toBe('Host');
        expect(third.tracks).toContain('Host track');
        expect(third.tracks).not.toContain('Own track');
    });

    it('clears a cleanup recorded before a restart and saves the shared project', { timeout: 120_000 }, async () => {
        const { document, hostKey } = await createHostThenOwn({ ownCreatedAt: HOST_CREATED_AT });
        let rejectSnapshotDelete = true;
        let rejectRecentRestore = false;
        const putIndexedDbBatch = runtime.storageSupport.putIndexedDbBatch;
        spies.push(
            vi.spyOn(runtime.storageSupport, 'putIndexedDbBatch').mockImplementation(
                async (writes, deletes = []) => {
                    if (rejectSnapshotDelete && deletes.includes(hostKey)) {
                        rejectSnapshotDelete = false;
                        rejectRecentRestore = true;
                        throw new Error('IndexedDB delete failed');
                    }
                    return putIndexedDbBatch(writes, deletes);
                }
            )
        );
        const setItem = Storage.prototype.setItem;
        spies.push(
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
                this: Storage,
                key: string,
                value: string
            ) {
                if (rejectRecentRestore && key === RECENT_PROJECTS_KEY) {
                    rejectRecentRestore = false;
                    throw new DOMException('Recent is full', 'QuotaExceededError');
                }
                setItem.call(this, key, value);
            })
        );

        expect(await join(document)).toBe('opened');

        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'The shared project opened, but the saved version from before joining could not be cleared. Saving it may be refused; try joining again if your next save fails.',
            'error'
        );
        expect(runtime.project.getRecentProjects().find((entry) => entry.key === hostKey)).toBeUndefined();
        expect(await runtime.readNamedProjectJson(hostKey)).not.toBeNull();
        const disk = await captureDisk();

        const restarted = await startUpFrom(disk);

        expect(restarted.name).toBe('Host');
        expect(await runtime.project.saveProject()).toBe(true);
        expect(recentNames()).toContain('Host');
        expect((await savedProject(hostKey))?.trackNames).toContain('Host track');
    });
});
