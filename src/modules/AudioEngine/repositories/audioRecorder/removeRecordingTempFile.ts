import { logger } from '#/infra/logger/appLogger';

import { recordingTempFilesBeingRead, type RecordingSession } from './recordingSession';

/**
 * Claim removal once on the main thread. An outstanding OPFS read retains the
 * backing and retries retirement when it settles.
 */
export function removeRecordingTempFile(session: Pick<RecordingSession, 'tempFile'>): void {
    const { tempFile } = session;
    if (tempFile === null || recordingTempFilesBeingRead.has(tempFile)) {
        return;
    }
    session.tempFile = null;
    if (typeof navigator.storage?.getDirectory !== 'function') {
        return;
    }
    void navigator.storage
        .getDirectory()
        .then((root) => root.removeEntry(tempFile))
        .catch((error: unknown) => logger.debug(`Abandoned recording temp file ${tempFile} not removed`, error));
}
