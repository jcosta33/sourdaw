import { descendantsOf, readProcessListing, type ProcessListing, type ProcessListingRow } from './processSnapshot.ts';

import type { ChildProcess } from 'node:child_process';

/** How long to wait for 'exit' after SIGKILL before giving up on the child. */
export const POST_KILL_WAIT_MS = 2_000;

export type ChildStopHost = {
    listProcesses: () => ProcessListing | undefined;
    report: (line: string) => void;
};

export function createChildStopHost(): ChildStopHost {
    return { listProcesses: readProcessListing, report: (line) => console.error(line) };
}

function formatRow(row: ProcessListingRow): string {
    return `${row.pid} ppid=${row.parentPid} elapsed=${row.elapsed} ${row.command}`;
}

function hasExited(child: ChildProcess): boolean {
    return child.exitCode !== null || child.signalCode !== null;
}

async function exitedWithin(exited: Promise<true>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
    });
    try {
        return await Promise.race([exited, timedOut]);
    } finally {
        clearTimeout(timer);
    }
}

function listDescendants(child: ChildProcess, host: ChildStopHost): ProcessListingRow[] {
    const listing = host.listProcesses();
    if (listing === undefined) {
        host.report('process listing unavailable: the process table could not be read');
        return [];
    }
    const descendants = descendantsOf(listing.rows, child.pid ?? 0);
    const skipped = listing.skipped === 0 ? '' : `\n(${listing.skipped} process table lines could not be parsed)`;
    host.report(`vitest descendants before stop:\n${descendants.map(formatRow).join('\n') || '(none)'}${skipped}`);
    return descendants;
}

/**
 * A descendant is reported, never signalled: a pid read from a process table can be recycled before
 * a signal lands, whereas the child handle cannot. Reaping what is left belongs to whatever owns the
 * process group (the resource guard locally, the job runner in CI).
 */
function reportLeftRunning(before: ProcessListingRow[], host: ChildStopHost): void {
    if (before.length === 0) {
        return;
    }
    const after = host.listProcesses()?.rows;
    if (after === undefined) {
        return;
    }
    for (const row of before) {
        if (after.some((now) => now.pid === row.pid && now.startedAt === row.startedAt)) {
            host.report(`left running: ${row.pid} ${row.command}`);
        }
    }
}

/**
 * Stops only the Vitest child, through its handle: `signal`, then SIGKILL after graceMs without an
 * 'exit', then one bounded wait. ChildProcess.kill signals only while its handle is set, and the
 * handle is cleared in onexit before 'exit' is emitted, so a reaped child's pid is never signalled.
 * Worst case, with the default grace: two 5 s listings, the 5 s grace and the 2 s post-kill wait,
 * about 17 s.
 */
export async function stopVitestChild(
    child: ChildProcess,
    signal: NodeJS.Signals,
    graceMs: number,
    host: ChildStopHost
): Promise<void> {
    const before = listDescendants(child, host);
    if (hasExited(child)) {
        return;
    }
    const exited = new Promise<true>((resolve) => {
        child.once('exit', () => resolve(true));
    });
    child.kill(signal);
    if (!(await exitedWithin(exited, graceMs))) {
        child.kill('SIGKILL');
        await exitedWithin(exited, POST_KILL_WAIT_MS);
    }
    reportLeftRunning(before, host);
}
