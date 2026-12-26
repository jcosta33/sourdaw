import { BLACKHOLE_DEVICE, snapshotDevices, type DeviceSnapshot } from './audioDevices';
import { RecoveryRefusal } from './harnessError';
import { recoverPendingRestore } from './pendingRecovery';
import { LIVE_CAPTURE_RESTORE, RESTORE_COMMAND } from './pendingRestore';

import type { RunRecord } from './runRecord';

export type PreparationDependencies = {
    /** The pending-restore record recovery reads: the path the run writes to, so both agree. */
    restorePath: string;
    recover: (restorePath: string) => RunRecord['recoveredRestore'];
    snapshot: () => DeviceSnapshot;
    log: (line: string) => void;
};

const DEFAULT_PREPARATION: PreparationDependencies = {
    restorePath: LIVE_CAPTURE_RESTORE,
    recover: (restorePath) => recoverPendingRestore(restorePath),
    snapshot: snapshotDevices,
    log: (line) => {
        console.error(line);
    },
};

/**
 * Runs with the lock held. Recovery comes first and the snapshot after it: a killed run
 * leaves the output on BlackHole, and a snapshot taken before the recovery would take
 * BlackHole as this run's restore target. A refusal throws, so no snapshot is taken and the
 * output stays untouched. An output still on BlackHole after recovery (no record: a deleted
 * one, a manual switch, a run from before the record existed) is refused too, because the
 * run would "restore" to BlackHole and lose the real device. Only the output counts; an
 * input on BlackHole is normal.
 */
export function prepareHost(record: RunRecord, overrides: Partial<PreparationDependencies> = {}): DeviceSnapshot {
    const deps: PreparationDependencies = { ...DEFAULT_PREPARATION, ...overrides };
    record.recoveredRestore = deps.recover(deps.restorePath);
    if (record.recoveredRestore !== null) {
        deps.log(`Previous run's pending restore: ${record.recoveredRestore.message}.`);
    }
    const snapshot = deps.snapshot();
    record.devices.before = snapshot;
    if (snapshot.output === BLACKHOLE_DEVICE) {
        // The output reads BlackHole, so it is held already: later scenarios of the same run must not start.
        throw new RecoveryRefusal(
            `The default output is already ${BLACKHOLE_DEVICE} and no pending-restore record says what to restore. Set the real output device by hand once no app process of an earlier run is alive (\`${RESTORE_COMMAND}\` has nothing to restore), then run again.`,
            true,
            true
        );
    }
    return snapshot;
}
