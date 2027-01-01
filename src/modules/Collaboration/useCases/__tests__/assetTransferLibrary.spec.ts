import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { testOverrides } from '#/infra/di/internal/containerState';
import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { hydrateTracksForProject } from '#/modules/Arrangement/useCases';
import { cacheAudioBuffer, exportCachedAudioBuffers, getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import {
    readNativeLibrarySampleFile,
    resolveDroppedSampleFile,
    resolveMappedLibraryAssetCandidate,
} from '#/modules/SampleLibrary/useCases';

import { ASSET_RESUME_CHUNKS, ASSET_RESUME_DATABASE, ASSET_RESUME_METADATA } from '../../models/AssetTransferResume';
import { ASSET_CHUNK_SIZE, MAX_ASSET_SIZE, type PeerMessage } from '../../models/CollaborationTypes';
import { DOC_ID_ASSET } from '../../models/SyncChannelConstants';
import { openAssetTransferResumeDatabase } from '../../repositories/assetTransferResumeIndexedDb';
import { PeerConnectionManager } from '../../repositories/peerConnection';
import { AssetTransfer } from '../assetTransfer';
import { AutomergeSync } from '../automergeSync';
import { sessionRuntimePrimitives as runtime } from '../collaboration/sessionManagement';

import type { Clip } from '#/modules/Arrangement/stores';

const installed = vi.hoisted(() => {
    const tracks: Array<{ id: string; clips: Array<{ id: string; assetHash: string; audioBufferId: string }> }> = [];
    return { tracks, decode: vi.fn<(data: ArrayBuffer) => Promise<AudioBuffer>>() };
});

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    return {
        ...actual,
        trackStore: {
            ...actual.trackStore,
            get value() {
                return { tracks: installed.tracks };
            },
        },
    };
});
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/AudioEngine/useCases')>()),
    getAudioContext: () => ({ decodeAudioData: installed.decode }),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    const { init, getHeads } = await import('@automerge/automerge');
    const root = init();
    // This probe keeps the installed asset callback, PCM cache and export real;
    // CRDT projection/persistence are independent session setup/teardown seams.
    return {
        ...actual,
        setupProjectionBridge: () => () => undefined,
        getCrdtDoc: (id: string) => (id === actual.DOC_PREFIX_ROOT ? root : actual.getCrdtDoc(id)),
        runCrdtPersistenceBarrier: async () => ({
            status: 'persisted',
            mode: 'exact',
            expectedRootHeads: getHeads(root).map(String).toSorted(),
        }),
    };
});

let OWNER = 'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa';
const SETTINGS_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DATABASE = 'sourdaw-library-asset-mappings';
const instances: AssetTransfer[] = [];

beforeEach(() => {
    OWNER = crypto.randomUUID();
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    const nativeClone = structuredClone;
    vi.stubGlobal('structuredClone', (value: unknown) => {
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
        return cloned;
    });
    installed.tracks.length = 0;
    installed.decode.mockReset();
});

afterEach(async () => {
    runtime.cleanup();
    await runtime.settleRetainedTeardown();
    for (const transfer of instances.splice(0)) {
        transfer.dispose();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function seedBinding(hash: string): Promise<void> {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore('settings');
            request.result.createObjectStore('mappings');
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
        const transaction = database.transaction(['settings', 'mappings'], 'readwrite');
        transaction.objectStore('settings').put(SETTINGS_ID, 'localPeerSettingsId');
        transaction.objectStore('mappings').put(
            {
                schemaVersion: 1,
                localPeerSettingsId: SETTINGS_ID,
                hash,
                sampleId: 'sample-one',
                libraryRootId: 'root-one',
                relativePath: 'Drums/kick.wav',
            },
            [SETTINGS_ID, hash]
        );
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error);
    }).finally(() => database.close());
}

function endpoint(owner = OWNER) {
    const peer = new PeerConnectionManager({
        onMessage: () => undefined,
        onConnected: () => undefined,
        onDisconnected: () => undefined,
    });
    const sent: PeerMessage[] = [];
    const responses: PeerMessage[] = [];
    const settled = Promise.withResolvers<'available' | 'requested' | 'failed'>();
    vi.spyOn(peer, 'broadcastCrdtSync').mockImplementation((message) => {
        sent.push(message);
        settled.resolve('requested');
    });
    const available = Promise.withResolvers<void>();
    const record = async ({ message }: { message: PeerMessage }) => {
        responses.push(message);
    };
    vi.spyOn(peer, 'sendCrdtSync').mockImplementation(record);
    vi.spyOn(peer, 'sendCrdtSyncBuffered').mockImplementation(record);
    const callbacks = {
        onAssetAvailable: vi.fn(() => {
            settled.resolve('available');
            available.resolve();
        }),
        onProgress: vi.fn(),
        onTransferFailed: vi.fn(() => settled.resolve('failed')),
    };
    const transfer = new AssetTransfer(peer, callbacks, owner);
    instances.push(transfer);
    return { transfer, peer, sent, responses, callbacks, settled: settled.promise, available: available.promise };
}

function knownLibrary() {
    return {
        value: {
            roots: [
                {
                    id: 'root-one',
                    provider: 'desktop',
                    rootRef: '/granted/Samples',
                    status: 'ready',
                },
            ],
            samples: [
                {
                    id: 'sample-one',
                    libraryRootId: 'root-one',
                    relativePath: 'Drums/kick.wav',
                    displayName: 'kick.wav',
                    sync: { exists: true, status: 'indexed' },
                },
            ],
        },
    };
}

function armNativeLibrary(bytes: Uint8Array) {
    const readNativeAudioFileBytes = vi.fn(async () => bytes);
    injectDependencies(resolveDroppedSampleFile, {
        libraryStore: knownLibrary(),
        isNativeSampleLibraryRuntimeAvailable: () => true,
        readNativeLibrarySampleFile,
        readBrowserLibrarySampleFile: vi.fn(),
    });
    testOverrides.set(readNativeLibrarySampleFile._deps.readNativeAudioFileBytes, readNativeAudioFileBytes);
    return readNativeAudioFileBytes;
}

function armKnownFile(file: File) {
    injectDependencies(resolveMappedLibraryAssetCandidate, {
        libraryStore: knownLibrary(),
        mappings: resolveMappedLibraryAssetCandidate._deps.mappings,
        resolveDroppedSampleFile: async () => ({ status: 'resolved', provider: 'desktop', file }),
    });
}

function admittedRecovery(transfer: AssetTransfer, hash: string): Promise<unknown> {
    const state: unknown = Reflect.get(transfer, 'state');
    if (!isRecord(state)) {
        throw new TypeError('Expected the transfer state owner');
    }
    const attempts: unknown = Reflect.get(state, 'receiveAttempts');
    if (!(attempts instanceof Map)) {
        throw new TypeError('Expected admitted receive attempts');
    }
    const attempt: unknown = attempts.get(hash);
    if (!attempt || typeof attempt !== 'object' || !('recovery' in attempt) || !(attempt.recovery instanceof Promise)) {
        throw new TypeError('Expected the actual admitted recovery task');
    }
    return attempt.recovery;
}

async function rows() {
    const database = await openAssetTransferResumeDatabase();
    return new Promise<{ metadata: unknown[]; chunks: unknown[] }>((resolve, reject) => {
        const transaction = database.transaction([ASSET_RESUME_METADATA, ASSET_RESUME_CHUNKS], 'readonly');
        const metadata = transaction.objectStore(ASSET_RESUME_METADATA).getAll();
        const chunks = transaction.objectStore(ASSET_RESUME_CHUNKS).getAll();
        transaction.oncomplete = () => {
            database.close();
            resolve({ metadata: metadata.result, chunks: chunks.result });
        };
        transaction.onabort = () => {
            database.close();
            reject(transaction.error);
        };
    });
}

function rowsForHash(records: unknown[], hash: string): unknown[] {
    return records.filter(
        (record) => typeof record === 'object' && record !== null && 'hash' in record && record.hash === hash
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasAvailabilityCallback(value: unknown): value is { onAssetAvailable: (hash: string) => void } {
    return isRecord(value) && typeof value.onAssetAvailable === 'function';
}

function isUint8Array(value: unknown): value is Uint8Array {
    return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Uint8Array]';
}

async function chunkDigest(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

async function expectPartialV2Chunk(
    records: Awaited<ReturnType<typeof rows>>,
    hash: string,
    bytes: Uint8Array
): Promise<void> {
    const metadataRows = rowsForHash(records.metadata, hash);
    expect(metadataRows).toHaveLength(1);
    const metadata = metadataRows[0];
    if (!isRecord(metadata)) {
        throw new TypeError('Expected one schema v2 asset resume metadata row');
    }
    const manifest = metadata.manifest;
    if (!isRecord(manifest)) {
        throw new TypeError('Expected asset resume manifest geometry');
    }
    expect(metadata).toMatchObject({
        schemaVersion: 2,
        ownerId: OWNER,
        hash,
        generation: expect.any(String),
        writerId: expect.any(String),
        revision: 2,
        manifest: {
            hash,
            size: bytes.byteLength,
            chunkSize: ASSET_CHUNK_SIZE,
            chunkCount: Math.ceil(bytes.byteLength / ASSET_CHUNK_SIZE),
        },
        lastVerifiedProgressAt: expect.any(Number),
    });
    expect(metadata.generation).not.toBe('');
    expect(metadata).not.toHaveProperty('received');
    const chunks = rowsForHash(records.chunks, hash);
    expect(chunks).toHaveLength(1);
    const chunk = chunks[0];
    if (!isRecord(chunk)) {
        throw new TypeError('Expected one persisted asset resume chunk row');
    }
    if (!isUint8Array(chunk.data)) {
        throw new TypeError('Expected persisted asset resume chunk bytes');
    }
    const firstChunk = bytes.slice(0, ASSET_CHUNK_SIZE);
    expect(chunk).toMatchObject({
        ownerId: metadata.ownerId,
        hash: metadata.hash,
        generation: metadata.generation,
        index: 0,
    });
    expect(Array.from(chunk.data)).toEqual(Array.from(firstChunk));
    expect(chunk.digest).toBe(await chunkDigest(firstChunk));
}

async function finishNetwork(sender: ReturnType<typeof endpoint>, receiver: ReturnType<typeof endpoint>) {
    await sender.transfer.handleMessage('replacement-receiver', receiver.sent[0]!);
    for (const response of sender.responses) {
        await receiver.transfer.handleMessage('actual-sender', response);
    }
    await receiver.available;
}

async function partialFixture(fill = 42) {
    const bytes = new Uint8Array(ASSET_CHUNK_SIZE * 2 + 13).fill(fill);
    const sender = endpoint();
    const receiver = endpoint();
    const hash = await sender.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
    receiver.transfer.requestAsset(hash);
    expect(await receiver.settled).toBe('requested');
    await sender.transfer.handleMessage('first-receiver', receiver.sent[0]!);
    await receiver.transfer.handleMessage('actual-sender', sender.responses[0]!);
    await receiver.transfer.handleMessage('actual-sender', sender.responses[1]!);
    expect(receiver.callbacks.onProgress).toHaveBeenCalledWith(hash, 1, 3);
    receiver.transfer.dispose();
    return { bytes, sender, hash };
}

function decodedBuffer(): AudioBuffer {
    const channel = new Float32Array([0.25, -0.5, 0.75, 0]);
    return {
        duration: channel.length / 48000,
        length: channel.length,
        sampleRate: 48000,
        numberOfChannels: 1,
        getChannelData: () => channel,
        copyFromChannel: (destination, _channel, start = 0) => {
            destination.set(channel.subarray(start, start + destination.length));
        },
        copyToChannel: (source, _channel, start = 0) => {
            channel.set(source, start);
        },
    };
}

describe('local library fulfillment through the real asset request boundary', () => {
    it.each(['addLocalAsset', 'stageLocalAsset'] as const)(
        '%s rejects a pre-handoff hash and leaves the next owner free to retain the exact original',
        async (method) => {
            const nativeClone = structuredClone;
            vi.stubGlobal('structuredClone', (value: unknown) => {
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
                return cloned;
            });
            vi.stubGlobal('showDirectoryPicker', vi.fn());
            const bytes = new TextEncoder().encode(`${method} old owner source`);
            const hash = await chunkDigest(bytes);
            const blob = new Blob([bytes]);
            const nativeRead = Blob.prototype.arrayBuffer.bind(blob);
            const readEntered = Promise.withResolvers<void>();
            const finishRead = Promise.withResolvers<ArrayBuffer>();
            Object.defineProperty(blob, 'arrayBuffer', {
                configurable: true,
                value: vi
                    .fn()
                    .mockImplementationOnce(() => {
                        readEntered.resolve();
                        return finishRead.promise;
                    })
                    .mockImplementation(() => nativeRead()),
            });

            const current = endpoint();
            const staleImport = current.transfer[method](blob, 'source.wav');
            await readEntered.promise;
            const nextOwner = 'cccccccc-cccc-8ccc-8ccc-cccccccccccc';
            const handoff = await current.transfer.prepareDurableOwnerRebind(nextOwner);
            expect(handoff.status).toBe('prepared');
            if (handoff.status !== 'prepared') {
                throw new Error('Expected owner handoff preparation');
            }
            expect(await handoff.commit()).toMatchObject({ status: 'committed' });
            finishRead.resolve(await nativeRead());

            await expect(staleImport).rejects.toThrow('ownership changed');
            expect(current.transfer.hasAsset(hash)).toBe(false);
            const cold = endpoint(nextOwner);
            expect(await cold.transfer.reopenDurableAsset(hash)).toMatchObject({
                status: 'failed',
                reason: 'missing-asset',
            });

            await current.transfer[method](blob, 'source.wav');
            const retried = endpoint(nextOwner);
            expect(await retried.transfer.reopenDurableAsset(hash)).toMatchObject({ status: 'opened' });
            expect(Array.from(new Uint8Array(await retried.transfer.getAsset(hash)!.arrayBuffer()))).toEqual(
                Array.from(bytes)
            );
        }
    );

    it('does not retain an old owner resident blob after a handoff during hashing, then permits a new owner retry', async () => {
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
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
            return cloned;
        });
        const blob = new Blob(['resident source']);
        const current = endpoint();
        const hash = await current.transfer.addLocalAsset(blob, 'source.wav');
        const readEntered = Promise.withResolvers<void>();
        const finishRead = Promise.withResolvers<ArrayBuffer>();
        const nativeRead = Blob.prototype.arrayBuffer.bind(blob);
        const delayedRead = vi
            .fn()
            .mockImplementationOnce(() => {
                readEntered.resolve();
                return finishRead.promise;
            })
            .mockImplementation(() => nativeRead());
        Object.defineProperty(blob, 'arrayBuffer', { configurable: true, value: delayedRead });
        vi.stubGlobal('showDirectoryPicker', vi.fn());

        const staleRetain = current.transfer.retainLocalOriginal(hash);
        await readEntered.promise;
        const nextOwner = 'cccccccc-cccc-8ccc-8ccc-cccccccccccc';
        const handoff = await current.transfer.prepareDurableOwnerRebind(nextOwner);
        expect(handoff.status).toBe('prepared');
        if (handoff.status !== 'prepared') {
            throw new Error('Expected owner handoff preparation');
        }
        expect(await handoff.commit()).toMatchObject({ status: 'committed' });
        finishRead.resolve(await nativeRead());

        await expect(staleRetain).rejects.toThrow('ownership changed');
        expect(await current.transfer.reopenDurableAsset(hash)).toMatchObject({
            status: 'failed',
            reason: 'missing-asset',
        });
        await expect(current.transfer.retainLocalOriginal(hash)).resolves.toBe(true);
        expect(await current.transfer.reopenDurableAsset(hash)).toMatchObject({ status: 'opened' });
    });

    it('serves a mapped original from project ownership after the library grant is gone', async () => {
        const bytes = new Uint8Array([82, 73, 70, 70, 9, 3, 7, 1, 4]);
        const original = endpoint();
        const hash = await original.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        original.transfer.dispose();
        const read = armNativeLibrary(bytes);
        const nativeClone = structuredClone;
        vi.stubGlobal('structuredClone', (value: unknown) => {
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
            return cloned;
        });
        vi.stubGlobal('showDirectoryPicker', vi.fn());

        const mapped = endpoint('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        mapped.transfer.requestAsset(hash);
        expect(await mapped.settled).toBe('available');
        expect(mapped.sent).toEqual([]);
        expect(read).toHaveBeenCalledTimes(1);
        expect((await mapped.transfer.reopenDurableAsset(hash)).status).toBe('opened');
        mapped.transfer.dispose();

        read.mockRejectedValue(new DOMException('Library grant revoked', 'NotAllowedError'));
        const cold = endpoint('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        cold.transfer.requestAsset(hash);
        expect(await cold.settled).toBe('available');
        expect(cold.sent).toEqual([]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(Array.from(new Uint8Array(await cold.transfer.getAsset(hash)!.arrayBuffer()))).toEqual(
            Array.from(bytes)
        );

        cold.transfer.dispose();
        const held = endpoint('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const reopen = held.transfer.reopenDurableAsset.bind(held.transfer);
        vi.spyOn(held.transfer, 'reopenDurableAsset').mockImplementation(async (requestedHash) => {
            entered.resolve();
            await release.promise;
            return reopen(requestedHash);
        });
        held.transfer.requestAsset(hash);
        await entered.promise;
        const oldRecovery = admittedRecovery(held.transfer, hash);
        held.transfer.dispose();
        const successor = endpoint('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        successor.transfer.requestAsset(hash);
        release.resolve();
        await oldRecovery;
        expect(held.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        expect(held.sent).toEqual([]);
        expect(await successor.settled).toBe('available');
        expect(successor.sent).toEqual([]);
    });

    it('reopens a persisted raw binding in a new manager without emitting an asset request', async () => {
        const bytes = new Uint8Array([82, 73, 70, 70, 9, 3, 7, 1]);
        const original = endpoint();
        const hash = await original.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        original.transfer.dispose();
        const read = armNativeLibrary(bytes);

        const replacement = endpoint('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        replacement.transfer.requestAsset(hash);

        expect(await replacement.settled).toBe('available');
        expect(replacement.sent).toEqual([]);
        expect(read).toHaveBeenCalledExactlyOnceWith({ path: '/granted/Samples/Drums/kick.wav' });
        expect(replacement.callbacks.onAssetAvailable).toHaveBeenCalledExactlyOnceWith(hash);
        const blob = replacement.transfer.getAsset(hash);
        expect(blob).toBeInstanceOf(Blob);
        expect(new Uint8Array(await blob!.arrayBuffer())).toEqual(bytes);
    });

    it('coalesces repeated calls and rejects premature frames while a mapped file read is held', async () => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const sender = endpoint();
        const hash = await sender.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        const read = armNativeLibrary(bytes);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<Uint8Array>();
        read.mockImplementation(() => {
            entered.resolve();
            return release.promise;
        });
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        await entered.promise;
        for (let index = 0; index < 200; index++) {
            receiver.transfer.requestAsset(hash);
        }
        await sender.transfer.handleMessage('early-requester', {
            type: 'crdt-sync',
            docId: DOC_ID_ASSET,
            data: JSON.stringify({ type: 'asset.request', hash, missingChunks: [] }),
        });
        for (const response of sender.responses) {
            await receiver.transfer.handleMessage('premature-peer', response);
        }
        expect(receiver.sent).toEqual([]);
        expect(receiver.callbacks.onProgress).not.toHaveBeenCalled();
        expect(await rows()).toEqual({ metadata: [], chunks: [] });
        release.resolve(bytes);
        await receiver.available;
        expect(read).toHaveBeenCalledTimes(1);
        expect(receiver.callbacks.onAssetAvailable).toHaveBeenCalledExactlyOnceWith(hash);
        expect(receiver.sent).toEqual([]);
    });

    it('keeps a verified copied blob independent from a mutable candidate buffer during hashing', async () => {
        const bytes = new Uint8Array([3, 5, 7, 11]);
        const expected = bytes.slice();
        const sender = endpoint();
        const hash = await sender.transfer.addLocalAsset(new Blob([expected]), 'kick.wav');
        await seedBinding(hash);
        const file = new File([expected], 'kick.wav', { type: 'audio/wav' });
        vi.spyOn(file, 'arrayBuffer').mockResolvedValue(bytes.buffer);
        armKnownFile(file);
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
            entered.resolve();
            await release.promise;
            return digest(...args);
        });
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        await entered.promise;
        bytes.fill(99);
        release.resolve();
        expect(await receiver.settled).toBe('available');
        expect(new Uint8Array(await receiver.transfer.getAsset(hash)!.arrayBuffer())).toEqual(expected);
        expect(receiver.sent).toEqual([]);
    });

    it('falls through a changed local file to a real chunked peer response and final whole SHA', async () => {
        const sender = endpoint();
        const bytes = new Uint8Array([2, 4, 6, 8]);
        const hash = await sender.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        armNativeLibrary(new Uint8Array([9, 9, 9, 9]));
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('requested');
        expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        await finishNetwork(sender, receiver);
        expect(new Uint8Array(await receiver.transfer.getAsset(hash)!.arrayBuffer())).toEqual(bytes);
        expect(receiver.callbacks.onAssetAvailable).toHaveBeenCalledExactlyOnceWith(hash);
    });

    it('rejects an oversized candidate before arrayBuffer and preserves the ordinary request route', async () => {
        const sender = endpoint();
        const hash = await sender.transfer.addLocalAsset(new Blob(['bounded original']), 'kick.wav');
        await seedBinding(hash);
        const file = new File(['tiny actual bytes'], 'kick.wav');
        vi.spyOn(file, 'size', 'get').mockReturnValue(MAX_ASSET_SIZE + 1);
        const read = vi.spyOn(file, 'arrayBuffer');
        armKnownFile(file);
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('requested');
        expect(read).not.toHaveBeenCalled();
        await finishNetwork(sender, receiver);
        expect(receiver.callbacks.onAssetAvailable).toHaveBeenCalledExactlyOnceWith(hash);
    });

    it.each(['cancel', 'dispose', 'owner'])(
        'fences a held local file read after %s without a late availability or wire request',
        async (change) => {
            const bytes = new Uint8Array([13, 17, 19]);
            const original = endpoint();
            const hash = await original.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
            await seedBinding(hash);
            const read = armNativeLibrary(bytes);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<Uint8Array>();
            read.mockImplementation(() => {
                entered.resolve();
                return release.promise;
            });
            const receiver = endpoint();
            receiver.transfer.requestAsset(hash);
            const recovery = admittedRecovery(receiver.transfer, hash);
            await entered.promise;
            if (change === 'cancel') {
                await receiver.transfer.cancelAssetRequest(hash);
            } else if (change === 'dispose') {
                receiver.transfer.dispose();
            } else {
                const handoff = await receiver.transfer.prepareDurableOwnerRebind(
                    'cccccccc-cccc-8ccc-8ccc-cccccccccccc'
                );
                if (handoff.status !== 'prepared') {
                    throw new TypeError('Expected prepared owner handoff');
                }
                await expect(handoff.commit()).resolves.toMatchObject({ status: 'committed' });
            }
            release.resolve(bytes);
            await recovery;
            expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
            expect(receiver.transfer.hasAsset(hash)).toBe(false);
            expect(receiver.sent).toEqual([]);
        }
    );

    it('removes the exact committed partial journal before making a full mapped copy available', async () => {
        const { bytes, hash } = await partialFixture();
        expect((await rows()).chunks).toHaveLength(1);
        await seedBinding(hash);
        armNativeLibrary(bytes);
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('available');
        expect(await rows()).toEqual({ metadata: [], chunks: [] });
        expect(receiver.sent).toEqual([]);
        expect(new Uint8Array(await receiver.transfer.getAsset(hash)!.arrayBuffer())).toEqual(bytes);
    });

    it.each(['read', 'hash'])(
        'settles exact known journal cancellation while mapped %s is held without a late publication',
        async (phase) => {
            const { bytes, hash } = await partialFixture();
            const unrelated = await partialFixture(43);
            await seedBinding(hash);
            const read = armNativeLibrary(bytes);
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            if (phase === 'read') {
                read.mockImplementation(async () => {
                    entered.resolve();
                    await release.promise;
                    return bytes;
                });
            } else {
                const digest = crypto.subtle.digest.bind(crypto.subtle);
                vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
                    if (args[1].byteLength === bytes.byteLength) {
                        entered.resolve();
                        await release.promise;
                    }
                    return digest(...args);
                });
            }
            const receiver = endpoint();
            receiver.transfer.requestAsset(hash);
            const recovery = admittedRecovery(receiver.transfer, hash);
            await entered.promise;
            const before = await (async () => {
                try {
                    const before = await rows();
                    await expectPartialV2Chunk(before, hash, bytes);
                    expect(rowsForHash(before.metadata, unrelated.hash)).toHaveLength(1);
                    expect(rowsForHash(before.chunks, unrelated.hash)).toHaveLength(1);
                    await receiver.transfer.cancelAssetRequest(hash);
                    const cancelled = await rows();
                    expect(rowsForHash(cancelled.metadata, hash)).toEqual([]);
                    expect(rowsForHash(cancelled.chunks, hash)).toEqual([]);
                    expect(rowsForHash(cancelled.metadata, unrelated.hash)).toEqual(
                        rowsForHash(before.metadata, unrelated.hash)
                    );
                    expect(rowsForHash(cancelled.chunks, unrelated.hash)).toEqual(
                        rowsForHash(before.chunks, unrelated.hash)
                    );
                    expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
                    expect(receiver.transfer.hasAsset(hash)).toBe(false);
                    expect(receiver.sent).toEqual([]);
                    return before;
                } finally {
                    release.resolve();
                }
            })();
            await recovery;
            const settled = await rows();
            expect(rowsForHash(settled.metadata, hash)).toEqual([]);
            expect(rowsForHash(settled.chunks, hash)).toEqual([]);
            expect(rowsForHash(settled.metadata, unrelated.hash)).toEqual(rowsForHash(before.metadata, unrelated.hash));
            expect(rowsForHash(settled.chunks, unrelated.hash)).toEqual(rowsForHash(before.chunks, unrelated.hash));
            expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
            expect(receiver.transfer.hasAsset(hash)).toBe(false);
            expect(receiver.sent).toEqual([]);
        }
    );

    it('refuses availability when exact partial cleanup aborts and retains the committed progress', async () => {
        const { bytes, hash } = await partialFixture();
        await seedBinding(hash);
        armNativeLibrary(bytes);
        const remove = IDBObjectStore.prototype.delete;
        vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, ...args) {
            const request = remove.apply(this, args);
            if (this.name === ASSET_RESUME_METADATA) {
                request.addEventListener('success', () => this.transaction.abort(), { once: true });
            }
            return request;
        });
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('failed');
        expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        expect(receiver.transfer.hasAsset(hash)).toBe(false);
        expect((await rows()).chunks).toHaveLength(1);
        expect(receiver.sent).toEqual([]);
    });

    it('does not publish a mapped hit when its existing partial journal cannot be read', async () => {
        const { bytes, hash } = await partialFixture();
        await seedBinding(hash);
        const read = armNativeLibrary(bytes);
        const open = indexedDB.open.bind(indexedDB);
        let refused = false;
        vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
            if (name === ASSET_RESUME_DATABASE && !refused) {
                refused = true;
                throw new DOMException('controlled resume storage refusal', 'QuotaExceededError');
            }
            return open(name, version);
        });
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('requested');
        expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        expect((await rows()).chunks).toHaveLength(1);
    });

    it('does not publish an older lookup after a successor claims and completes its journal generation', async () => {
        const { bytes, hash } = await partialFixture();
        await seedBinding(hash);
        const read = armNativeLibrary(bytes);
        const nativeRead = Promise.withResolvers<void>();
        read.mockImplementation(async () => {
            nativeRead.resolve();
            return bytes;
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const digest = crypto.subtle.digest.bind(crypto.subtle);
        let held = false;
        vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
            if (!held && args[1].byteLength === bytes.byteLength) {
                held = true;
                entered.resolve();
                await release.promise;
            }
            return digest(...args);
        });
        const older = endpoint();
        older.transfer.requestAsset(hash);
        const olderRecovery = admittedRecovery(older.transfer, hash);
        const successor = endpoint();
        try {
            await entered.promise;
            await nativeRead.promise;
            expect(read).toHaveBeenCalledTimes(1);
            successor.transfer.requestAsset(hash);
            expect(await successor.settled).toBe('available');
        } finally {
            release.resolve();
        }
        await olderRecovery;
        expect(older.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        expect(older.transfer.hasAsset(hash)).toBe(false);
        expect(new Uint8Array(await successor.transfer.getAsset(hash)!.arrayBuffer())).toEqual(bytes);
        expect(await rows()).toEqual({ metadata: [], chunks: [] });
        expect(older.sent).toEqual([]);
        expect(successor.sent).toEqual([]);
    });

    it('preserves unknown journal metadata and keeps the request route when local completion cannot prove cleanup', async () => {
        const bytes = new Uint8Array([37, 41, 43]);
        const original = endpoint();
        const hash = await original.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        armNativeLibrary(bytes);
        const database = await openAssetTransferResumeDatabase();
        const unknown = { schemaVersion: 99, ownerId: OWNER, hash, unknownMarker: 'preserve future journal' };
        await new Promise<void>((resolve, reject) => {
            const transaction = database.transaction(ASSET_RESUME_METADATA, 'readwrite');
            transaction.objectStore(ASSET_RESUME_METADATA).put(unknown);
            transaction.oncomplete = () => resolve();
            transaction.onabort = () => reject(transaction.error);
        }).finally(() => database.close());
        const receiver = endpoint();
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('requested');
        expect(await rows()).toEqual({ metadata: [unknown], chunks: [] });
        expect(receiver.callbacks.onAssetAvailable).not.toHaveBeenCalled();
        expect(receiver.sent).toHaveLength(1);
    });

    it('reports an integrity refusal when real incoming completion displaced a live stage membership', async () => {
        const blob = new Blob(['overlapping original']);
        const sender = endpoint();
        const receiver = endpoint();
        const hash = await sender.transfer.addLocalAsset(blob, 'kick.wav');
        receiver.transfer.requestAsset(hash);
        expect(await receiver.settled).toBe('requested');
        await sender.transfer.handleMessage('receiver', receiver.sent[0]!);
        await receiver.transfer.handleMessage('sender', sender.responses[0]!);
        const staged = await receiver.transfer.stageLocalAsset(blob, 'kick.wav');
        for (const response of sender.responses.slice(1)) {
            await receiver.transfer.handleMessage('sender', response);
        }
        await receiver.available;
        expect(() => receiver.transfer.promoteStagedAsset(staged.leaseId)).toThrow(
            `Cannot promote missing staged asset lease: ${staged.leaseId}`
        );
        expect(receiver.transfer.hasAsset(hash)).toBe(true);
    });

    it('runs the real installed session callback into normal active-clip PCM cache and export after disconnecting the library', async () => {
        const bytes = new Uint8Array([21, 23, 27, 31]);
        const original = endpoint();
        const hash = await original.transfer.addLocalAsset(new Blob([bytes]), 'kick.wav');
        await seedBinding(hash);
        const read = armNativeLibrary(bytes);
        original.transfer.dispose();
        vi.spyOn(AutomergeSync.prototype, 'start').mockImplementation(() => undefined);
        const peer = await runtime.initialize('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        const requests: PeerMessage[] = [];
        vi.spyOn(peer, 'broadcastCrdtSync').mockImplementation((message) => {
            requests.push(message);
        });
        const transfer = runtime.state.assetTransfer;
        if (!transfer) {
            throw new TypeError('Expected the real installed asset transfer');
        }
        const bufferId = `library-active-${crypto.randomUUID()}`;
        installed.tracks.push({
            id: 'active-track',
            clips: [{ id: 'active-clip', audioBufferId: bufferId, assetHash: hash }],
        });
        const pcm = decodedBuffer();
        installed.decode.mockResolvedValue(pcm);
        transfer.requestAsset(hash);
        await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId })).toBe(pcm));
        expect(installed.decode).toHaveBeenCalledTimes(1);
        expect(new Uint8Array(installed.decode.mock.calls[0]![0])).toEqual(bytes);
        read.mockRejectedValue(new Error('library disconnected after copied fulfillment'));
        const exported = await exportCachedAudioBuffers({ bufferIds: [bufferId] });
        expect(exported[bufferId]).toEqual({
            sampleRate: 48000,
            numberOfChannels: 1,
            channelData: [btoa(String.fromCharCode(...new Uint8Array(pcm.getChannelData(0).buffer)))],
        });
        expect(getCachedAudioBuffer({ bufferId })?.getChannelData(0)).toEqual(pcm.getChannelData(0));
        expect(requests).toEqual([]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(new Uint8Array(await transfer.getAsset(hash)!.arrayBuffer())).toEqual(bytes);
    });

    it('leaves successor project audio empty when a local-hit decode outlives its installed session', async () => {
        const bytes = new Uint8Array([67, 71, 73, 79]);
        const hash = await chunkDigest(bytes);
        await seedBinding(hash);
        armNativeLibrary(bytes);
        vi.spyOn(AutomergeSync.prototype, 'start').mockImplementation(() => undefined);
        const peer = await runtime.initialize(OWNER);
        const requests = vi.spyOn(peer, 'broadcastCrdtSync');
        const transfer = runtime.state.assetTransfer;
        if (!transfer) {
            throw new TypeError('Expected the real installed asset transfer');
        }
        const bufferId = `library-successor-${crypto.randomUUID()}`;
        installed.tracks.push({
            id: 'active-track',
            clips: [{ id: 'active-clip', audioBufferId: bufferId, assetHash: hash }],
        });
        const decoding = Promise.withResolvers<AudioBuffer>();
        installed.decode.mockReturnValue(decoding.promise);
        transfer.requestAsset(hash);
        await vi.waitFor(() => expect(installed.decode).toHaveBeenCalledOnce());

        runtime.cleanup();
        await runtime.settleRetainedTeardown();
        await runtime.initialize('cccccccc-cccc-8ccc-8ccc-cccccccccccc');
        expect(getCachedAudioBuffer({ bufferId })).toBeNull();
        decoding.resolve(decodedBuffer());
        await decoding.promise;

        expect(getCachedAudioBuffer({ bufferId })).toBeNull();
        expect(requests).not.toHaveBeenCalled();
        expect(transfer.hasAsset(hash)).toBe(false);
    });

    it('reuses resident library audio when a separately imported clip becomes active after delivery', async () => {
        const bytes = new Uint8Array([41, 43, 47, 53]);
        const hash = await chunkDigest(bytes);
        await seedBinding(hash);
        const read = armNativeLibrary(bytes);
        vi.spyOn(AutomergeSync.prototype, 'start').mockImplementation(() => undefined);
        const peer = await runtime.initialize(OWNER);
        const requests = vi.spyOn(peer, 'broadcastCrdtSync');
        const transfer = runtime.state.assetTransfer;
        if (!transfer) {
            throw new TypeError('Expected the real installed asset transfer');
        }
        const firstBufferId = `resident-first-${crypto.randomUUID()}`;
        const laterBufferId = `resident-later-${crypto.randomUUID()}`;
        const firstClip = { id: 'first-clip', audioBufferId: firstBufferId, assetHash: hash };
        installed.tracks.push({ id: 'first-track', clips: [firstClip] });
        const firstPCM = decodedBuffer();
        const laterPCM = decodedBuffer();
        installed.decode.mockResolvedValueOnce(firstPCM).mockResolvedValue(laterPCM);

        transfer.requestAsset(hash);
        await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: firstBufferId })).toBe(firstPCM));
        expect(read).toHaveBeenCalledTimes(1);
        expect(installed.decode).toHaveBeenCalledTimes(1);
        const state: unknown = Reflect.get(transfer, 'state');
        if (!isRecord(state)) {
            throw new TypeError('Expected the transfer state owner');
        }
        const callbacks: unknown = Reflect.get(state, 'callbacks');
        if (!hasAvailabilityCallback(callbacks)) {
            throw new TypeError('Expected the actual installed availability callback');
        }
        const available = vi.spyOn(callbacks, 'onAssetAvailable');
        const laterClip = {
            id: 'later-clip',
            trackId: 'later-track',
            name: 'Later clip',
            startBeat: 0,
            endBeat: 4,
            type: 'audio',
            audioBufferId: laterBufferId,
            assetHash: hash,
            fadeInBeats: 0,
            fadeOutBeats: 0,
            gain: 1,
            color: '#ff0000',
            locked: false,
            muted: false,
        } satisfies Clip;
        installed.tracks.splice(0, installed.tracks.length, { id: 'later-track', clips: [laterClip] });
        hydrateTracksForProject({
            tracks: [{ id: 'later-track', name: 'Later track', kind: 'audio', clips: [laterClip] }],
        });

        await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: laterBufferId })).toBe(laterPCM));
        hydrateTracksForProject({
            tracks: [{ id: 'later-track', name: 'Later track', kind: 'audio', clips: [laterClip] }],
        });
        expect(getCachedAudioBuffer({ bufferId: firstBufferId })).toBe(firstPCM);
        expect(installed.decode).toHaveBeenCalledTimes(2);
        expect(read).toHaveBeenCalledTimes(1);
        expect(available).not.toHaveBeenCalled();
        expect(requests).not.toHaveBeenCalled();
        expect(new Uint8Array(installed.decode.mock.calls[1]![0])).toEqual(bytes);
    });

    it.each(['complete', 'held'])(
        'admits a reactivated queued alias while the first read is held and keeps its %s ownership',
        async (secondDecode) => {
            const bytes = new Uint8Array([83, 89, 97, 101]);
            const hash = await chunkDigest(bytes);
            await seedBinding(hash);
            const originalRead = armNativeLibrary(bytes);
            vi.spyOn(AutomergeSync.prototype, 'start').mockImplementation(() => undefined);
            const peer = await runtime.initialize(OWNER);
            const requests = vi.spyOn(peer, 'broadcastCrdtSync');
            const transfer = runtime.state.assetTransfer;
            if (!transfer) {
                throw new TypeError('Expected the real installed asset transfer');
            }
            transfer.requestAsset(hash);
            await vi.waitFor(() => expect(transfer.getAsset(hash)).toBeDefined());
            const blob = transfer.getAsset(hash);
            if (!blob) {
                throw new TypeError('Expected verified resident raw audio');
            }
            const firstBufferId = `queued-first-${crypto.randomUUID()}`;
            const secondBufferId = `queued-second-${crypto.randomUUID()}`;
            const makeClip = (id: string, audioBufferId: string) =>
                ({
                    id,
                    trackId: 'queued-track',
                    name: id,
                    startBeat: 0,
                    endBeat: 4,
                    type: 'audio' as const,
                    audioBufferId,
                    assetHash: hash,
                    fadeInBeats: 0,
                    fadeOutBeats: 0,
                    gain: 1,
                    color: '#ff0000',
                    locked: false,
                    muted: false,
                }) satisfies Clip;
            const first = makeClip('queued-first', firstBufferId);
            const second = makeClip('queued-second', secondBufferId);
            const publish = (clips: ReturnType<typeof makeClip>[]) => {
                installed.tracks.splice(0, installed.tracks.length, { id: 'queued-track', clips });
                hydrateTracksForProject({
                    tracks: [{ id: 'queued-track', name: 'Queued track', kind: 'audio', clips }],
                });
            };
            const firstEntered = Promise.withResolvers<void>();
            const releaseFirst = Promise.withResolvers<void>();
            const releaseSecond = Promise.withResolvers<AudioBuffer>();
            const residentRead = blob.arrayBuffer.bind(blob);
            const reads = vi.spyOn(blob, 'arrayBuffer').mockImplementationOnce(async () => {
                firstEntered.resolve();
                await releaseFirst.promise;
                return residentRead();
            });
            const firstPCM = decodedBuffer();
            const secondPCM = decodedBuffer();
            if (secondDecode === 'held') {
                installed.decode.mockReturnValueOnce(releaseSecond.promise).mockResolvedValue(firstPCM);
            } else {
                installed.decode.mockResolvedValueOnce(secondPCM).mockResolvedValue(firstPCM);
            }

            try {
                publish([first, second]);
                await firstEntered.promise;
                expect(reads).toHaveBeenCalledOnce();
                expect(installed.decode).not.toHaveBeenCalled();
                publish([first]);
                publish([first, second]);

                if (secondDecode === 'held') {
                    await vi.waitFor(() => expect(installed.decode).toHaveBeenCalledOnce());
                    expect(getCachedAudioBuffer({ bufferId: secondBufferId })).toBeNull();
                } else {
                    await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: secondBufferId })).toBe(secondPCM));
                }
                expect(getCachedAudioBuffer({ bufferId: firstBufferId })).toBeNull();
                expect(reads).toHaveBeenCalledTimes(2);
                expect(originalRead).toHaveBeenCalledOnce();
                expect(requests).not.toHaveBeenCalled();

                releaseFirst.resolve();
                await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: firstBufferId })).toBe(firstPCM));
                publish([first, second]);
                publish([first]);
                publish([first, second]);
                expect(reads).toHaveBeenCalledTimes(2);
                expect(installed.decode).toHaveBeenCalledTimes(2);
                releaseSecond.resolve(secondPCM);
                await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: secondBufferId })).toBe(secondPCM));
                expect(reads).toHaveBeenCalledTimes(2);
                expect(installed.decode).toHaveBeenCalledTimes(2);
                expect(originalRead).toHaveBeenCalledOnce();
                expect(requests).not.toHaveBeenCalled();
            } finally {
                releaseFirst.resolve();
                releaseSecond.resolve(secondPCM);
            }
        }
    );

    it.each([
        { phase: 'read', change: 'hash' },
        { phase: 'read', change: 'buffer' },
        { phase: 'read', change: 'track' },
        { phase: 'read', change: 'cache' },
        { phase: 'decode', change: 'hash' },
        { phase: 'decode', change: 'buffer' },
        { phase: 'decode', change: 'track' },
        { phase: 'decode', change: 'cache' },
    ])(
        'fences a local hit when $change changes during session $phase and still resolves a later alias',
        async ({ phase, change }) => {
            const bytes = new Uint8Array([47, 53, 59, 61]);
            const hash = await chunkDigest(bytes);
            await seedBinding(hash);
            armNativeLibrary(bytes);
            vi.spyOn(AutomergeSync.prototype, 'start').mockImplementation(() => undefined);
            const peer = await runtime.initialize(OWNER);
            const requests = vi.spyOn(peer, 'broadcastCrdtSync');
            const transfer = runtime.state.assetTransfer;
            if (!transfer) {
                throw new TypeError('Expected the real installed asset transfer');
            }
            const firstBufferId = `library-held-${crypto.randomUUID()}`;
            const laterBufferId = `library-later-${crypto.randomUUID()}`;
            const firstClip = { id: 'first-clip', audioBufferId: firstBufferId, assetHash: hash };
            installed.tracks.push(
                { id: 'first-track', clips: [firstClip] },
                { id: 'later-track', clips: [{ id: 'later-clip', audioBufferId: laterBufferId, assetHash: hash }] }
            );
            const entered = Promise.withResolvers<void>();
            const release = Promise.withResolvers<void>();
            const stalePCM = decodedBuffer();
            const currentPCM = decodedBuffer();
            const laterPCM = decodedBuffer();
            if (phase === 'read') {
                const read = Blob.prototype.arrayBuffer;
                let held = false;
                vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function (this: Blob) {
                    if (!held && !(this instanceof File) && this.size === bytes.byteLength) {
                        held = true;
                        entered.resolve();
                        await release.promise;
                    }
                    return read.call(this);
                });
                installed.decode.mockResolvedValue(laterPCM);
            } else {
                installed.decode
                    .mockImplementationOnce(async () => {
                        entered.resolve();
                        await release.promise;
                        return stalePCM;
                    })
                    .mockResolvedValue(laterPCM);
            }
            transfer.requestAsset(hash);
            try {
                await entered.promise;
                const replacementClip = {
                    ...firstClip,
                    assetHash: change === 'hash' ? `sha256:${'f'.repeat(64)}` : hash,
                    audioBufferId: change === 'buffer' ? `replacement-${crypto.randomUUID()}` : firstBufferId,
                };
                installed.tracks.splice(0, 1, {
                    id: change === 'track' ? 'moved-track' : 'first-track',
                    clips: [replacementClip],
                });
                if (change === 'cache') {
                    cacheAudioBuffer({ bufferId: firstBufferId, buffer: currentPCM });
                }
            } finally {
                release.resolve();
            }
            await vi.waitFor(() => expect(getCachedAudioBuffer({ bufferId: laterBufferId })).toBe(laterPCM));
            expect(getCachedAudioBuffer({ bufferId: firstBufferId })).toBe(change === 'cache' ? currentPCM : null);
            expect(installed.decode).toHaveBeenCalledTimes(phase === 'read' ? 1 : 2);
            expect(requests).not.toHaveBeenCalled();
            expect(new Uint8Array(await transfer.getAsset(hash)!.arrayBuffer())).toEqual(bytes);
        }
    );
});

describe('original retention without showDirectoryPicker (Firefox)', () => {
    beforeEach(() => {
        vi.stubGlobal('showDirectoryPicker', undefined);
    });

    it('reopens promoted stageLocalAsset originals from IndexedDB in a cold transfer without a directory picker', async () => {
        const firstBytes = new Uint8Array([82, 73, 70, 70, 11, 22, 33, 44, 55, 66, 77, 88]);
        const secondBytes = new Uint8Array([82, 73, 70, 70, 99, 88, 77, 66, 55, 44, 33, 22]);
        const current = endpoint(OWNER);
        const staged = await current.transfer.stageLocalAsset(
            new Blob([firstBytes], { type: 'audio/wav' }),
            'fresh-import.wav'
        );
        const second = await current.transfer.stageLocalAsset(
            new Blob([secondBytes], { type: 'audio/wav' }),
            'second-import.wav'
        );
        expect(typeof staged.hash).toBe('string');
        expect(second.hash).not.toBe(staged.hash);
        expect(current.transfer.promoteStagedAsset(staged.leaseId)).toBe(true);
        expect(current.transfer.promoteStagedAsset(second.leaseId)).toBe(true);

        expect((await current.transfer.reopenDurableAsset(staged.hash)).status).toBe('opened');

        const cold = endpoint(OWNER);
        const reopened = await cold.transfer.reopenDurableAsset(staged.hash);
        expect(reopened.status).toBe('opened');
        expect(Array.from(new Uint8Array(await cold.transfer.getAsset(staged.hash)!.arrayBuffer()))).toEqual(
            Array.from(firstBytes)
        );
        expect((await cold.transfer.reopenDurableAsset(second.hash)).status).toBe('opened');
        expect(Array.from(new Uint8Array(await cold.transfer.getAsset(second.hash)!.arrayBuffer()))).toEqual(
            Array.from(secondBytes)
        );
    });

    it('retains a resident local original through retainLocalOriginal without a directory picker', async () => {
        const bytes = new Uint8Array([82, 73, 70, 70, 101, 102, 103, 104, 105, 106]);
        const current = endpoint(OWNER);
        const hash = await current.transfer.addLocalAsset(new Blob([bytes], { type: 'audio/wav' }), 'resident.wav');

        await expect(current.transfer.retainLocalOriginal(hash)).resolves.toBe(true);

        const cold = endpoint(OWNER);
        const reopened = await cold.transfer.reopenDurableAsset(hash);
        expect(reopened.status).toBe('opened');
        expect(Array.from(new Uint8Array(await cold.transfer.getAsset(hash)!.arrayBuffer()))).toEqual(
            Array.from(bytes)
        );
    });

    it('rejects a tampered resident original in retainLocalOriginal without persisting anything', async () => {
        const originalBytes = new Uint8Array([11, 13, 17, 19, 23]);
        const tamperedBytes = new Uint8Array([29, 31, 37, 41, 43]);
        const hash = await chunkDigest(originalBytes);
        const current = endpoint(OWNER);
        vi.spyOn(current.transfer, 'getAsset').mockImplementation((requestedHash) =>
            requestedHash === hash ? new Blob([tamperedBytes], { type: 'audio/wav' }) : undefined
        );

        await expect(current.transfer.retainLocalOriginal(hash)).rejects.toThrow(
            'Resident project original has changed'
        );

        const cold = endpoint(OWNER);
        expect(await cold.transfer.reopenDurableAsset(hash)).toMatchObject({
            status: 'failed',
            reason: 'missing-asset',
        });
    });
});
