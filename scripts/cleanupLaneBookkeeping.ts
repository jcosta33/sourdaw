import { createHash } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    fsyncSync,
    lstatSync,
    openSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
    type Stats,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { canonicalDestination, isCustomCleanupPath, readCustomLaneId } from './customLanePath.ts';
import { unsafeCredentialReason } from './evidenceSafety.ts';
import { REQUIRED_REPOSITORY } from './githubAppIdentity.ts';
import { folderIsAbsent, isCanonicalOrAbsentPath } from './laneOperationProbe.ts';
import { guardFailureReceiptPath, parseGuardFailureReceipt, type GuardFailureReceipt } from './prContract.ts';
import {
    inside,
    laneIdentity,
    LaneSafetyRefusal,
    sameLaneIdentity,
    type LaneIdentity,
    type Worktree,
} from './removeLane.ts';
import { clearGuardFailureReceiptIfUnchanged } from './resourceGuard.ts';

import type { CleanupOutcome, CleanupPort, CleanupRecord } from './cleanupLanes.ts';

export type GuardReceiptFingerprint = { hash: string; dev: number; ino: number; birthtimeMs: number };
export const REPLACED_IDENTITY_REASON = 'queued worktree identity was replaced; old bookkeeping authority retired';

type CleanupFile = { bytes: Buffer; stat: Stats };

function canonicalCleanupParent(path: string): boolean {
    const parent = dirname(path);
    let stat: Stats;
    try {
        stat = lstatSync(parent);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return false;
        }
        throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(parent) !== parent) {
        throw new Error('cleanup file parent is not canonical');
    }
    return true;
}

function checkedCleanupFile(fd: number, path: string): Stats {
    const stat = fstatSync(fd);
    const current = lstatSync(path);
    if (
        !stat.isFile() ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        stat.dev !== current.dev ||
        stat.ino !== current.ino ||
        stat.birthtimeMs !== current.birthtimeMs ||
        realpathSync(dirname(path)) !== dirname(path)
    ) {
        throw new Error('cleanup file is not regular at its canonical path or changed during inspection');
    }
    return stat;
}

export function readCleanupFile(path: string): CleanupFile | undefined {
    if (!(constants.O_NOFOLLOW > 0) || !(constants.O_NONBLOCK > 0)) {
        throw new Error('cleanup file no-follow nonblocking inspection is unavailable');
    }
    if (!canonicalCleanupParent(path)) {
        return undefined;
    }
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return undefined;
        }
        throw error;
    }
    try {
        const stat = checkedCleanupFile(fd, path);
        const bytes = readFileSync(fd);
        const after = checkedCleanupFile(fd, path);
        if (stat.size !== after.size || stat.mtimeMs !== after.mtimeMs || stat.ctimeMs !== after.ctimeMs) {
            throw new Error('cleanup file changed during inspection');
        }
        return { bytes, stat };
    } finally {
        closeSync(fd);
    }
}

function exclusiveExclusionFile(fd: number, path: string): void {
    const descriptor = fstatSync(fd);
    const current = lstatSync(path);
    if (
        !descriptor.isFile() ||
        descriptor.nlink !== 1 ||
        !current.isFile() ||
        current.isSymbolicLink() ||
        current.nlink !== 1 ||
        current.dev !== descriptor.dev ||
        current.ino !== descriptor.ino ||
        realpathSync(dirname(path)) !== dirname(path)
    ) {
        throw new Error('cleanup Git exclusion file is not exclusively owned at its registered path');
    }
}

export function ensureCleanupExclusionFile(path: string): void {
    if (!(constants.O_NOFOLLOW > 0)) {
        throw new Error('cleanup Git exclusion no-follow inspection is unavailable');
    }
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
        exclusiveExclusionFile(fd, path);
        const previous = readFileSync(fd, 'utf8');
        const entry = '/.agents/lane-cleanup/';
        if (previous.split(/\r?\n/).includes(entry)) {
            return;
        }
        // Append only to this still-private descriptor; never replace the file or follow a new path.
        exclusiveExclusionFile(fd, path);
        writeFileSync(fd, `${previous === '' || previous.endsWith('\n') ? '' : '\n'}${entry}\n`);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
}

function fingerprint(file: CleanupFile): GuardReceiptFingerprint {
    const hash = createHash('sha256').update(file.bytes).digest('hex');
    return { hash, dev: file.stat.dev, ino: file.stat.ino, birthtimeMs: file.stat.birthtimeMs };
}

function guardReceiptFingerprint(path: string): GuardReceiptFingerprint | null {
    const file = readCleanupFile(path);
    return file === undefined ? null : fingerprint(file);
}

function guardReceiptBelongsToCustomLane(receipt: GuardFailureReceipt, identity: LaneIdentity): boolean {
    return (
        receipt.lane === identity.customLaneId &&
        receipt.headSha === identity.head &&
        receipt.branch === identity.branch &&
        receipt.cwd !== undefined &&
        inside(identity.path, receipt.cwd)
    );
}

export function ownedGuardReceipt(primaryRoot: string, identity: LaneIdentity): GuardReceiptFingerprint | null {
    const laneName = identity.customLaneId ?? basename(identity.path);
    const path = guardFailureReceiptPath(primaryRoot, laneName);
    const file = readCleanupFile(path);
    if (file === undefined) {
        return null;
    }
    const receipt = parseGuardFailureReceipt(file.bytes.toString('utf8'), path);
    let matchesIdentity: boolean;
    if (identity.customLaneId !== undefined) {
        matchesIdentity = guardReceiptBelongsToCustomLane(receipt, identity);
    } else {
        matchesIdentity =
            receipt.headSha === identity.head &&
            (identity.branch === undefined || receipt.branch === identity.branch) &&
            (receipt.cwd === undefined || receipt.cwd === identity.path);
    }
    return matchesIdentity ? fingerprint(file) : null;
}

export function removedWorktreeAbsent(record: CleanupRecord, port: CleanupPort): boolean {
    const path = record.identity.path;
    let safe: boolean;
    if (record.identity.customLaneId === undefined) {
        const roots = ['worktrees', 'review-worktrees'].map((name) => join(record.primaryRoot, '.agents', name));
        const managed = roots.some((root) => path !== root && inside(root, path));
        const parent = dirname(path);
        safe = managed && isCanonicalOrAbsentPath(parent);
    } else {
        safe = isCustomCleanupPath(record.primaryRoot, path, record.identity.customLaneId);
    }
    if (!safe) {
        throw new LaneSafetyRefusal('queued worktree removal path is not canonical within managed roots');
    }
    if (port.removal.worktrees().some((lane) => lane.path === path)) {
        return false;
    }
    try {
        lstatSync(path);
        return false;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
            return true;
        }
        throw error;
    }
}

export function finishRemovedWorktree(record: CleanupRecord, port: CleanupPort): string {
    if (!removedWorktreeAbsent(record, port)) {
        delete record.removal;
        throw new LaneSafetyRefusal('queued worktree removal path was reused; preserving its bookkeeping');
    }
    const completed = 'worktree absent from filesystem and registry; removal bookkeeping completed';
    const expected = record.removal?.guardFailure;
    const laneName = record.identity.customLaneId ?? basename(record.identity.path);
    const path = guardFailureReceiptPath(record.primaryRoot, laneName);
    if (expected === undefined || expected === null) {
        return 'worktree absent from filesystem and registry; unbound guard bookkeeping preserved';
    }
    const file = readCleanupFile(path);
    if (file === undefined) {
        return completed;
    }
    if (JSON.stringify(fingerprint(file)) !== JSON.stringify(expected)) {
        return 'worktree absent from filesystem and registry; newer guard bookkeeping preserved';
    }
    const receipt = parseGuardFailureReceipt(file.bytes.toString('utf8'), path);
    if (record.identity.customLaneId !== undefined && !guardReceiptBelongsToCustomLane(receipt, record.identity)) {
        return 'worktree absent from filesystem and registry; unbound guard bookkeeping preserved';
    }
    const replaced = 'guard bookkeeping changed during removal cleanup';
    const result = clearGuardFailureReceiptIfUnchanged(record.primaryRoot, laneName, receipt, {
        rmSync: (claimed, options) => {
            // The native receipt helper claims atomically; recheck file identity and bytes on that
            // claim too, so a concurrent replacement never spends this old cleanup authority.
            if (
                typeof claimed !== 'string' ||
                !removedWorktreeAbsent(record, port) ||
                JSON.stringify(guardReceiptFingerprint(claimed)) !== JSON.stringify(expected)
            ) {
                throw new Error(replaced);
            }
            rmSync(claimed, options);
        },
    });
    if (result.status === 'error') {
        // The receipt helper relays the claim callback's throw as a bare message. Only that exact
        // refusal, with the claim restored, is lane state; anything else is an inspection failure.
        throw result.message === replaced ? new LaneSafetyRefusal(replaced) : new Error(result.message);
    }
    return result.status === 'mismatch' ? 'worktree absent; changed guard bookkeeping preserved' : completed;
}

export function cleanupFailureReason(error: unknown): string {
    const message = (error instanceof Error ? error.message : String(error))
        .replaceAll(/[\r\n\u2028\u2029]/g, ' ')
        .trim();
    if (unsafeCredentialReason(message) !== undefined) {
        return 'inspection failed (private details withheld)';
    }
    return message.slice(0, 512);
}

export function cleanupBackoff(attempts: number): number {
    return Math.min(24 * 60 * 60_000, 5 * 60_000 * 2 ** Math.min(9, Math.max(0, attempts - 1)));
}

/** Only exact registered roots qualify; symlink aliases do not expand automatic deletion authority. */
export function cleanupCandidate(primaryRoot: string, lane: Worktree): boolean {
    if (lane.path === primaryRoot || lane.bare || lane.prunable) {
        return false;
    }
    for (const name of ['worktrees', 'review-worktrees']) {
        const root = join(primaryRoot, '.agents', name);
        if (lane.path === root || !inside(root, lane.path) || relative(root, lane.path).split('/').includes('..')) {
            continue;
        }
        const canonicalLane = folderIsAbsent(lane.path) ? canonicalDestination(lane.path) : realpathSync(lane.path);
        const canonicalRoot = folderIsAbsent(root) ? canonicalDestination(root) : realpathSync(root);
        if (canonicalLane === lane.path && canonicalRoot === root) {
            return (
                name === 'worktrees' ||
                (lane.detached && lane.branch === undefined && relative(root, lane.path).split('/').length === 1)
            );
        }
    }
    return readCustomLaneId(primaryRoot, lane.path) !== undefined;
}

function queueCleanupCandidates(
    port: CleanupPort,
    primaryRoot: string,
    save: (record: CleanupRecord) => void,
    registered: Worktree[],
    records: CleanupRecord[],
    onlyHead?: string
): { candidates: CleanupRecord[]; outcomes: CleanupOutcome[] } {
    const candidates: CleanupRecord[] = [];
    const outcomes: CleanupOutcome[] = [];
    for (const lane of registered) {
        if (onlyHead !== undefined && lane.head !== onlyHead) {
            continue;
        }
        let identity: LaneIdentity;
        try {
            if (!cleanupCandidate(primaryRoot, lane)) {
                port.log(`protected ${lane.path}: outside managed cleanup roots or no removable worktree`);
                continue;
            }
            identity = laneIdentity(
                lane,
                readCustomLaneId(primaryRoot, lane.path),
                port.removal.administrationDirectory
            );
        } catch (error) {
            const reason = cleanupFailureReason(error);
            outcomes.push({ lane: lane.path, status: 'protected', reason });
            port.log(`protected ${lane.path}: ${reason}`);
            continue;
        }
        const record = records.find((item) => sameLaneIdentity(item.identity, identity));
        // A different registered directory or HEAD never inherits a stale cleanup request.
        const reused = records.some(
            (item) => item.identity.path === lane.path && !sameLaneIdentity(item.identity, identity)
        );
        if (record?.status === 'reconciled') {
            outcomes.push({ lane: record.identity.path, status: record.status, reason: record.reason });
            continue;
        }
        const current: CleanupRecord = record ?? {
            version: 1,
            repository: REQUIRED_REPOSITORY,
            primaryRoot,
            identity,
            status: 'pending',
            attempts: 0,
            nextAttemptAt: 0,
            reason: 'awaiting live merged-head and inactivity proof',
        };
        if (onlyHead !== undefined && record !== undefined && record.status !== 'removed') {
            current.nextAttemptAt = 0;
        }
        if (reused && record === undefined) {
            current.status = 'protected';
            current.reason =
                'registered path or HEAD replaced a previous cleanup identity; awaiting independent fresh proof';
            current.nextAttemptAt = port.now() + cleanupBackoff(1);
        }
        save(current);
        candidates.push(current);
    }
    return { candidates, outcomes };
}

function retireReplacedRecord(
    save: (record: CleanupRecord) => void,
    record: CleanupRecord,
    detail?: string
): CleanupOutcome {
    delete record.removal;
    record.status = 'protected';
    record.reason = REPLACED_IDENTITY_REASON;
    if (detail !== undefined) {
        record.reason += `: ${detail}`;
    }
    save(record);
    return { lane: record.identity.path, status: record.status, reason: record.reason };
}

function queueUnregisteredRecords(
    records: CleanupRecord[],
    registered: Worktree[],
    candidates: CleanupRecord[],
    outcomes: CleanupOutcome[],
    save: (record: CleanupRecord) => void,
    onlyHead?: string
): void {
    for (const record of records) {
        if (
            record.status === 'removed' ||
            record.status === 'reconciled' ||
            (onlyHead !== undefined && record.identity.head !== onlyHead) ||
            candidates.some((current) => sameLaneIdentity(current.identity, record.identity))
        ) {
            continue;
        }
        if (registered.some((lane) => lane.path === record.identity.path)) {
            // Seeing a replacement permanently retires the old receipt authority, even if that
            // replacement later disappears before another scan.
            outcomes.push(retireReplacedRecord(save, record));
            continue;
        }
        candidates.push(record);
    }
}

function selectQueuedRecords(
    port: CleanupPort,
    primaryRoot: string,
    save: (record: CleanupRecord) => void,
    registered: Worktree[],
    records: CleanupRecord[]
): { candidates: CleanupRecord[]; outcomes: CleanupOutcome[] } {
    const candidates: CleanupRecord[] = [];
    const outcomes: CleanupOutcome[] = [];
    for (const record of records) {
        if (record.status === 'removed' || record.status === 'reconciled') {
            continue;
        }
        const lane = registered.find((entry) => entry.path === record.identity.path);
        if (lane !== undefined) {
            let current: LaneIdentity;
            try {
                if (!cleanupCandidate(primaryRoot, lane)) {
                    throw new Error('queued worktree is outside managed cleanup roots');
                }
                current = laneIdentity(
                    lane,
                    readCustomLaneId(primaryRoot, lane.path),
                    port.removal.administrationDirectory
                );
            } catch (error) {
                const outcome = retireReplacedRecord(save, record, cleanupFailureReason(error));
                outcomes.push(outcome);
                port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
                continue;
            }
            if (!sameLaneIdentity(current, record.identity)) {
                const outcome = retireReplacedRecord(save, record);
                outcomes.push(outcome);
                port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
                continue;
            }
        }
        const fingerprint = record.removal?.guardFailure;
        if (lane === undefined && fingerprint !== undefined && fingerprint !== null) {
            let absent: boolean;
            try {
                absent = folderIsAbsent(record.identity.path);
            } catch (error) {
                const outcome = retireReplacedRecord(save, record, cleanupFailureReason(error));
                outcomes.push(outcome);
                port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
                continue;
            }
            if (!absent) {
                retireReplacedRecord(save, record, 'unregistered path is present');
            }
        }
        candidates.push(record);
    }
    return { candidates, outcomes };
}

export type CleanupSelection = { kind: 'discovery'; onlyHead?: string } | { kind: 'queued' };

export function collectCleanupRecords(
    port: CleanupPort,
    primaryRoot: string,
    registered: Worktree[],
    records: CleanupRecord[],
    selection: CleanupSelection,
    save: (record: CleanupRecord) => void
): { candidates: CleanupRecord[]; outcomes: CleanupOutcome[]; replaced: CleanupOutcome[] } {
    if (selection.kind === 'queued') {
        return { ...selectQueuedRecords(port, primaryRoot, save, registered, records), replaced: [] };
    }
    const { candidates, outcomes } = queueCleanupCandidates(
        port,
        primaryRoot,
        save,
        registered,
        records,
        selection.onlyHead
    );
    const replaced: CleanupOutcome[] = [];
    queueUnregisteredRecords(records, registered, candidates, replaced, save, selection.onlyHead);
    return { candidates, outcomes, replaced };
}
