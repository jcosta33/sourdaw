import { logger } from '#/infra/logger/appLogger';

import { recordingMetaFileName, recordingPcmFileName } from '../../models/RecordingRecovery';

import { withRecordingTakeLockIfAvailable } from './withRecordingTakeLockIfAvailable';

function isNotFoundError(error: unknown): boolean {
    if (error instanceof Error) {
        return error.name === 'NotFoundError';
    }
    if (typeof error === 'object' && error !== null) {
        return Reflect.get(error, 'name') === 'NotFoundError';
    }
    return false;
}

async function removeEntryIgnoringNotFound(root: FileSystemDirectoryHandle, name: string): Promise<boolean> {
    try {
        await root.removeEntry(name);
        return true;
    } catch (error) {
        if (isNotFoundError(error)) {
            return true;
        }
        logger.debug(`Recoverable recording entry ${name} could not be discarded`, error);
        return false;
    }
}

/**
 * Remove a crashed take's `.pcm` and `.meta.json` files under its Web Lock.
 * Returns `false` if another active session holds the lock or deletion failed.
 */
export async function discardRecoverableRecording(takeId: string): Promise<boolean> {
    const result = await withRecordingTakeLockIfAvailable(takeId, async () => {
        const storage: Partial<StorageManager> | undefined =
            typeof navigator === 'undefined' ? undefined : navigator.storage;
        if (!storage || typeof storage.getDirectory !== 'function') {
            return true;
        }
        const root = await storage.getDirectory();
        const pcmRemoved = await removeEntryIgnoringNotFound(root, recordingPcmFileName(takeId));
        const metaRemoved = await removeEntryIgnoringNotFound(root, recordingMetaFileName(takeId));
        return pcmRemoved && metaRemoved;
    });
    return result.acquired && result.value;
}
