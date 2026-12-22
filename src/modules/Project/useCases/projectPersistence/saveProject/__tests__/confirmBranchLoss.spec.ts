import { beforeEach, describe, expect, it, vi } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';
import { resetCrdtProjectAuthority } from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { branchListFixture } from '../../../../__tests__/branchListFixture';
import { defaultProjectStoreState, projectStore } from '../../../../stores/projectStore';
import { approvedBranchLoss } from '../../helpers/approvedBranchLoss';
import { confirmBranchLoss } from '../confirmBranchLoss';

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));

const openProject = (createdAt = 1): void => {
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        name: 'Night Session',
        createdAt,
    });
};

describe('confirmBranchLoss', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        approvedBranchLoss.clear();
        openProject();
        branchStore.set(branchListFixture());
        vi.mocked(confirmUser).mockResolvedValue(true);
    });

    it('leaves without asking when the open branch is the only one', async () => {
        await expect(confirmBranchLoss()).resolves.toBe('leave');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('asks about one branch in the singular', async () => {
        branchStore.set(branchListFixture('Idea'));

        await expect(confirmBranchLoss()).resolves.toBe('leave');

        expect(confirmUser).toHaveBeenCalledExactlyOnceWith({
            title: 'Leave "Night Session" and delete 1 branch?',
            message:
                '"Idea" will be deleted. ' +
                "This can't be undone. To keep it, cancel, switch to it and use Export Project File.",
            confirmLabel: 'Delete Branch',
            cancelLabel: 'Cancel',
            variant: 'danger',
        });
    });

    it('asks about several branches in the plural', async () => {
        branchStore.set(branchListFixture('Idea', 'Mix B'));

        await confirmBranchLoss();

        expect(confirmUser).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                title: 'Leave "Night Session" and delete 2 branches?',
                message:
                    '"Idea" and "Mix B" will be deleted. ' +
                    "This can't be undone. To keep one, cancel, switch to it and use Export Project File.",
                confirmLabel: 'Delete Branches',
            })
        );
    });

    it('names every branch it would delete', async () => {
        branchStore.set(branchListFixture('A', 'B', 'C', 'D', 'E', 'F', 'G'));

        await confirmBranchLoss();

        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({
                message: expect.stringContaining('"A", "B", "C", "D", "E", "F" and "G" will be deleted.'),
            })
        );
    });

    const unsavedWorkSentence =
        'Anything in "Main" that isn\'t in the project\'s last save will be lost too, ' +
        'and that save may be from another branch. To keep it, cancel and save.';

    it('warns that unsaved work on the open branch goes too when the route discards it', async () => {
        branchStore.set(branchListFixture('Idea'));

        await confirmBranchLoss({ discardsUnsavedWork: true });

        expect(confirmUser).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                message:
                    '"Idea" will be deleted. ' +
                    "This can't be undone. To keep it, cancel, switch to it and use Export Project File. " +
                    unsavedWorkSentence,
            })
        );
    });

    it('says nothing about unsaved work when the route saves first', async () => {
        branchStore.set(branchListFixture('Idea'));

        await confirmBranchLoss({ discardsUnsavedWork: false });

        expect(vi.mocked(confirmUser).mock.calls[0]?.[0].message).not.toContain('last save');
    });

    it('says nothing about unsaved work when the open branch is unknown', async () => {
        // The list shows a fork open while the root is still held for the default, so no branch is known to survive.
        branchStore.set({ ...branchListFixture('Idea'), activeBranchId: 'idea' });

        await confirmBranchLoss({ discardsUnsavedWork: true });

        expect(vi.mocked(confirmUser).mock.calls[0]?.[0].message).toContain('"Main" and "Idea" will be deleted.');
        expect(vi.mocked(confirmUser).mock.calls[0]?.[0].message).not.toContain('last save');
    });

    it('keeps the unsaved work warning when it asks again about a late branch', async () => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser)
            .mockImplementationOnce(() => {
                branchStore.set(branchListFixture('Idea', 'Late'));
                return Promise.resolve(true);
            })
            .mockResolvedValueOnce(false);

        await confirmBranchLoss({ discardsUnsavedWork: true });

        expect(confirmUser).toHaveBeenCalledTimes(2);
        expect(vi.mocked(confirmUser).mock.calls[1]?.[0].message).toContain(unsavedWorkSentence);
    });

    it('stays when the user cancels', async () => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser).mockResolvedValue(false);

        await expect(confirmBranchLoss()).resolves.toBe('stay');
        expect(approvedBranchLoss.coversLoss()).toBe(false);
    });

    it('records what was approved for the open project only', async () => {
        branchStore.set(branchListFixture('Idea'));

        await confirmBranchLoss();

        expect(approvedBranchLoss.coversLoss()).toBe(true);
        openProject(2);
        expect(approvedBranchLoss.coversLoss()).toBe(false);
    });

    it('asks again with the new list when a branch is added while the dialog is open', async () => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser)
            .mockImplementationOnce(() => {
                branchStore.set(branchListFixture('Idea', 'Late'));
                return Promise.resolve(true);
            })
            .mockResolvedValueOnce(false);

        await expect(confirmBranchLoss()).resolves.toBe('stay');

        expect(confirmUser).toHaveBeenCalledTimes(2);
        expect(confirmUser).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: 'Leave "Night Session" and delete 2 branches?' })
        );
    });

    it('stays when another project opened while the dialog was up', async () => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser).mockImplementationOnce(() => {
            openProject(2);
            return Promise.resolve(true);
        });

        await expect(confirmBranchLoss()).resolves.toBe('stay');
        expect(confirmUser).toHaveBeenCalledOnce();
    });

    it('stays when the root document was replaced while the dialog was up', async () => {
        branchStore.set(branchListFixture('Idea'));
        vi.mocked(confirmUser).mockImplementationOnce(() => {
            // A branch switch installs another root without changing the project's creation time.
            resetCrdtProjectAuthority('Night Session');
            // The switch also resets both projections; put them back so only the root identity differs.
            openProject();
            branchStore.set(branchListFixture('Idea'));
            return Promise.resolve(true);
        });

        await expect(confirmBranchLoss()).resolves.toBe('stay');
        expect(confirmUser).toHaveBeenCalledOnce();
    });

    it('stays when the route was withdrawn while the dialog was up', async () => {
        branchStore.set(branchListFixture('Idea'));
        let wanted = true;
        vi.mocked(confirmUser).mockImplementationOnce(() => {
            wanted = false;
            return Promise.resolve(true);
        });

        await expect(confirmBranchLoss({ shouldContinue: () => wanted })).resolves.toBe('stay');
    });
});
