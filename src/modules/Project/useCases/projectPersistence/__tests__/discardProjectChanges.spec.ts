import { beforeEach, describe, expect, it, vi } from 'vitest';

import { discardProjectChanges } from '../discardProjectChanges';

const state = vi.hoisted(() => ({
    project: {
        projectId: 'original-project',
        createdAt: 10,
        dirty: true,
        identityPersistencePending: false,
    } as { projectId: string; createdAt: number; dirty: boolean; identityPersistencePending: boolean } | null,
}));
const recent = vi.hoisted(() => ({ getRecentProjects: vi.fn() }));
const snapshot = vi.hoisted(() => ({ readNamedProjectJson: vi.fn() }));
const load = vi.hoisted(() => ({ loadRecentProject: vi.fn() }));
const create = vi.hoisted(() => ({ newProject: vi.fn() }));
const crdt = vi.hoisted(() => ({
    compactProject: vi.fn(),
    captureProjectIdentity: vi.fn(() => 'identity-1'),
    captureProjectRootIdentity: vi.fn(() => 'root-identity-1'),
    getBranchesLostOnReplacement:
        vi.fn<() => ReturnType<typeof import('#/modules/CrdtDocument/useCases').getBranchesLostOnReplacement>>(),
}));
const notifications = vi.hoisted(() => ({ notifyUser: vi.fn() }));
const confirmation = vi.hoisted(() => ({ confirmUser: vi.fn() }));
const transitionAuthority = vi.hoisted(() => ({ current: true }));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return state.project;
        },
        set(next: typeof state.project) {
            state.project = next;
        },
    },
}));
vi.mock('../../recentProjects/helpers', () => recent);
vi.mock('../../../repositories/project/readNamedProjectJson', () => snapshot);
vi.mock('../../recentProjects/loadRecentProject', () => load);
vi.mock('../newProject', () => create);
vi.mock('../captureProjectTransitionAuthority', () => ({
    captureProjectTransitionAuthority: () => ({ isCurrent: () => transitionAuthority.current }),
}));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => ({
    ...(await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>()),
    compactProject: crdt.compactProject,
    captureProjectIdentity: crdt.captureProjectIdentity,
    captureProjectRootIdentity: crdt.captureProjectRootIdentity,
    getBranchesLostOnReplacement: crdt.getBranchesLostOnReplacement,
    getCrdtDoc: vi.fn(),
}));
vi.mock('#/utils/Notification/confirmUser', () => confirmation);
vi.mock('#/utils/Notification/notifyUser', () => notifications);

describe('discardProjectChanges', () => {
    beforeEach(() => {
        state.project = {
            projectId: 'original-project',
            createdAt: 10,
            dirty: true,
            identityPersistencePending: false,
        };
        recent.getRecentProjects.mockReset();
        snapshot.readNamedProjectJson.mockReset();
        load.loadRecentProject.mockReset();
        create.newProject.mockReset();
        crdt.compactProject.mockReset();
        crdt.captureProjectIdentity.mockReset();
        crdt.captureProjectIdentity.mockReturnValue('identity-1');
        crdt.captureProjectRootIdentity.mockReset();
        crdt.captureProjectRootIdentity.mockReturnValue('root-identity-1');
        crdt.getBranchesLostOnReplacement.mockReset();
        crdt.getBranchesLostOnReplacement.mockReturnValue({ lost: [], kept: { branchId: 'main', name: 'Main' } });
        confirmation.confirmUser.mockReset();
        notifications.notifyUser.mockClear();
        transitionAuthority.current = true;
    });

    it('names the open fork as also returning to the last save before it discards', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        crdt.getBranchesLostOnReplacement.mockReturnValue({
            lost: [{ branchId: 'main', name: 'Main' }],
            kept: { branchId: 'idea', name: 'Idea' },
        });
        confirmation.confirmUser.mockResolvedValue(false);

        await expect(discardProjectChanges()).resolves.toBe(false);

        expect(confirmation.confirmUser).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                fate: {
                    removes: {
                        names: [{ id: 'main', name: '“Main”' }],
                        detail: 'To keep it, switch to it and export its project file first',
                    },
                    alsoRemoves: {
                        what: 'Unsaved work in “Idea”',
                        detail: 'Anything not in the project’s last save, which may be from another branch. To keep it, cancel and save',
                    },
                    undo: 'Not possible',
                },
            })
        );
        expect(snapshot.readNamedProjectJson).not.toHaveBeenCalled();
    });

    it('restores an orphaned named snapshot without consulting the recent-project index as authority', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue('{"version":2}');
        load.loadRecentProject.mockImplementation(async () => {
            state.project = {
                projectId: 'original-project',
                createdAt: 10,
                dirty: false,
                identityPersistencePending: false,
            };
            return 'committed';
        });

        await expect(discardProjectChanges()).resolves.toBe(true);

        expect(load.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:10', {
            outgoingProject: 'discard',
            requireDurable: true,
            shouldProceed: expect.any(Function),
            transaction: expect.objectContaining({ prepare: expect.any(Function) }),
        });
        expect(create.newProject).not.toHaveBeenCalled();
        expect(state.project?.dirty).toBe(false);
    });

    it('fails closed when a newer transition takes ownership while the snapshot read is pending', async () => {
        let resolveSnapshot: ((value: string | null) => void) | undefined;
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockImplementation(
            () =>
                new Promise<string | null>((resolve) => {
                    resolveSnapshot = resolve;
                })
        );

        const discard = discardProjectChanges();
        transitionAuthority.current = false;
        resolveSnapshot?.('{"version":2}');

        await expect(discard).resolves.toBe(false);
        expect(load.loadRecentProject).not.toHaveBeenCalled();
        expect(create.newProject).not.toHaveBeenCalled();
        expect(state.project?.dirty).toBe(true);
    });

    it('fails closed when the root project document identity moves without republishing the project', async () => {
        let resolveSnapshot: ((value: string | null) => void) | undefined;
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockImplementation(
            () =>
                new Promise<string | null>((resolve) => {
                    resolveSnapshot = resolve;
                })
        );

        const discard = discardProjectChanges();
        // A project switch replaces the installed root document without
        // touching the open project's store object, so only the root document
        // identity shows it.
        crdt.captureProjectRootIdentity.mockReturnValue('root-identity-after-switch');
        resolveSnapshot?.('{"version":2}');

        await expect(discard).resolves.toBe(false);
        expect(load.loadRecentProject).not.toHaveBeenCalled();
        expect(create.newProject).not.toHaveBeenCalled();
    });

    it('ignores a document-set identity move that leaves the root project document installed', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue('{"version":2}');
        load.loadRecentProject.mockImplementation(
            async (_key: string, options: { readonly shouldProceed?: () => boolean }) => {
                // A branch document arriving moves the whole document-set epoch,
                // not the installed root project document.
                crdt.captureProjectIdentity.mockReturnValue('identity-after-branch-document');
                if (options.shouldProceed?.() === false) {
                    return 'aborted';
                }
                state.project = { ...state.project!, dirty: false };
                return 'committed';
            }
        );

        await expect(discardProjectChanges()).resolves.toBe(true);
        expect(load.loadRecentProject).toHaveBeenCalledOnce();
    });

    it('carries discard authority through the deferred recent-project read before it can replace project truth', async () => {
        let resolveSecondRead: (() => void) | undefined;
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue('{"version":2}');
        load.loadRecentProject.mockImplementation(
            async (_key: string, options: { readonly shouldProceed?: () => boolean }) =>
                new Promise<'committed' | 'aborted'>((resolve) => {
                    resolveSecondRead = () => {
                        // A committed load really publishes the replacement;
                        // omitting the authority guard would therefore expose
                        // the stale-discard regression rather than produce a
                        // harmless mocked result.
                        if (options.shouldProceed?.() ?? true) {
                            state.project = {
                                projectId: 'restored-project',
                                createdAt: 10,
                                dirty: false,
                                identityPersistencePending: false,
                            };
                            resolve('committed');
                            return;
                        }
                        resolve('aborted');
                    };
                })
        );

        const discard = discardProjectChanges();
        await vi.waitFor(() => expect(load.loadRecentProject).toHaveBeenCalledTimes(1));
        crdt.captureProjectRootIdentity.mockReturnValue('root-identity-after-switch');
        resolveSecondRead?.();

        await expect(discard).resolves.toBe(false);
        expect(load.loadRecentProject).toHaveBeenCalledWith('sourdaw:project:10', {
            outgoingProject: 'discard',
            requireDurable: true,
            shouldProceed: expect.any(Function),
            transaction: expect.objectContaining({ prepare: expect.any(Function) }),
        });
    });

    it('replaces a never-explicitly-saved project with a clean blank project', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue(null);
        create.newProject.mockImplementation(async () => {
            state.project = {
                projectId: 'replacement-project',
                createdAt: 11,
                dirty: false,
                identityPersistencePending: true,
            };
            return true;
        });
        crdt.compactProject.mockResolvedValue(undefined);

        await expect(discardProjectChanges()).resolves.toBe(true);

        expect(load.loadRecentProject).not.toHaveBeenCalled();
        expect(create.newProject).toHaveBeenCalledExactlyOnceWith('Untitled Project', { outgoingProject: 'discard' });
        expect(crdt.compactProject).toHaveBeenCalledTimes(1);
        expect(state.project?.dirty).toBe(false);
        expect(state.project?.identityPersistencePending).toBe(false);
    });

    it('fails closed when a stale recent entry points to a missing named snapshot', async () => {
        recent.getRecentProjects.mockReturnValue([{ key: 'sourdaw:project:10', name: 'Saved song', updatedAt: 1 }]);
        snapshot.readNamedProjectJson.mockResolvedValue(null);

        await expect(discardProjectChanges()).resolves.toBe(false);

        expect(state.project?.dirty).toBe(true);
        expect(load.loadRecentProject).not.toHaveBeenCalled();
        expect(create.newProject).not.toHaveBeenCalled();
        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'The last saved project snapshot is unavailable. Your changes were not discarded.',
            'error'
        );
    });

    it('denies close when the replacement project cannot be compacted a second time', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue(null);
        create.newProject.mockImplementation(async () => {
            state.project = {
                projectId: 'replacement-project',
                createdAt: 11,
                dirty: false,
                identityPersistencePending: true,
            };
            return true;
        });
        crdt.compactProject.mockRejectedValue(new Error('persistence unavailable'));

        await expect(discardProjectChanges()).resolves.toBe(false);

        expect(state.project?.identityPersistencePending).toBe(true);
        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'The replacement project could not be persisted. Reload Sourdaw to recover it; close was cancelled.',
            'error'
        );
    });

    it('accepts an already durable clean replacement without a second compaction', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue(null);
        create.newProject.mockImplementation(async () => {
            state.project = {
                projectId: 'replacement-project',
                createdAt: 11,
                dirty: false,
                identityPersistencePending: false,
            };
            return true;
        });
        crdt.compactProject.mockRejectedValue(new Error('must not be called'));

        await expect(discardProjectChanges()).resolves.toBe(true);

        expect(crdt.compactProject).not.toHaveBeenCalled();
    });

    it('fails closed when the replacement changes during the required compaction', async () => {
        recent.getRecentProjects.mockReturnValue([]);
        snapshot.readNamedProjectJson.mockResolvedValue(null);
        create.newProject.mockImplementation(async () => {
            state.project = {
                projectId: 'replacement-project',
                createdAt: 11,
                dirty: false,
                identityPersistencePending: true,
            };
            return true;
        });
        crdt.compactProject.mockImplementation(async () => {
            state.project = {
                projectId: 'newer-project',
                createdAt: 12,
                dirty: false,
                identityPersistencePending: false,
            };
        });

        await expect(discardProjectChanges()).resolves.toBe(false);

        expect(notifications.notifyUser).toHaveBeenCalledWith(
            'The replacement project changed before it was persisted. Reload Sourdaw to recover it; close was cancelled.',
            'error'
        );
    });
});
