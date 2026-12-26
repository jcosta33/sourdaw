import { realpathSync } from 'node:fs';

import { canonicalPath, containsPath } from './prContract.ts';

import type { ShellRunner } from './removeLane.ts';

/**
 * On a busy host a single census is often inconclusive: a descriptor closes mid-listing or a process
 * is born after lsof enumerated. Each attempt is still a complete, independent proof.
 */
export const CENSUS_ATTEMPTS = 4;

type Census = { kind: 'conclusive'; active: boolean } | { kind: 'inconclusive'; reason: string };

type DirectInspection = { kind: 'observed'; pids: ReadonlySet<number>; gone: number[] } | Census;

type SameUserProcesses = { pids: number[]; defunct: ReadonlySet<number> };

type Shell = Pick<ShellRunner, 'capture'>;

const INCOMPLETE = 'open-file inspection was incomplete';

function processIsGone(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return false;
    } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ESRCH';
    }
}

function isValidCwdDescriptor(fields: string[]): boolean {
    const nameFields = fields.filter((field) => field.startsWith('n'));
    const [nameField] = nameFields;
    return nameFields.length === 1 && nameField !== undefined && nameField.slice(1).startsWith('/');
}

function parseLsofPids(output: string): Set<number> | undefined {
    if (!output.endsWith('\0\n')) {
        return undefined;
    }
    const pids = new Set<number>();
    let currentPid: number | undefined;
    let currentDescriptors = 0;
    for (const rawLine of output.slice(0, -1).split('\n')) {
        if (!rawLine.endsWith('\0')) {
            return undefined;
        }
        const fields = rawLine.slice(0, -1).split('\0');
        const first = fields[0];
        if (first === undefined) {
            return undefined;
        }
        if (first.startsWith('p')) {
            if (currentPid !== undefined && currentDescriptors === 0) {
                return undefined;
            }
            if (fields.length !== 1 || !/^p[1-9]\d*$/.test(first)) {
                return undefined;
            }
            const pid = Number(first.slice(1));
            if (!Number.isSafeInteger(pid) || pids.has(pid)) {
                return undefined;
            }
            currentPid = pid;
            currentDescriptors = 0;
            pids.add(pid);
            continue;
        }
        if (currentPid === undefined || !first.startsWith('f') || first === 'ferr') {
            return undefined;
        }
        if (first === 'fcwd' && !isValidCwdDescriptor(fields)) {
            return undefined;
        }
        currentDescriptors += 1;
    }
    return currentPid !== undefined && currentDescriptors > 0 ? pids : undefined;
}

function parseSameUserProcesses(output: string, uid: number, supervisorPid: number): SameUserProcesses | undefined {
    const users = new Map<number, { uid: number; defunct: boolean }>();
    for (const line of output.trim().split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+([A-Za-z?]\S*)\s*$/.exec(line);
        if (match === null) {
            return undefined;
        }
        const [, pidText, userText, stat] = match;
        if (pidText === undefined || userText === undefined || stat === undefined) {
            return undefined;
        }
        const pid = Number(pidText);
        const user = Number(userText);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(user) || users.has(pid)) {
            return undefined;
        }
        users.set(pid, { uid: user, defunct: stat.startsWith('Z') });
    }
    const self = users.get(supervisorPid);
    if (self === undefined || self.uid !== uid || self.defunct) {
        return undefined;
    }
    const pids: number[] = [];
    const defunct = new Set<number>();
    for (const [pid, entry] of users) {
        if (entry.uid !== uid) {
            continue;
        }
        pids.push(pid);
        if (entry.defunct) {
            defunct.add(pid);
        }
    }
    return { pids, defunct };
}

function sameUserProcesses(shell: Shell, uid: number): SameUserProcesses {
    const parsed = parseSameUserProcesses(shell.capture('ps', ['-axo', 'pid=,uid=,stat=']), uid, process.pid);
    if (parsed === undefined) {
        throw new Error('open-file process inspection was incomplete');
    }
    return parsed;
}

function referencesPath(output: string, target: string): boolean {
    return output
        .split('\0')
        .some((field) => field.startsWith('n') && containsPath(target, canonicalPath(field.slice(1), realpathSync)));
}

function uncataloged(
    pids: Iterable<number>,
    catalog: ReadonlySet<number>,
    defunct: ReadonlySet<number> = new Set()
): { live: number[]; gone: number[] } {
    const live: number[] = [];
    const gone: number[] = [];
    for (const pid of new Set(pids)) {
        if (catalog.has(pid)) {
            continue;
        }
        if (defunct.has(pid) || processIsGone(pid)) {
            gone.push(pid);
        } else {
            live.push(pid);
        }
    }
    return { live, gone };
}

function inspectDirectly(target: string, pids: number[], shell: Shell, omission: string): DirectInspection {
    if (pids.length === 0) {
        return { kind: 'observed', pids: new Set(), gone: [] };
    }
    const output = shell.capture('lsof', ['-nP', '-a', '-p', pids.join(','), '-F0pftn'], {
        preserveStdout: true,
        unmatchedProcesses: 'allowed',
    });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const catalog = output === '' ? new Set<number>() : parseLsofPids(output);
    if (catalog === undefined) {
        return { kind: 'inconclusive', reason: INCOMPLETE };
    }
    const { live, gone } = uncataloged(pids, catalog);
    if (live.length > 0) {
        return { kind: 'inconclusive', reason: omission };
    }
    return { kind: 'observed', pids: catalog, gone };
}

function inspectOnce(target: string, uid: number, shell: Shell): Census {
    const before = sameUserProcesses(shell, uid);
    const output = shell.capture('lsof', ['-nP', '-a', '-u', String(uid), '-F0pftn'], {
        preserveStdout: true,
    });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const pids = parseLsofPids(output);
    if (pids === undefined) {
        return { kind: 'inconclusive', reason: INCOMPLETE };
    }
    const after = sameUserProcesses(shell, uid);
    const omitted = uncataloged([...before.pids, ...after.pids], pids, after.defunct);
    const direct = inspectDirectly(target, omitted.live, shell, 'open-file inspection omitted a live process');
    if (direct.kind !== 'observed') {
        return direct;
    }
    const missed = new Set([...omitted.gone, ...direct.gone]);
    if (missed.size === 0) {
        return { kind: 'conclusive', active: false };
    }
    const observed = new Set([...pids, ...direct.pids, ...missed]);
    const successorsSample = sameUserProcesses(shell, uid);
    const successors = uncataloged(successorsSample.pids, observed, successorsSample.defunct);
    const heirs = inspectDirectly(
        target,
        successors.live,
        shell,
        'open-file inspection has an uncovered successor process'
    );
    if (heirs.kind !== 'observed') {
        return heirs;
    }
    return { kind: 'conclusive', active: false };
}

/** A successful lsof catalog may omit a live process. Absence needs complete same-user coverage. */
export function laneIsActive(path: string, shell: Shell): boolean {
    const uid = process.getuid?.();
    if (uid === undefined || process.geteuid?.() !== uid) {
        throw new Error('open-file inspection user is unknown');
    }
    const target = canonicalPath(path, realpathSync);
    let reason = '';
    for (let attempt = 0; attempt < CENSUS_ATTEMPTS; attempt++) {
        const census = inspectOnce(target, uid, shell);
        if (census.kind === 'conclusive') {
            return census.active;
        }
        reason = census.reason;
    }
    throw new Error(reason);
}
