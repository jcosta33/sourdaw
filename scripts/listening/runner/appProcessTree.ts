import { spawnSync } from 'node:child_process';

import { describeError } from './harnessError';

/** How long a stop waits for every member of the app's tree to exit before it gives up. */
export const TREE_STOP_TIMEOUT_MS = 3000;
const POLL_MS = 25;

export type ProcessRow = { pid: number; ppid: number; pgid: number; zombie: boolean };

/**
 * The result of stopping the launched app and everything it started. Only `confirmed`
 * permits putting the default output back on a real device: a member still alive (a
 * renderer, the audio service, a native host) follows the default output and could play.
 */
export type TreeStop = {
    root: number;
    members: number[];
    survivors: number[];
    confirmed: boolean;
    error: string | null;
};

export type TreeDependencies = {
    list: () => ProcessRow[];
    /** SIGKILLs one pid, or the whole process group led by it; throws when nothing matched. */
    signal: (pid: number, group: boolean) => void;
    sleep: (ms: number) => void;
    now: () => number;
};

function parseRows(text: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of text.split('\n')) {
        const [pid, ppid, pgid, stat] = line.trim().split(/\s+/u);
        if (pid === undefined || ppid === undefined || pgid === undefined || stat === undefined) {
            continue;
        }
        rows.push({
            pid: Number.parseInt(pid, 10),
            ppid: Number.parseInt(ppid, 10),
            pgid: Number.parseInt(pgid, 10),
            zombie: stat.startsWith('Z'),
        });
    }
    return rows;
}

function listProcesses(): ProcessRow[] {
    const result = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat='], { encoding: 'utf8', timeout: 2000 });
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(`ps failed: ${result.error?.message ?? `exit ${String(result.status)}`}`);
    }
    return parseRows(result.stdout);
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

const DEFAULT_DEPENDENCIES: TreeDependencies = {
    list: listProcesses,
    signal: (pid, group) => {
        process.kill(group ? -pid : pid, 'SIGKILL');
    },
    // The trip and emergency paths are synchronous, so the wait blocks instead of yielding.
    sleep: (ms) => {
        Atomics.wait(SLEEP_CELL, 0, 0, ms);
    },
    now: () => Date.now(),
};

/**
 * Members of the app's tree: Playwright launches Electron as a process-group leader, so
 * every helper shares its group id, and descendants are added by parent id in case one
 * left the group. Orphans keep their group id after the leader dies.
 */
export function treeMembers(rows: readonly ProcessRow[], root: number, known: ReadonlySet<number>): Set<number> {
    const members = new Set<number>([root, ...known]);
    for (const row of rows) {
        if (row.pgid === root) {
            members.add(row.pid);
        }
    }
    let grew = true;
    while (grew) {
        grew = false;
        for (const row of rows) {
            if (!members.has(row.pid) && members.has(row.ppid) && row.ppid > 1) {
                members.add(row.pid);
                grew = true;
            }
        }
    }
    return members;
}

/** A pid counts as alive while `ps` lists it as anything but a zombie (an exited child not yet reaped). */
function liveMembers(rows: readonly ProcessRow[], members: ReadonlySet<number>): number[] {
    return rows.filter((row) => members.has(row.pid) && !row.zombie).map((row) => row.pid);
}

function isNoSuchProcess(error: unknown): boolean {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH';
}

/**
 * Returns null when the signal was sent or nothing matched (ESRCH: already gone, which the
 * next listing confirms); any other failure, such as EPERM, is returned for the record.
 */
function trySignal(dependencies: TreeDependencies, pid: number, group: boolean): string | null {
    try {
        dependencies.signal(pid, group);
        return null;
    } catch (error) {
        return isNoSuchProcess(error)
            ? null
            : `SIGKILL ${group ? 'group ' : ''}${String(pid)}: ${describeError(error)}`;
    }
}

/**
 * SIGKILLs the app's whole tree and waits, bounded, until `ps` shows none of it alive.
 * Lists first so helpers outside the group are known before the leader dies, then kills
 * the group and each member, re-killing anything still listed on every poll. Never throws.
 */
export function stopAppTree(
    root: number,
    dependencies: TreeDependencies = DEFAULT_DEPENDENCIES,
    timeoutMs: number = TREE_STOP_TIMEOUT_MS
): TreeStop {
    const known = new Set<number>([root]);
    const deadline = dependencies.now() + timeoutMs;
    let first = true;
    let signalError: string | null = null;
    for (;;) {
        let rows: ProcessRow[];
        try {
            rows = dependencies.list();
        } catch (error) {
            return { root, members: [...known], survivors: [...known], confirmed: false, error: describeError(error) };
        }
        for (const pid of treeMembers(rows, root, known)) {
            known.add(pid);
        }
        const alive = liveMembers(rows, known);
        if (alive.length === 0 && !first) {
            return { root, members: [...known], survivors: [], confirmed: true, error: null };
        }
        if (first) {
            signalError = trySignal(dependencies, root, true) ?? signalError;
            first = false;
        }
        for (const pid of alive) {
            signalError = trySignal(dependencies, pid, false) ?? signalError;
        }
        if (dependencies.now() >= deadline) {
            const confirmed = alive.length === 0;
            return { root, members: [...known], survivors: alive, confirmed, error: confirmed ? null : signalError };
        }
        dependencies.sleep(POLL_MS);
    }
}
