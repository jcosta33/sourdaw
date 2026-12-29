import { randomUUID } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import {
    largestGrantableRssBytes,
    profiles,
} from '../resourceGuardBudgets.ts';
import {
    createProcessTreeState,
    isSameProcess,
    sampleProcessTree,
    type ProcessTreeHost,
    type ProcessTreeState,
} from '../resourceGuardProcessTree.ts';
import {
    errorMessage,
    isRecord,
    type ReservationOwner,
    type ReservationRecord,
    type ReservationState,
} from './contracts.ts';
import { processTreeHost } from './process-census.ts';

const reservationName = 'sourdaw-validation.reservations';

class MalformedReservationError extends Error {}

function isOptionalString(value: unknown): value is string | undefined {
    return value === undefined || typeof value === 'string';
}

function isOptionalNumber(value: unknown): value is number | undefined {
    return value === undefined || typeof value === 'number';
}

function parseReservationOwner(text: string): ReservationOwner {
    const value: unknown = JSON.parse(text);
    if (
        !isRecord(value) ||
        typeof value.token !== 'string' ||
        typeof value.pid !== 'number' ||
        typeof value.cwd !== 'string' ||
        typeof value.command !== 'string' ||
        typeof value.startedAt !== 'string' ||
        typeof value.processStartedAt !== 'string' ||
        typeof value.reservedRssBytes !== 'number' ||
        !isOptionalString(value.processToken) ||
        !isOptionalNumber(value.orphanUntil)
    ) {
        throw new MalformedReservationError('validation reservation owner is malformed');
    }
    const owner: ReservationOwner = {
        token: value.token,
        pid: value.pid,
        cwd: value.cwd,
        command: value.command,
        startedAt: value.startedAt,
        processStartedAt: value.processStartedAt,
        reservedRssBytes: value.reservedRssBytes,
    };
    if (value.processToken !== undefined) {
        owner.processToken = value.processToken;
    }
    if (value.orphanUntil !== undefined) {
        owner.orphanUntil = value.orphanUntil;
    }
    return owner;
}

export function readReservation(path: string): ReservationOwner {
    return parseReservationOwner(readFileSync(path, 'utf8'));
}

export function writeReservation(path: string, owner: ReservationOwner): void {
    const candidate = `${path}.candidate-${randomUUID()}`;
    writeFileSync(candidate, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    renameSync(candidate, path);
}

function reservationStatePrefix(path: string): string {
    return `${path.slice(0, -'.json'.length)}.state.`;
}

function parseTrackedProcesses(value: unknown): Array<{ pid: number; startedAt?: string }> | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new MalformedReservationError('validation reservation tracked processes are malformed');
    }
    return value.map((entry) => {
        if (!isRecord(entry) || typeof entry.pid !== 'number' || !isOptionalString(entry.startedAt)) {
            throw new MalformedReservationError('validation reservation tracked processes are malformed');
        }
        const tracked: { pid: number; startedAt?: string } = { pid: entry.pid };
        if (entry.startedAt !== undefined) {
            tracked.startedAt = entry.startedAt;
        }
        return tracked;
    });
}

function parseInvalidatedProcesses(value: unknown): Array<{ pid: number; startedAt: string }> | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new MalformedReservationError('validation reservation invalidated processes are malformed');
    }
    return value.map((entry) => {
        if (!isRecord(entry) || typeof entry.pid !== 'number' || typeof entry.startedAt !== 'string') {
            throw new MalformedReservationError('validation reservation invalidated processes are malformed');
        }
        return { pid: entry.pid, startedAt: entry.startedAt };
    });
}

function parsePendingProcesses(
    value: unknown
): Array<{ pid: number; startedAt: string; replacementStartedAt?: string }> | undefined {
    if (value === undefined) {
        return undefined;
    }
    if (!Array.isArray(value)) {
        throw new MalformedReservationError('validation reservation pending processes are malformed');
    }
    return value.map((entry) => {
        if (
            !isRecord(entry) ||
            typeof entry.pid !== 'number' ||
            typeof entry.startedAt !== 'string' ||
            !isOptionalString(entry.replacementStartedAt)
        ) {
            throw new MalformedReservationError('validation reservation pending processes are malformed');
        }
        const pending: { pid: number; startedAt: string; replacementStartedAt?: string } = {
            pid: entry.pid,
            startedAt: entry.startedAt,
        };
        if (entry.replacementStartedAt !== undefined) {
            pending.replacementStartedAt = entry.replacementStartedAt;
        }
        return pending;
    });
}

function parseReservationState(text: string): ReservationState {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value) || typeof value.recordedAt !== 'number' || typeof value.processToken !== 'string') {
        throw new MalformedReservationError('validation reservation state is malformed');
    }
    const state: ReservationState = {
        recordedAt: value.recordedAt,
        processToken: value.processToken,
    };
    if (value.childPid !== undefined) {
        if (typeof value.childPid !== 'number') {
            throw new MalformedReservationError('validation reservation child state is malformed');
        }
        state.childPid = value.childPid;
    }
    if (value.childStartedAt !== undefined) {
        if (typeof value.childStartedAt !== 'string') {
            throw new MalformedReservationError('validation reservation child state is malformed');
        }
        state.childStartedAt = value.childStartedAt;
    }
    const trackedProcesses = parseTrackedProcesses(value.trackedProcesses);
    if (trackedProcesses !== undefined) {
        state.trackedProcesses = trackedProcesses;
    }
    const invalidatedProcesses = parseInvalidatedProcesses(value.invalidatedProcesses);
    if (invalidatedProcesses !== undefined) {
        state.invalidatedProcesses = invalidatedProcesses;
    }
    const pendingProcesses = parsePendingProcesses(value.pendingProcesses);
    if (pendingProcesses !== undefined) {
        state.pendingProcesses = pendingProcesses;
    }
    return state;
}

function readReservationState(path: string): ReservationState | undefined {
    const prefix = reservationStatePrefix(path);
    let latest: ReservationState | undefined;
    for (const name of readdirSync(dirname(path))) {
        const statePath = join(dirname(path), name);
        if (!statePath.startsWith(prefix) || !statePath.endsWith('.json')) {
            continue;
        }
        try {
            const state = parseReservationState(readFileSync(statePath, 'utf8'));
            if (latest === undefined || state.recordedAt > latest.recordedAt) {
                latest = state;
            }
        } catch {
            continue;
        }
    }
    return latest;
}

export function writeReservationState(path: string, state: Omit<ReservationState, 'recordedAt'>): void {
    const statePath = `${reservationStatePrefix(path)}${Date.now()}-${randomUUID()}.json`;
    const candidate = `${statePath}.candidate`;
    writeFileSync(candidate, `${JSON.stringify({ ...state, recordedAt: Date.now() }, null, 2)}\n`, 'utf8');
    renameSync(candidate, statePath);
    const prefix = reservationStatePrefix(path);
    for (const name of readdirSync(dirname(path))) {
        const previousPath = join(dirname(path), name);
        if (previousPath !== statePath && previousPath.startsWith(prefix)) {
            rmSync(previousPath, { force: true });
        }
    }
}

export function removeReservation(path: string): void {
    rmSync(path, { force: true });
    const prefix = reservationStatePrefix(path);
    for (const name of readdirSync(dirname(path))) {
        const statePath = join(dirname(path), name);
        if (statePath.startsWith(prefix)) {
            rmSync(statePath, { force: true });
        }
    }
}

export function reservationWithState(path: string): ReservationRecord {
    return { ...readReservation(path), ...readReservationState(path) };
}

export function reservationProcessTree(owner: ReservationRecord): ProcessTreeState {
    const tracked = new Map<number, string | undefined>();
    for (const processIdentity of owner.trackedProcesses ?? []) {
        tracked.set(processIdentity.pid, processIdentity.startedAt);
    }
    if (owner.childPid !== undefined && owner.childStartedAt !== undefined && !tracked.has(owner.childPid)) {
        tracked.set(owner.childPid, owner.childStartedAt);
    }
    return createProcessTreeState(tracked, owner);
}

function reservationTreeRssBytes(owner: ReservationRecord, tree: ProcessTreeState, host: ProcessTreeHost) {
    if (tree.identities.size > 0 || owner.childPid !== undefined) {
        return sampleProcessTree(owner.childPid ?? -1, tree, owner.processToken ?? 'unowned', host);
    }
    if (owner.processToken === undefined || host.platform() === 'win32') {
        return 0;
    }
    const rows = host.processTable(owner.processToken);
    if (rows === undefined) {
        return undefined;
    }
    return rows.filter((row) => row.sessionOwned).reduce((total, row) => total + row.rssBytes, 0);
}

export function reservationRssBytes(
    owner: ReservationRecord,
    host: ProcessTreeHost = processTreeHost
): number | undefined {
    return reservationTreeRssBytes(owner, reservationProcessTree(owner), host);
}

function reservationProcessesAlive(owner: ReservationRecord, host: ProcessTreeHost): boolean {
    if (isSameProcess(owner.pid, owner.processStartedAt, host)) {
        return true;
    }
    const tree = reservationProcessTree(owner);
    let childStartedAt = owner.childStartedAt;
    if (owner.childPid !== undefined) {
        childStartedAt = tree.identities.get(owner.childPid) ?? owner.childStartedAt;
    }
    const childRetired =
        owner.childPid !== undefined &&
        childStartedAt !== undefined &&
        tree.invalidated.get(owner.childPid)?.has(childStartedAt) === true;
    return owner.childPid !== undefined && !childRetired && isSameProcess(owner.childPid, childStartedAt, host);
}

export function reservationIsLive(owner: ReservationRecord, host: ProcessTreeHost = processTreeHost): boolean {
    if (reservationProcessesAlive(owner, host)) {
        return true;
    }
    const tree = reservationProcessTree(owner);
    const rssBytes = reservationTreeRssBytes(owner, tree, host);
    if (rssBytes === undefined) {
        return true;
    }
    return rssBytes > 0;
}

const longestProfileTimeoutMs = Math.max(...Object.values(profiles).map((profile) => profile.timeoutMs));
export const staleUnreadableReservationMs = longestProfileTimeoutMs * 2;

type ReservationProbe =
    | { status: 'live'; owner: ReservationRecord }
    | { status: 'dead' }
    | { status: 'unusable'; reason: string };

function probeReservation(path: string, host: ProcessTreeHost): ReservationProbe {
    try {
        const owner = reservationWithState(path);
        if (!reservationIsLive(owner, host)) {
            return { status: 'dead' };
        }
        reservationProcessTree(owner);
        return { status: 'live', owner };
    } catch (error) {
        return { status: 'unusable', reason: errorMessage(error) };
    }
}

function unreadableReservationOwner(path: string): ReservationRecord {
    return {
        token: basename(path, '.json'),
        pid: 0,
        cwd: '',
        command: 'unreadable reservation',
        startedAt: '',
        processStartedAt: '',
        reservedRssBytes: largestGrantableRssBytes,
    };
}

function reservationFileIsStale(path: string): boolean {
    try {
        return Math.abs(Date.now() - statSync(path).mtimeMs) > staleUnreadableReservationMs;
    } catch {
        return false;
    }
}

export function liveReservations(root: string, host: ProcessTreeHost): Array<{ owner: ReservationRecord; path: string }> {
    mkdirSync(root, { recursive: true });
    const live: Array<{ owner: ReservationRecord; path: string }> = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        const name = entry.name;
        if (!entry.isFile() || !name.endsWith('.json') || name.includes('.state.')) {
            continue;
        }
        const path = join(root, name);
        const probe = probeReservation(path, host);
        if (probe.status === 'live') {
            live.push({ owner: probe.owner, path });
        } else if (probe.status === 'dead') {
            removeReservation(path);
        } else if (reservationFileIsStale(path)) {
            removeReservation(path);
        } else if (existsSync(path)) {
            live.push({ owner: unreadableReservationOwner(path), path });
        }
    }
    return live;
}

export function resourceReservationRoot(root: string): string {
    return join(root, reservationName);
}
