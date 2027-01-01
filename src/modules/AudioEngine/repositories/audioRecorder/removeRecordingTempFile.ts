import { logger } from '#/infra/logger/appLogger';

import { parseRecordingTempId, recordingMetaFileName } from '../../models/RecordingRecovery';

import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';

const REMOVE_RETRY_DELAY_MS = 50;

function getErrorName(error: unknown): string | null {
    if (error instanceof Error) {
        return error.name;
    }
    if (typeof error === 'object' && error !== null) {
        const name: unknown = Reflect.get(error, 'name');
        return typeof name === 'string' ? name : null;
    }
    return null;
}

async function removeEntryWithRetry(root: FileSystemDirectoryHandle, name: string): Promise<void> {
    try {
        await root.removeEntry(name);
    } catch (error: unknown) {
        const nameTag = getErrorName(error);
        if (nameTag === 'NotFoundError') {
            return;
        }
        if (nameTag === 'NoModificationAllowedError') {
            await new Promise<void>((resolve) => {
                setTimeout(resolve, REMOVE_RETRY_DELAY_MS);
            });
            try {
                await root.removeEntry(name);
            } catch (retryError: unknown) {
                if (getErrorName(retryError) !== 'NotFoundError') {
                    logger.debug(`Abandoned recording temp file ${name} not removed`, retryError);
                }
            }
            return;
        }
        logger.debug(`Abandoned recording temp file ${name} not removed`, error);
    }
}

async function removeEntriesAndReleaseLock(
    tempFile: string,
    releaseTakeLock: (() => Promise<void>) | null
): Promise<void> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    try {
        if (storage && typeof storage.getDirectory === 'function') {
            const root = await storage.getDirectory();
            const takeId = parseRecordingTempId(tempFile);
            const removals: Promise<void>[] = [removeEntryWithRetry(root, tempFile)];
            if (takeId !== null) {
                removals.push(removeEntryWithRetry(root, recordingMetaFileName(takeId)));
            }
            await Promise.allSettled(removals);
        }
    } catch (error: unknown) {
        logger.debug(`Abandoned recording temp file ${tempFile} not removed`, error);
    } finally {
        if (releaseTakeLock) {
            await releaseTakeLock().catch((error: unknown) =>
                logger.debug(`Recording take lock for ${tempFile} could not be released`, error)
            );
        }
    }
}

/**
 * Claim removal once on the main thread. An outstanding OPFS read retains the
 * backing and its lock, retrying retirement when the read settles.
 */
export function removeRecordingTempFile(session: Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'>): void {
    const { tempFile } = session;
    if (tempFile === null) {
        const leftoverLock = session.releaseTakeLock ?? null;
        if (leftoverLock) {
            session.releaseTakeLock = null;
            void leftoverLock().catch((error: unknown) =>
                logger.debug('Recording take lock could not be released', error)
            );
        }
        return;
    }
    if (recordingTempFilesBeingRead.has(tempFile)) {
        return;
    }
    session.tempFile = null;
    const releaseTakeLock = session.releaseTakeLock ?? null;
    session.releaseTakeLock = null;
    void removeEntriesAndReleaseLock(tempFile, releaseTakeLock);
}
