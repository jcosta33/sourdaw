import { Blob as NodeBlob } from 'node:buffer';

import { IDBFactory, IDBObjectStore as FakeObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { awaitRequest, awaitTransaction } from '#/infra/storage/awaitIndexedDb';

import {
    AUDIO_BUFFER_METADATA_STORE as META_STORE,
    AUDIO_BUFFER_PCM_STORE as PCM_STORE,
    STORED_PCM_RANGE_BYTES,
} from '../../models/AudioBufferStorageSchema';
import { FOLDER_PCM_STAGE_KEY, isFolderPcmStageKey } from '../../models/FolderPcmStorage';
import { enqueueImportedPcmRows } from '../../stores/audioBufferCacheRows';
import { persistFolderPcm } from '../folderPcmStorage';

import type {
    FolderDurabilitySource,
    FolderPcmPersistenceInput,
    FolderPcmStageKey,
} from '../../models/FolderPcmStorage';

const BUFFER_ID = 'shared-pcm';
const FOREIGN_KEY: FolderPcmStageKey = [FOLDER_PCM_STAGE_KEY, 'another-attempt', 0, 0];
const FOREIGN_BYTES = new Uint8Array([13, 29, 53, 97]);
const FIRST_RANGE = new Uint8Array(new Float32Array([0.25, -0.5]).buffer);
const TAIL_RANGE = new Uint8Array(new Float32Array([0.875]).buffer);
const CHANNEL_BYTES = FIRST_RANGE.byteLength + TAIL_RANGE.byteLength;
const OLD_SAMPLES = new Float32Array([-0.9375, 0.625]);
const OLD_PCM = {
    sampleRate: 44_100,
    numberOfChannels: 1,
    channelData: [OLD_SAMPLES],
    lastAccessed: 17,
    sizeInBytes: OLD_SAMPLES.byteLength,
};
const OLD_METADATA = {
    lastAccessed: OLD_PCM.lastAccessed,
    sizeInBytes: OLD_PCM.sizeInBytes,
    persistenceRevision: 'old-revision',
    freezeProjectId: 31,
};
const NEW_METADATA = {
    lastAccessed: 29,
    sizeInBytes: CHANNEL_BYTES,
    persistenceRevision: 'new-revision',
};

type ReadChannel = FolderDurabilitySource['readChannel'];

function readRanges(ranges: readonly Uint8Array<ArrayBuffer>[]): ReadChannel {
    return async (_channel, _isCurrent, write) => {
        for (const range of ranges) {
            await write(range);
        }
    };
}

function pendingImport(
    database: IDBDatabase,
    {
        readChannel = readRanges([FIRST_RANGE, TAIL_RANGE]),
        channelBytes = CHANNEL_BYTES,
        isCurrent = () => true,
    }: { readChannel?: ReadChannel; channelBytes?: number; isCurrent?: () => boolean } = {}
): FolderPcmPersistenceInput {
    return {
        database,
        entries: [
            {
                folderPcm: { data: { readChannel }, channelBytes, sampleRate: 48_000, numberOfChannels: 1 },
                createRow: (pcm) => {
                    if (!pcm) {
                        throw new Error('Expected staged folder PCM');
                    }
                    return {
                        id: BUFFER_ID,
                        data: { ...pcm, lastAccessed: NEW_METADATA.lastAccessed },
                        metadata: NEW_METADATA,
                    };
                },
            },
        ],
        isCurrent,
        enqueueRows: enqueueImportedPcmRows,
        abortTransaction: (transaction) => transaction.abort(),
        registerCommit: () => () => undefined,
    };
}

async function openSeededDatabase(): Promise<IDBDatabase> {
    const open = new IDBFactory().open('folder-pcm-storage');
    open.onupgradeneeded = () => {
        open.result.createObjectStore(PCM_STORE);
        open.result.createObjectStore(META_STORE);
    };
    const database = await awaitRequest(open);
    const write = database.transaction([PCM_STORE, META_STORE], 'readwrite');
    const committed = awaitTransaction(write);
    const buffers = write.objectStore(PCM_STORE);
    buffers.put(OLD_PCM, BUFFER_ID);
    buffers.put(new Blob([FOREIGN_BYTES]), FOREIGN_KEY);
    write.objectStore(META_STORE).put(OLD_METADATA, BUFFER_ID);
    await committed;
    return database;
}

async function blobBytes(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
    if (!(value instanceof Blob)) {
        throw new TypeError('Expected stored Blob bytes');
    }
    return new Uint8Array(await value.arrayBuffer());
}

async function readRowsAfterStagingCleanup(database: IDBDatabase) {
    const transaction = database.transaction([PCM_STORE, META_STORE]);
    const buffers = transaction.objectStore(PCM_STORE);
    const metadata = transaction.objectStore(META_STORE);
    const [data, meta, bufferKeys, metadataKeys, foreign] = await Promise.all([
        awaitRequest<unknown>(buffers.get(BUFFER_ID)),
        awaitRequest<unknown>(metadata.get(BUFFER_ID)),
        awaitRequest(buffers.getAllKeys()),
        awaitRequest(metadata.getAllKeys()),
        awaitRequest<unknown>(buffers.get(FOREIGN_KEY)),
        awaitTransaction(transaction),
    ]);
    expect(bufferKeys).toHaveLength(2);
    const [ordinaryKey, foreignKey] = bufferKeys;
    expect(ordinaryKey).toBe(BUFFER_ID);
    if (!Array.isArray(foreignKey)) {
        throw new TypeError('Expected the foreign staging key');
    }
    expect(Array.from(foreignKey)).toStrictEqual(FOREIGN_KEY);
    expect(Array.from(metadataKeys)).toStrictEqual([BUFFER_ID]);
    expect(Array.from(await blobBytes(foreign))).toStrictEqual(Array.from(FOREIGN_BYTES));
    return { data, meta };
}

function expectMetadata(meta: unknown, expected: typeof OLD_METADATA | typeof NEW_METADATA): void {
    if (meta === null || typeof meta !== 'object' || Array.isArray(meta)) {
        throw new TypeError('Expected durable PCM metadata');
    }
    const entries = Object.entries(meta);
    const expectedEntries = Object.entries(expected);
    expect(entries).toHaveLength(expectedEntries.length);
    expect(entries).toEqual(expect.arrayContaining(expectedEntries));
}

async function expectOriginalRows(database: IDBDatabase): Promise<void> {
    const { data, meta } = await readRowsAfterStagingCleanup(database);
    expectMetadata(meta, OLD_METADATA);
    if (data === null || typeof data !== 'object' || !('channelData' in data) || !Array.isArray(data.channelData)) {
        throw new TypeError('Expected the prior typed PCM row');
    }
    const { channelData, ...properties } = data;
    expect(properties).toStrictEqual({
        sampleRate: OLD_PCM.sampleRate,
        numberOfChannels: OLD_PCM.numberOfChannels,
        lastAccessed: OLD_PCM.lastAccessed,
        sizeInBytes: OLD_PCM.sizeInBytes,
    });
    expect(channelData).toHaveLength(1);
    const [channel]: unknown[] = channelData;
    if (!ArrayBuffer.isView(channel)) {
        throw new TypeError('Expected a typed channel from IndexedDB');
    }
    // IndexedDB's structured clone can return a Float32Array from another realm.
    expect(Object.prototype.toString.call(channel)).toBe('[object Float32Array]');
    const bytes = new Uint8Array(channel.buffer, channel.byteOffset, channel.byteLength);
    expect(Array.from(bytes)).toStrictEqual(Array.from(new Uint8Array(OLD_SAMPLES.buffer)));
}

describe('folder PCM storage rollback', () => {
    let database: IDBDatabase;

    beforeEach(async () => {
        // fake-indexeddb's structured clone preserves Node's Blob backing.
        vi.stubGlobal('Blob', NodeBlob);
        database = await openSeededDatabase();
    });

    afterEach(() => {
        database.close();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it('removes a committed prefix when the next staging put throws', async () => {
        const put = FakeObjectStore.prototype.put;
        let firstKey: FolderPcmStageKey | undefined;
        let laterStageAborted = false;
        vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            if (this.name === PCM_STORE && key !== undefined && isFolderPcmStageKey(key)) {
                if (key[3] === 1) {
                    this.transaction.addEventListener('abort', () => {
                        laterStageAborted = true;
                    });
                    return put.call(this, Symbol('uncloneable staged PCM'), key);
                }
                firstKey = key;
            }
            return put.call(this, value, key);
        });

        let committedPrefix: Uint8Array<ArrayBuffer> | undefined;
        const input = pendingImport(database, {
            readChannel: async (_channel, _isCurrent, write) => {
                await write(FIRST_RANGE);
                if (!firstKey) {
                    throw new Error('Expected the first staged range key');
                }
                const store = database.transaction(PCM_STORE).objectStore(PCM_STORE);
                committedPrefix = await blobBytes(await awaitRequest<unknown>(store.get(firstKey)));
                await write(TAIL_RANGE);
            },
        });
        await expect(persistFolderPcm(input)).rejects.toMatchObject({ name: 'DataCloneError' });
        expect(committedPrefix).toEqual(FIRST_RANGE);
        expect(laterStageAborted).toBe(true);
        await expectOriginalRows(database);
    });

    it('rolls back the queued PCM when the metadata put throws and can retry the same input', async () => {
        const put = FakeObjectStore.prototype.put;
        let queuedPcm: IDBRequest<IDBValidKey> | undefined;
        const brokenWrite = vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (
            this: IDBObjectStore,
            value,
            key
        ) {
            if (this.name === META_STORE && key === BUFFER_ID) {
                return put.call(this, Symbol('uncloneable PCM metadata'), key);
            }
            const request = put.call(this, value, key);
            if (this.name === PCM_STORE && key === BUFFER_ID) {
                queuedPcm = request;
            }
            return request;
        });
        const input = pendingImport(database);
        await expect(persistFolderPcm(input)).rejects.toMatchObject({ name: 'DataCloneError' });
        expect(queuedPcm?.error?.name).toBe('AbortError');
        await expectOriginalRows(database);

        brokenWrite.mockRestore();
        await persistFolderPcm(input);
        const { data, meta } = await readRowsAfterStagingCleanup(database);
        expectMetadata(meta, NEW_METADATA);
        if (
            data === null ||
            typeof data !== 'object' ||
            !('channelBlobs' in data) ||
            !Array.isArray(data.channelBlobs)
        ) {
            throw new TypeError('Expected committed channel Blobs');
        }
        const { channelBlobs, ...properties } = data;
        expect(properties).toStrictEqual({
            format: 'blob-pcm-v1',
            sampleRate: 48_000,
            numberOfChannels: 1,
            sizeInBytes: CHANNEL_BYTES,
            lastAccessed: NEW_METADATA.lastAccessed,
        });
        expect(channelBlobs).toHaveLength(1);
        expect(Array.from(await blobBytes(channelBlobs[0]))).toStrictEqual([...FIRST_RANGE, ...TAIL_RANGE]);
    });

    it.each([
        {
            limit: 'transfer window',
            range: new Uint8Array(STORED_PCM_RANGE_BYTES + Float32Array.BYTES_PER_ELEMENT),
            channelBytes: FIRST_RANGE.byteLength + STORED_PCM_RANGE_BYTES + Float32Array.BYTES_PER_ELEMENT,
        },
        {
            limit: 'declared channel length',
            range: FIRST_RANGE,
            channelBytes: CHANNEL_BYTES,
        },
    ])('rejects ranges exceeding the $limit without replacing prior data', async ({ range, channelBytes }) => {
        const input = pendingImport(database, { channelBytes, readChannel: readRanges([FIRST_RANGE, range]) });
        await expect(persistFolderPcm(input)).rejects.toThrow('Invalid authenticated project PCM range');
        await expectOriginalRows(database);
    });

    it('removes incomplete staging when the source ends before the declared channel length', async () => {
        const input = pendingImport(database, { readChannel: readRanges([FIRST_RANGE]) });
        await expect(persistFolderPcm(input)).rejects.toThrow('Authenticated project PCM length changed');
        await expectOriginalRows(database);
    });

    it.each([
        {
            storedRange: 'a typed array',
            makeRange: () => FIRST_RANGE,
            error: 'Staged project PCM range is unavailable',
        },
        {
            storedRange: 'a short Blob',
            makeRange: () => new Blob([TAIL_RANGE]),
            error: 'Staged project PCM length changed',
        },
    ])('discards unusable staged ranges when storage returns $storedRange', async ({ error, makeRange }) => {
        const put = FakeObjectStore.prototype.put;
        vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            if (this.name === PCM_STORE && key !== undefined && isFolderPcmStageKey(key) && key[3] === 0) {
                return put.call(this, makeRange(), key);
            }
            return put.call(this, value, key);
        });
        await expect(persistFolderPcm(pendingImport(database))).rejects.toThrow(error);
        await expectOriginalRows(database);
    });

    it('rolls back when request success observes revoked authority before commit', async () => {
        const put = FakeObjectStore.prototype.put;
        let current = true;
        vi.spyOn(FakeObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            const request = put.call(this, value, key);
            if (this.name === PCM_STORE && key === BUFFER_ID) {
                request.addEventListener('success', () => {
                    current = false;
                });
            }
            return request;
        });
        const input = pendingImport(database, { isCurrent: () => current });
        await expect(persistFolderPcm(input)).rejects.toThrow(/^IDB transaction (failed|aborted)$/);
        expect(current).toBe(false);
        await expectOriginalRows(database);
    });
});
