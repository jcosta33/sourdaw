import { recordingLockName } from '../../models/RecordingRecovery';

export type RecordingTakeLockProbeResult<TResult> = { acquired: true; value: TResult } | { acquired: false };

/**
 * Run `fn` while holding an exclusive Web Lock for `takeId` only if it is
 * immediately available (never queues behind an active recording tab).
 */
export async function withRecordingTakeLockIfAvailable<TResult>(
    takeId: string,
    fn: () => Promise<TResult>
): Promise<RecordingTakeLockProbeResult<TResult>> {
    const locks: Partial<LockManager> | undefined = typeof navigator === 'undefined' ? undefined : navigator.locks;
    if (!locks || typeof locks.request !== 'function') {
        return { acquired: true, value: await fn() };
    }
    return locks.request(recordingLockName(takeId), { ifAvailable: true }, async (lock) => {
        if (!lock) {
            return { acquired: false };
        }
        return { acquired: true, value: await fn() };
    });
}
