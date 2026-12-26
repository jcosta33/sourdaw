import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';

import { describeError, HarnessError } from './harnessError';
import { descendsFrom, underTest } from './hostInterlock';

/** How long a stop waits for every member of the app's tree to exit before it gives up. */
export const TREE_STOP_TIMEOUT_MS = 3000;
const POLL_MS = 25;
const execFileAsync = promisify(execFile);

export type ProcessRow = {
    pid: number;
    ppid: number;
    pgid: number;
    zombie: boolean;
    /** The process start time as `ps` prints it; absent when the listing did not say. */
    start?: string;
};

/** Every process any stop of a run has seen: pid to start time, which tells a reused pid apart. */
export type KnownProcesses = Map<number, string | undefined>;

/**
 * The result of stopping the launched app and everything it started. Only `confirmed`
 * permits putting the default output back on a real device: a member still alive (a
 * renderer, the audio service, a native host) follows the default output and could play.
 */
export type TreeStop = {
    /** Null when a launch began but the app's pid was never learned. */
    root: number | null;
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
        const [pid, ppid, pgid, stat, ...startTokens] = line.trim().split(/\s+/u);
        if (pid === undefined || ppid === undefined || pgid === undefined || stat === undefined) {
            continue;
        }
        const row: ProcessRow = {
            pid: Number.parseInt(pid, 10),
            ppid: Number.parseInt(ppid, 10),
            pgid: Number.parseInt(pgid, 10),
            zombie: stat.startsWith('Z'),
        };
        const start = startTokens.join(' ');
        if (start !== '') {
            row.start = start;
        }
        rows.push(row);
    }
    return rows;
}

export const PS_TIMEOUT_MS = 2000;

/**
 * This process is running, so a listing without it is truncated or wrong and proves nothing,
 * least of all that another process is gone. Throws, so callers treat it as a list failure.
 */
export function assertListsThisProcess(rows: readonly ProcessRow[]): void {
    if (!rows.some((row) => row.pid === process.pid)) {
        throw new Error('the process listing does not contain this process');
    }
}

/** The part of `spawnSync` the listing reads; a double in specs. */
export type ListSpawn = (
    command: string,
    args: string[],
    options: { encoding: 'utf8'; timeout: number; env?: NodeJS.ProcessEnv }
) => { error?: Error; status: number | null; stdout: string };

export function listProcesses(timeoutMs: number = PS_TIMEOUT_MS, spawn: ListSpawn = spawnSync): ProcessRow[] {
    // `lstart` stays last: it holds spaces, so `parseRows` takes the rest of the line for it.
    const result = spawn('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], {
        encoding: 'utf8',
        timeout: timeoutMs,
        // Start times are compared between commands, so `lstart` must not follow the caller's locale or zone.
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
    });
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(`ps failed: ${result.error?.message ?? `exit ${String(result.status)}`}`);
    }
    return parseRows(result.stdout);
}

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/**
 * Under Vitest the real signal only reaches a process the test itself started (its parent
 * chain reaches the test process). A pid that is not listed is reported as already gone.
 */
export function assertSignalAllowed(pid: number, list: () => ProcessRow[] = () => listProcesses()): void {
    if (!underTest()) {
        return;
    }
    const rows = list();
    if (!rows.some((row) => row.pid === pid)) {
        throw Object.assign(new Error(`pid ${String(pid)} is not listed`), { code: 'ESRCH' });
    }
    if (!descendsFrom(rows, pid, process.pid)) {
        throw new HarnessError(
            `Signalling pid ${String(pid)}, which this test did not start, is refused under Vitest; inject a test double.`
        );
    }
}

/** The real dependencies, with the process listing bound to `psTimeoutMs` (and, in specs, a spawn double). */
export function treeDependencies(psTimeoutMs: number = PS_TIMEOUT_MS, spawn: ListSpawn = spawnSync): TreeDependencies {
    const list = (): ProcessRow[] => listProcesses(psTimeoutMs, spawn);
    return {
        ...DEFAULT_DEPENDENCIES,
        list,
        // Under Vitest the guard lists processes too, so it takes the same capped, injectable listing.
        signal: (pid, group) => {
            assertSignalAllowed(pid, list);
            process.kill(group ? -pid : pid, 'SIGKILL');
        },
    };
}

const DEFAULT_DEPENDENCIES: TreeDependencies = {
    list: () => listProcesses(),
    signal: (pid, group) => {
        assertSignalAllowed(pid);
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
 * left the group. Orphans keep their group id after the leader dies. `group` is null when
 * the group of that id is no longer the app's.
 */
export function treeMembers(rows: readonly ProcessRow[], group: number | null, seeds: Iterable<number>): Set<number> {
    const members = new Set<number>(seeds);
    for (const row of rows) {
        if (row.pgid === group) {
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

/** A reused pid has two known, different start times. An unknown one never counts: silence beats sound. */
export function isAnotherProcess(knownStart: string | undefined, listedStart: string | undefined): boolean {
    return knownStart !== undefined && listedStart !== undefined && knownStart !== listedStart;
}

/**
 * Updates `known` from one listing and returns the members still alive. A reused pid is forgotten; the root's
 * entry is kept, so while its new holder is listed outside the tree, that process and its group are left alone.
 */
function observeTree(
    rows: readonly ProcessRow[],
    root: number,
    known: KnownProcesses
): { alive: number[]; rootReused: boolean } {
    const reused = rows.filter((row) => isAnotherProcess(known.get(row.pid), row.start));
    const rootReused = reused.some((row) => row.pid === root);
    for (const row of reused) {
        if (row.pid !== root) {
            known.delete(row.pid);
        }
    }
    const seeds = new Set(known.keys());
    if (rootReused) {
        seeds.delete(root);
    }
    const members = treeMembers(rows, rootReused ? null : root, seeds);
    for (const row of rows) {
        // A listed start replaces the old one (a member may now hold the root's pid); a missing one never does.
        if (members.has(row.pid) && (row.start !== undefined || !known.has(row.pid))) {
            known.set(row.pid, row.start);
        }
    }
    return { alive: liveMembers(rows, members), rootReused };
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

export type LaunchState = {
    appPid: number | null;
    launchStarted: boolean;
    /** Shared by every stop of the run, so one cannot confirm past what an earlier one saw. */
    known: KnownProcesses;
};

/**
 * The stop every end-of-run and emergency path settles the output on: the stop of the known
 * tree; an unconfirmed stop when a launch began but its pid was never learned (the spawned
 * group cannot be found, so it cannot be proved gone); or null when nothing was launched.
 */
export function stopLaunchedApp(
    state: LaunchState,
    stop: (root: number, known: KnownProcesses) => TreeStop = (root, known) =>
        stopAppTree(root, undefined, undefined, known)
): TreeStop | null {
    if (state.appPid !== null) {
        return stop(state.appPid, state.known);
    }
    if (!state.launchStarted) {
        return null;
    }
    return {
        root: null,
        members: [],
        survivors: [],
        confirmed: false,
        error: 'a launch was started but the app pid was never learned, so its processes cannot be proved gone',
    };
}

export function escapeRegExp(text: string): string {
    return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/**
 * The pid of a child of this process whose command line contains `marker` (the lane's
 * `electron/out/main.js`), or null. Lets the runner learn Electron's pid as soon as it is
 * spawned, before Playwright's launch resolves. Restricted to direct children, so another
 * lane's Electron is never matched.
 */
export function findSpawnedChild(marker: string, parent: number = process.pid): number | null {
    const result = spawnSync('pgrep', ['-P', String(parent), '-f', escapeRegExp(marker)], {
        encoding: 'utf8',
        timeout: 2000,
    });
    if (result.error !== undefined || result.status !== 0) {
        return null;
    }
    const pid = Number.parseInt(result.stdout.trim().split('\n')[0] ?? '', 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** `findSpawnedChild` without blocking the event loop; any pgrep failure reads as not found. */
export async function findSpawnedChildAsync(marker: string, parent: number = process.pid): Promise<number | null> {
    try {
        const { stdout } = await execFileAsync('pgrep', ['-P', String(parent), '-f', escapeRegExp(marker)], {
            encoding: 'utf8',
            timeout: 2000,
        });
        const pid = Number.parseInt(stdout.trim().split('\n')[0] ?? '', 10);
        return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
        // pgrep exits 1 when nothing matches.
        return null;
    }
}

export const SPAWN_POLL_MS = 100;

/**
 * Polls for the spawned child while a launch is pending and reports its pid once. The find
 * is asynchronous and never overlaps the previous one: a blocking pgrep stalled the runner's
 * event loop during Playwright's launch handshake. A find that settles after the stop is
 * dropped; `launchApp` takes one last synchronous look when the launch fails. Returns the
 * function that stops polling. A stop before any find leaves the pid unknown, which
 * `stopLaunchedApp` treats as unconfirmed.
 */
export function watchForSpawn(
    marker: string,
    onFound: (pid: number) => void,
    find: (marker: string) => Promise<number | null> = findSpawnedChildAsync,
    intervalMs: number = SPAWN_POLL_MS
): () => void {
    const state = { finding: false, done: false };
    const finish = (): void => {
        state.done = true;
        clearInterval(timer);
    };
    const settle = (pid: number | null): void => {
        state.finding = false;
        if (state.done || pid === null) {
            return;
        }
        finish();
        onFound(pid);
    };
    const timer = setInterval(() => {
        if (state.done || state.finding) {
            return;
        }
        state.finding = true;
        find(marker).then(settle, () => {
            settle(null);
        });
    }, intervalMs);
    return finish;
}

/**
 * SIGKILLs the app's whole tree and waits, bounded, until `ps` shows none of it alive.
 * Lists before killing, so when the leader is still alive (a trip, an interrupt) helpers
 * outside the group are found through it; after a normal quit the leader is already gone,
 * and a helper that left the group is reachable only if `known` holds it from an earlier stop.
 * Then kills the group and each member, re-killing anything still listed on every poll.
 * `known` is updated in place, so what was seen survives an unconfirmed stop. Never throws.
 */
export function stopAppTree(
    root: number,
    dependencies: TreeDependencies = DEFAULT_DEPENDENCIES,
    timeoutMs: number = TREE_STOP_TIMEOUT_MS,
    known: KnownProcesses = new Map()
): TreeStop {
    if (!known.has(root)) {
        known.set(root, undefined);
    }
    const deadline = dependencies.now() + timeoutMs;
    let first = true;
    let signalError: string | null = null;
    for (;;) {
        let rows: ProcessRow[];
        try {
            rows = dependencies.list();
            assertListsThisProcess(rows);
        } catch (error) {
            const members = [...known.keys()];
            return { root, members, survivors: members, confirmed: false, error: describeError(error) };
        }
        const { alive, rootReused } = observeTree(rows, root, known);
        if (alive.length === 0 && !first) {
            return { root, members: [...known.keys()], survivors: [], confirmed: true, error: null };
        }
        if (first) {
            if (!rootReused) {
                signalError = trySignal(dependencies, root, true) ?? signalError;
            }
            first = false;
        }
        for (const pid of alive) {
            signalError = trySignal(dependencies, pid, false) ?? signalError;
        }
        if (dependencies.now() >= deadline) {
            const confirmed = alive.length === 0;
            const members = [...known.keys()];
            return { root, members, survivors: alive, confirmed, error: confirmed ? null : signalError };
        }
        dependencies.sleep(POLL_MS);
    }
}
