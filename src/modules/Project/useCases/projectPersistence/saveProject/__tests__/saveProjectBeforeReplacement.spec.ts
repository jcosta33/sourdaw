import { describe, it, expect, vi, beforeEach } from 'vitest';

import { branchStore } from '#/modules/CrdtDocument/stores';
import { captureProjectIdentity, getBranchesLostOnReplacement } from '#/modules/CrdtDocument/useCases';
import { confirmUser } from '#/utils/Notification/confirmUser';

import { branchListFixture } from '../../../../__tests__/branchListFixture';
import { projectLoadFailureStore } from '../../../../stores/projectLoadFailureStore';
import { approvedBranchLoss } from '../../helpers/approvedBranchLoss';
import { unsavedClosedTakes } from '../../helpers/unsavedClosedTakes';
import { saveProjectBeforeReplacement } from '../saveProjectBeforeReplacement';

type OpenProject = { createdAt: number; dirty: boolean; loading: boolean; name: string; projectId?: string };

type SaveProjectMock = (options?: { outgoingProject?: { shouldContinue: () => boolean } }) => Promise<boolean>;

const mocks = vi.hoisted(() => ({
    saveProject: vi.fn<SaveProjectMock>(),
    projectStoreValue: { value: null as OpenProject | null },
    identity: { value: 'identity-a' },
    isOpenProjectKey: vi.fn(() => false),
}));

vi.mock('../saveProject', () => ({ saveProject: mocks.saveProject }));
vi.mock('../../../../stores/projectStore', () => ({ projectStore: mocks.projectStoreValue }));
vi.mock('../../../recentProjects/isOpenProjectKey', () => ({ isOpenProjectKey: mocks.isOpenProjectKey }));
vi.mock('#/modules/CrdtDocument/useCases', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/modules/CrdtDocument/useCases')>();
    return {
        ...actual,
        captureProjectIdentity: vi.fn(() => mocks.identity.value),
        getBranchesLostOnReplacement: vi.fn(actual.getBranchesLostOnReplacement),
    };
});
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: vi.fn() }));

const openProject = (overrides: Partial<OpenProject> = {}): OpenProject => ({
    createdAt: 1,
    dirty: true,
    loading: false,
    name: 'Night Session',
    ...overrides,
});

describe('saveProjectBeforeReplacement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectStoreValue.value = null;
        mocks.identity.value = 'identity-a';
        projectLoadFailureStore.set(null);
        branchStore.set(branchListFixture());
        approvedBranchLoss.clear();
        mocks.isOpenProjectKey.mockReturnValue(false);
        unsavedClosedTakes.acknowledgeAll();
        vi.mocked(confirmUser).mockResolvedValue(true);
    });

    it('preserves branches without prompting on clean save and approves only the saved branches', async () => {
        const project = openProject();
        mocks.projectStoreValue.value = project;
        branchStore.set(branchListFixture('Idea'));
        mocks.saveProject.mockImplementation(() => {
            mocks.projectStoreValue.value = openProject({ dirty: false });
            return Promise.resolve(true);
        });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('save-closed-takes');

        expect(mocks.saveProject).toHaveBeenCalledTimes(1);
        expect(confirmUser).not.toHaveBeenCalled();
        expect(approvedBranchLoss.coversLoss()).toBe(true);

        // A late branch forked after the save is not covered by the saved-branch approval.
        branchStore.set(branchListFixture('Idea', 'Late'));
        expect(approvedBranchLoss.coversLoss()).toBe(false);
    });

    it('does not approve held-aside pre-session branches that were not in the saved branch list', async () => {
        mocks.projectStoreValue.value = openProject({ dirty: true });
        branchStore.set(branchListFixture());
        vi.mocked(getBranchesLostOnReplacement).mockReturnValue({
            kept: { branchId: 'main', name: 'Main' },
            lost: [{ branchId: 'pre-session-idea', name: 'Pre-Session Idea' }],
        });
        mocks.saveProject.mockImplementation(() => {
            mocks.projectStoreValue.value = openProject({ dirty: false });
            return Promise.resolve(true);
        });

        try {
            await expect(saveProjectBeforeReplacement()).resolves.toBe('save-closed-takes');
            expect(approvedBranchLoss.coversLoss()).toBe(false);
        } finally {
            vi.mocked(getBranchesLostOnReplacement).mockRestore();
        }
    });

    it('asks about branch loss with discardsUnsavedWork when the pre-save fails or leaves the project dirty', async () => {
        mocks.projectStoreValue.value = openProject();
        branchStore.set(branchListFixture('Idea'));
        mocks.saveProject.mockResolvedValue(false);
        vi.mocked(confirmUser).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        await expect(saveProjectBeforeReplacement()).resolves.toBe('discard');

        expect(confirmUser).toHaveBeenCalledTimes(2);
        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({
                confirmLabel: 'Delete branch',
                fate: expect.objectContaining({
                    alsoRemoves: expect.objectContaining({ what: 'Unsaved work in “Main”' }),
                }),
            })
        );

        vi.mocked(confirmUser).mockClear();
        mocks.saveProject.mockResolvedValue(true);
        vi.mocked(confirmUser).mockResolvedValueOnce(false);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(confirmUser).toHaveBeenCalledOnce();
        expect(confirmUser).toHaveBeenCalledWith(expect.objectContaining({ confirmLabel: 'Delete branch' }));
    });

    it('skips the branch-loss prompt on a failed save when the route already approved it', async () => {
        mocks.projectStoreValue.value = openProject({ dirty: true });
        branchStore.set(branchListFixture('Idea'));
        mocks.saveProject.mockResolvedValue(false);
        vi.mocked(confirmUser).mockResolvedValueOnce(true);

        await expect(saveProjectBeforeReplacement({ branchLossAlreadyApproved: true })).resolves.toBe('discard');

        expect(mocks.saveProject).toHaveBeenCalledOnce();
        expect(confirmUser).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ title: 'Leave “Night Session” without saving?' })
        );
    });

    // After a failed load the store still names a project whose session is
    // gone, and saveProject refuses early. Discarding there would compact over
    // the copy a reload restores, so the refusal stands without a question.
    it('stays without asking when a project load has failed', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        projectLoadFailureStore.set({ message: 'session gone', projectName: 'Night Session' });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('stays without asking while a project load is in flight', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject({ loading: true });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('stays without asking when no project is open and the save fails', async () => {
        mocks.saveProject.mockResolvedValue(false);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('stays when a load starts while the dialog is up', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockImplementation(() => {
            mocks.projectStoreValue.value = openProject({ loading: true });
            return Promise.resolve(true);
        });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
    });

    it('proceeds saving closed takes, without asking, when the save succeeds and the project is clean', async () => {
        mocks.saveProject.mockResolvedValue(true);
        mocks.projectStoreValue.value = openProject({ dirty: false });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('save-closed-takes');
        expect(mocks.saveProject).toHaveBeenCalledTimes(1);
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('proceeds without an open project — there is nothing to destroy', async () => {
        mocks.saveProject.mockResolvedValue(true);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('save-closed-takes');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    // A project whose save keeps failing must not trap the user: every DAW
    // answers a failed save-before-close with Don't Save or Cancel.
    it("offers Don't Save, naming the project, when the pre-switch save fails", async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockResolvedValue(true);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('discard');
        expect(mocks.saveProject).toHaveBeenCalledTimes(1);
        expect(confirmUser).toHaveBeenCalledTimes(1);
        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({
                title: expect.stringContaining('Night Session'),
                fate: { removes: { what: 'Your unsaved changes' }, undo: 'Not possible' },
                confirmLabel: 'Don’t save',
                cancelLabel: 'Cancel',
                variant: 'danger',
            })
        );
    });

    it('stays when the user cancels after a failed save', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockResolvedValue(false);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(mocks.saveProject).toHaveBeenCalledTimes(1);
    });

    // Issue 3694: a save can resolve true while the project is still dirty —
    // a plugin state capture rejected before commit warns the user, leaves
    // that edit out of the persisted truth, and holds the dirty flag so the
    // next save retries. Replacing the project over it would destroy the
    // edit, so the user is asked exactly as after a failed save.
    it('asks when the save resolves but the project is still dirty', async () => {
        mocks.saveProject.mockResolvedValue(true);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        await expect(saveProjectBeforeReplacement()).resolves.toBe('discard');
        expect(confirmUser).toHaveBeenCalledTimes(2);
    });

    it('stays when another project opened while the dialog was up', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockImplementation(() => {
            mocks.projectStoreValue.value = openProject({ createdAt: 2, dirty: false, name: 'Other' });
            mocks.identity.value = 'identity-b';
            return Promise.resolve(true);
        });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
        expect(captureProjectIdentity).toHaveBeenCalled();
    });

    it('stays when the document identity moved while the dialog was up', async () => {
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockImplementation(() => {
            mocks.identity.value = 'identity-b';
            return Promise.resolve(true);
        });

        await expect(saveProjectBeforeReplacement()).resolves.toBe('stay');
    });

    it('threads shouldContinue to saveProject and stays without asking when superseded during save', async () => {
        let shouldContinueValue = true;
        const shouldContinue = (): boolean => shouldContinueValue;
        mocks.projectStoreValue.value = openProject({ dirty: true, name: 'Successor Session' });
        mocks.saveProject.mockImplementationOnce(async () => {
            shouldContinueValue = false;
            return false;
        });

        await expect(saveProjectBeforeReplacement({ shouldContinue })).resolves.toBe('stay');
        expect(mocks.saveProject).toHaveBeenCalledWith({ outgoingProject: { shouldContinue } });
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('returns stay even on a clean save when shouldContinue turned false during saveProject', async () => {
        let shouldContinueValue = true;
        const shouldContinue = (): boolean => shouldContinueValue;
        mocks.projectStoreValue.value = openProject({ dirty: false });
        mocks.saveProject.mockImplementationOnce(async () => {
            shouldContinueValue = false;
            return true;
        });

        await expect(saveProjectBeforeReplacement({ shouldContinue })).resolves.toBe('stay');
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('stays without discarding when shouldContinue turns false while the dialog is open', async () => {
        let shouldContinueValue = true;
        const shouldContinue = (): boolean => shouldContinueValue;
        mocks.saveProject.mockResolvedValue(false);
        mocks.projectStoreValue.value = openProject();
        vi.mocked(confirmUser).mockImplementationOnce(async () => {
            shouldContinueValue = false;
            return true;
        });

        await expect(saveProjectBeforeReplacement({ shouldContinue })).resolves.toBe('stay');
        expect(confirmUser).toHaveBeenCalledTimes(1);
    });

    describe('when targetRecentKey collides on createdAt with a distinct saved project (#8460)', () => {
        it('skips saveProject and discards a clean open project without prompting', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('discard');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).not.toHaveBeenCalled();
        });

        it('skips saveProject and prompts when the colliding open project is dirty', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: true,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);
            vi.mocked(confirmUser).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('stay');
            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('discard');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).toHaveBeenCalledTimes(2);
        });

        it('skips saveProject and stays when the colliding dirty project is loading', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: true,
                loading: true,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('stay');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).not.toHaveBeenCalled();
        });

        it('skips saveProject and stays when the colliding clean project is loading', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                loading: true,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('stay');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).not.toHaveBeenCalled();
        });

        it('skips saveProject and stays when a project load failure is active', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'blank-boot-id',
            });
            projectLoadFailureStore.set({ message: 'session gone', projectName: 'Night Session' });
            mocks.isOpenProjectKey.mockReturnValue(false);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('stay');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).not.toHaveBeenCalled();
        });

        it('skips saveProject and stays when shouldContinue is already false', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);

            await expect(
                saveProjectBeforeReplacement({
                    targetRecentKey: 'sourdaw:project:1700000000000',
                    shouldContinue: () => false,
                })
            ).resolves.toBe('stay');
            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).not.toHaveBeenCalled();
        });

        it('skips saveProject and prompts when the colliding clean project has unsaved closed takes', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'blank-boot-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(false);
            const hasUnsavedSpy = vi.spyOn(unsavedClosedTakes, 'hasUnsaved').mockReturnValue(true);
            vi.mocked(confirmUser).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

            try {
                await expect(
                    saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
                ).resolves.toBe('stay');
                await expect(
                    saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
                ).resolves.toBe('discard');
                expect(mocks.saveProject).not.toHaveBeenCalled();
                expect(confirmUser).toHaveBeenCalledTimes(2);
            } finally {
                hasUnsavedSpy.mockRestore();
            }
        });

        it('skips saveProject and prompts about branch loss when colliding on createdAt even if clean', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'blank-boot-id',
            });
            branchStore.set(branchListFixture('Idea'));
            mocks.isOpenProjectKey.mockReturnValue(false);
            vi.mocked(confirmUser).mockResolvedValueOnce(false).mockResolvedValueOnce(true);

            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('stay');
            await expect(
                saveProjectBeforeReplacement({ targetRecentKey: 'sourdaw:project:1700000000000' })
            ).resolves.toBe('discard');

            expect(mocks.saveProject).not.toHaveBeenCalled();
            expect(confirmUser).toHaveBeenCalledTimes(2);
            expect(confirmUser).toHaveBeenCalledWith(
                expect.objectContaining({
                    confirmLabel: 'Delete branch',
                    fate: expect.objectContaining({
                        alsoRemoves: expect.objectContaining({ what: 'Unsaved work in “Main”' }),
                    }),
                })
            );
        });

        it('still calls saveProject when targetRecentKey resolves to the open project', async () => {
            mocks.projectStoreValue.value = openProject({
                createdAt: 1_700_000_000_000,
                dirty: false,
                projectId: 'open-project-id',
            });
            mocks.isOpenProjectKey.mockReturnValue(true);
            mocks.saveProject.mockResolvedValue(true);

            await expect(
                saveProjectBeforeReplacement({
                    targetRecentKey: 'sourdaw:project:1700000000000',
                    targetRecentProjectId: 'open-project-id',
                })
            ).resolves.toBe('save-closed-takes');
            expect(mocks.isOpenProjectKey).toHaveBeenCalledWith('sourdaw:project:1700000000000', 'open-project-id');
            expect(mocks.saveProject).toHaveBeenCalledTimes(1);
            expect(confirmUser).not.toHaveBeenCalled();
        });
    });
});
