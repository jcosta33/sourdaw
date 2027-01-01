import { logger } from '#/infra/logger/appLogger';

import {
    parseRecordingTakeMetadata,
    recordingMetaFileName,
    type RecordingTakeMetadata,
} from '../../models/RecordingRecovery';

function isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
        return error.name === 'NotFoundError';
    }
    if (typeof error === 'object' && error !== null) {
        return Reflect.get(error, 'name') === 'NotFoundError';
    }
    return false;
}

/** Read and validate a take's OPFS recovery metadata file, returning `null` if missing or invalid. */
export async function readRecordingTakeMetadata(
    takeId: string,
    providedRoot?: FileSystemDirectoryHandle
): Promise<RecordingTakeMetadata | null> {
    let root = providedRoot;
    if (!root) {
        const storage: Partial<StorageManager> | undefined =
            typeof navigator === 'undefined' ? undefined : navigator.storage;
        if (!storage || typeof storage.getDirectory !== 'function') {
            return null;
        }
        root = await storage.getDirectory();
    }
    if (typeof (root as Partial<FileSystemDirectoryHandle>).getFileHandle !== 'function') {
        return null;
    }
    try {
        const handle = await root.getFileHandle(recordingMetaFileName(takeId));
        const file = await handle.getFile();
        const parsed: unknown = JSON.parse(await file.text());
        return parseRecordingTakeMetadata(parsed);
    } catch (error) {
        if (!isNotFoundError(error)) {
            logger.debug(`Could not read recording recovery metadata for ${takeId}`, error);
        }
        return null;
    }
}
