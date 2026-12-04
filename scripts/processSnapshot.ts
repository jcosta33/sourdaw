import { spawnSync } from 'node:child_process';

type ProcessRow = {
    pid: number;
    parentPid: number;
    processGroupId: number;
    uid: number;
    state: string;
    start: string;
};

export type ProcessGroupSnapshot =
    { status: 'unavailable' } | { status: 'available'; rows: ProcessRow[]; truncated: boolean };

function processCensus(timeoutMs = 1_000): string | undefined {
    if (process.platform === 'win32') {
        return undefined;
    }
    try {
        const result = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart='], {
            encoding: 'utf8',
            timeout: timeoutMs,
            maxBuffer: 1024 * 1024,
            env: { PATH: process.env.PATH, LC_ALL: 'C' },
        });
        return result.status === 0 && result.error === undefined ? result.stdout : undefined;
    } catch {
        return undefined;
    }
}

function parseCensus(output: string): ProcessRow[] | undefined {
    if (output.trim() === '') {
        return undefined;
    }
    const rows: ProcessRow[] = [];
    for (const line of output.trimEnd().split('\n')) {
        const match =
            /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z+<>?-]{1,16})\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/u.exec(
                line
            );
        if (match === null) {
            return undefined;
        }
        rows.push({
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            processGroupId: Number(match[3]),
            uid: Number(match[4]),
            state: match[5]!,
            start: match[6]!,
        });
    }
    return rows;
}

function groupSnapshot(rows: ProcessRow[], groupId: number): ProcessGroupSnapshot {
    const group = rows.filter((row) => row.processGroupId === groupId);
    return { status: 'available', rows: group.slice(0, 32), truncated: group.length > 32 };
}

/** A diagnostic only: a snapshot never proves ownership or authorizes signaling. */
export function captureProcessGroupSnapshot(groupId: number): ProcessGroupSnapshot {
    if (!Number.isSafeInteger(groupId) || groupId <= 1) {
        return { status: 'unavailable' };
    }
    const output = processCensus();
    return output === undefined ? { status: 'unavailable' } : parseProcessGroupSnapshot(output, groupId);
}

export function parseProcessGroupSnapshot(output: string, groupId: number): ProcessGroupSnapshot {
    if (!Number.isSafeInteger(groupId) || groupId <= 1) {
        return { status: 'unavailable' };
    }
    const rows = parseCensus(output);
    return rows === undefined ? { status: 'unavailable' } : groupSnapshot(rows, groupId);
}

/** Capture the group containing this process in one bounded census, without inferring ownership. */
export function captureProcessGroupOfPid(pid: number): ProcessGroupSnapshot {
    if (!Number.isSafeInteger(pid) || pid <= 1) {
        return { status: 'unavailable' };
    }
    const output = processCensus();
    const rows = output === undefined ? undefined : parseCensus(output);
    const processRow = rows?.find((row) => row.pid === pid);
    if (rows === undefined || processRow === undefined || processRow.processGroupId <= 1) {
        return { status: 'unavailable' };
    }
    const peers = rows.filter((row) => row.pid !== pid && row.processGroupId === processRow.processGroupId);
    return { status: 'available', rows: [processRow, ...peers.slice(0, 31)], truncated: peers.length > 31 };
}

/** Rows whose parent chain reaches rootPid, by parent pid alone. A diagnostic: never proof of ownership. */
export function descendantsOf<Row extends { pid: number; parentPid: number }>(rows: Row[], rootPid: number): Row[] {
    const reached = new Set([rootPid]);
    const found: Row[] = [];
    let grew = true;
    while (grew) {
        grew = false;
        for (const row of rows) {
            if (!reached.has(row.pid) && reached.has(row.parentPid)) {
                reached.add(row.pid);
                found.push(row);
                grew = true;
            }
        }
    }
    return found;
}

export type ProcessListingRow = {
    pid: number;
    parentPid: number;
    startedAt: string;
    elapsed: string;
    /**
     * What `comm=` prints, never the arguments: the bare name on Linux (at most 15 characters) but
     * the full executable path on macOS (`/sbin/launchd`).
     */
    command: string;
};

export type ProcessListing = {
    rows: ProcessListingRow[];
    /** Lines of the process table that did not match the row pattern and are absent from `rows`. */
    skipped: number;
};

const LISTING_ROW =
    /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(.*?)\s*$/u;

/** Every process for a diagnostic listing, or undefined when the table cannot be read. Signals nothing. */
export function readProcessListing(): ProcessListing | undefined {
    if (process.platform === 'win32') {
        return undefined;
    }
    const result = spawnSync('ps', ['-axo', 'pid=,ppid=,lstart=,etime=,comm='], {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH, LC_ALL: 'C' },
    });
    if (result.status !== 0 || result.error !== undefined) {
        return undefined;
    }
    return parseProcessListing(result.stdout);
}

/** Rows of a `pid=,ppid=,lstart=,etime=,comm=` table, counting lines that match no row. */
export function parseProcessListing(output: string): ProcessListing | undefined {
    const rows: ProcessListingRow[] = [];
    let skipped = 0;
    for (const line of output.split('\n')) {
        if (line.trim() === '') {
            continue;
        }
        const match = LISTING_ROW.exec(line);
        if (match === null) {
            skipped += 1;
            continue;
        }
        rows.push({
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            startedAt: match[3]!,
            elapsed: match[4]!,
            command: match[5]!,
        });
    }
    return rows.length === 0 ? undefined : { rows, skipped };
}
