import { realpathSync } from 'node:fs';

import { canonicalPath, containsPath } from './prContract.ts';

import type { ShellRunner } from './lane-removal/contracts.ts';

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

const LSOF_REFUSAL_MARKERS = [
    'Permission denied',
    'Operation not permitted',
    'no info',
    '(stat:',
    '(readlink:',
    "can't read",
];

const PATH_BEARING_TYPES = new Set(['REG', 'DIR', 'LINK']);

function isRevokedNonCwd(fd: string, name: string | undefined): boolean {
    if (fd === 'fcwd' || name === undefined) {
        return false;
    }
    return name === '(revoked)' || name.endsWith(' (revoked)');
}

function hasRefusalDiagnostic(name: string | undefined): boolean {
    if (name === undefined) {
        return false;
    }
    return LSOF_REFUSAL_MARKERS.some((marker) => name.includes(marker));
}

function isValidLsofDescriptor(fields: string[]): boolean {
    const fd = fields[0];
    if (fd === undefined || !fd.startsWith('f') || fd === 'ferr') {
        return false;
    }
    const seen = new Set<string>();
    let type: string | undefined;
    let name: string | undefined;
    for (const field of fields) {
        const prefix = field[0];
        if ((prefix !== 'f' && prefix !== 't' && prefix !== 'n') || seen.has(prefix)) {
            return false;
        }
        seen.add(prefix);
        if (prefix === 't') {
            type = field.slice(1);
        } else if (prefix === 'n') {
            name = field.slice(1);
        }
    }
    if (hasRefusalDiagnostic(name)) {
        return false;
    }
    if (isRevokedNonCwd(fd, name)) {
        return true;
    }
    if (type === undefined || type === '') {
        return false;
    }
    if (fd === 'fcwd' || PATH_BEARING_TYPES.has(type)) {
        return name !== undefined && name.startsWith('/');
    }
    return true;
}

function parseLsofPids(output: string): Set<number> | undefined {
    if (!output.endsWith('\0\n')) {
        return undefined;
    }
    const pids = new Set<number>();
    let currentPid: number | undefined;
    let currentDescriptors = 0;
    for (const record of output.slice(0, -2).split('\0\n')) {
        const fields = record.split('\0');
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
        if (currentPid === undefined || !isValidLsofDescriptor(fields)) {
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

type ProcessIdentity = { birth: number; defunct: boolean };

function identitySample(shell: Shell, uid: number): Map<number, ProcessIdentity> | undefined {
    let inspectorPid: number | undefined;
    const output = shell.capture('ps', ['-axo', 'pid=,uid=,stat=,lstart='], {
        processClock: 'utc',
        onInspectorPid: (pid) => {
            inspectorPid = pid;
        },
    });
    const identities = new Map<number, ProcessIdentity>();
    const seen = new Set<number>();
    for (const line of output.trim().split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+([A-Za-z?]\S*)\s+(.+?)\s*$/.exec(line);
        if (match === null) {
            return undefined;
        }
        const pid = Number(match[1]);
        const user = Number(match[2]);
        const stat = match[3];
        const start = match[4];
        if (
            !Number.isSafeInteger(pid) ||
            pid <= 0 ||
            !Number.isSafeInteger(user) ||
            stat === undefined ||
            start === undefined
        ) {
            return undefined;
        }
        if (seen.has(pid)) {
            return undefined;
        }
        seen.add(pid);
        if (user !== uid) {
            continue;
        }
        if (!/^[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(start)) {
            return undefined;
        }
        const birth = Date.parse(`${start} UTC`);
        if (!Number.isFinite(birth)) {
            return undefined;
        }
        const canonical = new Date(birth)
            .toUTCString()
            .replace(/^(\w{3}), (\d{2}) (\w{3}) (\d{4}) (\S+) GMT$/, '$1 $3 $2 $5 $4');
        if (canonical.replaceAll(/ +/g, ' ') !== start.replaceAll(/ +/g, ' ').replace(/ (\d) /, ' 0$1 ')) {
            return undefined;
        }
        if (pid !== inspectorPid) {
            identities.set(pid, { birth, defunct: stat.startsWith('Z') });
        }
    }
    const self = identities.get(process.pid);
    if (self === undefined || self.defunct) {
        return undefined;
    }
    return identities;
}

function reconcileIdentitySample(
    previous: ReadonlyMap<number, ProcessIdentity>,
    current: ReadonlyMap<number, ProcessIdentity>,
    proof: Map<number, number>,
    sampleStart: number
): boolean {
    let unsettled = false;
    for (const [pid, identity] of previous) {
        const next = current.get(pid);
        if (
            !identity.defunct &&
            proof.get(pid) !== identity.birth &&
            (next === undefined || next.birth !== identity.birth || next.defunct)
        ) {
            unsettled = true;
        }
    }
    for (const [pid, birth] of proof) {
        const identity = current.get(pid);
        if (identity === undefined || identity.defunct || identity.birth !== birth) {
            proof.delete(pid);
        }
    }
    for (const [pid, identity] of current) {
        const prior = previous.get(pid);
        if (
            identity.defunct &&
            (identity.birth >= sampleStart || prior === undefined || prior.birth !== identity.birth || !prior.defunct)
        ) {
            unsettled = true;
        }
    }
    return unsettled;
}

function inspectFreshIdentities(target: string, uid: number, shell: Shell): Census {
    const uncertainty = 'open-file inspection has an uncovered successor process';
    let previous = identitySample(shell, uid);
    if (previous === undefined) {
        return { kind: 'inconclusive', reason: uncertainty };
    }

    const proof = new Map<number, number>();
    const broadStart = Math.floor(Date.now() / 1000) * 1000;
    const output = shell.capture('lsof', ['-nP', '-a', '-u', String(uid), '-F0pftn'], { preserveStdout: true });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const catalog = parseLsofPids(output);
    if (catalog === undefined) {
        return { kind: 'inconclusive', reason: INCOMPLETE };
    }
    for (const [pid, identity] of previous) {
        if (!identity.defunct && catalog.has(pid) && (pid === process.pid || identity.birth < broadStart)) {
            proof.set(pid, identity.birth);
        }
    }

    const closingPasses = 3;
    for (let pass = 0; pass < closingPasses; pass++) {
        const sampleStart = Math.floor(Date.now() / 1000) * 1000;
        const current = identitySample(shell, uid);
        if (current === undefined) {
            return { kind: 'inconclusive', reason: uncertainty };
        }
        const unsettled = reconcileIdentitySample(previous, current, proof, sampleStart);

        const candidates = Array.from(current).filter(
            ([pid, identity]) => !identity.defunct && proof.get(pid) !== identity.birth
        );
        if (candidates.length === 0 && !unsettled) {
            return { kind: 'conclusive', active: false };
        }
        const scopeStart = Math.floor(Date.now() / 1000) * 1000;
        const direct = inspectDirectly(
            target,
            candidates.map(([pid]) => pid),
            shell,
            uncertainty
        );
        if (direct.kind !== 'observed') {
            return direct;
        }
        for (const [pid, identity] of candidates) {
            if (direct.pids.has(pid) && (pid === process.pid || identity.birth < scopeStart)) {
                proof.set(pid, identity.birth);
            }
        }
        previous = current;
    }
    return { kind: 'inconclusive', reason: uncertainty };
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
    // A missed PID may be reused, so earlier numeric coverage cannot prove absence.
    if (process.platform === 'darwin') {
        return inspectFreshIdentities(target, uid, shell);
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
