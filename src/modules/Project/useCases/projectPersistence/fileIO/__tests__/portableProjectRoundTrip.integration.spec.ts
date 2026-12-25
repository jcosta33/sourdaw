import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resetProjectFileIoFixture, setProjectFileIoDesktopRuntime } = await vi.hoisted(
    async () => import('../../../../repositories/__tests__/projectFileIoTestFixture')
);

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
        clearRuntimeCachedAudioBuffers: vi.fn(),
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
import { getArrangementHandlers, setArrangementEventBus } from '#/modules/Arrangement/useCases';
import {
    cacheAudioBuffer,
    clearCachedAudioBuffers,
    configureDurableAudioBufferOwnership,
    getCachedAudioBuffer,
} from '#/modules/AudioEngine/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import { clearUndoHistory, executeAppAction, resetActionReplayAuthority } from '#/modules/Command/useCases';
import { agentProjectRepairStateStore } from '#/modules/CrdtDocument/stores';
import { registerCrdtStorageRuntime, removeCrdtDoc, resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectOriginalMediaPort } from '../../../../ports/projectOriginalMediaPort';
import { arrangementStore } from '../../../../stores/arrangementStore';
import { missingMediaStore } from '../../../../stores/missingMediaStore';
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
        installMultiDatabaseIndexedDb();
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

    it('exports and re-imports active, alternative, inactive-arrangement, frozen, and original media with zero missing assets', async () => {
        const activeSamples = new Float32Array([0.1, 0.2, -0.3, 0.4]);
        const altSamples = new Float32Array([-0.5, 0.25, -0.125, 0.75]);
        const frozenSamples = new Float32Array([0.9, -0.9, 0.45, -0.45]);
        const originalBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const originalHash = hashBytesSha256(originalBytes);
        capturedFile.media.set(originalHash, new Blob([originalBytes]));

        cacheAudioBuffer({ bufferId: 'buf-active', buffer: makeAudioBuffer(activeSamples) });
        cacheAudioBuffer({ bufferId: 'buf-alt', buffer: makeAudioBuffer(altSamples) });
        cacheAudioBuffer({
            bufferId: 'buf-frozen',
            buffer: makeAudioBuffer(frozenSamples),
            freezeProjectId: 1234,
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
        // Add an alternative clip + frozen state in arrangement snapshot
        const currentArr = arrangementStore.value!;
        const altId =
            currentArr.arrangements[0]?.tracks.tracks.find((t) => t.id === 'track-1')?.activeAlternativeId ?? 'alt-1';
        arrangementStore.set({
            ...currentArr,
            arrangements: [
                ...currentArr.arrangements,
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
        expect(notifyUser).toHaveBeenCalledWith(expect.stringContaining('Project exported successfully'), 'info');

        const zip = await readRandomAccessZip(blobToRandomAccessZipSource(capturedFile.blob!));
        expect(zip.entryOrder.at(-1)).toBe('manifest.json');
        expect(zip.entryOrder.some((path) => /^document\.[a-f0-9]{64}\.automerge$/.test(path))).toBe(true);

        // Simulate importing into a completely empty cache & IndexedDB & original media store
        clearCachedAudioBuffers();
        installMultiDatabaseIndexedDb();
        capturedFile.media.clear();
        missingMediaStore.set({ items: [] });

        await expect(pickAndImportProjectFile()).resolves.toBe(true);
        expect(missingMediaStore.value?.items).toEqual([]);
        expect(capturedFile.restored.get(originalHash)).toEqual(originalBytes);
        expect(capturedFile.activated).toEqual([originalHash]);
        expect(Array.from(getCachedAudioBuffer({ bufferId: 'buf-active' })?.getChannelData(0) ?? [])).toEqual(
            Array.from(activeSamples)
        );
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
            'buf-alt',
            'buf-frozen',
        ]);
        const frozenAsset = manifest.assets.find((asset) => asset.bufferIds.includes('buf-frozen'));
        expect(frozenAsset?.freezeProjectIds).toBeDefined();
    });
});
