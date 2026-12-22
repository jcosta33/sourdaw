/**
 * A load that ends without switching and without raising anything has no other
 * voice, so `openSharedProject` has to tell the user itself.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createProjectId } from '../../../models/ProjectData';
import { projectLoadFailureStore } from '../../../stores/projectLoadFailureStore';
import { openSharedProject } from '../openSharedProject';

const mocks = vi.hoisted(() => ({
    notifyUser: vi.fn(),
    loadProject: vi.fn<() => Promise<boolean>>(),
    packageRootDocument: vi.fn(),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('#/modules/CrdtDocument/useCases', () => ({
    packageRootDocument: mocks.packageRootDocument,
    prepareExternalProjectDocument: () => Promise.resolve({ commit: () => undefined }),
}));
vi.mock('#/modules/Transport/useCases', () => ({
    countSettledTakes: () => 0,
    isTransportIdle: () => true,
    stopPlayback: () => Promise.resolve(),
}));
vi.mock('../loadProject', () => ({ loadProject: mocks.loadProject }));
vi.mock('../saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: () => Promise.resolve('save-closed-takes'),
}));
vi.mock('../helpers/keepOwnSavedVersion', () => ({
    keepOwnSavedVersion: () => Promise.resolve({ status: 'none' }),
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

describe('openSharedProject when the load does not happen', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        projectLoadFailureStore.set(null);
        mocks.packageRootDocument.mockReturnValue({
            projectMeta: { projectId: createProjectId(), name: 'Host', createdAt: 1 },
            sdaw: new Uint8Array(),
        });
    });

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
});
