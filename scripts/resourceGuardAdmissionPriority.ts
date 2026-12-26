import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { observeProcessIdentity, type ProcessTreeHost } from './resourceGuardProcessTree.ts';

type Owner = { token: string; pid: number; processStartedAt: string; reservedRssBytes: number };
type Priority = Owner & { reserveBytes: number; issuedAt: number };
type Reservation = { owner: Owner; path: string };

const ageMs = 10 * 60_000;
const windowMs = 120_000;
const intervalMs = 30_000;

type ReportFailure = () => void;

function parsePriority(value: unknown): Priority | undefined {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const record = value as Record<string, unknown>;
    if (
        typeof record.token !== 'string' ||
        !record.token ||
        typeof record.pid !== 'number' ||
        !Number.isSafeInteger(record.pid) ||
        record.pid <= 0 ||
        typeof record.processStartedAt !== 'string' ||
        !record.processStartedAt ||
        typeof record.reservedRssBytes !== 'number' ||
        !Number.isSafeInteger(record.reservedRssBytes) ||
        record.reservedRssBytes <= 0 ||
        typeof record.reserveBytes !== 'number' ||
        !Number.isSafeInteger(record.reserveBytes) ||
        record.reserveBytes < 0 ||
        typeof record.issuedAt !== 'number' ||
        !Number.isSafeInteger(record.issuedAt)
    ) {
        return undefined;
    }
    return {
        token: record.token,
        pid: record.pid,
        processStartedAt: record.processStartedAt,
        reservedRssBytes: record.reservedRssBytes,
        reserveBytes: record.reserveBytes,
        issuedAt: record.issuedAt,
    };
}

function readPriority(path: string, reportFailure: ReportFailure): Priority | undefined {
    try {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = fstatSync(fd);
            if (!stat.isFile() || stat.size > 4096) {
                reportFailure();
                return undefined;
            }
            const bytes = Buffer.alloc(4097);
            const length = readSync(fd, bytes, 0, bytes.length, 0);
            if (length > 4096) {
                reportFailure();
                return undefined;
            }
            const value: unknown = JSON.parse(bytes.subarray(0, length).toString('utf8'));
            const priority = parsePriority(value);
            if (priority === undefined) {
                reportFailure();
            }
            return priority;
        } finally {
            closeSync(fd);
        }
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
            reportFailure();
        }
        return undefined;
    }
}

function writePriority(path: string, priority: Priority, reportFailure: ReportFailure): void {
    const candidate = `${path}.${randomUUID()}.candidate`;
    try {
        writeFileSync(candidate, JSON.stringify(priority), { flag: 'wx', mode: 0o600 });
        renameSync(candidate, path);
    } catch {
        reportFailure();
        try {
            rmSync(candidate, { force: true });
        } catch {
            reportFailure();
        }
    }
}

function priorityReporter(onWait: ((message: string) => void) | undefined): ReportFailure {
    let reported = false;
    return () => {
        if (!reported) {
            onWait?.('validation priority unavailable; continuing with ordinary admission');
            reported = true;
        }
    };
}

function admissionHeadroom<ReservationOwner extends Owner>(
    reservations: Array<{ owner: ReservationOwner; path: string }>,
    sample: (owner: ReservationOwner) => number | undefined,
    exists: (path: string) => boolean
): number {
    let headroom = 0;
    for (const reservation of reservations) {
        const rss = sample(reservation.owner);
        if (rss === undefined) {
            if (exists(reservation.path)) {
                headroom += reservation.owner.reservedRssBytes;
            }
        } else {
            headroom += Math.max(0, reservation.owner.reservedRssBytes - rss);
        }
    }
    return headroom;
}

function readLivePriority(
    path: string,
    now: number,
    reservations: Reservation[],
    host: ProcessTreeHost,
    reportFailure: ReportFailure
): Priority | undefined {
    const priority = readPriority(path, reportFailure);
    if (
        priority === undefined ||
        priority.issuedAt > now ||
        now - priority.issuedAt > windowMs + 2 * intervalMs ||
        reservations.some(({ owner }) => owner.token === priority.token)
    ) {
        return undefined;
    }
    try {
        if (observeProcessIdentity(priority.pid, priority.processStartedAt, host).state === 'matching') {
            return priority;
        }
    } catch {
        reportFailure();
    }
    return undefined;
}

function requiredAdmissionBytes(input: {
    root: string;
    owner: Owner;
    reserveBytes: number;
    availableBytes: number;
    activeHeadroomBytes: number;
    waitedMs: number;
    reservations: Reservation[];
    host: ProcessTreeHost;
    reportFailure: ReportFailure;
}): number {
    const path = join(input.root, 'admission-priority');
    const now = Date.now();
    let priority = readLivePriority(path, now, input.reservations, input.host, input.reportFailure);

    const ordinary = input.reserveBytes + input.owner.reservedRssBytes + input.activeHeadroomBytes;
    const hardFits = input.availableBytes >= ordinary;
    const bareFits = input.availableBytes >= input.reserveBytes + input.owner.reservedRssBytes;
    const elapsed = priority === undefined ? undefined : now - priority.issuedAt;
    const canClaim =
        priority === undefined ||
        (elapsed !== undefined &&
            elapsed >= windowMs + intervalMs &&
            (priority.token !== input.owner.token || elapsed >= windowMs + 2 * intervalMs));
    if (!hardFits && bareFits && input.waitedMs >= ageMs && canClaim) {
        priority = { ...input.owner, reserveBytes: input.reserveBytes, issuedAt: now };
        writePriority(path, priority, input.reportFailure);
    }
    if (
        priority === undefined ||
        priority.token === input.owner.token ||
        now - priority.issuedAt >= windowMs ||
        input.availableBytes < priority.reserveBytes + priority.reservedRssBytes
    ) {
        return ordinary;
    }
    return (
        input.activeHeadroomBytes +
        Math.max(input.reserveBytes, priority.reserveBytes) +
        input.owner.reservedRssBytes +
        priority.reservedRssBytes
    );
}

function consumePriority(root: string, token: string, reportFailure: ReportFailure): void {
    const path = join(root, 'admission-priority');
    try {
        if (readPriority(path, reportFailure)?.token === token) {
            rmSync(path, { force: true });
        }
    } catch {
        reportFailure();
    }
}

export function createAdmissionPriority(onWait: ((message: string) => void) | undefined) {
    const startedWaitingAt = performance.now();
    const reportFailure = priorityReporter(onWait);
    return {
        requiredBytes<ReservationOwner extends Owner>(input: {
            root: string;
            owner: Owner;
            reserveBytes: number;
            availableBytes: number;
            reservations: Array<{ owner: ReservationOwner; path: string }>;
            host: ProcessTreeHost;
            sample: (owner: ReservationOwner) => number | undefined;
            exists: (path: string) => boolean;
        }): number {
            const activeHeadroomBytes = admissionHeadroom(input.reservations, input.sample, input.exists);
            return requiredAdmissionBytes({
                ...input,
                activeHeadroomBytes,
                waitedMs: performance.now() - startedWaitingAt,
                reportFailure,
            });
        },
        consume(root: string, token: string): void {
            consumePriority(root, token, reportFailure);
        },
    };
}
