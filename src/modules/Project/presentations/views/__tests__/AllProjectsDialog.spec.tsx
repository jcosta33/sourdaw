import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { offerBackupRecoveryForFailedOpen } from '../../../useCases/projectBackups/offerBackupRecoveryForFailedOpen';
import { listStoredProjects, type StoredProjectEntry } from '../../../useCases/recentProjects/listStoredProjects';
import { openStoredProject } from '../../../useCases/recentProjects/openStoredProject';
import { removeFromRecentProjects } from '../../../useCases/recentProjects/removeFromRecentProjects';
import { AllProjectsDialog } from '../AllProjectsDialog';

const mocks = vi.hoisted(() => ({
    projectState: {
        initialized: true,
        createdAt: 1_700_000_000_000,
        projectId: '11111111-1111-4111-8111-111111111111',
    },
}));

vi.mock('#/infra/store/useStore', () => ({
    useStore: vi.fn(() => mocks.projectState),
}));

vi.mock('#/utils/Notification/notifyUser', () => ({
    notifyUser: vi.fn(),
}));

vi.mock('../../../useCases/projectBackups/offerBackupRecoveryForFailedOpen', () => ({
    offerBackupRecoveryForFailedOpen: vi.fn(),
}));

vi.mock('../../../useCases/recentProjects/listStoredProjects', () => ({
    listStoredProjects: vi.fn(),
}));

vi.mock('../../../useCases/recentProjects/openStoredProject', () => ({
    openStoredProject: vi.fn(),
}));

vi.mock('../../../useCases/recentProjects/removeFromRecentProjects', () => ({
    removeFromRecentProjects: vi.fn(),
}));

const readableEntry = (
    index: number,
    overrides: Partial<Extract<StoredProjectEntry, { status: 'readable' }>> = {}
): Extract<StoredProjectEntry, { status: 'readable' }> => ({
    status: 'readable',
    key: `sourdaw:project:${1_700_000_000_000 + index}`,
    name: `Project ${index}`,
    createdAt: 1_700_000_000_000 + index,
    updatedAt: Date.now() - index * 60_000,
    ...overrides,
});

describe('AllProjectsDialog', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllGlobals();
        mocks.projectState = {
            initialized: true,
            createdAt: 1_700_000_000_000,
            projectId: '11111111-1111-4111-8111-111111111111',
        };
        vi.mocked(listStoredProjects).mockResolvedValue([]);
        vi.mocked(openStoredProject).mockResolvedValue('committed');
        vi.mocked(offerBackupRecoveryForFailedOpen).mockResolvedValue('unavailable');
    });

    it('lists readable and unreadable stored projects without hiding others', async () => {
        vi.mocked(listStoredProjects).mockResolvedValue([
            readableEntry(0, {
                name: 'Open Song',
                projectId: '11111111-1111-4111-8111-111111111111',
            }),
            readableEntry(1, { name: 'Older Song' }),
            { status: 'unreadable', key: 'sourdaw:project:999', label: '999' },
        ]);

        render(<AllProjectsDialog open onClose={vi.fn()} />);

        expect(await screen.findByRole('button', { name: /Open Song/ })).toBeInTheDocument();
        expect(screen.getByText('Open')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Older Song/ })).toBeInTheDocument();
        expect(screen.getByText('Unreadable')).toBeInTheDocument();
        expect(screen.getByText('999')).toBeInTheDocument();
        expect(screen.getByText('999').closest('li')?.textContent).toBe('999Unreadable');
        expect(screen.queryByRole('button', { name: /delete/i })).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Open Song/ })).toHaveAttribute('aria-current', 'true');
        expect(screen.getByRole('button', { name: /Older Song/ })).not.toHaveAttribute('aria-current');
    });

    it('writes a project name in the resting tone, in full when pointed at, focused or open', async () => {
        vi.mocked(listStoredProjects).mockResolvedValue([
            readableEntry(0, {
                name: 'Open Song',
                projectId: '11111111-1111-4111-8111-111111111111',
            }),
            readableEntry(1, { name: 'Older Song' }),
        ]);

        render(<AllProjectsDialog open onClose={vi.fn()} />);

        const resting = await screen.findByText('Older Song');
        expect(screen.getByRole('button', { name: /Older Song/ })).toHaveClass('group');
        expect(resting).toHaveClass(
            'group-enabled:text-text-name',
            'group-enabled:group-hover:text-foreground',
            'group-focus-visible:text-foreground'
        );
        expect(resting).not.toHaveClass('text-foreground');
        expect(resting).not.toHaveClass('text-text-primary');
        expect(screen.getByText('Open Song')).not.toHaveClass('group-enabled:text-text-name');
    });

    it('lets a long project name wrap instead of cutting it off', async () => {
        const name = 'Northern_Lights_suite_second_movement_rough_mix_take_07';
        const label = 'unreadable_backup_from_the_old_studio_machine_before_the_move';
        vi.mocked(listStoredProjects).mockResolvedValue([
            readableEntry(0, { name }),
            { status: 'unreadable', key: 'sourdaw:project:999', label },
        ]);

        render(<AllProjectsDialog open onClose={vi.fn()} />);

        // Nothing is laid out here, so the classes that decide wrapping are what can be read.
        expect(await screen.findByText(name)).toHaveClass('min-w-0', 'break-words');
        expect(screen.getByText(name)).not.toHaveClass('truncate');
        expect(screen.getByText(label)).toHaveClass('min-w-0', 'break-words');
        expect(screen.getByText(label)).not.toHaveClass('truncate');
    });

    it.each([
        ['the browser', false, 'Stored in this browser.'],
        ['the desktop app', true, 'Stored on this computer.'],
    ])('says where the projects are stored in %s', async (_host, isDesktop, words) => {
        if (isDesktop) {
            vi.stubGlobal('sourdaw', {});
        }

        render(<AllProjectsDialog open onClose={vi.fn()} />);

        expect(screen.getByRole('dialog', { name: 'All Projects' })).toHaveAccessibleDescription(words);
        expect(await screen.findByText('No stored projects found.')).toBeInTheDocument();
    });

    it('closes from the Close key', async () => {
        const onClose = vi.fn();

        render(<AllProjectsDialog open onClose={onClose} />);
        expect(await screen.findByText('No stored projects found.')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));

        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('shows an error alert and retries loading when storage fails', async () => {
        vi.mocked(listStoredProjects)
            .mockRejectedValueOnce(new Error('IDB unavailable'))
            .mockResolvedValueOnce([readableEntry(1, { name: 'Recovered Song' })]);

        render(<AllProjectsDialog open onClose={vi.fn()} />);

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load stored projects.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

        expect(await screen.findByRole('button', { name: /Recovered Song/ })).toBeInTheDocument();
        expect(listStoredProjects).toHaveBeenCalledTimes(2);
    });

    it('opens the selected project via openStoredProject and closes on committed', async () => {
        const entry = readableEntry(1, { name: 'Archive Song', projectId: '22222222-2222-4222-8222-222222222222' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);

        render(<AllProjectsDialog open onClose={onClose} />);

        fireEvent.click(await screen.findByRole('button', { name: /Archive Song/ }));

        await waitFor(() => expect(openStoredProject).toHaveBeenCalledWith(entry));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('closes on already-open without notifying', async () => {
        const entry = readableEntry(0, {
            name: 'Open Song',
            projectId: '11111111-1111-4111-8111-111111111111',
        });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockResolvedValue('already-open');

        render(<AllProjectsDialog open onClose={onClose} />);
        fireEvent.click(await screen.findByRole('button', { name: /Open Song/ }));

        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(notifyUser).not.toHaveBeenCalled();
    });

    it('notifies, prunes Recent, and refreshes when a project is not found', async () => {
        const entry = readableEntry(1, { name: 'Gone Song' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValueOnce([entry]).mockResolvedValueOnce([]);
        vi.mocked(openStoredProject).mockResolvedValue('not-found');

        render(<AllProjectsDialog open onClose={onClose} />);
        fireEvent.click(await screen.findByRole('button', { name: /Gone Song/ }));

        await waitFor(() => expect(notifyUser).toHaveBeenCalledWith('Could not find "Gone Song".', 'error'));
        expect(removeFromRecentProjects).toHaveBeenCalledWith(entry.key);
        expect(onClose).not.toHaveBeenCalled();
        expect(await screen.findByText('No stored projects found.')).toBeInTheDocument();
    });

    it('notifies and stays open when opening fails', async () => {
        const entry = readableEntry(1, { name: 'Broken Song' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockResolvedValue('failed');

        render(<AllProjectsDialog open onClose={onClose} />);
        fireEvent.click(await screen.findByRole('button', { name: /Broken Song/ }));

        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith('Could not open "Broken Song" — see logs for details.', 'error')
        );
        expect(onClose).not.toHaveBeenCalled();
        expect(removeFromRecentProjects).not.toHaveBeenCalled();
    });

    it('prevents closing while a project open is in flight and guards against double-click re-entry', async () => {
        const deferred = Promise.withResolvers<'committed'>();
        const entry = readableEntry(1, { name: 'Slow Song' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockReturnValue(deferred.promise);

        render(<AllProjectsDialog open onClose={onClose} />);
        const row = await screen.findByRole('button', { name: /Slow Song/ });
        fireEvent.click(row);
        fireEvent.click(row);

        expect(openStoredProject).toHaveBeenCalledTimes(1);
        expect(row).toHaveAttribute('aria-disabled', 'true');
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
        expect(onClose).not.toHaveBeenCalled();

        deferred.resolve('committed');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('keeps the last-edited time of a waiting row in its own colour while another project opens', async () => {
        vi.mocked(listStoredProjects).mockResolvedValue([
            readableEntry(1, { name: 'Slow Song' }),
            readableEntry(2, { name: 'Other Song' }),
        ]);
        vi.mocked(openStoredProject).mockReturnValue(new Promise<never>(() => undefined));

        render(<AllProjectsDialog open onClose={vi.fn()} />);
        const opening = await screen.findByRole('button', { name: /Slow Song/ });
        const waiting = screen.getByRole('button', { name: /Other Song/ });
        const timeOf = (row: HTMLElement): Element | null => row.querySelector('.whitespace-nowrap');
        expect(timeOf(waiting)).not.toHaveClass('text-text-tertiary!');

        fireEvent.click(opening);

        expect(waiting).toBeDisabled();
        expect(timeOf(waiting)).toHaveClass('text-text-tertiary!', 'forced-colors:text-[CanvasText]!');
        expect(timeOf(opening)).not.toHaveClass('text-text-tertiary!');
        expect(waiting).not.toHaveClass('text-text-tertiary!');
    });

    it('re-enables rows after failed or cancelled opens', async () => {
        const entry = readableEntry(1, { name: 'Retry Song' });
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockResolvedValueOnce('cancelled').mockResolvedValueOnce('failed');

        render(<AllProjectsDialog open onClose={vi.fn()} />);
        const row = await screen.findByRole('button', { name: /Retry Song/ });

        fireEvent.click(row);
        await waitFor(() => expect(row).toHaveAttribute('aria-disabled', 'false'));

        fireEvent.click(row);
        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith('Could not open "Retry Song" — see logs for details.', 'error')
        );
        expect(openStoredProject).toHaveBeenCalledTimes(2);
        expect(row).toHaveAttribute('aria-disabled', 'false');
        expect(row).not.toBeDisabled();
    });

    it.each(['cancelled', 'failed'] as const)('keeps focus on the row when the open is %s', async (outcome) => {
        const opening = Promise.withResolvers<typeof outcome>();
        vi.mocked(listStoredProjects).mockResolvedValue([
            readableEntry(1, { name: 'Focus Song' }),
            readableEntry(2, { name: 'Other Song' }),
        ]);
        vi.mocked(openStoredProject).mockReturnValue(opening.promise);

        render(<AllProjectsDialog open onClose={vi.fn()} />);
        const row = await screen.findByRole('button', { name: /Focus Song/ });
        const otherRow = screen.getByRole('button', { name: /Other Song/ });
        row.focus();
        fireEvent.click(row);

        // A browser drops the focus of a button that becomes `disabled`; this environment does not.
        expect(row).not.toBeDisabled();
        expect(row).toHaveAttribute('aria-disabled', 'true');
        expect(otherRow).toBeDisabled();

        opening.resolve(outcome);
        await waitFor(() => expect(row).toHaveAttribute('aria-disabled', 'false'));
        expect(row).toHaveFocus();
    });

    it('ignores stale settlement from an earlier open session after close and reopen', async () => {
        const firstOpen = Promise.withResolvers<'committed'>();
        const secondOpen = Promise.withResolvers<'committed'>();
        const firstEntry = readableEntry(1, { name: 'First Song' });
        const secondEntry = readableEntry(2, { name: 'Second Song' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([firstEntry, secondEntry]);
        vi.mocked(openStoredProject).mockReturnValueOnce(firstOpen.promise).mockReturnValueOnce(secondOpen.promise);

        const { rerender } = render(<AllProjectsDialog open onClose={onClose} />);
        fireEvent.click(await screen.findByRole('button', { name: /First Song/ }));
        expect(openStoredProject).toHaveBeenCalledTimes(1);

        rerender(<AllProjectsDialog open={false} onClose={onClose} />);
        rerender(<AllProjectsDialog open onClose={onClose} />);

        const secondRow = await screen.findByRole('button', { name: /Second Song/ });
        fireEvent.click(secondRow);
        expect(openStoredProject).toHaveBeenCalledTimes(2);
        expect(secondRow).toHaveAttribute('aria-disabled', 'true');
        expect(screen.getByRole('button', { name: /First Song/ })).toBeDisabled();

        firstOpen.resolve('committed');
        await Promise.resolve();
        await Promise.resolve();

        expect(onClose).not.toHaveBeenCalled();
        expect(secondRow).toHaveAttribute('aria-disabled', 'true');

        secondOpen.resolve('committed');
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    });

    it('notifies instead of rejecting unhandled when openStoredProject throws', async () => {
        const entry = readableEntry(1, { name: 'Throwing Song' });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockRejectedValue(new Error('unexpected failure'));

        render(<AllProjectsDialog open onClose={onClose} />);
        const row = await screen.findByRole('button', { name: /Throwing Song/ });
        fireEvent.click(row);

        await waitFor(() =>
            expect(notifyUser).toHaveBeenCalledWith('Could not open "Throwing Song" — see logs for details.', 'error')
        );
        expect(onClose).not.toHaveBeenCalled();
        expect(row).toHaveAttribute('aria-disabled', 'false');
        expect(row).not.toBeDisabled();
    });

    it('offers verified backup recovery and closes when opening a failed project with a projectId', async () => {
        const entry = readableEntry(1, {
            name: 'Damaged Song',
            projectId: '33333333-3333-4333-8333-333333333333',
        });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([entry]);
        vi.mocked(openStoredProject).mockResolvedValue('failed');
        vi.mocked(offerBackupRecoveryForFailedOpen).mockResolvedValue('recovered');

        render(<AllProjectsDialog open onClose={onClose} />);
        fireEvent.click(await screen.findByRole('button', { name: /Damaged Song/ }));

        await waitFor(() =>
            expect(offerBackupRecoveryForFailedOpen).toHaveBeenCalledWith({
                projectId: '33333333-3333-4333-8333-333333333333',
                projectName: 'Damaged Song',
                shouldContinue: expect.any(Function),
            })
        );
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(notifyUser).toHaveBeenCalledWith('Opened a backup copy of "Damaged Song".', 'info');
    });

    it('renders newer-version entries with "Requires newer Sourdaw" and skips backup recovery on newer-version outcome', async () => {
        const entry = readableEntry(1, {
            name: 'Future Open Attempt',
            projectId: '44444444-4444-4444-8444-444444444444',
        });
        const onClose = vi.fn();
        vi.mocked(listStoredProjects).mockResolvedValue([
            entry,
            { status: 'newer-version', key: 'sourdaw:project:888', label: 'Future Project' },
        ]);
        vi.mocked(openStoredProject).mockResolvedValue('newer-version');

        render(<AllProjectsDialog open onClose={onClose} />);

        const futureRow = await screen.findByText('Future Project');
        expect(futureRow.closest('li')?.textContent).toBe('Future ProjectRequires newer Sourdaw');
        expect(screen.queryByText('Unreadable')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: /Future Project/ })).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: /Future Open Attempt/ }));

        await waitFor(() => expect(openStoredProject).toHaveBeenCalledWith(entry));
        expect(offerBackupRecoveryForFailedOpen).not.toHaveBeenCalled();
        expect(notifyUser).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();
    });
});
