import { describe, it, expect, vi, beforeEach } from 'vitest';

import { handleCreateFolder } from '../createFolder';

const mocks = vi.hoisted(() => ({
    createFolder: vi.fn(),
    getTrackStoreState: vi.fn<() => { tracks: { id: string }[] } | null>(),
}));

vi.mock('#/modules/Arrangement/useCases/folder/createFolder', () => ({
    createFolder: mocks.createFolder,
}));

vi.mock('../../../useCases/getTrackStoreState', () => ({
    getTrackStoreState: mocks.getTrackStoreState,
}));

describe('handleCreateFolder', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getTrackStoreState.mockReturnValue(null);
    });

    it('executes createFolder with the provided payload and reports the write', () => {
        mocks.createFolder.mockReturnValue(true);

        const result = handleCreateFolder.execute({
            type: 'createFolder',
            payload: { name: 'Drums', folderTrackId: 'folder-1' },
        });

        expect(mocks.createFolder).toHaveBeenCalledWith('Drums', 'folder-1', {
            color: expect.any(String),
            initialAlternativeId: expect.any(String),
        });
        expect(result).toEqual({ status: 'written' });
    });

    it('writes the identity pinned on the payload, and pins one when describe runs first', async () => {
        mocks.createFolder.mockReturnValue(true);
        const pinned = {
            type: 'createFolder' as const,
            payload: { name: 'Drums', folderTrackId: 'folder-1', color: '#abcdef', initialAlternativeId: 'alt-pinned' },
        };
        const described = {
            type: 'createFolder' as const,
            payload: { name: 'Drums', folderTrackId: 'folder-2' } as { name: string; folderTrackId: string } & {
                color?: string;
                initialAlternativeId?: string;
            },
        };

        await handleCreateFolder.execute(pinned);
        handleCreateFolder.describe(described);
        const pinnedByDescribe = {
            color: described.payload.color,
            initialAlternativeId: described.payload.initialAlternativeId,
        };
        await handleCreateFolder.execute(described);

        expect(mocks.createFolder).toHaveBeenNthCalledWith(1, 'Drums', 'folder-1', {
            color: '#abcdef',
            initialAlternativeId: 'alt-pinned',
        });
        expect(pinnedByDescribe).toEqual({ color: expect.any(String), initialAlternativeId: expect.any(String) });
        expect(mocks.createFolder).toHaveBeenNthCalledWith(2, 'Drums', 'folder-2', pinnedByDescribe);
    });

    it('reports no-write when the track store was unavailable and no folder was created', () => {
        // Reporting `written` here files an undo entry for a write that never happened.
        // Its inverse can only ever conflict, and a conflicted entry stays at the top of
        // the stack refusing every later undo press.
        mocks.createFolder.mockReturnValue(false);

        const result = handleCreateFolder.execute({
            type: 'createFolder',
            payload: { name: 'Drums', folderTrackId: 'folder-1' },
        });

        expect(result).toEqual({ status: 'no-write' });
    });

    it('provides a description', () => {
        const desc = handleCreateFolder.describe({
            type: 'createFolder',
            payload: { name: 'Drums', folderTrackId: 'folder-1' },
        });
        expect(desc.label).toBe('Create folder "Drums"');
    });

    it('leaves the inverse and redo for execute to finalize from the committed folder', () => {
        const action = {
            type: 'createFolder' as const,
            payload: { name: 'Drums', folderTrackId: 'folder-1' },
        };

        const desc = handleCreateFolder.describe(action);

        expect(desc.inverseAction).toBeNull();
        expect(desc.redoAction).toBeUndefined();
    });

    it('emits neither inverse nor redo when the committed folder cannot be read back', async () => {
        // The use case is mocked, so the store never holds the folder: a guard cannot be finalized.
        mocks.createFolder.mockReturnValue(true);
        const action = {
            type: 'createFolder' as const,
            payload: { name: 'Drums', folderTrackId: 'folder-1' },
        };

        const desc = handleCreateFolder.describe(action);
        await handleCreateFolder.execute(action);

        expect(desc.inverseAction).toBeNull();
        expect(desc.redoAction).toBeUndefined();
    });

    it('emits no inverse when the folder track id was never materialized', () => {
        const desc = handleCreateFolder.describe({
            type: 'createFolder',
            payload: { name: 'Drums' },
        });

        expect(desc.inverseAction).toBeNull();
    });

    it('conflicts without creating when folderTrackId already exists', () => {
        mocks.getTrackStoreState.mockReturnValue({ tracks: [{ id: 'folder-existing' }] });
        const action = {
            type: 'createFolder' as const,
            payload: { name: 'Dup Folder', folderTrackId: 'folder-existing' },
        };

        expect(handleCreateFolder.validate?.(action, { actions: [action], actionIndex: 0 })).toBe(false);
        expect(handleCreateFolder.execute(action)).toEqual({ status: 'conflict' });
        expect(mocks.createFolder).not.toHaveBeenCalled();
    });

    it('is undoable', () => {
        expect(handleCreateFolder.undoable).toBe(true);
    });
});
