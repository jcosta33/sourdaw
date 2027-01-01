import { readProjectBackupRecord } from '../../repositories/projectBackups/readProjectBackupRecord';

import { hashBackupBytes } from './hashBackupBytes';

import type { ProjectBackupRecord } from '../../repositories/projectBackups/projectBackupTypes';

/** Read a stored project backup by ID after verifying its byte length and SHA-256 digest. */
export async function readProjectBackup(backupId: string): Promise<ProjectBackupRecord | null> {
    if (!backupId) {
        return null;
    }
    const record = await readProjectBackupRecord(backupId);
    if (record === null) {
        return null;
    }
    if (record.rootBytes.byteLength !== record.byteLength) {
        return null;
    }
    const actualSha256 = await hashBackupBytes(record.rootBytes);
    if (actualSha256 !== record.sha256) {
        return null;
    }
    return record;
}
