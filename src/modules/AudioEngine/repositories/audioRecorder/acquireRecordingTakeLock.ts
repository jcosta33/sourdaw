import { logger } from '#/infra/logger/appLogger';

import { recordingLockName } from '../../models/RecordingRecovery';

/**
 * Acquire an exclusive Web Lock for `takeId` and hold it until the returned
 * release callback runs. Falls back to a no-op when Web Locks are absent.
 */
export async function acquireRecordingTakeLock(takeId: string): Promise<() => Promise<void>> {
    const locks: Partial<LockManager> | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
        return async () => {};
    }
    const granted = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const request = locks.request(recordingLockName(takeId), () => {
        granted.resolve();
        return released.promise;
    });
    request.catch(granted.reject);
    await granted.promise;
    return async () => {
        released.resolve();
        await request.catch((error: unknown) => {
            logger.debug('Recording take lock release failed', error);
        });
    };
}
