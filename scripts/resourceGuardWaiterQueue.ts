import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isSameProcess, type ProcessTreeHost } from './resourceGuardProcessTree.ts';

const queueName = 'sourdaw-validation.queue';

export type WaiterRecord = {
    token: string;
    pid: number;
    cwd: string;
    command: string;
    startedAt: string;
    processStartedAt: string;
    sequence: number;
    enqueuedAt: number;
    requiredRssBytes: number;
    memoryReserveBytes: number;
};

export type LiveWaiter = {
    owner: WaiterRecord;
    path: string;
};

export type ParsedWaiter = { status: 'valid'; waiter: WaiterRecord } | { status: 'invalid'; reason: string };

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function resourceQueueRoot(root: string): string {
    return join(root, queueName);
}

export function writeWaiter(path: string, waiter: WaiterRecord): void {
    const candidate = `${path}.candidate-${randomUUID()}`;
    try {
        writeFileSync(candidate, `${JSON.stringify(waiter, null, 2)}\n`, 'utf8');
        renameSync(candidate, path);
    } catch (error) {
        rmSync(candidate, { force: true });
        throw error;
    }
}

export function removeWaiter(path: string): void {
    rmSync(path, { force: true });
}

export function compareWaiters(a: WaiterRecord, b: WaiterRecord): number {
    return a.sequence - b.sequence || a.enqueuedAt - b.enqueuedAt || a.token.localeCompare(b.token);
}

export function waiterFitsIdleHost(waiter: WaiterRecord, hostCapacityBytes: number): boolean {
    return waiter.memoryReserveBytes + waiter.requiredRssBytes < hostCapacityBytes;
}

// Longer than almost every guarded run, so small runs keep flowing past a big waiter; later arrivals
// can keep that waiter out for no longer than this window plus the runs already admitted.
export const waiterPassWindowMs = 10 * 60_000;

export function admissionNeedBytes(
    memoryReserveBytes: number,
    requiredRssBytes: number,
    activeHeadroomBytes: number
): number {
    return memoryReserveBytes + requiredRssBytes + activeHeadroomBytes;
}

export type AdmissionMoment = { availableBytes: number; activeHeadroomBytes: number; now: number };

function waiterHoldsLine(waiter: WaiterRecord, moment: AdmissionMoment): boolean {
    const couldStartNow =
        moment.availableBytes >=
        admissionNeedBytes(waiter.memoryReserveBytes, waiter.requiredRssBytes, moment.activeHeadroomBytes);
    // An absolute age bounds how long a wall clock stepped backwards can hold the pass window open.
    const queuedForPassWindow = Math.abs(moment.now - waiter.enqueuedAt) >= waiterPassWindowMs;
    return couldStartNow || queuedForPassWindow;
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFinitePositive(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegative(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function optionalString(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

export function parseWaiter(raw: string): ParsedWaiter {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return { status: 'invalid', reason: errorMessage(error) };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { status: 'invalid', reason: 'waiter record must be an object' };
    }
    const record = parsed as Record<string, unknown>;
    const token = record.token;
    const pid = record.pid;
    const waiterStartedAt = record.processStartedAt;
    const sequence = record.sequence;
    const enqueuedAt = record.enqueuedAt;
    const requiredRssBytes = record.requiredRssBytes;
    const memoryReserveBytes = record.memoryReserveBytes;
    if (!isNonEmptyString(token)) {
        return { status: 'invalid', reason: 'waiter token must be a non-empty string' };
    }
    if (!isPositiveSafeInteger(pid)) {
        return { status: 'invalid', reason: 'waiter pid must be a positive safe integer' };
    }
    if (!isNonEmptyString(waiterStartedAt)) {
        return { status: 'invalid', reason: 'waiter processStartedAt must be a non-empty string' };
    }
    if (!isPositiveSafeInteger(sequence)) {
        return { status: 'invalid', reason: 'waiter sequence must be a positive safe integer' };
    }
    if (typeof enqueuedAt !== 'number' || !Number.isFinite(enqueuedAt)) {
        return { status: 'invalid', reason: 'waiter enqueuedAt must be a finite number' };
    }
    if (!isFinitePositive(requiredRssBytes)) {
        return { status: 'invalid', reason: 'waiter requiredRssBytes must be a positive finite number' };
    }
    if (!isFiniteNonNegative(memoryReserveBytes)) {
        return { status: 'invalid', reason: 'waiter memoryReserveBytes must be a non-negative finite number' };
    }
    return {
        status: 'valid',
        waiter: {
            token,
            pid,
            cwd: optionalString(record.cwd),
            command: optionalString(record.command),
            startedAt: optionalString(record.startedAt),
            processStartedAt: waiterStartedAt,
            sequence,
            enqueuedAt,
            requiredRssBytes,
            memoryReserveBytes,
        },
    };
}

export function liveWaiters(queueRoot: string, host: ProcessTreeHost): LiveWaiter[] {
    if (!existsSync(queueRoot)) {
        return [];
    }
    const live: LiveWaiter[] = [];
    for (const entry of readdirSync(queueRoot, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) {
            continue;
        }
        const path = join(queueRoot, entry.name);
        let raw: string;
        try {
            raw = readFileSync(path, 'utf8');
        } catch {
            continue;
        }
        const parsed = parseWaiter(raw);
        if (parsed.status !== 'valid') {
            removeWaiter(path);
            continue;
        }
        const waiter = parsed.waiter;
        if (!isSameProcess(waiter.pid, waiter.processStartedAt, host)) {
            removeWaiter(path);
            continue;
        }
        live.push({ owner: waiter, path });
    }
    live.sort((a, b) => compareWaiters(a.owner, b.owner));
    return live;
}

export function blockingWaitersAhead(
    waiters: readonly LiveWaiter[],
    selfToken: string,
    selfWaiter: WaiterRecord | undefined,
    hostCapacityBytes: number,
    moment: AdmissionMoment
): LiveWaiter[] {
    return waiters.filter(
        (entry) =>
            entry.owner.token !== selfToken &&
            (selfWaiter === undefined || compareWaiters(entry.owner, selfWaiter) < 0) &&
            waiterFitsIdleHost(entry.owner, hostCapacityBytes) &&
            waiterHoldsLine(entry.owner, moment)
    );
}

export function nextWaiterSequence(waiters: readonly LiveWaiter[]): number {
    return waiters.reduce((max, entry) => Math.max(max, entry.owner.sequence), 0) + 1;
}

export function formatQueueWaitMessage(blockingWaiters: readonly LiveWaiter[], availableBytes: number): string {
    const oldestBlocker = blockingWaiters[0];
    if (oldestBlocker === undefined) {
        return `waiting for validation queue: ${blockingWaiters.length} older waiter(s) ahead (${Math.floor(availableBytes / 1024 ** 2)} MiB available)`;
    }
    const oldestNeedMiB = Math.ceil(
        (oldestBlocker.owner.memoryReserveBytes + oldestBlocker.owner.requiredRssBytes) / 1024 ** 2
    );
    return `waiting for validation queue: ${blockingWaiters.length} older waiter(s) ahead (oldest needs ${oldestNeedMiB} MiB, ${Math.floor(availableBytes / 1024 ** 2)} MiB available)`;
}

export type QueueRequest = {
    queueRoot: string;
    waiterPath: string;
    token: string;
    owner: Pick<WaiterRecord, 'pid' | 'cwd' | 'command' | 'startedAt' | 'processStartedAt'>;
    requiredRssBytes: number;
    memoryReserveBytes: number;
    waiters: readonly LiveWaiter[];
    queued: WaiterRecord | undefined;
};

// Keeps the run's place in the queue: a run with no record gets one at the back, and a record that is
// missing from the queue directory is written again with its existing sequence and enqueue time.
export function queueWaiter(request: QueueRequest): WaiterRecord {
    if (request.queued !== undefined && request.waiters.some((entry) => entry.owner.token === request.token)) {
        return request.queued;
    }
    const record = request.queued ?? {
        token: request.token,
        pid: request.owner.pid,
        cwd: request.owner.cwd,
        command: request.owner.command,
        startedAt: request.owner.startedAt,
        processStartedAt: request.owner.processStartedAt,
        sequence: nextWaiterSequence(request.waiters),
        enqueuedAt: Date.now(),
        requiredRssBytes: request.requiredRssBytes,
        memoryReserveBytes: request.memoryReserveBytes,
    };
    mkdirSync(request.queueRoot, { recursive: true });
    writeWaiter(request.waiterPath, record);
    return record;
}

export function formatAdmissionWaitMessage(
    blockingWaiters: readonly LiveWaiter[],
    availableBytes: number,
    requiredAvailableBytes: number
): string {
    if (availableBytes < requiredAvailableBytes || blockingWaiters.length === 0) {
        return `waiting for validation capacity: need ${Math.ceil(requiredAvailableBytes / 1024 ** 2)} MiB, ${Math.floor(availableBytes / 1024 ** 2)} MiB available`;
    }
    return formatQueueWaitMessage(blockingWaiters, availableBytes);
}
