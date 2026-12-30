import { Blob as NodeBlob } from 'node:buffer';

import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillAudioEngineToken } from '#/app/__tests__/fillAudioEngineToken';
import { fillCommandRegisteredPorts } from '#/app/__tests__/fillCommandRegisteredPorts';
import { fillCrdtDocumentRegisteredPorts } from '#/app/__tests__/fillCrdtDocumentRegisteredPorts';
import { MockAudioBuffer } from '#/helpers/__tests__/audioContext.mock';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';
import {
    captureCachedAudioBuffersForExport,
    clearRuntimeCachedAudioBuffers,
    ensureCachedAudioBuffersDurable,
    exportCachedAudioBuffers,
    getAudioContext,
    getCachedAudioBuffer,
    importCachedAudioBuffers,
    prepareCachedAudioBuffersFromIdb,
} from '#/modules/AudioEngine/useCases';
import {
    captureProjectRootIdentity,
    DOC_PREFIX_ROOT,
    exportSdawFile,
    getCrdtDoc,
    mutateCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { loopStationStore } from '#/modules/SessionLauncher/stores';
import { type CommittedLoopSlot } from '#/utils/loopStationProjectData';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { projectDirectory } from '../../../repositories/project/projectDirectory';
import { openProjectDirectoryFromPicker } from '../openProjectDirectoryFromPicker';
import { prepareProjectDirectoryRead } from '../projectDirectoryRead';

const PROJECT_ID = '00000000-0000-4000-8000-000000000001';
const BUFFER_ID = 'located-stereo';
const WINDOW_BYTES = 256 * 1024;
const FRAMES = (WINDOW_BYTES / Float32Array.BYTES_PER_ELEMENT) * 2 + 5;
const CHANNEL_BYTES = FRAMES * Float32Array.BYTES_PER_ELEMENT;
const SAMPLE_RATE = 48_000;
const BrowserBlob = globalThis.Blob;
const testIndexedDB = new IDBFactory();

function observeFullSizePcmAllocations() {
    const allocations = { count: 0, bytes: 0 };
    const { ArrayBuffer, Blob, Float32Array, Uint8Array } = globalThis;
    const readBlobArrayBuffer = Blob.prototype.arrayBuffer;
    const record = (bytes: number) => {
        if (bytes >= CHANNEL_BYTES) {
            allocations.count++;
            allocations.bytes += bytes;
        }
    };
    const typedArrayObserver: ProxyHandler<Float32ArrayConstructor | Uint8ArrayConstructor> = {
        construct(target, args, newTarget) {
            const result: Float32Array | Uint8Array = Reflect.construct(target, args, newTarget);
            if (result.buffer !== args[0]) {
                record(result.byteLength);
            }
            return result;
        },
    };
    globalThis.Float32Array = new Proxy<Float32ArrayConstructor>(Float32Array, typedArrayObserver);
    globalThis.Uint8Array = new Proxy<Uint8ArrayConstructor>(Uint8Array, typedArrayObserver);
    globalThis.ArrayBuffer = new Proxy(ArrayBuffer, {
        construct(target, args, newTarget) {
            const result: ArrayBuffer = Reflect.construct(target, args, newTarget);
            record(result.byteLength);
            return result;
        },
    });
    Blob.prototype.arrayBuffer = async function (this: Blob): Promise<ArrayBuffer> {
        const bytes = await readBlobArrayBuffer.call(this);
        record(bytes.byteLength);
        return bytes;
    };
    return {
        allocations,
        restore() {
            Blob.prototype.arrayBuffer = readBlobArrayBuffer;
            globalThis.Float32Array = Float32Array;
            globalThis.Uint8Array = Uint8Array;
            globalThis.ArrayBuffer = ArrayBuffer;
        },
    };
}

function readRequest<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () =>
            reject(new Error('Folder PCM fixture IndexedDB request failed', { cause: request.error }));
    });
}

async function readStoredPcmState() {
    const database = await readRequest(indexedDB.open('sourdaw-audio'));
    try {
        const transaction = database.transaction(['buffers', 'bufferMeta']);
        const pcm = transaction.objectStore('buffers');
        const meta = transaction.objectStore('bufferMeta');
        const [data, metadata, keys] = await Promise.all([
            readRequest(pcm.get(BUFFER_ID) as IDBRequest<unknown>),
            readRequest(meta.get(BUFFER_ID) as IDBRequest<unknown>),
            readRequest(pcm.getAllKeys()),
        ]);
        // Playback lookup can legitimately refresh lastAccessed without changing storage ownership.
        const ownership = metadata as { persistenceRevision?: string; sizeInBytes?: number } | undefined;
        return {
            data,
            metadata: { persistenceRevision: ownership?.persistenceRevision, sizeInBytes: ownership?.sizeInBytes },
            keys,
        };
    } finally {
        database.close();
    }
}

async function hashForAudioBuffer(buffer: AudioBuffer): Promise<string[]> {
    return Promise.all([pcmHash(buffer.getChannelData(0)), pcmHash(buffer.getChannelData(1))]);
}

function readBlob(blob: Blob): Promise<ArrayBuffer> {
    if (typeof blob.arrayBuffer === 'function') {
        return blob.arrayBuffer();
    }
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            if (reader.result !== null && typeof reader.result !== 'string') {
                resolve(reader.result);
            } else {
                reject(new TypeError('Expected file bytes'));
            }
        };
        reader.onerror = () => reject(new Error('Could not read folder PCM fixture bytes', { cause: reader.error }));
        reader.readAsArrayBuffer(blob);
    });
}

function readableFile(name: string, parts: BlobPart[], onRead?: (size: number) => void): File {
    const file = new File(parts, name);
    const originalSlice = file.slice.bind(file);
    const whole = originalSlice();
    return Object.assign(file, {
        arrayBuffer: () => readBlob(whole),
        slice: (start?: number, end?: number, contentType?: string) => {
            const blob = originalSlice(start, end, contentType);
            return Object.assign(blob, {
                arrayBuffer: () => {
                    onRead?.(blob.size);
                    return readBlob(originalSlice(start, end, contentType));
                },
            });
        },
    });
}

async function createTamperedPcmFile(file: File): Promise<File> {
    const tampered = new Uint8Array(await file.arrayBuffer());
    const lastByte = tampered.length - 1;
    tampered[lastByte] = tampered[lastByte]! ^ 1;
    return readableFile(file.name, [tampered]);
}

class MemoryProjectDirectory implements FileSystemDirectoryHandle {
    readonly kind = 'directory';
    private readonly directories = new Map<string, MemoryProjectDirectory>();
    private readonly files = new Map<string, File>();
    onRangeRead?: (size: number) => void;

    replaceFile(name: string, file: File): void {
        this.files.set(name, file);
    }

    constructor(readonly name: string) {}

    async getDirectoryHandle(name: string, options?: FileSystemGetDirectoryOptions): Promise<MemoryProjectDirectory> {
        const existing = this.directories.get(name);
        if (existing) {
            return existing;
        }
        if (!options?.create) {
            throw new DOMException('Missing directory', 'NotFoundError');
        }
        const directory = new MemoryProjectDirectory(name);
        this.directories.set(name, directory);
        return directory;
    }

    async getFileHandle(name: string, options?: FileSystemGetFileOptions): Promise<FileSystemFileHandle> {
        if (!this.files.has(name)) {
            if (!options?.create) {
                throw new DOMException('Missing file', 'NotFoundError');
            }
            this.files.set(name, readableFile(name, []));
        }
        return {
            kind: 'file',
            name,
            isSameEntry: (other) => Promise.resolve(other.kind === 'file' && other.name === name),
            queryPermission: () => this.queryPermission(),
            requestPermission: () => this.requestPermission(),
            getFile: async () => {
                const file = this.files.get(name);
                if (!file) {
                    throw new DOMException('Missing file', 'NotFoundError');
                }
                return file;
            },
            createWritable: async () => {
                const parts: BlobPart[] = [];
                const stream = new WritableStream<FileSystemWriteChunkType>({
                    write(chunk) {
                        if (!(chunk instanceof Uint8Array)) {
                            throw new TypeError('Expected sequential project file bytes');
                        }
                        parts.push(new BrowserBlob([Uint8Array.from(chunk)]));
                    },
                    close: () => {
                        this.files.set(
                            name,
                            readableFile(name, parts, (size) => this.onRangeRead?.(size))
                        );
                    },
                });
                return Object.assign(stream, {
                    write: async (chunk: FileSystemWriteChunkType) => {
                        const writer = stream.getWriter();
                        try {
                            await writer.write(chunk);
                        } finally {
                            writer.releaseLock();
                        }
                    },
                    seek: () => Promise.reject(new TypeError('Unexpected random-access write')),
                    truncate: () => Promise.reject(new TypeError('Unexpected random-access write')),
                });
            },
            createSyncAccessHandle: () => Promise.reject(new TypeError('Unexpected synchronous file access')),
        };
    }

    async removeEntry(name: string): Promise<void> {
        if (!this.files.delete(name) && !this.directories.delete(name)) {
            throw new DOMException('Missing entry', 'NotFoundError');
        }
    }

    isSameEntry(other: FileSystemHandle): Promise<boolean> {
        return Promise.resolve(this === other);
    }

    queryPermission(): Promise<PermissionState> {
        return Promise.resolve('granted');
    }

    requestPermission(): Promise<PermissionState> {
        return this.queryPermission();
    }

    async resolve(possibleDescendant: FileSystemHandle): Promise<string[] | null> {
        return possibleDescendant === this ? [] : null;
    }

    async *entries(): AsyncGenerator<[string, FileSystemDirectoryHandle | FileSystemFileHandle], undefined, unknown> {
        yield* this.directories;
        for (const name of this.files.keys()) {
            yield [name, await this.getFileHandle(name)];
        }
    }

    async *keys(): AsyncGenerator<string, undefined, unknown> {
        for await (const [name] of this.entries()) {
            yield name;
        }
    }

    async *values(): AsyncGenerator<FileSystemDirectoryHandle | FileSystemFileHandle, undefined, unknown> {
        for await (const [, entry] of this.entries()) {
            yield entry;
        }
    }

    [Symbol.asyncIterator]() {
        return this.entries();
    }
}

async function sampleBytesHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function pcmHash(samples: Float32Array<ArrayBuffer>): Promise<string> {
    return sampleBytesHash(Uint8Array.from(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength)));
}

async function writeCommittedStereoFolder() {
    const name = 'Located stereo';
    const meta = {
        projectId: PROJECT_ID,
        name,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        keyRoot: 0,
        scaleName: 'Major',
        tuning: { name: 'Equal temperament', frequencies: [] },
    };
    const clip = {
        id: 'clip',
        trackId: 'track',
        name,
        type: 'audio',
        startBeat: 0,
        endBeat: 6,
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        locked: false,
        muted: false,
        color: '#808080',
    };
    const track = { id: clip.trackId, name, kind: 'audio' };
    resetCrdtProjectAuthority(name);
    mutateCrdtDoc({
        id: DOC_PREFIX_ROOT,
        changeFn: (root) => {
            root.projectMeta = meta;
            root.tracks = { tracks: [{ ...track, clips: [{ ...clip, audioBufferId: BUFFER_ID }] }] };
        },
    });
    const document = new Uint8Array(await readBlob(exportSdawFile()));
    const snapshot = JSON.stringify({
        version: 2,
        meta,
        arrangement: { tracks: [{ ...track, clips: [{ ...clip, bufferId: BUFFER_ID }] }] },
    });

    const source = MockAudioBuffer.create(2, FRAMES, SAMPLE_RATE);
    const left = source.getChannelData(0);
    const right = source.getChannelData(1);
    for (let frame = 0; frame < FRAMES; frame++) {
        left[frame] = ((frame % 31) + 1) / 32;
        right[frame] = -((frame % 13) + 1) / 16;
    }
    left[FRAMES - 1] = 0.125;
    right[FRAMES - 1] = -0.6875;
    const hashes = await Promise.all([pcmHash(left), pcmHash(right)]);
    const root = new MemoryProjectDirectory(PROJECT_ID);
    const manifest = await projectDirectory.write({
        directory: root,
        projectId: PROJECT_ID,
        document,
        snapshot,
        media: new Map(),
        unavailableOriginals: [],
        pcm: new Map([[BUFFER_ID, source]]),
        isCurrent: () => true,
    });
    return { root, manifest, hashes };
}

const LOOP_METADATA = {
    projectId: PROJECT_ID,
    name: 'Saved committed loops',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    keyRoot: 0,
    scaleName: 'Major',
    tuning: { name: 'Equal temperament', frequencies: [] },
};

function loopSlot(index: number): CommittedLoopSlot {
    const layerId = `folder-layer-${index}`;
    return {
        id: `folder-loop-${index}`,
        trackId: `loop-track-${index}`,
        row: index,
        column: index,
        lengthBeats: index + 1,
        audioBufferId: layerId,
        layers: [{ id: layerId, layerIndex: 0, recordedAt: '2026-12-10T12:00:00.000Z', muted: false, volume: 1 }],
        volume: 1,
        quantize: true,
        fadeBeats: 0.125,
    };
}

async function writeCommittedLoopFolder() {
    resetCrdtProjectAuthority(LOOP_METADATA.name);
    const slots = [loopSlot(0), loopSlot(1)];
    const tracks = slots.map(({ trackId }) => ({ id: trackId, kind: 'audio', name: trackId, clips: [] }));
    mutateCrdtDoc({
        id: DOC_PREFIX_ROOT,
        changeFn: (root) => {
            root.projectMeta = LOOP_METADATA;
            root.tracks = { tracks };
            root.loopStation = { slots };
        },
    });
    const document = new Uint8Array(await readBlob(exportSdawFile()));
    const root = new MemoryProjectDirectory(PROJECT_ID);
    const pcm = new Map(
        slots.map(({ audioBufferId }, index) => {
            const buffer = MockAudioBuffer.create(2, 7 + index, SAMPLE_RATE);
            buffer.getChannelData(0).fill((index + 1) / 8);
            buffer.getChannelData(1).fill(-(index + 2) / 8);
            return [audioBufferId, buffer];
        })
    );
    const write = (snapshotSlots: CommittedLoopSlot[]) =>
        projectDirectory.write({
            directory: root,
            projectId: PROJECT_ID,
            document,
            snapshot: JSON.stringify({
                version: 2,
                meta: LOOP_METADATA,
                arrangement: { tracks },
                loopStation: { slots: snapshotSlots },
            }),
            media: new Map(),
            unavailableOriginals: [],
            pcm,
            isCurrent: () => true,
        });
    const manifest = await write(slots);
    return { root, slots, manifest, write };
}

describe('committed Loop Station ownership on folder admission', () => {
    it.each([
        ['missing loop channel', 'No valid project manifest generation is available'],
        ['swapped slot PCM', 'media references differ between its document and snapshot'],
        ['wrong audio track', 'media references differ between its document and snapshot'],
    ] as const)('rejects a generation with %s before replacing the live project', async (variant, message) => {
        const emit = vi.fn(() => Promise.resolve());
        injectDependencies(notifyUser, { eventBus: { emit } });
        fillAudioEngineToken();
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        const { root, slots, manifest, write } = await writeCommittedLoopFolder();
        const [first, second] = slots;
        if (!first || !second) {
            throw new Error('The committed loop fixture needs two distinct owners');
        }
        resetCrdtProjectAuthority('Outgoing project');
        const audioContext = getAudioContext();
        Object.defineProperty(audioContext, 'createBuffer', { configurable: true, value: MockAudioBuffer.create });
        vi.stubGlobal('showDirectoryPicker', async () => root);
        try {
            const outgoing = captureProjectRootIdentity();
            const outgoingDocument = getCrdtDoc(DOC_PREFIX_ROOT);
            const outgoingRuntime = loopStationStore.value;
            const binding = { projectId: PROJECT_ID, recentKey: 'folder-loops', root };
            const valid = await prepareProjectDirectoryRead(binding, () => true);
            expect(Object.keys(valid.decodedAudioBuffers).sort()).toEqual([first.audioBufferId, second.audioBufferId]);
            expect(valid.decodedAudioBuffers[first.audioBufferId]?.getChannelData(0)[0]).toBe(0.125);
            expect(valid.decodedAudioBuffers[second.audioBufferId]?.getChannelData(1)[0]).toBe(-0.375);

            if (variant === 'missing loop channel') {
                const channel = manifest.pcm.find(({ bufferId }) => bufferId === first.audioBufferId)?.channels[1];
                if (!channel) {
                    throw new Error('The first loop needs a right channel');
                }
                const pcm = await root.getDirectoryHandle('pcm');
                await pcm.removeEntry(channel.path.slice('pcm/'.length));
            } else if (variant === 'swapped slot PCM') {
                await write([
                    { ...first, audioBufferId: second.audioBufferId, layers: second.layers },
                    { ...second, audioBufferId: first.audioBufferId, layers: first.layers },
                ]);
            } else {
                await write([{ ...first, trackId: second.trackId }, second]);
            }

            await expect(prepareProjectDirectoryRead(binding, () => true)).rejects.toThrow(message);
            await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);
            expect(emit).toHaveBeenCalledExactlyOnceWith('ui.notify', {
                message: 'Could not open the project folder.',
                level: 'error',
                action: undefined,
            });
            expect(captureProjectRootIdentity()).toBe(outgoing);
            expect(getCrdtDoc(DOC_PREFIX_ROOT)).toBe(outgoingDocument);
            expect(loopStationStore.value).toBe(outgoingRuntime);
            for (const { audioBufferId } of slots) {
                expect(getCachedAudioBuffer({ bufferId: audioBufferId })).toBeNull();
            }
        } finally {
            Reflect.deleteProperty(audioContext, 'createBuffer');
            vi.unstubAllGlobals();
        }
    });
});

describe('regular PCM durability on folder reopen', () => {
    beforeEach(() => {
        fillAudioEngineToken();
    });

    afterEach(() => {
        Reflect.deleteProperty(getAudioContext(), 'createBuffer');
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('fences a deferred same-id source through failed persistence and authenticated retry', async () => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('indexedDB', testIndexedDB);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const { root, hashes } = await writeCommittedStereoFolder();
        vi.stubGlobal('Blob', NodeBlob);
        const audioContext = getAudioContext();
        const createBuffer = vi.fn(MockAudioBuffer.create);
        Object.defineProperty(audioContext, 'createBuffer', { configurable: true, value: createBuffer });
        const priorBuffer = MockAudioBuffer.create(1, 2, SAMPLE_RATE);
        priorBuffer.getChannelData(0).set([0.9375, -0.8125]);
        const prior = await importCachedAudioBuffers({
            audioContext,
            buffers: {},
            decodedBuffers: { [BUFFER_ID]: priorBuffer },
        });
        expect(prior?.publish()).toBe(1);
        await expect(prior?.persist()).resolves.toBe(true);
        const oldRows = await readStoredPcmState();
        const reopened = await projectDirectory.readForReopen(root, PROJECT_ID, () => true, {
            createBuffer,
            selectDeferred: () => new Set([BUFFER_ID]),
        });
        expect(reopened.pcm.decoded.size).toBe(0);
        expect(createBuffer.mock.calls).toEqual([[2, 1, SAMPLE_RATE]]);
        const source = reopened.pcm.durabilitySources.get(BUFFER_ID);
        if (!source) {
            throw new Error('Expected the authenticated deferred source');
        }
        const candidate = await importCachedAudioBuffers({
            audioContext,
            buffers: {},
            decodedDurabilitySources: { [BUFFER_ID]: source },
            cacheIds: [],
        });
        expect(candidate?.publish()).toBe(0);
        if (!candidate) {
            throw new Error('Expected the deferred import candidate');
        }
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBeNull();
        expect(await exportCachedAudioBuffers({ bufferIds: [BUFFER_ID] })).toEqual({});
        expect(await captureCachedAudioBuffersForExport({ bufferIds: [BUFFER_ID] })).toEqual({});
        const rejected = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const originalPut = FakeObjectStore.prototype.put;
        let rejectNext = true;
        vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            const request = originalPut.call(this, value, key);
            if (rejectNext && this.name === 'buffers' && Array.isArray(key) && value instanceof NodeBlob) {
                rejectNext = false;
                const transaction = this.transaction;
                const onAbort = transaction.onabort;
                transaction.onabort = (event) => {
                    rejected.resolve();
                    void release.promise.then(() => onAbort?.call(transaction, event));
                };
                request.addEventListener('success', () => transaction.abort(), { once: true });
            }
            return request;
        });
        const first = candidate.persist();
        try {
            await Promise.race([
                rejected.promise,
                first.then(() => {
                    throw new Error('Expected held failed write');
                }),
            ]);
            expect(await readStoredPcmState()).toEqual(oldRows);
            expect(await exportCachedAudioBuffers({ bufferIds: [BUFFER_ID] })).toEqual({});
            expect(await captureCachedAudioBuffersForExport({ bufferIds: [BUFFER_ID] })).toEqual({});
        } finally {
            release.resolve();
        }
        await expect(first).resolves.toBe(false);
        expect(await readStoredPcmState()).toEqual(oldRows);
        expect(await exportCachedAudioBuffers({ bufferIds: [BUFFER_ID] })).toEqual({});
        expect(await captureCachedAudioBuffersForExport({ bufferIds: [BUFFER_ID] })).toEqual({});
        const retry = await ensureCachedAudioBuffersDurable([BUFFER_ID]);
        expect(retry.status).toBe('durable');
        if (retry.status === 'durable') {
            retry.release();
        }
        await expect(candidate.persist()).resolves.toBe(true);
        expect(createBuffer.mock.calls).toEqual([[2, 1, SAMPLE_RATE]]);
        const archived = await exportCachedAudioBuffers({ bufferIds: [BUFFER_ID] });
        const channels = archived[BUFFER_ID]?.channelData;
        if (!channels) {
            throw new Error('Expected the authenticated deferred PCM in the archive');
        }
        const archiveHashes = await Promise.all(
            channels.map((channel) => sampleBytesHash(Uint8Array.from(atob(channel), (byte) => byte.charCodeAt(0))))
        );
        expect(archiveHashes).toEqual(hashes);
        const binary = await captureCachedAudioBuffersForExport({ bufferIds: [BUFFER_ID] });
        const binaryReader = binary[BUFFER_ID];
        if (!binaryReader) {
            throw new Error('Expected the authenticated binary PCM reader');
        }
        const binaryHashes = await Promise.all(
            [0, 1].map(async (channel) => {
                const samples = await binaryReader.readChannelSlice(channel, 0, FRAMES);
                return sampleBytesHash(
                    Uint8Array.from(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength))
                );
            })
        );
        expect(binaryHashes).toEqual(hashes);
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBeNull();
    });

    it('keeps located stereo PCM bounded through rejection, authenticated retry, and folder-less recovery', async () => {
        fillCommandRegisteredPorts();
        fillCrdtDocumentRegisteredPorts();
        vi.stubGlobal('indexedDB', testIndexedDB);
        vi.stubGlobal('IDBKeyRange', IDBKeyRange);
        vi.stubGlobal('navigator', { ...navigator, locks: createControlledLockManager().locks });
        const { root, manifest, hashes } = await writeCommittedStereoFolder();
        // The fake IndexedDB uses Node structuredClone, which understands Node's immutable Blob.
        vi.stubGlobal('Blob', NodeBlob);
        expect(manifest.pcm[0]?.channels.map(({ sha256 }) => sha256)).toEqual(hashes);
        expect(manifest.pcm[0]?.channels.map(({ byteLength }) => byteLength)).toEqual([CHANNEL_BYTES, CHANNEL_BYTES]);
        resetCrdtProjectAuthority('Cold project');
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBeNull();

        const audioContext = getAudioContext();
        const allocatePlaybackBuffer = vi.fn(MockAudioBuffer.create);
        Object.defineProperty(audioContext, 'createBuffer', { configurable: true, value: allocatePlaybackBuffer });

        const oldBuffer = MockAudioBuffer.create(1, 2, SAMPLE_RATE);
        oldBuffer.getChannelData(0).set([0.9375, -0.8125]);
        const prior = await importCachedAudioBuffers({
            audioContext,
            buffers: {},
            decodedBuffers: { [BUFFER_ID]: oldBuffer },
        });
        expect(prior?.publish()).toBe(1);
        await expect(prior?.persist()).resolves.toBe(true);
        await clearRuntimeCachedAudioBuffers();
        const oldRows = await readStoredPcmState();
        const oldPcm = oldRows.data;
        if (!oldPcm || typeof oldPcm !== 'object' || !('channelData' in oldPcm) || !Array.isArray(oldPcm.channelData)) {
            throw new Error('Expected a previously committed ordinary PCM row');
        }
        expect(Array.from(oldPcm.channelData[0])).toEqual([0.9375, -0.8125]);

        const binding = { projectId: PROJECT_ID, recentKey: 'located', root };
        const directory = await prepareProjectDirectoryRead(binding, () => true);
        const playback = directory.decodedAudioBuffers[BUFFER_ID];
        if (!playback) {
            throw new Error('Expected the committed stereo PCM to be staged for playback');
        }
        expect(allocatePlaybackBuffer).toHaveBeenCalledExactlyOnceWith(2, FRAMES, SAMPLE_RATE);
        expect(allocatePlaybackBuffer.mock.results[0]?.value).toBe(playback);
        expect(await hashForAudioBuffer(playback)).toEqual(hashes);

        const pcm = await root.getDirectoryHandle('pcm');
        const rangeReads: number[] = [];
        pcm.onRangeRead = (size) => rangeReads.push(size);
        const firstRejectedWrite = Promise.withResolvers<void>();
        const releaseRejectedWrite = Promise.withResolvers<void>();
        const finalPut = Promise.withResolvers<void>();
        let rejectNextStage = true;
        let watchFinalPut = false;
        const rangeWrites: number[] = [];
        let inFlightWrites = 0;
        let inFlightBytes = 0;
        let peakWrites = 0;
        let peakBytes = 0;
        const originalPut = FakeObjectStore.prototype.put;
        vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            const request = originalPut.call(this, value, key);
            if (watchFinalPut && this.name === 'buffers' && key === BUFFER_ID) {
                finalPut.resolve();
            }
            if (this.name !== 'buffers' || !Array.isArray(key) || !(value instanceof NodeBlob)) {
                return request;
            }
            const bytes = value.size;
            rangeWrites.push(bytes);
            inFlightBytes += bytes;
            inFlightWrites++;
            peakWrites = Math.max(peakWrites, inFlightWrites);
            peakBytes = Math.max(peakBytes, inFlightBytes);
            const transaction = this.transaction;
            const settle = () => {
                inFlightBytes -= bytes;
                inFlightWrites--;
            };
            transaction.addEventListener('complete', settle, { once: true });
            transaction.addEventListener('abort', settle, { once: true });
            if (rejectNextStage) {
                rejectNextStage = false;
                const onAbort = transaction.onabort;
                transaction.onabort = (event) => {
                    firstRejectedWrite.resolve();
                    void releaseRejectedWrite.promise.then(() => onAbort?.call(transaction, event));
                };
                request.addEventListener('success', () => transaction.abort(), { once: true });
            }
            return request;
        });

        const channel = manifest.pcm[0]?.channels[0];
        if (!channel) {
            throw new Error('Expected a saved stereo manifest');
        }
        const channelName = channel.path.slice('pcm/'.length);
        const originalFile = await (await pcm.getFileHandle(channelName)).getFile();
        const tamperedFile = await createTamperedPcmFile(originalFile);

        // Count only fresh sample storage from publication through retry.
        const { allocations, restore } = observeFullSizePcmAllocations();
        try {
            const candidate = await importCachedAudioBuffers({
                audioContext,
                buffers: directory.frozenAudioBuffers,
                decodedBuffers: directory.decodedAudioBuffers,
                decodedDurabilitySources: directory.decodedDurabilitySources,
                cacheIds: [BUFFER_ID],
            });
            if (!candidate) {
                throw new Error('Expected the folder PCM import to prepare');
            }
            expect(candidate.publish()).toBe(1);
            expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(playback);
            expect(allocations).toEqual({ count: 0, bytes: 0 });

            const first = candidate.persist();
            try {
                await Promise.race([
                    firstRejectedWrite.promise,
                    first.then(() => {
                        throw new Error('Folder PCM persistence settled before reaching its held write');
                    }),
                ]);
                expect(rangeReads).toEqual([WINDOW_BYTES]);
                expect(rangeWrites).toEqual([WINDOW_BYTES]);
                expect(await readStoredPcmState()).toEqual(oldRows);
                playback.getChannelData(0).fill(-1);
                playback.getChannelData(1).fill(1);
            } finally {
                releaseRejectedWrite.resolve();
                await expect(first).resolves.toBe(false);
            }
            expect(await readStoredPcmState()).toEqual(oldRows);

            expect(allocations).toEqual({ count: 0, bytes: 0 });

            pcm.replaceFile(channelName, tamperedFile);
            await expect(candidate.persist()).resolves.toBe(false);
            expect(await readStoredPcmState()).toEqual(oldRows);
            expect(allocations).toEqual({ count: 0, bytes: 0 });
            pcm.replaceFile(channelName, originalFile);

            rangeReads.length = 0;
            rangeWrites.length = 0;
            const durable = await ensureCachedAudioBuffersDurable([BUFFER_ID]);
            expect(durable.status).toBe('durable');
            if (durable.status === 'durable') {
                durable.release();
            }
            const expectedRanges = [WINDOW_BYTES, WINDOW_BYTES, 20, WINDOW_BYTES, WINDOW_BYTES, 20];
            expect(rangeReads).toEqual(expectedRanges);
            expect(rangeWrites).toEqual(expectedRanges);
            expect(peakWrites).toBe(1);
            expect(peakBytes).toBe(WINDOW_BYTES);
            expect(inFlightWrites).toBe(0);
            expect(inFlightBytes).toBe(0);
            expect(allocations).toEqual({ count: 0, bytes: 0 });

            const settled = await readStoredPcmState();
            expect(settled.keys).toEqual([BUFFER_ID]);
            expect(settled.metadata).toMatchObject({ sizeInBytes: 2 * CHANNEL_BYTES });
            expect(settled.data).toMatchObject({
                format: 'blob-pcm-v1',
                channelBlobs: [expect.any(NodeBlob), expect.any(NodeBlob)],
            });

            restore();
            const secondDirectory = await prepareProjectDirectoryRead(binding, () => true);
            const revocation = new AbortController();
            const stale = await importCachedAudioBuffers({
                audioContext,
                buffers: secondDirectory.frozenAudioBuffers,
                decodedBuffers: secondDirectory.decodedAudioBuffers,
                decodedDurabilitySources: secondDirectory.decodedDurabilitySources,
                cacheIds: [BUFFER_ID],
                signal: revocation.signal,
            });
            expect(stale?.publish()).toBe(1);
            if (!stale) {
                throw new Error('Expected another folder PCM import');
            }
            watchFinalPut = true;
            const staleWrite = stale.persist();
            await Promise.race([
                finalPut.promise,
                staleWrite.then(() => {
                    throw new Error('Folder PCM did not reach its final write');
                }),
            ]);
            watchFinalPut = false;
            revocation.abort();
            const successor = await importCachedAudioBuffers({
                audioContext,
                buffers: {},
                decodedBuffers: { [BUFFER_ID]: oldBuffer },
                cacheIds: [BUFFER_ID],
            });
            expect(successor?.publish()).toBe(1);
            expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBe(oldBuffer);
            await expect(staleWrite).resolves.toBe(false);
            // A successor that reuses the ID can publish while the old attempt
            // unwinds. Until it writes, the earlier authenticated row still owns storage.
            expect(await readStoredPcmState()).toEqual(settled);
        } finally {
            releaseRejectedWrite.resolve();
            restore();
        }

        for (const channel of manifest.pcm[0]!.channels) {
            await pcm.removeEntry(channel.path.slice('pcm/'.length));
        }
        await clearRuntimeCachedAudioBuffers();
        expect(getCachedAudioBuffer({ bufferId: BUFFER_ID })).toBeNull();
        const archive = await exportCachedAudioBuffers({ bufferIds: [BUFFER_ID] });
        const archived = archive[BUFFER_ID];
        if (!archived) {
            throw new Error('Expected the evicted PCM in the archive');
        }
        const archiveHashes = await Promise.all(
            archived.channelData.map((channel) =>
                sampleBytesHash(Uint8Array.from(atob(channel), (byte) => byte.charCodeAt(0)))
            )
        );
        expect(archiveHashes).toEqual(hashes);
        const recovered = await prepareCachedAudioBuffersFromIdb({ audioContext, bufferIds: [BUFFER_ID] });
        expect(recovered?.publish()).toBe(1);
        const coldPlayback = getCachedAudioBuffer({ bufferId: BUFFER_ID });
        if (!coldPlayback) {
            throw new Error('Expected folder-less playback to recover from the ordinary cache');
        }
        expect(await hashForAudioBuffer(coldPlayback)).toEqual(hashes);
        expect(coldPlayback.getChannelData(0).at(-1)).toBe(0.125);
        expect(coldPlayback.getChannelData(1).at(-1)).toBe(-0.6875);
    });
});
