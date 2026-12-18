import { BLACKHOLE_DEVICE, readDefaultDevice } from './audioDevices';
import { describeError } from './harnessError';
import { acquireLock, LIVE_CAPTURE_LOCK, type HeldLock } from './lockFile';
import { recoverPendingRestore, type RecoveredRestore } from './pendingRecovery';
import { LIVE_CAPTURE_RESTORE } from './pendingRestore';

export type RestoreDependencies = {
    acquire: () => HeldLock;
    recover: () => RecoveredRestore | null;
    readOutput: () => string;
    log: (line: string) => void;
};

const DEFAULT_RESTORE: RestoreDependencies = {
    acquire: () => acquireLock(LIVE_CAPTURE_LOCK, 'listen:restore'),
    recover: () => recoverPendingRestore(LIVE_CAPTURE_RESTORE),
    readOutput: () => readDefaultDevice('output'),
    log: (line) => {
        console.error(line);
    },
};

function describeNothingToRestore(deps: RestoreDependencies): string {
    let current: string;
    try {
        current = deps.readOutput();
    } catch (error) {
        return `Nothing to restore: no pending-restore record. The default output could not be read (${describeError(error)}).`;
    }
    if (current === BLACKHOLE_DEVICE) {
        return `Nothing to restore: no pending-restore record, but the default output reads ${BLACKHOLE_DEVICE}. Set the real output device by hand.`;
    }
    return `Nothing to restore: no pending-restore record. The default output is "${current}".`;
}

/**
 * Settles a default output a killed or interrupted live run left held on BlackHole. Takes the
 * live-capture lock first, so it never races a running capture; a live holder refuses. Never
 * switches the input. Exit 0 when restored, already moved or nothing to restore; 2 on a
 * refusal. The lock is always released.
 */
export function runListenRestore(overrides: Partial<RestoreDependencies> = {}): 0 | 2 {
    const deps: RestoreDependencies = { ...DEFAULT_RESTORE, ...overrides };
    let lock: HeldLock;
    try {
        lock = deps.acquire();
    } catch (error) {
        deps.log(describeError(error));
        return 2;
    }
    try {
        const recovered = deps.recover();
        deps.log(recovered === null ? describeNothingToRestore(deps) : `${recovered.message}.`);
        return 0;
    } catch (error) {
        deps.log(describeError(error));
        return 2;
    } finally {
        lock.release();
    }
}
