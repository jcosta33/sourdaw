import { logger } from '#/infra/logger/appLogger';

import { deleteRecordingTempEntries } from './deleteRecordingTempEntries';
import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';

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
    void deleteRecordingTempEntries(tempFile, releaseTakeLock);
}
