import { describe, it, expect, vi, beforeEach } from 'vitest';

import { isDesktopRuntime } from '#/utils/desktopBridge';

import { updateLibraryRootStatus, type LibraryState } from '../../../stores/libraryStore';
import { pickNativeSampleFolder } from '../../pickNativeSampleFolder';
import { requestPermission } from '../requestPermission';

import { createNativeRoot, createLibraryState } from './libraryPersistenceFixtures';

const mockLibraryStore = vi.hoisted(() => ({ value: null as LibraryState | null }));

vi.mock('../../../stores/libraryStore', () => ({
    libraryStore: mockLibraryStore,
    updateLibraryRootStatus: vi.fn(),
}));

vi.mock('#/utils/desktopBridge', () => ({
    isDesktopRuntime: vi.fn(),
}));

vi.mock('../../pickNativeSampleFolder', () => ({
    pickNativeSampleFolder: vi.fn(),
}));

describe('Library Persistence', () => {
    beforeEach(() => vi.clearAllMocks());

    describe('requestPermission', () => {
        it('should return false if root or handle missing', async () => {
            mockLibraryStore.value = { roots: [] } as any;
            const res = await requestPermission('r1');
            expect(res).toBe(false);
        });

        it('should return true and update status if granted', async () => {
            const handle = { requestPermission: vi.fn().mockResolvedValue('granted') };
            mockLibraryStore.value = { roots: [{ id: 'r1', handle }] } as any;

            const res = await requestPermission('r1');
            expect(res).toBe(true);
            expect(handle.requestPermission).toHaveBeenCalledWith({ mode: 'read' });
        });

        it('should restore a desktop root by re-picking its folder, since it has no handle to ask', async () => {
            // A desktop root lost a native file grant, not a handle permission,
            // and the only thing that mints one is the dialog.
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            const root = createNativeRoot({ status: 'permission_required' });
            vi.mocked(pickNativeSampleFolder).mockResolvedValue(root.rootRef);
            mockLibraryStore.value = createLibraryState({ roots: [root] });

            await expect(requestPermission(root.id)).resolves.toBe(true);
            expect(updateLibraryRootStatus).toHaveBeenCalledWith(root.id, 'ready');
        });

        it('should leave a desktop root alone when the dialog is cancelled or answers with another folder', async () => {
            vi.mocked(isDesktopRuntime).mockReturnValue(true);
            const root = createNativeRoot({ status: 'permission_required' });
            mockLibraryStore.value = createLibraryState({ roots: [root] });

            vi.mocked(pickNativeSampleFolder).mockResolvedValue(null);
            await expect(requestPermission(root.id)).resolves.toBe(false);

            vi.mocked(pickNativeSampleFolder).mockResolvedValue('/Users/jose/Other Samples');
            await expect(requestPermission(root.id)).resolves.toBe(false);

            expect(updateLibraryRootStatus).not.toHaveBeenCalled();
        });
    });
});
