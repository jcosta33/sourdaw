import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { logger } from '#/infra/logger/appLogger';
import { isDesktopRuntime } from '#/utils/desktopBridge';
import { type SampleRecord } from '../../../models/LibraryTypes';
import { addSamples, type LibraryState } from '../../../stores/libraryStore';
import * as helpers from '../helpers';
import { persistLibraryRoots } from '../persistLibraryRoots';
import { persistSamples } from '../persistSamples';
import { restoreLibrary } from '../restoreLibrary';
import { createPersistenceDb, createNativeRoot, createLibraryState } from './libraryPersistenceFixtures';

// Mutable stand-in for the store: the real `Store.value` is a readonly getter, so
// tests drive state through this hoisted object instead of assigning through it.
const mockLibraryStore = vi.hoisted(() => ({ value: null as LibraryState | null }));

vi.mock('#/infra/store/createStore', () => ({
    batchStoreUpdates: vi.fn((write: () => void) => write()),
}));

vi.mock('../../../stores/libraryStore', () => ({
    libraryStore: mockLibraryStore,
    addLibraryRoot: vi.fn(),
    addSamples: vi.fn(),
    updateLibraryRootStatus: vi.fn(),
    setActiveRoot: vi.fn(),
}));

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
}));

vi.mock('../../readNativeDirectory', () => ({
    readNativeDirectory: vi.fn(),
}));

vi.mock('../../pickNativeSampleFolder', () => ({
    pickNativeSampleFolder: vi.fn(),
}));

const mockNotificationEventBus = {
    emit: vi.fn().mockResolvedValue(undefined),
};

describe('Library Persistence', () => {
    beforeEach(() => {
        injectDependencies(notifyUser, { eventBus: mockNotificationEventBus });
        localStorage.clear();
        vi.clearAllMocks();
    });

    it.each([
        ['roots', persistLibraryRoots],
        ['samples', persistSamples],
    ])('reports unexpected %s abort cleanup failures without replacing the write failure', async (_name, persist) => {
        const writeError = new Error('write failed');
        const abortError = new Error('abort failed');
        const warn = vi.spyOn(logger, 'warn');
        const logError = vi.spyOn(logger, 'error');
        const db = {
            transaction: () => ({
                objectStore: () => {
                    throw writeError;
                },
                abort: () => {
                    throw abortError;
                },
            }),
            close: vi.fn(),
        };
        vi.spyOn(helpers, 'openDb').mockResolvedValue(db as unknown as IDBDatabase);
        mockLibraryStore.value = createLibraryState();

        await expect(persist()).resolves.toBe(false);
        expect(warn).toHaveBeenCalledWith('[libraryPersistence] Could not abort storage write', { error: abortError });
        expect(logError).toHaveBeenCalledWith(writeError);
        expect(db.close).toHaveBeenCalledOnce();
    });

    describe('persistLibraryRoots', () => {
        it('should do nothing if state is missing', async () => {
            vi.spyOn(helpers, 'openDb').mockRejectedValue(new Error('no db'));
            mockLibraryStore.value = null;
            await persistLibraryRoots();
            expect(helpers.openDb).not.toHaveBeenCalled();
        });

        it('serializes roots without their runtime handle and stores browser handles separately', async () => {
            const handle = { kind: 'directory' } as unknown as FileSystemDirectoryHandle;
            const browserRoot = createNativeRoot({ id: 'b1', provider: 'browser', handle });
            const nativeRoot = createNativeRoot({ id: 't1' });
            const db = createPersistenceDb();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);
            mockLibraryStore.value = createLibraryState({ roots: [browserRoot, nativeRoot] });

            await persistLibraryRoots();

            expect(db.stores.roots.rows.get('b1')).toEqual(expect.objectContaining({ id: 'b1', handle: undefined }));
            expect(db.stores.handles.rows.get('b1')).toEqual({ id: 'b1', handle });
            expect(db.stores.handles.rows.has('t1')).toBe(false);
        });

        it.each([
            [
                'QuotaExceededError',
                'Storage is full — connected folders could not be saved. Free up disk space and try again.',
            ],
            ['UnknownError', 'Could not save your connected folders; they may not reappear on reload.'],
        ])('notifies on a %s persistence failure', async (name, expectedMessage) => {
            vi.spyOn(helpers, 'openDb').mockResolvedValue({
                transaction: () => {
                    throw new DOMException('fail', name);
                },
                close: vi.fn(),
            } as any);
            mockLibraryStore.value = createLibraryState({ roots: [createNativeRoot()] });

            await persistLibraryRoots();

            expect(mockNotificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
                message: expectedMessage,
                level: 'error',
            });
        });
    });

    describe('persistSamples', () => {
        it('should do nothing if state is missing', async () => {
            vi.spyOn(helpers, 'openDb').mockRejectedValue(new Error('no db'));
            mockLibraryStore.value = null;
            await persistSamples();
            expect(helpers.openDb).not.toHaveBeenCalled();
        });

        it('reconciles IndexedDB: prunes orphaned samples and removed-root rows', async () => {
            // A minimal in-memory IDB object store keyed by an `id` property.
            type Row = { id: string };
            function makeStore(initial: Row[]) {
                const rows = new Map(initial.map((r) => [r.id, r]));
                return {
                    rows,
                    put: (row: Row) => rows.set(row.id, row),
                    delete: (key: string) => rows.delete(key),
                    getAllKeys: () => {
                        const req: { result: string[]; onsuccess?: () => void; onerror?: () => void } = {
                            result: [...rows.keys()],
                        };
                        queueMicrotask(() => req.onsuccess?.());
                        return req;
                    },
                };
            }

            // Persisted before the reconcile: a live sample (s1), an orphaned
            // sample whose file is gone (s2), a sample belonging to a removed
            // root (s3), the removed root's row, and its handle row.
            const sampleStore = makeStore([{ id: 's1' }, { id: 's2' }, { id: 's3' }]);
            const rootStore = makeStore([{ id: 'r1' }, { id: 'gone' }]);
            const handleStore = makeStore([{ id: 'r1' }, { id: 'gone' }]);
            const stores: Record<string, ReturnType<typeof makeStore>> = {
                samples: sampleStore,
                roots: rootStore,
                handles: handleStore,
            };

            // Complete on the next task, after the reconcile request microtasks.
            let completeCb: (() => void) | undefined;
            const tx = {
                objectStore: (name: string) => stores[name],
                set oncomplete(cb: () => void) {
                    completeCb = cb;
                    setImmediate(() => completeCb?.());
                },
                set onerror(_cb: () => void) {
                    /* unused in the success path */
                },
            };
            const db = {
                transaction: () => tx,
                close: vi.fn(),
            };
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);

            // Current in-memory truth: only r1 with sample s1 survives.
            mockLibraryStore.value = {
                samples: [{ id: 's1', libraryRootId: 'r1' }],
                roots: [{ id: 'r1' }],
                activeRootId: 'r1',
            } as any;

            await persistSamples();

            // Orphaned sample and removed-root sample are pruned; live sample stays.
            expect([...sampleStore.rows.keys()].sort()).toEqual(['s1']);
            // Removed root's root + handle rows are pruned; live root stays.
            expect([...rootStore.rows.keys()].sort()).toEqual(['r1']);
            expect([...handleStore.rows.keys()].sort()).toEqual(['r1']);
        });

        it('should restore favorite and existing tags after the real persistSamples to restoreLibrary path', async () => {
            const root = createNativeRoot({ id: 'root-1', status: 'ready' });
            const sample = {
                id: 'sample-1',
                libraryRootId: 'root-1',
                relativePath: 'Drums/Kick.wav',
                displayName: 'Kick',
                ext: 'wav',
                folder: 'Drums',
                sync: { exists: true, status: 'indexed' },
                format: { durationSec: 0.5, sampleRate: 48000, channels: 2, bitDepth: 24 },
                tags: ['drum', 'one-shot', 'kick'],
                favorite: true,
            } satisfies SampleRecord;
            const db = createPersistenceDb({ roots: [root] });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);
            vi.mocked(isDesktopRuntime).mockReturnValue(false);
            mockLibraryStore.value = createLibraryState({
                roots: [root],
                samples: [sample],
                activeRootId: root.id,
            });

            await persistSamples();
            mockLibraryStore.value = createLibraryState();

            await restoreLibrary();

            expect(addSamples).toHaveBeenCalledWith([
                expect.objectContaining({
                    id: 'sample-1',
                    favorite: true,
                    tags: ['drum', 'one-shot', 'kick'],
                }),
            ]);
        });
    });


});
