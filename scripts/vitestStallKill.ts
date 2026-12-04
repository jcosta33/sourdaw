import { readProcessParents, readProcessStartedAt } from './processSnapshot.ts';
import { observeProcessIdentity } from './resourceGuardProcessTree.ts';

const TREE_POLL_MS = 50;

type TreeRow = { pid: number; parentPid: number };

export type StallKillHost = {
    kill: typeof process.kill;
    processStartedAt: (pid: number) => string | undefined;
    readTree: () => TreeRow[] | undefined;
    rootExited: () => boolean;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    report: (line: string) => void;
    ownPid: number;
};

export function createStallKillHost(rootExited: () => boolean): StallKillHost {
    return {
        kill: process.kill.bind(process),
        processStartedAt: readProcessStartedAt,
        readTree: readProcessParents,
        rootExited,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: () => Date.now(),
        report: (line) => console.error(line),
        ownPid: process.pid,
    };
}

/** Pid to the start time proven when it was first admitted. */
type Identities = Map<number, string>;

/**
 * Only 'matching' proves the pid still names the process admitted earlier. The guard's isSameProcess
 * also accepts 'unknown', which is right for ownership bookkeeping but wrong for sending a signal.
 */
function isProven(pid: number, identities: Identities, host: StallKillHost): boolean {
    return observeProcessIdentity(pid, identities.get(pid), host).state === 'matching';
}

function admitRoot(rootPid: number, identities: Identities, host: StallKillHost): boolean {
    if (!identities.has(rootPid)) {
        const startedAt = host.processStartedAt(rootPid);
        if (startedAt === undefined) {
            return false;
        }
        identities.set(rootPid, startedAt);
    }
    return isProven(rootPid, identities, host);
}

/** Admits a row only through a parent that is itself proven; a pid already recorded must still match. */
function admitChild(row: TreeRow, proven: Set<number>, identities: Identities, host: StallKillHost): boolean {
    if (!proven.has(row.parentPid)) {
        return false;
    }
    if (!identities.has(row.pid)) {
        const startedAt = host.processStartedAt(row.pid);
        if (startedAt === undefined) {
            return false;
        }
        identities.set(row.pid, startedAt);
    }
    return isProven(row.pid, identities, host);
}

/** New pids join only through a chain of proven links from a live, unreaped root. */
function admitTree(rootPid: number, rows: TreeRow[], identities: Identities, host: StallKillHost): void {
    if (host.rootExited() || !rows.some((row) => row.pid === rootPid) || !admitRoot(rootPid, identities, host)) {
        return;
    }
    const proven = new Set([rootPid]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const row of rows) {
            if (!proven.has(row.pid) && admitChild(row, proven, identities, host)) {
                proven.add(row.pid);
                grew = true;
            }
        }
    }
}

/**
 * Every admitted pid whose pid and start time still match, in admission order (root first). A pid
 * stays signalable after its parent dies or it is re-parented: identity alone proves it is ours.
 * 'unavailable' when the table cannot be read.
 */
function liveAdmitted(rootPid: number, identities: Identities, host: StallKillHost): number[] | 'unavailable' {
    const rows = host.readTree();
    if (rows === undefined) {
        return 'unavailable';
    }
    admitTree(rootPid, rows, identities, host);
    return Array.from(identities.keys()).filter((pid) => isProven(pid, identities, host));
}

function signalProven(pids: number[], signal: NodeJS.Signals, identities: Identities, host: StallKillHost): void {
    for (const pid of pids.toReversed()) {
        if (pid === host.ownPid || !isProven(pid, identities, host)) {
            continue;
        }
        trySignal(pid, signal, host);
    }
}

/** False when the process left between the proof and the signal; nothing remains to stop. */
function trySignal(pid: number, signal: NodeJS.Signals, host: StallKillHost): boolean {
    try {
        return host.kill(pid, signal);
    } catch {
        return false;
    }
}

function reportUnavailable(host: StallKillHost): void {
    host.report('vitest stall kill: process table unavailable, survivors unknown');
}

/**
 * Signals the Vitest process and its descendants, each only after its pid and start time are re-proven
 * against the live table. Vitest shares the wrapper's process group, so nothing is signalled by group.
 */
export async function terminateVitestTree(
    rootPid: number,
    signal: NodeJS.Signals,
    graceMs: number,
    host: StallKillHost
): Promise<void> {
    const identities: Identities = new Map();
    const first = liveAdmitted(rootPid, identities, host);
    if (first === 'unavailable') {
        reportUnavailable(host);
        return;
    }
    signalProven(first, signal, identities, host);
    const deadline = host.now() + graceMs;
    while (host.now() < deadline) {
        await host.sleep(TREE_POLL_MS);
        const alive = liveAdmitted(rootPid, identities, host);
        if (alive === 'unavailable') {
            reportUnavailable(host);
            return;
        }
        if (alive.length === 0) {
            return;
        }
    }
    const survivors = liveAdmitted(rootPid, identities, host);
    if (survivors === 'unavailable') {
        reportUnavailable(host);
        return;
    }
    signalProven(survivors, 'SIGKILL', identities, host);
}
