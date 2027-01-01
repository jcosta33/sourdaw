import { logger } from '#/infra/logger/appLogger';

import { deleteRecordingTempEntries } from './deleteRecordingTempEntries';
import { type RecordingSession } from './recordingSession';

/**
 * Detach a partial recording's OPFS temp file and Web Lock from its session so
 * the caller keeps the temp file intact until the project's committed copy is
 * durable, or releases only the lock so crash/orphan recovery can surface it.
 */
export function createPartialTempFileFinalizer(
    owner: Pick<RecordingSession, 'tempFile' | 'releaseTakeLock'>,
    onRelease?: (tempFile: string) => void
): (outcome: 'committed' | 'preserve-for-recovery') => Promise<void> {
    const tempFile = owner.tempFile;
    const releaseTakeLock = owner.releaseTakeLock ?? null;
    owner.tempFile = null;
    owner.releaseTakeLock = null;

    let settlement: Promise<void> | null = null;

    async function settle(outcome: 'committed' | 'preserve-for-recovery'): Promise<void> {
        if (tempFile !== null) {
            onRelease?.(tempFile);
        }
        if (outcome === 'committed' && tempFile !== null) {
            await deleteRecordingTempEntries(tempFile, releaseTakeLock);
            return;
        }
        if (releaseTakeLock) {
            await releaseTakeLock().catch((error: unknown) => {
                logger.debug(`Recording take lock for ${tempFile ?? 'unknown'} could not be released`, error);
            });
        }
    }

    return (outcome) => {
        if (settlement === null) {
            settlement = settle(outcome);
        }
        return settlement;
    };
}
