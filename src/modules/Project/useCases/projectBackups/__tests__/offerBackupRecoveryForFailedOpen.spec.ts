import { beforeEach, describe, expect, it, vi } from 'vitest';

import { confirmUser } from '#/utils/Notification/confirmUser';

import { findNewestValidProjectBackup } from '../findNewestValidProjectBackup';
import { offerBackupRecoveryForFailedOpen } from '../offerBackupRecoveryForFailedOpen';
import { openProjectBackupAsCopy } from '../openProjectBackupAsCopy';

import type { ProjectBackupMetadata } from '../../../repositories/projectBackups/projectBackupTypes';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('#/utils/Notification/confirmUser', () => ({
    confirmUser: vi.fn(),
}));

vi.mock('../findNewestValidProjectBackup', () => ({
    findNewestValidProjectBackup: vi.fn(),
}));

vi.mock('../openProjectBackupAsCopy', () => ({
    openProjectBackupAsCopy: vi.fn(),
}));

const BACKUP: ProjectBackupMetadata = {
    backupId: 'backup-newest',
    projectId: 'project-1',
    projectName: 'Night Shift',
    createdAt: 1_700_000_060_000,
    projectRevision: 'rev-1',
    byteLength: 4096,
    sha256: 'sha256:abcd',
    audioBufferIds: [],
    audioOwnershipToken: 'token-1',
    storageLocation: 'browser',
};

describe('offerBackupRecoveryForFailedOpen', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(findNewestValidProjectBackup).mockResolvedValue(BACKUP);
        vi.mocked(confirmUser).mockResolvedValue(true);
        vi.mocked(openProjectBackupAsCopy).mockResolvedValue({
            status: 'committed',
            projectId: 'copy-1',
            projectName: 'Night Shift (Backup)',
            createdAt: 1_700_000_120_000,
        });
    });

    it('returns unavailable when projectId is missing or no valid backup exists', async () => {
        expect(await offerBackupRecoveryForFailedOpen({ projectName: 'No Id' })).toBe('unavailable');
        expect(findNewestValidProjectBackup).not.toHaveBeenCalled();

        vi.mocked(findNewestValidProjectBackup).mockResolvedValueOnce(null);
        expect(await offerBackupRecoveryForFailedOpen({ projectId: 'project-1', projectName: 'Night Shift' })).toBe(
            'unavailable'
        );
        expect(confirmUser).not.toHaveBeenCalled();
    });

    it('asks confirmUser with project name, backup time, and size, and opens backup on confirm', async () => {
        const result = await offerBackupRecoveryForFailedOpen({
            projectId: 'project-1',
            projectName: 'Night Shift',
        });

        expect(result).toBe('recovered');
        expect(confirmUser).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Could not open “Night Shift”',
                message: expect.stringContaining('4.0 KB'),
                confirmLabel: 'Open as Copy',
                cancelLabel: 'Cancel',
            })
        );
        expect(openProjectBackupAsCopy).toHaveBeenCalledWith('backup-newest');
    });

    it('returns cancelled when the user declines or openProjectBackupAsCopy is cancelled/aborted', async () => {
        vi.mocked(confirmUser).mockResolvedValueOnce(false);
        expect(await offerBackupRecoveryForFailedOpen({ projectId: 'project-1', projectName: 'Night Shift' })).toBe(
            'cancelled'
        );
        expect(openProjectBackupAsCopy).not.toHaveBeenCalled();

        vi.mocked(openProjectBackupAsCopy).mockResolvedValueOnce({ status: 'aborted' });
        expect(await offerBackupRecoveryForFailedOpen({ projectId: 'project-1', projectName: 'Night Shift' })).toBe(
            'cancelled'
        );
    });

    it('returns failed when opening the backup copy fails or is unverified', async () => {
        vi.mocked(openProjectBackupAsCopy).mockResolvedValueOnce({ status: 'unverified' });
        expect(await offerBackupRecoveryForFailedOpen({ projectId: 'project-1', projectName: 'Night Shift' })).toBe(
            'failed'
        );
    });

    it('cancels without prompting when shouldContinue becomes false while finding a backup', async () => {
        const deferred = Promise.withResolvers<ProjectBackupMetadata | null>();
        vi.mocked(findNewestValidProjectBackup).mockReturnValueOnce(deferred.promise);
        let active = true;

        const promise = offerBackupRecoveryForFailedOpen({
            projectId: 'project-1',
            projectName: 'Night Shift',
            shouldContinue: () => active,
        });
        active = false;
        deferred.resolve(BACKUP);

        expect(await promise).toBe('cancelled');
        expect(confirmUser).not.toHaveBeenCalled();
        expect(openProjectBackupAsCopy).not.toHaveBeenCalled();
    });
});
