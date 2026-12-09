import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createDurableAssetIndexedDb } from '../../repositories/durableAssetIndexedDb';
import { createDurableAssetRepository } from '../../repositories/durableAssetRepository';
import { repairCommittedFolderOriginal } from '../../repositories/repairCommittedFolderOriginal';
import { restoreProjectOriginalMedia } from '../restoreProjectOriginalMedia';

const indexedDb = createDurableAssetIndexedDb();

beforeAll(() => {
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
});
afterEach(() => vi.restoreAllMocks());
afterAll(() => vi.unstubAllGlobals());

async function original(text: string) {
    const bytes = new TextEncoder().encode(text);
    return { bytes, hash: await indexedDb.hashBlob(new Blob([bytes])) };
}

async function storageSnapshot() {
    const database = await indexedDb.openDurableAssetDatabase();
    const stores = Array.from(database.objectStoreNames);
    const transaction = database.transaction(stores, 'readonly');
    const completion = indexedDb.awaitTransaction(transaction);
    const values = await Promise.all(
        stores.map(
            (store) =>
                new Promise<unknown[]>((resolve, reject) => {
                    const request = transaction.objectStore(store).getAll();
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () => reject(request.error);
                })
        )
    );
    await completion;
    return JSON.stringify(values);
}

describe('restoreProjectOriginalMedia integrity before ownership', () => {
    it.each([0, 1])('rejects corrupt entry %i without changing any owner, lease or recovery', async (badIndex) => {
        const owner = `rejected-${badIndex}`;
        const first = await original(`first-${badIndex}`);
        const second = await original(`second-${badIndex}`);
        const existing = await original(`open-project-${badIndex}`);
        const repository = createDurableAssetRepository(owner);
        const saved = await repository.stageAsset(`saved-${badIndex}`, new Blob([existing.bytes]), 'saved.wav');
        await repository.promoteStagedAsset(saved.leaseId, saved.hash);
        const foreign = createDurableAssetRepository(`foreign-${badIndex}`);
        await foreign.stageAsset(`foreign-stage-${badIndex}`, new Blob([first.bytes]), 'shared.wav');
        const before = await storageSnapshot();
        const media = new Map([
            [first.hash, first.bytes],
            [second.hash, second.bytes],
        ]);
        media.set([first.hash, second.hash][badIndex]!, new Uint8Array([99]));

        await expect(restoreProjectOriginalMedia(owner, media, () => true)).rejects.toThrow();

        expect(await storageSnapshot()).toBe(before);
        expect(await repository.reopenDurableAsset(first.hash)).toMatchObject({
            status: 'failed',
            reason: 'asset-not-owned',
        });
        expect(await repository.reopenDurableAsset(existing.hash)).toMatchObject({ status: 'opened' });
    });

    it('retains both valid originals and preserves an already owned first entry', async () => {
        const owner = 'valid-two';
        const first = await original('valid-first');
        const second = await original('valid-second');
        await restoreProjectOriginalMedia(owner, new Map([[first.hash, first.bytes]]), () => true);
        await restoreProjectOriginalMedia(
            owner,
            new Map([
                [first.hash, first.bytes],
                [second.hash, second.bytes],
            ]),
            () => true
        );
        const repository = createDurableAssetRepository(owner);
        for (const entry of [first, second]) {
            const opened = await repository.reopenDurableAsset(entry.hash);
            expect(opened.status).toBe('opened');
            if (opened.status !== 'opened') {
                throw new Error('Expected owned original');
            }
            expect(Array.from(new Uint8Array(await opened.blob.arrayBuffer()))).toEqual(Array.from(entry.bytes));
        }
    });

    it('validates incoming bytes even when their claimed hash is already owned', async () => {
        const owner = 'existing-corrupt-incoming';
        const first = await original('already-owned');
        await restoreProjectOriginalMedia(owner, new Map([[first.hash, first.bytes]]), () => true);
        const before = await storageSnapshot();

        await expect(
            restoreProjectOriginalMedia(owner, new Map([[first.hash, new Uint8Array([0])]]), () => true)
        ).rejects.toThrow('hash mismatch');

        expect(await storageSnapshot()).toBe(before);
    });

    it('preserves an already owned first original when a later original is corrupt', async () => {
        const owner = 'owned-first-corrupt-second';
        const first = await original('owned-first');
        const second = await original('corrupt-after-owned-first');
        await restoreProjectOriginalMedia(owner, new Map([[first.hash, first.bytes]]), () => true);
        const before = await storageSnapshot();

        await expect(
            restoreProjectOriginalMedia(
                owner,
                new Map([
                    [first.hash, first.bytes],
                    [second.hash, new Uint8Array([0])],
                ]),
                () => true
            )
        ).rejects.toThrow('hash mismatch');

        expect(await storageSnapshot()).toBe(before);
        expect(await createDurableAssetRepository(owner).reopenDurableAsset(first.hash)).toMatchObject({
            status: 'opened',
        });
    });

    it('releases the actual staged hash if incoming bytes change after validation', async () => {
        const owner = 'changed-after-validation';
        const entry = await original('mutable-incoming');
        const changed = await original('Xutable-incoming');
        const nativeSlice = Blob.prototype.slice;
        vi.spyOn(Blob.prototype, 'slice').mockImplementationOnce(function (this: Blob, start, end, contentType) {
            const part = nativeSlice.call(this, start, end, contentType);
            const read = part.arrayBuffer.bind(part);
            part.arrayBuffer = async () => {
                const bytes = await read();
                entry.bytes.set(changed.bytes);
                return bytes;
            };
            return part;
        });

        await expect(
            restoreProjectOriginalMedia(owner, new Map([[entry.hash, entry.bytes]]), () => true)
        ).rejects.toThrow('hash mismatch');

        const repository = createDurableAssetRepository(owner);
        expect(await repository.reopenDurableAsset(changed.hash)).toMatchObject({
            status: 'failed',
            reason: 'missing-asset',
        });
        expect(await repository.resumeRecoveries()).toEqual({
            status: 'resumed',
            ownerId: owner,
            recoveryCount: 0,
            promotedHashes: [],
        });
    });

    it('repairs an owned corrupt original only for a verified committed folder', async () => {
        const owner = 'folder-repair';
        const entry = await original('verified-original');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset(
            'folder-repair-lease',
            new Blob([entry.bytes], { type: 'audio/wav' }),
            'original.wav'
        );
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, blob: new Blob(['corrupt-original!'], { type: 'audio/wav' }) });
        };
        await done;
        const before = await storageSnapshot();
        const input = new Map([[entry.hash, entry.bytes]]);
        await expect(restoreProjectOriginalMedia(owner, input, () => true)).rejects.toThrow('stored-hash-mismatch');
        expect(await storageSnapshot()).toBe(before);
        await restoreProjectOriginalMedia(owner, input, () => true, 'committed-folder');
        expect(await storageSnapshot()).toBe(before);
        const opened = await repository.reopenDurableAsset(entry.hash);
        expect(opened).toMatchObject({ status: 'opened', name: 'original.wav' });
        if (opened.status !== 'opened') {
            throw new Error('Expected repaired original');
        }
        expect(opened.blob.type).toBe('audio/wav');
        expect(Array.from(new Uint8Array(await opened.blob.arrayBuffer()))).toEqual(Array.from(entry.bytes));
        await expect(repository.reopenStagedAsset(staged.leaseId, staged.hash)).resolves.toMatchObject({
            status: 'opened',
            leaseState: 'promoted',
        });
    });

    it('refuses missing, malformed and unverified replacement records', async () => {
        const owner = 'repair-invalid';
        const entry = await original('repair-invalid-original');
        const replacement = new Blob([entry.bytes]);
        await expect(repairCommittedFolderOriginal(owner, entry.hash, replacement, () => true)).rejects.toThrow(
            'not owned'
        );
        await expect(repairCommittedFolderOriginal(owner, entry.hash, new Blob(['wrong']), () => true)).rejects.toThrow(
            'hash mismatch'
        );
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-invalid-lease', replacement, 'original.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, schemaVersion: -1 });
        };
        await done;
        const before = await storageSnapshot();
        await expect(repairCommittedFolderOriginal(owner, entry.hash, replacement, () => true)).rejects.toThrow(
            'corrupt'
        );
        expect(await storageSnapshot()).toBe(before);
    });

    it('refuses repair for an unowned row or rebound owner authority', async () => {
        const owner = 'repair-owner';
        const entry = await original('repair-owned-by-one');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-owner-lease', new Blob([entry.bytes]), 'owned.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, blob: new Blob(['corrupt-original']) });
        };
        await done;
        const before = await storageSnapshot();
        await expect(
            repairCommittedFolderOriginal('other-owner', entry.hash, new Blob([entry.bytes]), () => true)
        ).rejects.toThrow('not owned');
        expect(await storageSnapshot()).toBe(before);
        const authorityWrite = database.transaction('ownerAuthorities', 'readwrite');
        const authorityDone = indexedDb.awaitTransaction(authorityWrite);
        const authorities = authorityWrite.objectStore('ownerAuthorities');
        const authority = authorities.get(owner);
        authority.onsuccess = () => {
            authorities.put({ ...authority.result, canonicalOwnerId: 'new-owner' });
        };
        await authorityDone;
        const rebound = await storageSnapshot();
        await expect(
            repairCommittedFolderOriginal(owner, entry.hash, new Blob([entry.bytes]), () => true)
        ).rejects.toThrow('authority moved');
        expect(await storageSnapshot()).toBe(rebound);
    });

    it('does not replace a row whose locked read rejects', async () => {
        const owner = 'repair-read-failure';
        const entry = await original('read-failure-original');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-read-failure-lease', new Blob([entry.bytes]), 'owned.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const before = await storageSnapshot();
        const nativeSlice = Blob.prototype.slice;
        let reads = 0;
        vi.spyOn(Blob.prototype, 'slice').mockImplementation(function (this: Blob, start, end, type) {
            const part = nativeSlice.call(this, start, end, type);
            if (type === undefined && start !== undefined && end !== undefined && ++reads === 2) {
                part.arrayBuffer = async () => Promise.reject(new Error('Read failed'));
            }
            return part;
        });
        await expect(
            repairCommittedFolderOriginal(owner, entry.hash, new Blob([entry.bytes]), () => true)
        ).rejects.toThrow('could not be verified');
        expect(await storageSnapshot()).toBe(before);
    });

    it('does not publish a repair when authority is revoked during the locked record read', async () => {
        const owner = 'repair-revoked';
        const entry = await original('repair-revocation');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-revoked-lease', new Blob([entry.bytes]), 'owned.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, blob: new Blob(['different bytes!!!']) });
        };
        await done;
        const before = await storageSnapshot();
        const held = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const nativeSlice = Blob.prototype.slice;
        let reads = 0;
        const spy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(function (this: Blob, start, end, type) {
            const part = nativeSlice.call(this, start, end, type);
            if (type === undefined && start !== undefined && end !== undefined && ++reads === 2) {
                const read = part.arrayBuffer.bind(part);
                part.arrayBuffer = async () => {
                    held.resolve();
                    await release.promise;
                    return read();
                };
            }
            return part;
        });
        let current = true;
        const operation = repairCommittedFolderOriginal(owner, entry.hash, new Blob([entry.bytes]), () => current);
        try {
            await Promise.race([
                held.promise,
                operation.then(() => {
                    throw new Error('Locked read was not reached');
                }),
            ]);
            current = false;
            await expect(operation).rejects.toThrow('superseded');
        } finally {
            release.resolve();
            spy.mockRestore();
        }
        expect(await storageSnapshot()).toBe(before);
        await expect(repository.reopenDurableAsset(entry.hash)).resolves.toMatchObject({
            status: 'failed',
            reason: 'stored-hash-mismatch',
        });
    });

    it('aborts a queued repair if authority is revoked before its put succeeds', async () => {
        const owner = 'repair-put-revoked';
        const entry = await original('repair-put-original');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-put-lease', new Blob([entry.bytes]), 'owned.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, blob: new Blob(['bad-put-original']) });
        };
        await done;
        const before = await storageSnapshot();
        const prototype = Object.getPrototypeOf(store) as IDBObjectStore;
        const nativePut = prototype.put;
        let current = true;
        vi.spyOn(prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
            const result = key === undefined ? nativePut.call(this, value) : nativePut.call(this, value, key);
            current = false;
            return result;
        });
        await expect(
            repairCommittedFolderOriginal(owner, entry.hash, new Blob([entry.bytes]), () => current)
        ).rejects.toThrow('superseded');
        expect(await storageSnapshot()).toBe(before);
        await expect(repository.reopenDurableAsset(entry.hash)).resolves.toMatchObject({
            status: 'failed',
            reason: 'stored-hash-mismatch',
        });
    });

    it('does not overwrite a valid row committed ahead of the repair transaction', async () => {
        const owner = 'repair-race';
        const entry = await original('repair-race-original');
        const repository = createDurableAssetRepository(owner);
        const staged = await repository.stageAsset('repair-race-lease', new Blob([entry.bytes]), 'owned.wav');
        await repository.promoteStagedAsset(staged.leaseId, staged.hash);
        const database = await indexedDb.openDurableAssetDatabase();
        const write = database.transaction('assets', 'readwrite');
        const done = indexedDb.awaitTransaction(write);
        const store = write.objectStore('assets');
        const request = store.get(entry.hash);
        request.onsuccess = () => {
            store.put({ ...request.result, blob: new Blob([entry.bytes], { type: 'audio/race' }) });
        };
        const puts = vi.spyOn(Object.getPrototypeOf(store) as IDBObjectStore, 'put');
        const operation = repairCommittedFolderOriginal(owner, entry.hash, new Blob([entry.bytes]), () => true);
        await done;
        await operation;
        expect(puts).toHaveBeenCalledTimes(1);
        const opened = await repository.reopenDurableAsset(entry.hash);
        if (opened.status !== 'opened') {
            throw new Error('Expected racing winner');
        }
        expect(opened.blob.type).toBe('audio/race');
        expect(Array.from(new Uint8Array(await opened.blob.arrayBuffer()))).toEqual(Array.from(entry.bytes));
    });

    it('makes no durable writes when superseded during hashing', async () => {
        const first = await original('cancelled-hash-first');
        const second = await original('cancelled-hash-second');
        const before = await storageSnapshot();
        const hashing = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const nativeSlice = Blob.prototype.slice;
        vi.spyOn(Blob.prototype, 'slice').mockImplementationOnce(function (this: Blob, start, end, contentType) {
            const part = nativeSlice.call(this, start, end, contentType);
            const read = part.arrayBuffer.bind(part);
            part.arrayBuffer = async () => {
                hashing.resolve();
                await resume.promise;
                return read();
            };
            return part;
        });
        let current = true;
        const operation = restoreProjectOriginalMedia(
            'cancelled-hash',
            new Map([
                [first.hash, first.bytes],
                [second.hash, second.bytes],
            ]),
            () => current
        );
        await hashing.promise;
        current = false;
        const rejected = expect(operation).rejects.toThrow('superseded');
        resume.resolve();
        await rejected;

        expect(await storageSnapshot()).toBe(before);
        await restoreProjectOriginalMedia(
            'cancelled-hash',
            new Map([
                [first.hash, first.bytes],
                [second.hash, second.bytes],
            ]),
            () => true
        );
        const repository = createDurableAssetRepository('cancelled-hash');
        expect(await repository.reopenDurableAsset(first.hash)).toMatchObject({ status: 'opened' });
        expect(await repository.reopenDurableAsset(second.hash)).toMatchObject({ status: 'opened' });
    });
});
