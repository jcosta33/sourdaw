import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { collaborationStore } from '#/modules/Collaboration/stores';
import { type ConfirmUserOptions } from '#/utils/Notification/confirmUser';

import { branchStore } from '../../../stores/branchStore';
import { unreadableStoredDocumentsStore } from '../../../stores/unreadableStoredDocumentsStore';
import { type MergeBranchOutcome } from '../../../useCases/crdtBranching/mergeBranch';
import { BranchManagerDialog } from '../BranchManagerDialog';

const mocks = vi.hoisted(() => ({
    useStore: vi.fn(),
    confirmUser: vi.fn<(options: ConfirmUserOptions) => Promise<boolean>>(),
    notifyUser: vi.fn<(message: string, level?: string) => void>(),
    deleteBranch: vi.fn(),
    switchBranch: vi.fn(() => Promise.resolve()),
    mergeBranch: vi.fn<() => Promise<MergeBranchOutcome | undefined>>(() => Promise.resolve(undefined)),
    forkProjectBranch: vi.fn(() => Promise.resolve()),
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: mocks.useStore,
}));
vi.mock('#/utils/Notification/confirmUser', () => ({ confirmUser: mocks.confirmUser }));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
vi.mock('../../../useCases/crdtBranching/deleteBranch', () => ({ deleteBranch: mocks.deleteBranch }));
vi.mock('../../../useCases/crdtBranching/switchBranch', () => ({ switchBranch: mocks.switchBranch }));
vi.mock('../../../useCases/crdtBranching/mergeBranch', () => ({ mergeBranch: mocks.mergeBranch }));
vi.mock('../../../useCases/crdtBranching/forkProjectBranch', () => ({ forkProjectBranch: mocks.forkProjectBranch }));

const branchState = {
    activeBranchId: 'main',
    branches: [
        {
            branchId: 'main',
            name: 'Main',
            rootDocId: 'root',
            sourceBranchId: null,
            createdAt: 0,
            createdFromHeads: [],
            note: '',
        },
        {
            branchId: 'feat',
            name: 'Feature X',
            rootDocId: 'branch_feat',
            sourceBranchId: 'main',
            createdAt: 1,
            createdFromHeads: [],
            note: '',
        },
    ],
};

describe('BranchManagerDialog', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
            if (store === branchStore) {
                return branchState;
            }
            if (store === unreadableStoredDocumentsStore) {
                return [];
            }
            if (store === collaborationStore) {
                return { isEnabled: false, isHost: false };
            }
            return fallback;
        });
        mocks.confirmUser.mockReset().mockResolvedValue(true);
        mocks.notifyUser.mockReset();
        mocks.deleteBranch.mockReset();
        mocks.switchBranch.mockReset().mockResolvedValue(undefined);
        mocks.mergeBranch.mockReset().mockResolvedValue(undefined);
        mocks.forkProjectBranch.mockReset().mockResolvedValue(undefined);
    });

    it('exposes a labelled modal dialog', () => {
        render(<BranchManagerDialog onClose={vi.fn()} />);
        const dialog = screen.getByRole('dialog', { name: 'Branches' });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
    });

    it('closes when Escape is pressed', () => {
        const onClose = vi.fn();
        render(<BranchManagerDialog onClose={onClose} />);

        const dialog = screen.getByRole('dialog', { name: 'Branches' });
        fireEvent.keyDown(dialog, { key: 'Escape' });

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('does not close on other keys', () => {
        const onClose = vi.fn();
        render(<BranchManagerDialog onClose={onClose} />);

        const dialog = screen.getByRole('dialog', { name: 'Branches' });
        fireEvent.keyDown(dialog, { key: 'Enter' });

        expect(onClose).not.toHaveBeenCalled();
    });

    it('renders active branch indicator and accessible names on branch controls', () => {
        render(<BranchManagerDialog onClose={vi.fn()} />);

        const activeLane = screen.getByText('You hear this one').closest('[aria-current="true"]');
        expect(activeLane).toHaveTextContent('Main');
        expect(screen.getByRole('button', { name: 'Switch to Feature X' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Merge Feature X into Main' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Delete Feature X' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Close branch manager' })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Create branch' })).toBeTruthy();
    });

    it('focuses the first switchable branch Switch button on open', () => {
        render(<BranchManagerDialog onClose={vi.fn()} />);

        expect(screen.getByRole('button', { name: 'Switch to Feature X' })).toHaveFocus();
    });

    it('focuses the New branch name input on open and hides switching caption when only Main exists', () => {
        mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
            if (store === branchStore) {
                return { activeBranchId: 'main', branches: [branchState.branches[0]] };
            }
            if (store === unreadableStoredDocumentsStore) {
                return [];
            }
            if (store === collaborationStore) {
                return { isEnabled: false, isHost: false };
            }
            return fallback;
        });

        render(<BranchManagerDialog onClose={vi.fn()} />);

        expect(screen.getByRole('textbox', { name: 'New branch name' })).toHaveFocus();
        expect(screen.queryByText(/Switching stops playback/)).toBeNull();
    });

    it('stops Delete and Backspace keyDown events from propagating past the dialog', () => {
        const parentKeyDown = vi.fn();
        render(
            <div onKeyDown={parentKeyDown}>
                <BranchManagerDialog onClose={vi.fn()} />
            </div>
        );

        const dialog = screen.getByRole('dialog', { name: 'Branches' });
        fireEvent.keyDown(dialog, { key: 'Delete' });
        fireEvent.keyDown(dialog, { key: 'Backspace' });

        expect(parentKeyDown).not.toHaveBeenCalled();
    });

    it('emits a success merge notice when documents are merged', async () => {
        mocks.mergeBranch.mockResolvedValueOnce({ tracksAdded: 2, documentsMerged: 1, documentsNew: 0 });
        render(<BranchManagerDialog onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Merge Feature X into Main' }));

        await waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'Merged “Feature X” into Main: 2 new tracks added, 1 document merged.',
                'success'
            )
        );
    });

    it('emits an info merge notice when projects are already in sync', async () => {
        mocks.mergeBranch.mockResolvedValueOnce({ tracksAdded: 0, documentsMerged: 0, documentsNew: 0 });
        render(<BranchManagerDialog onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Merge Feature X into Main' }));

        await waitFor(() =>
            expect(mocks.notifyUser).toHaveBeenCalledWith(
                'No changes detected. The projects are already in sync.',
                'info'
            )
        );
    });

    it('shows Switching… and disables controls while a branch switch is pending', async () => {
        const deferred = Promise.withResolvers<void>();
        mocks.switchBranch.mockReturnValueOnce(deferred.promise);
        render(<BranchManagerDialog onClose={vi.fn()} />);

        fireEvent.click(screen.getByRole('button', { name: 'Switch to Feature X' }));

        const switchingButton = screen.getByRole('button', { name: 'Switch to Feature X' });
        expect(switchingButton).toHaveTextContent('Switching…');
        expect(switchingButton).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Merge Feature X into Main' })).toBeDisabled();
        expect(screen.getByRole('button', { name: 'Delete Feature X' })).toBeDisabled();
        expect(screen.getByRole('textbox', { name: 'New branch name' })).toBeDisabled();

        deferred.resolve();
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Switch to Feature X' })).toHaveTextContent('Switch')
        );
    });

    it('hides mutation controls and explains host-only branch control in guest mode', () => {
        mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
            if (store === branchStore) {
                return branchState;
            }
            if (store === unreadableStoredDocumentsStore) {
                return [];
            }
            if (store === collaborationStore) {
                return { isEnabled: true, isHost: false };
            }
            return fallback;
        });

        render(<BranchManagerDialog onClose={vi.fn()} />);

        expect(screen.getByText('Only the host can change branches.')).toBeTruthy();
        expect(screen.getByText('You hear this one')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /Switch to/ })).toBeNull();
        expect(screen.queryByRole('button', { name: /Merge/ })).toBeNull();
        expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull();
        expect(screen.queryByRole('textbox', { name: 'New branch name' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Create branch' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Close branch manager' })).toHaveFocus();
    });

    /**
     * Every branch operation could fail silently before #1557: all four caught
     * into `logger.warn` and the dialog rendered nothing, so under a sealed
     * `localStorage` the whole surface was a no-op with no explanation. These
     * assert the message reaches the DOM and clears, not that a `catch` exists.
     */
    describe('reporting a failed operation', () => {
        it('shows nothing until an operation fails', () => {
            render(<BranchManagerDialog onClose={vi.fn()} />);

            expect(screen.queryByRole('alert')).toBeNull();
        });

        it('surfaces a failed delete instead of leaving the row silently unchanged', async () => {
            mocks.deleteBranch.mockImplementationOnce(() => {
                throw new Error('Could not save the branch list');
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            expect((await screen.findByRole('alert')).textContent).toContain('Could not delete branch "Feature X"');
            // The row is still there — which is exactly why the message matters.
            expect(screen.getByRole('button', { name: 'Switch to Feature X' })).toBeTruthy();
        });

        it('surfaces a failed merge', async () => {
            mocks.mergeBranch.mockRejectedValueOnce(new Error('merge failed'));
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Merge Feature X into Main' }));

            expect((await screen.findByRole('alert')).textContent).toContain('Could not merge branch "Feature X"');
        });

        it('surfaces a failed switch', async () => {
            mocks.switchBranch.mockRejectedValueOnce(new Error('switch failed'));
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Switch to Feature X' }));

            expect((await screen.findByRole('alert')).textContent).toContain('Could not switch to branch "Feature X"');
        });

        it('surfaces a failed fork', async () => {
            mocks.forkProjectBranch.mockRejectedValueOnce(new Error('fork failed'));
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.change(screen.getByRole('textbox', { name: 'New branch name' }), { target: { value: 'next' } });
            fireEvent.click(screen.getByRole('button', { name: 'Create branch' }));

            expect((await screen.findByRole('alert')).textContent).toContain('Could not create branch "next"');
        });

        it('ignores Enter while a fork is already in progress', async () => {
            const held = Promise.withResolvers<void>();
            mocks.forkProjectBranch.mockReturnValueOnce(held.promise);
            render(<BranchManagerDialog onClose={vi.fn()} />);

            const input = screen.getByRole('textbox', { name: 'New branch name' });
            fireEvent.change(input, { target: { value: 'next' } });
            fireEvent.keyDown(input, { key: 'Enter' });
            fireEvent.keyDown(input, { key: 'Enter' });

            expect(mocks.forkProjectBranch).toHaveBeenCalledTimes(1);
            held.resolve();
            await waitFor(() => expect(input).toHaveValue(''));
        });

        it('re-announces on a repeat failure of the same operation', async () => {
            // `setOperationError(null)` then `setOperationError(message)` batch
            // into one render, so identical text produced zero DOM mutations and
            // the alert was announced once and never again. Observed directly:
            // a screen reader has nothing to go on but the mutation.
            mocks.deleteBranch.mockImplementation(() => {
                throw new Error('Could not save the branch list');
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);
            const deleteButton = screen.getByRole('button', { name: 'Delete Feature X' });

            fireEvent.click(deleteButton);
            const firstAlert = await screen.findByRole('alert');
            const alertParent = firstAlert.parentElement;
            if (!alertParent) {
                throw new Error('Expected the alert to be mounted inside the dialog body');
            }

            // Collected from both delivery paths: the callback drains the queue
            // at the microtask checkpoint, so `takeRecords` alone would come
            // back empty after an await and pass for the wrong reason.
            const mutations: MutationRecord[] = [];
            const observer = new MutationObserver((records) => mutations.push(...records));
            observer.observe(alertParent, { childList: true, subtree: true, characterData: true });

            fireEvent.click(deleteButton);
            await waitFor(() => {
                expect(screen.getByRole('alert')).not.toBe(firstAlert);
            });
            mutations.push(...observer.takeRecords());
            observer.disconnect();

            expect(mutations.length).toBeGreaterThan(0);
            expect(screen.getByRole('alert').textContent).toContain('Could not delete branch "Feature X"');
        });

        it('names the branch the failure belongs to, not just the operation', async () => {
            mocks.deleteBranch.mockImplementationOnce(() => {
                throw new Error('Could not save the branch list');
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            const message = (await screen.findByRole('alert')).textContent;
            expect(message).toContain('"Feature X"');
            // ...and an action, so the message is not just a statement of loss.
            expect(message).toContain('try again');
        });

        it('clears the message when the next operation succeeds', async () => {
            mocks.deleteBranch.mockImplementationOnce(() => {
                throw new Error('Could not save the branch list');
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));
            expect((await screen.findByRole('alert')).textContent).toContain('Could not delete branch "Feature X"');

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            await waitFor(() => expect(mocks.deleteBranch).toHaveBeenCalledTimes(2));
            expect(screen.queryByRole('alert')).toBeNull();
        });
    });

    describe('deleting a branch', () => {
        it('asks for confirmation that names the branch and says the version cannot be brought back', async () => {
            const confirmation = Promise.withResolvers<boolean>();
            mocks.confirmUser.mockReturnValueOnce(confirmation.promise);
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            expect(mocks.confirmUser).toHaveBeenCalledWith({
                title: 'Delete the branch “Feature X”?',
                fate: {
                    removes: { what: 'This version of the song', detail: 'The other branches stay as they are' },
                    undo: 'Not possible',
                },
                confirmLabel: 'Delete branch',
                cancelLabel: 'Cancel',
                variant: 'danger',
            });
            expect(mocks.deleteBranch).not.toHaveBeenCalled();

            confirmation.resolve(false);
            await confirmation.promise;
        });

        it('does not call deleteBranch until the confirmation resolves, then deletes the confirmed branch', async () => {
            const confirmation = Promise.withResolvers<boolean>();
            mocks.confirmUser.mockReturnValueOnce(confirmation.promise);
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            expect(mocks.deleteBranch).not.toHaveBeenCalled();
            expect(mocks.confirmUser).toHaveBeenCalledTimes(1);

            confirmation.resolve(true);
            await vi.waitFor(() => expect(mocks.deleteBranch).toHaveBeenCalledWith('feat'));
        });

        it('leaves the branch in place and calls no deleteBranch when confirmation is cancelled', async () => {
            const confirmation = Promise.withResolvers<boolean>();
            mocks.confirmUser.mockReturnValueOnce(confirmation.promise);
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            expect(mocks.confirmUser).toHaveBeenCalledTimes(1);
            confirmation.resolve(false);
            await confirmation.promise;

            expect(mocks.deleteBranch).not.toHaveBeenCalled();
            expect(screen.getByRole('button', { name: 'Switch to Feature X' })).toBeTruthy();
            expect(screen.getByRole('button', { name: 'Delete Feature X' })).toBeTruthy();
            expect(screen.queryByRole('alert')).toBeNull();
        });

        it('keeps the previous failure alert when a retried delete is cancelled', async () => {
            mocks.confirmUser.mockResolvedValueOnce(true);
            const retryConfirmation = Promise.withResolvers<boolean>();
            mocks.confirmUser.mockReturnValueOnce(retryConfirmation.promise);
            mocks.deleteBranch.mockImplementationOnce(() => {
                throw new Error('Could not save the branch list');
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));
            expect((await screen.findByRole('alert')).textContent).toContain('Could not delete branch "Feature X"');

            fireEvent.click(screen.getByRole('button', { name: 'Delete Feature X' }));

            expect(mocks.confirmUser).toHaveBeenCalledTimes(2);
            expect(screen.getByRole('alert').textContent).toContain('Could not delete branch "Feature X"');
            expect(mocks.deleteBranch).toHaveBeenCalledTimes(1);

            retryConfirmation.resolve(false);
            await retryConfirmation.promise;

            expect(screen.getByRole('alert').textContent).toContain('Could not delete branch "Feature X"');
            expect(mocks.deleteBranch).toHaveBeenCalledTimes(1);
        });

        it('has no Delete control for Main or the active branch', () => {
            mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
                if (store === branchStore) {
                    return { ...branchState, activeBranchId: 'feat' };
                }
                if (store === unreadableStoredDocumentsStore) {
                    return [];
                }
                if (store === collaborationStore) {
                    return { isEnabled: false, isHost: false };
                }
                return fallback;
            });
            render(<BranchManagerDialog onClose={vi.fn()} />);

            expect(screen.queryByRole('button', { name: 'Delete Main' })).toBeNull();
            expect(screen.queryByRole('button', { name: 'Delete Feature X' })).toBeNull();
        });
    });

    describe('unreadable stored branches', () => {
        it('marks an unreadable inactive branch, disables Switch and Merge, keeps Delete enabled, and shows status', async () => {
            mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
                if (store === branchStore) {
                    return branchState;
                }
                if (store === unreadableStoredDocumentsStore) {
                    return [
                        { docId: 'branch_feat', keys: ['branch_feat'], reason: 'corrupt-document' },
                        { docId: 'branch_ghost', keys: ['branch_ghost'], reason: 'orphan-incremental' },
                    ];
                }
                if (store === collaborationStore) {
                    return { isEnabled: false, isHost: false };
                }
                return fallback;
            });

            render(<BranchManagerDialog onClose={vi.fn()} />);

            expect(screen.getByRole('status').textContent).toContain('left untouched in storage until deleted');
            expect(screen.getByRole('status').textContent).toContain('"Feature X"');
            expect(screen.getByRole('status').textContent).toContain('1 unlisted');
            expect(screen.getByText('Unreadable')).toBeTruthy();
            expect(screen.getByRole('button', { name: 'Switch to Feature X (unreadable)' })).toBeDisabled();
            expect(screen.getByRole('button', { name: 'Merge Feature X into Main (unreadable)' })).toBeDisabled();
            const deleteBtn = screen.getByRole('button', { name: 'Delete Feature X' });
            expect(deleteBtn).not.toBeDisabled();
            fireEvent.click(deleteBtn);
            await vi.waitFor(() => expect(mocks.deleteBranch).toHaveBeenCalledWith('feat'));
        });

        it('recognizes unreadable legacy Main backing doc (branch_main) as "Main" instead of unlisted', () => {
            mocks.useStore.mockImplementation((store: unknown, fallback: unknown) => {
                if (store === branchStore) {
                    return branchState;
                }
                if (store === unreadableStoredDocumentsStore) {
                    return [{ docId: 'branch_main', keys: ['branch_main'], reason: 'corrupt-document' }];
                }
                if (store === collaborationStore) {
                    return { isEnabled: false, isHost: false };
                }
                return fallback;
            });

            render(<BranchManagerDialog onClose={vi.fn()} />);

            const statusText = screen.getByRole('status').textContent;
            expect(statusText).toContain('"Main"');
            expect(statusText).not.toContain('unlisted');
        });
    });
});
