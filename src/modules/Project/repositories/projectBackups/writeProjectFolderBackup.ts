import { logger } from '#/infra/logger/appLogger';

import { projectDirectoryBinding } from '../project/projectDirectoryBinding';

import type { WriteProjectFolderBackupInput, WriteProjectFolderBackupResult } from './projectBackupTypes';

async function hashSdawBytes(bytes: Uint8Array): Promise<string> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', copy));
    return `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function formatBackupFileName(createdAt: number, backupId: string): string {
    const date = new Date(createdAt);
    const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
    const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(date.getUTCDate()).padStart(2, '0');
    const hh = String(date.getUTCHours()).padStart(2, '0');
    const min = String(date.getUTCMinutes()).padStart(2, '0');
    const ss = String(date.getUTCSeconds()).padStart(2, '0');
    return `backup-${yyyy}${mm}${dd}-${hh}${min}${ss}-${backupId.slice(0, 8)}.sdaw`;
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

async function cleanupFailedFolderBackup(
    backupsDir: FileSystemDirectoryHandle,
    fileName: string,
    writer: FileSystemWritableFileStream | undefined
): Promise<void> {
    if (writer !== undefined) {
        try {
            await writer.abort();
        } catch (abortError) {
            logger.warn('[writeProjectFolderBackup] Failed to abort folder backup stream:', fileName, abortError);
        }
    }
    try {
        await backupsDir.removeEntry(fileName);
    } catch (removeError) {
        logger.warn('[writeProjectFolderBackup] Failed to remove unverified folder backup:', fileName, removeError);
    }
}

/**
 * Mirror a `.sdaw` backup into the project's already-granted folder without
 * prompting for permission, verifying byte length and SHA-256 after write.
 */
export async function writeProjectFolderBackup({
    projectId,
    backupId,
    createdAt,
    encodeSdaw,
}: WriteProjectFolderBackupInput): Promise<WriteProjectFolderBackupResult> {
    const root = await projectDirectoryBinding.loadProjectDirectoryRoot(projectId);
    if (root === null) {
        return { written: false };
    }

    if ((await root.queryPermission({ mode: 'readwrite' })) !== 'granted') {
        return { written: false };
    }

    const projectDir = await resolveProjectDirectory(root, projectId);
    const backupsDir = await projectDir.getDirectoryHandle('backups', { create: true });
    const sdawBytes = encodeSdaw();
    const expectedSha256 = await hashSdawBytes(sdawBytes);
    const fileName = formatBackupFileName(createdAt, backupId);
    const fileHandle = await backupsDir.getFileHandle(fileName, { create: true });

    let writer: FileSystemWritableFileStream | undefined;
    try {
        writer = await fileHandle.createWritable();
        const writeCopy = new Uint8Array(sdawBytes.byteLength);
        writeCopy.set(sdawBytes);
        await writer.write(writeCopy);
        await writer.close();

        const readFile = await fileHandle.getFile();
        const readBytes = new Uint8Array(await readFile.arrayBuffer());
        const readSha256 = await hashSdawBytes(readBytes);
        if (readBytes.byteLength !== sdawBytes.byteLength || readSha256 !== expectedSha256) {
            throw new Error(`Project folder backup failed verification after write: ${fileName}`);
        }
    } catch (error) {
        await cleanupFailedFolderBackup(backupsDir, fileName, writer);
        throw error;
    }

    return { written: true, fileName };
}
