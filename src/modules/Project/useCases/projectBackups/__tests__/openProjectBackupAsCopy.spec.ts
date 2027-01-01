import { beforeEach, describe, expect, it, vi } from 'vitest';

import { packageRootDocumentAsCopy, prepareExternalProjectDocument } from '#/modules/CrdtDocument/useCases';

import { readNamedProjectJsonOrThrow } from '../../../repositories/project/readNamedProjectJsonOrThrow';
import { forgetPreviousProjectFolder } from '../../projectPersistence/helpers/forgetPreviousProjectFolder';
import { loadProject } from '../../projectPersistence/loadProject';
import { pendingProjectReplacements } from '../../projectPersistence/pendingProjectReplacements';
import { saveProjectBeforeReplacement } from '../../projectPersistence/saveProject/saveProjectBeforeReplacement';
import { openProjectBackupAsCopy } from '../openProjectBackupAsCopy';
import { readProjectBackup } from '../readProjectBackup';

import type { ProjectBackupRecord } from '../../../repositories/projectBackups/projectBackupTypes';

const mocks = vi.hoisted(() => ({
    projectStoreValue: {
        projectId: '00000000-0000-4000-8000-000000000001',
        createdAt: 1_700_000_005_000,
    } as { projectId?: string; createdAt: number } | null,
    commitDocument: vi.fn(async () => ({
        status: 'replaced' as const,
        finalize: vi.fn(async () => 'finalized' as const),
    })),
    transaction: {
        isCurrent: (): boolean => true,
        canActivate: (): boolean => true,
        abandon: vi.fn(),
        signal: new AbortController().signal,
    },
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock('#/modules/CrdtDocument/useCases', () => ({
    packageRootDocumentAsCopy: vi.fn((_bytes, identity) => ({
        projectMeta: identity,
        sdaw: new Uint8Array([1, 2, 3]),
    })),
    prepareExternalProjectDocument: vi.fn(async () => ({
        commit: mocks.commitDocument,
        rootMediaSlots: { tracks: null, arrangements: null },
    })),
}));

vi.mock('../../../stores/projectStore', () => ({
    projectStore: {
        get value() {
            return mocks.projectStoreValue;
        },
    },
}));

vi.mock('../../../repositories/project/readNamedProjectJsonOrThrow', () => ({
    readNamedProjectJsonOrThrow: vi.fn(async () => null),
}));

vi.mock('../../projectPersistence/saveProject/saveProjectBeforeReplacement', () => ({
    saveProjectBeforeReplacement: vi.fn(async () => 'save-closed-takes'),
}));

vi.mock('../../projectPersistence/loadProject', () => ({
    loadProject: vi.fn(async () => true),
}));

vi.mock('../../projectPersistence/helpers/runProjectLoadTransaction', () => ({
    runProjectLoadTransaction: vi.fn(() => mocks.transaction),
}));

vi.mock('../../projectPersistence/helpers/forgetPreviousProjectFolder', () => ({
    forgetPreviousProjectFolder: vi.fn(async () => undefined),
}));

vi.mock('../readProjectBackup', () => ({
    readProjectBackup: vi.fn(),
}));

function makeRecord(overrides: Partial<ProjectBackupRecord> = {}): ProjectBackupRecord {
    return {
        backupId: 'backup-1',
        projectId: '00000000-0000-4000-8000-000000000001',
        projectName: 'Night Shift',
        createdAt: 1_700_000_005_000,
        projectRevision: 'rev-1',
        byteLength: 4,
        sha256: 'sha256:abcd',
        audioBufferIds: ['buf-1'],
        audioOwnershipToken: 'token-1',
        storageLocation: 'browser',
        rootBytes: new Uint8Array([1, 2, 3, 4]),
        ...overrides,
    };
}

describe('openProjectBackupAsCopy', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        pendingProjectReplacements.withdraw();
        mocks.transaction = {
            isCurrent: () => true,
            canActivate: () => true,
            abandon: vi.fn(),
            signal: new AbortController().signal,
        };
        mocks.projectStoreValue = {
            projectId: '00000000-0000-4000-8000-000000000001',
            createdAt: 1_700_000_005_000,
        };
        vi.mocked(readProjectBackup).mockResolvedValue(makeRecord());
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValue('save-closed-takes');
        vi.mocked(readNamedProjectJsonOrThrow).mockResolvedValue(null);
        vi.mocked(loadProject).mockResolvedValue(true);
    });

    it('cancels before reading the backup when saveProjectBeforeReplacement answers stay', async () => {
        vi.mocked(saveProjectBeforeReplacement).mockResolvedValueOnce('stay');

        const result = await openProjectBackupAsCopy('backup-1');

        expect(result).toEqual({ status: 'cancelled' });
        expect(readProjectBackup).not.toHaveBeenCalled();
        expect(loadProject).not.toHaveBeenCalled();
    });

    it('returns aborted when superseded while saveProjectBeforeReplacement is running', async () => {
        vi.mocked(saveProjectBeforeReplacement).mockImplementationOnce(async () => {
            pendingProjectReplacements.withdraw();
            return 'save-closed-takes';
        });

        const result = await openProjectBackupAsCopy('backup-1');

        expect(result).toEqual({ status: 'aborted' });
        expect(loadProject).not.toHaveBeenCalled();
    });

    it('returns unverified and abandons transaction when backup record is missing or preparation throws', async () => {
        vi.mocked(readProjectBackup).mockResolvedValueOnce(null);
        expect(await openProjectBackupAsCopy('missing-id')).toEqual({ status: 'unverified' });
        expect(mocks.transaction.abandon).toHaveBeenCalledTimes(1);

        vi.mocked(packageRootDocumentAsCopy).mockImplementationOnce(() => {
            throw new Error('Corrupt CRDT bytes');
        });
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'unverified' });
        expect(mocks.transaction.abandon).toHaveBeenCalledTimes(2);
        expect(loadProject).not.toHaveBeenCalled();
    });

    it('returns aborted and abandons transaction when superseded before or during load', async () => {
        vi.mocked(readProjectBackup).mockImplementationOnce(async () => {
            mocks.transaction.canActivate = () => false;
            return makeRecord();
        });
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'aborted' });
        expect(mocks.transaction.abandon).toHaveBeenCalledTimes(1);
        expect(loadProject).not.toHaveBeenCalled();

        const abortController = new AbortController();
        mocks.transaction = {
            isCurrent: () => false,
            canActivate: () => true,
            abandon: vi.fn(),
            signal: abortController.signal,
        };
        vi.mocked(loadProject).mockImplementationOnce(async () => {
            abortController.abort();
            return false;
        });
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'aborted' });
    });

    it('mints a distinct projectId and non-colliding createdAt, loads with audioFromBrowserStorage, and forgets startup folder', async () => {
        vi.mocked(readNamedProjectJsonOrThrow).mockImplementation(async (key) =>
            key === 'sourdaw:project:1700000005001' ? '{"meta":{}}' : null
        );

        const result = await openProjectBackupAsCopy('backup-1', { now: () => 1_700_000_005_000 });

        expect(result.status).toBe('committed');
        if (result.status !== 'committed') {
            throw new Error('Expected committed outcome');
        }
        expect(result.projectId).not.toBe('00000000-0000-4000-8000-000000000001');
        // Skips 1_700_000_005_000 (backup & active createdAt) and 1_700_000_005_001 (existing IDB snapshot).
        expect(result.createdAt).toBe(1_700_000_005_002);
        expect(result.projectName).toMatch(/^Night Shift \(Backup .+\)$/);

        expect(packageRootDocumentAsCopy).toHaveBeenCalledWith(expect.any(Uint8Array), {
            projectId: result.projectId,
            name: result.projectName,
            createdAt: result.createdAt,
            updatedAt: result.createdAt,
        });
        expect(prepareExternalProjectDocument).toHaveBeenCalledWith(expect.any(Uint8Array), result.projectId);
        expect(loadProject).toHaveBeenCalledWith(
            expect.objectContaining({
                explicit: true,
                outgoingProject: 'save-closed-takes',
                transaction: mocks.transaction,
                directory: expect.objectContaining({
                    projectId: result.projectId,
                    projectName: result.projectName,
                    createdAt: result.createdAt,
                    audioFromBrowserStorage: true,
                    commitDocument: mocks.commitDocument,
                }),
            })
        );
        expect(forgetPreviousProjectFolder).toHaveBeenCalledWith(
            result.projectId,
            'Backup copy opened, but this browser could not update its startup folder.'
        );
    });

    it('continues safely when readNamedProjectJsonOrThrow rejects during collision check', async () => {
        vi.mocked(readNamedProjectJsonOrThrow).mockRejectedValueOnce(new Error('IDB unavailable'));

        const result = await openProjectBackupAsCopy('backup-1', { now: () => 1_700_000_006_000 });

        expect(result).toMatchObject({
            status: 'committed',
            createdAt: 1_700_000_006_000,
        });
    });

    it('skips saveProjectBeforeReplacement and discards outgoing project in recovery mode', async () => {
        const result = await openProjectBackupAsCopy('backup-1', {
            mode: 'recovery',
            now: () => 1_700_000_010_000,
        });

        expect(saveProjectBeforeReplacement).not.toHaveBeenCalled();
        expect(result.status).toBe('committed');
        expect(loadProject).toHaveBeenCalledWith(
            expect.objectContaining({
                outgoingProject: 'discard',
            })
        );
    });

    it('maps loadProject decline, supersession, and failure outcomes', async () => {
        vi.mocked(loadProject).mockImplementationOnce(async (input) => {
            input?.onUserDeclined?.();
            return false;
        });
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'cancelled' });

        vi.mocked(loadProject).mockImplementationOnce(async () => {
            pendingProjectReplacements.withdraw();
            return false;
        });
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'aborted' });

        vi.mocked(loadProject).mockResolvedValueOnce(false);
        expect(await openProjectBackupAsCopy('backup-1')).toEqual({ status: 'failed' });
    });

    it('uses custom copyLabel when provided instead of the default Backup timestamp label', async () => {
        const result = await openProjectBackupAsCopy('backup-1', {
            copyLabel: 'Before Alice joined',
            now: () => 1_700_000_010_000,
        });

        expect(result).toMatchObject({
            status: 'committed',
            projectName: 'Night Shift (Before Alice joined)',
        });
        expect(packageRootDocumentAsCopy).toHaveBeenCalledWith(
            expect.any(Uint8Array),
            expect.objectContaining({
                name: 'Night Shift (Before Alice joined)',
            })
        );
        expect(loadProject).toHaveBeenCalledWith(
            expect.objectContaining({
                directory: expect.objectContaining({
                    projectName: 'Night Shift (Before Alice joined)',
                }),
            })
        );
    });
});
