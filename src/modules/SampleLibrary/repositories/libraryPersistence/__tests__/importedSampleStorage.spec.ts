import { Blob as NodeBlob } from 'node:buffer';

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openDb } from '../helpers';
import { createImportedSampleStorage } from '../importedSampleStorage';

beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('Blob', NodeBlob);
    row = makeRow();
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function seedLegacy(): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('sourdaw-library', 1);
        request.onupgradeneeded = () => {
            for (const name of ['roots', 'samples', 'handles']) {
                request.result.createObjectStore(name, { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('Open failed'));
    });
    await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(['roots', 'samples', 'handles'], 'readwrite');
        for (const name of ['roots', 'samples', 'handles']) {
            tx.objectStore(name).put({ id: name, marker: name });
        }
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
    });
    db.close();
}

const makeRow = () => ({
    id: 'imported:123',
    filename: 'kick.wav',
    durationSeconds: 1.25,
    importedAt: 42,
    source: new Blob(['original audio'], { type: 'audio/wav' }),
});
let row: ReturnType<typeof makeRow>;

describe('imported sample storage', () => {
    it('retains source and metadata across independent reads while upgrading existing library stores', async () => {
        await seedLegacy();
        await createImportedSampleStorage().save(row);
        const first = await createImportedSampleStorage().list();
        const second = await createImportedSampleStorage().get(row.id);
        expect(first).toEqual({ rows: [row], unreadableCount: 0 });
        expect(second?.id).toBe(row.id);
        expect(second?.durationSeconds).toBe(1.25);
        expect(await second?.source.text()).toBe('original audio');
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open('sourdaw-library');
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error ?? new Error('Open failed'));
        });
        for (const name of ['roots', 'samples', 'handles']) {
            const request = db.transaction(name).objectStore(name).get(name);
            const value = await new Promise<unknown>((resolve, reject) => {
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error ?? new Error('Read failed'));
            });
            expect(value).toEqual({ id: name, marker: name });
        }
        db.close();
    });

    it('rejects an aborted write and a failed read rather than reporting an empty library', async () => {
        const add = IDBObjectStore.prototype.add;
        vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (this: IDBObjectStore, ...args) {
            const request = add.apply(this, args);
            if (this.name === 'importedSamples') {
                request.addEventListener('success', () => this.transaction.abort(), { once: true });
            }
            return request;
        });
        await expect(createImportedSampleStorage().save(row)).rejects.toThrow();
        vi.restoreAllMocks();
        await expect(createImportedSampleStorage().list()).resolves.toEqual({ rows: [], unreadableCount: 0 });
        vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(() => {
            throw new Error('read failed');
        });
        await expect(createImportedSampleStorage().list()).rejects.toThrow('read failed');
    });

    it('removes only the requested library copy after commit', async () => {
        const storage = createImportedSampleStorage();
        const other = { ...row, id: 'imported:456', filename: 'other.wav', importedAt: 43 };
        await storage.save(row);
        await storage.save(other);
        await storage.remove(row.id);
        expect(await storage.get(row.id)).toBeNull();
        expect(await storage.list()).toEqual({ rows: [other], unreadableCount: 0 });
    });

    it('saves a new source without reading or replacing a damaged older row', async () => {
        const db = await openDb();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('importedSamples', 'readwrite');
            tx.objectStore('importedSamples').add({ id: 'imported:broken', source: 'damaged' });
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
        });
        db.close();

        const storage = createImportedSampleStorage();
        await storage.save(row);
        expect(await storage.get(row.id)).toEqual(row);
        await expect(storage.list()).resolves.toEqual({ rows: [row], unreadableCount: 1 });
    });

    it('orders by import time and uses the stable identity for ties', async () => {
        const storage = createImportedSampleStorage();
        const earlier = { ...row, id: 'imported:earlier', importedAt: 41 };
        const tied = { ...row, id: 'imported:000' };
        await storage.save(row);
        await storage.save(earlier);
        await storage.save(tied);
        expect((await storage.list()).rows.map((sample) => sample.id)).toEqual([earlier.id, tied.id, row.id]);
    });
});

