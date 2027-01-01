import { listProjectBackupMetadata } from '../../repositories/projectBackups/listProjectBackupMetadata';

import type { ProjectBackupMetadata } from '../../repositories/projectBackups/projectBackupTypes';

/** List verified automatic backup metadata for a project, newest first. */
export async function listProjectBackups(projectId: string): Promise<ProjectBackupMetadata[]> {
    if (!projectId) {
        return [];
    }
    return listProjectBackupMetadata(projectId);
}
