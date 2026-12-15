import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readlinkSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
    type Stats,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';

function fail(message: string): never {
    throw new Error(message);
}

export const GUARD_FAILURES_DIR = '.agents/guard-failures';
export type GuardFailureReason = 'leak' | 'memory' | 'monitor' | 'pressure' | 'timeout';

export type GuardOriginalEvidence = {
    reason: GuardFailureReason;
    phase: 'ready' | 'spawning' | 'running' | 'unavailable';
    run: {
        token: string;
        supervisor: { pid: number; startedAt: string; startTicks?: number };
        directoryIdentity: string;
    } | null;
    process: 'exited' | 'unknown' | 'not-started';
    storage: 'removed' | 'held' | 'unknown' | 'unavailable';
};

export type GuardFailureReceipt = {
    version: 1;
    original?: GuardOriginalEvidence;
    originalInvocationDigest?: string;
    lane: string;
    branch: string;
    headSha: string;
    failedAt: string;
    reason: GuardFailureReason;
    command: string;
    args: string[];
    cwd?: string;
    // The final storage census of a leak, so a stopped lane can be triaged from its receipt.
    census?: string;
    profile: string;
    peakRssBytes: number;
    maxRssBytes: number;
    durationMs: number;
};

export function cargoTestInvocationDigest(receipt: GuardFailureReceipt): string | undefined {
    const original = receipt.original;
    const [script, separator, flag, target, name] = receipt.args;
    if (
        receipt.reason !== 'memory' ||
        original?.reason !== 'memory' ||
        original.run === null ||
        original.phase !== 'running' ||
        original.process !== 'exited' ||
        original.storage !== 'removed' ||
        receipt.command !== 'pnpm' ||
        receipt.cwd === undefined ||
        receipt.args.length !== 5 ||
        script !== 'test:run' ||
        separator !== '--' ||
        flag !== '--test' ||
        typeof target !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(target) ||
        typeof name !== 'string' ||
        name.length > 256 ||
        !/^[a-zA-Z_][a-zA-Z0-9_]*(?:::[a-zA-Z_][a-zA-Z0-9_]*)*$/.test(name)
    ) {
        return undefined;
    }
    return createHash('sha256')
        .update(
            JSON.stringify({
                lane: receipt.lane,
                branch: receipt.branch,
                headSha: receipt.headSha,
                cwd: receipt.cwd,
                command: receipt.command,
                args: receipt.args,
                failedAt: receipt.failedAt,
                reason: receipt.reason,
                profile: receipt.profile,
                peakRssBytes: receipt.peakRssBytes,
                maxRssBytes: receipt.maxRssBytes,
                durationMs: receipt.durationMs,
                census: receipt.census,
                original,
            })
        )
        .digest('hex');
}

const GUARD_FAILURE_REASONS = new Set<GuardFailureReason>(['leak', 'memory', 'monitor', 'pressure', 'timeout']);

export function isGuardFailureReason(value: unknown): value is GuardFailureReason {
    return typeof value === 'string' && GUARD_FAILURE_REASONS.has(value as GuardFailureReason);
}

const onlyKeys = (record: Record<string, unknown>, keys: string[]): boolean =>
    Object.keys(record).every((key) => keys.includes(key));

function validateGuardSupervisor(value: unknown, label: string): void {
    const bad = (): never => fail(`${label} original evidence is invalid`);
    const supervisor = value as Record<string, unknown>;
    if (
        !onlyKeys(supervisor, ['pid', 'startedAt', 'startTicks']) ||
        !Number.isInteger(supervisor.pid) ||
        (supervisor.pid as number) <= 0 ||
        (supervisor.pid as number) > 2 ** 31 - 1 ||
        typeof supervisor.startedAt !== 'string' ||
        supervisor.startedAt.length === 0 ||
        supervisor.startedAt.length > 200 ||
        supervisor.startedAt.trim() !== supervisor.startedAt ||
        /[\p{Cc}\p{Zl}\p{Zp}]/u.test(supervisor.startedAt) ||
        (supervisor.startTicks !== undefined &&
            (!Number.isSafeInteger(supervisor.startTicks) || (supervisor.startTicks as number) < 0))
    ) {
        bad();
    }
}

function validateGuardRun(value: unknown, label: string): void {
    const bad = (): never => fail(`${label} original evidence is invalid`);
    if (typeof value !== 'object' || Array.isArray(value)) {
        bad();
    }
    const run = value as Record<string, unknown>;
    if (
        !onlyKeys(run, ['token', 'supervisor', 'directoryIdentity']) ||
        typeof run.token !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(run.token) ||
        typeof run.directoryIdentity !== 'string' ||
        run.directoryIdentity.length > 100 ||
        !/^\d+:\d+$/.test(run.directoryIdentity) ||
        typeof run.supervisor !== 'object' ||
        run.supervisor === null ||
        Array.isArray(run.supervisor)
    ) {
        bad();
    }
    validateGuardSupervisor(run.supervisor, label);
}

function parseGuardOriginalEvidence(value: unknown, label: string): GuardOriginalEvidence {
    const bad = (): never => fail(`${label} original evidence is invalid`);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return bad();
    }
    const item = value as Record<string, unknown>;
    if (
        !onlyKeys(item, ['reason', 'phase', 'run', 'process', 'storage']) ||
        !isGuardFailureReason(item.reason) ||
        typeof item.phase !== 'string' ||
        !['ready', 'spawning', 'running', 'unavailable'].includes(item.phase) ||
        typeof item.process !== 'string' ||
        !['exited', 'unknown', 'not-started'].includes(item.process) ||
        typeof item.storage !== 'string' ||
        !['removed', 'held', 'unknown', 'unavailable'].includes(item.storage)
    ) {
        return bad();
    }
    if (item.run !== null) {
        validateGuardRun(item.run, label);
    }
    if (item.run === null && (item.phase !== 'unavailable' || item.storage === 'removed' || item.storage === 'held')) {
        return bad();
    }
    return value as GuardOriginalEvidence;
}

type GuardReceiptIdentity = {
    version: 1;
    reason: GuardFailureReason;
    lane: string;
    branch: string;
    headSha: string;
    failedAt: string;
    command: string;
};
type GuardReceiptExecution = {
    args: string[];
    cwd?: string;
    census?: string;
    profile: string;
    peakRssBytes: number;
    maxRssBytes: number;
    durationMs: number;
};

function validateReceiptIdentity(
    candidate: Record<string, unknown>,
    label: string
): asserts candidate is Record<string, unknown> & GuardReceiptIdentity {
    if (candidate.version !== 1) {
        fail(`${label} version must be 1`);
    }
    if (!isGuardFailureReason(candidate.reason)) {
        fail(`${label} reason is invalid`);
    }
    if (typeof candidate.lane !== 'string' || candidate.lane.trim() === '') {
        fail(`${label} lane is invalid`);
    }
    if (typeof candidate.branch !== 'string' || candidate.branch.trim() === '') {
        fail(`${label} branch is invalid`);
    }
    if (typeof candidate.headSha !== 'string' || !/^[0-9a-f]{40}$/i.test(candidate.headSha)) {
        fail(`${label} headSha must be a 40-character hex commit SHA`);
    }
    if (typeof candidate.failedAt !== 'string' || candidate.failedAt.trim() === '') {
        fail(`${label} failedAt is invalid`);
    }
    if (typeof candidate.command !== 'string' || candidate.command.trim() === '') {
        fail(`${label} command is invalid`);
    }
}

function validateReceiptExecution(
    candidate: Record<string, unknown>,
    label: string
): asserts candidate is Record<string, unknown> & GuardReceiptExecution {
    if (!Array.isArray(candidate.args) || !candidate.args.every((arg) => typeof arg === 'string')) {
        fail(`${label} args must be an array of strings`);
    }
    if (candidate.cwd !== undefined && (typeof candidate.cwd !== 'string' || !isAbsolute(candidate.cwd))) {
        fail(`${label} cwd must be an absolute path`);
    }
    if (candidate.census !== undefined && typeof candidate.census !== 'string') {
        fail(`${label} census must be a string`);
    }
    if (typeof candidate.profile !== 'string' || candidate.profile.trim() === '') {
        fail(`${label} profile is invalid`);
    }
    if (
        typeof candidate.peakRssBytes !== 'number' ||
        !Number.isFinite(candidate.peakRssBytes) ||
        candidate.peakRssBytes < 0
    ) {
        fail(`${label} peakRssBytes must be a non-negative number`);
    }
    if (
        typeof candidate.maxRssBytes !== 'number' ||
        !Number.isFinite(candidate.maxRssBytes) ||
        candidate.maxRssBytes < 0
    ) {
        fail(`${label} maxRssBytes must be a non-negative number`);
    }
    if (
        typeof candidate.durationMs !== 'number' ||
        !Number.isFinite(candidate.durationMs) ||
        candidate.durationMs < 0
    ) {
        fail(`${label} durationMs must be a non-negative number`);
    }
}

export function parseGuardFailureReceipt(raw: string, label = 'guard-failure receipt'): GuardFailureReceipt {
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        fail(`${label} is not valid JSON`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        fail(`${label} must be a JSON object`);
    }
    const candidate = parsed as Record<string, unknown>;
    validateReceiptIdentity(candidate, label);
    validateReceiptExecution(candidate, label);
    const receipt: GuardFailureReceipt = {
        version: 1,
        lane: candidate.lane,
        branch: candidate.branch,
        headSha: candidate.headSha,
        failedAt: candidate.failedAt,
        reason: candidate.reason,
        command: candidate.command,
        args: candidate.args,
        profile: candidate.profile,
        peakRssBytes: candidate.peakRssBytes,
        maxRssBytes: candidate.maxRssBytes,
        durationMs: candidate.durationMs,
    };
    if (candidate.originalInvocationDigest !== undefined) {
        if (
            typeof candidate.originalInvocationDigest !== 'string' ||
            !/^[a-f0-9]{64}$/.test(candidate.originalInvocationDigest)
        ) {
            fail(`${label} originalInvocationDigest is invalid`);
        }
        receipt.originalInvocationDigest = candidate.originalInvocationDigest;
    }
    if (candidate.original !== undefined) {
        receipt.original = parseGuardOriginalEvidence(candidate.original, label);
    }
    if (candidate.cwd !== undefined) {
        receipt.cwd = candidate.cwd;
    }
    if (candidate.census !== undefined) {
        receipt.census = candidate.census;
    }
    return receipt;
}

export function guardFailureReceiptPath(primaryRoot: string, laneName: string): string {
    return join(primaryRoot, GUARD_FAILURES_DIR, `${laneName}.json`);
}

export type WriteGuardFailureReceiptPorts = {
    writeFileSync?: typeof writeFileSync;
    renameSync?: typeof renameSync;
};

export function writeGuardFailureReceipt(
    primaryRoot: string,
    receipt: GuardFailureReceipt,
    ports: WriteGuardFailureReceiptPorts = {}
): void {
    const dir = join(primaryRoot, GUARD_FAILURES_DIR);
    mkdirSync(dir, { recursive: true });
    const receiptPath = guardFailureReceiptPath(primaryRoot, receipt.lane);
    const candidatePath = `${receiptPath}.candidate-${randomUUID()}`;
    const write = ports.writeFileSync ?? writeFileSync;
    const rename = ports.renameSync ?? renameSync;
    write(candidatePath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    rename(candidatePath, receiptPath);
}

// A specialized first-write receipt must never replace another run's stop.
export function writeInitialGuardFailureReceipt(primaryRoot: string, receipt: GuardFailureReceipt): boolean {
    const dir = join(primaryRoot, GUARD_FAILURES_DIR);
    mkdirSync(dir, { recursive: true });
    const receiptPath = guardFailureReceiptPath(primaryRoot, receipt.lane);
    const candidatePath = `${receiptPath}.candidate-${randomUUID()}`;
    writeFileSync(candidatePath, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    try {
        linkSync(candidatePath, receiptPath);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
        }
        throw error;
    } finally {
        rmSync(candidatePath);
    }
}

export function clearGuardFailureReceipt(primaryRoot: string, laneName: string): boolean {
    const receiptPath = guardFailureReceiptPath(primaryRoot, laneName);
    try {
        rmSync(receiptPath);
        return true;
    } catch {
        return false;
    }
}

export type GuardReceiptSnapshot = {
    receipt: GuardFailureReceipt;
    bytes: Buffer;
    dev: number;
    ino: number;
    birthtimeMs: number;
    mtimeMs: number;
};

export function sameReceiptSnapshot(a: GuardReceiptSnapshot, b: GuardReceiptSnapshot): boolean {
    return (
        a.dev === b.dev &&
        a.ino === b.ino &&
        a.birthtimeMs === b.birthtimeMs &&
        a.mtimeMs === b.mtimeMs &&
        a.bytes.equals(b.bytes)
    );
}

function assertReceiptPathIdentity(descriptor: Stats, path: Stats, exclusive: boolean): void {
    if (
        !descriptor.isFile() ||
        !path.isFile() ||
        path.isSymbolicLink() ||
        (exclusive && (descriptor.nlink !== 1 || path.nlink !== 1)) ||
        descriptor.dev !== path.dev ||
        descriptor.ino !== path.ino ||
        descriptor.birthtimeMs !== path.birthtimeMs
    ) {
        throw new Error('receipt identity is ambiguous');
    }
}

export function readReceiptSnapshot(path: string, exclusive = false): GuardReceiptSnapshot | undefined {
    let fd: number;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
        if (isFileSystemError(error, 'ENOENT')) {
            return undefined;
        }
        throw error;
    }
    try {
        const first = fstatSync(fd);
        const pathStat = lstatSync(path);
        assertReceiptPathIdentity(first, pathStat, exclusive);
        const bytes = readFileSync(fd);
        const last = fstatSync(fd);
        const after = lstatSync(path);
        assertReceiptPathIdentity(last, after, exclusive);
        if (first.size !== last.size || first.mtimeMs !== last.mtimeMs || first.ctimeMs !== last.ctimeMs) {
            throw new Error('receipt changed while reading');
        }
        return {
            receipt: parseGuardFailureReceipt(bytes.toString('utf8'), path),
            bytes,
            dev: first.dev,
            ino: first.ino,
            birthtimeMs: first.birthtimeMs,
            mtimeMs: first.mtimeMs,
        };
    } finally {
        closeSync(fd);
    }
}

export type ClearGuardFailureReceiptPorts = {
    snapshot?: GuardReceiptSnapshot;
    renameSync?: typeof renameSync;
    rmSync?: typeof rmSync;
    linkSync?: typeof linkSync;
};

export type ClearGuardFailureReceiptResult =
    { status: 'cleared' } | { status: 'absent' } | { status: 'mismatch' } | { status: 'error'; message: string };

function isFileSystemError(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function guardFailureReceiptsEqual(a: GuardFailureReceipt, b: GuardFailureReceipt): boolean {
    return (
        a.lane === b.lane &&
        a.branch === b.branch &&
        a.headSha === b.headSha &&
        a.failedAt === b.failedAt &&
        a.reason === b.reason &&
        a.census === b.census &&
        JSON.stringify(a.original) === JSON.stringify(b.original) &&
        a.originalInvocationDigest === b.originalInvocationDigest &&
        a.command === b.command &&
        a.cwd === b.cwd &&
        a.profile === b.profile &&
        a.peakRssBytes === b.peakRssBytes &&
        a.maxRssBytes === b.maxRssBytes &&
        a.durationMs === b.durationMs &&
        a.args.length === b.args.length &&
        a.args.every((argument, index) => argument === b.args[index])
    );
}

function readClaimedLinkTarget(path: string): string | undefined {
    try {
        return readlinkSync(path);
    } catch (error) {
        if (isFileSystemError(error, 'EINVAL')) {
            return undefined;
        }
        throw error;
    }
}

type RestoreClaimedReceiptResult =
    { status: 'restored' } | { status: 'superseded' } | { status: 'error'; message: string };

function restoreClaimedReceipt(
    claimPath: string,
    receiptPath: string,
    link: typeof linkSync,
    remove: typeof rmSync
): RestoreClaimedReceiptResult {
    try {
        // linkSync refuses an existing target, so a receipt a concurrent writer installed at
        // receiptPath after the claim is preserved rather than overwritten by the restore.
        const target = readClaimedLinkTarget(claimPath);
        if (target !== undefined) {
            symlinkSync(target, receiptPath);
        } else {
            link(claimPath, receiptPath);
        }
    } catch (error) {
        if (isFileSystemError(error, 'EEXIST')) {
            try {
                remove(claimPath);
            } catch {
                // A leftover claim file is harmless; the newer receipt at receiptPath is intact.
                return { status: 'superseded' };
            }
            return { status: 'superseded' };
        }
        // Any other link failure must not fall back to an overwriting rename, which would destroy a
        // receipt a concurrent writer installed at receiptPath during the restore. Leave the claim
        // in place so its bytes stay recoverable and the lane receipt is untouched.
        return { status: 'error', message: errorMessage(error) };
    }
    try {
        remove(claimPath);
    } catch {
        // The receipt is restored; a leftover claim file is harmless.
        return { status: 'restored' };
    }
    return { status: 'restored' };
}

export function clearGuardFailureReceiptIfUnchanged(
    primaryRoot: string,
    laneName: string,
    expected: GuardFailureReceipt,
    ports: ClearGuardFailureReceiptPorts = {}
): ClearGuardFailureReceiptResult {
    const receiptPath = guardFailureReceiptPath(primaryRoot, laneName);
    const claimPath = `${receiptPath}.claim-${randomUUID()}`;
    const rename = ports.renameSync ?? renameSync;
    const remove = ports.rmSync ?? rmSync;
    const link = ports.linkSync ?? linkSync;

    // Claim the receipt atomically before comparing: the rename detaches whatever is at the
    // lane path in one operation, so a receipt a concurrent writer installs next lands at the
    // now-vacant path and can never be the file we inspect and remove below.
    try {
        rename(receiptPath, claimPath);
    } catch (error) {
        if (isFileSystemError(error, 'ENOENT')) {
            return { status: 'absent' };
        }
        return { status: 'error', message: errorMessage(error) };
    }

    let claimedReceipt: GuardFailureReceipt | undefined;
    let matchesSnapshot = ports.snapshot === undefined;
    try {
        const claimed = readReceiptSnapshot(claimPath, true);
        claimedReceipt = claimed?.receipt;
        if (ports.snapshot !== undefined) {
            matchesSnapshot = claimed !== undefined && sameReceiptSnapshot(claimed, ports.snapshot);
        }
    } catch {
        matchesSnapshot = false;
    }

    if (matchesSnapshot && claimedReceipt !== undefined && guardFailureReceiptsEqual(claimedReceipt, expected)) {
        try {
            remove(claimPath);
            return { status: 'cleared' };
        } catch (error) {
            const restored = restoreClaimedReceipt(claimPath, receiptPath, link, remove);
            if (restored.status === 'error') {
                return {
                    status: 'error',
                    message: `failed to clear the guard-failure receipt (${errorMessage(error)}) and could not restore the claim (${restored.message}); the claim remains at ${claimPath}`,
                };
            }
            return { status: 'error', message: errorMessage(error) };
        }
    }

    const restored = restoreClaimedReceipt(claimPath, receiptPath, link, remove);
    if (restored.status === 'error') {
        return {
            status: 'error',
            message: `could not restore the guard-failure receipt claim: ${restored.message}; the claim remains at ${claimPath}`,
        };
    }
    return { status: 'mismatch' };
}
