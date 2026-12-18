import { spawnSync } from 'node:child_process';

import { escapeRegExp, listProcesses, type ProcessRow } from './appProcessTree';
import { BLACKHOLE_DEVICE, readDefaultDevice, type DeviceSnapshot } from './audioDevices';
import { restoreOutput, type DeviceRestore } from './deviceSession';
import { describeError, HarnessError } from './harnessError';
import { isProcessAlive } from './lockFile';
import { clearPendingRestore, readPendingRestore, type PendingRestore } from './pendingRestore';

/** What the start of a run did about the record a killed run left behind. */
export type RecoveredRestore = {
    action: 'restored' | 'already-moved';
    restoreTo: string;
    /** The default output found when recovery began. */
    foundOutput: string;
    fromRunnerPid: number;
    fromScenario: string;
    fromRunDir: string;
    message: string;
};

export type RecoveryDependencies = {
    isAlive: (pid: number) => boolean;
    list: () => ProcessRow[];
    /** Pids whose command line contains the marker; throws when the search itself failed. */
    findByMarker: (marker: string) => number[];
    readOutput: () => string;
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
};

/** `pgrep -f`: exit 1 means no match; anything else that is not a listing means the search failed. */
export function findByMarker(marker: string): number[] {
    const result = spawnSync('pgrep', ['-f', escapeRegExp(marker)], { encoding: 'utf8', timeout: 2000 });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status === 1) {
        return [];
    }
    if (result.status !== 0) {
        throw new Error(`pgrep exited ${String(result.status)}`);
    }
    return result.stdout
        .split('\n')
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
}

const DEFAULT_RECOVERY: RecoveryDependencies = {
    isAlive: isProcessAlive,
    list: () => listProcesses(),
    findByMarker,
    readOutput: () => readDefaultDevice('output'),
    // The snapshot's input is irrelevant to a restore; only the output is switched.
    restore: (snapshot) => restoreOutput(snapshot),
};

/**
 * Pure: the pids that keep the old app tree from counting as gone. A process counts when it
 * is not a zombie and is the recorded app pid, a member of its process group, or matches the
 * marker. A marker match that `ps` no longer lists is kept: it may have just been spawned.
 */
export function survivingMembers(
    rows: readonly ProcessRow[],
    appPid: number | null,
    markerPids: readonly number[]
): number[] {
    const zombies = new Set(rows.filter((row) => row.zombie).map((row) => row.pid));
    const survivors = new Set<number>();
    for (const row of rows) {
        if (!row.zombie && appPid !== null && (row.pid === appPid || row.pgid === appPid)) {
            survivors.add(row.pid);
        }
    }
    for (const pid of markerPids) {
        if (!zombies.has(pid)) {
            survivors.add(pid);
        }
    }
    return [...survivors].sort((left, right) => left - right);
}

function refuse(pending: PendingRestore, reason: string): never {
    throw new HarnessError(
        `A previous live run (pid ${String(pending.runnerPid)}, scenario "${pending.scenario}", ${pending.runDir}) left the default output on ${BLACKHOLE_DEVICE}; ${reason} The output and the record stay as they are. Reset the output to "${pending.restoreTo}" by hand, then delete the pending-restore record.`
    );
}

function confirmAppGone(pending: PendingRestore, deps: RecoveryDependencies): void {
    let survivors: number[];
    try {
        survivors = survivingMembers(deps.list(), pending.appPid, deps.findByMarker(pending.appMarker));
    } catch (error) {
        refuse(
            pending,
            `its app processes cannot be proved gone (${describeError(error)}), so the output is not restored.`
        );
    }
    if (survivors.length > 0) {
        refuse(
            pending,
            `its app processes are still alive (${survivors.join(', ')}), so the output is not restored. Kill them first.`
        );
    }
}

/**
 * Runs after the live-capture lock is held and before the device snapshot, so the snapshot
 * never reads BlackHole as its restore target. Restores only when the old runner is dead and
 * its whole app tree is confirmed gone: while any of it may live, sound could follow the
 * output, and silence beats sound. Returns null when no run left a record; throws
 * `HarnessError` for every refusal, leaving the output and the record alone.
 */
export function recoverPendingRestore(
    path: string,
    overrides: Partial<RecoveryDependencies> = {}
): RecoveredRestore | null {
    const deps: RecoveryDependencies = { ...DEFAULT_RECOVERY, ...overrides };
    const state = readPendingRestore(path);
    if (state.kind === 'none') {
        return null;
    }
    if (state.kind === 'unreadable') {
        throw new HarnessError(
            `${path} exists but is not a valid pending-restore record. Reset the default output to the real device by hand, then remove the record.`
        );
    }
    const { pending } = state;
    // This process is running now, so a record naming its pid is from a dead run whose pid was reused.
    if (pending.runnerPid !== process.pid && deps.isAlive(pending.runnerPid)) {
        refuse(pending, 'that run is still alive.');
    }
    confirmAppGone(pending, deps);
    let found: string;
    try {
        found = deps.readOutput();
    } catch (error) {
        return refuse(pending, `the current default output cannot be read (${describeError(error)}).`);
    }
    const base = {
        restoreTo: pending.restoreTo,
        foundOutput: found,
        fromRunnerPid: pending.runnerPid,
        fromScenario: pending.scenario,
        fromRunDir: pending.runDir,
    };
    if (found !== BLACKHOLE_DEVICE) {
        clearPendingRestore(path);
        return { ...base, action: 'already-moved', message: `default output already "${found}"; stale record cleared` };
    }
    const restored = deps.restore({ output: pending.restoreTo, input: '' });
    if (!restored.ok) {
        refuse(
            pending,
            `restoring it failed (read back "${String(restored.readBack)}", ${restored.error ?? 'mismatch'}).`
        );
    }
    clearPendingRestore(path);
    return { ...base, action: 'restored', message: `default output restored to "${pending.restoreTo}"` };
}
