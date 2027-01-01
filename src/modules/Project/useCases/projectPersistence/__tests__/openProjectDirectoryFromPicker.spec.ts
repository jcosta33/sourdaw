import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    beginProjectDirectorySelection: vi.fn(),
    bindProjectDirectoryRoot: vi.fn(),
    prepareProjectDirectoryRead: vi.fn(),
    loadProject: vi.fn(),
    saveProjectBeforeReplacement: vi.fn(),
    capture: vi.fn(),
    notifyUser: vi.fn(),
    confirmUser: vi.fn(),
}));

const openProject = vi.hoisted(() => ({ value: { dirty: true, initialized: true, loading: false } }));

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        beginProjectDirectorySelection: mocks.beginProjectDirectorySelection,
        bindProjectDirectoryRoot: mocks.bindProjectDirectoryRoot,
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../stores/projectStore', () => ({ projectStore: openProject }));
vi.mock('../getProjectSnapshotKey', () => ({ getProjectSnapshotKey: () => 'recent-key' }));
vi.mock('../helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: () => ({ abandon: vi.fn(), canActivate: () => true }),
}));
vi.mock('../loadProject', () => ({ loadProject: mocks.loadProject }));
vi.mock('../pendingProjectReplacements', () => ({ pendingProjectReplacements: { capture: mocks.capture } }));
vi.mock('../projectDirectoryRead', () => ({ prepareProjectDirectoryRead: mocks.prepareProjectDirectoryRead }));
vi.mock('../saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: mocks.saveProjectBeforeReplacement,
}));

import { branchStore } from '#/modules/CrdtDocument/stores';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { createProjectVersionTooNewError } from '../../../models/ProjectVersionError';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { openProjectDirectoryFromPicker } from '../openProjectDirectoryFromPicker';

const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('openProjectDirectoryFromPicker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectLoadFailureStore.set(null);
        openProject.value = { dirty: true, initialized: true, loading: false };
        branchStore.set(branchListFixture());
        mocks.capture.mockReturnValue(() => true);
        mocks.beginProjectDirectorySelection.mockResolvedValue({ name: projectId });
        mocks.saveProjectBeforeReplacement.mockResolvedValue('save-closed-takes');
        mocks.prepareProjectDirectoryRead.mockResolvedValue({
            projectId,
            projectName: 'Folder project',
            createdAt: 1,
            media: new Map(),
        });
        mocks.loadProject.mockResolvedValue(true);
        mocks.bindProjectDirectoryRoot.mockResolvedValue(undefined);
    });

    it('keeps the open project when the user cancels the leave-without-saving dialog', async () => {
        mocks.saveProjectBeforeReplacement.mockResolvedValue('stay');

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.prepareProjectDirectoryRead).not.toHaveBeenCalled();
    });

    it('threads the chosen disposition into the folder load', async () => {
        await expect(openProjectDirectoryFromPicker()).resolves.toBe(true);

        expect(mocks.loadProject).toHaveBeenCalledWith(
            expect.objectContaining({ explicit: true, outgoingProject: 'save-closed-takes' })
        );
    });

    it("threads Don't Save into the folder load as a discard", async () => {
        mocks.saveProjectBeforeReplacement.mockResolvedValue('discard');

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(true);

        expect(mocks.loadProject).toHaveBeenCalledWith(expect.objectContaining({ outgoingProject: 'discard' }));
    });

    it('asks about the other branches after a failed load and keeps them on Cancel', async () => {
        openProject.value = { dirty: false, initialized: true, loading: false };
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });
        branchStore.set(branchListFixture('Idea'));
        mocks.confirmUser.mockResolvedValue(false);

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.confirmUser).toHaveBeenCalledOnce();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it.each([
        { project: 'an unsaved project', dirty: true },
        { project: 'a saved project', dirty: false },
    ])('asks and saves nothing for $project when the folder picker is cancelled', async ({ dirty }) => {
        openProject.value = { dirty, initialized: true, loading: false };
        branchStore.set(branchListFixture('Idea'));
        mocks.beginProjectDirectorySelection.mockReturnValue(
            Promise.reject(new DOMException('cancelled', 'AbortError'))
        );

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.confirmUser).not.toHaveBeenCalled();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses an unusable folder with an error before any question or save', async () => {
        branchStore.set(branchListFixture('Idea'));
        mocks.beginProjectDirectorySelection.mockResolvedValue({ name: 'Downloads' });

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not open the project folder.', 'error');
        expect(mocks.confirmUser).not.toHaveBeenCalled();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.loadProject).not.toHaveBeenCalled();
    });

    it('does not ask about branches for an unusable folder after a failed load', async () => {
        openProject.value = { dirty: false, initialized: true, loading: false };
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });
        branchStore.set(branchListFixture('Idea'));
        mocks.beginProjectDirectorySelection.mockResolvedValue({ name: 'Downloads' });

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.confirmUser).not.toHaveBeenCalled();
        expect(mocks.loadProject).not.toHaveBeenCalled();
    });

    it('pre-saves an open project whose mark reads clean', async () => {
        openProject.value = { dirty: false, initialized: true, loading: false };

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(true);

        expect(mocks.saveProjectBeforeReplacement).toHaveBeenCalledOnce();
        expect(mocks.saveProjectBeforeReplacement).toHaveBeenCalledWith({ shouldContinue: expect.any(Function) });
    });

    it.each([
        ['with no project yet', { initialized: false, loading: false }],
        ['while a load is in flight', { initialized: false, loading: true }],
        ['while another project loads over an open one', { initialized: true, loading: true }],
    ])('opens without a save %s', async (_state, flags) => {
        openProject.value = { dirty: false, ...flags };

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(true);

        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
    });

    it('opens without a save after a failed load whose mark reads clean', async () => {
        openProject.value = { dirty: false, initialized: true, loading: false };
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(true);

        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
    });

    it('still asks the pre-save after a failed load whose mark is on', async () => {
        projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Open Song' });
        mocks.saveProjectBeforeReplacement.mockResolvedValue('stay');

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.saveProjectBeforeReplacement).toHaveBeenCalledOnce();
        expect(mocks.loadProject).not.toHaveBeenCalled();
    });

    it('abandons the choice when a newer project transition supersedes it', async () => {
        mocks.capture.mockReturnValue(() => false);

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.loadProject).not.toHaveBeenCalled();
    });

    it('does not double-toast when loadProject already published projectLoadFailureStore', async () => {
        mocks.loadProject.mockImplementationOnce(() => {
            projectLoadFailureStore.set({
                message: 'Your previous session was closed to open this project, and the project failed to open.',
                projectName: 'Folder project',
            });
            return Promise.reject(new Error('compact failed'));
        });

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('notifies when opening fails and projectLoadFailureStore was not published', async () => {
        mocks.loadProject.mockRejectedValueOnce(new Error('pre-switch read failed'));

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not open the project folder.', 'error');
    });

    it('notifies with the newer-version message when the folder was made by a newer Sourdaw', async () => {
        mocks.prepareProjectDirectoryRead.mockRejectedValueOnce(
            createProjectVersionTooNewError('Project version 99 requires a newer version of Sourdaw')
        );

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
            'error'
        );
        expect(mocks.notifyUser).not.toHaveBeenCalledWith('Could not open the project folder.', 'error');
    });

    it('still notifies "Could not open the project folder." for a damaged folder', async () => {
        mocks.prepareProjectDirectoryRead.mockRejectedValueOnce(
            new Error('No valid project manifest generation is available')
        );

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not open the project folder.', 'error');
    });
});
