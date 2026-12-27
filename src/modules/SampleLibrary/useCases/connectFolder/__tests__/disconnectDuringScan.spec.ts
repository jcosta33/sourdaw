import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';

import { awaitRequest } from '#/infra/storage/awaitIndexedDb';

import { type LibraryRoot } from '../../../models/LibraryTypes';
import { openDb } from '../../../repositories/libraryPersistence/helpers';
import { persistLibraryRoots } from '../../../repositories/libraryPersistence/persistLibraryRoots';
import { persistSamples } from '../../../repositories/libraryPersistence/persistSamples';
import { restoreLibrary } from '../../../repositories/libraryPersistence/restoreLibrary';
import { readNativeDirectory } from '../../../repositories/readNativeDirectory';
import { addLibraryRoot, addSamples, defaultLibraryState, libraryStore } from '../../../stores/libraryStore';
import { createSampleRecord } from '../createSampleRecord';
import { disconnectLibraryRoot } from '../disconnectLibraryRoot';
import { scanBrowserDirectory } from '../scanBrowserDirectory';
import { scanNativeDirectory } from '../scanNativeDirectory';
import { traverseBrowserDirectory } from '../traverseBrowserDirectory';

vi.mock('../../../repositories/readNativeDirectory', () => ({ readNativeDirectory: vi.fn() }));
vi.mock('../traverseBrowserDirectory', () => ({ traverseBrowserDirectory: vi.fn() }));

function root(id: string): LibraryRoot {
    return {
        id,
        name: id,
        provider: 'browser',
        rootRef: id,
        connectedAt: 1,
        status: 'ready',
        fileCount: 1,
        settings: { recursive: true },
        handle: { name: id } as FileSystemDirectoryHandle,
    };
}

afterEach(() => {
    libraryStore.set(defaultLibraryState);
    vi.unstubAllGlobals();
});

it.each([
    ['browser', 3],
    ['browser', 101],
    ['desktop', 3],
    ['desktop', 101],
] as const)('discards a disconnected %s scan paused after %i files across reload', async (provider, count) => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const removed = { ...root('removed'), provider };
    if (provider === 'desktop') {
        delete removed.handle;
    }
    const retained = root('retained');
    addLibraryRoot(removed);
    addLibraryRoot(retained);
    const keep = createSampleRecord(retained.id, 'keep.wav', 'keep.wav');
    addSamples([keep, createSampleRecord(removed.id, 'old.wav', 'old.wav')]);
    expect(await persistLibraryRoots()).toBe(true);
    expect(await persistSamples()).toBe(true);
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    if (provider === 'desktop') {
        vi.mocked(readNativeDirectory)
            .mockResolvedValueOnce([
                ...Array.from({ length: count }, (_, index) => ({ name: `file-${index}.wav`, isDirectory: false })),
                { name: 'more', isDirectory: true },
            ])
            .mockImplementationOnce(async () => {
                paused.resolve();
                await resume.promise;
                if (count !== 101) {
                    return [];
                }
                return Array.from({ length: 100 }, (_, index) => ({ name: `extra-${index}.wav`, isDirectory: false }));
            });
    } else {
        vi.mocked(traverseBrowserDirectory).mockImplementationOnce(async function* () {
            for (let index = 0; index < count; index++) {
                const name = `file-${index}.wav`;
                yield { name, path: name, handle: { name } as FileSystemFileHandle };
            }
            paused.resolve();
            await resume.promise;
            if (count === 101) {
                for (let index = 0; index < 100; index++) {
                    const name = `extra-${index}.wav`;
                    yield { name, path: name, handle: { name } as FileSystemFileHandle };
                }
            }
        });
    }
    const scan = provider === 'desktop' ? scanNativeDirectory(removed) : scanBrowserDirectory(removed);
    await paused.promise;
    expect(libraryStore.value?.samples).toHaveLength(count >= 100 ? 102 : 2);
    await disconnectLibraryRoot(removed.id);
    resume.resolve();
    await scan;
    function expectRetainedOnly() {
        expect(libraryStore.value?.samples.map((sample) => sample.id)).toEqual([keep.id]);
        expect(libraryStore.value?.roots.map((item) => item.id)).toEqual([retained.id]);
        expect(libraryStore.value?.folderTrees).not.toHaveProperty(removed.id);
        expect(libraryStore.value?.activeRootId).toBe(retained.id);
    }
    expectRetainedOnly();
    const db = await openDb();
    try {
        for (const store of ['roots', 'handles', 'samples']) {
            expect(await awaitRequest(db.transaction(store).objectStore(store).getAllKeys())).toEqual([
                store === 'samples' ? keep.id : retained.id,
            ]);
        }
    } finally {
        db.close();
    }
    libraryStore.set(defaultLibraryState);
    expect(await restoreLibrary()).toEqual([retained.id]);
    expectRetainedOnly();
});
