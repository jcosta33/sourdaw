import { logger } from '#/infra/logger/appLogger';

import { recordingMetaFileName, type RecordingTakeMetadata } from '../../models/RecordingRecovery';

/** Persist crash-recovery metadata beside the take's OPFS PCM file. */
export async function writeRecordingTakeMetadata(meta: RecordingTakeMetadata): Promise<void> {
    const storage: Partial<StorageManager> | undefined =
        typeof navigator === 'undefined' ? undefined : navigator.storage;
    if (!storage || typeof storage.getDirectory !== 'function') {
        return;
    }
    try {
        const root = await storage.getDirectory();
        const handle = await root.getFileHandle(recordingMetaFileName(meta.takeId), { create: true });
        const writable = await handle.createWritable();
        try {
            await writable.write(JSON.stringify(meta));
            await writable.close();
        } catch (error) {
            await writable
                .abort()
                .catch((abortError: unknown) =>
                    logger.debug(`Failed to abort recording metadata write for ${meta.takeId}`, abortError)
                );
            throw error;
        }
    } catch (error) {
        logger.warn(`Failed to write recording recovery metadata for ${meta.takeId}`, error);
    }
}
