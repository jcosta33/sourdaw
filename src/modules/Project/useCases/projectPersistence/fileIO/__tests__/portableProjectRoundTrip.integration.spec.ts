import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resetProjectFileIoFixture, setProjectFileIoDesktopRuntime } = await vi.hoisted(
    async () => import('../../../../repositories/__tests__/projectFileIoTestFixture')
);

const readPause = vi.hoisted(() => ({
    wait: null as (() => Promise<void>) | null,
}));

const capturedFile = vi.hoisted(() => ({
    blob: null as Blob | null,
    media: new Map<string, Blob>(),
    restored: new Map<string, Uint8Array>(),
    activated: [] as string[],
}));

vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...actual,
        openCachedAudioBufferExport: (input: Parameters<typeof actual.openCachedAudioBufferExport>[0]) => {
            const opened = actual.openCachedAudioBufferExport(input);
            return {
                release: opened.release,
                exportBuffers: async () => {
                    const buffers = await opened.exportBuffers();
                    const reader = buffers['buf-snapshot'];
                    if (reader && readPause.wait) {
                        const wait = readPause.wait;
                        buffers['buf-snapshot'] = {
                            ...reader,
                            readChannelSlice: async (channel, start, count) => {
                                await wait();
                                return reader.readChannelSlice(channel, start, count);
                            },
                        };
                    }
                    return buffers;
                },
            };
        },
        getAudioContext: () => ({
            createBuffer: (numberOfChannels: number, length: number, sampleRate: number) => {
                const channels = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
                return {
                    sampleRate,
                    numberOfChannels,
                    length,
                    duration: length / sampleRate,
                    getChannelData: (ch: number) => channels[ch]!,
                    copyFromChannel: (dest: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
                        dest.set(channels[ch]!.subarray(offset, offset + dest.length));
                    },
                    copyToChannel: (src: Float32Array<ArrayBuffer>, ch: number, offset = 0) => {
                        channels[ch]!.set(src, offset);
                    },
                } as AudioBuffer;
            },
        }),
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
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn(() => Promise.resolve(true)) }));
vi.mock('../../saveProject/captureExternalPluginStates', () => ({
    captureExternalPluginStates: vi.fn(() => Promise.resolve({ rejectedPlugins: [] })),
}));
vi.mock('../../../fileDialog', () => ({
    pickFiles: vi.fn(() => {
        if (!capturedFile.blob) {
            return Promise.resolve(null);
        }
        return Promise.resolve([new File([capturedFile.blob], 'roundtrip.sourdaw')]);
    }),
}));
vi.mock('#/utils/downloadFile', () => ({
    downloadBlob: vi.fn((blob: Blob) => {
        capturedFile.blob = blob;
    }),
}));

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { registerProjectLifecycle } from '#/app/registerProjectLifecycle';
import { registerSupportingServicePorts } from '#/app/registerSupportingServicePorts';
import { hashBytesSha256 } from '#/infra/archive/contentHash';
import { blobToRandomAccessZipSource, readRandomAccessZip } from '#/infra/archive/readRandomAccessZip';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import { trackStore, type MarkerStoreState } from '#/modules/Arrangement/stores';
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    captureCachedAudioBuffersForExport,
    clearCachedAudioBuffers,
    clearRuntimeCachedAudioBuffers,
    configureDurableAudioBufferOwnership,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority, undo } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import {
    captureProjectRootIdentity,
    getCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { readPortableBundleBlob } from '../../../../__tests__/portableBundleTestHelper';
import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { missingMediaStore } from '../../../../stores/missingMediaStore';
import { projectStore } from '../../../../stores/projectStore';
import { stopActiveAutoSave } from '../../helpers/stopActiveAutoSave';
import { newProject } from '../../newProject';
import { setProjectIdentityTransitionDependencies } from '../../projectIdentityTransitionDependencies';
import { installMultiDatabaseIndexedDb } from '../../saveProject/__tests__/multiDatabaseIndexedDb';
import { exportProjectFile } from '../exportProjectFile';
import { pickAndImportProjectFile } from '../pickAndImportProjectFile';

function makeAudioBuffer(samples: Float32Array, sampleRate = 48_000): AudioBuffer {
    return {
        sampleRate,
        numberOfChannels: 1,
        length: samples.length,
        duration: samples.length / sampleRate,
        getChannelData: () => samples,
        copyFromChannel: (dest: Float32Array<ArrayBuffer>, _ch: number, offset = 0) => {
            dest.set(samples.subarray(offset, offset + dest.length));
        },
        copyToChannel: (src: Float32Array<ArrayBuffer>, _ch: number, offset = 0) => {
            samples.set(src, offset);
        },
    } as AudioBuffer;
}

describe('portableProjectRoundTrip integration', () => {
    let activeIdb: ReturnType<typeof installMultiDatabaseIndexedDb>;

    async function clearAudioIdbStores(): Promise<void> {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('sourdaw-audio', 5);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('Failed to open sourdaw-audio IDB'));
        });
        try {
            if (!database.objectStoreNames.contains('buffers') || !database.objectStoreNames.contains('bufferMeta')) {
                return;
            }
            const transaction = database.transaction(['buffers', 'bufferMeta'], 'readwrite');
            transaction.objectStore('buffers').clear();
            transaction.objectStore('bufferMeta').clear();
            await new Promise<void>((resolve, reject) => {
                transaction.oncomplete = () => resolve();
                transaction.onabort = () => reject(transaction.error ?? new Error('IDB clear aborted'));
                transaction.onerror = () => reject(transaction.error ?? new Error('IDB clear failed'));
            });
        } finally {
            database.close();
        }
    }

    beforeEach(async () => {
        capturedFile.blob = null;
        capturedFile.media.clear();
        capturedFile.restored.clear();
        capturedFile.activated.length = 0;

        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
            if (value instanceof Blob) {
                return value.slice(0, value.size, value.type);
            }
            const cloned: unknown = nativeClone(value);
            if (
                typeof value === 'object' &&
                value !== null &&
                'channelBlobs' in value &&
                Array.isArray(value.channelBlobs) &&
                typeof cloned === 'object' &&
                cloned !== null
            ) {
                Reflect.set(
                    cloned,
                    'channelBlobs',
                    value.channelBlobs.map((item: unknown) => (item instanceof Blob ? item.slice() : item))
                );
            }
            return cloned;
        });
        configureDurableAudioBufferOwnership(() => Promise.resolve([]));
        vi.stubGlobal(
            'AudioBuffer',
            class TestAudioBuffer {
                readonly sampleRate: number;
                readonly numberOfChannels: number;
                readonly length: number;
                readonly duration: number;
                private readonly channels: Float32Array[];
                constructor(init: { numberOfChannels?: number; length: number; sampleRate: number }) {
                    this.numberOfChannels = init.numberOfChannels ?? 1;
                    this.length = init.length;
                    this.sampleRate = init.sampleRate;
                    this.duration = init.length / init.sampleRate;
                    this.channels = Array.from({ length: this.numberOfChannels }, () => new Float32Array(init.length));
                }
                getChannelData(ch: number): Float32Array {
                    return this.channels[ch]!;
                }
                copyFromChannel(dest: Float32Array<ArrayBuffer>, ch: number, offset = 0): void {
                    dest.set(this.channels[ch]!.subarray(offset, offset + dest.length));
                }
                copyToChannel(src: Float32Array<ArrayBuffer>, ch: number, offset = 0): void {
                    this.channels[ch]!.set(src, offset);
                }
            }
        );
        Container.clear();
        fillAudioEngineToken();
        localStorage.clear();
        activeIdb = installMultiDatabaseIndexedDb();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('portable round-trip bootstrap');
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
            capture: async (_projectId, hashes) => {
                const media = new Map<string, Blob>();
                const unavailable: string[] = [];
                for (const hash of hashes) {
                    const found = capturedFile.media.get(hash);
                    if (found) {
                        media.set(hash, found);
                    } else {
                        unavailable.push(hash);
                    }
                }
                return { media, unavailable };
            },
            restore: async (_projectId, media) => {
                for (const [hash, bytes] of media) {
                    capturedFile.restored.set(hash, bytes);
                }
            },
            activate: async (_projectId, hashes) => {
                capturedFile.activated.push(...hashes);
            },
        });
        setProjectIdentityTransitionDependencies({ leaveCollaborationSession: () => Promise.resolve() });
        resetProjectFileIoFixture();
        setProjectFileIoDesktopRuntime(false);
        vi.mocked(notifyUser).mockClear();
        agentProjectRepairStateStore.set(null);
        missingMediaStore.set({ items: [] });
        await newProject('Portable Round Trip');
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

    it('imports the captured project state when a marker is added during the audio read', async () => {
        const samples = new Float32Array([0.25, -0.5, 0.75, -0.125]);
        cacheAudioBuffer({ bufferId: 'buf-snapshot', buffer: makeAudioBuffer(samples) });
        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'track-snapshot', name: 'Snapshot', kind: 'audio', select: false },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'clip-snapshot',
                trackId: 'track-snapshot',
                startBeat: 0,
                endBeat: 4,
                name: 'Snapshot Clip',
                type: 'audio',
                audioBufferId: 'buf-snapshot',
            },
        });
        await executeAppAction({
            type: 'addMarker',
            payload: { markerId: 'marker-before', beat: 4, name: 'Before', color: '#aa0000' },
        });
        flushAutomergeStorageWrites();

        const reading = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        readPause.wait = () => {
            reading.resolve();
            return resume.promise;
        };

        const exporting = exportProjectFile();
        try {
            const first = await Promise.race([
                reading.promise.then(() => ({ kind: 'reading' as const })),
                exporting.then((outcome) => ({ kind: 'finished' as const, outcome })),
            ]);
            if (first.kind === 'finished') {
                throw new Error(`Export ${first.outcome} before reading audio`);
            }
            expect(capturedFile.blob).toBeNull();
            await executeAppAction({
                type: 'addMarker',
                payload: { markerId: 'marker-after', beat: 8, name: 'After', color: '#0000aa' },
            });
            const root = getCrdtDoc<{ markers: MarkerStoreState }>('root');
            expect(root?.markers.markers).toEqual([
                expect.objectContaining({ id: 'marker-before', beat: 4, name: 'Before', color: '#aa0000' }),
                expect.objectContaining({ id: 'marker-after', beat: 8, name: 'After', color: '#0000aa' }),
            ]);
        } finally {
            resume.resolve();
            readPause.wait = null;
            await exporting;
        }
        await expect(exporting).resolves.toBe('written');
        expect(capturedFile.blob).not.toBeNull();

        clearCachedAudioBuffers();
        await clearAudioIdbStores();
        projectStore.set(null);
        await expect(pickAndImportProjectFile()).resolves.toBe(true);

        const track = trackStore.value?.tracks.find((item) => item.id === 'track-snapshot');
        const clip = track?.clips.find((item) => item.id === 'clip-snapshot');
        expect(clip?.audioBufferId).toBe('buf-snapshot');
        const restoredRoot = getCrdtDoc<{ markers: MarkerStoreState }>('root');
        expect(restoredRoot?.markers.markers).toEqual([
            expect.objectContaining({ id: 'marker-before', beat: 4, name: 'Before', color: '#aa0000' }),
        ]);
        const restored = getCachedAudioBuffer({ bufferId: 'buf-snapshot' });
        expect(Array.from(restored?.getChannelData(0) ?? [])).toEqual(Array.from(samples));
    });

    it('exports and re-imports active, alternative, inactive-arrangement, frozen, and original media with zero missing assets', async () => {
        const activeSamples = new Float32Array([0.1, 0.2, -0.3, 0.4]);
        const activeAltSamples = new Float32Array([0.3, -0.1, 0.2, -0.4]);
        const activeFrozenSamples = new Float32Array([0.5, -0.5, 0.25, -0.25]);
        const altSamples = new Float32Array([-0.5, 0.25, -0.125, 0.75]);
        const frozenSamples = new Float32Array([0.9, -0.9, 0.45, -0.45]);
        const originalBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const originalHash = hashBytesSha256(originalBytes);
        capturedFile.media.set(originalHash, new Blob([originalBytes]));
        const createdAt = projectStore.value?.createdAt;
        if (createdAt === undefined) {
            throw new Error('Expected open project createdAt');
        }

        cacheAudioBuffer({ bufferId: 'buf-active', buffer: makeAudioBuffer(activeSamples) });
        cacheAudioBuffer({ bufferId: 'buf-active-alt', buffer: makeAudioBuffer(activeAltSamples) });
        cacheAudioBuffer({
            bufferId: 'buf-active-frozen',
            buffer: makeAudioBuffer(activeFrozenSamples),
            freezeProjectId: createdAt,
        });
        cacheAudioBuffer({ bufferId: 'buf-alt', buffer: makeAudioBuffer(altSamples) });
        cacheAudioBuffer({
            bufferId: 'buf-frozen',
            buffer: makeAudioBuffer(frozenSamples),
            freezeProjectId: createdAt,
        });

        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'track-1', name: 'Audio 1', kind: 'audio', select: false },
        });
        await executeAppAction({
            type: 'addClip',
            payload: {
                id: 'clip-active',
                trackId: 'track-1',
                startBeat: 0,
                endBeat: 4,
                name: 'Active Clip',
                type: 'audio',
                audioBufferId: 'buf-active',
                assetHash: originalHash,
            },
        });
        const currentArr = arrangementStore.value!;
        const liveTrackState = trackStore.value!;
        const activeTrack = liveTrackState.tracks.find((t) => t.id === 'track-1');
        const altId = activeTrack?.activeAlternativeId ?? 'alt-1';
        const updatedActiveTracks = liveTrackState.tracks.map((track) => {
            if (track.id !== 'track-1') {
                return track;
            }
            return {
                ...track,
                frozen: true,
                freezeState: { status: 'frozen' as const, frozenBufferId: 'buf-active-frozen' },
                alternatives: [
                    ...track.alternatives,
                    {
                        id: `${altId}-alt2`,
                        name: 'Active Alt 2',
                        clips: [
                            {
                                id: 'clip-active-alt',
                                trackId: 'track-1',
                                name: 'Active Alt Clip',
                                startBeat: 0,
                                endBeat: 4,
                                type: 'audio' as const,
                                audioBufferId: 'buf-active-alt',
                                fadeInBeats: 0,
                                fadeOutBeats: 0,
                                gain: 1,
                                color: '#fff',
                                locked: false,
                                muted: false,
                            },
                        ],
                    },
                ],
            };
        });
        trackStore.set({ ...liveTrackState, tracks: updatedActiveTracks });
        arrangementStore.set({
            ...currentArr,
            arrangements: [
                {
                    ...currentArr.arrangements[0]!,
                    tracks: {
                        selectedTrackId: liveTrackState.selectedTrackId,
                        tracks: updatedActiveTracks,
                    },
                },
                ...currentArr.arrangements.slice(1),
                {
                    id: 'arr-inactive',
                    name: 'Inactive Arrangement',
                    tracks: {
                        selectedTrackId: null,
                        tracks: [
                            {
                                id: 'track-inactive',
                                name: 'Inactive Audio',
                                kind: 'audio',
                                muted: false,
                                soloed: false,
                                armed: false,
                                gain: 1,
                                pan: 0,
                                color: '#fff',
                                clips: [],
                                devices: [],
                                sends: [],
                                midiFx: [],
                                frozen: true,
                                freezeState: { status: 'frozen', frozenBufferId: 'buf-frozen' },
                                parentId: null,
                                collapsed: false,
                                inputMonitoring: 'auto',
                                hidden: false,
                                disabled: false,
                                height: 80,
                                outputId: 'master',
                                automationMode: 'read',
                                groupId: null,
                                soloSafe: false,
                                notes: '',
                                inputId: null,
                                activeAlternativeId: altId,
                                alternatives: [
                                    {
                                        id: altId,
                                        name: 'Alt 1',
                                        clips: [
                                            {
                                                id: 'clip-alt',
                                                trackId: 'track-inactive',
                                                name: 'Alt Clip',
                                                startBeat: 0,
                                                endBeat: 4,
                                                type: 'audio',
                                                audioBufferId: 'buf-alt',
                                                fadeInBeats: 0,
                                                fadeOutBeats: 0,
                                                gain: 1,
                                                color: '#fff',
                                                locked: false,
                                                muted: false,
                                            },
                                        ],
                                    },
                                ],
                                vcaGroupId: null,
                                midiOutputTrackId: null,
                                followChordTrack: false,
                            },
                        ],
                    },
                    automation: { lanes: [] },
                    midi: { notesByClipId: {}, ccByClipId: {}, pitchBendByClipId: {} },
                },
            ],
        });
        flushAutomergeStorageWrites();

        await exportProjectFile();

        expect(capturedFile.blob).not.toBeNull();
        expect(notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('Project exported to "Portable_Round_Trip.sourdaw"'),
            'info'
        );

        const zip = await readRandomAccessZip(blobToRandomAccessZipSource(capturedFile.blob!));
        expect(zip.entryOrder.at(-1)).toBe('manifest.json');
        expect(zip.entryOrder.some((path) => /^document\.[a-f0-9]{64}\.automerge$/.test(path))).toBe(true);

        // Simulate importing into a completely empty cache & IndexedDB & original media store
        const expectedSamples: Record<string, Float32Array> = {
            'buf-active': activeSamples,
            'buf-active-alt': activeAltSamples,
            'buf-active-frozen': activeFrozenSamples,
            'buf-alt': altSamples,
            'buf-frozen': frozenSamples,
        };
        clearCachedAudioBuffers();
        await clearAudioIdbStores();
        for (const bufferId of Object.keys(expectedSamples)) {
            expect(getCachedAudioBuffer({ bufferId })).toBeNull();
            expect(activeIdb.get('sourdaw-audio', 'buffers', bufferId)).toBeUndefined();
        }
        capturedFile.media.clear();
        missingMediaStore.set({ items: [] });
        projectStore.set(null);
        vi.mocked(notifyUser).mockClear();

        await expect(pickAndImportProjectFile()).resolves.toBe(true);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(capturedFile.restored.get(originalHash)).toEqual(originalBytes);
        expect(capturedFile.activated).toEqual([originalHash]);
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringMatching(/recovery errors/i), expect.anything());
        expect(notifyUser).not.toHaveBeenCalledWith(expect.stringMatching(/Missing audio buffers/i), expect.anything());
        expect(Array.from(getCachedAudioBuffer({ bufferId: 'buf-active' })?.getChannelData(0) ?? [])).toEqual(
            Array.from(activeSamples)
        );

        // Clear RAM cache only and verify every buffer is genuinely evicted from RAM before reloading from IDB
        await clearRuntimeCachedAudioBuffers();
        for (const bufferId of Object.keys(expectedSamples)) {
            expect(getCachedAudioBuffer({ bufferId }), `expected ${bufferId} evicted from RAM`).toBeNull();
        }
        const reloaded = await captureCachedAudioBuffersForExport({ bufferIds: Object.keys(expectedSamples) });
        for (const [bufferId, samples] of Object.entries(expectedSamples)) {
            const reader = reloaded[bufferId];
            expect(reader, `expected ${bufferId} in IDB after import`).toBeDefined();
            const actual = await reader!.readChannelSlice(0, 0, samples.length);
            expect(Array.from(actual)).toEqual(Array.from(samples));
        }
        expect(reloaded['buf-active-frozen']?.freezeProjectId).toBe(createdAt);
        expect(reloaded['buf-frozen']?.freezeProjectId).toBe(createdAt);

        const manifestBytes = await zip.readEntryBytes('manifest.json');
        const manifestRaw: unknown = JSON.parse(new TextDecoder().decode(manifestBytes));
        if (
            typeof manifestRaw !== 'object' ||
            manifestRaw === null ||
            !('assets' in manifestRaw) ||
            !Array.isArray(manifestRaw.assets) ||
            !('missingBufferIds' in manifestRaw) ||
            !Array.isArray(manifestRaw.missingBufferIds)
        ) {
            throw new Error('Expected valid portable manifest in exported bundle');
        }
        const manifest = manifestRaw as {
            assets: Array<{ bufferIds: string[]; freezeProjectIds?: Record<string, number> }>;
            missingBufferIds: string[];
        };
        expect(manifest.missingBufferIds).toEqual([]);
        expect(manifest.assets.flatMap((asset) => asset.bufferIds).sort()).toEqual([
            'buf-active',
            'buf-active-alt',
            'buf-active-frozen',
            'buf-alt',
            'buf-frozen',
        ]);
        const activeFrozenAsset = manifest.assets.find((asset) => asset.bufferIds.includes('buf-active-frozen'));
        const inactiveFrozenAsset = manifest.assets.find((asset) => asset.bufferIds.includes('buf-frozen'));
        expect(activeFrozenAsset?.freezeProjectIds?.['buf-active-frozen']).toBe(createdAt);
        expect(inactiveFrozenAsset?.freezeProjectIds?.['buf-frozen']).toBe(createdAt);
    });

    it('preserves the open project and undo after invalid portable import, then accepts a valid retry', async () => {
        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'incoming-midi', name: 'Incoming MIDI', kind: 'midi', select: false },
        });
        const incomingProject = projectStore.value!;
        await exportProjectFile();
        expect(capturedFile.blob).not.toBeNull();
        const validBundle = capturedFile.blob!;

        await newProject('Outgoing Project');
        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'outgoing-midi', name: 'Outgoing MIDI', kind: 'midi', select: false },
        });
        const expectedOutgoingProject = {
            projectId: projectStore.value!.projectId,
            name: 'Outgoing Project',
            initialized: true,
            loading: false,
        };
        expect(projectStore.value).toMatchObject(expectedOutgoingProject);
        const outgoingRoot = captureProjectRootIdentity();
        const outgoingTrack = expect.objectContaining({ id: 'outgoing-midi', name: 'Outgoing MIDI', kind: 'midi' });
        const readAuthorityTracks = () =>
            getCrdtDoc<{ tracks: NonNullable<typeof trackStore.value> }>('root')?.tracks.tracks;
        expect(expectedOutgoingProject.projectId).not.toBe(incomingProject.projectId);
        capturedFile.blob = validBundle.slice(0, 4);
        vi.mocked(notifyUser).mockClear();

        await expect(pickAndImportProjectFile()).resolves.toBe(false);
        expect(notifyUser).toHaveBeenCalledWith('Failed to read project file', 'error');
        expect(projectStore.value).toMatchObject(expectedOutgoingProject);
        expect(captureProjectRootIdentity()).toBe(outgoingRoot);
        expect(readAuthorityTracks()).toContainEqual(outgoingTrack);
        expect(trackStore.value?.tracks).toContainEqual(outgoingTrack);

        await undo();
        expect(readAuthorityTracks()).not.toContainEqual(outgoingTrack);
        expect(trackStore.value?.tracks).not.toContainEqual(outgoingTrack);
        expect(projectStore.value).toMatchObject(expectedOutgoingProject);
        expect(captureProjectRootIdentity()).toBe(outgoingRoot);

        capturedFile.blob = validBundle;
        await expect(pickAndImportProjectFile()).resolves.toBe(true);
        expect(projectStore.value).toMatchObject({ projectId: incomingProject.projectId, name: incomingProject.name });
        expect(captureProjectRootIdentity()).not.toBe(outgoingRoot);
        const incomingTrack = expect.objectContaining({ id: 'incoming-midi', name: 'Incoming MIDI', kind: 'midi' });
        expect(readAuthorityTracks()).toContainEqual(incomingTrack);
        expect(trackStore.value?.tracks).toContainEqual(incomingTrack);
    });

    it('exports and re-imports a freeze-only buffer named only by a top-level frozenBufferId', async () => {
        const legacySamples = new Float32Array([0.25, -0.75, 0.5, -0.125]);
        const createdAt = projectStore.value?.createdAt;
        if (createdAt === undefined) {
            throw new Error('Expected open project createdAt');
        }

        cacheAudioBuffer({
            bufferId: 'buf-legacy-frozen',
            buffer: makeAudioBuffer(legacySamples),
        });
        await executeAppAction({
            type: 'addTrack',
            payload: { id: 'track-legacy-frozen', name: 'Legacy Frozen', kind: 'audio', select: false },
        });
        const currentArr = arrangementStore.value;
        const liveTrackState = trackStore.value;
        if (!currentArr || !liveTrackState) {
            throw new Error('Expected an open arrangement');
        }
        const legacyTracks = liveTrackState.tracks.map((track) => {
            if (track.id !== 'track-legacy-frozen') {
                return track;
            }
            return {
                ...track,
                frozen: true,
                frozenBufferId: 'buf-legacy-frozen',
                freezeState: { status: 'unfrozen' as const },
            };
        });
        trackStore.set({ ...liveTrackState, tracks: legacyTracks });
        arrangementStore.set({
            ...currentArr,
            arrangements: currentArr.arrangements.map((arrangement) => {
                if (arrangement.id !== currentArr.activeArrangementId) {
                    return arrangement;
                }
                return {
                    ...arrangement,
                    tracks: {
                        ...arrangement.tracks,
                        selectedTrackId: liveTrackState.selectedTrackId,
                        tracks: legacyTracks,
                    },
                };
            }),
        });
        flushAutomergeStorageWrites();

        await exportProjectFile();

        expect(capturedFile.blob).not.toBeNull();
        const bundle = await readPortableBundleBlob(capturedFile.blob!);
        const legacyTrack = bundle.snapshot.arrangement.tracks.find((track) => track.id === 'track-legacy-frozen');
        expect(legacyTrack?.frozenBufferId).toBe('buf-legacy-frozen');
        expect(legacyTrack?.freezeState).toEqual({ status: 'unfrozen' });
        expect(bundle.manifest.missingBufferIds).toEqual([]);
        expect(bundle.manifest.assets.flatMap((asset) => asset.bufferIds)).toEqual(['buf-legacy-frozen']);
        expect(
            bundle.manifest.assets.find((asset) => asset.bufferIds.includes('buf-legacy-frozen'))?.freezeProjectIds?.[
                'buf-legacy-frozen'
            ]
        ).toBe(createdAt);

        clearCachedAudioBuffers();
        await clearAudioIdbStores();
        projectStore.set(null);
        vi.mocked(notifyUser).mockClear();
        await expect(pickAndImportProjectFile()).resolves.toBe(true);
        expect(missingMediaStore.value?.items).toEqual([]);
        const importedTrack = trackStore.value?.tracks.find((track) => track.id === 'track-legacy-frozen');
        expect(importedTrack?.frozenBufferId).toBe('buf-legacy-frozen');
        expect(importedTrack?.freezeState).toEqual({ status: 'unfrozen' });

        await clearRuntimeCachedAudioBuffers();
        const reloaded = await captureCachedAudioBuffersForExport({ bufferIds: ['buf-legacy-frozen'] });
        const reader = reloaded['buf-legacy-frozen'];
        expect(reader).toBeDefined();
        const actual = await reader!.readChannelSlice(0, 0, legacySamples.length);
        expect(Array.from(actual)).toEqual(Array.from(legacySamples));
        expect(reader?.freezeProjectId).toBe(createdAt);
    });
});
