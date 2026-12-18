import { spawnSync } from 'node:child_process';

import { assertListsThisProcess, escapeRegExp, listProcesses, type ListSpawn, type ProcessRow } from './appProcessTree';
import { BLACKHOLE_DEVICE, readDefaultDevice, type DeviceSnapshot } from './audioDevices';
import { holdOnBlackHole, restoreOutput, type DeviceRestore } from './deviceSession';
import { describeError, HarnessError } from './harnessError';
import { isProcessAlive } from './lockFile';
import { clearPendingRestore, readPendingRestore, RESTORE_COMMAND, type PendingRestore } from './pendingRestore';

/** What the start of a run did about the record a killed run left behind. */
export type RecoveredRestore = {
    action: 'restored' | 'already-moved';
    restoreTo: string;
    /** The default output found when recovery began. */
    foundOutput: string;
    fromRunnerPid: number;
    fromScenario: string;
    fromRunDir: string;
    /** The default input the killed run found. Recovery never switches the input. */
    inputAtStart: string;
    /** The default input now; null when it could not be read. */
    currentInput: string | null;
    message: string;
};

export type RecoveryDependencies = {
    isAlive: (pid: number) => boolean;
    list: () => ProcessRow[];
    /** Pids whose command line contains the marker; throws when the search itself failed. */
    findByMarker: (marker: string) => number[];
    readOutput: () => string;
    /** Read only: the runner never changes the input, so recovery reports it and leaves it. */
    readInput: () => string;
    restore: (snapshot: DeviceSnapshot) => DeviceRestore;
    /** Moves the output onto BlackHole when a refusal finds it elsewhere while the old app may live. */
    hold: () => DeviceRestore;
};

/** `pgrep -f`: exit 1 means no match; anything else that is not a listing means the search failed. */
export function findByMarker(marker: string, spawn: ListSpawn = spawnSync): number[] {
    const result = spawn('pgrep', ['-f', escapeRegExp(marker)], { encoding: 'utf8', timeout: 2000 });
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
    findByMarker: (marker) => findByMarker(marker),
    readOutput: () => readDefaultDevice('output'),
    readInput: () => readDefaultDevice('input'),
    // Only the output is switched; `restoreOutput` never touches the snapshot's input.
    restore: (snapshot) => restoreOutput(snapshot),
    hold: () => holdOnBlackHole(),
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

/** A pid in a record can have been reused by an unrelated process since the run died. */
const PID_REUSE_NOTE =
    'A listed pid may be an unrelated process that reused it: check each with `ps -p <pid> -o command` before killing anything.';

function refuse(pending: PendingRestore, reason: string): never {
    throw new HarnessError(
        `A previous live run (pid ${String(pending.runnerPid)}, scenario "${pending.scenario}", ${pending.runDir}) left the default output on ${BLACKHOLE_DEVICE}; ${reason} The output stays held on ${BLACKHOLE_DEVICE} and the record stays. Once that is fixed run \`${RESTORE_COMMAND}\`, or reset the output to "${pending.restoreTo}" by hand and delete the pending-restore record.`
    );
}

/**
 * What a refusal does about the output when the old runner or its app may still be alive: sound
 * could follow the output, so one found on a real device goes to BlackHole. Says what happened.
 */
function holdOutputNote(deps: RecoveryDependencies): string {
    let found: string;
    try {
        found = deps.readOutput();
    } catch (error) {
        return ` The default output could not be read (${describeError(error)}), so it was left as it is.`;
    }
    if (found === BLACKHOLE_DEVICE) {
        return '';
    }
    const held = deps.hold();
    if (held.ok) {
        return ` The default output read "${found}"; it was switched to ${BLACKHOLE_DEVICE} so nothing can play out loud.`;
    }
    return ` The default output reads "${found}" and switching it to ${BLACKHOLE_DEVICE} failed (read back "${String(held.readBack)}", ${held.error ?? 'mismatch'}): mute or move it by hand.`;
}

function refuseWhileAlive(pending: PendingRestore, reason: string, deps: RecoveryDependencies): never {
    return refuse(pending, `${reason}${holdOutputNote(deps)}`);
}

function confirmAppGone(pending: PendingRestore, deps: RecoveryDependencies): void {
    let survivors: number[];
    try {
        const rows = deps.list();
        assertListsThisProcess(rows);
        survivors = survivingMembers(rows, pending.appPid, deps.findByMarker(pending.appMarker));
    } catch (error) {
        refuseWhileAlive(
            pending,
            `its app processes cannot be proved gone (${describeError(error)}), so the output is not restored.`,
            deps
        );
    }
    if (survivors.length > 0) {
        refuseWhileAlive(
            pending,
            `its app processes are still alive (${survivors.join(', ')}), so the output is not restored. ${PID_REUSE_NOTE} Kill them first.`,
            deps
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
        refuseWhileAlive(
            pending,
            `that run is still alive (pid ${String(pending.runnerPid)}). ${PID_REUSE_NOTE}`,
            deps
        );
    }
    confirmAppGone(pending, deps);
    let found: string;
    try {
        found = deps.readOutput();
    } catch (error) {
        return refuse(pending, `the current default output cannot be read (${describeError(error)}).`);
    }
    const input = readInputReport(pending, deps);
    const base = {
        restoreTo: pending.restoreTo,
        foundOutput: found,
        fromRunnerPid: pending.runnerPid,
        fromScenario: pending.scenario,
        fromRunDir: pending.runDir,
        inputAtStart: pending.inputAtStart,
        currentInput: input.current,
    };
    if (found !== BLACKHOLE_DEVICE) {
        clearPendingRestore(path);
        return {
            ...base,
            action: 'already-moved',
            message: `default output already "${found}"; stale record cleared${input.note}`,
        };
    }
    const restored = deps.restore({ output: pending.restoreTo, input: pending.inputAtStart });
    if (!restored.ok) {
        refuse(
            pending,
            `restoring it failed (read back "${String(restored.readBack)}", ${restored.error ?? 'mismatch'}); the recorded device may no longer exist.`
        );
    }
    clearPendingRestore(path);
    return {
        ...base,
        action: 'restored',
        message: `default output restored to "${pending.restoreTo}"${input.note}`,
    };
}

/** Reads the input to report it; a mismatch is noted, never repaired, because the user may have changed it since. */
function readInputReport(
    pending: PendingRestore,
    deps: RecoveryDependencies
): { current: string | null; note: string } {
    let current: string;
    try {
        current = deps.readInput();
    } catch (error) {
        return { current: null, note: `; the default input could not be read (${describeError(error)})` };
    }
    if (current === pending.inputAtStart) {
        return { current, note: `; default input is "${current}", as at the start` };
    }
    return {
        current,
        note: `; default input is "${current}", not "${pending.inputAtStart}" as at the start, and was left alone`,
    };
}
