import { describe, it, expect, vi, beforeEach } from 'vitest';

import { injectDependencies } from '#/infra/di/testing/injectDependencies';
import { batchStoreUpdates } from '#/infra/store/createStore';
import { isDesktopRuntime } from '#/utils/desktopBridge';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { addLibraryRoot, addSamples, setActiveRoot, type LibraryState } from '../../../stores/libraryStore';
import { readNativeDirectory } from '../../readNativeDirectory';
import * as helpers from '../helpers';
import { persistLibraryRoots } from '../persistLibraryRoots';
import { ACTIVE_ROOT_KEY } from '../persistSamples';
import { restoreLibrary } from '../restoreLibrary';
import {
    createRestoreDb,
    createPersistenceDb,
    createNativeRoot,
    createAnalyzedSample,
    createLibraryState,
} from './libraryPersistenceFixtures';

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

    describe('restoreLibrary', () => {
        it('reports a failed read separately from an empty library', async () => {
            vi.spyOn(helpers, 'openDb').mockRejectedValue(new Error('no db'));
            await expect(restoreLibrary()).resolves.toBeNull();
            expect(helpers.openDb).toHaveBeenCalled();
            expect(mockNotificationEventBus.emit).toHaveBeenCalledWith('ui.notify', {
                message: 'Could not load your saved sample library. It may be unavailable this session.',
                level: 'error',
                action: undefined,
            });
        });

        it('should probe restored native roots through the native directory reader', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockResolvedValue([]);
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            const restoredRootIds = await restoreLibrary();

            expect(readNativeDirectory).toHaveBeenCalledWith({ path: '/Users/jose/Samples' });
            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'ready' }),
                { activate: false }
            );
            expect(batchStoreUpdates).toHaveBeenCalledTimes(1);
            expect(restoredRootIds).toEqual(['root-1']);
        });

        it('removes all unversioned analysis and rewrites the persisted rows', async () => {
            const userSample = createAnalyzedSample();
            const factorySample = createAnalyzedSample({
                id: 'factory-sample',
                libraryRootId: 'factory',
                analysis: undefined,
            });
            const db = createPersistenceDb({ samples: [userSample, factorySample] });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);

            await restoreLibrary();

            const restoredSamples = vi.mocked(addSamples).mock.calls[0]?.[0];
            expect(restoredSamples?.map((sample) => sample.sync.status)).toEqual(['indexed', 'indexed']);
            expect(restoredSamples?.[0]).not.toHaveProperty('analysis');
            expect(restoredSamples?.[1]).not.toHaveProperty('analysis');
            expect(db.stores.samples.rows.get('sample-1')).not.toHaveProperty('analysis');
            expect(db.stores.samples.rows.get('factory-sample')).not.toHaveProperty('analysis');
        });

        it('quarantines malformed rows without blocking cleanup of valid rows', async () => {
            const malformedSample = { ...createAnalyzedSample({ id: 'malformed' }), sync: null };
            const malformedFormat = {
                ...createAnalyzedSample({ id: 'bad-format' }),
                format: { durationSec: 'bad' },
            };
            const db = createPersistenceDb({
                roots: [{ id: 'bad-root' }, createNativeRoot()],
                handles: [{ id: 'bad-handle' }],
                samples: [malformedSample, malformedFormat, createAnalyzedSample()],
            });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);

            await restoreLibrary();

            const restoredSamples = vi.mocked(addSamples).mock.calls[0]?.[0];
            expect(addLibraryRoot).toHaveBeenCalledTimes(1);
            expect(addLibraryRoot).toHaveBeenCalledWith(expect.objectContaining({ id: 'root-1' }), { activate: false });
            expect(restoredSamples?.map((sample) => sample.id)).toEqual(['sample-1']);
            expect(restoredSamples?.[0]).not.toHaveProperty('analysis');
            expect(db.stores.samples.rows.get('malformed')).toHaveProperty('analysis');
            expect(db.stores.samples.rows.get('bad-format')).toHaveProperty('analysis');
            expect(db.stores.samples.rows.get('sample-1')).not.toHaveProperty('analysis');
        });

        it('does not expose partial restore state when cleanup aborts', async () => {
            const root = createNativeRoot();
            const db = createPersistenceDb({ roots: [root], samples: [createAnalyzedSample()], abortWrites: true });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);

            const restoredRootIds = await restoreLibrary();

            expect(restoredRootIds).toBeNull();
            expect(batchStoreUpdates).not.toHaveBeenCalled();
            expect(addLibraryRoot).not.toHaveBeenCalled();
            expect(addSamples).not.toHaveBeenCalled();
            expect(db.stores.samples.rows.get('sample-1')).toHaveProperty('analysis');
            expect(db.close).toHaveBeenCalledTimes(1);

            db.resumeWrites();
            await restoreLibrary();

            expect(batchStoreUpdates).toHaveBeenCalledTimes(1);
            expect(addLibraryRoot).toHaveBeenCalledTimes(1);
            expect(addSamples).toHaveBeenCalledTimes(1);
            expect(db.stores.samples.rows.get('sample-1')).not.toHaveProperty('analysis');
        });

        it('should mark restored native roots missing when the native directory reader reports a missing path', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockRejectedValue('File not found or not accessible');
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'path_missing' }),
                { activate: false }
            );
        });

        it('should mark restored native roots permission_required when the path is no longer granted', async () => {
            // A desktop root reaches the native file commands through the grant
            // minted when the user picked the folder. Without it the folder is
            // still there and reconnecting restores it, which is the same
            // recovery a browser handle with a lapsed permission needs — so it
            // must not restore as `offline`, which offers the user nothing.
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockRejectedValue('Path is outside allowed native file roots');
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'permission_required' }),
                { activate: false }
            );
        });

        it('should keep restored native roots ready when a child entry fails after the root opens', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockRejectedValue('Failed to read entry: Operation not permitted');
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'ready' }),
                { activate: false }
            );
        });

        it('should keep restored native roots ready when child metadata fails after the root opens', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockRejectedValue('Failed to read metadata: Operation not permitted');
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'ready' }),
                { activate: false }
            );
        });

        it('should mark restored native roots offline when the root cannot be read', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockRejectedValue('Failed to read directory: Operation not permitted');
            const root = createNativeRoot();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', status: 'offline' }),
                { activate: false }
            );
        });

        it('restores a browsed root handle and marks it ready when read permission is granted', async () => {
            const handle = {
                queryPermission: vi.fn().mockResolvedValue('granted'),
            } as unknown as FileSystemDirectoryHandle;
            const root = createNativeRoot({ id: 'b1', provider: 'browser', status: 'offline' });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(
                createRestoreDb({ roots: [root], handles: [{ id: 'b1', handle }] }) as any
            );

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'b1', status: 'ready', handle }),
                { activate: false }
            );
        });

        it('flags a browsed root permission_required when read permission has lapsed', async () => {
            const handle = {
                queryPermission: vi.fn().mockResolvedValue('prompt'),
            } as unknown as FileSystemDirectoryHandle;
            const root = createNativeRoot({ id: 'b1', provider: 'browser', status: 'offline' });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(
                createRestoreDb({ roots: [root], handles: [{ id: 'b1', handle }] }) as any
            );

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'b1', status: 'permission_required', handle }),
                { activate: false }
            );
        });

        it('marks a browsed root offline when checking its permission throws', async () => {
            const handle = {
                queryPermission: vi.fn().mockRejectedValue(new Error('detached')),
            } as unknown as FileSystemDirectoryHandle;
            const root = createNativeRoot({ id: 'b1', provider: 'browser', status: 'offline' });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(
                createRestoreDb({ roots: [root], handles: [{ id: 'b1', handle }] }) as any
            );

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'b1', status: 'offline' }),
                { activate: false }
            );
        });

        it('marks a browsed root offline when its persisted handle cannot be found', async () => {
            const root = createNativeRoot({ id: 'b1', provider: 'browser', status: 'offline' });
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root], handles: [] }) as any);

            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'b1', status: 'offline' }),
                { activate: false }
            );
        });

        it('restores the previously focused root id from localStorage', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockResolvedValue([]);
            const root = createNativeRoot({ id: 'root-1' });
            localStorage.setItem(ACTIVE_ROOT_KEY, 'root-1');
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [root] }) as any);
            mockLibraryStore.value = createLibraryState({ roots: [root] });
            await restoreLibrary();

            expect(setActiveRoot).toHaveBeenCalledWith('root-1');
        });

        // ── Legacy provider spelling ─────────────────────────────────────────
        //
        // Roots connected before the desktop shell moved off Tauri persisted the
        // desktop provider as `'tauri'`. Those rows are still in the user's
        // IndexedDB and nothing rewrites them on read, so the restore path has to
        // keep accepting the old spelling for as long as the database survives.

        it('restores a root persisted under the legacy tauri provider spelling and resolves it as desktop', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockResolvedValue([]);
            const legacyRoot = { ...createNativeRoot(), provider: 'tauri' } as unknown as LibraryRoot;
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [legacyRoot] }) as any);

            const restoredRootIds = await restoreLibrary();

            // Resolving the provider is what routes the root to the native
            // reader; a root left on the unknown kind would be dropped instead.
            expect(readNativeDirectory).toHaveBeenCalledWith({ path: '/Users/jose/Samples' });
            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', provider: 'desktop', status: 'ready' }),
                { activate: false }
            );
            expect(restoredRootIds).toEqual(['root-1']);
        });

        it('drops a root whose persisted provider is neither the current nor the legacy spelling', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            const unknownRoot = { ...createNativeRoot(), provider: 'electron' } as unknown as LibraryRoot;
            vi.spyOn(helpers, 'openDb').mockResolvedValue(createRestoreDb({ roots: [unknownRoot] }) as any);

            const restoredRootIds = await restoreLibrary();

            expect(restoredRootIds).toEqual([]);
            expect(addLibraryRoot).not.toHaveBeenCalled();
        });

        it('round-trips a desktop root through persistLibraryRoots without reintroducing the legacy spelling', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            vi.mocked(readNativeDirectory).mockResolvedValue([]);
            const db = createPersistenceDb();
            vi.spyOn(helpers, 'openDb').mockResolvedValue(db as any);
            mockLibraryStore.value = createLibraryState({ roots: [createNativeRoot()] });

            await persistLibraryRoots();

            expect(db.stores.roots.rows.get('root-1')).toEqual(expect.objectContaining({ provider: 'desktop' }));

            mockLibraryStore.value = createLibraryState();
            await restoreLibrary();

            expect(addLibraryRoot).toHaveBeenCalledWith(
                expect.objectContaining({ id: 'root-1', provider: 'desktop' }),
                { activate: false }
            );
        });
    });
});
