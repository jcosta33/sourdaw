import { projectDirectoryBinding } from '../project/projectDirectoryBinding';

import type { DeleteProjectFolderBackupInput } from './projectBackupTypes';

function isNotFoundError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'NotFoundError';
}

/** Remove a mirrored `.sdaw` backup from the project's bound folder when already granted. */
export async function deleteProjectFolderBackup({ projectId, fileName }: DeleteProjectFolderBackupInput): Promise<void> {
    const root = await projectDirectoryBinding.loadProjectDirectoryRoot(projectId);
    if (root === null) {
        return;
    }

    if ((await root.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        return;
    }

    try {
        const projectDir =
            root.name === projectId
                ? root
                : await (await root.getDirectoryHandle('projects', { create: false })).getDirectoryHandle(projectId, {
                      create: false,
                  });
        const backupsDir = await projectDir.getDirectoryHandle('backups', { create: false });
        await backupsDir.removeEntry(fileName);
    } catch (error) {
        if (isNotFoundError(error)) {
            return;
        }
        throw error;
    }
}
