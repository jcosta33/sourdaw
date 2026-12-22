import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { isRecord } from '../dsp';

import { BLACKHOLE_DEVICE } from './audioDevices';
import { describeError } from './harnessError';
import { refuseUnderTest } from './hostInterlock';
import { LIVE_CAPTURE_LOCK } from './lockFile';

/**
 * What a run must undo, written before it moves the default output to BlackHole and cleared
 * only after a restore that read back ok, or when recovery finds the output already moved.
 * A SIGKILL from the resource guard can cut the cleanup off and leave the output held on
 * BlackHole, silent, with this file as the report (#8651); the next run restores it only after
 * proving the old app tree gone.
 */
export const LIVE_CAPTURE_RESTORE = join(dirname(LIVE_CAPTURE_LOCK), '.live-capture.restore.json');

/** The command that settles a held output once the old app's processes are gone. */
export const RESTORE_COMMAND = 'pnpm listen:restore';

/** The one next step after an output left held, or not confirmed held, on BlackHole. */
export const HELD_OUTPUT_ADVICE = `Once no app process of that run is alive, run \`${RESTORE_COMMAND}\`; if it refuses, follow its message.`;

export type PendingRestore = {
    runnerPid: number;
    startedAt: string;
    scenario: string;
    runDir: string;
    /** The default output the run found, which the restore puts back. */
    restoreTo: string;
    /** The default input the run found. The runner never switches the input; recovery only compares it. */
    inputAtStart: string;
    /** The lane's `electron/out/main.js`: any process whose command line holds it belongs to the app. */
    appMarker: string;
    /** Null until the launch's pid is learned. */
    appPid: number | null;
    /** The processes the latest saved unconfirmed stop could not confirm gone; absent when none was saved. */
    survivors?: SavedSurvivor[];
};

/** A process by pid and start time; no start when the listing never said. */
export type SavedSurvivor = { pid: number; start?: string };

export type PendingRestoreState =
    { kind: 'none' } | { kind: 'pending'; pending: PendingRestore } | { kind: 'unreadable'; text: string };

function isPendingRestore(value: unknown): value is PendingRestore {
    if (!isRecord(value)) {
        return false;
    }
    const positive = (candidate: unknown): boolean =>
        typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0;
    const survivor = (candidate: unknown): boolean =>
        isRecord(candidate) &&
        positive(candidate.pid) &&
        (candidate.start === undefined || typeof candidate.start === 'string');
    return (
        positive(value.runnerPid) &&
        typeof value.startedAt === 'string' &&
        typeof value.scenario === 'string' &&
        typeof value.runDir === 'string' &&
        typeof value.restoreTo === 'string' &&
        value.restoreTo !== '' &&
        // BlackHole is never a restore target: restoring to it would keep the host silent for good.
        value.restoreTo !== BLACKHOLE_DEVICE &&
        typeof value.inputAtStart === 'string' &&
        typeof value.appMarker === 'string' &&
        value.appMarker !== '' &&
        (value.appPid === null || positive(value.appPid)) &&
        (value.survivors === undefined || (Array.isArray(value.survivors) && value.survivors.every(survivor)))
    );
}

function guardRealPath(path: string, action: string): void {
    if (path === LIVE_CAPTURE_RESTORE) {
        refuseUnderTest(action);
    }
}

/** Atomic: a temp file beside the target, then a rename, so a kill never leaves half a record. */
export function writePendingRestore(path: string, pending: PendingRestore): void {
    guardRealPath(path, 'Writing the pending-restore record');
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.tmp`;
    try {
        writeFileSync(temporary, `${JSON.stringify(pending)}\n`);
        renameSync(temporary, path);
    } catch (error) {
        rmSync(temporary, { force: true });
        throw error;
    }
}

export function readPendingRestore(path: string): PendingRestoreState {
    guardRealPath(path, 'Reading the pending-restore record');
    let text: string;
    try {
        text = readFileSync(path, 'utf8');
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return { kind: 'none' };
        }
        throw error;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { kind: 'unreadable', text };
    }
    return isPendingRestore(parsed) ? { kind: 'pending', pending: parsed } : { kind: 'unreadable', text };
}

export function clearPendingRestore(path: string): void {
    guardRealPath(path, 'Clearing the pending-restore record');
    rmSync(path, { force: true });
}

/** Who wrote a record: a run's pid and start time. Two runs never share both. */
export type RecordOwner = { runnerPid: number; startedAt: string };

export function isSameOwner(left: RecordOwner, right: RecordOwner): boolean {
    return left.runnerPid === right.runnerPid && left.startedAt === right.startedAt;
}

export type OwnedClear = 'cleared' | 'absent' | 'foreign' | 'unreadable';

/**
 * Compare-then-clear: re-reads the record and deletes it only when it still names `expected`.
 * A record another run wrote, an invalid one and a missing one are left alone and reported.
 * The path is shared, so this is the only clear a run or a recovery may make.
 */
export function clearPendingRestoreIfOwned(path: string, expected: RecordOwner): OwnedClear {
    const state = readPendingRestore(path);
    if (state.kind === 'none') {
        return 'absent';
    }
    if (state.kind === 'unreadable') {
        return 'unreadable';
    }
    if (!isSameOwner(state.pending, expected)) {
        return 'foreign';
    }
    clearPendingRestore(path);
    return 'cleared';
}

/**
 * Clears the record for a restore that read back ok; any other settlement keeps it. It deletes
 * only the record this run wrote (`owner`), and logs when the file is another run's. Never throws.
 */
export function clearAfterRestore(
    path: string,
    settlement: { held: boolean; restore: { ok: boolean } },
    log: (line: string) => void,
    owner: RecordOwner
): string | null {
    if (settlement.held || !settlement.restore.ok) {
        return null;
    }
    try {
        const cleared = clearPendingRestoreIfOwned(path, owner);
        if (cleared === 'foreign' || cleared === 'unreadable') {
            log(
                `Left the pending-restore record ${path} in place: it is ${cleared === 'foreign' ? "another run's" : 'not a valid record'}, not this run's.`
            );
        }
        return null;
    } catch (error) {
        const message = `Could not clear the pending-restore record ${path}: ${describeError(error)}`;
        log(message);
        return message;
    }
}
