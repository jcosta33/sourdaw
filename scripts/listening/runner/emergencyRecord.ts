import { describeError } from './harnessError';
import { clearAfterRestore, type RecordOwner } from './pendingRestore';
import { writeRunRecord, type RunRecord } from './runRecord';

import type { EmergencyOutcome } from './deviceSession';

/**
 * Synchronous, so it can run in the emergency path before `process.exit`: writes the
 * outcome of the interrupted run into the run record and clears the pending-restore record when
 * the restore read back ok. A held output keeps the record. Never throws.
 */
export function recordEmergency(
    record: RunRecord,
    runDir: string,
    pendingPath: string,
    owner: RecordOwner,
    outcome: EmergencyOutcome,
    log: (line: string) => void
): void {
    record.appTree = outcome.tree;
    record.deviceRestore = outcome.settled.restore;
    record.outputHeld = outcome.settled.held;
    record.failure ??= `interrupted (${outcome.reason}) before the run finished`;
    record.exitCode = 2;
    record.finishedAt = new Date().toISOString();
    const clearFailure = clearAfterRestore(pendingPath, outcome.settled, log, owner);
    if (clearFailure !== null) {
        record.failure = `${record.failure}; ${clearFailure}`;
    }
    try {
        writeRunRecord(runDir, record);
    } catch (error) {
        log(`Could not write run.json in ${runDir}: ${describeError(error)}`);
    }
}
