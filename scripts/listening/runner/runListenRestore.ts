import { BLACKHOLE_DEVICE, readDefaultDevice } from './audioDevices';
import { describeError } from './harnessError';
import { acquireLock, LIVE_CAPTURE_LOCK, LockRefusal, type HeldLock } from './lockFile';
import { recoverPendingRestore, type RecoveredRestore } from './pendingRecovery';
import { LIVE_CAPTURE_RESTORE, readPendingRestore, RESTORE_COMMAND } from './pendingRestore';

export type RestoreDependencies = {
    acquire: () => HeldLock;
    recover: () => RecoveredRestore | null;
    readOutput: () => string;
    /** The pending-restore record, read only to report it when the lock is refused. */
    readRecord: () => ReturnType<typeof readPendingRestore>;
    log: (line: string) => void;
};

const DEFAULT_RESTORE: RestoreDependencies = {
    acquire: () => acquireLock(LIVE_CAPTURE_LOCK, 'listen:restore'),
    recover: () => recoverPendingRestore(LIVE_CAPTURE_RESTORE),
    readOutput: () => readDefaultDevice('output'),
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
            `Nothing to restore: no pending-restore record, and the default output could not be read (${describeError(error)}). It may be audible: mute it and check it by hand.`
        );
        return 2;
    }
    if (current === BLACKHOLE_DEVICE) {
        deps.log(
            `No pending-restore record, but the default output reads ${BLACKHOLE_DEVICE}. Set the real output device by hand once no app process of an earlier run is alive.`
        );
        return 2;
    }
    deps.log(`Nothing to restore: no pending-restore record. The default output is "${current}".`);
    return 0;
}

/**
 * A refused lock may mean a live run owns the host, so the command never switches the output: any
 * switch it made between its reads and a holder's own restore would race the holder and could
 * leave the host on BlackHole after the run ended. It only reports what the record says; the next
 * step follows the refusal's kind.
 */
function describeRefusedLock(deps: RestoreDependencies, refusal: unknown): string {
    const notSwitched = 'The output was not switched.';
    let state: ReturnType<typeof readPendingRestore>;
    try {
        state = deps.readRecord();
    } catch (error) {
        return ` The pending-restore record could not be read (${describeError(error)}). ${notSwitched}`;
    }
    if (state.kind === 'none') {
        return ` No pending-restore record exists. ${notSwitched}`;
    }
    if (state.kind === 'unreadable') {
        return ` A pending-restore record exists but is not valid. ${notSwitched}`;
    }
    let nextStep = `Follow the lock error above, then rerun \`${RESTORE_COMMAND}\`.`;
    if (refusal instanceof LockRefusal && refusal.kind === 'live') {
        nextStep = `Rerun \`${RESTORE_COMMAND}\` once no listening run holds the lock.`;
    }
    return ` ${notSwitched} The pending-restore record says the output restores to "${state.pending.restoreTo}". ${nextStep}`;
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
        deps.log(`${describeError(error)}${describeRefusedLock(deps, error)}`);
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
