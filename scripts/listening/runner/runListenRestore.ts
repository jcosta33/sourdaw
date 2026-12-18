import { BLACKHOLE_DEVICE, readDefaultDevice } from './audioDevices';
import { holdOnBlackHole, type DeviceRestore } from './deviceSession';
import { describeError } from './harnessError';
import { acquireLock, LIVE_CAPTURE_LOCK, type HeldLock } from './lockFile';
import { holdOutputOnRefusal, recoverPendingRestore, type RecoveredRestore } from './pendingRecovery';
import { LIVE_CAPTURE_RESTORE, readPendingRestore } from './pendingRestore';

export type RestoreDependencies = {
    acquire: () => HeldLock;
    recover: () => RecoveredRestore | null;
    readOutput: () => string;
    /** Moves the output onto BlackHole when the lock is refused, so nothing can play while the holder runs. */
    hold: () => DeviceRestore;
    /** Whether a restore is owed: the pending-restore record, read when the lock is refused. */
    readRecord: () => ReturnType<typeof readPendingRestore>;
    log: (line: string) => void;
};

const DEFAULT_RESTORE: RestoreDependencies = {
    acquire: () => acquireLock(LIVE_CAPTURE_LOCK, 'listen:restore'),
    recover: () => recoverPendingRestore(LIVE_CAPTURE_RESTORE),
    readOutput: () => readDefaultDevice('output'),
    hold: () => holdOnBlackHole(),
    readRecord: () => readPendingRestore(LIVE_CAPTURE_RESTORE),
    log: (line) => {
        console.error(line);
    },
};

/**
 * With no record the command has nothing to restore from, so a host that may still be held is a
 * failure, not a success: exit 2 when the output reads BlackHole or cannot be read.
 */
function settleWithoutRecord(deps: RestoreDependencies): 0 | 2 {
    let current: string;
    try {
        current = deps.readOutput();
    } catch (error) {
        deps.log(
            `Nothing to restore: no pending-restore record, and the default output could not be read (${describeError(error)}). Check it by hand.`
        );
        return 2;
    }
    if (current === BLACKHOLE_DEVICE) {
        deps.log(
            `No pending-restore record, but the default output reads ${BLACKHOLE_DEVICE}. Set the real output device by hand.`
        );
        return 2;
    }
    deps.log(`Nothing to restore: no pending-restore record. The default output is "${current}".`);
    return 0;
}

/**
 * A refused lock holds the output on BlackHole only while a restore is owed, that is while a
 * pending-restore record exists: an empty lock left by a killed taker, or a live run that already
 * restored and cleared its record, owes nothing, and silencing the host would leave no record of it.
 */
function holdWhileRestoreOwed(deps: RestoreDependencies): string {
    let owed: boolean;
    try {
        owed = deps.readRecord().kind !== 'none';
    } catch (error) {
        return ` The pending-restore record could not be read (${describeError(error)}), so the output was not switched.`;
    }
    if (!owed) {
        return ' No pending-restore record exists, so the output was not switched.';
    }
    return holdOutputOnRefusal(deps).note;
}

/**
 * Settles a default output a killed or interrupted live run left held on BlackHole. Takes the
 * live-capture lock first, so it never races a running capture; a live holder refuses. Never
 * switches the input. Exit 0 when restored, already moved, or nothing to restore with the
 * output on a real device; 2 on a refusal, or with no record while the output reads BlackHole
 * or cannot be read. The lock is always released.
 */
export function runListenRestore(overrides: Partial<RestoreDependencies> = {}): 0 | 2 {
    const deps: RestoreDependencies = { ...DEFAULT_RESTORE, ...overrides };
    let lock: HeldLock;
    try {
        lock = deps.acquire();
    } catch (error) {
        deps.log(`${describeError(error)}${holdWhileRestoreOwed(deps)}`);
        return 2;
    }
    try {
        const recovered = deps.recover();
        if (recovered === null) {
            return settleWithoutRecord(deps);
        }
        deps.log(`${recovered.message}.`);
        return 0;
    } catch (error) {
        deps.log(describeError(error));
        return 2;
    } finally {
        try {
            lock.release();
        } catch (error) {
            // The exit code of the restore stands; the lock is reported so it can be removed by hand.
            deps.log(`Could not release the live-capture lock ${lock.path}: ${describeError(error)}`);
        }
    }
}
