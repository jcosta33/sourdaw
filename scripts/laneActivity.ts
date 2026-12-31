import { realpathSync } from 'node:fs';

import { canonicalPath, containsPath } from './prContract.ts';

import type { ShellRunner } from './lane-removal/contracts.ts';

/**
 * On a busy host a single census is often inconclusive: a sample can be unreadable, a young
 * identity cannot be proven to predate the scan, or lsof can omit a live process. Each attempt
 * is a complete, fresh proof; no observation carries across attempts.
 */
export const CENSUS_ATTEMPTS = 4;

type Census = { kind: 'conclusive'; active: boolean } | { kind: 'inconclusive'; reason: string };

type DirectInspection = { kind: 'observed'; pids: ReadonlySet<number>; gone: number[] } | Census;

type SameUserProcesses = { pids: number[]; defunct: ReadonlySet<number> };

type Shell = Pick<ShellRunner, 'capture'>;

type CensusClock = { now: () => number; wait: (milliseconds: number) => void };

const INCOMPLETE =
    'open-file inspection was incomplete: malformed lsof catalog; preserve the lane and inspect lsof compatibility';
const UNREADABLE =
    'open-file inspection was incomplete: unreadable lsof descriptor; preserve the lane until same-user visibility is complete';
const PROCESS_INSPECTION_INCOMPLETE = 'open-file process inspection was incomplete';
const UNCOVERED_SUCCESSOR = 'open-file inspection has an uncovered successor process';
const MAX_CREDIT_WAIT_MS = 1_000;

const SYSTEM_CENSUS_CLOCK: CensusClock = {
    now: () => Date.now(),
    wait: (milliseconds) => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
    },
};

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

function parseLsofPids(output: string): Set<number> | typeof INCOMPLETE | typeof UNREADABLE {
    if (!output.endsWith('\0\n')) {
        return INCOMPLETE;
    }
    const pids = new Set<number>();
    let currentPid: number | undefined;
    let currentDescriptors = 0;
    for (const record of output.slice(0, -2).split('\0\n')) {
        const fields = record.split('\0');
        const first = fields[0];
        if (first === undefined) {
            return INCOMPLETE;
        }
        if (first.startsWith('p')) {
            if (currentPid !== undefined && currentDescriptors === 0) {
                return INCOMPLETE;
            }
            if (fields.length !== 1 || !/^p[1-9]\d*$/.test(first)) {
                return INCOMPLETE;
            }
            const pid = Number(first.slice(1));
            if (!Number.isSafeInteger(pid) || pids.has(pid)) {
                return INCOMPLETE;
            }
            currentPid = pid;
            currentDescriptors = 0;
            pids.add(pid);
            continue;
        }
        if (currentPid === undefined) {
            return INCOMPLETE;
        }
        if (!isValidLsofDescriptor(fields)) {
            const unreadable =
                first === 'ferr' ||
                first === 'fNOFD' ||
                fields.some((field) => field.startsWith('n') && hasRefusalDiagnostic(field.slice(1)));
            return unreadable ? UNREADABLE : INCOMPLETE;
        }
        currentDescriptors += 1;
    }
    return currentPid !== undefined && currentDescriptors > 0 ? pids : INCOMPLETE;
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
        throw new Error(PROCESS_INSPECTION_INCOMPLETE);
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
    if (typeof catalog === 'string') {
        return { kind: 'inconclusive', reason: catalog };
    }
    const { live, gone } = uncataloged(pids, catalog);
    if (live.length > 0) {
        return { kind: 'inconclusive', reason: omission };
    }
    return { kind: 'observed', pids: catalog, gone };
}

type ProcessIdentity = { birth: number; defunct: boolean };

type IdentitySample = {
    sameUser: Map<number, ProcessIdentity>;
    allUsers: Map<number, ProcessIdentity>;
};

function identitySample(shell: Shell, uid: number): IdentitySample | undefined {
    let inspectorPid: number | undefined;
    const output = shell.capture('ps', ['-axo', 'pid=,uid=,stat=,lstart='], {
        processClock: 'utc',
        onInspectorPid: (pid) => {
            inspectorPid = pid;
        },
    });
    const sameUser = new Map<number, ProcessIdentity>();
    const allUsers = new Map<number, ProcessIdentity>();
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
        const identity = { birth, defunct: stat.startsWith('Z') };
        allUsers.set(pid, identity);
        if (user === uid && pid !== inspectorPid) {
            sameUser.set(pid, identity);
        }
    }
    const self = sameUser.get(process.pid);
    if (self === undefined || self.defunct) {
        return undefined;
    }
    return { sameUser, allUsers };
}

function liveIdentities(identities: ReadonlyMap<number, ProcessIdentity>): Map<number, ProcessIdentity> {
    const live = new Map<number, ProcessIdentity>();
    for (const [pid, identity] of identities) {
        if (!identity.defunct) {
            live.set(pid, identity);
        }
    }
    return live;
}

function creditableScanStart(cohort: ReadonlyMap<number, ProcessIdentity>, clock: CensusClock): number | undefined {
    let latestBirth = -Infinity;
    for (const identity of cohort.values()) {
        latestBirth = Math.max(latestBirth, identity.birth);
    }
    const scanStart = Math.floor(clock.now() / 1000) * 1000;
    if (latestBirth < scanStart) {
        return scanStart;
    }

    // lstart is whole-second. A birth in the scan's second cannot be proven to predate it, so
    // wait for the second after the latest cohort birth instead of chasing the clock with scans.
    const target = latestBirth + 1000;
    const delay = target - clock.now();
    if (delay > MAX_CREDIT_WAIT_MS) {
        return undefined;
    }
    if (delay > 0) {
        clock.wait(delay);
    }
    const laterScanStart = Math.floor(clock.now() / 1000) * 1000;
    return latestBirth < laterScanStart ? laterScanStart : undefined;
}

function missingSameUserIdentityIsLive(
    pid: number,
    identity: ProcessIdentity,
    occupants: ReadonlyMap<number, ProcessIdentity>
): boolean {
    const occupant = occupants.get(pid);
    if (occupant !== undefined) {
        return !occupant.defunct && occupant.birth === identity.birth;
    }
    return !processIsGone(pid);
}

function inspectCohortDirectly(
    target: string,
    uid: number,
    cohort: ReadonlyMap<number, ProcessIdentity>,
    shell: Shell,
    clock: CensusClock
): Census {
    const pids = Array.from(cohort.keys());
    const scanStart = Math.floor(clock.now() / 1000) * 1000;
    const output = shell.capture('lsof', ['-nP', '-a', '-p', pids.join(','), '-F0pftn'], {
        preserveStdout: true,
        unmatchedProcesses: 'allowed',
    });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const catalog = output === '' ? new Set<number>() : parseLsofPids(output);
    if (typeof catalog === 'string') {
        return { kind: 'inconclusive', reason: catalog };
    }
    const after = identitySample(shell, uid);
    if (after === undefined) {
        return { kind: 'inconclusive', reason: PROCESS_INSPECTION_INCOMPLETE };
    }
    for (const [pid, identity] of cohort) {
        const current = after.sameUser.get(pid);
        if (current === undefined) {
            if (!missingSameUserIdentityIsLive(pid, identity, after.allUsers)) {
                continue;
            }
            return { kind: 'inconclusive', reason: UNCOVERED_SUCCESSOR };
        }
        if (current.defunct || current.birth !== identity.birth) {
            continue;
        }
        if (!catalog.has(pid) || identity.birth >= scanStart) {
            return { kind: 'inconclusive', reason: UNCOVERED_SUCCESSOR };
        }
    }
    return { kind: 'conclusive', active: false };
}

function inspectDarwinCohort(target: string, uid: number, shell: Shell, clock: CensusClock): Census {
    // The live cohort at D is the proof cut. A process that starts or acquires a descriptor
    // after D is outside this snapshot; chasing post-D arrivals reintroduces the churn failure.
    const sample = identitySample(shell, uid);
    if (sample === undefined) {
        return { kind: 'inconclusive', reason: PROCESS_INSPECTION_INCOMPLETE };
    }
    const cohort = liveIdentities(sample.sameUser);
    const scanStart = creditableScanStart(cohort, clock);
    if (scanStart === undefined) {
        return { kind: 'inconclusive', reason: UNCOVERED_SUCCESSOR };
    }

    const output = shell.capture('lsof', ['-nP', '-a', '-u', String(uid), '-F0pftn'], { preserveStdout: true });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const catalog = parseLsofPids(output);
    if (typeof catalog === 'string') {
        return { kind: 'inconclusive', reason: catalog };
    }
    const after = identitySample(shell, uid);
    if (after === undefined) {
        return { kind: 'inconclusive', reason: PROCESS_INSPECTION_INCOMPLETE };
    }

    const unresolved = new Map<number, ProcessIdentity>();
    for (const [pid, identity] of cohort) {
        const current = after.sameUser.get(pid);
        if (current === undefined) {
            if (!missingSameUserIdentityIsLive(pid, identity, after.allUsers)) {
                continue;
            }
            unresolved.set(pid, identity);
            continue;
        }
        if (current.defunct || current.birth !== identity.birth) {
            continue;
        }
        if (catalog.has(pid) && identity.birth < scanStart) {
            continue;
        }
        unresolved.set(pid, identity);
    }
    if (unresolved.size === 0) {
        return { kind: 'conclusive', active: false };
    }
    return inspectCohortDirectly(target, uid, unresolved, shell, clock);
}

function inspectOnce(target: string, uid: number, shell: Shell, clock: CensusClock): Census {
    if (process.platform === 'darwin') {
        return inspectDarwinCohort(target, uid, shell, clock);
    }

    const before = sameUserProcesses(shell, uid);
    const output = shell.capture('lsof', ['-nP', '-a', '-u', String(uid), '-F0pftn'], {
        preserveStdout: true,
    });
    if (referencesPath(output, target)) {
        return { kind: 'conclusive', active: true };
    }
    const pids = parseLsofPids(output);
    if (typeof pids === 'string') {
        return { kind: 'inconclusive', reason: pids };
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
    const heirs = inspectDirectly(target, successors.live, shell, UNCOVERED_SUCCESSOR);
    if (heirs.kind !== 'observed') {
        return heirs;
    }
    return { kind: 'conclusive', active: false };
}

/** A successful lsof catalog may omit a live process. Absence needs complete same-user coverage. */
export function laneIsActive(path: string, shell: Shell, clock: CensusClock = SYSTEM_CENSUS_CLOCK): boolean {
    const uid = process.getuid?.();
    if (uid === undefined || process.geteuid?.() !== uid) {
        throw new Error('open-file inspection user is unknown');
    }
    const target = canonicalPath(path, realpathSync);
    let reason = '';
    for (let attempt = 0; attempt < CENSUS_ATTEMPTS; attempt++) {
        const census = inspectOnce(target, uid, shell, clock);
        if (census.kind === 'conclusive') {
            return census.active;
        }
        reason = census.reason;
    }
    throw new Error(reason);
}
