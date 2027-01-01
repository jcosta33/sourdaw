import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { logger } from '#/infra/logger/appLogger';
import { inspectCheckpointRootMedia } from '#/modules/CrdtDocument/useCases';

import { writeProjectBackupRecord } from '../../../repositories/projectBackups/writeProjectBackupRecord';
import { findNewestValidProjectBackup } from '../findNewestValidProjectBackup';
import { hashBackupBytes } from '../hashBackupBytes';

import type { ProjectBackupRecord } from '../../../repositories/projectBackups/projectBackupTypes';

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    inspectCheckpointRootMedia: vi.fn(async () => ({ audioBufferIds: [] })),
}));

async function seedBackup(overrides: Partial<ProjectBackupRecord> = {}): Promise<ProjectBackupRecord> {
    const rootBytes = overrides.rootBytes ?? new Uint8Array([1, 2, 3, 4]);
    const sha256 = overrides.sha256 ?? (await hashBackupBytes(rootBytes));
    const record: ProjectBackupRecord = {
        backupId: 'backup-1',
        projectId: 'project-a',
        projectName: 'Night Shift',
        createdAt: 1_700_000_000_000,
        projectRevision: 'rev-1',
        byteLength: overrides.byteLength ?? rootBytes.byteLength,
        sha256,
        audioBufferIds: [],
        audioOwnershipToken: 'token-1',
        storageLocation: 'browser',
        rootBytes,
        ...overrides,
    };
    await writeProjectBackupRecord(record);
    return record;
}

describe('findNewestValidProjectBackup', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubGlobal('indexedDB', new IDBFactory());
        vi.mocked(inspectCheckpointRootMedia).mockResolvedValue({ audioBufferIds: [] });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('returns null when projectId is empty or no backups exist', async () => {
        expect(await findNewestValidProjectBackup('')).toBeNull();
        expect(await findNewestValidProjectBackup('project-a')).toBeNull();
    });

    it('skips newest backups with corrupt digest or byteLength and returns the next valid one', async () => {
        await seedBackup({
            backupId: 'b-oldest-good',
            createdAt: 1000,
            rootBytes: new Uint8Array([10, 20]),
        });
        await seedBackup({
            backupId: 'b-newest-bad-hash',
            createdAt: 3000,
            rootBytes: new Uint8Array([30, 40]),
            sha256: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
        });
        await seedBackup({
            backupId: 'b-other-project',
            projectId: 'project-b',
            createdAt: 5000,
        });

        const result = await findNewestValidProjectBackup('project-a');

        expect(result?.backupId).toBe('b-oldest-good');
        expect(logger.warn).toHaveBeenCalledWith(
            '[findNewestValidProjectBackup] Backup failed integrity verification:',
            'b-newest-bad-hash'
        );
    });

    it('skips backups whose root bytes fail inspectCheckpointRootMedia and falls back to older backups', async () => {
        const badRoot = new Uint8Array([9, 9, 9]);
        const goodRoot = new Uint8Array([1, 2, 3, 4]);
        await seedBackup({ backupId: 'b-older-good', createdAt: 1000, rootBytes: goodRoot });
        await seedBackup({ backupId: 'b-newer-corrupt-crdt', createdAt: 2000, rootBytes: badRoot });

        vi.mocked(inspectCheckpointRootMedia).mockImplementation(async ({ rootBytes }) => {
            if (rootBytes[0] === 9) {
                throw new Error('Corrupt Automerge root');
            }
            return { audioBufferIds: [] };
        });

        const result = await findNewestValidProjectBackup('project-a');

        expect(result?.backupId).toBe('b-older-good');
        expect(logger.warn).toHaveBeenCalledWith(
            '[findNewestValidProjectBackup] Backup failed root verification:',
            'b-newer-corrupt-crdt',
            expect.any(Error)
        );
    });

    it('skips newest backups with empty rootBytes and returns the next valid one', async () => {
        await seedBackup({
            backupId: 'b-older-good',
            createdAt: 1000,
            rootBytes: new Uint8Array([10, 20]),
        });
        await seedBackup({
            backupId: 'b-newest-empty',
            createdAt: 3000,
            rootBytes: new Uint8Array([]),
            byteLength: 0,
        });

        const result = await findNewestValidProjectBackup('project-a');

        expect(result?.backupId).toBe('b-older-good');
        expect(logger.warn).toHaveBeenCalledWith(
            '[findNewestValidProjectBackup] Backup failed integrity verification:',
            'b-newest-empty'
        );
    });

    it('returns null when every backup fails verification', async () => {
        await seedBackup({ backupId: 'b-bad-1', createdAt: 1000 });
        vi.mocked(inspectCheckpointRootMedia).mockRejectedValue(new Error('Invalid root'));

        expect(await findNewestValidProjectBackup('project-a')).toBeNull();
    });
});
