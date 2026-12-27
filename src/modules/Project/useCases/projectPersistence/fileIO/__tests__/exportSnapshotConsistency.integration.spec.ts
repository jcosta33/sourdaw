import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    getProjectFileIoNativeWrites,
    getProjectFileIoSaveDialogCallCount,
    queueProjectFileIoSaveDialog,
    resetProjectFileIoFixture,
    setProjectFileIoDesktopRuntime,
} = await vi.hoisted(async () => import('../../../../repositories/__tests__/projectFileIoTestFixture'));

const audioRuntime = vi.hoisted(() => ({
    captureCachedAudioBuffersForExport: vi.fn(),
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
        captureCachedAudioBuffersForExport: audioRuntime.captureCachedAudioBuffersForExport,
        clearRuntimeCachedAudioBuffers: vi.fn(),
        exportCachedAudioBuffers: audioRuntime.exportCachedAudioBuffers,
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
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { createFloat32WavStreamDecoder } from '#/infra/archive/float32WavCodec';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    countPendingAutomergeStorageWrites,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRevision,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { addTempoChange, getTransportHandlers, updateTempoChange } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readPortableBundleBlob, readPortableBundleBytes } from '../../../../__tests__/portableBundleTestHelper';
import { deriveDeterministicProjectId, type ProjectData } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectStore } from '../../../../stores/projectStore';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../../saveProject/__tests__/multiDatabaseIndexedDb';
import { applyImportedProjectData } from '../applyImportedProjectData';
import { buildProjectData } from '../buildProjectData';
import { exportProjectFile } from '../exportProjectFile';

const AUDIO_BUFFER_A = 'buffer-a';
const AUDIO_SAMPLES_A = new Float32Array([0.125, -0.25, 0.5, -0.75]);
const AUDIO_HANDLE_A = {
    [AUDIO_BUFFER_A]: {
        sampleRate: 48_000,
        numberOfChannels: 1,
        length: AUDIO_SAMPLES_A.length,
        readChannelSlice: (_ch: number, start: number, count: number) => AUDIO_SAMPLES_A.subarray(start, start + count),
    },
};
const AUDIO_PAYLOAD_A = {
    [AUDIO_BUFFER_A]: {
        sampleRate: 48_000,
        numberOfChannels: 1,
        channelData: ['AAAA'],
    },
};

type CoherentProjectSnapshot = Pick<ProjectData, 'arrangement' | 'audioBuffers' | 'markers' | 'meta' | 'tempoMap'>;

function deferred<Value>(): {
    promise: Promise<Value>;
    resolve: (value: Value) => void;
} {
    let resolveDeferred!: (value: Value) => void;
    const promise = new Promise<Value>((resolve) => {
        resolveDeferred = resolve;
    });
    return { promise, resolve: resolveDeferred };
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

async function seedProjectA(): Promise<void> {
    expect(await newProject('Project A')).toBe(true);
    await executeAppAction({
        type: 'addTrack',
        payload: { id: 'track-a', name: 'A Track', kind: 'audio', select: false },
    });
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

function expectCoherentProjectA(data: CoherentProjectSnapshot, projectId: string | undefined): void {
    expect(data.meta).toMatchObject({
        projectId,
        name: 'Project A',
    });
    expect(data.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
    expect(data.markers).toEqual([expect.objectContaining({ id: 'marker-a', beat: 4, name: 'A Marker' })]);
    expect(data.tempoMap?.changes).toEqual([expect.objectContaining({ beat: 0, tempo: 111 })]);
    expect(data.audioBuffers).toEqual(AUDIO_PAYLOAD_A);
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
        registerProjectLifecycle();
        registerSupportingServicePorts();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        projectOriginalMediaPort.configure({
            capture: originalMediaRuntime.captureProjectOriginalMedia,
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        resetProjectFileIoFixture();
        audioRuntime.captureCachedAudioBuffersForExport.mockReset();
        audioRuntime.captureCachedAudioBuffersForExport.mockResolvedValue({});
        audioRuntime.exportCachedAudioBuffers.mockReset();
        originalMediaRuntime.captureProjectOriginalMedia.mockReset();
        vi.mocked(notifyUser).mockClear();
        agentProjectRepairStateStore.set(null);
        await seedProjectA();
    });

    afterEach(() => {
        stopActiveAutoSave();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        Container.clear();
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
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

    it('builds one complete coherent Project A snapshot when the revision stays unchanged', async () => {
        audioRuntime.exportCachedAudioBuffers.mockResolvedValueOnce(AUDIO_PAYLOAD_A);

        const built = await buildProjectData({ includeAudioBuffers: true });

        expect(built).not.toBeNull();
        if (!built) {
            throw new Error('Expected a stable export snapshot');
        }
        expect(built.snapshotRevision).toBe(captureProjectRevision());
        expect(built.requiredAudioBufferIds).toEqual([AUDIO_BUFFER_A]);
        expect(built.missingBufferCount).toBe(0);
        expectCoherentProjectA(built.data, projectStore.value?.projectId);
    });

    it.each(['edit', 'replacement', 'repair'] as const)(
        'refuses export when %s occurs during original media capture',
        async (change) => {
            const incoming = await projectBData();
            const hash = 'sha256:50497fa19a4d5a1db72d6ead883f6f54572a12f6f170abc4f1932273770f4274';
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
                    assetHash: hash,
                },
            });
            flushAutomergeStorageWrites();
            const projectIdA = projectStore.value?.projectId;
            const capture = deferred<{ media: Map<string, Blob>; unavailable: string[] }>();
            const original = new Blob(['original source bytes']);
            originalMediaRuntime.captureProjectOriginalMedia.mockReturnValueOnce(capture.promise);
            audioRuntime.captureCachedAudioBuffersForExport.mockResolvedValueOnce(AUDIO_HANDLE_A);
            setProjectFileIoDesktopRuntime(true);
            queueProjectFileIoSaveDialog(Promise.resolve('/tmp/project-a.sourdaw'));

            const exporting = exportProjectFile();
            await vi.waitFor(() =>
                expect(originalMediaRuntime.captureProjectOriginalMedia).toHaveBeenCalledWith(
                    projectIdA,
                    [hash],
                    expect.any(Function)
                )
            );
            if (change === 'replacement') {
                await switchToProjectB(incoming);
            } else if (change === 'edit') {
                await executeAppAction({
                    type: 'addMarker',
                    payload: { markerId: 'marker-during-original-read', beat: 12, name: 'Later Marker' },
                });
            } else {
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
            capture.resolve({ media: new Map([[hash, original]]), unavailable: [] });
            await exporting;

            expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
            expect(getProjectFileIoNativeWrites()).toHaveLength(0);
            expect(notifyUser).toHaveBeenCalledWith('Failed to export project', 'error');
            expect(notifyUser).not.toHaveBeenCalledWith(
                expect.stringContaining('Project exported successfully'),
                'info'
            );
        }
    );

    it('writes the coherent completed snapshot through the real native serializer after a delayed dialog', async () => {
        setProjectFileIoDesktopRuntime(true);
        audioRuntime.captureCachedAudioBuffersForExport.mockResolvedValueOnce(AUDIO_HANDLE_A);
        const projectIdA = projectStore.value?.projectId;
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-after-dialog', beat: 16, name: 'After Dialog' },
        });
        const live = await buildProjectData();
        const tempoChangeId = live?.data.tempoMap?.changes[0]?.id;
        if (!tempoChangeId) {
            throw new Error('Expected the seeded tempo-map entry');
        }
        await updateTempoChange(tempoChangeId, 188);
        dialog.resolve('/tmp/project-a.sourdaw');
        await exporting;

        expect(getProjectFileIoNativeWrites()).toHaveLength(1);
        const written = getProjectFileIoNativeWrites()[0];
        if (!written) {
            throw new Error('Expected native bytes');
        }
        const bundle = await readPortableBundleBytes(written.bytes);
        expect(bundle.entryOrder.at(-1)).toBe('manifest.json');
        expect(bundle.snapshot.meta.projectId).toBe(projectIdA);
        expect(bundle.snapshot.meta.name).toBe('Project A');
        expect(bundle.snapshot.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
        expect(bundle.snapshot.markers).toEqual([
            expect.objectContaining({ id: 'marker-a', beat: 4, name: 'A Marker' }),
        ]);
        expect(bundle.snapshot.tempoMap?.changes).toEqual([expect.objectContaining({ beat: 0, tempo: 111 })]);
        expect(bundle.manifest.assets.flatMap((asset) => asset.bufferIds)).toEqual([AUDIO_BUFFER_A]);
        expect(bundle.manifest.document).toBeDefined();
        expect((await bundle.zip.readEntryBytes(bundle.manifest.document!.path)).byteLength).toBeGreaterThan(0);
        const assetPath = bundle.manifest.assets[0]!.path;
        let decodedSamples = new Float32Array(0);
        const decoder = createFloat32WavStreamDecoder((channels, length) => ({
            copyToChannel(src: Float32Array<ArrayBuffer>, ch: number) {
                if (ch === 0 && channels === 1) {
                    decodedSamples = new Float32Array(length);
                    decodedSamples.set(src);
                }
            },
        }));
        decoder.push(await bundle.zip.readEntryBytes(assetPath));
        decoder.finish();
        expect(Array.from(decodedSamples)).toEqual(Array.from(AUDIO_SAMPLES_A));
    });

    it('refuses export when an unflushed edit occurs during audio capture', async () => {
        const pcm = deferred<Record<string, never>>();
        audioRuntime.captureCachedAudioBuffersForExport.mockReturnValueOnce(pcm.promise);
        setProjectFileIoDesktopRuntime(true);
        queueProjectFileIoSaveDialog(Promise.resolve('/tmp/project-a.sourdaw'));

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(audioRuntime.captureCachedAudioBuffersForExport).toHaveBeenCalledOnce());
        // Mutate the persisted store directly so the Automerge write stays queued/unflushed
        // until isSnapshotCurrent() calls flushAutomergeStorageWrites().
        const currentTempoMap = tempoMapStore.value ?? { changes: [] };
        tempoMapStore.set({
            changes: [...currentTempoMap.changes, { id: 'tempo-unflushed', beat: 8, tempo: 145, curve: 'instant' }],
        });
        expect(countPendingAutomergeStorageWrites()).toBeGreaterThan(0);
        pcm.resolve({});
        await exporting;

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
    });

    it('writes the coherent completed snapshot Blob after Project B replaces the live project during a browser picker', async () => {
        const incoming = await projectBData();
        audioRuntime.captureCachedAudioBuffersForExport.mockResolvedValueOnce(AUDIO_HANDLE_A);
        const projectIdA = projectStore.value?.projectId;
        const picker = deferred<FileSystemFileHandle>();
        const chunks: BlobPart[] = [];
        const write = vi.fn((data: FileSystemWriteChunkType) => {
            chunks.push(data as BlobPart);
            return Promise.resolve();
        });
        const close = vi.fn(() => Promise.resolve());
        const abort = vi.fn(() => Promise.resolve());
        const writable: FileSystemWritableFileStream = Object.assign(new WritableStream(), {
            abort,
            close,
            seek: vi.fn((_position: number) => Promise.resolve()),
            truncate: vi.fn((_size: number) => Promise.resolve()),
            write,
        });
        const showSaveFilePicker = vi.fn(() => picker.promise);
        vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(showSaveFilePicker).toHaveBeenCalledOnce());
        await switchToProjectB(incoming);
        picker.resolve(createBrowserFileHandle(writable));
        await exporting;

        expect(write).toHaveBeenCalled();
        expect(close).toHaveBeenCalledOnce();
        expect(abort).not.toHaveBeenCalled();
        const bundle = await readPortableBundleBlob(new Blob(chunks, { type: 'application/octet-stream' }));
        expect(bundle.entryOrder.at(-1)).toBe('manifest.json');
        expect(bundle.snapshot.meta.projectId).toBe(projectIdA);
        expect(bundle.snapshot.meta.name).toBe('Project A');
        expect(bundle.snapshot.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
        expect(bundle.snapshot.markers).toEqual([
            expect.objectContaining({ id: 'marker-a', beat: 4, name: 'A Marker' }),
        ]);
        expect(bundle.snapshot.tempoMap?.changes).toEqual([expect.objectContaining({ beat: 0, tempo: 111 })]);
        expect(bundle.manifest.assets.flatMap((asset) => asset.bufferIds)).toEqual([AUDIO_BUFFER_A]);
        expect(bundle.manifest.document).toBeDefined();
        expect((await bundle.zip.readEntryBytes(bundle.manifest.document!.path)).byteLength).toBeGreaterThan(0);
        const browserAssetPath = bundle.manifest.assets[0]!.path;
        let browserDecodedSamples = new Float32Array(0);
        const browserDecoder = createFloat32WavStreamDecoder((channels, length) => ({
            copyToChannel(src: Float32Array<ArrayBuffer>, ch: number) {
                if (ch === 0 && channels === 1) {
                    browserDecodedSamples = new Float32Array(length);
                    browserDecodedSamples.set(src);
                }
            },
        }));
        browserDecoder.push(await bundle.zip.readEntryBytes(browserAssetPath));
        browserDecoder.finish();
        expect(Array.from(browserDecodedSamples)).toEqual(Array.from(AUDIO_SAMPLES_A));
    });
});
