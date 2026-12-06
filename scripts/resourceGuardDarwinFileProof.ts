import { spawnSync } from 'node:child_process';

import { processIsGone, processSignalErrno } from './resourceGuardProcessTree.ts';

const processBirthRow = /^\s*([1-9]\d*)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s*$/u;

export function readDarwinProcessBirths(deadline: number): Map<number, number> | undefined {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
        return undefined;
    }
    // Fix the locale and time zone so only strictly earlier start seconds qualify, even across DST.
    const result = spawnSync('ps', ['-axo', 'pid=,lstart='], {
        encoding: 'utf8',
        timeout: remaining,
        maxBuffer: 1024 * 1024,
        env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
    });
    if (result.error !== undefined || result.status !== 0 || result.stderr !== '') {
        return undefined;
    }
    const births = new Map<number, number>();
    for (const line of result.stdout.trim().split('\n')) {
        const [, pidText, birthText] = processBirthRow.exec(line) ?? [];
        if (pidText === undefined || birthText === undefined) {
            return undefined;
        }
        const pid = Number(pidText);
        const startedAt = Date.parse(`${birthText} UTC`);
        if (!Number.isSafeInteger(pid) || births.has(pid) || !Number.isFinite(startedAt)) {
            return undefined;
        }
        births.set(pid, startedAt);
    }
    return births;
}

export function darwinExternalBorrowers(
    holders: number[],
    ownedPids: number[],
    supervisorPid: number,
    beforeSpawn: ReadonlyMap<number, number>,
    before: ReadonlyMap<number, number>,
    after: ReadonlyMap<number, number>
): string | undefined {
    const supervisorBirth = before.get(supervisorPid);
    if (
        supervisorBirth === undefined ||
        supervisorBirth !== beforeSpawn.get(supervisorPid) ||
        supervisorBirth !== after.get(supervisorPid)
    ) {
        return undefined;
    }
    for (const holder of holders) {
        const birth = before.get(holder);
        if (
            ownedPids.includes(holder) ||
            birth === undefined ||
            birth >= supervisorBirth ||
            birth !== beforeSpawn.get(holder) ||
            birth !== after.get(holder)
        ) {
            return undefined;
        }
    }
    return `darwin-external-file-holders:pid=${holders.slice(0, 4).join(',')}`;
}

// lsof lists a forked same-UID process, then is refused its files once it execs a set-user-ID
// binary such as `ps`, which every concurrent guard runs. A refused process that then exited or
// left this account is outside the census, like one lsof never listed; any heir appears in a fresh
// observation's lists.
export function inspectedProcessLeft(pid: number, uid: number, deadline: number): boolean {
    if (processIsGone(pid)) {
        return true;
    }
    const snapshot = processFileSnapshot(pid, Math.max(1, deadline - Date.now()));
    return snapshot === undefined ? processIsGone(pid) : snapshot.uid !== uid;
}

// Takes one closing same-UID process list after a clean scoped read or a skipped zombie. A
// process absent from the observation's earlier lists whose parent is a missed process,
// including a zombie, another such newcomer, or launchd may hold storage handed over after its
// parent's lists were taken; newcomers with other parents are ignored so the census converges
// while other work starts processes. Other accounts' processes are not recorded: their launchd
// daemons would otherwise read as heirs in every listing. A process already listed that opens
// storage later remains the open-after-inspection gap.
export function missedProcessHeirs(
    missed: number[],
    listed: Set<number>,
    uid: number,
    deadline: number
): number[] | string {
    const result = spawnSync('ps', ['-axo', 'pid=,ppid=,uid='], {
        encoding: 'utf8',
        timeout: Math.max(1, deadline - Date.now()),
        maxBuffer: 16 * 1024 * 1024,
    });
    if (processSignalErrno(result.error) === 'ETIMEDOUT') {
        return 'file-census-time-bound';
    }
    if (result.status !== 0 || result.stderr !== '') {
        return 'process-parents-unavailable';
    }
    const parents = new Map<number, number>();
    for (const line of result.stdout.trim().split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
        if (match === null) {
            return 'process-parents-unusable';
        }
        const pid = Number(match[1]);
        const parent = Number(match[2]);
        if (parents.has(pid)) {
            return 'process-parents-unusable';
        }
        if (Number(match[3]) === uid) {
            parents.set(pid, parent);
        }
    }
    if (!parents.has(process.pid)) {
        return 'process-parents-unusable';
    }
    const reached = new Set(missed);
    const heirs: number[] = [];
    for (let grew = true; grew;) {
        grew = false;
        for (const [pid, parent] of parents) {
            if (!listed.has(pid) && !reached.has(pid) && (parent === 1 || reached.has(parent))) {
                reached.add(pid);
                heirs.push(pid);
                grew = true;
            }
        }
    }
    return heirs;
}

export function processFileSnapshot(pid: number, timeout: number): { uid: number; state: string } | undefined {
    const result = spawnSync('ps', ['-p', String(pid), '-o', 'uid=,stat='], {
        encoding: 'utf8',
        timeout: Math.min(1_000, timeout),
        maxBuffer: 4096,
    });
    if (result.status !== 0 || result.stderr !== '') {
        return undefined;
    }
    const match = /^\s*(\d+)\s+([A-Za-z?])[A-Za-z0-9+<>-]*\s*$/.exec(result.stdout);
    if (match === null || match[2] === undefined || !Number.isSafeInteger(Number(match[1]))) {
        return undefined;
    }
    return { uid: Number(match[1]), state: match[2] };
}
