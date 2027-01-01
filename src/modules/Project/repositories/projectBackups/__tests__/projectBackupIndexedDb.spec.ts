import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deleteProjectBackupRecord } from '../deleteProjectBackupRecord';
import { listProjectBackupMetadata } from '../listProjectBackupMetadata';
import { openProjectBackupsDatabase } from '../openProjectBackupsDatabase';
import { readProjectBackupRecord } from '../readProjectBackupRecord';
import { writeProjectBackupRecord } from '../writeProjectBackupRecord';

import type { ProjectBackupRecord } from '../projectBackupTypes';

function makeBackupRecord(overrides: Partial<ProjectBackupRecord> = {}): ProjectBackupRecord {
    const rootBytes = overrides.rootBytes ?? new Uint8Array([1, 2, 3, 4]);
    return {
        backupId: 'backup-1',
        projectId: 'project-a',
        projectName: 'Demo Track',
        createdAt: 1_700_000_000_000,
        projectRevision: 'rev-1',
        byteLength: rootBytes.byteLength,
        sha256: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        audioBufferIds: ['buf-1', 'buf-2'],
        audioOwnershipToken: 'token-1',
        storageLocation: 'browser',
        rootBytes,
        ...overrides,
    };
}

describe('projectBackupIndexedDb repository', () => {
    beforeEach(() => {
        vi.stubGlobal('indexedDB', new IDBFactory());
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('writes and reads back a full backup record including rootBytes and optional folderFileName', async () => {
        const bytes = new Uint8Array([10, 20, 30, 40, 50]);
        const record = makeBackupRecord({
            backupId: 'backup-folder-1',
            storageLocation: 'folder',
            folderFileName: 'backup-20231114-221320-backup-f.sdaw',
            rootBytes: bytes,
        });

        await writeProjectBackupRecord(record);
        const loaded = await readProjectBackupRecord('backup-folder-1');

        expect(loaded).not.toBeNull();
        expect(loaded).toEqual(record);
        expect(Array.from(loaded!.rootBytes)).toEqual([10, 20, 30, 40, 50]);
    });

    it('returns null when a backupId does not exist or when the stored record is corrupt', async () => {
        expect(await readProjectBackupRecord('missing-id')).toBeNull();

        const db = await openProjectBackupsDatabase();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction('backups', 'readwrite');
            tx.objectStore('backups').put({
                backupId: 'corrupt-id',
                projectId: 'project-a',
                rootBytes: 'not-bytes',
            });
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error instanceof Error ? tx.error : new Error('Corrupt record seed failed'));
        });

        expect(await readProjectBackupRecord('corrupt-id')).toBeNull();
    });

    it('lists metadata newest-first without rootBytes and isolates records by projectId', async () => {
        await writeProjectBackupRecord(
            makeBackupRecord({ backupId: 'b-oldest', projectId: 'project-a', createdAt: 1000 })
        );
        await writeProjectBackupRecord(
            makeBackupRecord({ backupId: 'b-tie-a', projectId: 'project-a', createdAt: 3000 })
        );
        await writeProjectBackupRecord(
            makeBackupRecord({ backupId: 'b-tie-b', projectId: 'project-a', createdAt: 3000 })
        );
        await writeProjectBackupRecord(
            makeBackupRecord({ backupId: 'b-middle', projectId: 'project-a', createdAt: 2000 })
        );
        await writeProjectBackupRecord(
            makeBackupRecord({ backupId: 'b-other', projectId: 'project-b', createdAt: 9999 })
        );

        const listA = await listProjectBackupMetadata('project-a');
        const listB = await listProjectBackupMetadata('project-b');

        expect(listA.map((entry) => entry.backupId)).toEqual(['b-tie-b', 'b-tie-a', 'b-middle', 'b-oldest']);
        for (const entry of listA) {
            expect('rootBytes' in entry).toBe(false);
        }
        expect(listB.map((entry) => entry.backupId)).toEqual(['b-other']);
    });

    it('deletes a single backup record without removing sibling records', async () => {
        await writeProjectBackupRecord(makeBackupRecord({ backupId: 'keep-1', createdAt: 1000 }));
        await writeProjectBackupRecord(makeBackupRecord({ backupId: 'drop-1', createdAt: 2000 }));

        await deleteProjectBackupRecord('drop-1');

        expect(await readProjectBackupRecord('drop-1')).toBeNull();
        expect(await readProjectBackupRecord('keep-1')).not.toBeNull();
        expect((await listProjectBackupMetadata('project-a')).map((entry) => entry.backupId)).toEqual(['keep-1']);
    });
});
