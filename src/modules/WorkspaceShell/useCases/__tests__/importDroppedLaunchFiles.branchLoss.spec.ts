import { beforeEach, describe, expect, it, vi } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { importDroppedLaunchFiles } from '../importDroppedLaunchFiles';

const mocks = vi.hoisted(() => ({ newProject: vi.fn(() => Promise.resolve(false)) }));

vi.mock('#/modules/Project/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/Project/useCases')>()),
    newProject: mocks.newProject,
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));

const branchRecord = (branchId: string, name: string) => ({
    branchId,
    name,
    rootDocId: `branch_${branchId}`,
    sourceBranchId: null,
    createdAt: 100,
    createdFromHeads: [],
    note: '',
});

const droppedFile = () => new File(['audio'], 'drums.wav', { type: 'audio/wav' });

describe('importDroppedLaunchFiles with other branches', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        branchStore.set({
            activeBranchId: 'main',
            branches: [branchRecord('main', 'Main'), branchRecord('idea', 'Idea')],
        });
    });

    it('keeps the project, and never shows the import as started, on Cancel', async () => {
        vi.mocked(confirmUser).mockResolvedValue(false);
        const onReplacementApproved = vi.fn();

        await expect(importDroppedLaunchFiles({ files: [droppedFile()], onReplacementApproved })).resolves.toEqual({
            status: 'kept-open',
        });

        expect(onReplacementApproved).not.toHaveBeenCalled();
        expect(mocks.newProject).not.toHaveBeenCalled();
    });

    it('reports the import as started once, before the project is replaced, when the user approves', async () => {
        vi.mocked(confirmUser).mockResolvedValue(true);
        const onReplacementApproved = vi.fn();

        await importDroppedLaunchFiles({ files: [droppedFile()], onReplacementApproved });

        expect(onReplacementApproved).toHaveBeenCalledOnce();
        expect(onReplacementApproved.mock.invocationCallOrder[0]!).toBeLessThan(
            mocks.newProject.mock.invocationCallOrder[0]!
        );
    });

    it('does not ask about a drop it cannot import', async () => {
        await expect(importDroppedLaunchFiles({ files: [new File(['x'], 'notes.txt')] })).resolves.toEqual({
            status: 'unsupported',
        });

        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('never reports a drop it cannot import as started', async () => {
        const onReplacementApproved = vi.fn();

        await importDroppedLaunchFiles({ files: [new File(['x'], 'notes.txt')], onReplacementApproved });

        expect(onReplacementApproved).not.toHaveBeenCalled();
        expect(mocks.newProject).not.toHaveBeenCalled();
    });

    it('replaces the project only once the start of the import has been taken in', async () => {
        vi.mocked(confirmUser).mockResolvedValue(true);
        const shown = Promise.withResolvers<void>();
        const onReplacementApproved = vi.fn(() => shown.promise);

        const outcome = importDroppedLaunchFiles({ files: [droppedFile()], onReplacementApproved });
        await vi.waitFor(() => expect(onReplacementApproved).toHaveBeenCalledOnce());
        expect(mocks.newProject).not.toHaveBeenCalled();

        shown.resolve();
        await outcome;
        expect(mocks.newProject).toHaveBeenCalledOnce();
    });
});
