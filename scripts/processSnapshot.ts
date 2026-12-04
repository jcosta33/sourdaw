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
            /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+([A-Za-z+<>-]{1,16})\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/u.exec(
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

function descendantRows(rows: ProcessRow[], rootPid: number): ProcessRow[] {
    const reached = new Set([rootPid]);
    const found: ProcessRow[] = [];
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

/** The process and every descendant found by parent pid; a diagnostic and a signal target list, not proof of ownership. */
export function captureProcessTreeSnapshot(rootPid: number): ProcessGroupSnapshot {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 1) {
        return { status: 'unavailable' };
    }
    const rows = readCensusRows();
    const root = rows?.find((row) => row.pid === rootPid);
    if (rows === undefined || root === undefined) {
        return { status: 'unavailable' };
    }
    const tree = [root, ...descendantRows(rows, rootPid)];
    return { status: 'available', rows: tree.slice(0, 32), truncated: tree.length > 32 };
}

/**
 * A single census read fails (timeout or parse) about 1 time in 40 on an idle machine (measured),
 * so the tree readers retry with a long timeout.
 */
function readCensusRows(): ProcessRow[] | undefined {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const output = processCensus(5_000);
        const rows = output === undefined ? undefined : parseCensus(output);
        if (rows !== undefined) {
            return rows;
        }
    }
    return undefined;
}

/** Pids of the process and its descendants, for signalling. */
export function listProcessTreePids(rootPid: number): number[] {
    const rows = readCensusRows();
    if (rows === undefined) {
        return [rootPid];
    }
    return [rootPid, ...descendantRows(rows, rootPid).map((row) => row.pid)];
}
