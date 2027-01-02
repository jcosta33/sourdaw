import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { createMockAudioContext } from '#/helpers/__tests__/audioContext.mock';
import {
    holdNextNativePreparation,
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { createFloat32WavChannelStreamDecoder } from '#/infra/archive/float32WavCodec';
import { Container } from '#/infra/di/Container';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import {
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { type CommittedLoopSlot, type CommittedLoopStation } from '#/utils/loopStationProjectData';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { concatBundleChunks, readPortableBundleBytes } from '../../../../__tests__/portableBundleTestHelper';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { duplicateArrangement } from '../../../arrangement/duplicateArrangement';
import { recentProjectsStorage } from '../../../recentProjects/helpers';
import { isHydratableProjectData } from '../../helpers/isHydratableProjectData';

import type { ProjectDirectoryHandle } from '../../../../repositories/project/projectDirectory';

const SAVE_FAILED_NOTICE = 'Save failed — your latest changes could not be persisted.';
const notifications: { message: string; level: string }[] = [];

beforeEach(() => {
    fillCommandRegisteredPorts();
    fillCrdtDocumentRegisteredPorts();
});

function filePosition(value: number | null | undefined): number {
    if (value === null || value === undefined || !Number.isSafeInteger(value) || value < 0) {
        throw new TypeError('Expected a nonnegative file position');
    }
    return value;
}

async function fileBytes(data: Blob | BufferSource | string): Promise<Uint8Array<ArrayBuffer>> {
    if (typeof data === 'string') {
        return new TextEncoder().encode(data);
    }
    if (data instanceof Blob) {
        const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                if (reader.result === null || typeof reader.result === 'string') {
                    reject(new TypeError('Expected file bytes'));
                    return;
                }
                resolve(reader.result);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsArrayBuffer(data);
        });
        return new Uint8Array(bytes);
    }
    if (ArrayBuffer.isView(data)) {
        return Uint8Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    }
    return Uint8Array.from(new Uint8Array(data));
}

function createMemoryWritable(
    initial: Uint8Array,
    commit: (bytes: Uint8Array<ArrayBuffer>) => void,
    beforeWrite: (start: number, end: number) => Promise<void> | undefined
): FileSystemWritableFileStream {
    let pending = Uint8Array.from(initial);
    let position = 0;
    const resize = (size: number) => {
        const next = new Uint8Array(size);
        next.set(pending.subarray(0, size));
        pending = next;
    };
    const stream = new WritableStream<FileSystemWriteChunkType>({
        async write(chunk) {
            let data: Blob | BufferSource | string;
            if (typeof chunk === 'object' && !(chunk instanceof Blob) && 'type' in chunk) {
                if (chunk.type === 'seek') {
                    if (chunk.position === null || chunk.position === undefined) {
                        throw new TypeError('Expected a nonnegative file position');
                    }
                    position = filePosition(chunk.position);
                    return;
                }
                if (chunk.type === 'truncate') {
                    if (chunk.size === null || chunk.size === undefined) {
                        throw new TypeError('Expected a nonnegative file position');
                    }
                    const size = filePosition(chunk.size);
                    resize(size);
                    position = Math.min(position, size);
                    return;
                }
                if (chunk.data === undefined || chunk.data === null) {
                    throw new TypeError('A file write requires data');
                }
                if (chunk.position !== null && chunk.position !== undefined) {
                    position = filePosition(chunk.position);
                }
                data = chunk.data;
            } else if (
                typeof chunk === 'string' ||
                chunk instanceof Blob ||
                chunk instanceof ArrayBuffer ||
                ArrayBuffer.isView(chunk)
            ) {
                data = chunk;
            } else {
                throw new TypeError('Unsupported file write');
            }
            const bytes = await fileBytes(data);
            await beforeWrite(position, position + bytes.byteLength);
            if (position + bytes.byteLength > pending.byteLength) {
                resize(position + bytes.byteLength);
            }
            pending.set(bytes, position);
            position += bytes.byteLength;
        },
        close: () => commit(Uint8Array.from(pending)),
    });
    const write = async (data: FileSystemWriteChunkType) => {
        const writer = stream.getWriter();
        try {
            await writer.write(data);
        } finally {
            writer.releaseLock();
        }
    };
    return Object.assign(stream, {
        write,
        seek: (position: number) => write({ type: 'seek', position }),
        truncate: (size: number) => write({ type: 'truncate', size }),
    });
}

class MemoryDirectory implements FileSystemDirectoryHandle, ProjectDirectoryHandle {
    readonly kind = 'directory' as const;
    readonly files = new Map<string, Uint8Array>();
    readonly directories = new Map<string, MemoryDirectory>();
    private readonly fileHandles = new Map<string, FileSystemFileHandle>();
    private removed = false;
    beforeRead: ((name: string) => Promise<void>) | undefined;
    readRange: ((name: string, start: number, end: number) => Promise<void>) | undefined;
    writeRange: MemoryDirectory['readRange'];

    constructor(readonly name: string) {}

    private requireEntry(): void {
        if (this.removed) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
    }

    async getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<FileSystemFileHandle> {
        this.requireEntry();
        if (this.directories.has(name)) {
            throw new DOMException('Entry is a directory', 'TypeMismatchError');
        }
        const existing = this.fileHandles.get(name);
        if (existing) {
            return existing;
        }
        if (!this.files.has(name) && !options?.create) {
            throw new DOMException('Missing file', 'NotFoundError');
        }
        const handle: FileSystemFileHandle = {
            kind: 'file',
            name,
            getFile: async () => {
                this.requireEntry();
                if (this.fileHandles.get(name) !== handle) {
                    throw new DOMException('Missing file', 'NotFoundError');
                }
                const bytes = Uint8Array.from(this.files.get(name) ?? []);
                const file = new File([bytes], name);
                const slice = file.slice.bind(file);
                const readRange = async (start: number, end: number) => {
                    await this.beforeRead?.(name);
                    await this.readRange?.(name, start, end);
                    return bytes.slice(start, end).buffer;
                };
                Object.defineProperties(file, {
                    arrayBuffer: { value: () => readRange(0, bytes.byteLength) },
                    slice: {
                        value: (start: number, end: number) => {
                            const blob = slice(start, end);
                            Object.defineProperty(blob, 'arrayBuffer', { value: () => readRange(start, end) });
                            return blob;
                        },
                    },
                });
                return file;
            },
            createWritable: async (options) =>
                createMemoryWritable(
                    options?.keepExistingData ? (this.files.get(name) ?? new Uint8Array()) : new Uint8Array(),
                    (bytes) => this.files.set(name, bytes),
                    (start, end) => this.writeRange?.(name, start, end)
                ),
            createSyncAccessHandle: () =>
                Promise.reject(new DOMException('This fixture runs outside a worker', 'NotSupportedError')),
            isSameEntry: (other) => Promise.resolve(other === handle),
            queryPermission: () => this.queryPermission(),
            requestPermission: () => this.requestPermission(),
        };
        this.fileHandles.set(name, handle);
        return handle;
    }

    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions): Promise<MemoryDirectory> {
        this.requireEntry();
        if (this.files.has(name) || this.fileHandles.has(name)) {
            throw new DOMException('Entry is a file', 'TypeMismatchError');
        }
        const existing = this.directories.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const next = new MemoryDirectory(name);
        this.directories.set(name, next);
        return next;
    }

    isSameEntry(other: FileSystemHandle): Promise<boolean> {
        return Promise.resolve(other === this);
    }

    queryPermission(): Promise<PermissionState> {
        return Promise.resolve(folder.permission ? 'granted' : 'denied');
    }

    requestPermission(): Promise<PermissionState> {
        return this.queryPermission();
    }

    async *entries(): AsyncGenerator<[string, FileSystemDirectoryHandle | FileSystemFileHandle], undefined, unknown> {
        this.requireEntry();
        yield* this.directories;
        for (const name of new Set([...this.files.keys(), ...this.fileHandles.keys()])) {
            yield [name, await this.getFileHandle(name)];
        }
        return undefined;
    }

    [Symbol.asyncIterator]() {
        return this.entries();
    }

    async *keys(): AsyncGenerator<string, undefined, unknown> {
        for await (const [name] of this.entries()) {
            yield name;
        }
        return undefined;
    }

    async *values(): AsyncGenerator<FileSystemDirectoryHandle | FileSystemFileHandle, undefined, unknown> {
        for await (const [, entry] of this.entries()) {
            yield entry;
        }
        return undefined;
    }

    async resolve(possibleDescendant: FileSystemHandle): Promise<string[] | null> {
        if (possibleDescendant === this) {
            return [];
        }
        for await (const [name, entry] of this.entries()) {
            if (await entry.isSameEntry(possibleDescendant)) {
                return [name];
            }
            if (entry.kind === 'directory') {
                const nested = await entry.resolve(possibleDescendant);
                if (nested) {
                    return [name, ...nested];
                }
            }
        }
        return null;
    }

    async removeEntry(name: string, options?: FileSystemRemoveOptions): Promise<void> {
        this.requireEntry();
        const directory = this.directories.get(name);
        if (directory) {
            if (
                !options?.recursive &&
                (directory.directories.size > 0 || directory.files.size > 0 || directory.fileHandles.size > 0)
            ) {
                throw new DOMException('Directory is not empty', 'InvalidModificationError');
            }
            for await (const child of directory.keys()) {
                await directory.removeEntry(child, { recursive: true });
            }
            directory.removed = true;
            this.directories.delete(name);
            return;
        }
        if (!this.files.has(name) && !this.fileHandles.has(name)) {
            throw new DOMException('Missing entry', 'NotFoundError');
        }
        this.files.delete(name);
        this.fileHandles.delete(name);
    }
}

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn(async () => false) }));

const folder = vi.hoisted(() => ({
    root: null as MemoryDirectory | null,
    bound: new Map<string, { projectId: string; recentKey: string; root: MemoryDirectory }>(),
    cached: new Map<string, MemoryDirectory>(),
    permission: true,
    bindFail: false,
    selectionCalls: 0,
    beginSelection: (): Promise<MemoryDirectory | null> => Promise.resolve(folder.root),
    beforeBindingRead: null as (() => Promise<void>) | null,
    /** Run the real binding repository over the fake IndexedDB in place of the in-memory one. */
    realBindings: false,
}));

let stopHistoryMirror: (() => void) | undefined;

vi.mock('../../../../repositories/project/projectDirectoryBinding', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../../../repositories/project/projectDirectoryBinding')>();
    const inMemory = {
        beginProjectDirectorySelection: () => {
            folder.selectionCalls += 1;
            return folder.beginSelection();
        },
        cachedProjectDirectoryRoot: (projectId: string) => folder.cached.get(projectId) ?? null,
        rememberProjectDirectoryRoot: (projectId: string, root: MemoryDirectory) => {
            folder.cached.set(projectId, root);
        },
        loadProjectDirectoryRoot: async (projectId: string) =>
            folder.cached.get(projectId) ?? folder.bound.get(projectId)?.root ?? null,
        loadProjectDirectoryBinding: async (key: string) => {
            const binding = folder.bound.get(key) ?? null;
            await folder.beforeBindingRead?.();
            return binding;
        },
        bindProjectDirectoryRoot: async (projectId: string, root: MemoryDirectory, recentKey: string) => {
            if (folder.bindFail) {
                throw new Error('Folder bookmark storage failed');
            }
            const binding = { projectId, recentKey, root };
            folder.bound.set(projectId, binding);
            folder.bound.set(`recent:${recentKey}`, binding);
            folder.bound.set('last', binding);
            folder.cached.set(projectId, root);
        },
        clearLastProjectDirectoryBinding: async (projectId?: string) => {
            folder.bound.delete('last');
            if (projectId) {
                folder.cached.delete(projectId);
                folder.bound.delete(projectId);
            }
        },
        openProjectDirectory: async (root: MemoryDirectory, projectId: string, create: boolean) => {
            if (!folder.permission) {
                throw new Error('Project folder permission is unavailable');
            }
            if (root.name === projectId) {
                return root;
            }
            const projects = await root.getDirectoryHandle('projects', { create });
            return projects.getDirectoryHandle(projectId, { create });
        },
    };
    return {
        projectDirectoryBinding: Object.fromEntries(
            Object.entries(inMemory).map(([name, fake]) => [
                name,
                (...args: unknown[]): unknown =>
                    Reflect.apply(
                        folder.realBindings ? Reflect.get(real.projectDirectoryBinding, name) : fake,
                        undefined,
                        args
                    ),
            ])
        ),
    };
});

function makePcm(
    samples: Float32Array<ArrayBuffer>,
    extraChannels: Float32Array<ArrayBuffer>[] = [],
    sampleRate = 48_000
): AudioBuffer {
    const channels = [samples, ...extraChannels];
    return {
        duration: samples.length / sampleRate,
        length: samples.length,
        numberOfChannels: channels.length,
        sampleRate,
        getChannelData: (channel) => channels[channel]!,
        copyFromChannel: (target, channel, start = 0) =>
            target.set(channels[channel]!.subarray(start, start + target.length)),
        copyToChannel: (source, channel, start = 0) => channels[channel]!.set(source, start),
    };
}

function makeWave(samples: Float32Array, extraChannels: Float32Array[] = [], sampleRate = 48_000): File {
    const channels = [samples, ...extraChannels];
    const frameBytes = channels.length * 2;
    const bytes = new ArrayBuffer(44 + samples.length * frameBytes);
    const view = new DataView(bytes);
    const ascii = (offset: number, value: string) => {
        for (let index = 0; index < value.length; index++) {
            view.setUint8(offset + index, value.charCodeAt(index));
        }
    };
    ascii(0, 'RIFF');
    view.setUint32(4, bytes.byteLength - 8, true);
    ascii(8, 'WAVE');
    ascii(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels.length, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * frameBytes, true);
    view.setUint16(32, frameBytes, true);
    view.setUint16(34, 16, true);
    ascii(36, 'data');
    view.setUint32(40, samples.length * frameBytes, true);
    for (const [channel, channelSamples] of channels.entries()) {
        for (const [frame, sample] of channelSamples.entries()) {
            view.setInt16(44 + frame * frameBytes + channel * 2, Math.round(sample * 0x7fff), true);
        }
    }
    const file = new File([bytes], 'original.wav', { type: 'audio/wav' });
    Object.defineProperty(file, 'arrayBuffer', { value: () => Promise.resolve(bytes.slice(0)) });
    return file;
}

let nextFixtureCreatedAt = 1_700_001_000_000;

function createFixtureTimestamp(): number {
    return nextFixtureCreatedAt++;
}

async function createSavedDirectoryProject(files = [makeWave(new Float32Array([0, 0.5, -0.5, 0]))]) {
    const [
        audio,
        arrangement,
        project,
        projectStores,
        arrangementStores,
        crdt,
        helpers,
        metadata,
        collaboration,
        collaborationPorts,
        command,
        plugins,
        automerge,
    ] = await Promise.all([
        import('#/modules/AudioEngine/useCases'),
        import('#/modules/Arrangement/useCases'),
        Promise.all([
            import('../../durableOwnership/collectDurableOwnedAudioBufferIds'),
            import('../../fileIO/exportProjectFile'),
            import('../../../getDurableProjectOwnerId'),
            import('../../getProjectSnapshotKey'),
            import('../../loadProject'),
            import('../../../recentProjects/loadRecentProject'),
            import('../markDirty'),
            import('../../newProject'),
            import('../saveProject'),
            import('../../projectIdentityTransitionDependencies'),
        ]).then(
            ([
                { collectDurableOwnedAudioBufferIds },
                { exportProjectFile },
                { getDurableProjectOwnerId },
                { getProjectSnapshotKey },
                { loadProject },
                { loadRecentProject },
                { markDirty },
                { newProject },
                { saveProject },
                { setProjectIdentityTransitionDependencies },
            ]) => ({
                collectDurableOwnedAudioBufferIds,
                exportProjectFile,
                getDurableProjectOwnerId,
                getProjectSnapshotKey,
                loadProject,
                loadRecentProject,
                markDirty,
                newProject,
                saveProject,
                setProjectIdentityTransitionDependencies,
            })
        ),
        Promise.all([
            import('../../../../stores/arrangementStore'),
            import('../../../../stores/projectLoadFailureStore'),
            import('../../../../stores/projectStore'),
        ]).then(([arrangementStoreModule, projectLoadFailureStoreModule, projectStoreModule]) => ({
            ...arrangementStoreModule,
            ...projectLoadFailureStoreModule,
            ...projectStoreModule,
        })),
        import('#/modules/Arrangement/stores'),
        import('#/modules/CrdtDocument/useCases'),
        import('../../helpers/resetModuleStoresToDefault'),
        import('../../../createFreshProjectMetadata'),
        import('#/modules/Collaboration/useCases'),
        import('#/modules/Collaboration/ports'),
        import('#/modules/Command/useCases'),
        import('#/modules/PluginHost/useCases'),
        import('@automerge/automerge'),
    ]);
    projectOriginalMediaPort.configure({
        capture: collaboration.captureProjectOriginalMedia,
        restore: collaboration.restoreProjectOriginalMedia,
        activate: collaboration.activateProjectOriginalMedia,
    });
    const { registerDeviceEnginePorts: registerEngineBeforeContextStub } =
        await import('#/app/registerDeviceEnginePorts');
    registerEngineBeforeContextStub();
    Object.assign(audio.readAudioEngine().context, {
        createBuffer: (channels: number, length: number, sampleRate: number) =>
            makePcm(
                new Float32Array(length),
                Array.from({ length: channels - 1 }, () => new Float32Array(length)),
                sampleRate
            ),
        decodeAudioData: async (bytes: ArrayBuffer) => {
            const view = new DataView(bytes);
            const channelCount = view.getUint16(22, true);
            const frameBytes = view.getUint16(32, true);
            const frameCount = view.getUint32(40, true) / frameBytes;
            const channels = Array.from({ length: channelCount }, (_, channel) =>
                Float32Array.from(
                    { length: frameCount },
                    (_, frame) => view.getInt16(44 + frame * frameBytes + channel * 2, true) / 0x7fff
                )
            );
            return makePcm(channels[0]!, channels.slice(1), view.getUint32(24, true));
        },
    });
    arrangement.setArrangementEventBus({ emit: () => Promise.resolve() });
    const { getProductionCommandHandlerMaps } = await import('#/app/getProductionCommandHandlerMaps');
    const handlerMaps = getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true });
    command.registerProductionCommandHandlers(handlerMaps);
    command.setActionHistoryMetadataPort({
        record: crdt.recordActionHistoryEntry,
        recordBatch: crdt.recordActionHistoryEntries,
        markReverted: crdt.markActionHistoryEntryReverted,
        clear: crdt.clearActionHistory,
    });
    crdt.sessionUndoWitnessStampPort.setProvider(command.stampSessionUndoWitness);
    const { actionHistoryStore } = await import('#/modules/CrdtDocument/stores');
    stopHistoryMirror = actionHistoryStore.subscribe((state) => command.syncActionReplayMetadata(state?.entries ?? []));
    crdt.registerCrdtStorageRuntime();
    const { registerProjectSlotProjections } = await import('#/app/registerProjectSlotProjections');
    registerProjectSlotProjections();
    const { registerProjectLifecycle } = await import('#/app/registerProjectLifecycle');
    registerProjectLifecycle();
    const { initInputMonitoringProjectAccess } = await import('#/app/initInputMonitoringProjectAccess');
    initInputMonitoringProjectAccess();
    const { registerDeviceEnginePorts } = await import('#/app/registerDeviceEnginePorts');
    registerDeviceEnginePorts();
    const { registerSupportingServicePorts } = await import('#/app/registerSupportingServicePorts');
    registerSupportingServicePorts();
    collaborationPorts.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
    audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
    const leave = vi.fn(() => Promise.resolve());
    project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: leave });
    crdt.resetCrdtProjectAuthority('Saved directory');
    helpers.resetModuleStoresToDefault();
    const createdAt = createFixtureTimestamp();
    projectStores.projectStore.set({
        ...metadata.createFreshProjectMetadata({ name: 'Saved directory', loading: false, initialized: true }),
        createdAt,
        updatedAt: createdAt,
        dirty: true,
    });
    for (const file of files) {
        await arrangement.importAudioFile(file, { shouldContinue: () => true });
    }
    const clip = arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)[0];
    if (!clip?.audioBufferId || !folder.root) {
        throw new Error('Expected real saved-directory audio');
    }
    command.reconcileSessionUndoForProject({
        projectId: projectStores.projectStore.value?.projectId,
        captureWitness: crdt.captureDurableDocumentWitness,
    });
    expect(await project.saveProject({ requestFolderSelection: true })).toBe(true);
    const projectId = projectStores.projectStore.value?.projectId;
    if (!projectId) {
        throw new Error('Expected saved directory identity');
    }
    const directory = await (await folder.root.getDirectoryHandle('projects')).getDirectoryHandle(projectId);
    const { runProjectLoadTransaction } = await import('../../helpers/runProjectLoadTransaction');
    return {
        audio,
        arrangement,
        project,
        projectStores,
        arrangementStores,
        crdt,
        helpers,
        metadata,
        command,
        plugins,
        automerge,
        leave,
        clip,
        projectId,
        directory,
        runProjectLoadTransaction,
        handlerMaps,
    };
}

async function createOutgoingDirectoryProject(runtime: Awaited<ReturnType<typeof createSavedDirectoryProject>>) {
    const { audio, arrangement, projectStores, crdt, helpers, metadata, command } = runtime;
    crdt.resetCrdtProjectAuthority('Outgoing');
    helpers.resetModuleStoresToDefault();
    command.clearUndoHistory();
    const createdAt = createFixtureTimestamp();
    projectStores.projectStore.set({
        ...metadata.createFreshProjectMetadata({ name: 'Outgoing', loading: false, initialized: true }),
        createdAt,
        updatedAt: createdAt,
        dirty: false,
    });
    await arrangement.importAudioFile(makeWave(new Float32Array([0.25, -0.25, 0.25, -0.25])), {
        shouldContinue: () => true,
    });
    const { trackStore } = await import('#/modules/Arrangement/stores');
    const clip = trackStore.value?.tracks.flatMap((track) => track.clips)[0];
    if (!clip?.audioBufferId) {
        throw new Error('Expected outgoing audio');
    }
    await command.executeAppAction({
        type: 'moveClip',
        payload: { clipId: clip.id, trackId: clip.trackId, startBeat: 4 },
    });
    expect(audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId })).toBeTruthy();
    return clip.audioBufferId;
}

function captureDirectoryLoadBoundary(
    runtime: Awaited<ReturnType<typeof createSavedDirectoryProject>>,
    outgoingBufferId: string
) {
    flushAutomergeStorageWrites();
    const root = runtime.crdt.getCrdtDoc(runtime.crdt.DOC_PREFIX_ROOT);
    if (!root) {
        throw new Error('Expected a real project document at the held boundary');
    }
    return {
        root: runtime.automerge.toJS(root),
        identity: runtime.crdt.captureProjectRootIdentity(),
        project: structuredClone(runtime.projectStores.projectStore.value),
        owner: runtime.project.getDurableProjectOwnerId(),
        tracks: structuredClone(runtime.arrangementStores.trackStore.value),
        history: structuredClone(runtime.command.captureUndoHistory()),
        savedAudio: runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! }),
        outgoingAudio: runtime.audio.getCachedAudioBuffer({ bufferId: outgoingBufferId }),
    };
}

function persistenceFailureMessages(warn: {
    readonly mock: { readonly calls: readonly (readonly unknown[])[] };
}): string[] {
    return warn.mock.calls
        .filter(([message]) => message === '[saveProject] Project persistence failed:')
        .map(([, error]) => (error instanceof Error ? error.message : String(error)));
}

/** Every file under a folder, by path, so a single changed byte shows. */
function readFolderFiles(directory: MemoryDirectory, prefix = ''): Record<string, number[]> {
    const files: Record<string, number[]> = {};
    for (const [name, bytes] of directory.files) {
        files[`${prefix}${name}`] = Array.from(bytes);
    }
    for (const [name, child] of directory.directories) {
        Object.assign(files, readFolderFiles(child, `${prefix}${name}/`));
    }
    return files;
}

describe('project directory save and cold Recent open', () => {
    beforeEach(async () => {
        folder.root = new MemoryDirectory('selected-root');
        folder.bound.clear();
        folder.cached.clear();
        folder.selectionCalls = 0;
        folder.beginSelection = () => Promise.resolve(folder.root);
        folder.permission = true;
        folder.bindFail = false;
        folder.beforeBindingRead = null;
        folder.realBindings = false;
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        installNativePreparationWorker();
        const blobArrayBuffer = Object.getOwnPropertyDescriptor(Blob.prototype, 'arrayBuffer');
        Object.defineProperty(Blob.prototype, 'arrayBuffer', {
            configurable: true,
            value(this: Blob) {
                return fileBytes(this).then((bytes) => bytes.buffer);
            },
        });
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
            // A native folder handle survives IndexedDB's clone; this one cannot be cloned.
            if (value instanceof MemoryDirectory) {
                return value;
            }
            if (
                typeof value === 'object' &&
                value !== null &&
                'root' in value &&
                value.root instanceof MemoryDirectory
            ) {
                return { ...value, root: value.root };
            }
            if (value instanceof Blob) {
                return value.slice(0, value.size, value.type);
            }
            const cloned: unknown = nativeClone(value);
            if (
                typeof value === 'object' &&
                value !== null &&
                'blob' in value &&
                value.blob instanceof Blob &&
                typeof cloned === 'object' &&
                cloned !== null
            ) {
                Reflect.set(cloned, 'blob', value.blob.slice(0, value.blob.size, value.blob.type));
            }
            if (
                typeof value === 'object' &&
                value !== null &&
                'channelBlobs' in value &&
                Array.isArray(value.channelBlobs) &&
                value.channelBlobs.every((blob) => blob instanceof Blob) &&
                typeof cloned === 'object' &&
                cloned !== null
            ) {
                Reflect.set(
                    cloned,
                    'channelBlobs',
                    value.channelBlobs.map((blob) => blob.slice(0, blob.size, blob.type))
                );
            }
            return cloned;
        });
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: createControlledLockManager().locks,
            userActivation: { isActive: true },
        });
        Object.defineProperty(window, 'showDirectoryPicker', {
            configurable: true,
            value: () => Promise.resolve(folder.root),
        });
        notifications.length = 0;
        injectDependencies(notifyUser, {
            eventBus: {
                emit: vi.fn((event: string, payload: { message: string; level: string }) => {
                    if (event === 'ui.notify') {
                        notifications.push({ message: payload.message, level: payload.level });
                    }
                    return Promise.resolve();
                }),
            },
        });
        clearHandlerRegistry();
        localStorage.clear();
        recentProjectsStorage.clear();
        sessionStorage.clear();
        const { storageSupport } = await import('../../../../repositories/project/storageSupport');
        for (const record of await storageSupport.listIndexedDbRecords()) {
            if (typeof record.key !== 'string') {
                throw new TypeError('Expected a string key in the project IndexedDB store');
            }
            await storageSupport.deleteIndexedDb(record.key);
        }
        storageSupport.setCachedJson(null);
        return () => {
            if (blobArrayBuffer) {
                Object.defineProperty(Blob.prototype, 'arrayBuffer', blobArrayBuffer);
            } else {
                Reflect.deleteProperty(Blob.prototype, 'arrayBuffer');
            }
        };
    });

    afterEach(async () => {
        await settleNativePreparationWorkers();
        stopHistoryMirror?.();
        stopHistoryMirror = undefined;
        const { stopActiveAutoSave } = await import('../../helpers/stopActiveAutoSave');
        stopActiveAutoSave();
        clearHandlerRegistry();
        Container.clear();
        vi.unstubAllGlobals();
        Reflect.deleteProperty(window, 'showDirectoryPicker');
        Reflect.deleteProperty(window, 'showSaveFilePicker');
        vi.restoreAllMocks();
    });

    it('writes and verifies mono and stereo PCM in bounded windows through Save to an existing folder', async () => {
        const windowBytes = 256 * 1024;
        const windowFrames = windowBytes / Float32Array.BYTES_PER_ELEMENT;
        const sourceChannels = [
            [Float32Array.from({ length: windowFrames * 2 + 19 }, (_, frame) => Math.sin(frame / 101))],
            [
                Float32Array.from({ length: windowFrames * 3 + 7 }, (_, frame) => Math.sin(frame / 73)),
                Float32Array.from({ length: windowFrames * 3 + 7 }, (_, frame) => Math.cos(frame / 137)),
            ],
        ];
        const runtime = await createSavedDirectoryProject();
        const sampleRates = [48_000, 44_100];
        for (const [index, [left, ...otherChannels]] of sourceChannels.entries()) {
            await runtime.arrangement.importAudioFile(makeWave(left!, otherChannels, sampleRates[index]), {
                shouldContinue: () => true,
            });
        }
        const clips = runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
        const importedIds = clips.flatMap((clip) => {
            if (!clip.audioBufferId || clip.audioBufferId === runtime.clip.audioBufferId) {
                return [];
            }
            return [clip.audioBufferId];
        });
        expect(importedIds).toHaveLength(2);
        const importedBuffers = importedIds.map((bufferId) => {
            const buffer = runtime.audio.getCachedAudioBuffer({ bufferId });
            if (!buffer) {
                throw new Error('Expected the imported audio to be resident for Save');
            }
            return buffer;
        });
        // Every import enters the project at its 48 kHz context rate, including
        // the 44.1 kHz source, which was converted once on ingest.
        expect(importedBuffers.map((buffer) => buffer.sampleRate)).toEqual([48_000, 48_000]);
        expect(importedBuffers[1]!.length).toBe(Math.round((sourceChannels[1]![0]!.length * 48_000) / sampleRates[1]!));
        const savedSourceChannels = importedBuffers.map((buffer) =>
            Array.from({ length: buffer.numberOfChannels }, (_, channel) => buffer.getChannelData(channel))
        );
        const stageSpies = importedIds.map((bufferId) => {
            const buffer = runtime.audio.getCachedAudioBuffer({ bufferId });
            if (!buffer) {
                throw new Error('Expected the imported audio to be resident for Save');
            }
            return vi.spyOn(buffer, 'copyFromChannel');
        });
        const pcm = await runtime.directory.getDirectoryHandle('pcm');
        type Range = [start: number, end: number];
        const reads = new Map<string, Range[]>();
        const writes = new Map<string, Range[]>();
        let active = 0;
        let peak = 0;
        const observe = (ranges: Map<string, Range[]>) => async (name: string, start: number, end: number) => {
            const windows = ranges.get(name) ?? [];
            windows.push([start, end]);
            ranges.set(name, windows);
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
        };
        pcm.readRange = observe(reads);
        pcm.writeRange = observe(writes);
        const freshReads = new Map<string, Range[]>();
        try {
            expect(await runtime.project.saveProject()).toBe(true);
            expect(Math.max(...Array.from(writes.values()).flatMap((ranges) => ranges.map(([a, b]) => b - a)))).toBe(
                windowBytes
            );
            for (const [name, ranges] of reads) {
                freshReads.set(name, ranges);
            }
            reads.clear();
            pcm.writeRange = async () => {
                throw new Error('An unchanged Save attempted to rewrite PCM');
            };
            expect(await runtime.project.saveProject()).toBe(true);
            expect(peak).toBe(1);
        } finally {
            pcm.readRange = undefined;
            pcm.writeRange = undefined;
        }

        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(saved.manifest.pcm).toHaveLength(3);
        expect(writes.size).toBe(3);
        for (const [index, source] of savedSourceChannels.entries()) {
            const bufferId = importedIds[index]!;
            const length = source[0]!.length;
            const byteLength = length * Float32Array.BYTES_PER_ELEMENT;
            const entry = saved.manifest.pcm.find((entry) => entry.bufferId === bufferId);
            expect(entry?.sampleRate).toBe(48_000);
            expect(entry?.channels).toHaveLength(source.length);
            const expectedRanges = Array.from({ length: Math.ceil(byteLength / windowBytes) }, (_, index) => {
                const start = index * windowBytes;
                return [start, Math.min(start + windowBytes, byteLength)] as const;
            });
            for (const [channel, sourceSamples] of source.entries()) {
                const expected = new DataView(new ArrayBuffer(byteLength));
                for (const [frame, sample] of sourceSamples.entries()) {
                    expected.setFloat32(frame * Float32Array.BYTES_PER_ELEMENT, sample, true);
                }
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', expected));
                const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
                const name = `channel.${hex}.f32le`;
                expect(entry?.channels[channel]).toEqual({ path: `pcm/${name}`, sha256: `sha256:${hex}`, byteLength });
                const stored = pcm.files.get(name);
                if (!stored) {
                    throw new Error('Expected the saved PCM file at its source content hash');
                }
                expect(stored.byteLength).toBe(byteLength);
                expect(new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(stored)))).toEqual(digest);
                expect(writes.get(name)).toEqual(expectedRanges);
                expect(freshReads.get(name)).toEqual(expectedRanges);
                expect(reads.get(name)).toEqual([...expectedRanges, ...expectedRanges]);
                const copies = stageSpies[index]!.mock.calls.filter(([, channelIndex]) => channelIndex === channel).map(
                    ([frames, , start]) => [
                        (start ?? 0) * Float32Array.BYTES_PER_ELEMENT,
                        (start ?? 0) * Float32Array.BYTES_PER_ELEMENT + frames.byteLength,
                    ]
                );
                expect(copies).toEqual([...expectedRanges, ...expectedRanges, ...expectedRanges]);
            }
        }
    }, 70_000);

    it('keeps inactive arrangement PCM out of the cold Recent cache', async () => {
        const mono = Float32Array.from({ length: 131_091 }, (_, frame) => (frame % 113) / 128);
        const left = Float32Array.from({ length: 196_615 }, (_, frame) => (frame % 59) / 64);
        const right = Float32Array.from({ length: 196_615 }, (_, frame) => ((frame % 71) - 35) / 64);
        const runtime = await createSavedDirectoryProject([makeWave(mono), makeWave(left, [right], 44_100)]);
        const clips = runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
        expect(clips).toHaveLength(2);
        const monoId = clips[0]?.audioBufferId;
        const stereoId = clips[1]?.audioBufferId;
        const originalId = runtime.projectStores.arrangementStore.value?.activeArrangementId;
        if (!monoId || !stereoId || !originalId) {
            throw new Error('Expected both audio identities and the original arrangement');
        }
        const stereoBuffer = runtime.audio.getCachedAudioBuffer({ bufferId: stereoId });
        if (!stereoBuffer) {
            throw new Error('Expected the imported stereo buffer to be resident');
        }
        // The 44.1 kHz stereo source was converted once on ingest; Save and the
        // cold cache carry the converted 48 kHz buffer, not the source rate.
        expect(stereoBuffer.sampleRate).toBe(48_000);
        expect(stereoBuffer.length).toBe(Math.round((left.length * 48_000) / 44_100));
        const stereoChannels = [stereoBuffer.getChannelData(0), stereoBuffer.getChannelData(1)];
        duplicateArrangement(originalId, 'Active without stereo');
        flushAutomergeStorageWrites();
        const activeId = runtime.projectStores.arrangementStore.value?.activeArrangementId;
        const activeClips = runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
        const stereoClip = activeClips.find((clip) => clip.audioBufferId === stereoId);
        if (!activeId || activeId === originalId || !stereoClip) {
            throw new Error('Expected the duplicated active stereo clip');
        }
        await runtime.command.executeAppAction({
            type: 'removeClip',
            payload: { clipId: stereoClip.id, ripple: false },
        });
        expect(
            runtime.arrangementStores.trackStore.value?.tracks
                .flatMap((track) => track.clips)
                .map((clip) => clip.audioBufferId)
        ).toEqual([monoId]);
        expect(await runtime.project.saveProject()).toBe(true);
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(saved.manifest.pcm.map((entry) => entry.bufferId).sort()).toEqual([monoId, stereoId].sort());
        const recentKey = runtime.project.getProjectSnapshotKey(runtime.projectStores.projectStore.value!.createdAt);
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        await createOutgoingDirectoryProject(runtime);
        const context = runtime.audio.readAudioEngine().context;
        const createBuffer = vi.spyOn(context, 'createBuffer');
        const pcm = await runtime.directory.getDirectoryHandle('pcm');
        const ranges = new Map<string, [number, number][]>();
        pcm.readRange = async (name, start, end) => {
            const prior = ranges.get(name) ?? [];
            prior.push([start, end]);
            ranges.set(name, prior);
        };
        expect(await runtime.project.loadRecentProject(recentKey)).toBe('committed');
        pcm.readRange = undefined;
        const stereoEntry = saved.manifest.pcm.find((entry) => entry.bufferId === stereoId);
        if (!stereoEntry) {
            throw new Error('Expected saved stereo manifest entry');
        }
        for (const channel of stereoEntry.channels) {
            const name = channel.path.slice('pcm/'.length);
            const windows = Array.from({ length: Math.ceil(channel.byteLength / (256 * 1024)) }, (_, index) => {
                const start = index * 256 * 1024;
                return [start, Math.min(start + 256 * 1024, channel.byteLength)];
            });
            expect(ranges.get(name)).toEqual([...windows, ...windows]);
            const savedBytes = pcm.files.get(name);
            if (!savedBytes) {
                throw new Error('Expected verified PCM channel bytes');
            }
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(savedBytes)));
            expect(`sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`).toBe(
                channel.sha256
            );
        }
        const allocations = createBuffer.mock.calls.map(([channels, length]) => ({ channels, length }));
        expect({
            monoAllocations: allocations.filter(({ channels, length }) => channels === 1 && length === mono.length)
                .length,
            stereoAllocations: allocations.filter(
                ({ channels, length }) => channels === 2 && length === stereoBuffer.length
            ).length,
            monoResident: runtime.audio.getCachedAudioBuffer({ bufferId: monoId }) !== null,
            stereoResident: runtime.audio.getCachedAudioBuffer({ bufferId: stereoId }) !== null,
        }).toEqual({ monoAllocations: 1, stereoAllocations: 0, monoResident: true, stereoResident: false });
        const sharedMono = runtime.audio.getCachedAudioBuffer({ bufferId: monoId });
        expect(await runtime.project.saveProject()).toBe(true);
        const archiveChunks: Uint8Array<ArrayBuffer>[] = [];
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            value: async () => ({
                createWritable: async () => ({
                    write: async (value: Uint8Array<ArrayBuffer>) => {
                        archiveChunks.push(Uint8Array.from(value));
                    },
                    close: async () => undefined,
                    abort: async () => undefined,
                }),
            }),
        });
        await runtime.project.exportProjectFile();
        expect(archiveChunks.length).toBeGreaterThan(0);
        const archive = await readPortableBundleBytes(concatBundleChunks(archiveChunks));
        const archivedStereo = archive.manifest.assets.find((asset) => asset.bufferIds.includes(stereoId));
        if (!archivedStereo) {
            throw new Error('Expected stereo asset in exported project');
        }
        expect(archivedStereo.numberOfChannels).toBe(2);
        const wav = await archive.zip.readEntryBytes(archivedStereo.path);
        for (const [index, channel] of stereoEntry.channels.entries()) {
            const chunks: Uint8Array<ArrayBuffer>[] = [];
            const decoder = createFloat32WavChannelStreamDecoder(index, async (bytes) => {
                chunks.push(bytes);
            });
            await decoder.push(wav);
            await decoder.finish();
            const stored = pcm.files.get(channel.path.slice('pcm/'.length));
            if (!stored) {
                throw new Error('Expected folder PCM');
            }
            expect(concatBundleChunks(chunks)).toEqual(stored);
        }
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: stereoId })).toBeNull();
        const stereoAllocationsBeforeSwitch = createBuffer.mock.calls.filter(
            ([channels, length]) => channels === 2 && length === stereoBuffer.length
        ).length;
        let folderReads = 0;
        pcm.readRange = async () => {
            folderReads++;
        };
        folder.permission = false;
        const { switchArrangement } = await import('../../../arrangement/switchArrangement');
        await switchArrangement(originalId);
        expect(runtime.projectStores.arrangementStore.value?.activeArrangementId).toBe(originalId);
        expect(folderReads).toBe(0);
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: monoId })).toBe(sharedMono);
        const restored = runtime.audio.getCachedAudioBuffer({ bufferId: stereoId });
        if (!restored) {
            throw new Error('Expected stereo restored from durable cache');
        }
        expect(
            createBuffer.mock.calls.filter(([channels, length]) => channels === 2 && length === stereoBuffer.length)
        ).toHaveLength(stereoAllocationsBeforeSwitch + 1);
        const boundary = (256 * 1024) / Float32Array.BYTES_PER_ELEMENT;
        for (const [channel, source] of stereoChannels.entries()) {
            const expected = Array.from(source.subarray(boundary - 1, boundary + 2));
            expect(expected[0]).not.toBe(expected[1]);
            expect(expected[1]).not.toBe(expected[2]);
            const restoredSamples = restored.getChannelData(channel);
            expect(Array.from(restoredSamples.subarray(boundary - 1, boundary + 2))).toEqual(expected);
            const restoredBytes = Uint8Array.from(
                new Uint8Array(restoredSamples.buffer, restoredSamples.byteOffset, restoredSamples.byteLength)
            );
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', restoredBytes));
            const hash = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
            expect(hash).toBe(stereoEntry.channels[channel]?.sha256);
        }
        pcm.readRange = undefined;
    }, 120_000);

    it('reads saved mono and stereo PCM sequentially in bounded windows on cold Recent open', async () => {
        const windowBytes = 256 * 1024;
        const windowFrames = windowBytes / Float32Array.BYTES_PER_ELEMENT;
        const mono = Float32Array.from({ length: windowFrames * 2 + 19 }, (_, frame) => (frame % 113) / 128);
        const stereoLeft = Float32Array.from({ length: windowFrames * 3 + 7 }, (_, frame) => (frame % 59) / 64);
        const stereoRight = Float32Array.from(stereoLeft, (sample) => -sample / 2);
        const runtime = await createSavedDirectoryProject([
            makeWave(mono),
            makeWave(stereoLeft, [stereoRight], 44_100),
        ]);
        const { readBeatAtSamples, readSecondsAtBeat, transportStore } = await import('#/modules/Transport/stores');
        const { seekPlayhead } = await import('#/modules/Transport/useCases');
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const selectedFrame = windowFrames - 2;
        const clips = runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
        expect(clips).toHaveLength(2);
        const savedBuffers = new Map(
            clips.map((clip) => {
                const buffer = runtime.audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId! });
                if (!clip.audioBufferId || !buffer) {
                    throw new Error('Expected cached PCM for each saved clip');
                }
                return [clip.audioBufferId, buffer] as const;
            })
        );
        const stereoClip = clips.find((clip) => savedBuffers.get(clip.audioBufferId!)?.numberOfChannels === 2);
        if (!stereoClip?.audioBufferId) {
            throw new Error('Expected a stereo clip identity');
        }
        const stereoBuffer = savedBuffers.get(stereoClip.audioBufferId)!;
        // The 44.1 kHz source is converted to the project's 48 kHz rate on ingest.
        expect(stereoBuffer.sampleRate).toBe(48_000);
        expect(stereoBuffer.length).toBe(Math.round((stereoLeft.length * 48_000) / 44_100));
        const movedStartBeat = 8;
        await runtime.command.executeAppAction({
            type: 'moveClip',
            payload: { clipId: stereoClip.id, trackId: stereoClip.trackId, startBeat: movedStartBeat },
        });
        expect(await runtime.project.saveProject()).toBe(true);
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        const recentKey = runtime.project.getProjectSnapshotKey(runtime.projectStores.projectStore.value!.createdAt);
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        await createOutgoingDirectoryProject(runtime);

        const pcm = await runtime.directory.getDirectoryHandle('pcm');
        const ranges = new Map<string, [number, number][]>();
        let active = 0;
        let peak = 0;
        let largestRead = 0;
        pcm.readRange = async (name, start, end) => {
            const windows = ranges.get(name) ?? [];
            windows.push([start, end]);
            ranges.set(name, windows);
            largestRead = Math.max(largestRead, end - start);
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
        };

        try {
            expect(await runtime.project.loadRecentProject(recentKey)).toBe('committed');
        } finally {
            pcm.readRange = undefined;
        }
        expect({ largestRead, peak }).toEqual({ largestRead: windowBytes, peak: 1 });
        expect(Array.from(ranges.values(), (windows) => windows.length).sort()).toEqual([6, 8, 8]);
        for (const [name, windows] of ranges) {
            const byteLength = pcm.files.get(name)?.byteLength;
            if (byteLength === undefined) {
                throw new Error('Expected each read PCM file to exist');
            }
            const expectedRanges = Array.from({ length: Math.ceil(byteLength / windowBytes) }, (_, index) => {
                const start = index * windowBytes;
                return [start, Math.min(start + windowBytes, byteLength)];
            });
            expect(windows).toEqual([...expectedRanges, ...expectedRanges]);
        }

        const reopenedClips = runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips) ?? [];
        expect(reopenedClips.map((clip) => clip.audioBufferId)).toEqual(clips.map((clip) => clip.audioBufferId));
        for (const entry of saved.manifest.pcm) {
            const before = savedBuffers.get(entry.bufferId);
            const after = runtime.audio.getCachedAudioBuffer({ bufferId: entry.bufferId });
            if (!before || !after) {
                throw new Error('Expected the same buffer ID to resolve after the cold open');
            }
            expect(after).not.toBe(before);
            expect(after.length).toBe(before.length);
            expect(after.duration).toBe(before.duration);
            expect(after.sampleRate).toBe(before.sampleRate);
            expect(after.numberOfChannels).toBe(before.numberOfChannels);
            for (const [channel, { sha256 }] of entry.channels.entries()) {
                const samples = after.getChannelData(channel);
                const bytes = Uint8Array.from(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
                const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
                const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
                expect(sha256).toBe(`sha256:${hex}`);
            }
        }
        const selected = reopenedClips.find((clip) => clip.id === stereoClip.id);
        const reopenedStereo = runtime.audio.getCachedAudioBuffer({ bufferId: stereoClip.audioBufferId });
        if (!selected || !reopenedStereo) {
            throw new Error('Expected the placed stereo clip and its matching resident buffer');
        }
        expect(selected).toMatchObject({
            trackId: stereoClip.trackId,
            audioBufferId: stereoClip.audioBufferId,
            startBeat: movedStartBeat,
            endBeat: movedStartBeat + stereoClip.endBeat - stereoClip.startBeat,
        });
        const placedSeconds = readSecondsAtBeat({ beat: selected.startBeat });
        const selectedBeat = readBeatAtSamples({
            samples: placedSeconds * reopenedStereo.sampleRate + selectedFrame,
            sampleRate: reopenedStereo.sampleRate,
        });
        expect(await seekPlayhead(selectedBeat)).toBe(true);
        const locatedBeat = transportStore.value?.playheadPosition;
        if (locatedBeat === undefined) {
            throw new Error('Expected a located playhead in the reopened stereo clip');
        }
        const firstAudibleFrame = Math.round(
            (readSecondsAtBeat({ beat: locatedBeat }) - placedSeconds) * reopenedStereo.sampleRate
        );
        expect(firstAudibleFrame).toBe(selectedFrame);
        for (let channel = 0; channel < stereoBuffer.numberOfChannels; channel++) {
            const region = reopenedStereo.getChannelData(channel).subarray(firstAudibleFrame, firstAudibleFrame + 6);
            const expected = stereoBuffer.getChannelData(channel).subarray(selectedFrame, selectedFrame + 6);
            expect(region).toEqual(expected);
        }
    }, 70_000);

    it('keeps an original arrangement’s committed loops when its shared track is deleted from a duplicate', async () => {
        const runtime = await createSavedDirectoryProject();
        const { arrangementStore } = runtime.projectStores;
        const { trackStore } = runtime.arrangementStores;
        const originalId = arrangementStore.value?.activeArrangementId;
        const track = trackStore.value?.tracks.find((candidate) => candidate.kind === 'audio');
        if (!originalId || !track) {
            throw new Error('Expected the original arrangement and its audio track');
        }
        const loop = {
            id: 'shared-loop',
            trackId: track.id,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: 'shared-loop-pcm',
            layers: [
                {
                    id: 'shared-loop-pcm',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                },
            ],
            volume: 1,
            quantize: false,
        };
        const { committedLoopStationStore, loopStationStore } = await import('#/modules/SessionLauncher/stores');
        committedLoopStationStore.set({ slots: [loop] });
        loopStationStore.set({
            ...loopStationStore.value!,
            slots: [{ ...loop, state: 'stopped', loopCount: 0 }],
        });
        runtime.audio.cacheAudioBuffer({
            buffer: makePcm(new Float32Array([0.25, -0.25])),
            bufferId: loop.audioBufferId,
        });
        flushAutomergeStorageWrites();

        duplicateArrangement(originalId, 'Active copy');
        const activeId = arrangementStore.value?.activeArrangementId;
        if (!activeId || activeId === originalId) {
            throw new Error('Expected the duplicated active arrangement');
        }
        await runtime.command.executeAppAction({
            type: 'removeTrack',
            payload: { trackId: track.id, expectedKind: 'audio' },
        });

        expect(trackStore.value?.tracks.some((candidate) => candidate.id === track.id)).toBe(false);
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
        expect(
            arrangementStore.value?.arrangements
                .find((arrangement) => arrangement.id === originalId)
                ?.tracks.tracks.some((candidate) => candidate.id === track.id)
        ).toBe(true);

        const { switchArrangement } = await import('../../../arrangement/switchArrangement');
        await switchArrangement(originalId);
        expect(trackStore.value?.tracks.some((candidate) => candidate.id === track.id)).toBe(true);
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);

        expect(await runtime.project.saveProject()).toBe(true);
        const recentKey = runtime.project.getProjectSnapshotKey(runtime.projectStores.projectStore.value!.createdAt);
        expect(await runtime.project.loadRecentProject(recentKey)).toBe('committed');
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);

        duplicateArrangement(originalId, 'Batch copy');
        await runtime.command.executeAppAction({ type: 'removeAllTracks', payload: undefined });
        expect(trackStore.value?.tracks.some((candidate) => candidate.id === track.id)).toBe(false);
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
        expect((await runtime.command.undo()).headConsumed).toBe(true);
        expect(trackStore.value?.tracks.some((candidate) => candidate.id === track.id)).toBe(true);
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
    }, 70_000);

    it('preserves an orphaned committed loop through a peer merge, save, and cold directory reopen', async () => {
        const runtime = await createSavedDirectoryProject();
        const { arrangementStores, automerge, audio, command, crdt, helpers, project, projectStores } = runtime;
        const id = crdt.DOC_PREFIX_ROOT;
        const importedTrack = arrangementStores.trackStore.value?.tracks.find(
            (candidate) => candidate.id === runtime.clip.trackId
        );
        if (!importedTrack || importedTrack.kind !== 'audio') {
            throw new Error('Expected the imported audio track');
        }
        type LoopPeerRoot = {
            tracks: { tracks: Array<{ id: string }> };
            arrangements?: {
                arrangements: Array<{ id: string; tracks: { tracks: Array<{ id: string }> } }>;
                activeArrangementId: string;
            };
            loopStation?: CommittedLoopStation;
        };
        const hasTrackInInactiveArrangement = (root: LoopPeerRoot): boolean => {
            const arrangements = root.arrangements;
            if (!arrangements) {
                return false;
            }
            return arrangements.arrangements.some(
                (arrangement) =>
                    arrangement.id !== arrangements.activeArrangementId &&
                    arrangement.tracks.tracks.some((track) => track.id === importedTrack.id)
            );
        };
        const loopSamples = new Float32Array([0.125, -0.25, 0.375, -0.5]);
        const loop: CommittedLoopSlot = {
            id: 'orphan-loop',
            trackId: importedTrack.id,
            row: 0,
            column: 1,
            lengthBeats: 4,
            audioBufferId: 'orphan-loop-pcm',
            layers: [
                {
                    id: 'orphan-loop-pcm',
                    layerIndex: 0,
                    recordedAt: '2026-12-10T12:00:00.000Z',
                },
            ],
            volume: 1,
            quantize: false,
        };
        expect(loop.audioBufferId).not.toBe(runtime.clip.audioBufferId);
        audio.cacheAudioBuffer({ buffer: makePcm(loopSamples), bufferId: loop.audioBufferId });
        flushAutomergeStorageWrites();
        const baseRoot = crdt.getCrdtDoc<LoopPeerRoot>(id);
        if (!baseRoot) {
            throw new Error('Expected the saved project root');
        }
        // The fixture has no recording-capture UI. Stage the peer's completed take as its exact committed-slot
        // document write; capture UI is exercised elsewhere. The two-peer divergence, local removeTrack, merge,
        // save, and cold reopen below are real.
        const writePeerLoop = (root: LoopPeerRoot): void => {
            root.loopStation = { slots: [loop] };
        };
        const peer = automerge.change(
            automerge.clone(baseRoot, { actor: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' }),
            writePeerLoop
        );
        const localBase = automerge.clone(baseRoot, { actor: '11111111111111111111111111111111' });
        crdt.replaceCrdtDocInLineage({ id, doc: localBase });
        await command.executeAppAction({
            type: 'removeTrack',
            payload: { trackId: importedTrack.id, expectedKind: 'audio' },
        });
        flushAutomergeStorageWrites();
        const local = crdt.getCrdtDoc<LoopPeerRoot>(id);
        if (!local) {
            throw new Error('Expected the local peer root');
        }
        expect(automerge.getActorId(local)).not.toBe(automerge.getActorId(peer));
        const localRoot = automerge.toJS(local);
        expect(arrangementStores.trackStore.value?.tracks.some((track) => track.id === importedTrack.id)).toBe(false);
        expect(localRoot.tracks.tracks.some((track) => track.id === importedTrack.id)).toBe(false);
        expect(hasTrackInInactiveArrangement(localRoot)).toBe(false);
        const peerRoot = automerge.toJS(peer);
        expect(peerRoot.tracks.tracks.some((track) => track.id === importedTrack.id)).toBe(true);
        expect(peerRoot.loopStation?.slots).toEqual([loop]);

        const mergedDocs = [
            automerge.merge(automerge.clone(local), peer),
            automerge.merge(automerge.clone(peer), local),
        ];
        for (const mergedDoc of mergedDocs) {
            const mergedRoot = automerge.toJS(mergedDoc);
            expect(mergedRoot.tracks.tracks.some((track) => track.id === importedTrack.id)).toBe(false);
            expect(hasTrackInInactiveArrangement(mergedRoot)).toBe(false);
            expect(mergedRoot.loopStation).toEqual({ slots: [loop] });
        }
        const resolved = mergedDocs[0];
        if (!resolved) {
            throw new Error('Expected a merged project root');
        }
        crdt.replaceCrdtDocInLineage({ id, doc: resolved });
        const { committedLoopStationStore } = await import('#/modules/SessionLauncher/stores');
        committedLoopStationStore.hydrate();
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
        project.markDirty();
        expect(await project.saveProject()).toBe(true);

        const recentKey = project.getProjectSnapshotKey(projectStores.projectStore.value!.createdAt);
        await audio.clearRuntimeCachedAudioBuffers();
        crdt.resetCrdtProjectAuthority('Cold orphan loop reopen');
        helpers.resetModuleStoresToDefault();
        expect(await project.loadRecentProject(recentKey)).toBe('committed');

        expect(arrangementStores.trackStore.value?.tracks.some((track) => track.id === importedTrack.id)).toBe(false);
        const reopenedArrangements = projectStores.arrangementStore.value;
        if (!reopenedArrangements) {
            throw new Error('Expected the reopened arrangement state');
        }
        expect(
            reopenedArrangements.arrangements
                .filter((arrangement) => arrangement.id !== reopenedArrangements.activeArrangementId)
                .some((arrangement) => arrangement.tracks.tracks.some((track) => track.id === importedTrack.id))
        ).toBe(false);
        expect(committedLoopStationStore.value?.slots).toEqual([loop]);
        const reopenedPcm = audio.getCachedAudioBuffer({ bufferId: loop.audioBufferId });
        if (!reopenedPcm) {
            throw new Error('Expected the orphan loop PCM after cold reopen');
        }
        expect(Array.from(reopenedPcm.getChannelData(0))).toEqual(Array.from(loopSamples));
    }, 70_000);

    it('abandons a held PCM read when a newer project opens without publishing any of its buffers', async () => {
        const runtime = await createSavedDirectoryProject([makeWave(new Float32Array(131_077).fill(0.25))]);
        const recentKey = runtime.project.getProjectSnapshotKey(runtime.projectStores.projectStore.value!.createdAt);
        const outgoing = await createOutgoingDirectoryProject(runtime);
        const pcm = await runtime.directory.getDirectoryHandle('pcm');
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let reads = 0;
        pcm.readRange = async () => {
            reads++;
            entered.resolve();
            await release.promise;
        };
        const opening = runtime.project.loadRecentProject(recentKey);
        try {
            expect(await Promise.race([entered.promise.then(() => 'held'), opening])).toBe('held');
            expect(runtime.audio.getCachedAudioBuffer({ bufferId: outgoing })).toBeTruthy();
            expect(await runtime.project.newProject('Superseding project')).toBe(true);
            expect(runtime.projectStores.projectStore.value?.name).toBe('Superseding project');
        } finally {
            release.resolve();
        }
        expect(await opening).toBe('aborted');
        expect(reads).toBe(1);
        expect(runtime.projectStores.projectStore.value?.name).toBe('Superseding project');
        expect(runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)).toEqual([]);
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! })).toBeFalsy();
    }, 70_000);

    it('prepares a coherent paired directory Save and includes a later same-project edit', async () => {
        const runtime = await createSavedDirectoryProject();
        const { arrangementStore } = runtime.projectStores;
        const inactiveId = arrangementStore.value?.activeArrangementId;
        if (!inactiveId || !runtime.clip.audioBufferId) {
            throw new Error('Expected the original arrangement and audio');
        }
        duplicateArrangement(inactiveId, 'Active preparation');
        const activeId = arrangementStore.value?.activeArrangementId;
        if (!activeId || activeId === inactiveId) {
            throw new Error('Expected a separate active arrangement');
        }
        flushAutomergeStorageWrites();
        const inactive = arrangementStore.value?.arrangements.find((entry) => entry.id === inactiveId);
        expect(inactive).toBeDefined();

        await runtime.arrangement.importAudioFile(makeWave(new Float32Array([0.25, -0.125, 0.75, 0])), {
            shouldContinue: () => true,
        });
        const held = holdNextNativePreparation();
        const saving = runtime.project.saveProject();
        try {
            const arrival = await Promise.race([held.requested.then(() => 'worker'), saving.then(() => 'saved')]);
            expect(arrival).toBe('worker');
            expect(
                arrangementStore.value?.arrangements
                    .find((entry) => entry.id === activeId)
                    ?.tracks.tracks.flatMap((track) => track.clips)
            ).toHaveLength(1);
            await runtime.arrangement.importAudioFile(makeWave(new Float32Array([-0.75, 0.375, 0.125, 0])), {
                shouldContinue: () => true,
            });
        } finally {
            held.release();
        }
        expect(await saving).toBe(true);

        const liveTracks = structuredClone(runtime.arrangementStores.trackStore.value?.tracks);
        const liveClips = liveTracks?.flatMap((track) => track.clips);
        expect(liveClips).toHaveLength(3);
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        const snapshot: unknown = JSON.parse(saved.snapshot);
        if (!isHydratableProjectData(snapshot)) {
            throw new Error('Expected the persisted directory JSON');
        }
        const native = await runtime.crdt.prepareExternalProjectDocument(saved.document, runtime.projectId);
        type Arrangements = NonNullable<typeof arrangementStore.value>;
        const nativeArrangements = native.rootMediaSlots.arrangements as Arrangements;
        expect(nativeArrangements.activeArrangementId).toBe(activeId);
        expect(nativeArrangements.arrangements.find((entry) => entry.id === inactiveId)).toEqual(inactive);
        expect(
            nativeArrangements.arrangements
                .find((entry) => entry.id === activeId)
                ?.tracks.tracks.flatMap((track) => track.clips)
                .map((clip) => clip.id)
        ).toEqual(liveClips?.map((clip) => clip.id));
        expect(snapshot.activeArrangementId).toBe(activeId);
        expect(snapshot).not.toHaveProperty('audioBuffers');
        expect(
            snapshot.arrangements
                ?.find((entry) => entry.id === inactiveId)
                ?.tracks?.tracks.flatMap((track) => track.clips)
                .map((clip) => clip.bufferId)
        ).toEqual([runtime.clip.audioBufferId]);
        expect(
            snapshot.arrangements
                ?.find((entry) => entry.id === activeId)
                ?.tracks?.tracks.flatMap((track) => track.clips)
                .map((clip) => clip.id)
        ).toEqual(liveClips?.map((clip) => clip.id));
        expect([...saved.pcm.keys()].sort()).toEqual(liveClips?.map((clip) => clip.audioBufferId).sort());
        for (const [id, entry] of saved.pcm) {
            const samples = runtime.audio.getCachedAudioBuffer({ bufferId: id })?.getChannelData(0);
            if (!samples) {
                throw new Error('Expected exact saved PCM for the active arrangement');
            }
            expect(entry.channels[0]).toEqual(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength));
        }

        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.crdt.resetCrdtProjectAuthority('Cold paired reopen');
        runtime.helpers.resetModuleStoresToDefault();
        expect(await runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);
        expect(runtime.arrangementStores.trackStore.value?.tracks).toEqual(liveTracks);
    }, 70_000);

    it('refuses an unowned intent and a held outgoing Save whose replacement withdrew authority', async () => {
        const runtime = await createSavedDirectoryProject();
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const { getProjectSnapshotKey } = await import('../../getProjectSnapshotKey');
        const { readNamedProjectJson } = await import('../../../../repositories/project/readNamedProjectJson');
        const { arrangementStore, projectStore } = runtime.projectStores;
        const before = await projectDirectory.read(runtime.directory, runtime.projectId);
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected the open project');
        }
        const recentKey = getProjectSnapshotKey(project.createdAt);
        const namedBefore = await readNamedProjectJson(recentKey);
        expect(typeof namedBefore).toBe('string');
        const revision = runtime.crdt.captureProjectRevision();
        await expect(
            runtime.command.executeAppAction(
                { type: 'saveProject', payload: { intent: 'prepareSnapshot' } },
                { signal: new AbortController().signal }
            )
        ).rejects.toThrow('Project Save preparation requires its owning request');
        expect(runtime.crdt.captureProjectRevision()).toBe(revision);

        await runtime.arrangement.importAudioFile(makeWave(new Float32Array([0.75, 0.125, -0.625, 0])), {
            shouldContinue: () => true,
        });
        projectStore.set({ ...projectStore.value, initialized: false, loading: true });
        flushAutomergeStorageWrites();
        const beforeHeld = runtime.crdt.captureProjectRevision();
        const arrangements = arrangementStore.value;
        let current = true;
        const held = holdNextNativePreparation();
        const saving = runtime.project.saveProject({ outgoingProject: { shouldContinue: () => current } });
        try {
            const arrival = await Promise.race([held.requested.then(() => 'worker'), saving.then(() => 'saved')]);
            expect(arrival).toBe('worker');
            current = false;
        } finally {
            held.release();
        }
        expect(await saving).toBe(false);
        expect(runtime.crdt.captureProjectRevision()).toBe(beforeHeld);
        expect(arrangementStore.value).toBe(arrangements);
        expect((await projectDirectory.read(runtime.directory, runtime.projectId)).snapshot).toBe(before.snapshot);
        expect(await readNamedProjectJson(recentKey)).toBe(namedBefore);
    }, 70_000);

    it('preserves both saved snapshots when native and displayed project identities disagree', async () => {
        const runtime = await createSavedDirectoryProject();
        const { logger } = await import('#/infra/logger/appLogger');
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const { readNamedProjectJson } = await import('../../../../repositories/project/readNamedProjectJson');
        const { getProjectSnapshotKey } = await import('../../getProjectSnapshotKey');
        const { projectStore } = runtime.projectStores;
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected the saved project');
        }
        const recentKey = getProjectSnapshotKey(project.createdAt);
        const previousNamed = await readNamedProjectJson(recentKey);
        expect(typeof previousNamed).toBe('string');
        const previousDirectory = await projectDirectory.read(runtime.directory, runtime.projectId);

        // A pending store write is the only thing that re-projects the document into projectStore here, and
        // the Save's own settle step would flush it. Settling first leaves the store holding the old identity
        // for certain, whether or not an animation frame has already flushed it.
        flushAutomergeStorageWrites();
        type NativeProjectRoot = { projectMeta?: { projectId?: string } };
        const rootId = runtime.crdt.DOC_PREFIX_ROOT;
        const differentProjectId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
        runtime.crdt.mutateCrdtDoc<NativeProjectRoot>({
            id: rootId,
            changeFn: (draft) => {
                if (!draft.projectMeta) {
                    throw new Error('Expected native project metadata');
                }
                draft.projectMeta.projectId = differentProjectId;
            },
        });
        expect(runtime.crdt.getCrdtDoc<NativeProjectRoot>(rootId)?.projectMeta?.projectId).toBe(differentProjectId);
        expect(projectStore.value?.projectId).toBe(runtime.projectId);
        expect(countPendingAutomergeStorageWrites()).toBe(0);
        const witness = runtime.crdt.captureDurableDocumentWitness();
        const warn = vi.spyOn(logger, 'warn');

        await expect(runtime.project.saveProject()).resolves.toBe(false);

        expect(persistenceFailureMessages(warn)).toEqual([
            'Project Save preparation requires matching native metadata',
        ]);
        expect(runtime.crdt.captureDurableDocumentWitness()).toBe(witness);
        expect(await readNamedProjectJson(recentKey)).toBe(previousNamed);
        expect(await projectDirectory.read(runtime.directory, runtime.projectId)).toEqual(previousDirectory);
    }, 70_000);

    it('refuses a Save whose own settle step re-projects a different project identity into the store', async () => {
        const runtime = await createSavedDirectoryProject();
        const { logger } = await import('#/infra/logger/appLogger');
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const { readNamedProjectJson } = await import('../../../../repositories/project/readNamedProjectJson');
        const { getProjectSnapshotKey } = await import('../../getProjectSnapshotKey');
        const { projectStore } = runtime.projectStores;
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected the saved project');
        }
        const recentKey = getProjectSnapshotKey(project.createdAt);
        const previousNamed = await readNamedProjectJson(recentKey);
        expect(typeof previousNamed).toBe('string');
        const previousDirectory = await projectDirectory.read(runtime.directory, runtime.projectId);

        // Only a pending store write makes the Save's settle step flush and re-project the edited native identity
        // into the store after the Save captured the store's identity. Settling first and writing the stored value
        // back unchanged leaves exactly that one write pending, and it commits nothing to the document.
        flushAutomergeStorageWrites();
        projectStore.set(project);
        type NativeProjectRoot = { projectMeta?: { projectId?: string } };
        const rootId = runtime.crdt.DOC_PREFIX_ROOT;
        const differentProjectId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        runtime.crdt.mutateCrdtDoc<NativeProjectRoot>({
            id: rootId,
            changeFn: (draft) => {
                if (!draft.projectMeta) {
                    throw new Error('Expected native project metadata');
                }
                draft.projectMeta.projectId = differentProjectId;
            },
        });
        expect(runtime.crdt.getCrdtDoc<NativeProjectRoot>(rootId)?.projectMeta?.projectId).toBe(differentProjectId);
        expect(projectStore.value?.projectId).toBe(runtime.projectId);
        expect(countPendingAutomergeStorageWrites()).toBe(1);
        const witness = runtime.crdt.captureDurableDocumentWitness();
        const warn = vi.spyOn(logger, 'warn');

        await expect(runtime.project.saveProject()).resolves.toBe(false);

        expect(persistenceFailureMessages(warn)).toEqual(['Project identity changed during Save preparation']);
        expect(runtime.crdt.captureDurableDocumentWitness()).toBe(witness);
        expect(await readNamedProjectJson(recentKey)).toBe(previousNamed);
        expect(await projectDirectory.read(runtime.directory, runtime.projectId)).toEqual(previousDirectory);
    }, 70_000);

    it('initializes a legacy arrangement shell and publishes no Save if its Worker loses authority', async () => {
        const runtime = await createSavedDirectoryProject();
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const { readNamedProjectJson } = await import('../../../../repositories/project/readNamedProjectJson');
        const { getProjectSnapshotKey } = await import('../../getProjectSnapshotKey');
        const { arrangementStore, projectStore } = runtime.projectStores;
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected the saved project');
        }
        const recentKey = getProjectSnapshotKey(project.createdAt);
        const previousNamed = await readNamedProjectJson(recentKey);
        expect(typeof previousNamed).toBe('string');
        const previousDirectory = await projectDirectory.read(runtime.directory, runtime.projectId);
        runtime.crdt.mutateCrdtDoc({
            id: runtime.crdt.DOC_PREFIX_ROOT,
            changeFn: (draft) => {
                delete draft.arrangements;
            },
        });
        runtime.crdt.projectCrdtToStores();
        expect(runtime.crdt.getCrdtDoc(runtime.crdt.DOC_PREFIX_ROOT)?.arrangements).toBeUndefined();
        expect(runtime.arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)).toHaveLength(1);

        let current = true;
        const held = holdNextNativePreparation();
        const saving = runtime.project.saveProject({ outgoingProject: { shouldContinue: () => current } });
        try {
            const arrival = await Promise.race([held.requested.then(() => 'worker'), saving.then(() => 'saved')]);
            expect(arrival).toBe('worker');
            const root = runtime.crdt.getCrdtDoc(runtime.crdt.DOC_PREFIX_ROOT);
            expect(root?.arrangements).toEqual(arrangementStore.value);
            expect(arrangementStore.value?.arrangements[0]?.tracks.tracks).toEqual([]);
            expect(projectStore.value?.dirty).toBe(true);
            current = false;
        } finally {
            held.release();
        }
        expect(await saving).toBe(false);
        expect(projectStore.value?.dirty).toBe(true);
        expect(await readNamedProjectJson(recentKey)).toBe(previousNamed);
        expect((await projectDirectory.read(runtime.directory, runtime.projectId)).snapshot).toBe(
            previousDirectory.snapshot
        );

        expect(await runtime.project.saveProject()).toBe(true);
        const binding = folder.bound.get('last');
        if (!binding) {
            throw new Error('Expected the project directory still to be bound');
        }
        const { prepareProjectDirectoryRead } = await import('../../projectDirectoryRead');
        await expect(prepareProjectDirectoryRead(binding, () => true)).resolves.toHaveProperty(
            'projectId',
            runtime.projectId
        );
        expect(arrangementStore.value?.arrangements[0]?.tracks.tracks.flatMap((track) => track.clips)).toHaveLength(1);
    }, 70_000);

    it.each([false, true])(
        'saves both CLAP peer intents in the folder document with a legacy start %s',
        async (legacy) => {
            const runtime = await createSavedDirectoryProject();
            const [routing, routingActions, { projectDirectory }, { prepareProjectDirectoryRead }] = await Promise.all([
                import('#/modules/Routing/stores'),
                import('#/modules/Routing/useCases'),
                import('../../../../repositories/project/projectDirectory'),
                import('../../projectDirectoryRead'),
            ]);
            const { arrangement, arrangementStores, automerge, command, crdt, project } = runtime;
            const id = crdt.DOC_PREFIX_ROOT;
            const lower = {
                sourceTrackId: 'keys',
                deviceId: 'clap-keys',
                pluginId: 'clap-fixture',
                direction: 'output',
                portId: 42,
                busId: 'return-a',
            } as const;
            const higher = { ...lower, busId: 'return-b' };
            const unrelated = { ...lower, busId: 'return-c', portId: 81 };
            const rawRows = { [lower.busId]: lower, [higher.busId]: higher };
            const raw = { routesByBusId: legacy ? rawRows : { ...rawRows, [unrelated.busId]: unrelated } };
            const savedSelection = legacy ? lower : [lower, unrelated];
            const legacySlots = [
                { routesByBusId: { [lower.busId]: lower } },
                { routesByBusId: { [higher.busId]: higher } },
            ];
            const expectedSlots = legacy ? legacySlots : [raw];
            const source = {
                ...arrangement.createTrack({
                    id: lower.sourceTrackId,
                    name: 'Keys',
                    kind: 'midi',
                    withoutDefaultDevice: true,
                }),
                devices: [
                    {
                        id: lower.deviceId,
                        name: 'CLAP keys',
                        type: 'external-plugin',
                        bypassed: false,
                        parameterValues: {},
                        externalPluginId: lower.pluginId,
                        externalInstanceId: 'runtime-only',
                    } as const,
                ],
            };
            const trackState = arrangementStores.trackStore.value;
            if (!trackState) {
                throw new Error('Expected tracks in the saved project');
            }
            arrangementStores.trackStore.set({
                ...trackState,
                tracks: [
                    ...trackState.tracks,
                    source,
                    arrangement.createTrack({ id: lower.busId, name: 'Return A', kind: 'bus' }),
                    arrangement.createTrack({ id: higher.busId, name: 'Return B', kind: 'bus' }),
                    arrangement.createTrack({ id: unrelated.busId, name: 'Return C', kind: 'bus' }),
                ],
            });
            flushAutomergeStorageWrites();
            if (legacy) {
                crdt.mutateCrdtDoc({
                    id,
                    changeFn: (doc) => {
                        doc.clapAuxReturn = { route: null };
                    },
                });
            } else {
                await command.executeAppAction({
                    type: 'setClapAuxReturn',
                    payload: { route: unrelated, expectedRoute: null },
                });
            }

            function readRoot() {
                const root = crdt.getCrdtDoc(id);
                if (!root) {
                    throw new Error('Expected the CLAP folder test document');
                }
                return root;
            }

            const shared = readRoot();
            async function selectPeer(selection: typeof higher, actor: string) {
                crdt.replaceCrdtDocInLineage({ id, doc: automerge.clone(shared, { actor }) });
                routing.clapAuxReturnStore.hydrate();
                await command.executeAppAction({
                    type: 'setClapAuxReturn',
                    payload: { route: selection, expectedRoute: null },
                });
                expect(routingActions.getClapAuxReturn(selection.busId)).toEqual(selection);
                return readRoot();
            }

            const left = await selectPeer(lower, '11111111111111111111111111111111');
            const right = await selectPeer(higher, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
            for (const resolved of [
                automerge.merge(automerge.clone(left), right),
                automerge.merge(automerge.clone(right), left),
            ]) {
                crdt.replaceCrdtDocInLineage({ id, doc: resolved });
                routing.clapAuxReturnStore.hydrate();
                expect(routing.clapAuxReturnStore.value).toEqual(raw);
                expect(routing.readPersistedClapAuxReturn()).toEqual(savedSelection);
                routingActions.rememberClapAuxReturnWitness(lower, {
                    instanceId: 'runtime-only',
                    layoutWitness: '57',
                    name: 'Fixture output',
                });
                expect(routing.clapAuxReturnWitnessStore.value?.size).toBe(1);

                project.markDirty();
                expect(await project.saveProject()).toBe(true);
                const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
                const flat: unknown = JSON.parse(saved.snapshot);
                if (!isHydratableProjectData(flat)) {
                    throw new Error('Expected the ordinary ProjectData snapshot');
                }
                expect(flat.version).toBe(legacy ? 2 : 3);
                expect(flat.clapAuxReturn).toEqual(savedSelection);
                expect(saved.document).toEqual(new Uint8Array(await crdt.exportSdawFile().arrayBuffer()));
                const binding = folder.bound.get('last');
                if (!binding) {
                    throw new Error('Expected the committed project folder binding');
                }
                await expect(prepareProjectDirectoryRead(binding, () => true)).resolves.toHaveProperty(
                    'projectId',
                    runtime.projectId
                );

                await runtime.audio.clearRuntimeCachedAudioBuffers();
                crdt.resetCrdtProjectAuthority('Cold CLAP return reopen');
                runtime.helpers.resetModuleStoresToDefault();
                expect(readRoot().clapAuxReturn).toBeUndefined();
                expect(await project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);
                const reopened = readRoot();
                const conflicts = automerge.getConflicts(reopened, 'clapAuxReturn');
                const actualSlots = conflicts ? Object.values(conflicts) : [reopened.clapAuxReturn];
                expect(actualSlots).toHaveLength(expectedSlots.length);
                expect(actualSlots).toEqual(expect.arrayContaining(expectedSlots));
                expect(crdt.inspectCurrentAgentProjectRepairState()).toBeNull();
                expect(routing.clapAuxReturnStore.value).toEqual(raw);
                expect(routingActions.getClapAuxReturn(lower.busId)).toEqual(lower);
                expect(routingActions.getClapAuxReturn(higher.busId)).toBeNull();
                expect(routingActions.getClapAuxReturn(unrelated.busId)).toEqual(legacy ? null : unrelated);
                expect(routing.readClapAuxReturnWitness(lower)).toBeUndefined();
                expect(routing.readClapAuxReturnWitness(higher)).toBeUndefined();
                expect(routing.clapAuxReturnWitnessStore.value?.size).toBe(0);
            }
        },
        70_000
    );

    it('saves an authored native document without altering its native author', async () => {
        const runtime = await createSavedDirectoryProject();
        const id = runtime.crdt.DOC_PREFIX_ROOT;
        const root = runtime.crdt.getCrdtDoc(id);
        if (!root) {
            throw new Error('Expected the saved root');
        }
        const authored = runtime.automerge.clone(root, { author: 'aabbcc' });
        runtime.crdt.replaceCrdtDoc({ id, doc: authored });
        await runtime.arrangement.importAudioFile(makeWave(new Float32Array([0.875, 0.375, -0.25, 0])), {
            shouldContinue: () => true,
        });
        const before = runtime.crdt.getCrdtDoc(id);
        if (!before) {
            throw new Error('Expected the authored root');
        }
        expect(runtime.automerge.getAuthor(before)).toBe('aabbcc');

        expect(await runtime.project.saveProject()).toBe(true);
        const after = runtime.crdt.getCrdtDoc(id);
        if (!after) {
            throw new Error('Expected the same document after Save');
        }
        expect(runtime.automerge.getAuthor(after)).toBe('aabbcc');
        const binding = folder.bound.get('last');
        if (!binding) {
            throw new Error('Expected the project directory still to be bound');
        }
        const { prepareProjectDirectoryRead } = await import('../../projectDirectoryRead');
        await expect(prepareProjectDirectoryRead(binding, () => true)).resolves.toHaveProperty(
            'projectId',
            runtime.projectId
        );
    }, 70_000);

    it('writes real document, PCM and original bytes; reopens them after session memory is removed', async () => {
        const [
            audio,
            arrangement,
            project,
            projectStores,
            arrangementStores,
            crdt,
            helpers,
            metadata,
            collaboration,
            collaborationPorts,
        ] = await Promise.all([
            import('#/modules/AudioEngine/useCases'),
            import('#/modules/Arrangement/useCases'),
            Promise.all([
                import('../../durableOwnership/collectDurableOwnedAudioBufferIds'),
                import('../../fileIO/exportProjectFile'),
                import('../../../getDurableProjectOwnerId'),
                import('../../getProjectSnapshotKey'),
                import('../../loadProject'),
                import('../../../recentProjects/loadRecentProject'),
                import('../markDirty'),
                import('../../newProject'),
                import('../saveProject'),
                import('../../projectIdentityTransitionDependencies'),
            ]).then(
                ([
                    { collectDurableOwnedAudioBufferIds },
                    { exportProjectFile },
                    { getDurableProjectOwnerId },
                    { getProjectSnapshotKey },
                    { loadProject },
                    { loadRecentProject },
                    { markDirty },
                    { newProject },
                    { saveProject },
                    { setProjectIdentityTransitionDependencies },
                ]) => ({
                    collectDurableOwnedAudioBufferIds,
                    exportProjectFile,
                    getDurableProjectOwnerId,
                    getProjectSnapshotKey,
                    loadProject,
                    loadRecentProject,
                    markDirty,
                    newProject,
                    saveProject,
                    setProjectIdentityTransitionDependencies,
                })
            ),
            Promise.all([
                import('../../../../stores/arrangementStore'),
                import('../../../../stores/projectStore'),
            ]).then(([arrangementStoreModule, projectStoreModule]) => ({
                ...arrangementStoreModule,
                ...projectStoreModule,
            })),
            import('#/modules/Arrangement/stores'),
            import('#/modules/CrdtDocument/useCases'),
            import('../../helpers/resetModuleStoresToDefault'),
            import('../../../createFreshProjectMetadata'),
            import('#/modules/Collaboration/useCases'),
            import('#/modules/Collaboration/ports'),
        ]);
        projectOriginalMediaPort.configure({
            capture: collaboration.captureProjectOriginalMedia,
            restore: collaboration.restoreProjectOriginalMedia,
            activate: collaboration.activateProjectOriginalMedia,
        });
        const { registerDeviceEnginePorts: registerEngineBeforeContextStub } =
            await import('#/app/registerDeviceEnginePorts');
        registerEngineBeforeContextStub();
        Object.assign(audio.readAudioEngine().context, {
            createBuffer: (_channels: number, length: number) => makePcm(new Float32Array(length)),
            decodeAudioData: async (bytes: ArrayBuffer) => {
                const view = new DataView(bytes);
                const count = view.getUint32(40, true) / 2;
                const samples = new Float32Array(count);
                for (const [index] of samples.entries()) {
                    samples[index] = view.getInt16(44 + index * 2, true) / 0x7fff;
                }
                return makePcm(samples);
            },
        });
        arrangement.setArrangementEventBus({ emit: vi.fn(() => Promise.resolve()) });
        registerHandlerMap(arrangement.getArrangementHandlers());
        const { getWorkspaceHandlers } = await import('#/modules/WorkspaceShell/useCases');
        registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
        crdt.registerCrdtStorageRuntime();
        const { registerProjectSlotProjections } = await import('#/app/registerProjectSlotProjections');
        registerProjectSlotProjections();
        const { registerProjectLifecycle } = await import('#/app/registerProjectLifecycle');
        registerProjectLifecycle();
        const { registerDeviceEnginePorts } = await import('#/app/registerDeviceEnginePorts');
        registerDeviceEnginePorts();
        const { registerSupportingServicePorts } = await import('#/app/registerSupportingServicePorts');
        registerSupportingServicePorts();
        collaborationPorts.configureCollaborationAssetOwner({ captureOwnerId: project.getDurableProjectOwnerId });
        audio.configureDurableAudioBufferOwnership(project.collectDurableOwnedAudioBufferIds);
        project.setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        crdt.resetCrdtProjectAuthority('Folder');
        helpers.resetModuleStoresToDefault();
        const createdAt = 1_700_000_000_000;
        projectStores.projectStore.set({
            ...metadata.createFreshProjectMetadata({ name: 'Folder', loading: false, initialized: true }),
            createdAt,
            updatedAt: createdAt,
            dirty: true,
        });
        const original = makeWave(new Float32Array([0, 0.5, -0.5, 0]));
        await arrangement.importAudioFile(original, { shouldContinue: () => true });
        const clip = arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)[0];
        await arrangement.importAudioFile(original, { shouldContinue: () => true });
        const secondClip = arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)[1];
        expect(clip?.assetHash).toMatch(/^sha256:/);
        if (!clip?.assetHash) {
            throw new Error('Expected an imported original hash');
        }
        const residentTransfer = collaboration.getAssetTransfer();
        expect(await residentTransfer?.releaseDurableAsset(clip.assetHash)).toMatchObject({ status: 'released' });
        expect(residentTransfer?.getAsset(clip.assetHash)).toBeInstanceOf(Blob);
        expect(await project.saveProject({ requestFolderSelection: true })).toBe(true);
        const projectId = projectStores.projectStore.value?.projectId;
        if (!projectId || !folder.root || !clip?.assetHash || !clip.audioBufferId || !secondClip?.audioBufferId) {
            throw new Error('Expected a saved media-bearing project');
        }
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const directory = await (await folder.root.getDirectoryHandle('projects')).getDirectoryHandle(projectId);
        const committed = await projectDirectory.read(directory, projectId);
        expect(committed.media.has(clip.assetHash)).toBe(true);
        expect(committed.pcm.has(clip.audioBufferId)).toBe(true);
        expect(committed.pcm.has(secondClip.audioBufferId)).toBe(true);
        expect(secondClip.audioBufferId).not.toBe(clip.audioBufferId);
        expect(committed.document.byteLength).toBeGreaterThan(0);
        expect(Array.from(committed.document)).toEqual(
            Array.from(new Uint8Array(await crdt.exportSdawFile().arrayBuffer()))
        );
        const mediaDirectory = await directory.getDirectoryHandle('media');
        const mediaName = committed.manifest.media[0]?.path.slice('media/'.length);
        if (!mediaName) {
            throw new Error('Expected the original to be named in the manifest');
        }
        const originalBytes = mediaDirectory.files.get(mediaName);
        if (!originalBytes) {
            throw new Error('Expected the original bytes in the project folder');
        }
        const automerge = await import('@automerge/automerge');
        const savedRoot = crdt.getCrdtDoc(crdt.DOC_PREFIX_ROOT);
        if (!savedRoot) {
            throw new Error('Expected saved Automerge authority');
        }
        const savedChanges = automerge.getAllChanges(savedRoot).map((bytes) => Array.from(bytes));

        const originalMedia = new Map<string, Blob>(
            Array.from(committed.media, ([hash, bytes]): [string, Blob] => [hash, new Blob([Uint8Array.from(bytes)])])
        );
        const pcm = new Map<string, AudioBuffer>();
        for (const bufferId of committed.pcm.keys()) {
            const savedPcm = audio.getCachedAudioBuffer({ bufferId });
            if (!savedPcm) {
                throw new Error('Expected the saved PCM buffer');
            }
            pcm.set(bufferId, savedPcm);
        }
        type MediaClip = { id: string; audioBufferId?: string; assetHash?: string };
        type MediaTrack = {
            id: string;
            clips: MediaClip[];
            alternatives: Array<{ clips: MediaClip[] }>;
            freezeState: { frozenBufferId?: string };
        };
        type MediaRoot = {
            tracks: { tracks: MediaTrack[] };
            arrangements: { arrangements: Array<{ tracks: { tracks: MediaTrack[] } }> };
        };
        const savedTrack = (automerge.toJS(savedRoot) as MediaRoot).tracks.tracks[0]!;
        const changes: Array<(root: MediaRoot) => void> = [
            (root) => {
                root.tracks.tracks[0]!.clips[0]!.audioBufferId = 'unmanifested-audio-buffer';
            },
            (root) => {
                root.tracks.tracks[0]!.clips[0]!.audioBufferId = secondClip.audioBufferId;
            },
            (root) => {
                root.tracks.tracks[0]!.clips[0]!.assetHash = `sha256:${'0'.repeat(64)}`;
            },
            (root) => {
                root.tracks.tracks[0]!.alternatives[0]!.clips.push({
                    ...structuredClone(clip),
                    id: 'unmanifested-alternative',
                });
            },
            (root) => {
                root.tracks.tracks[0]!.freezeState.frozenBufferId = secondClip.audioBufferId;
            },
            (root) => {
                root.arrangements.arrangements[0]!.tracks.tracks.push({
                    ...savedTrack,
                    id: 'unmanifested-dormant-track',
                });
            },
        ];
        const alteredDocuments: Uint8Array[] = [];
        try {
            for (const changeRoot of changes) {
                const alteredRoot = automerge.change(automerge.clone(savedRoot as MediaRoot), changeRoot);
                crdt.replaceCrdtDoc({ id: crdt.DOC_PREFIX_ROOT, doc: alteredRoot });
                alteredDocuments.push(new Uint8Array(await crdt.exportSdawFile().arrayBuffer()));
            }
        } finally {
            crdt.replaceCrdtDoc({ id: crdt.DOC_PREFIX_ROOT, doc: savedRoot });
        }
        const writeAlteredDocument = async (document: Uint8Array): Promise<void> => {
            await projectDirectory.write({
                directory,
                projectId,
                document,
                snapshot: committed.snapshot,
                media: originalMedia,
                unavailableOriginals: committed.manifest.unavailableOriginals,
                pcm,
                isCurrent: () => true,
            });
        };

        const archiveChunks: BlobPart[] = [];
        Object.defineProperty(window, 'showSaveFilePicker', {
            configurable: true,
            value: async () => ({
                createWritable: async () => ({
                    write: async (value: BlobPart) => {
                        archiveChunks.push(value);
                    },
                    close: async () => undefined,
                    abort: async () => undefined,
                }),
            }),
        });
        await project.exportProjectFile();
        if (archiveChunks.length === 0) {
            throw new Error('Expected an archive to be exported');
        }
        const archiveBlob = new Blob(archiveChunks, { type: 'application/octet-stream' });
        const { readPortableBundleBlob } = await import('../../../../__tests__/portableBundleTestHelper');
        const bundle = await readPortableBundleBlob(archiveBlob);
        const originalAsset = bundle.manifest.originalMedia.find((item) => item.assetHash === clip.assetHash);
        expect(originalAsset).toBeDefined();
        const archivedOriginal = await bundle.zip.readEntryBytes(originalAsset!.path);
        expect(Array.from(archivedOriginal)).toEqual(Array.from(originalBytes));

        // Save re-retains the original from the resident Blob. Drop that durable owner record before
        // the session reset so the cold reopen below can only rebuild it from the folder's media file.
        const coldTransfer = collaboration.getAssetTransfer();
        if (!coldTransfer) {
            throw new Error('Expected the pre-reset project asset runtime');
        }
        expect(await coldTransfer.releaseDurableAsset(clip.assetHash)).toMatchObject({ status: 'released' });
        await expect(coldTransfer.reopenDurableAsset(clip.assetHash)).resolves.toMatchObject({
            status: 'failed',
            reason: expect.stringMatching(/^(asset-not-owned|missing-asset)$/),
        });

        await audio.clearRuntimeCachedAudioBuffers();
        crdt.resetCrdtProjectAuthority('Blank');
        helpers.resetModuleStoresToDefault();
        projectStores.projectStore.set({
            ...metadata.createFreshProjectMetadata({ name: 'Blank', loading: false, initialized: true }),
            createdAt: createdAt + 1,
            updatedAt: createdAt + 1,
            dirty: false,
        });
        await arrangement.importAudioFile(makeWave(new Float32Array([0.25, -0.25, 0, 0])), {
            shouldContinue: () => true,
        });
        crdt.recordActionHistoryEntry({
            id: 'outgoing-undo',
            label: 'Outgoing edit',
            actionKind: 'test-edit',
            source: 'manual',
            timestamp: Date.now(),
            reverted: false,
        });
        const currentProject = projectStores.projectStore.value;
        if (!currentProject) {
            throw new Error('Expected projectStore state to be initialized');
        }
        projectStores.projectStore.set({ ...currentProject, dirty: false });
        const blankProjectId = projectStores.projectStore.value?.projectId;
        const blankRootIdentity = crdt.captureProjectRootIdentity();
        const { actionHistoryStore } = await import('#/modules/CrdtDocument/stores');
        const blankUndo = structuredClone(actionHistoryStore.value);
        const blankTracks = structuredClone(arrangementStores.trackStore.value?.tracks);
        const blankClip = blankTracks?.flatMap((track) => track.clips)[0];
        if (!blankClip?.audioBufferId) {
            throw new Error('Expected the outgoing audio clip');
        }
        const outgoingBufferId = blankClip.audioBufferId;
        const blankAudio = audio.getCachedAudioBuffer({ bufferId: outgoingBufferId });
        expect(blankAudio).toBeTruthy();
        expect(blankUndo?.entries.length).toBeGreaterThan(0);
        const expectMismatchRejected = async (document: Uint8Array): Promise<void> => {
            await writeAlteredDocument(document);
            expect(await project.loadRecentProject(project.getProjectSnapshotKey(createdAt))).toBe('failed');
            expect(projectStores.projectStore.value?.projectId).toBe(blankProjectId);
            expect(arrangementStores.trackStore.value?.tracks).toEqual(blankTracks);
            expect(crdt.captureProjectRootIdentity()).toBe(blankRootIdentity);
            expect(actionHistoryStore.value).toEqual(blankUndo);
            expect(audio.getCachedAudioBuffer({ bufferId: outgoingBufferId })).toBe(blankAudio);
        };
        for (const document of alteredDocuments) {
            await expectMismatchRejected(document);
        }
        await projectDirectory.write({
            directory,
            projectId,
            document: committed.document,
            snapshot: committed.snapshot,
            media: originalMedia,
            unavailableOriginals: committed.manifest.unavailableOriginals,
            pcm,
            isCurrent: () => true,
        });
        mediaDirectory.files.set(mediaName, new Uint8Array([1, 2, 3]));
        expect(await project.loadRecentProject(project.getProjectSnapshotKey(createdAt))).toBe('failed');
        expect(projectStores.projectStore.value?.projectId).toBe(blankProjectId);
        expect(arrangementStores.trackStore.value?.tracks).toEqual(blankTracks);
        // The load reactivates every restored original and throws if one is not owned, so no peer
        // or library lookup can stand in for the folder bytes the emptied store no longer holds.
        // The transfer's peer-facing entry points are reached through the public asset runtime, so
        // watch its prototype rather than importing the module-private transport.
        const transferBeforeReopen = collaboration.getAssetTransfer();
        if (!transferBeforeReopen) {
            throw new Error('Expected the project asset runtime before the cold reopen');
        }
        type PeerFacingTransferEntryPoints = {
            requestAsset: (hash: string) => void;
            handleMessage: (peerId: string, message: unknown) => Promise<void>;
        };
        const transferPrototype = Object.getPrototypeOf(transferBeforeReopen) as PeerFacingTransferEntryPoints;
        const requestAsset = vi.spyOn(transferPrototype, 'requestAsset');
        const handleMessage = vi.spyOn(transferPrototype, 'handleMessage');
        try {
            mediaDirectory.files.set(mediaName, originalBytes);
            expect(await project.loadRecentProject(project.getProjectSnapshotKey(createdAt))).toBe('committed');
            expect(requestAsset).not.toHaveBeenCalled();
            expect(handleMessage).not.toHaveBeenCalled();
        } finally {
            requestAsset.mockRestore();
            handleMessage.mockRestore();
        }
        const reopenedRoot = crdt.getCrdtDoc(crdt.DOC_PREFIX_ROOT);
        if (!reopenedRoot) {
            throw new Error('Expected reopened Automerge authority');
        }
        const reopenedChanges = automerge.getAllChanges(reopenedRoot).map((bytes) => Array.from(bytes));
        for (const change of savedChanges) {
            expect(reopenedChanges).toContainEqual(change);
        }
        const reopened = arrangementStores.trackStore.value?.tracks.flatMap((track) => track.clips)[0];
        expect(reopened?.audioBufferId).toBe(clip.audioBufferId);
        expect(audio.getCachedAudioBuffer({ bufferId: clip.audioBufferId })?.getChannelData(0)[1]).toBeCloseTo(0.5, 3);
        const reopenedAsset = await collaboration.getAssetTransfer()?.reopenDurableAsset(clip.assetHash);
        if (reopenedAsset?.status !== 'opened') {
            throw new Error('Expected the folder original to be durable after the cold reopen');
        }
        expect(Array.from(new Uint8Array(await reopenedAsset.blob.arrayBuffer()))).toEqual(Array.from(originalBytes));

        await audio.clearRuntimeCachedAudioBuffers();
        crdt.resetCrdtProjectAuthority('Boot blank');
        helpers.resetModuleStoresToDefault();
        projectStores.projectStore.set({
            ...metadata.createFreshProjectMetadata({ name: 'Boot blank', loading: false, initialized: true }),
            createdAt: createdAt + 2,
            updatedAt: createdAt + 2,
            dirty: false,
        });
        // A real boot starts in a fresh JS realm; the supplied transaction avoids
        // this test realm's intentional "boot loses to an earlier user choice" guard.
        const { runProjectLoadTransaction } = await import('../../helpers/runProjectLoadTransaction');
        expect(await project.loadProject({ transaction: runProjectLoadTransaction() })).toBe(true);
        expect(projectStores.projectStore.value?.projectId).toBe(projectId);

        await audio.clearRuntimeCachedAudioBuffers();
        crdt.resetCrdtProjectAuthority('Picker blank');
        helpers.resetModuleStoresToDefault();
        projectStores.projectStore.set({
            ...metadata.createFreshProjectMetadata({ name: 'Picker blank', loading: false, initialized: true }),
            createdAt: createdAt + 3,
            updatedAt: createdAt + 3,
            dirty: false,
        });
        folder.root = directory;
        const { openProjectDirectoryFromPicker } = await import('../../openProjectDirectoryFromPicker');
        expect(await openProjectDirectoryFromPicker()).toBe(true);
        expect(projectStores.projectStore.value?.projectId).toBe(projectId);

        await audio.clearRuntimeCachedAudioBuffers();
        crdt.resetCrdtProjectAuthority('Bookmark blank');
        helpers.resetModuleStoresToDefault();
        projectStores.projectStore.set({
            ...metadata.createFreshProjectMetadata({ name: 'Bookmark blank', loading: false, initialized: true }),
            createdAt: createdAt + 4,
            updatedAt: createdAt + 4,
            dirty: false,
        });
        folder.bindFail = true;
        expect(await openProjectDirectoryFromPicker()).toBe(true);
        expect(projectStores.projectStore.value?.projectId).toBe(projectId);
        folder.bindFail = false;

        folder.permission = false;
        const reopenedProject = projectStores.projectStore.value;
        if (!reopenedProject) {
            throw new Error('Expected projectStore state to be initialized');
        }
        projectStores.projectStore.set({ ...reopenedProject, dirty: true });
        expect(await project.saveProject({ requestFolderSelection: true })).toBe(false);
        expect(projectStores.projectStore.value?.dirty).toBe(true);
    }, 70_000);

    it.each(['binding', 'read', 'clear-runtime', 'unload', 'persist'] as const)(
        'withdraws a directory load held at %s without advancing the held state or blocking its successor',
        async (boundary) => {
            const runtime = await createSavedDirectoryProject();
            const outgoingBufferId = await createOutgoingDirectoryProject(runtime);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const hold = async () => {
                entered.resolve();
                await release.promise;
            };
            const compact = vi.spyOn(runtime.crdt, 'compactProject');
            const isExplicitFolderBoundary =
                boundary === 'unload' || boundary === 'clear-runtime' || boundary === 'persist';
            let binding: ReturnType<typeof folder.bound.get>;
            let directory;
            if (isExplicitFolderBoundary) {
                binding = folder.bound.get('last');
                if (!binding) {
                    throw new Error('Expected a real saved directory binding');
                }
                const { prepareProjectDirectoryRead } = await import('../../projectDirectoryRead');
                directory = await prepareProjectDirectoryRead(binding, () => true);
            }
            if (boundary === 'binding') {
                folder.beforeBindingRead = hold;
            } else if (boundary === 'read') {
                runtime.directory.beforeRead = async (name) => {
                    if (name === 'manifest.json') {
                        await hold();
                    }
                };
            } else if (boundary === 'clear-runtime') {
                const clearRuntime = runtime.audio.clearRuntimeCachedAudioBuffers;
                vi.spyOn(runtime.audio, 'clearRuntimeCachedAudioBuffers').mockImplementationOnce(async (input) => {
                    await clearRuntime(input);
                    await hold();
                });
            } else if (boundary === 'unload') {
                const unload = runtime.plugins.unloadPluginsBeforeProjectSwitch;
                vi.spyOn(runtime.plugins, 'unloadPluginsBeforeProjectSwitch').mockImplementationOnce(async () => {
                    await unload();
                    await hold();
                });
            } else {
                const importBuffers = runtime.audio.importCachedAudioBuffers;
                vi.spyOn(runtime.audio, 'importCachedAudioBuffers').mockImplementationOnce(async (input) => {
                    const candidate = await importBuffers(input);
                    if (!candidate) {
                        throw new Error('Expected a real directory audio candidate');
                    }
                    return {
                        ...candidate,
                        persist: async () => {
                            const persisted = await candidate.persist();
                            expect(persisted).toBe(true);
                            await hold();
                            return persisted;
                        },
                    };
                });
            }
            let live = true;
            runtime.leave.mockClear();
            const loading = runtime.project.loadProject({
                transaction: runtime.runProjectLoadTransaction(),
                directory,
                explicit: isExplicitFolderBoundary,
                shouldContinue: () => boundary === 'unload' || live,
                shouldProceed: () => boundary !== 'unload' || live,
            });
            try {
                await Promise.race([
                    entered.promise,
                    loading.then(() => {
                        throw new Error(`Directory load settled before the held ${boundary} boundary`);
                    }),
                ]);
                const held = captureDirectoryLoadBoundary(runtime, outgoingBufferId);
                live = false;
                release.resolve();
                const outcome = await loading.then(
                    (loaded) => ({ loaded }),
                    (error: unknown) => ({ error })
                );
                const withdrawn = captureDirectoryLoadBoundary(runtime, outgoingBufferId);
                expect(withdrawn).toEqual(held);
                expect(withdrawn.savedAudio).toBe(held.savedAudio);
                expect(withdrawn.outgoingAudio).toBe(held.outgoingAudio);
                expect(compact).not.toHaveBeenCalled();
                if (boundary === 'binding' || boundary === 'read') {
                    expect(runtime.leave).not.toHaveBeenCalled();
                }
                expect(outcome).toEqual({ loaded: false });
            } finally {
                release.resolve();
                folder.beforeBindingRead = null;
                runtime.directory.beforeRead = undefined;
                vi.restoreAllMocks();
            }
            let successorOptions: Parameters<typeof runtime.project.loadProject>[0];
            if (boundary === 'clear-runtime' || boundary === 'persist') {
                if (!binding) {
                    throw new Error('Expected a real saved directory binding');
                }
                const { prepareProjectDirectoryRead } = await import('../../projectDirectoryRead');
                const successorDirectory = await prepareProjectDirectoryRead(binding, () => true);
                successorOptions = {
                    transaction: runtime.runProjectLoadTransaction(),
                    directory: successorDirectory,
                    explicit: true,
                };
            } else {
                successorOptions = { transaction: runtime.runProjectLoadTransaction() };
            }
            await expect(runtime.project.loadProject(successorOptions)).resolves.toBe(true);
            expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
            expect(
                runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! })?.getChannelData(0)[1]
            ).toBeCloseTo(0.5, 3);
        },
        70_000
    );

    it('surfaces a corrupt current directory read and still admits a repaired current successor', async () => {
        const runtime = await createSavedDirectoryProject();
        const outgoingBufferId = await createOutgoingDirectoryProject(runtime);
        const held = captureDirectoryLoadBoundary(runtime, outgoingBufferId);
        const manifest = runtime.directory.files.get('manifest.json');
        if (!manifest) {
            throw new Error('Expected a real committed manifest');
        }
        runtime.directory.files.set('manifest.json', new TextEncoder().encode('{broken'));
        await expect(
            runtime.project.loadProject({
                transaction: runtime.runProjectLoadTransaction(),
                shouldContinue: () => true,
            })
        ).resolves.toBe(false);
        expect(runtime.projectStores.projectLoadFailureStore.value?.startupFolder?.reason).toBe('folder-damaged');
        expect(captureDirectoryLoadBoundary(runtime, outgoingBufferId)).toEqual(held);
        runtime.directory.files.set('manifest.json', manifest);
        await expect(runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).resolves.toBe(
            true
        );
        expect(runtime.projectStores.projectLoadFailureStore.value).toBeNull();
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
    }, 70_000);

    it('surfaces a current PCM durability refusal without compacting and admits a current successor', async () => {
        const runtime = await createSavedDirectoryProject();
        await createOutgoingDirectoryProject(runtime);
        const binding = folder.bound.get('last');
        if (!binding) {
            throw new Error('Expected a real saved directory binding');
        }
        const { prepareProjectDirectoryRead } = await import('../../projectDirectoryRead');
        const directory = await prepareProjectDirectoryRead(binding, () => true);
        const importBuffers = runtime.audio.importCachedAudioBuffers;
        vi.spyOn(runtime.audio, 'importCachedAudioBuffers').mockImplementationOnce(async (input) => {
            const candidate = await importBuffers(input);
            if (!candidate) {
                throw new Error('Expected a real directory audio candidate');
            }
            return { ...candidate, persist: () => Promise.resolve(false) };
        });
        const compact = vi.spyOn(runtime.crdt, 'compactProject');
        await expect(
            runtime.project.loadProject({
                transaction: runtime.runProjectLoadTransaction(),
                directory,
                explicit: true,
                shouldContinue: () => true,
            })
        ).rejects.toThrow('Project directory PCM could not be persisted');
        expect(compact).not.toHaveBeenCalled();
        vi.restoreAllMocks();
        const successorDirectory = await prepareProjectDirectoryRead(binding, () => true);
        await expect(
            runtime.project.loadProject({
                transaction: runtime.runProjectLoadTransaction(),
                directory: successorDirectory,
                explicit: true,
            })
        ).resolves.toBe(true);
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
    }, 70_000);

    it('roundtrips distinct frozen PCM and its raw reference through a directory cold reopen', async () => {
        const runtime = await createSavedDirectoryProject();
        const ordinarySamples = Array.from(
            runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! })!.getChannelData(0)
        );
        const frozenSamples = new Float32Array([0.125, -0.25, 0.75, -0.625]);
        const freezeId = 'freeze-directory-distinct';
        vi.spyOn(runtime.audio, 'renderTrackSubgraphOffline').mockResolvedValueOnce(makePcm(frozenSamples));
        expect(await runtime.arrangement.freezeTrack(runtime.clip.trackId, freezeId)).toBe(true);
        expect(freezeId).not.toBe(runtime.clip.audioBufferId);
        const readFrozenTrack = () =>
            runtime.arrangementStores.trackStore.value?.tracks.find((track) => track.id === runtime.clip.trackId);
        expect(readFrozenTrack()?.freezeState).toMatchObject({ status: 'frozen', frozenBufferId: freezeId });
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(saved.pcm.has(runtime.clip.audioBufferId!)).toBe(true);
        expect(saved.pcm.has(freezeId)).toBe(true);
        const readRawFrozenReference = () => {
            const raw = runtime.crdt.getCrdtDoc<{
                tracks: { tracks: Array<{ id: string; freezeState: { frozenBufferId?: string } }> };
            }>(runtime.crdt.DOC_PREFIX_ROOT);
            if (!raw) {
                throw new Error('Expected the actual raw project root');
            }
            return runtime.automerge.toJS(raw).tracks.tracks.find((track) => track.id === runtime.clip.trackId)
                ?.freezeState.frozenBufferId;
        };
        expect(readRawFrozenReference()).toBe(freezeId);
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        expect(runtime.audio.getCachedAudioBuffer({ bufferId: freezeId })).toBeNull();
        runtime.crdt.resetCrdtProjectAuthority('Cold boot');
        runtime.helpers.resetModuleStoresToDefault();
        await expect(runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).resolves.toBe(
            true
        );
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
        expect(readFrozenTrack()?.freezeState).toMatchObject({ status: 'frozen', frozenBufferId: freezeId });
        expect(readRawFrozenReference()).toBe(freezeId);
        expect(Array.from(runtime.audio.getCachedAudioBuffer({ bufferId: freezeId })!.getChannelData(0))).toEqual(
            Array.from(frozenSamples)
        );
        expect(
            Array.from(runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! })!.getChannelData(0))
        ).toEqual(ordinarySamples);
        const { audioBufferCache } = await import('#/modules/AudioEngine/stores');
        const exported = await audioBufferCache.exportBuffers([freezeId]);
        expect(exported[freezeId]?.freezeProjectId).toBe(runtime.projectStores.projectStore.value?.createdAt);
    }, 70_000);

    it('restores saved CLAP detector intent and its history when the plug-in is absent', async () => {
        const runtime = await createSavedDirectoryProject();
        const { createStereoPanner, createAnalyser, createChannelSplitter } = createMockAudioContext();
        Object.assign(runtime.audio.readAudioEngine().context, {
            createStereoPanner,
            createAnalyser,
            createChannelSplitter,
        });
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends AudioWorkletNode {
                constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                    super(context, name, options);
                    Object.assign(this.port, { close: vi.fn() });
                }
            }
        );
        const targetTrackId = 'detector-programme';
        const targetDeviceId = 'detector-device';
        const pluginId = 'harness-fx-clap';
        const descriptorId = 'com.sourdaw.harness-fx.detector';
        await runtime.command.executeAppAction({
            type: 'addTrack',
            payload: { id: targetTrackId, kind: 'audio', name: 'Detector programme' },
        });
        await runtime.command.executeAppAction({
            type: 'restoreDevice',
            payload: {
                trackId: targetTrackId,
                deviceIndex: 0,
                deviceSnapshot: {
                    id: targetDeviceId,
                    type: 'external-plugin',
                    name: 'HarnessFx',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: pluginId,
                },
            },
        });
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const older = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(JSON.parse(older.snapshot)).not.toHaveProperty('clapDetectorRoute');

        const stock = {
            id: 'stock-sidechain',
            sourceTrackId: runtime.clip.trackId,
            targetTrackId: 'stock-programme',
            targetDeviceId: 'stock-compressor',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader' as const,
        };
        await runtime.command.executeAppAction({
            type: 'addTrack',
            payload: { id: stock.targetTrackId, kind: 'audio', name: 'Stock programme' },
        });
        await runtime.command.executeAppAction({
            type: 'restoreDevice',
            payload: {
                trackId: stock.targetTrackId,
                deviceIndex: 0,
                deviceSnapshot: {
                    id: stock.targetDeviceId,
                    type: 'builtin-sidechain-compressor',
                    name: 'Stock compressor',
                    bypassed: true,
                    parameterValues: {},
                },
            },
        });
        await runtime.command.executeAppAction({
            type: 'addSidechainRoute',
            payload: {
                routeId: stock.id,
                sourceTrackId: stock.sourceTrackId,
                targetTrackId: stock.targetTrackId,
                targetDeviceId: stock.targetDeviceId,
            },
        });
        const route = {
            id: 'detector-key',
            sourceTrackId: runtime.clip.trackId,
            targetTrackId,
            targetDeviceId,
            clapDetector: { pluginId, descriptorId, sourceChannel: 'right' as const, portId: 47 },
        };
        await runtime.command.executeAppAction({
            type: 'addSidechainRoute',
            payload: {
                routeId: route.id,
                sourceTrackId: route.sourceTrackId,
                targetTrackId,
                targetDeviceId,
                clapDetector: route.clapDetector,
            },
        });
        const readRoute = () => {
            const raw = runtime.crdt.getCrdtDoc<{ sidechainRoutes?: { clapDetectorRoute?: unknown } }>(
                runtime.crdt.DOC_PREFIX_ROOT
            );
            if (!raw) {
                throw new Error('Expected the actual raw project root');
            }
            return runtime.automerge.toJS(raw).sidechainRoutes?.clapDetectorRoute;
        };
        expect(readRoute()).toEqual(route);
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({ label: 'Add CLAP detector route' });
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toBeUndefined();
        await runtime.command.redo();
        expect(readRoute()).toEqual(route);
        expect(await runtime.project.saveProject()).toBe(true);
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(JSON.parse(saved.snapshot)).toMatchObject({ clapDetectorRoute: route, sidechainRoutes: [stock] });
        runtime.command.stampSessionUndoWitness();
        expect(sessionStorage.getItem('sourdaw-undo-session')).toBeTruthy();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps);
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({ label: 'Add CLAP detector route' });
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.crdt.resetCrdtProjectAuthority('Boot');
        runtime.helpers.resetModuleStoresToDefault();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps, { deferSessionRestore: true });
        expect(await runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
        const { sidechainStore } = await import('#/modules/Routing/stores');
        expect(sidechainStore.value).toEqual({ routes: [stock], clapDetectorRoute: route });
        expect(readRoute()).toEqual(route);
        await expect(
            runtime.command.executeAppAction({
                type: 'setTrackOutput',
                payload: { trackId: targetTrackId, outputId: route.sourceTrackId },
            })
        ).rejects.toMatchObject({ name: 'AppActionConflictError' });
        expect(
            runtime.arrangementStores.trackStore.value?.tracks.find(({ id }) => id === targetTrackId)?.outputId
        ).not.toBe(route.sourceTrackId);
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value?.routes).toEqual([stock]);
        await runtime.command.redo();
        expect(sidechainStore.value).toEqual({ routes: [stock], clapDetectorRoute: route });
        expect(readRoute()).toEqual(route);

        const removal = {
            routeId: route.id,
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            targetDeviceId: route.targetDeviceId,
            clapDetector: route.clapDetector,
        };
        await runtime.command.executeAppAction({
            type: 'removeSidechainRoute',
            payload: removal,
        });
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value).toEqual({ routes: [stock] });
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({
            label: 'Remove CLAP detector route',
            action: { type: 'removeSidechainRoute', payload: removal },
            inverseAction: { type: 'addSidechainRoute', payload: removal },
        });
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toEqual(route);
        expect(sidechainStore.value).toEqual({ routes: [stock], clapDetectorRoute: route });
        await runtime.command.redo();
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value).toEqual({ routes: [stock] });
    }, 70_000);

    it('restores a saved VST3 detector route on directory reopen and keeps Undo and Redo valid', async () => {
        const runtime = await createSavedDirectoryProject();
        const { createStereoPanner, createAnalyser, createChannelSplitter } = createMockAudioContext();
        Object.assign(runtime.audio.readAudioEngine().context, {
            createStereoPanner,
            createAnalyser,
            createChannelSplitter,
        });
        vi.stubGlobal(
            'AudioWorkletNode',
            class extends AudioWorkletNode {
                constructor(context: BaseAudioContext, name: string, options?: AudioWorkletNodeOptions) {
                    super(context, name, options);
                    Object.assign(this.port, { close: vi.fn() });
                }
            }
        );
        const targetTrackId = 'vst3-detector-programme';
        const targetDeviceId = 'vst3-detector-device';
        const pluginId = 'harness-fx-vst3';
        const descriptorId = '5D0AF0E54A7C4F1B9C3E2B617E0DF4B5';
        await runtime.command.executeAppAction({
            type: 'addTrack',
            payload: { id: targetTrackId, kind: 'audio', name: 'VST3 detector programme' },
        });
        await runtime.command.executeAppAction({
            type: 'restoreDevice',
            payload: {
                trackId: targetTrackId,
                deviceIndex: 0,
                deviceSnapshot: {
                    id: targetDeviceId,
                    type: 'external-plugin',
                    name: 'HarnessFx VST3',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: pluginId,
                },
            },
        });
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const older = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(JSON.parse(older.snapshot)).not.toHaveProperty('vst3DetectorRoute');

        const stock = {
            id: 'stock-sidechain-vst3',
            sourceTrackId: runtime.clip.trackId,
            targetTrackId: 'stock-programme-vst3',
            targetDeviceId: 'stock-compressor-vst3',
            targetParameterId: 'threshold',
            gain: 1,
            tap: 'pre-fader' as const,
        };
        await runtime.command.executeAppAction({
            type: 'addTrack',
            payload: { id: stock.targetTrackId, kind: 'audio', name: 'Stock programme' },
        });
        await runtime.command.executeAppAction({
            type: 'restoreDevice',
            payload: {
                trackId: stock.targetTrackId,
                deviceIndex: 0,
                deviceSnapshot: {
                    id: stock.targetDeviceId,
                    type: 'builtin-sidechain-compressor',
                    name: 'Stock compressor',
                    bypassed: true,
                    parameterValues: {},
                },
            },
        });
        await runtime.command.executeAppAction({
            type: 'addSidechainRoute',
            payload: {
                routeId: stock.id,
                sourceTrackId: stock.sourceTrackId,
                targetTrackId: stock.targetTrackId,
                targetDeviceId: stock.targetDeviceId,
            },
        });
        const route = {
            id: 'vst3-detector-key',
            sourceTrackId: runtime.clip.trackId,
            targetTrackId,
            targetDeviceId,
            vst3Detector: { pluginId, descriptorId, sourceChannel: 'right' as const, portName: 'Key B' },
        };
        await runtime.command.executeAppAction({
            type: 'addSidechainRoute',
            payload: {
                routeId: route.id,
                sourceTrackId: route.sourceTrackId,
                targetTrackId,
                targetDeviceId,
                vst3Detector: route.vst3Detector,
            },
        });
        const readRoute = () => {
            const raw = runtime.crdt.getCrdtDoc<{ sidechainRoutes?: { vst3DetectorRoute?: unknown } }>(
                runtime.crdt.DOC_PREFIX_ROOT
            );
            if (!raw) {
                throw new Error('Expected the actual raw project root');
            }
            return runtime.automerge.toJS(raw).sidechainRoutes?.vst3DetectorRoute;
        };
        expect(readRoute()).toEqual(route);
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({ label: 'Add VST3 detector route' });
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toBeUndefined();
        await runtime.command.redo();
        expect(readRoute()).toEqual(route);
        expect(await runtime.project.saveProject()).toBe(true);
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        expect(JSON.parse(saved.snapshot)).toMatchObject({ vst3DetectorRoute: route, sidechainRoutes: [stock] });
        runtime.command.stampSessionUndoWitness();
        expect(sessionStorage.getItem('sourdaw-undo-session')).toBeTruthy();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps);
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({ label: 'Add VST3 detector route' });
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.crdt.resetCrdtProjectAuthority('Boot');
        runtime.helpers.resetModuleStoresToDefault();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps, { deferSessionRestore: true });
        expect(await runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
        const { sidechainStore } = await import('#/modules/Routing/stores');
        expect(sidechainStore.value).toEqual({ routes: [stock], vst3DetectorRoute: route });
        expect(readRoute()).toEqual(route);
        await expect(
            runtime.command.executeAppAction({
                type: 'setTrackOutput',
                payload: { trackId: targetTrackId, outputId: route.sourceTrackId },
            })
        ).rejects.toMatchObject({ name: 'AppActionConflictError' });
        expect(
            runtime.arrangementStores.trackStore.value?.tracks.find(({ id }) => id === targetTrackId)?.outputId
        ).not.toBe(route.sourceTrackId);
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value?.routes).toEqual([stock]);
        await runtime.command.redo();
        expect(sidechainStore.value).toEqual({ routes: [stock], vst3DetectorRoute: route });
        expect(readRoute()).toEqual(route);

        const removal = {
            routeId: route.id,
            sourceTrackId: route.sourceTrackId,
            targetTrackId: route.targetTrackId,
            targetDeviceId: route.targetDeviceId,
            vst3Detector: route.vst3Detector,
        };
        await runtime.command.executeAppAction({
            type: 'removeSidechainRoute',
            payload: removal,
        });
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value).toEqual({ routes: [stock] });
        expect(runtime.command.captureUndoHistory().past.at(-1)).toMatchObject({
            label: 'Remove VST3 detector route',
            action: { type: 'removeSidechainRoute', payload: removal },
            inverseAction: { type: 'addSidechainRoute', payload: removal },
        });
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readRoute()).toEqual(route);
        expect(sidechainStore.value).toEqual({ routes: [stock], vst3DetectorRoute: route });
        await runtime.command.redo();
        expect(readRoute()).toBeUndefined();
        expect(sidechainStore.value).toEqual({ routes: [stock] });
    }, 70_000);

    it('keeps real saved clip Undo and Redo executable after a directory boot reopen', async () => {
        const runtime = await createSavedDirectoryProject();
        const originalStart = runtime.clip.startBeat;
        await runtime.command.executeAppAction({
            type: 'moveClip',
            payload: { clipId: runtime.clip.id, trackId: runtime.clip.trackId, startBeat: 8 },
        });
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        runtime.command.stampSessionUndoWitness();
        const mirror = sessionStorage.getItem('sourdaw-undo-session');
        expect(mirror).toBeTruthy();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps);
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.crdt.resetCrdtProjectAuthority('Boot');
        runtime.helpers.resetModuleStoresToDefault();
        clearHandlerRegistry();
        runtime.command.registerProductionCommandHandlers(runtime.handlerMaps, {
            deferSessionRestore: true,
        });
        expect(runtime.command.captureUndoHistory().past).toEqual([]);
        await expect(runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).resolves.toBe(
            true
        );
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
        const readClip = () =>
            runtime.arrangementStores.trackStore.value?.tracks
                .flatMap((track) => track.clips)
                .find((clip) => clip.id === runtime.clip.id);
        expect(readClip()?.startBeat).toBe(8);
        expect(await runtime.command.undo()).toEqual({ headConsumed: true });
        expect(readClip()?.startBeat).toBe(originalStart);
        await runtime.command.redo();
        expect(readClip()?.startBeat).toBe(8);
        expect(runtime.project.getDurableProjectOwnerId()).toBe(runtime.projectId);
        expect(
            runtime.audio.getCachedAudioBuffer({ bufferId: runtime.clip.audioBufferId! })?.getChannelData(0)[1]
        ).toBeCloseTo(0.5, 3);
    }, 70_000);

    it('never opens the folder picker for a background save or a replacement pre-save', async () => {
        const runtime = await createSavedDirectoryProject();
        runtime.crdt.resetCrdtProjectAuthority('Unbound');
        runtime.helpers.resetModuleStoresToDefault();
        runtime.projectStores.projectStore.set({
            ...runtime.metadata.createFreshProjectMetadata({ name: 'Unbound', loading: false, initialized: true }),
            dirty: true,
        });
        folder.bound.clear();
        folder.cached.clear();
        folder.selectionCalls = 0;

        const background = runtime.project.saveProject();
        expect(folder.selectionCalls).toBe(0);
        // A browser folder runtime with no offered or bound folder still saves the named project.
        await expect(background).resolves.toBe(true);
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(false);

        runtime.projectStores.projectStore.set({ ...runtime.projectStores.projectStore.value!, dirty: true });
        const { saveProjectBeforeReplacement } = await import('../saveProjectBeforeReplacement');
        await expect(saveProjectBeforeReplacement()).resolves.toBe('save-closed-takes');
        expect(folder.selectionCalls).toBe(0);
    }, 70_000);

    it('shares one pending folder selection between two queued saves', async () => {
        const runtime = await createSavedDirectoryProject();
        runtime.crdt.resetCrdtProjectAuthority('Unbound saves');
        runtime.helpers.resetModuleStoresToDefault();
        runtime.projectStores.projectStore.set({
            ...runtime.metadata.createFreshProjectMetadata({
                name: 'Unbound saves',
                loading: false,
                initialized: true,
            }),
            dirty: true,
        });
        folder.bound.clear();
        folder.cached.clear();
        folder.selectionCalls = 0;
        const selected = Promise.withResolvers<MemoryDirectory | null>();
        folder.beginSelection = () => selected.promise;

        const first = runtime.project.saveProject({ requestFolderSelection: true });
        const second = runtime.project.saveProject({ requestFolderSelection: true });
        expect(folder.selectionCalls).toBe(1);
        selected.resolve(folder.root);

        await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    }, 70_000);

    it('takes the durable folder for the first save after a boot restore', async () => {
        const runtime = await createSavedDirectoryProject();
        // A fresh realm holds only the durable bookmark, not the live cache.
        folder.cached.clear();
        runtime.crdt.resetCrdtProjectAuthority('Boot blank');
        runtime.helpers.resetModuleStoresToDefault();
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.projectStores.projectStore.set({
            ...runtime.metadata.createFreshProjectMetadata({ name: 'Boot blank', loading: false, initialized: true }),
            createdAt: runtime.projectStores.projectStore.value?.createdAt ?? 0,
            updatedAt: runtime.projectStores.projectStore.value?.updatedAt ?? 0,
            dirty: false,
        });

        expect(await runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);
        expect(folder.cached.get(runtime.projectId)).toBeDefined();
        runtime.projectStores.projectStore.set({ ...runtime.projectStores.projectStore.value!, dirty: true });
        folder.selectionCalls = 0;

        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        expect(folder.selectionCalls).toBe(0);
    }, 70_000);

    it('bounds source and stored original payload operations during directory Save', async () => {
        const samples = Float32Array.from({ length: 262_151 }, (_, index) => ((index % 101) - 50) / 100);
        const runtime = await createSavedDirectoryProject();
        const original = makeWave(samples);
        const expected = await fileBytes(original);
        await runtime.arrangement.importAudioFile(original, { shouldContinue: () => true });
        const capture = projectOriginalMediaPort.capture.bind(projectOriginalMediaPort);
        const sourceReads: number[] = [];
        let active = 0;
        let maximumActive = 0;
        const observe = async () => {
            active++;
            maximumActive = Math.max(maximumActive, active);
            await Promise.resolve();
            active--;
        };
        vi.spyOn(projectOriginalMediaPort, 'capture').mockImplementation(async (...args) => {
            const captured = await capture(...args);
            for (const [hash, source] of captured.media) {
                if (source.size <= 256 * 1024) {
                    continue;
                }
                const bytes = expected;
                const blob = new Blob([bytes], { type: source.type });
                Object.defineProperties(blob, {
                    arrayBuffer: {
                        value: async () => {
                            sourceReads.push(bytes.byteLength);
                            await observe();
                            return bytes.slice().buffer;
                        },
                    },
                    slice: {
                        value: (start: number, end: number) => ({
                            arrayBuffer: async () => {
                                sourceReads.push(end - start);
                                await observe();
                                return bytes.slice(start, end).buffer;
                            },
                        }),
                    },
                });
                captured.media.set(hash, blob);
            }
            return captured;
        });
        const media = await runtime.directory.getDirectoryHandle('media');
        const storedReads: number[] = [];
        const writes: number[] = [];
        media.readRange = async (_name, start, end) => {
            storedReads.push(end - start);
            await observe();
        };
        media.writeRange = async (_name, start, end) => {
            writes.push(end - start);
            await observe();
        };
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        const windows = [256 * 1024, 256 * 1024, expected.byteLength - 512 * 1024];
        expect(sourceReads).toEqual([...windows, ...windows]);
        expect(maximumActive).toBe(1);
        expect(storedReads.length).toBeGreaterThan(0);
        expect(Math.max(...storedReads)).toBeLessThanOrEqual(256 * 1024);
        expect(writes).toEqual([256 * 1024, 256 * 1024, expected.byteLength - 512 * 1024]);
        const saved = [...media.files.values()].find((bytes) => bytes.byteLength === expected.byteLength);
        expect(saved).toEqual(expected);
        sourceReads.length = 0;
        storedReads.length = 0;
        writes.length = 0;
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        expect(sourceReads).toEqual(windows);
        expect(maximumActive).toBe(1);
        expect(storedReads.length).toBeGreaterThan(0);
        expect(Math.max(...storedReads)).toBeLessThanOrEqual(256 * 1024);
        expect(writes).toEqual([]);
        const corrupted = Uint8Array.from(saved!);
        corrupted[corrupted.length - 1] = (corrupted.at(-1) ?? 0) ^ 1;
        const name = [...media.files.entries()].find(([, bytes]) => bytes === saved)?.[0];
        if (!name) {
            throw new Error('Expected saved original name');
        }
        media.files.set(name, corrupted);
        const manifest = Uint8Array.from(runtime.directory.files.get('manifest.json')!);
        let manifestReads = 0;
        runtime.directory.beforeRead = async (fileName) => {
            if (fileName === 'manifest.json') {
                manifestReads++;
            }
        };
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(false);
        expect(manifestReads).toBe(0);
        expect(runtime.directory.files.get('manifest.json')).toEqual(manifest);
        expect(media.files.get(name)).toEqual(corrupted);
    }, 70_000);

    it('bounds verification of a previous original no longer in the current Save', async () => {
        const samples = Float32Array.from({ length: 262_151 }, (_, index) => ((index % 101) - 50) / 100);
        const runtime = await createSavedDirectoryProject([makeWave(samples)]);
        const capture = projectOriginalMediaPort.capture.bind(projectOriginalMediaPort);
        vi.spyOn(projectOriginalMediaPort, 'capture').mockImplementation(async (...args) => {
            const captured = await capture(...args);
            return { media: new Map(), unavailable: [...captured.media.keys(), ...captured.unavailable] };
        });
        const media = await runtime.directory.getDirectoryHandle('media');
        const storedReads: number[] = [];
        media.readRange = async (_name, start, end) => {
            storedReads.push(end - start);
        };
        expect(await runtime.project.saveProject({ requestFolderSelection: true })).toBe(true);
        expect(storedReads).toEqual([256 * 1024, 256 * 1024, 58]);
    }, 70_000);

    async function cancellationFixture(boundary: 'before-create' | 'after-write') {
        const runtime = await createSavedDirectoryProject();
        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const prior = await projectDirectory.read(runtime.directory, runtime.projectId);
        const samples = Float32Array.from({ length: 262_151 }, (_, index) => ((index % 73) - 36) / 100);
        const bytes = await fileBytes(makeWave(samples));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        const hash = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
        const name = `asset.${hash.slice(7)}.bin`;
        let current = true;
        let sourceReads = 0;
        let writeAttempts = 0;
        const source = new Blob([bytes]);
        Object.defineProperty(source, 'slice', {
            configurable: true,
            value: (start: number, end: number) => ({
                arrayBuffer: async () => {
                    sourceReads++;
                    if (boundary === 'before-create' && current) {
                        current = false;
                    }
                    return bytes.slice(start, end).buffer;
                },
            }),
        });
        const media = await runtime.directory.getDirectoryHandle('media');
        media.writeRange = async (path) => {
            if (boundary === 'after-write' && path === name) {
                writeAttempts++;
                current = false;
            }
        };
        const manifest = Uint8Array.from(runtime.directory.files.get('manifest.json')!);
        const save = () =>
            projectDirectory.write({
                directory: runtime.directory,
                projectId: runtime.projectId,
                document: prior.document,
                snapshot: prior.snapshot,
                media: new Map([[hash, source]]),
                unavailableOriginals: [],
                pcm: new Map(),
                isCurrent: () => current,
            });
        return {
            runtime,
            projectDirectory,
            prior,
            bytes,
            name,
            source,
            media,
            manifest,
            save,
            sourceReads: () => sourceReads,
            writeAttempts: () => writeAttempts,
            resume: () => {
                current = true;
                media.writeRange = undefined;
            },
        };
    }

    it('retries safely after cancellation before original creation', async () => {
        const fixture = await cancellationFixture('before-create');
        await expect(fixture.save()).rejects.toThrow();
        expect(fixture.runtime.directory.files.get('manifest.json')).toEqual(fixture.manifest);
        expect(fixture.sourceReads()).toBe(1);
        expect(fixture.media.files.has(fixture.name)).toBe(false);
        fixture.resume();
        Object.defineProperty(fixture.source, 'slice', {
            value: (start: number, end: number) => ({
                arrayBuffer: async () => fixture.bytes.slice(start, end).buffer,
            }),
        });
        await expect(fixture.save()).resolves.toMatchObject({ projectId: fixture.runtime.projectId });
        expect(fixture.media.files.get(fixture.name)).toEqual(fixture.bytes);
    }, 70_000);

    it('preserves an uncertain empty original after cancellation during writing', async () => {
        const fixture = await cancellationFixture('after-write');
        await expect(fixture.save()).rejects.toThrow();
        expect(fixture.runtime.directory.files.get('manifest.json')).toEqual(fixture.manifest);
        expect(fixture.writeAttempts()).toBe(1);
        fixture.resume();
        const handle = await fixture.media.getFileHandle(fixture.name);
        expect((await handle.getFile()).size).toBe(0);
        await expect(fixture.save()).rejects.toThrow();
        expect((await handle.getFile()).size).toBe(0);
        expect(fixture.runtime.directory.files.get('manifest.json')).toEqual(fixture.manifest);
        expect(
            (await fixture.projectDirectory.read(fixture.runtime.directory, fixture.runtime.projectId)).manifest
                .generation
        ).toBe(fixture.prior.manifest.generation);
    }, 70_000);

    it('keeps a superseded background folder write dirty and calm, then saves the latest edit', async () => {
        const runtime = await createSavedDirectoryProject();
        const track = runtime.arrangementStores.trackStore.value?.tracks[0];
        if (!track) {
            throw new Error('Expected a saved-directory track');
        }
        runtime.arrangement.renameTrack(track.id, 'Edited before the background save');
        runtime.project.markDirty();

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        runtime.directory.writeRange = async () => {
            entered.resolve();
            await release.promise;
        };
        const { logger } = await import('#/infra/logger/appLogger');
        const warn = vi.spyOn(logger, 'warn');
        const saving = runtime.project.saveProject();
        try {
            const first = await Promise.race([
                entered.promise.then(() => 'write' as const),
                saving.then((saved) => `settled:${saved}` as const),
            ]);
            expect(first).toBe('write');
            runtime.arrangement.renameTrack(track.id, 'Edited during the directory write');
            runtime.project.markDirty();
        } finally {
            release.resolve();
        }

        expect(await saving).toBe(false);
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(true);
        expect(notifications.filter(({ message }) => message === SAVE_FAILED_NOTICE)).toEqual([]);
        expect(persistenceFailureMessages(warn)).toEqual([]);

        runtime.directory.writeRange = undefined;
        expect(await runtime.project.saveProject()).toBe(true);
        expect(runtime.projectStores.projectStore.value?.dirty).toBe(false);

        const { projectDirectory } = await import('../../../../repositories/project/projectDirectory');
        const saved = await projectDirectory.read(runtime.directory, runtime.projectId);
        const snapshot: unknown = JSON.parse(saved.snapshot);
        if (!isHydratableProjectData(snapshot)) {
            throw new Error('Expected the saved directory snapshot');
        }
        const activeArrangementId = runtime.projectStores.arrangementStore.value?.activeArrangementId;
        const savedTracks =
            snapshot.arrangements?.find((entry) => entry.id === activeArrangementId)?.tracks?.tracks ?? [];
        expect(savedTracks.map((savedTrack) => savedTrack.name)).toContain('Edited during the directory write');
    }, 70_000);

    it('starts in a template project created over a folder project, which stays untouched', async () => {
        folder.realBindings = true;
        const runtime = await createSavedDirectoryProject();
        const { projectDirectoryBinding } = await import('../../../../repositories/project/projectDirectoryBinding');
        const { createFromTemplate } = await import('../../../projectTemplates/templateDefinitions/createFromTemplate');
        const { stopActiveAutoSave } = await import('../../helpers/stopActiveAutoSave');
        const folderBinding = await projectDirectoryBinding.loadProjectDirectoryBinding('last');
        if (!folderBinding || !folder.root) {
            throw new Error('Expected the saved project to be bound to its folder');
        }
        const recentKey = folderBinding.recentKey;
        const folderFiles = readFolderFiles(folder.root);

        expect(await createFromTemplate('pop-song')).toBe(true);
        const templateProjectId = runtime.projectStores.projectStore.value?.projectId;
        expect(templateProjectId).not.toBe(runtime.projectId);

        const startupBinding = await projectDirectoryBinding.loadProjectDirectoryBinding('last');
        for (const key of [runtime.projectId, `recent:${recentKey}`]) {
            const database = await new Promise<IDBDatabase>((resolve, reject) => {
                const request = indexedDB.open('sourdaw-project-directory-bindings');
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            const entry = await new Promise<unknown>((resolve, reject) => {
                const request = database.transaction('directories').objectStore('directories').get(key);
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
            });
            database.close();
            expect(entry, key).toBeDefined();
        }

        await runtime.command.executeAppAction({
            type: 'addTrack',
            payload: { name: 'Added after the template', kind: 'audio' },
        });
        expect(await runtime.project.saveProject()).toBe(true);
        expect(readFolderFiles(folder.root)).toEqual(folderFiles);

        stopActiveAutoSave();
        await runtime.audio.clearRuntimeCachedAudioBuffers();
        runtime.crdt.resetCrdtProjectAuthority('Boot blank');
        runtime.helpers.resetModuleStoresToDefault();
        runtime.projectStores.projectStore.set({
            ...runtime.metadata.createFreshProjectMetadata({ name: 'Boot blank', loading: false, initialized: true }),
            createdAt: 1_700_000_000_002,
            updatedAt: 1_700_000_000_002,
            dirty: false,
        });
        expect(await runtime.project.loadProject({ transaction: runtime.runProjectLoadTransaction() })).toBe(true);

        expect(runtime.projectStores.projectStore.value?.projectId).toBe(templateProjectId);
        expect(runtime.arrangementStores.trackStore.value?.tracks.map((track) => track.name)).toContain(
            'Added after the template'
        );
        expect(readFolderFiles(folder.root)).toEqual(folderFiles);
        expect(startupBinding).toBeNull();

        await expect(runtime.project.loadRecentProject(recentKey)).resolves.toBe('committed');
        expect(runtime.projectStores.projectStore.value?.projectId).toBe(runtime.projectId);
        expect((await projectDirectoryBinding.loadProjectDirectoryBinding('last'))?.projectId).toBe(runtime.projectId);
    }, 70_000);
});
