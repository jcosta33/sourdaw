import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createControlledLockManager } from '#/infra/testing/createControlledLockManager';

import { AUDIO_BUFFER_METADATA_STORE, AUDIO_BUFFER_PCM_STORE } from '../../models/AudioBufferStorageSchema';
import { audioBufferCache, openAudioBufferCacheDatabase } from '../audioBufferCache';
import { setDurableAudioBufferOwnershipProvider } from '../durableAudioBufferOwnership';

import { flushIndexedDbTasks, installFakeAudioIndexedDb } from './fakeAudioBufferIndexedDb';
import { installTestAudioBufferConstructor } from './preparedAudioBufferTestSupport';

function makeAudioBuffer(channelData: Float32Array[], sampleRate = 48_000): AudioBuffer {
    return {
        getChannelData: (channelNumber: number) => channelData[channelNumber]!,
        length: channelData[0]?.length ?? 0,
        numberOfChannels: channelData.length,
        sampleRate,
        duration: (channelData[0]?.length ?? 0) / sampleRate,
        copyFromChannel: () => undefined,
        copyToChannel: () => undefined,
    } as unknown as AudioBuffer;
}

function makeContext(): BaseAudioContext {
    return {
        createBuffer: (numberOfChannels: number, length: number, sampleRate: number) =>
            makeAudioBuffer(
                Array.from({ length: numberOfChannels }, () => new Float32Array(length)),
                sampleRate
            ),
    } as unknown as BaseAudioContext;
}

function writeIdbRow(db: IDBDatabase, id: string, data: unknown, metadata: unknown): Promise<void> {
    return new Promise((resolve, reject) => {
        const tx = db.transaction([AUDIO_BUFFER_PCM_STORE, AUDIO_BUFFER_METADATA_STORE], 'readwrite');
        tx.objectStore(AUDIO_BUFFER_PCM_STORE).put(data, id);
        tx.objectStore(AUDIO_BUFFER_METADATA_STORE).put(metadata, id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('Failed to write audio IndexedDB row'));
    });
}

describe('audioBufferCache binary export capture', () => {
    let indexedDb: ReturnType<typeof installFakeAudioIndexedDb>;

    beforeEach(() => {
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
        setDurableAudioBufferOwnershipProvider(() => Promise.resolve([]));
        installTestAudioBufferConstructor();
        indexedDb = installFakeAudioIndexedDb();
    });

    afterEach(async () => {
        await flushIndexedDbTasks(4);
        if (indexedDb.liveConnectionCount() > 0) {
            indexedDb.fireAbnormalClose();
        }
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('captures resident, legacy Float32Array IDB, and blob-pcm-v1 IDB entries with freeze ownership and zero btoa calls', async () => {
        const btoaSpy = vi.fn(() => {
            throw new Error('btoa must never be called during binary export capture');
        });
        vi.stubGlobal('btoa', btoaSpy);

        const residentSamples = new Float32Array([0.1, -0.2, 0.3, -0.4]);
        audioBufferCache.set('resident-frozen', makeAudioBuffer([residentSamples]), { freezeProjectId: 42 });
        await flushIndexedDbTasks(4);

        const legacySamples = new Float32Array([0.5, -0.6, 0.7, -0.8]);
        const blobSamples = new Float32Array([0.25, 0.5, -0.25, -0.5]);
        const blobBytes = new Uint8Array(blobSamples.buffer.slice(0));
        const db = await openAudioBufferCacheDatabase();
        await writeIdbRow(
            db,
            'evicted-legacy',
            {
                sampleRate: 48_000,
                numberOfChannels: 1,
                channelData: [legacySamples],
                sizeInBytes: legacySamples.byteLength,
                lastAccessed: Date.now(),
            },
            { lastAccessed: Date.now(), sizeInBytes: legacySamples.byteLength, freezeProjectId: 99 }
        );
        await writeIdbRow(
            db,
            'evicted-blob',
            {
                format: 'blob-pcm-v1',
                sampleRate: 44_100,
                numberOfChannels: 1,
                channelBlobs: [new Blob([blobBytes])],
                sizeInBytes: blobBytes.byteLength,
                lastAccessed: Date.now(),
            },
            {
                lastAccessed: Date.now(),
                sizeInBytes: blobBytes.byteLength,
                persistenceRevision: 'rev-blob-1',
            }
        );

        const captured = await audioBufferCache.captureBuffersForExport([
            'resident-frozen',
            'evicted-legacy',
            'evicted-blob',
            'missing-id',
        ]);

        expect(btoaSpy).not.toHaveBeenCalled();
        expect(Object.keys(captured).sort()).toEqual(['evicted-blob', 'evicted-legacy', 'resident-frozen']);

        expect(captured['resident-frozen']?.freezeProjectId).toBe(42);
        expect(Array.from(await captured['resident-frozen']!.readChannelSlice(0, 1, 2))).toEqual(
            Array.from(residentSamples.subarray(1, 3))
        );

        expect(captured['evicted-legacy']?.freezeProjectId).toBe(99);
        expect(Array.from(await captured['evicted-legacy']!.readChannelSlice(0, 0, 4))).toEqual(
            Array.from(legacySamples)
        );

        expect(captured['evicted-blob']?.sampleRate).toBe(44_100);
        expect(captured['evicted-blob']?.freezeProjectId).toBeUndefined();
        expect(Array.from(await captured['evicted-blob']!.readChannelSlice(0, 1, 3))).toEqual(
            Array.from(blobSamples.subarray(1, 4))
        );
    });

    it('refuses a captured stored reader after the same ID gains a new source', async () => {
        const samples = new Float32Array([0.2, -0.3, 0.4]);
        audioBufferCache.set('reader-setup', makeAudioBuffer([new Float32Array([0])]));
        await flushIndexedDbTasks(4);
        const db = await openAudioBufferCacheDatabase();
        await writeIdbRow(
            db,
            'replaced-export',
            {
                sampleRate: 48_000,
                numberOfChannels: 1,
                channelData: [samples],
                sizeInBytes: samples.byteLength,
                lastAccessed: Date.now(),
            },
            { lastAccessed: Date.now(), sizeInBytes: samples.byteLength }
        );

        const captured = await audioBufferCache.captureBuffersForExport(['replaced-export']);
        const reader = captured['replaced-export'];
        expect(reader).toBeDefined();
        expect(Array.from(await reader!.readChannelSlice(0, 0, samples.length))).toEqual(Array.from(samples));
        audioBufferCache.set('replaced-export', makeAudioBuffer([new Float32Array([0.9, 0.8, 0.7])]));
        expect(() => reader!.readChannelSlice(0, 0, samples.length)).toThrow('Stored PCM export was superseded');
    });

    it('rejects an in-flight stored channel read when its source is replaced', async () => {
        const samples = new Float32Array([0.125, -0.25, 0.5]);
        audioBufferCache.set('async-reader-setup', makeAudioBuffer([new Float32Array([0])]));
        await flushIndexedDbTasks(4);
        const db = await openAudioBufferCacheDatabase();
        await writeIdbRow(
            db,
            'replaced-during-read',
            {
                format: 'blob-pcm-v1',
                sampleRate: 48_000,
                numberOfChannels: 1,
                channelBlobs: [new Blob([new Uint8Array(samples.buffer)])],
                sizeInBytes: samples.byteLength,
                lastAccessed: Date.now(),
            },
            { lastAccessed: Date.now(), sizeInBytes: samples.byteLength, persistenceRevision: 'rev-held-reader' }
        );
        const captured = await audioBufferCache.captureBuffersForExport(['replaced-during-read']);
        const reader = captured['replaced-during-read'];
        expect(reader).toBeDefined();

        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const readArrayBuffer = Blob.prototype.arrayBuffer;
        vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function (this: Blob) {
            entered.resolve();
            await release.promise;
            return readArrayBuffer.call(this);
        });
        const reading = Promise.resolve(reader!.readChannelSlice(0, 0, samples.length));
        await entered.promise;
        audioBufferCache.set('replaced-during-read', makeAudioBuffer([new Float32Array([0.9, 0.8, 0.7])]));
        release.resolve();
        await expect(reading).rejects.toThrow('Stored PCM export was superseded');
    });

    it('preserves decodedFreezeProjectIds on importBuffers without base64', async () => {
        const samples = new Float32Array([0.25, -0.5, 0.75]);
        const candidate = audioBufferCache.importBuffers({
            context: makeContext(),
            buffers: {},
            decodedBuffers: { 'freeze-track-1': makeAudioBuffer([samples]) },
            decodedFreezeProjectIds: { 'freeze-track-1': 777 },
        });
        expect(candidate?.publish()).toBe(1);
        await expect(candidate?.persist()).resolves.toBe(true);

        const captured = await audioBufferCache.captureBuffersForExport(['freeze-track-1']);
        expect(captured['freeze-track-1']?.freezeProjectId).toBe(777);

        await audioBufferCache.garbageCollectFreezeFiles({ activeIds: new Set(), projectId: 777 });
        expect(audioBufferCache.has('freeze-track-1')).toBe(false);
    });
});
