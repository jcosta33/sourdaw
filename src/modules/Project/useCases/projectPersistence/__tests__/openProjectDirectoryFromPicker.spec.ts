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

const openProject = vi.hoisted(() => ({ dirty: true }));

vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('../../../repositories/project/projectDirectoryBinding', () => ({
    projectDirectoryBinding: {
        beginProjectDirectorySelection: mocks.beginProjectDirectorySelection,
        bindProjectDirectoryRoot: mocks.bindProjectDirectoryRoot,
    },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../stores/projectStore', () => ({ projectStore: { value: openProject } }));
vi.mock('../getProjectSnapshotKey', () => ({ getProjectSnapshotKey: () => 'recent-key' }));
vi.mock('../helpers/runProjectLoadTransaction', () => ({ runProjectLoadTransaction: () => ({}) }));
vi.mock('../loadProject', () => ({ loadProject: mocks.loadProject }));
vi.mock('../pendingProjectReplacements', () => ({ pendingProjectReplacements: { capture: mocks.capture } }));
vi.mock('../projectDirectoryRead', () => ({ prepareProjectDirectoryRead: mocks.prepareProjectDirectoryRead }));
vi.mock('../saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: mocks.saveProjectBeforeReplacement,
}));

import { branchStore } from '#/modules/CrdtDocument/stores';

import { branchListFixture } from '../../../__tests__/branchListFixture';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { openProjectDirectoryFromPicker } from '../openProjectDirectoryFromPicker';

const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('openProjectDirectoryFromPicker', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectLoadFailureStore.set(null);
        openProject.dirty = true;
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

    it('keeps a clean project when the user cancels deleting its other branches', async () => {
        openProject.dirty = false;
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
        openProject.dirty = dirty;
        branchStore.set(branchListFixture('Idea'));
        mocks.beginProjectDirectorySelection.mockReturnValue(
            Promise.reject(new DOMException('cancelled', 'AbortError'))
        );

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.confirmUser).not.toHaveBeenCalled();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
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

    it('notifies the user when opening fails and projectLoadFailureStore was not published', async () => {
        mocks.loadProject.mockRejectedValueOnce(new Error('pre-switch read failed'));

        await expect(openProjectDirectoryFromPicker()).resolves.toBe(false);

        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not open the project folder.', 'error');
    });
});
