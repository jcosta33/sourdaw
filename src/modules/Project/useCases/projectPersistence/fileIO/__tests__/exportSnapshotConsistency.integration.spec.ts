import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    getProjectFileIoNativeWrites,
    getProjectFileIoSaveDialogCallCount,
    queueProjectFileIoSaveDialog,
    resetProjectFileIoFixture,
    setProjectFileIoDesktopRuntime,
} = await vi.hoisted(async () => import('../../../../repositories/__tests__/projectFileIoTestFixture'));

/** Pause points an export passes through: each resolves at once unless a test holds it. */
const stages = vi.hoisted(() => ({
    audio: vi.fn(() => Promise.resolve()),
    originals: vi.fn(() => Promise.resolve()),
}));

const audioRuntime = vi.hoisted(() => ({
    exportCachedAudioBuffers: vi.fn(),
}));

const originalMediaRuntime = vi.hoisted(() => ({
    captureProjectOriginalMedia: vi.fn(),
}));

vi.mock('#/modules/Collaboration/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Collaboration/useCases')>()),
    captureProjectOriginalMedia: originalMediaRuntime.captureProjectOriginalMedia,
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        exportCachedAudioBuffers: audioRuntime.exportCachedAudioBuffers,
        openCachedAudioBufferExport: (input: Parameters<typeof actual.openCachedAudioBufferExport>[0]) => {
            const opened = actual.openCachedAudioBufferExport(input);
            return {
                release: opened.release,
                exportBuffers: async () => {
                    await stages.audio();
                    return opened.exportBuffers();
                },
            };
        },
        getAudioContext: vi.fn(() => ({})),
        importCachedAudioBuffers: vi.fn(() =>
            Promise.resolve({ persist: () => Promise.resolve(true), publish: () => 0 })
        ),
        prepareCachedAudioBuffersFromIdb: vi.fn(() => Promise.resolve({ cancel: () => undefined, publish: () => 0 })),
        resetAudioGraph: vi.fn(),
        setMasterGainValue: vi.fn(),
    };
});

vi.mock('#/modules/PluginHost/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/PluginHost/useCases')>()),
    unloadPlugin: vi.fn(() => Promise.resolve()),
    unloadPluginsBeforeProjectSwitch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/modules/Transport/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Transport/useCases')>()),
    ensureTrackStrips: vi.fn(() => ({ status: 'ready', externalPluginActivations: [] })),
    stopPlayback: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
const captureExternalPluginStatesMock = vi.hoisted(() =>
    vi.fn<() => Promise<{ readonly rejectedPlugins: readonly string[] }>>(() =>
        Promise.resolve({ rejectedPlugins: [] })
    )
);
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: captureExternalPluginStatesMock,
}));

import {
    closeBranchManager,
    forkInBranchManager,
    openBranchManager,
    switchInBranchManager,
} from '#/app/__tests__/branchManagerGestures';
import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { hashBytesSha256 } from '#/infra/archive/contentHash';
import { createFloat32WavStreamDecoder } from '#/infra/archive/float32WavCodec';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    clearRuntimeCachedAudioBuffers,
    configureDurableAudioBufferOwnership,
    discardDecodedAudioFile,
    ensureCachedAudioBuffersDurable,
    garbageCollectCachedAudioBuffersByAge,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    branchSwitchTransport,
    captureProjectRevision,
    exportRootCrdtDocument,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { addTempoChange, getTransportHandlers, updateTempoChange } from '#/modules/Transport/useCases';
import { getWorkspaceHandlers } from '#/modules/WorkspaceShell/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readPortableBundleBlob, readPortableBundleBytes } from '../../../../__tests__/portableBundleTestHelper';
import { deriveDeterministicProjectId, type ProjectData } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../../stores/projectStore';
import { reportProjectLoadFailure } from '../../../reportProjectLoadFailure';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../../saveProject/__tests__/multiDatabaseIndexedDb';
import { saveProject } from '../../saveProject/saveProject';
import { applyImportedProjectData } from '../applyImportedProjectData';
import { buildProjectData } from '../buildProjectData';
import { exportProjectFile } from '../exportProjectFile';

const AUDIO_BUFFER_A = 'buffer-a';
const AUDIO_SAMPLES_A = new Float32Array([0.125, -0.25, 0.5, -0.75]);
const RESIDENT_SAMPLES = new Float32Array([0.25, -0.5, 0.75, 0]);
const STORED_SAMPLES = new Float32Array([-0.25, 1, -0.125, 0.5]);
const ORIGINAL_BYTES = new TextEncoder().encode('original source bytes');
const ORIGINAL_HASH = hashBytesSha256(ORIGINAL_BYTES);

const SETLIST_SENTENCE =
    'Committed Loop Station pads and their audio are included; live Loop Station setup and runtime settings are not.';
const CHANGES_SENTENCE =
    'Changes made during the export are not in it — the file holds the project from when the export began.';
const NOT_READY = 'Project not exported — it is still loading. Try again in a moment.';
const LOAD_FAILED = 'Project not exported — it did not load completely. Reload and try again.';
const NEEDS_REPAIR = 'Project not exported — the project needs repair first.';
const OPENED_ELSEWHERE = 'Project not exported — another project or branch was opened before the file was ready.';

const successMessage = (fileName: string): string => `Project exported to "${fileName}". ${SETLIST_SENTENCE}`;
const successWithChangesMessage = (fileName: string): string => `${successMessage(fileName)} ${CHANGES_SENTENCE}`;

const idleTransport = {
    isIdle: () => true,
    stop: () => Promise.resolve(),
    hasActiveRecording: () => false,
    stopRecording: () => Promise.resolve(),
};

function deferred<Value>(): {
    promise: Promise<Value>;
    resolve: (value: Value) => void;
    reject: (reason: unknown) => void;
} {
    return Promise.withResolvers<Value>();
}

type Stage = keyof typeof stages;

/** Holds the next pass through one export stage until `release`. */
function pauseAt(stage: Stage) {
    const gate = deferred<void>();
    stages[stage].mockClear();
    stages[stage].mockImplementationOnce(() => gate.promise);
    return {
        reached: () => vi.waitFor(() => expect(stages[stage]).toHaveBeenCalled(), { timeout: 4_000 }),
        release: () => gate.resolve(),
    };
}

function makeAudioBuffer(samples: Float32Array): AudioBuffer {
    const channel = new Float32Array(samples);
    return {
        sampleRate: 48_000,
        numberOfChannels: 1,
        length: channel.length,
        duration: channel.length / 48_000,
        getChannelData: (channelNumber: number) => {
            if (channelNumber !== 0) {
                throw new Error('This fixture has one channel');
            }
            return channel;
        },
        copyFromChannel: (destination: Float32Array<ArrayBuffer>, _channelNumber: number, startInChannel = 0) => {
            destination.set(channel.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source: Float32Array<ArrayBuffer>, _channelNumber: number, startInChannel = 0) => {
            channel.set(source, startInChannel);
        },
    };
}

async function cacheDurably(bufferId: string, samples: Float32Array): Promise<void> {
    cacheAudioBuffer({ bufferId, buffer: makeAudioBuffer(samples) });
    const receipt = await ensureCachedAudioBuffersDurable([bufferId]);
    if (receipt.status !== 'durable') {
        throw new Error(`Expected ${bufferId} to be stored`);
    }
    receipt.release();
}

function createBrowserFileHandle(writable: FileSystemWritableFileStream): FileSystemFileHandle {
    const name = 'Project_A.sourdaw';
    const handle: FileSystemFileHandle = {
        kind: 'file',
        name,
        createSyncAccessHandle: (): Promise<FileSystemSyncAccessHandle> =>
            Promise.reject(new Error('Synchronous access is not supported by this test fixture')),
        createWritable: () => Promise.resolve(writable),
        getFile: () => Promise.resolve(new File([], name)),
        isSameEntry: (other) => Promise.resolve(other === handle),
        queryPermission: (_descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState> =>
            Promise.resolve<PermissionState>('denied'),
        requestPermission: (_descriptor?: FileSystemHandlePermissionDescriptor): Promise<PermissionState> =>
            Promise.resolve<PermissionState>('denied'),
    };
    return handle;
}

/** The browser save picker, recording the Blob it is asked to write. */
function stubBrowserPicker() {
    const write = vi.fn((_data: FileSystemWriteChunkType) => Promise.resolve());
    const createWritable = vi.fn(() =>
        Promise.resolve(
            Object.assign(new WritableStream(), {
                abort: vi.fn(() => Promise.resolve()),
                close: vi.fn(() => Promise.resolve()),
                seek: vi.fn((_position: number) => Promise.resolve()),
                truncate: vi.fn((_size: number) => Promise.resolve()),
                write,
            }) as FileSystemWritableFileStream
        )
    );
    const showSaveFilePicker = vi.fn(() =>
        Promise.resolve(createBrowserFileHandle(undefined as unknown as FileSystemWritableFileStream)).then(
            (handle) => ({
                ...handle,
                createWritable,
            })
        )
    );
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
    return {
        write,
        showSaveFilePicker,
        readBundle: async () => {
            const blob = new Blob(
                write.mock.calls.map(([chunk]) => chunk as BlobPart),
                { type: 'application/octet-stream' }
            );
            return readPortableBundleBlob(blob);
        },
    };
}

async function decodeAssetSamples(
    bundle: Awaited<ReturnType<typeof readPortableBundleBytes>>,
    bufferId: string
): Promise<Float32Array> {
    const asset = bundle.manifest.assets.find((entry) => entry.bufferIds.includes(bufferId));
    if (!asset) {
        throw new Error(`Expected an audio asset for ${bufferId}`);
    }
    let decoded = new Float32Array(0);
    const decoder = createFloat32WavStreamDecoder((channels, length) => ({
        copyToChannel(src: Float32Array<ArrayBuffer>, channel: number) {
            if (channel === 0 && channels === 1) {
                decoded = new Float32Array(length);
                decoded.set(src);
            }
        },
    }));
    decoder.push(await bundle.zip.readEntryBytes(asset.path));
    decoder.finish();
    return decoded;
}

async function seedProjectA(): Promise<void> {
    expect(await newProject('Project A')).toBe(true);
    await executeAppAction({
        type: 'addTrack',
        payload: { id: 'track-a', name: 'A Track', kind: 'audio', select: false },
    });
    await cacheDurably(AUDIO_BUFFER_A, AUDIO_SAMPLES_A);
    await executeAppAction({
        type: 'addClip',
        payload: {
            id: 'clip-a',
            trackId: 'track-a',
            startBeat: 0,
            endBeat: 4,
            name: 'A Clip',
            type: 'audio',
            audioBufferId: AUDIO_BUFFER_A,
        },
    });
    await executeAppAction({
        type: 'addMarker',
        payload: { markerId: 'marker-a', beat: 4, name: 'A Marker', color: '#aa0000' },
    });
    await addTempoChange(0, 111);
    flushAutomergeStorageWrites();
}

async function projectBData(): Promise<ProjectData> {
    const built = await buildProjectData();
    if (!built) {
        throw new Error('Expected Project A to produce an importable snapshot');
    }
    return {
        ...structuredClone(built.data),
        meta: {
            ...structuredClone(built.data.meta),
            projectId: deriveDeterministicProjectId('project-b'),
            name: 'Project B',
            createdAt: 2_000_000_000_000,
            updatedAt: 2_000_000_000_000,
        },
        arrangement: { tracks: [] },
        arrangements: undefined,
        activeArrangementId: undefined,
        markers: [],
        tempoMap: { changes: [] },
        audioBuffers: undefined,
    };
}

async function switchToProjectB(data: ProjectData): Promise<void> {
    expect(await applyImportedProjectData({ data })).toBe(true);
    await executeAppAction({
        type: 'addTrack',
        payload: { id: 'track-b', name: 'B Track', kind: 'audio', select: false },
    });
    await executeAppAction({
        type: 'addMarker',
        payload: { markerId: 'marker-b', beat: 8, name: 'B Marker', color: '#0000aa' },
    });
    await addTempoChange(0, 222);
    flushAutomergeStorageWrites();
}

function requireRepair(): void {
    agentProjectRepairStateStore.set({
        audioGraphValid: true,
        detectedRevision: captureProjectRevision(),
        inspectionAvailable: true,
        projectInvariantsValid: false,
        rawProjectRetained: true,
        repairCandidates: [{ kind: 'repair-project-invariants', targetIds: ['@project/raw'] }],
        status: 'repair-required',
    });
}

function exportToDesktopPath(path = '/tmp/project-a.sourdaw'): ReturnType<typeof exportProjectFile> {
    setProjectFileIoDesktopRuntime(true);
    queueProjectFileIoSaveDialog(Promise.resolve(path));
    return exportProjectFile();
}

function exportedNativeBundles(): ReturnType<typeof readPortableBundleBytes>[] {
    return getProjectFileIoNativeWrites().map((written) => readPortableBundleBytes(written.bytes));
}

describe('project export snapshot consistency integration', () => {
    beforeEach(async () => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        // jsdom ships no Web Locks API, and the durable reset the project
        // bootstrap performs sequences on it.
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        Container.clear();
        fillAudioEngineToken();
        localStorage.clear();
        installMultiDatabaseIndexedDb();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('export snapshot bootstrap');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        registerProjectLifecycle();
        registerSupportingServicePorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        registerHandlerMap({ saveProject: getWorkspaceHandlers().saveProject });
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        branchSwitchTransport.configure(idleTransport);
        configureDurableAudioBufferOwnership(() => Promise.resolve([]));
        projectOriginalMediaPort.configure({
            capture: originalMediaRuntime.captureProjectOriginalMedia,
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        resetProjectFileIoFixture();
        audioRuntime.exportCachedAudioBuffers.mockReset();
        audioRuntime.exportCachedAudioBuffers.mockResolvedValue({});
        originalMediaRuntime.captureProjectOriginalMedia.mockReset();
        originalMediaRuntime.captureProjectOriginalMedia.mockImplementation(async (_projectId, hashes) => {
            await stages.originals();
            const media = new Map<string, Blob>();
            for (const hash of hashes) {
                if (hash !== ORIGINAL_HASH) {
                    throw new Error(`Unexpected original hash ${String(hash)}`);
                }
                media.set(hash, new Blob([ORIGINAL_BYTES]));
            }
            return { media, unavailable: [] };
        });
        for (const stage of Object.values(stages)) {
            stage.mockReset();
            stage.mockImplementation(() => Promise.resolve());
        }
        captureExternalPluginStatesMock.mockReset();
        captureExternalPluginStatesMock.mockResolvedValue({ rejectedPlugins: [] });
        vi.mocked(notifyUser).mockClear();
        agentProjectRepairStateStore.set(null);
        projectLoadFailureStore.set(null);
        await seedProjectA();
    });

    afterEach(async () => {
        await settleNativePreparationWorkers();
        stopActiveAutoSave();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        closeBranchManager();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
        projectLoadFailureStore.set(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('returns no snapshot when a marker changes during PCM export', async () => {
        const pcm = deferred<Record<string, never>>();
        audioRuntime.exportCachedAudioBuffers.mockReturnValueOnce(pcm.promise);
        const before = captureProjectRevision();

        const building = buildProjectData({ includeAudioBuffers: true });
        await vi.waitFor(() => expect(audioRuntime.exportCachedAudioBuffers).toHaveBeenCalledOnce());
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-after-capture', beat: 12, name: 'Later Marker' },
        });
        expect(captureProjectRevision()).not.toBe(before);
        pcm.resolve({});

        await expect(building).resolves.toBeNull();
    });

    it('returns no snapshot when the tempo map changes during PCM export', async () => {
        const pcm = deferred<Record<string, never>>();
        audioRuntime.exportCachedAudioBuffers.mockReturnValueOnce(pcm.promise);
        const seeded = await buildProjectData();
        const tempoChangeId = seeded?.data.tempoMap?.changes[0]?.id;
        if (!tempoChangeId) {
            throw new Error('Expected the seeded tempo-map entry');
        }

        const building = buildProjectData({ includeAudioBuffers: true });
        await vi.waitFor(() => expect(audioRuntime.exportCachedAudioBuffers).toHaveBeenCalledOnce());
        const beforeTempoEdit = captureProjectRevision();
        await updateTempoChange(tempoChangeId, 177);
        expect(tempoMapStore.value?.changes).toEqual([expect.objectContaining({ id: tempoChangeId, tempo: 177 })]);
        expect(captureProjectRevision()).not.toBe(beforeTempoEdit);
        pcm.resolve({});

        await expect(building).resolves.toBeNull();
    });

    it('returns no snapshot when Project A is replaced by Project B during PCM export', async () => {
        const incoming = await projectBData();
        const pcm = deferred<Record<string, never>>();
        audioRuntime.exportCachedAudioBuffers.mockReturnValueOnce(pcm.promise);
        const before = captureProjectRevision();

        const building = buildProjectData({ includeAudioBuffers: true });
        await vi.waitFor(() => expect(audioRuntime.exportCachedAudioBuffers).toHaveBeenCalledOnce());
        await switchToProjectB(incoming);
        expect(projectStore.value).toMatchObject({ projectId: incoming.meta.projectId, name: 'Project B' });
        expect(captureProjectRevision()).not.toBe(before);
        pcm.resolve({});

        await expect(building).resolves.toBeNull();
    });

    it('writes the whole project with its exact start audio and names the file', async () => {
        await expect(exportToDesktopPath()).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        if (!bundle) {
            throw new Error('Expected an exported bundle');
        }
        expect(bundle.snapshot.meta.name).toBe('Project A');
        expect(bundle.snapshot.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
        expect(bundle.snapshot.markers).toEqual([expect.objectContaining({ id: 'marker-a', beat: 4 })]);
        expect(bundle.snapshot.tempoMap?.changes).toEqual([expect.objectContaining({ beat: 0, tempo: 111 })]);
        expect(bundle.manifest.assets.flatMap((asset) => asset.bufferIds)).toEqual([AUDIO_BUFFER_A]);
        expect(Array.from(await decodeAssetSamples(bundle, AUDIO_BUFFER_A))).toEqual(Array.from(AUDIO_SAMPLES_A));
        expect(bundle.manifest.document).toBeDefined();
        expect((await bundle.zip.readEntryBytes(bundle.manifest.document!.path)).byteLength).toBeGreaterThan(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('project-a.sourdaw'), 'info');
    });

    it('leaves the project untouched', async () => {
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-unsynced', beat: 8, name: 'Unsynced Marker', color: '#00aa00' },
        });
        flushAutomergeStorageWrites();
        const before = captureProjectRevision();

        await exportToDesktopPath();

        expect(captureProjectRevision()).toBe(before);
        const [bundle] = await Promise.all(exportedNativeBundles());
        expect(bundle?.snapshot.markers.map((marker) => marker.id)).toEqual(['marker-a', 'marker-unsynced']);
    });

    it('keeps edited and deleted clips and their PCM, resident or stored only, while audio is packed', async () => {
        await cacheDurably('buffer-resident', RESIDENT_SAMPLES);
        await cacheDurably('buffer-stored', STORED_SAMPLES);
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'clip-resident',
                trackId: 'track-a',
                startBeat: 4,
                endBeat: 8,
                name: 'Resident Clip',
                type: 'audio',
                audioBufferId: 'buffer-resident',
            },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'clip-stored',
                trackId: 'track-a',
                startBeat: 8,
                endBeat: 12,
                name: 'Stored Clip',
                type: 'audio',
                audioBufferId: 'buffer-stored',
            },
        });
        flushAutomergeStorageWrites();
        await clearRuntimeCachedAudioBuffers({ retainedIds: [AUDIO_BUFFER_A, 'buffer-resident'] });
        expect(getCachedAudioBuffer({ bufferId: 'buffer-stored' })).toBeNull();
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        await executeAppAction({ type: 'renameClip', payload: { clipId: 'clip-a', name: 'Renamed later' } });
        for (const clipId of ['clip-resident', 'clip-stored']) {
            await executeAppAction({ type: 'removeClip', payload: { clipId } });
        }
        clearUndoHistory();
        discardDecodedAudioFile('buffer-resident');
        discardDecodedAudioFile('buffer-stored');
        for (const bufferId of ['buffer-resident', 'buffer-stored']) {
            expect(getCachedAudioBuffer({ bufferId })).toBeNull();
        }
        await garbageCollectCachedAudioBuffersByAge({ maxAgeDays: -1 });
        audio.release();
        await expect(exporting).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        if (!bundle) {
            throw new Error('Expected an exported bundle');
        }
        const clips = bundle.snapshot.arrangement.tracks.find((track) => track.id === 'track-a')?.clips;
        expect(clips?.map((clip) => [clip.id, clip.name])).toEqual([
            ['clip-a', 'A Clip'],
            ['clip-resident', 'Resident Clip'],
            ['clip-stored', 'Stored Clip'],
        ]);
        expect(Array.from(await decodeAssetSamples(bundle, AUDIO_BUFFER_A))).toEqual(Array.from(AUDIO_SAMPLES_A));
        expect(Array.from(await decodeAssetSamples(bundle, 'buffer-resident'))).toEqual(Array.from(RESIDENT_SAMPLES));
        expect(Array.from(await decodeAssetSamples(bundle, 'buffer-stored'))).toEqual(Array.from(STORED_SAMPLES));
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('holds its own copy of the project, not the live store objects', async () => {
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        const liveChange = tempoMapStore.value?.changes[0];
        if (!liveChange) {
            throw new Error('Expected the seeded tempo-map entry');
        }
        liveChange.tempo = 999;
        audio.release();
        await expect(exporting).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        expect(bundle?.snapshot.tempoMap?.changes).toEqual([expect.objectContaining({ tempo: 111 })]);
    });

    it('writes the file when a save succeeds while audio is packed, without calling it a change', async () => {
        installNativePreparationWorker();
        const picker = stubBrowserPicker();
        const audio = pauseAt('audio');

        const exporting = exportProjectFile();
        await audio.reached();
        const before = captureProjectRevision();
        expect(await saveProject()).toBe(true);
        expect(captureProjectRevision()).not.toBe(before);
        vi.mocked(notifyUser).mockClear();
        audio.release();
        await expect(exporting).resolves.toBe('written');

        const bundle = await picker.readBundle();
        expect(bundle.snapshot.markers).toHaveLength(1);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('Project_A.sourdaw'), 'info');
    }, 30_000);

    it('says the project is still loading and writes nothing while its identity is pending', async () => {
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected an open project');
        }
        projectStore.set({ ...project, identityMigrationPending: true });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NOT_READY, 'error');
    });

    it('writes no file and says the load failed when the project did not load completely', async () => {
        reportProjectLoadFailure({ message: 'The project could not be opened', projectName: 'Project A' });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(LOAD_FAILED, 'error');
    });

    it('says the project needs repair when it already does', async () => {
        requireRepair();

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
    });

    it('says the project is still loading when a load begins while plugin state is captured', async () => {
        captureExternalPluginStatesMock.mockImplementationOnce(async () => {
            const project = projectStore.value;
            if (!project) {
                throw new Error('Expected an open project');
            }
            projectStore.set({ ...project, loading: true });
            return { rejectedPlugins: [] };
        });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NOT_READY, 'error');
    });

    it('writes no file when another project is opened while plugin state is captured', async () => {
        const incoming = await projectBData();
        captureExternalPluginStatesMock.mockImplementationOnce(async () => {
            await switchToProjectB(incoming);
            vi.mocked(notifyUser).mockClear();
            return { rejectedPlugins: [] };
        });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        // Refused before anything of the other project is read for packing.
        expect(stages.audio).not.toHaveBeenCalled();
        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes the earlier state when an edit lands during original media capture', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'original-clip',
                trackId: 'track-a',
                startBeat: 4,
                endBeat: 8,
                name: 'Original Clip',
                type: 'audio',
                audioBufferId: AUDIO_BUFFER_A,
                assetHash: ORIGINAL_HASH,
            },
        });
        flushAutomergeStorageWrites();
        const originals = pauseAt('originals');

        const exporting = exportToDesktopPath();
        await originals.reached();
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-during-originals', beat: 12, name: 'Later Marker', color: '#000000' },
        });
        originals.release();
        await expect(exporting).resolves.toBe('written');

        expect(originalMediaRuntime.captureProjectOriginalMedia).toHaveBeenCalledWith(
            projectStore.value?.projectId,
            [ORIGINAL_HASH],
            expect.any(Function)
        );
        const [bundle] = await Promise.all(exportedNativeBundles());
        expect(bundle?.snapshot.markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(bundle?.manifest.originalMedia).toHaveLength(1);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('captures only the snapshot original hashes when references change during audio packing', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'original-clip',
                trackId: 'track-a',
                startBeat: 4,
                endBeat: 8,
                name: 'Original Clip',
                type: 'audio',
                audioBufferId: AUDIO_BUFFER_A,
                assetHash: ORIGINAL_HASH,
            },
        });
        flushAutomergeStorageWrites();
        const laterOriginalHash = hashBytesSha256(new TextEncoder().encode('later original source bytes'));
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'later-original-clip',
                trackId: 'track-a',
                startBeat: 8,
                endBeat: 12,
                name: 'Later Original Clip',
                type: 'audio',
                audioBufferId: AUDIO_BUFFER_A,
                assetHash: laterOriginalHash,
            },
        });
        flushAutomergeStorageWrites();
        audio.release();
        await expect(exporting).resolves.toBe('written');

        expect(originalMediaRuntime.captureProjectOriginalMedia).toHaveBeenCalledTimes(1);
        expect(originalMediaRuntime.captureProjectOriginalMedia).toHaveBeenCalledWith(
            projectStore.value?.projectId,
            [ORIGINAL_HASH],
            expect.any(Function)
        );
        const [bundle] = await Promise.all(exportedNativeBundles());
        if (!bundle) {
            throw new Error('Expected an exported portable bundle');
        }
        expect(bundle.manifest.originalMedia.map((asset) => asset.assetHash)).toEqual([ORIGINAL_HASH]);
        const snapshotClipIds = bundle.snapshot.arrangement.tracks.flatMap((track) =>
            track.clips.map((clip) => clip.id)
        );
        expect(snapshotClipIds).not.toContain('later-original-clip');
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('writes no file when another project is opened during original media capture', async () => {
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'original-clip',
                trackId: 'track-a',
                startBeat: 4,
                endBeat: 8,
                name: 'Original Clip',
                type: 'audio',
                audioBufferId: AUDIO_BUFFER_A,
                assetHash: ORIGINAL_HASH,
            },
        });
        flushAutomergeStorageWrites();
        const incoming = await projectBData();
        const originals = pauseAt('originals');

        const exporting = exportToDesktopPath();
        await originals.reached();
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        originals.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('captures the root document bytes at the snapshot turn and keeps edits during packing out of them', async () => {
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        const snapshotRootBytes = exportRootCrdtDocument();
        if (!snapshotRootBytes) {
            throw new Error('Expected a live root document');
        }
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-after-snapshot', beat: 12, name: 'Later Marker', color: '#00aa00' },
        });
        flushAutomergeStorageWrites();
        audio.release();
        await expect(exporting).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        if (!bundle?.manifest.document) {
            throw new Error('Expected the root document in the bundle');
        }
        const bundledDocument = await bundle.zip.readEntryBytes(bundle.manifest.document.path);
        expect(Array.from(bundledDocument)).toEqual(Array.from(snapshotRootBytes));
        expect(bundle.snapshot.markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it.each([
        { moment: 'audio packing', stage: 'audio' as const },
        { moment: 'original media capture', stage: 'originals' as const },
    ])('writes no file when repair starts during $moment', async ({ stage }) => {
        if (stage === 'originals') {
            await executeAppAction({
                type: 'addClip',
                payload: {
                    id: 'original-clip',
                    trackId: 'track-a',
                    startBeat: 4,
                    endBeat: 8,
                    name: 'Original Clip',
                    type: 'audio',
                    audioBufferId: AUDIO_BUFFER_A,
                    assetHash: ORIGINAL_HASH,
                },
            });
            flushAutomergeStorageWrites();
        }
        const pause = pauseAt(stage);

        const exporting = exportToDesktopPath();
        await pause.reached();
        requireRepair();
        pause.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');

        agentProjectRepairStateStore.set(null);
        await expect(exportToDesktopPath('/tmp/retried.sourdaw')).resolves.toBe('written');
        expect(getProjectFileIoNativeWrites()).toHaveLength(1);
    });

    it('says the project needs repair when that starts during the save dialog', async () => {
        setProjectFileIoDesktopRuntime(true);
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        requireRepair();
        dialog.resolve('/tmp/project-a.sourdaw');
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
    });

    it.each([
        { moment: 'audio packing', stage: 'audio' as const },
        { moment: 'original media capture', stage: 'originals' as const },
    ])('writes no file when another project is opened during $moment', async ({ stage }) => {
        if (stage === 'originals') {
            await executeAppAction({
                type: 'addClip',
                payload: {
                    id: 'original-clip',
                    trackId: 'track-a',
                    startBeat: 4,
                    endBeat: 8,
                    name: 'Original Clip',
                    type: 'audio',
                    audioBufferId: AUDIO_BUFFER_A,
                    assetHash: ORIGINAL_HASH,
                },
            });
            flushAutomergeStorageWrites();
        }
        const incoming = await projectBData();
        const pause = pauseAt(stage);

        const exporting = exportToDesktopPath();
        await pause.reached();
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        pause.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it.each([
        { gesture: 'forks a branch', forkedBefore: false, act: () => forkInBranchManager('Mine') },
        { gesture: 'switches branch', forkedBefore: true, act: () => switchInBranchManager('Main') },
    ])('writes no file when the user $gesture while audio is packed', async ({ forkedBefore, act }) => {
        openBranchManager();
        if (forkedBefore) {
            await forkInBranchManager('Mine');
        }
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        await act();
        vi.mocked(notifyUser).mockClear();
        audio.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes no file when another project is opened while the save dialog is open', async () => {
        const incoming = await projectBData();
        setProjectFileIoDesktopRuntime(true);
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        dialog.resolve('/tmp/project-a.sourdaw');
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes no file when the user switches branch while the save dialog is open', async () => {
        openBranchManager();
        await forkInBranchManager('Mine');
        setProjectFileIoDesktopRuntime(true);
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        await switchInBranchManager('Main');
        vi.mocked(notifyUser).mockClear();
        dialog.resolve('/tmp/project-a.sourdaw');
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes the start snapshot after edits made while the save dialog is open', async () => {
        setProjectFileIoDesktopRuntime(true);
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-after-dialog', beat: 16, name: 'After Dialog', color: '#0000ff' },
        });
        dialog.resolve('/tmp/project-a.sourdaw');
        await expect(exporting).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        expect(bundle?.snapshot.markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('rejects a write in progress when another project is opened mid-bundle', async () => {
        const incoming = await projectBData();
        const writeStarted = deferred<void>();
        const writeRelease = deferred<void>();
        const abort = vi.fn(() => Promise.resolve());
        const close = vi.fn(() => Promise.resolve());
        const writable = Object.assign(new WritableStream(), {
            abort,
            close,
            seek: vi.fn((_position: number) => Promise.resolve()),
            truncate: vi.fn((_size: number) => Promise.resolve()),
            write: vi.fn(() => {
                writeStarted.resolve();
                return writeRelease.promise;
            }),
        }) as FileSystemWritableFileStream;
        const picker = deferred<FileSystemFileHandle>();
        const showSaveFilePicker = vi.fn(() => picker.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce());
        picker.resolve(createBrowserFileHandle(writable));
        await writeStarted.promise;
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        writeRelease.resolve();
        await expect(exporting).resolves.toBe('refused');

        expect(close).not.toHaveBeenCalled();
        expect(abort).toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('rejects a write in progress when the user switches branch mid-bundle', async () => {
        openBranchManager();
        await forkInBranchManager('Mine');
        const writeStarted = deferred<void>();
        const writeRelease = deferred<void>();
        const abort = vi.fn(() => Promise.resolve());
        const close = vi.fn(() => Promise.resolve());
        const writable = Object.assign(new WritableStream(), {
            abort,
            close,
            seek: vi.fn((_position: number) => Promise.resolve()),
            truncate: vi.fn((_size: number) => Promise.resolve()),
            write: vi.fn(() => {
                writeStarted.resolve();
                return writeRelease.promise;
            }),
        }) as FileSystemWritableFileStream;
        const picker = deferred<FileSystemFileHandle>();
        const showSaveFilePicker = vi.fn(() => picker.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce());
        picker.resolve(createBrowserFileHandle(writable));
        await writeStarted.promise;
        await switchInBranchManager('Main');
        vi.mocked(notifyUser).mockClear();
        writeRelease.resolve();
        await expect(exporting).resolves.toBe('refused');

        expect(close).not.toHaveBeenCalled();
        expect(abort).toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('writes no file when another project is opened while the browser picker is open', async () => {
        const incoming = await projectBData();
        const picker = deferred<FileSystemFileHandle>();
        const write = vi.fn(() => Promise.resolve());
        const close = vi.fn(() => Promise.resolve());
        const abort = vi.fn(() => Promise.resolve());
        const createWritable = vi.fn(() =>
            Promise.resolve(
                Object.assign(new WritableStream(), {
                    abort,
                    close,
                    seek: vi.fn((_position: number) => Promise.resolve()),
                    truncate: vi.fn((_size: number) => Promise.resolve()),
                    write,
                }) as FileSystemWritableFileStream
            )
        );
        const handle = {
            ...createBrowserFileHandle(undefined as unknown as FileSystemWritableFileStream),
            createWritable,
        };
        const showSaveFilePicker = vi.fn(() => picker.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce());
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        picker.resolve(handle);
        await expect(exporting).resolves.toBe('refused');

        expect(createWritable).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
        expect(abort).not.toHaveBeenCalled();
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(OPENED_ELSEWHERE, 'error');
    });

    it('shows nothing when the save dialog is cancelled', async () => {
        setProjectFileIoDesktopRuntime(true);
        queueProjectFileIoSaveDialog(Promise.resolve(null));

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('writes the start snapshot after an ordinary edit after audio packing starts', async () => {
        const audio = pauseAt('audio');
        const exporting = exportToDesktopPath();
        await audio.reached();
        await executeAppAction({
            type: 'renameClip',
            payload: { clipId: 'clip-a', name: 'Renamed later' },
        });
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-during-audio', beat: 12, name: 'During Audio', color: '#00aa00' },
        });
        audio.release();
        await expect(exporting).resolves.toBe('written');

        const [bundle] = await Promise.all(exportedNativeBundles());
        const clip = bundle?.snapshot.arrangement.tracks.find((track) => track.id === 'track-a')?.clips[0];
        expect(clip?.name).toBe('A Clip');
        expect(bundle?.snapshot.markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('says the project holds too much for one file when its snapshot cannot be serialized', async () => {
        const stringify = JSON.stringify;
        const serialize = vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
            if (typeof value === 'object' && value !== null && 'meta' in value && 'arrangement' in value) {
                throw new RangeError('Invalid string length');
            }
            return stringify(value, replacer, space);
        });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(serialize).toHaveBeenCalled();
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledTimes(1);
        const [message, level] = vi.mocked(notifyUser).mock.calls[0]!;
        expect(level).toBe('error');
        expect(message).toContain('project metadata is too large for one project file');
        expect(message).toContain('A Clip');
        expect(message).toContain('Save to a project folder instead.');
    });
});
