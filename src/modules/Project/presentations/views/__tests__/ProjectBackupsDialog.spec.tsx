import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatBackupTimestamp } from '#/utils/formatBackupDetails';
import { notifyUser } from '#/utils/Notification/notifyUser';

import { listProjectBackups } from '../../../useCases/projectBackups/listProjectBackups';
import { openProjectBackupAsCopy } from '../../../useCases/projectBackups/openProjectBackupAsCopy';
import { ProjectBackupsDialog } from '../ProjectBackupsDialog';

import type { ProjectBackupMetadata } from '../../../repositories/projectBackups/projectBackupTypes';

const mocks = vi.hoisted(() => ({
    projectState: {
        initialized: true,
        name: 'Night Shift',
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

vi.mock('../../../useCases/projectBackups/listProjectBackups', () => ({
    listProjectBackups: vi.fn(),
}));

vi.mock('../../../useCases/projectBackups/openProjectBackupAsCopy', () => ({
    openProjectBackupAsCopy: vi.fn(),
}));

function makeBackup(overrides: Partial<ProjectBackupMetadata> = {}): ProjectBackupMetadata {
    return {
        backupId: 'backup-1',
        projectId: '11111111-1111-4111-8111-111111111111',
        projectName: 'Night Shift',
        createdAt: 1_700_000_060_000,
        projectRevision: 'rev-1',
        byteLength: 2048,
        sha256: 'sha256:abcd',
        audioBufferIds: [],
        audioOwnershipToken: 'token-1',
        storageLocation: 'browser',
        ...overrides,
    };
}

describe('ProjectBackupsDialog', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.projectState = {
            initialized: true,
            name: 'Night Shift',
            createdAt: 1_700_000_000_000,
            projectId: '11111111-1111-4111-8111-111111111111',
        };
        vi.mocked(listProjectBackups).mockResolvedValue([]);
        vi.mocked(openProjectBackupAsCopy).mockResolvedValue({
            status: 'committed',
            projectId: '22222222-2222-4222-8222-222222222222',
            projectName: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
        });
    });

    it('shows date/time, formatted size, and storage location for each backup', async () => {
        const folderBackup = makeBackup({
            backupId: 'backup-folder',
            createdAt: 1_700_000_120_000,
            byteLength: 2 * 1024 * 1024,
            storageLocation: 'folder',
        });
        const browserBackup = makeBackup({
            backupId: 'backup-browser',
            createdAt: 1_700_000_060_000,
            byteLength: 512,
            storageLocation: 'browser',
        });
        vi.mocked(listProjectBackups).mockResolvedValue([folderBackup, browserBackup]);

        render(<ProjectBackupsDialog open onClose={vi.fn()} />);

        expect(await screen.findByText(formatBackupTimestamp(folderBackup.createdAt))).toBeInTheDocument();
        expect(screen.getByText('2.0 MB · Project folder')).toBeInTheDocument();
        expect(screen.getByText(formatBackupTimestamp(browserBackup.createdAt))).toBeInTheDocument();
        expect(screen.getByText('512 B · Browser storage')).toBeInTheDocument();
        expect(screen.getAllByRole('button', { name: /Open backup from/ })).toHaveLength(2);
    });

    it('shows empty state when no backups exist', async () => {
        vi.mocked(listProjectBackups).mockResolvedValue([]);

        render(<ProjectBackupsDialog open onClose={vi.fn()} />);

        expect(await screen.findByText('No automatic backups found for this project.')).toBeInTheDocument();
    });

    it('shows an error alert and retries when listing backups fails', async () => {
        const recoveredBackup = makeBackup({ backupId: 'backup-recovered', byteLength: 3072 });
        vi.mocked(listProjectBackups)
            .mockRejectedValueOnce(new Error('IDB unavailable'))
            .mockResolvedValueOnce([recoveredBackup]);

        render(<ProjectBackupsDialog open onClose={vi.fn()} />);

        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load automatic backups.');
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

        expect(await screen.findByText('3.0 KB · Browser storage')).toBeInTheDocument();
        expect(listProjectBackups).toHaveBeenCalledTimes(2);
    });

    it('opens the chosen backup via openProjectBackupAsCopy, closes, and notifies on commit', async () => {
        const backup = makeBackup({ backupId: 'backup-open' });
        const onClose = vi.fn();
        vi.mocked(listProjectBackups).mockResolvedValue([backup]);

        render(<ProjectBackupsDialog open onClose={onClose} />);
        const button = await screen.findByRole('button', { name: /Open backup from/ });
        fireEvent.click(button);

        await waitFor(() => expect(openProjectBackupAsCopy).toHaveBeenCalledWith('backup-open'));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(notifyUser).toHaveBeenCalledWith('Opened backup copy "Night Shift (Backup)".', 'info');
    });

    it('preserves focus and keeps the list mounted when a backup is unverified', async () => {
        const deferred = Promise.withResolvers<{ status: 'unverified' }>();
        const firstBackup = makeBackup({ backupId: 'backup-first', createdAt: 1_700_000_120_000 });
        const secondBackup = makeBackup({ backupId: 'backup-second', createdAt: 1_700_000_060_000 });
        const onClose = vi.fn();
        vi.mocked(listProjectBackups).mockResolvedValueOnce([firstBackup, secondBackup]);
        vi.mocked(openProjectBackupAsCopy).mockReturnValueOnce(deferred.promise);

        render(<ProjectBackupsDialog open onClose={onClose} />);
        const buttons = await screen.findAllByRole('button', { name: /Open backup from/ });
        const firstButton = buttons[0]!;
        const secondButton = buttons[1]!;
        firstButton.focus();
        fireEvent.click(firstButton);

        expect(firstButton).not.toBeDisabled();
        expect(firstButton).toHaveAttribute('aria-disabled', 'true');
        expect(firstButton).toHaveAttribute('aria-busy', 'true');
        expect(secondButton).toBeDisabled();

        deferred.resolve({ status: 'unverified' });

        await waitFor(() => expect(notifyUser).toHaveBeenCalledWith('That backup could not be verified.', 'error'));
        expect(onClose).not.toHaveBeenCalled();
        expect(listProjectBackups).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(firstButton).toHaveAttribute('aria-disabled', 'false'));
        expect(firstButton).toBeInTheDocument();
        expect(firstButton).toHaveFocus();
        expect(screen.getAllByRole('button', { name: /Open backup from/ })).toHaveLength(2);
    });
});
