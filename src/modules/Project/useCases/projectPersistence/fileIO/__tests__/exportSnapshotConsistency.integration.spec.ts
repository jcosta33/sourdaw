import { change, clone, merge, type Doc } from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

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
    originalBytes: vi.fn(() => Promise.resolve()),
    saveDurability: vi.fn(() => Promise.resolve()),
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
        ensureCachedAudioBuffersDurable: async (
            ...input: Parameters<typeof actual.ensureCachedAudioBuffersDurable>
        ) => {
            await stages.saveDurability();
            return actual.ensureCachedAudioBuffersDurable(...input);
        },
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
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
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
import { fillTransportRegisteredPorts } from '#/app/__tests__/fillTransportRegisteredPorts';
import { getProductionCommandHandlerMaps } from '#/app/getProductionCommandHandlerMaps';
import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import {
    installNativePreparationWorker,
    settleNativePreparationWorkers,
} from '#/helpers/__tests__/nativePreparationWorker';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { trackStore } from '#/modules/Arrangement/stores';
import {
    getAutomationParameterRange,
    getAutomationParameterUnavailableReason,
    setArrangementEventBus,
} from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    clearRuntimeCachedAudioBuffers,
    configureDurableAudioBufferOwnership,
    discardDecodedAudioFile,
    ensureCachedAudioBuffersDurable,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { setAutomationParameterRangeResolver } from '#/modules/Automation/useCases';
import { configureCollaborationAssetOwner } from '#/modules/Collaboration/ports';
import { clearHandlerRegistry } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppAction,
    isAppActionCommittedError,
    registerProductionCommandHandlers,
    resetActionReplayAuthority,
} from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    branchSwitchTransport,
    captureProjectRevision,
    createCrdtDoc,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { tempoMapStore } from '#/modules/Transport/stores';
import { addTempoChange, updateTempoChange } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { deriveDeterministicProjectId, type ProjectData } from '../../../../models/ProjectData';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { projectStore } from '../../../../stores/projectStore';
import { reportProjectLoadFailure } from '../../../reportProjectLoadFailure';
import { collectDurableOwnedAudioBufferIds } from '../../durableOwnership/collectDurableOwnedAudioBufferIds';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../../saveProject/__tests__/multiDatabaseIndexedDb';
import { captureExternalPluginStates } from '../../saveProject/captureExternalPluginStates';
import { saveProject } from '../../saveProject/saveProject';
import { applyImportedProjectData } from '../applyImportedProjectData';
import { buildProjectData } from '../buildProjectData';
import { exportProjectFile } from '../exportProjectFile';

const AUDIO_BUFFER_A = 'buffer-a';
const PCM_A = new Float32Array([0.25, -0.5, 0.75, 0]);
const ORIGINAL_HASH = 'sha256:50497fa19a4d5a1db72d6ead883f6f54572a12f6f170abc4f1932273770f4274';
const YEAST_DEVICE_ID = 'yeast-1';

const SETLIST_SENTENCE =
    'Setlist and Loop Station setups are not included in the exported project file — they stay in this live session only.';
const CHANGES_SENTENCE =
    'Changes made during the export are not in it — the file holds the project from when the export began.';
const LOAD_FAILED = 'Project not exported — it did not load completely. Reload and try again.';
const NOT_READY = 'Project not exported — it is still loading. Try again in a moment.';
const NEEDS_REPAIR = 'Project not exported — the project needs repair first.';
const OPENED_ELSEWHERE = 'Project not exported — another project or branch was opened before the file was ready.';
const TOO_LARGE = 'Project not exported — it holds too much audio for one project file.';
const FAILED = 'Failed to export project';

const successMessage = (fileName: string): string => `Project exported to "${fileName}". ${SETLIST_SENTENCE}`;
const successWithChangesMessage = (fileName: string): string => `${successMessage(fileName)} ${CHANGES_SENTENCE}`;

function deferred<Value>(): {
    promise: Promise<Value>;
    resolve: (value: Value) => void;
    reject: (reason: unknown) => void;
} {
    return Promise.withResolvers<Value>();
}

type Stage = keyof typeof stages;

/** Holds the next pass through one export stage until `release` or `fail`. */
function pauseAt(stage: Stage) {
    const gate = deferred<void>();
    stages[stage].mockClear();
    stages[stage].mockImplementationOnce(() => gate.promise);
    return {
        // A real save or pack runs before the stage; the 1 s default ran out on a loaded machine.
        reached: () => vi.waitFor(() => expect(stages[stage]).toHaveBeenCalled(), { timeout: 4_000 }),
        release: () => gate.resolve(),
        fail: (reason: unknown) => gate.reject(reason),
    };
}

function createAudioBuffer(samples: Float32Array): AudioBuffer {
    const channel = new Float32Array(samples);
    return {
        copyFromChannel: (destination, _channelNumber, startInChannel = 0) => {
            destination.set(channel.subarray(startInChannel, startInChannel + destination.length));
        },
        copyToChannel: (source, _channelNumber, startInChannel = 0) => {
            channel.set(source, startInChannel);
        },
        duration: channel.length / 48_000,
        getChannelData: () => channel,
        length: channel.length,
        numberOfChannels: 1,
        sampleRate: 48_000,
    };
}

function encodeFloat32(values: Float32Array): string {
    const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary);
}

function exportedPcm(samples: Float32Array) {
    return { sampleRate: 48_000, numberOfChannels: 1, channelData: [encodeFloat32(samples)] };
}

async function cacheDurably(bufferId: string, samples: Float32Array): Promise<void> {
    cacheAudioBuffer({ bufferId, buffer: createAudioBuffer(samples) });
    const receipt = await ensureCachedAudioBuffersDurable([bufferId]);
    if (receipt.status !== 'durable') {
        throw new Error(`Expected ${bufferId} to be stored`);
    }
    receipt.release();
}

async function addAudioClip(input: {
    id: string;
    startBeat: number;
    audioBufferId: string;
    assetHash?: string;
}): Promise<void> {
    await executeAppAction({
        type: 'addClip',
        payload: {
            trackId: 'track-a',
            endBeat: input.startBeat + 4,
            name: input.id,
            type: 'audio',
            ...input,
        },
    });
}

/** jsdom has no audio graph: the device reaches the document, then building its
 * live strip fails. */
async function addYeastDevice(trackId: string): Promise<void> {
    await expect(
        executeAppAction({ type: 'addDevice', payload: { trackId, deviceType: 'yeast', deviceId: YEAST_DEVICE_ID } })
    ).rejects.toSatisfy(isAppActionCommittedError);
}

async function addMarker(markerId: string, beat: number): Promise<void> {
    await executeAppAction({ type: 'addMarker', payload: { markerId, beat, name: markerId, color: '#aa0000' } });
}

async function seedProjectA(): Promise<void> {
    expect(await newProject('Project A')).toBe(true);
    await executeAppAction({
        type: 'addTrack',
        payload: { id: 'track-a', name: 'A Track', kind: 'audio', select: false },
    });
    await cacheDurably(AUDIO_BUFFER_A, PCM_A);
    await addAudioClip({ id: 'clip-a', startBeat: 0, audioBufferId: AUDIO_BUFFER_A });
    await addMarker('marker-a', 4);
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

function decodeFile(bytes: Uint8Array): ProjectData {
    return JSON.parse(new TextDecoder().decode(bytes));
}

function exportedFile(index = 0): ProjectData {
    const written = getProjectFileIoNativeWrites()[index];
    if (!written) {
        throw new Error('Expected an exported file');
    }
    return decodeFile(written.bytes);
}

function withoutTimestamp(data: ProjectData): ProjectData {
    return { ...data, meta: { ...data.meta, updatedAt: 0 } };
}

function exportToDesktopPath(path = '/tmp/project-a.sourdaw'): ReturnType<typeof exportProjectFile> {
    setProjectFileIoDesktopRuntime(true);
    queueProjectFileIoSaveDialog(Promise.resolve(path));
    return exportProjectFile();
}

function createBrowserFileHandle(write: (data: FileSystemWriteChunkType) => Promise<void>): FileSystemFileHandle {
    const name = 'Project_A.sourdaw';
    const writable: FileSystemWritableFileStream = Object.assign(new WritableStream(), {
        abort: () => Promise.resolve(),
        close: () => Promise.resolve(),
        seek: (_position: number) => Promise.resolve(),
        truncate: (_size: number) => Promise.resolve(),
        write,
    });
    const handle: FileSystemFileHandle = {
        kind: 'file',
        name,
        createSyncAccessHandle: (): Promise<FileSystemSyncAccessHandle> =>
            Promise.reject(new Error('Synchronous access is not supported by this test fixture')),
        createWritable: () => Promise.resolve(writable),
        getFile: () => Promise.resolve(new File([], name)),
        isSameEntry: (other) => Promise.resolve(other === handle),
        queryPermission: (): Promise<PermissionState> => Promise.resolve<PermissionState>('denied'),
        requestPermission: (): Promise<PermissionState> => Promise.resolve<PermissionState>('denied'),
    };
    return handle;
}

/** The browser save picker, recording the Blob it is asked to write. */
function stubBrowserPicker() {
    const write = vi.fn((_data: FileSystemWriteChunkType) => Promise.resolve());
    const showSaveFilePicker = vi.fn(() => Promise.resolve(createBrowserFileHandle(write)));
    vi.stubGlobal('showSaveFilePicker', showSaveFilePicker);
    return {
        write,
        showSaveFilePicker,
        readFile: async (): Promise<ProjectData> => {
            const blob = write.mock.calls[0]?.[0];
            if (!(blob instanceof Blob)) {
                throw new TypeError('Expected the browser writer to receive a Blob');
            }
            return JSON.parse(await blob.text());
        },
    };
}

const idleTransport = { isIdle: () => true, stop: () => Promise.resolve() };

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
        registerDeviceEnginePorts();
        registerProjectLifecycle();
        registerProjectSlotProjections();
        registerSupportingServicePorts();
        fillTransportRegisteredPorts();
        setAutomationParameterRangeResolver(getAutomationParameterRange, getAutomationParameterUnavailableReason);
        clearHandlerRegistry();
        registerProductionCommandHandlers(getProductionCommandHandlerMaps({ canMutateBranchMetadata: () => true }));
        clearUndoHistory();
        resetActionReplayAuthority();
        setArrangementEventBus({ emit: () => Promise.resolve() });
        configureCollaborationAssetOwner({ captureOwnerId: () => projectStore.value?.projectId ?? '' });
        configureDurableAudioBufferOwnership(collectDurableOwnedAudioBufferIds);
        projectOriginalMediaPort.configure({
            capture: originalMediaRuntime.captureProjectOriginalMedia,
            restore: async () => undefined,
            activate: async () => undefined,
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        branchSwitchTransport.configure(idleTransport);
        resetProjectFileIoFixture();
        originalMediaRuntime.captureProjectOriginalMedia.mockReset();
        originalMediaRuntime.captureProjectOriginalMedia.mockImplementation(
            async (_projectId: string, hashes: readonly string[]) => {
                await stages.originals();
                const media = new Map<string, Blob>();
                for (const hash of hashes) {
                    const original = new Blob(['original source bytes']);
                    vi.spyOn(original, 'arrayBuffer').mockImplementation(async () => {
                        await stages.originalBytes();
                        return new TextEncoder().encode('original source bytes').buffer;
                    });
                    media.set(hash, original);
                }
                return { media, unavailable: [] };
            }
        );
        for (const stage of Object.values(stages)) {
            stage.mockReset();
            stage.mockImplementation(() => Promise.resolve());
        }
        agentProjectRepairStateStore.set(null);
        await seedProjectA();
        vi.mocked(notifyUser).mockClear();
    });

    afterEach(async () => {
        await settleNativePreparationWorkers();
        stopActiveAutoSave();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        Container.clear();
        configureAutomergeStoragePort(null);
        closeBranchManager();
        removeCrdtDoc('branch_peer');
        removeCrdtDoc('root');
        agentProjectRepairStateStore.set(null);
        projectLoadFailureStore.set(null);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('writes the whole project with its exact PCM and names the file', async () => {
        await expect(exportToDesktopPath()).resolves.toBe('written');

        const data = exportedFile();
        expect(data.meta.name).toBe('Project A');
        expect(data.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
        expect(data.markers).toEqual([expect.objectContaining({ id: 'marker-a', beat: 4 })]);
        expect(data.tempoMap?.changes).toEqual([expect.objectContaining({ beat: 0, tempo: 111 })]);
        expect(data.audioBuffers).toEqual({ [AUDIO_BUFFER_A]: exportedPcm(PCM_A) });
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('project-a.sourdaw'), 'info');
    });

    it('leaves the project untouched', async () => {
        await addMarker('marker-unsynced', 8);
        flushAutomergeStorageWrites();
        const before = captureProjectRevision();

        await exportToDesktopPath();

        expect(captureProjectRevision()).toBe(before);
        const data = exportedFile();
        const active = data.arrangements?.find((entry) => entry.id === data.activeArrangementId);
        expect(active?.markers?.markers.map((marker) => marker.id)).toEqual(['marker-a', 'marker-unsynced']);
    });

    it('refuses to build a project whose own flush queued a further write', async () => {
        onTestFinished(setupProjectionBridge());
        const state = trackStore.value;
        if (!state) {
            throw new Error('Expected the seeded tracks');
        }
        // Knead rebuilds its store from the tracks slot, so committing this pending write queues another.
        const kneadState = { blobs: [], retuneSpeedMs: 40, humanizePercent: 0, formantPreserve: true };
        trackStore.set({
            ...state,
            tracks: state.tracks.map((track) => ({
                ...track,
                clips: track.clips.map((clip) => (clip.id === 'clip-a' ? { ...clip, kneadState } : clip)),
            })),
        });

        await expect(buildProjectData()).resolves.toBeNull();
        await expect(buildProjectData()).resolves.not.toBeNull();
    });

    it('keeps edited and deleted clips and their PCM, resident or stored only, while audio is packed', async () => {
        const resident = new Float32Array([0.125, 0.5]);
        const stored = new Float32Array([-0.25, 1]);
        await cacheDurably('buffer-resident', resident);
        await cacheDurably('buffer-stored', stored);
        await addAudioClip({ id: 'clip-resident', startBeat: 4, audioBufferId: 'buffer-resident' });
        await addAudioClip({ id: 'clip-stored', startBeat: 8, audioBufferId: 'buffer-stored' });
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
        audio.release();
        await exporting;

        const data = exportedFile();
        const clips = data.arrangement.tracks.find((track) => track.id === 'track-a')?.clips;
        expect(clips?.map((clip) => [clip.id, clip.name])).toEqual([
            ['clip-a', 'clip-a'],
            ['clip-resident', 'clip-resident'],
            ['clip-stored', 'clip-stored'],
        ]);
        expect(data.audioBuffers).toEqual({
            [AUDIO_BUFFER_A]: exportedPcm(PCM_A),
            'buffer-resident': exportedPcm(resident),
            'buffer-stored': exportedPcm(stored),
        });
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
        await exporting;

        expect(exportedFile().tempoMap?.changes).toEqual([expect.objectContaining({ tempo: 111 })]);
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
        await exporting;

        expect((await picker.readFile()).markers).toHaveLength(1);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('Project_A.sourdaw'), 'info');
    });

    it('writes the file when a save is refused while audio is packed', async () => {
        await addAudioClip({ id: 'clip-lost', startBeat: 4, audioBufferId: 'buffer-never-cached' });
        flushAutomergeStorageWrites();
        installNativePreparationWorker();
        const picker = stubBrowserPicker();
        const audio = pauseAt('audio');

        const exporting = exportProjectFile();
        await audio.reached();
        const before = captureProjectRevision();
        expect(await saveProject()).toBe(false);
        expect(captureProjectRevision()).not.toBe(before);
        vi.mocked(notifyUser).mockClear();
        audio.release();
        await exporting;

        expect((await picker.readFile()).audioBuffers).toEqual({ [AUDIO_BUFFER_A]: exportedPcm(PCM_A) });
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(
            'Project exported to "Project_A.sourdaw", but 1 audio file could not be bundled — the project may not play back correctly on another machine.',
            'warning'
        );
    });

    it('leaves a collaborator change applied during packing out of the file', async () => {
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        const local = getCrdtDoc<{ projectMeta: { name: string } }>('root');
        if (!local) {
            throw new Error('Expected a live root document');
        }
        const remote = change(clone(local, 'bbbbbbbbbbbbbbbb'), (draft) => {
            draft.projectMeta.name = 'Renamed by a collaborator';
        });
        const merged: Doc<unknown> = merge(clone(local), remote);
        replaceCrdtDocInLineage({ id: 'root', doc: merged });
        audio.release();
        await exporting;

        expect(exportedFile().meta.name).toBe('Project A');
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('writes the earlier state after an edit during the final original media read', async () => {
        await addAudioClip({
            id: 'original-clip',
            startBeat: 4,
            audioBufferId: AUDIO_BUFFER_A,
            assetHash: ORIGINAL_HASH,
        });
        flushAutomergeStorageWrites();
        const bytes = pauseAt('originalBytes');

        const exporting = exportToDesktopPath();
        await bytes.reached();
        await addMarker('marker-during-original-read', 12);
        bytes.release();
        await exporting;

        expect(originalMediaRuntime.captureProjectOriginalMedia).toHaveBeenCalledWith(
            projectStore.value?.projectId,
            [ORIGINAL_HASH],
            expect.any(Function)
        );
        expect(exportedFile().markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('never mixes two versions of the project in one file', async () => {
        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'track-midi', name: 'Keys', kind: 'midi', select: false },
        });
        await addYeastDevice('track-midi');
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'chord-1', type: 'chord', name: 'Chord', deviceId: YEAST_DEVICE_ID },
        });
        await executeAppAction({
            type: 'addAutomationLane',
            payload: { trackId: 'track-a', parameterId: 'pan', parameterName: 'Pan', laneId: 'lane-pan' },
        });
        await addAudioClip({
            id: 'original-clip',
            startBeat: 4,
            audioBufferId: AUDIO_BUFFER_A,
            assetHash: ORIGINAL_HASH,
        });
        flushAutomergeStorageWrites();
        await exportToDesktopPath('/tmp/undisturbed.sourdaw');
        const undisturbed = exportedFile(0);
        // Reading the project for the file is not an edit made during the export.
        expect(notifyUser).toHaveBeenLastCalledWith(successMessage('undisturbed.sourdaw'), 'info');
        const tempoChangeId = undisturbed.tempoMap?.changes[0]?.id;
        if (!tempoChangeId) {
            throw new Error('Expected the seeded tempo-map entry');
        }

        const audio = pauseAt('audio');
        const originals = pauseAt('originals');
        const bytes = pauseAt('originalBytes');
        const exporting = exportToDesktopPath('/tmp/disturbed.sourdaw');
        await audio.reached();
        await executeAppAction({ type: 'renameClip', payload: { clipId: 'clip-a', name: 'Renamed later' } });
        await updateTempoChange(tempoChangeId, 177);
        audio.release();
        await originals.reached();
        await executeAppAction({
            type: 'addAutomationPoint',
            payload: { laneId: 'lane-pan', beat: 2, value: 0.25 },
        });
        await addMarker('marker-later', 12);
        originals.release();
        await bytes.reached();
        await executeAppAction({
            type: 'addYeastProcessor',
            payload: { processorId: 'arp-1', type: 'arpeggiator', name: 'Arpeggiator', deviceId: YEAST_DEVICE_ID },
        });
        bytes.release();
        await exporting;

        expect(undisturbed.yeast).toMatchObject({ racks: { [YEAST_DEVICE_ID]: { processors: [{ id: 'chord-1' }] } } });
        expect(withoutTimestamp(exportedFile(1))).toEqual(withoutTimestamp(undisturbed));
    });

    it.each([
        { moment: 'audio packing', stage: 'audio' as const },
        { moment: 'the final original media read', stage: 'originalBytes' as const },
    ])('writes no file when another project is opened during $moment', async ({ stage }) => {
        await addAudioClip({
            id: 'original-clip',
            startBeat: 4,
            audioBufferId: AUDIO_BUFFER_A,
            assetHash: ORIGINAL_HASH,
        });
        flushAutomergeStorageWrites();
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

    it('writes the snapshot when a peer’s new branch document arrives while audio is packed', async () => {
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        // What a sync does: a document joins the set, and nothing here moves.
        createCrdtDoc('branch_peer');
        audio.release();
        await expect(exporting).resolves.toBe('written');

        expect(exportedFile().markers.map((marker) => marker.id)).toEqual(['marker-a']);
        // The new document is a change to the project that the file does not hold.
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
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

    it('says the project is still loading when a load begins while plugin state is captured', async () => {
        vi.mocked(captureExternalPluginStates).mockImplementationOnce(async () => {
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
        vi.mocked(captureExternalPluginStates).mockImplementationOnce(async () => {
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

    it.each([
        // A failed replacement can leave `loading` set: the failure is still what the user hears.
        { flag: 'left loading set', loading: true },
        { flag: 'cleared loading', loading: false },
    ])('writes no file when the last load failed, emptied the stores and $flag', async ({ loading }) => {
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        // Reporting the failure clears `loading`, so the flag a failed replacement
        // leaves behind is set after it.
        reportProjectLoadFailure({ message: 'The project could not be opened', projectName: 'Project A' });
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected an open project');
        }
        projectStore.set({ ...project, loading });
        expect(projectStore.value?.loading).toBe(loading);

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoSaveDialogCallCount()).toBe(0);
        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(LOAD_FAILED, 'error');
    });

    it.each(['audio', 'originalBytes'] as const)(
        'writes no file when the project needs repair during the %s stage',
        async (stage) => {
            await addAudioClip({
                id: 'original-clip',
                startBeat: 4,
                audioBufferId: AUDIO_BUFFER_A,
                assetHash: ORIGINAL_HASH,
            });
            flushAutomergeStorageWrites();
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
        }
    );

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

    it('says the project needs repair when it already does', async () => {
        requireRepair();

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NEEDS_REPAIR, 'error');
    });

    it('says the project is still loading while its identity is pending', async () => {
        const project = projectStore.value;
        if (!project) {
            throw new Error('Expected an open project');
        }
        projectStore.set({ ...project, identityMigrationPending: true });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(NOT_READY, 'error');
    });

    it('names a failure to pack the audio', async () => {
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        audio.fail(new RangeError('Invalid array length'));
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(FAILED, 'error');
    });

    it('says one project file cannot hold the audio when serializing it overflows', async () => {
        const stringify = JSON.stringify;
        vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
            if (space === 2) {
                throw new RangeError('Invalid string length');
            }
            return stringify(value, replacer, space);
        });

        await expect(exportToDesktopPath()).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(TOO_LARGE, 'error');
    });

    it('shows nothing when the save dialog is cancelled', async () => {
        setProjectFileIoDesktopRuntime(true);
        queueProjectFileIoSaveDialog(Promise.resolve(null));

        await expect(exportProjectFile()).resolves.toBe('cancelled');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).not.toHaveBeenCalled();
    });

    /** The engine refusing to build a string as long as the audio needs. */
    function failStringBuilding(): void {
        vi.stubGlobal('btoa', () => {
            throw new RangeError('Invalid string length');
        });
    }

    it.each([
        ['resident', [AUDIO_BUFFER_A]],
        ['stored', []],
    ])('writes no file when %s audio is too long to encode', async (_where, retainedIds) => {
        await clearRuntimeCachedAudioBuffers({ retainedIds });
        const audio = pauseAt('audio');

        const exporting = exportToDesktopPath();
        await audio.reached();
        failStringBuilding();
        audio.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(TOO_LARGE, 'error');
    });

    it('writes no file when an original source file is too long to encode', async () => {
        await addAudioClip({
            id: 'original-clip',
            startBeat: 4,
            audioBufferId: AUDIO_BUFFER_A,
            assetHash: ORIGINAL_HASH,
        });
        flushAutomergeStorageWrites();
        const bytes = pauseAt('originalBytes');

        const exporting = exportToDesktopPath();
        await bytes.reached();
        failStringBuilding();
        bytes.release();
        await expect(exporting).resolves.toBe('refused');

        expect(getProjectFileIoNativeWrites()).toHaveLength(0);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(TOO_LARGE, 'error');
    });

    it('lets a running save finish', async () => {
        await addMarker('marker-unsaved', 8);
        flushAutomergeStorageWrites();
        installNativePreparationWorker();
        const durability = pauseAt('saveDurability');

        const saving = saveProject();
        await durability.reached();
        await exportToDesktopPath();
        durability.release();

        expect(await saving).toBe(true);
    });

    it('writes the completed snapshot after edits made while the save dialog is open', async () => {
        setProjectFileIoDesktopRuntime(true);
        const dialog = deferred<string | null>();
        queueProjectFileIoSaveDialog(dialog.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(getProjectFileIoSaveDialogCallCount()).toBe(1));
        await addMarker('marker-after-dialog', 16);
        dialog.resolve('/tmp/project-a.sourdaw');
        await exporting;

        expect(exportedFile().markers.map((marker) => marker.id)).toEqual(['marker-a']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successWithChangesMessage('project-a.sourdaw'), 'info');
    });

    it('writes the completed snapshot Blob after Project B replaces the live project during a browser picker', async () => {
        const incoming = await projectBData();
        const projectIdA = projectStore.value?.projectId;
        const picker = stubBrowserPicker();
        const choice = deferred<FileSystemFileHandle>();
        picker.showSaveFilePicker.mockReturnValueOnce(choice.promise);

        const exporting = exportProjectFile();
        await vi.waitFor(() => expect(picker.showSaveFilePicker).toHaveBeenCalledOnce());
        await switchToProjectB(incoming);
        vi.mocked(notifyUser).mockClear();
        choice.resolve(createBrowserFileHandle(picker.write));
        await exporting;

        const data = await picker.readFile();
        expect(data.meta.projectId).toBe(projectIdA);
        expect(data.arrangement.tracks.map((track) => track.name)).toEqual(['Master', 'A Track']);
        expect(notifyUser).toHaveBeenCalledExactlyOnceWith(successMessage('Project_A.sourdaw'), 'info');
    });
});
