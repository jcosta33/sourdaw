/**
 * A load that ends without switching and without raising anything has no other
 * voice, so `openSharedProject` has to tell the user itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';

import { createProjectId, CURRENT_PROJECT_VERSION } from '../../../models/ProjectData';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { defaultProjectStoreState, projectStore } from '../../../stores/projectStore';
import { recentProjectsStorage } from '../../recentProjects/helpers';
import { getProjectSnapshotKey } from '../getProjectSnapshotKey';
import { type HydratableProjectData } from '../helpers/isHydratableProjectData';
import { type KeptOwnVersion } from '../helpers/keepOwnSavedVersion';
import { retainedProjectTransition } from '../helpers/retainedProjectTransition';
import { openSharedProject } from '../openSharedProject';
import { markDirty } from '../saveProject/markDirty';
import { pluginStateEditCount } from '../saveProject/pluginStateEditCount';

const mocks = vi.hoisted(() => ({
    events: [] as string[],
    notifyUser: vi.fn(),
    pendingWriteWitness: '',
    confirmBranchLoss: vi.fn<() => Promise<'leave' | 'stay'>>(),
    loadProject: vi.fn<(input: { shouldProceed?: () => boolean }) => Promise<boolean>>(),
    packageRootDocument: vi.fn(),
    prepareExternalProjectDocument: vi.fn(),
    isNewerDocumentVersionError: vi.fn<(error: unknown) => boolean>(() => false),
    keepOwnSavedVersion: vi.fn<() => Promise<KeptOwnVersion>>(),
    saveProjectBeforeReplacement:
        vi.fn<
            (options?: {
                shouldContinue?: () => boolean;
                branchLossAlreadyApproved?: boolean;
            }) => Promise<'save-closed-takes' | 'discard'>
        >(),
    stopPlayback: vi.fn<() => Promise<void>>(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    captureDurableDocumentWitness: () => 'content',
    capturePendingProjectWriteWitness: () => mocks.pendingWriteWitness,
    isNewerDocumentVersionError: mocks.isNewerDocumentVersionError,
    packageRootDocument: mocks.packageRootDocument,
    prepareExternalProjectDocument: mocks.prepareExternalProjectDocument,
}));
vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => 0,
    isTransportIdle: () => true,
    stopPlayback: mocks.stopPlayback,
}));
vi.mock('../loadProject', () => ({ loadProject: mocks.loadProject }));
vi.mock('../saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: mocks.saveProjectBeforeReplacement,
}));
vi.mock('../saveProject/confirmBranchLoss', () => ({ confirmBranchLoss: mocks.confirmBranchLoss }));
vi.mock('../helpers/keepOwnSavedVersion', () => ({
    keepOwnSavedVersion: mocks.keepOwnSavedVersion,
}));
vi.mock('../helpers/detachSharedProjectFolder', () => ({
    detachSharedProjectFolder: () => Promise.resolve({ folderCopyName: null, restore: () => Promise.resolve() }),
}));
vi.mock('../helpers/discardKeptVersion', () => ({ discardKeptVersion: () => Promise.resolve() }));
vi.mock('../helpers/isSameAsOpenProject', () => ({ isSameAsOpenProject: () => Promise.resolve(false) }));
vi.mock('../helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: () => ({
        abandon: () => undefined,
        canActivate: () => true,
        signal: new AbortController().signal,
    }),
}));

function join() {
    return openSharedProject({ document: new Uint8Array(), shouldContinue: () => true });
}

const OWN_CREATED_AT = 2;

function keptOwnVersion(): Extract<KeptOwnVersion, { status: 'kept' }> {
    const original: HydratableProjectData = {
        version: 1,
        meta: {
            projectId: projectStore.value?.projectId,
            name: 'Own',
            createdAt: OWN_CREATED_AT,
            updatedAt: OWN_CREATED_AT,
            keyRoot: 0,
            scaleName: 'chromatic',
            tuning: { name: 'Equal Temperament', frequencies: [] },
        },
        arrangement: { tracks: [] },
    };
    return {
        status: 'kept',
        name: 'Own',
        copyName: 'Own (before joining)',
        copyKey: 'sourdaw:project:999',
        original,
        removeFromRecent: () => undefined,
    };
}

const initialBranches = branchStore.value;

/** The user's own project, open and listed in Recent as its save leaves it. */
beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
    mocks.pendingWriteWitness = '';
    mocks.confirmBranchLoss.mockImplementation(() => {
        mocks.events.push('ask-branches');
        return Promise.resolve('leave');
    });
    mocks.stopPlayback.mockImplementation(() => {
        mocks.events.push('stop-playback');
        return Promise.resolve();
    });
    mocks.saveProjectBeforeReplacement.mockImplementation(() => {
        mocks.events.push('save');
        return Promise.resolve('save-closed-takes');
    });
    mocks.keepOwnSavedVersion.mockReset().mockResolvedValue({ status: 'none' });
    retainedProjectTransition.commitAuthority();
    branchStore.set(initialBranches);
    projectLoadFailureStore.set(null);
    projectStore.set({
        ...structuredClone(defaultProjectStoreState),
        name: 'Own',
        createdAt: OWN_CREATED_AT,
        loading: false,
        initialized: true,
    });
    recentProjectsStorage.set([{ name: 'Own', key: getProjectSnapshotKey(OWN_CREATED_AT), updatedAt: 1 }]);
    mocks.isNewerDocumentVersionError.mockReset().mockReturnValue(false);
    mocks.prepareExternalProjectDocument.mockReset().mockResolvedValue({ commit: () => undefined });
    mocks.packageRootDocument.mockReturnValue({
        projectMeta: { projectId: createProjectId(), name: 'Host', createdAt: 1 },
        sdaw: new Uint8Array(),
    });
});

describe('openSharedProject when the load does not happen', () => {
    it('tells the user once', async () => {
        mocks.loadProject.mockResolvedValue(false);

        expect(await join()).toBe('failed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith('Could not open the shared project.', 'error');
    });

    it('adds nothing to a failure the load has already raised', async () => {
        mocks.loadProject.mockImplementation(() => {
            projectLoadFailureStore.set({ message: 'The project failed to open.', projectName: 'Host' });
            return Promise.resolve(false);
        });

        expect(await join()).toBe('failed');

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('refuses a shared project with a newer root version without switching and shows the newer-version notice', async () => {
        mocks.packageRootDocument.mockReturnValueOnce({
            projectMeta: undefined,
            sdaw: new Uint8Array(),
            version: CURRENT_PROJECT_VERSION + 1,
        });

        expect(await join()).toBe('failed');

        expect(mocks.confirmBranchLoss).not.toHaveBeenCalled();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
            'error'
        );
    });

    it('notifies with the newer-version notice when prepareExternalProjectDocument throws NewerDocumentVersionError', async () => {
        const hostProjectId = createProjectId();
        mocks.packageRootDocument.mockReturnValueOnce({
            projectMeta: { projectId: hostProjectId, name: 'Host', createdAt: 1 },
            sdaw: new Uint8Array([1, 2, 3]),
            version: CURRENT_PROJECT_VERSION,
        });
        const newerDocError = Object.assign(
            new Error('Project document version 99 requires a newer version of Sourdaw'),
            { _tag: 'NewerDocumentVersion' }
        );
        mocks.isNewerDocumentVersionError.mockImplementation((err: unknown) => err === newerDocError);
        mocks.prepareExternalProjectDocument.mockRejectedValueOnce(newerDocError);

        expect(await join()).toBe('failed');

        expect(mocks.prepareExternalProjectDocument).toHaveBeenCalledWith(
            new Uint8Array([1, 2, 3]),
            hostProjectId,
            { maxSupportedDocumentVersion: CURRENT_PROJECT_VERSION }
        );
        expect(mocks.confirmBranchLoss).not.toHaveBeenCalled();
        expect(mocks.loadProject).not.toHaveBeenCalled();
        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'This project was made with a newer version of Sourdaw. Reload the page to update and open it.',
            'error'
        );
    });
});

/** `loadProject` stands in for the load up to the switch, where it asks whether to go on. */
describe('openSharedProject when leaving deletes the open project branches', () => {
    it('asks before stopping playback or saving, and stays quietly on Cancel', async () => {
        const branches = branchStore.value;
        const project = projectStore.value;
        mocks.confirmBranchLoss.mockImplementationOnce(() => {
            mocks.events.push('ask-branches');
            return Promise.resolve('stay');
        });

        expect(await join()).toBe('stayed');

        expect(mocks.confirmBranchLoss).toHaveBeenCalledOnce();
        expect(mocks.events).toEqual(['ask-branches']);
        expect(mocks.stopPlayback).not.toHaveBeenCalled();
        expect(mocks.saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(branchStore.value).toBe(branches);
        expect(projectStore.value).toBe(project);
    });

    it('asks once, then stops and saves, when the branch loss is approved', async () => {
        mocks.loadProject.mockResolvedValue(true);

        expect(await join()).toBe('opened');

        expect(mocks.confirmBranchLoss).toHaveBeenCalledOnce();
        expect(mocks.events).toEqual(['ask-branches', 'stop-playback', 'save']);
        expect(mocks.saveProjectBeforeReplacement).toHaveBeenCalledWith({
            shouldContinue: expect.any(Function),
            branchLossAlreadyApproved: true,
        });
    });
});

/** `loadProject` stands in for the load up to the switch, where it asks whether to go on. */
describe('openSharedProject when work lands between the save and the switch', () => {
    it('stays when an edit is made while the project reads as loading', async () => {
        mocks.loadProject.mockImplementation(({ shouldProceed }) => {
            retainedProjectTransition.claimLoading(projectStore.value!, { loading: true });
            // `markDirty` leaves a loading project clean and only records the edit.
            markDirty();
            return Promise.resolve(shouldProceed?.() ?? true);
        });

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });
});

/** A failed pre-save followed by Don't Save leaves the project dirty before the watch. */
describe("openSharedProject after choosing Don't Save for a dirty project", () => {
    it('still opens when no later edit lands', async () => {
        projectStore.set({ ...projectStore.value!, dirty: true });
        mocks.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');
        mocks.loadProject.mockImplementation(({ shouldProceed }) => Promise.resolve(shouldProceed?.() ?? true));

        expect(await join()).toBe('opened-without-saving');

        expect(mocks.notifyUser).not.toHaveBeenCalled();
    });

    it('stays when an edit is made while loading', async () => {
        projectStore.set({ ...projectStore.value!, dirty: true });
        mocks.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');
        mocks.loadProject.mockImplementation(({ shouldProceed }) => {
            retainedProjectTransition.claimLoading(projectStore.value!, { loading: true });
            markDirty();
            return Promise.resolve(shouldProceed?.() ?? true);
        });

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('stays when a hosted plugin reports an edit', async () => {
        projectStore.set({ ...projectStore.value!, dirty: true });
        mocks.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');
        mocks.loadProject.mockImplementation(({ shouldProceed }) => {
            pluginStateEditCount.record();
            markDirty();
            return Promise.resolve(shouldProceed?.() ?? true);
        });

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('stays when a direct project write is still waiting for its frame', async () => {
        projectStore.set({ ...projectStore.value!, dirty: true });
        mocks.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');
        mocks.loadProject.mockImplementation(({ shouldProceed }) => {
            mocks.pendingWriteWitness = 'pending-project-edit';
            return Promise.resolve(shouldProceed?.() ?? true);
        });

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('stays when a hosted plugin edits while the own version is being kept', async () => {
        projectStore.set({ ...projectStore.value!, dirty: true });
        mocks.saveProjectBeforeReplacement.mockResolvedValueOnce('discard');
        mocks.keepOwnSavedVersion.mockImplementationOnce(() => {
            pluginStateEditCount.record();
            return Promise.resolve(keptOwnVersion());
        });
        mocks.loadProject.mockImplementation(({ shouldProceed }) => Promise.resolve(shouldProceed?.() ?? true));

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });
});

describe('openSharedProject while the own saved version is copied', () => {
    it('stays when an edit lands before the next await', async () => {
        mocks.keepOwnSavedVersion.mockImplementationOnce(() => {
            markDirty();
            return Promise.resolve({ status: 'none' });
        });
        mocks.loadProject.mockImplementation(({ shouldProceed }) => Promise.resolve(shouldProceed?.() ?? true));

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });

    it('stays when a successful save is already dirty at the watch', async () => {
        mocks.saveProjectBeforeReplacement.mockImplementationOnce(() => {
            projectStore.set({ ...projectStore.value!, dirty: true });
            return Promise.resolve('save-closed-takes');
        });
        mocks.loadProject.mockImplementation(({ shouldProceed }) => Promise.resolve(shouldProceed?.() ?? true));

        expect(await join()).toBe('stayed');

        expect(mocks.notifyUser).toHaveBeenCalledOnce();
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            'Joining stopped because your project changed while the shared project was opening. Your project is still open.',
            'warning'
        );
    });
});
