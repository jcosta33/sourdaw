import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { awaitRequest } from '#/infra/storage/awaitIndexedDb';
import { FACTORY_SEED_FLAG_KEY } from '#/modules/FactorySynthesis/useCases';
import { openDb } from '../../repositories/libraryPersistence/helpers';
import { persistLibraryRoots } from '../../repositories/libraryPersistence/persistLibraryRoots';
import { persistSamples } from '../../repositories/libraryPersistence/persistSamples';
import { restoreLibrary } from '../../repositories/libraryPersistence/restoreLibrary';
import { addLibraryRoot, addSamples, defaultLibraryState, libraryStore } from '../../stores/libraryStore';
import { disconnectLibraryRoot } from '../connectFolder/disconnectLibraryRoot';
import { seedFactoryLibrary } from '../seedFactoryLibrary';

vi.mock('#/modules/AudioEngine/useCases', () => ({
    cacheAudioBuffer: vi.fn(),
    getCachedAudioBuffer: vi.fn(() => null),
    restoreUnpinnedAudioBuffersFromIdb: vi.fn(async ({ bufferIds }: { bufferIds: string[] }) => ({
        absentIds: bufferIds,
        release: () => {},
    })),
}));
vi.mock('#/modules/FactorySynthesis/useCases', async (original) => ({
    ...(await original<typeof import('#/modules/FactorySynthesis/useCases')>()),
    renderFactorySamples: vi.fn(async () => [
        {
            id: 'factory-test-one',
            name: 'One',
            category: 'drums',
            tags: ['test'],
            buffer: { length: 100, numberOfChannels: 1, duration: 1, sampleRate: 100 },
        },
    ]),
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));
vi.mock('#/utils/desktopBridge', () => ({ isDesktopRuntime: () => false }));

const ctx = {} as AudioContext;
const userRoot = {
    id: 'user',
    name: 'User',
    provider: 'browser' as const,
    rootRef: '',
    connectedAt: 1,
    status: 'ready' as const,
    fileCount: 1,
    settings: { recursive: true },
};
const userSample = {
    id: 'user-sample',
    libraryRootId: 'user',
    relativePath: 'User.wav',
    displayName: 'User',
    ext: 'wav',
    folder: '',
    sync: { exists: true, status: 'indexed' as const },
    format: {},
    tags: [],
    favorite: true,
};
function resetStore() {
    libraryStore.set({ ...defaultLibraryState, roots: [], samples: [], folderTrees: {} });
}
async function storedIds(storeName: string) {
    const db = await openDb();
    try {
        return await awaitRequest(db.transaction(storeName).objectStore(storeName).getAllKeys());
    } finally {
        db.close();
    }
}
async function reload() {
    resetStore();
    await restoreLibrary();
    await seedFactoryLibrary(ctx);
}

describe('factory seed persistence', () => {
    beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory());
        localStorage.clear();
        resetStore();
        vi.restoreAllMocks();
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it.each(['roots', 'samples'])('retries after a %s write fails and preserves user state', async (failedStore) => {
        addLibraryRoot(userRoot);
        addSamples([userSample]);
        await persistLibraryRoots();
        await persistSamples();
        const put = IDBObjectStore.prototype.put;
        const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
            this: IDBObjectStore,
            value,
            key
        ) {
            if (this.name === failedStore) throw new DOMException('failure', 'QuotaExceededError');
            return put.call(this, value, key);
        });
        await seedFactoryLibrary(ctx);
        spy.mockRestore();
        expect(localStorage.getItem(FACTORY_SEED_FLAG_KEY)).toBeNull();
        expect((await storedIds('roots')).sort()).toEqual(failedStore === 'samples' ? ['factory', 'user'] : ['user']);
        expect(await storedIds('samples')).toEqual(['user-sample']);
        await reload();
        expect(localStorage.getItem(FACTORY_SEED_FLAG_KEY)).toMatch(/^\d+$/);
        expect(libraryStore.value?.roots.map((root) => root.id).sort()).toEqual(['factory', 'user']);
        expect(libraryStore.value?.samples.map((sample) => sample.id).sort()).toEqual([
            'factory-test-one',
            'user-sample',
        ]);
        expect(libraryStore.value?.samples.find((sample) => sample.id === 'user-sample')?.favorite).toBe(true);
        expect(libraryStore.value?.activeRootId).toBe('user');
    });
    it.each(['roots', 'samples'])(
        'does not mark complete after a bare %s transaction abort following put success',
        async (failedStore) => {
            const put = IDBObjectStore.prototype.put;
            let faultInstalled = false;
            let putSucceeded = false;
            let notifyAbort: () => void = () => {};
            const abortObserved = new Promise<void>((resolve) => {
                notifyAbort = resolve;
            });
            const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
                this: IDBObjectStore,
                value,
                key
            ) {
                const request = put.call(this, value, key);
                if (this.name === failedStore && !faultInstalled) {
                    faultInstalled = true;
                    request.transaction?.addEventListener('abort', () => {
                        notifyAbort();
                    });
                    request.addEventListener('success', () => {
                        putSucceeded = true;
                        request.transaction?.abort();
                    });
                }
                return request;
            });
            const result = await Promise.race([
                seedFactoryLibrary(ctx).then(() => 'settled'),
                new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 500)),
            ]);
            spy.mockRestore();
            expect(putSucceeded).toBe(true);
            expect(
                await Promise.race([
                    abortObserved.then(() => 'aborted'),
                    new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 500)),
                ])
            ).toBe('aborted');
            expect(result).toBe('settled');
            expect(localStorage.getItem(FACTORY_SEED_FLAG_KEY)).toBeNull();
            await reload();
            expect(localStorage.getItem(FACTORY_SEED_FLAG_KEY)).toMatch(/^\d+$/);
            expect(libraryStore.value?.roots.map((root) => root.id)).toEqual(['factory']);
            expect(libraryStore.value?.samples.map((sample) => sample.id)).toEqual(['factory-test-one']);
        }
    );
    it('keeps a successfully seeded and then disconnected root absent on reload', async () => {
        await seedFactoryLibrary(ctx);
        expect(localStorage.getItem(FACTORY_SEED_FLAG_KEY)).toMatch(/^\d+$/);
        await disconnectLibraryRoot('factory');
        await reload();
        expect(libraryStore.value?.roots).toEqual([]);
    });
});
