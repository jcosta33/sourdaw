import { projectDirectoryBinding } from '../project/projectDirectoryBinding';

import type { DeleteProjectFolderBackupInput } from './projectBackupTypes';

function isNotFoundError(error: unknown): boolean {
    return error instanceof DOMException && error.name === 'NotFoundError';
}

async function resolveProjectDirectory(
    root: FileSystemDirectoryHandle,
    projectId: string
): Promise<FileSystemDirectoryHandle> {
    if (root.name === projectId) {
        return root;
    }
    const projectsDir = await root.getDirectoryHandle('projects', { create: false });
    return projectsDir.getDirectoryHandle(projectId, { create: false });
}

/** Remove a mirrored `.sdaw` backup from the project's bound folder when already granted. */
export async function deleteProjectFolderBackup({
    projectId,
    fileName,
}: DeleteProjectFolderBackupInput): Promise<void> {
    const root = await projectDirectoryBinding.loadProjectDirectoryRoot(projectId);
    if (root === null) {
        return;
    }

    if ((await root.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        return;
    }

    try {
        const projectDir = await resolveProjectDirectory(root, projectId);
        const backupsDir = await projectDir.getDirectoryHandle('backups', { create: false });
        await backupsDir.removeEntry(fileName);
    } catch (error) {
        if (isNotFoundError(error)) {
            return;
        }
        throw error;
    }
}
