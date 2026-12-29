import { createHash, randomUUID } from 'node:crypto';
import {
    closeSync,
    existsSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';

import {
    ensureCleanupExclusionFile,
    finishRemovedWorktree,
    ownedGuardReceipt,
    readCleanupFile,
    type GuardReceiptFingerprint,
} from './cleanupLaneBookkeeping.ts';
import { canonicalDestination, readCustomLaneId } from './customLanePath.ts';
import { unsafeCredentialReason } from './evidenceSafety.ts';
import {
    assertRequiredRepository,
    authenticateRole,
    CLEANUP_MINT_PERMISSIONS,
    githubAuthorizationGitEnv,
    REQUIRED_REPOSITORY,
    spawnCapture,
    spawnRun,
} from './githubAppIdentity.ts';
import { folderIsAbsent } from './laneOperationProbe.ts';
import {
    capture as captureRemoval,
    inside,
    isValidLaneIdentity,
    LaneSafetyRefusal,
    laneIdentity,
    removeLane,
    sameLaneIdentity,
    parseWorktrees,
    shellPort,
    type LaneIdentity,
    type LaneRemovalPort,
    type ShellCaptureOptions,
    type ShellRunner,
    type Worktree,
} from './removeLane.ts';

import type { FailedRemovalOwnershipRecord } from './laneRemovalOwnership.ts';

export const CLEANUP_DIRECTORY = '.agents/lane-cleanup';
const LOCK_REF = 'refs/sourdaw/lane-cleanup/lock';
const MAX_ATTEMPTS_PER_RUN = 20;
const CIRCUIT_FILE = 'inspection-backoff.json';

export type CleanupRecord = {
    version: 1;
    repository: string;
    primaryRoot: string;
    identity: LaneIdentity;
    status: 'pending' | 'protected' | 'removed';
    attempts: number;
    nextAttemptAt: number;
    reason: string;
    removal?: { guardFailure: GuardReceiptFingerprint | null };
};
export type CleanupOutcome = { lane: string; status: CleanupRecord['status']; reason: string };
export type CleanupPort = {
    primaryRoot: string;
    removal: LaneRemovalPort;
    now: () => number;
    serialize: <Value>(operation: () => Value) => Value;
    log: (message: string) => void;
};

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

/** The primary may remain on an older tracked .gitignore after delivery. */
export function ensureCleanupExcluded(primaryRoot: string): void {
    const env = githubAuthorizationGitEnv();
    const git = (args: string[]) => spawnCapture('git', args, { cwd: primaryRoot, env });
    if (parseWorktrees(git(['worktree', 'list', '--porcelain', '-z']))[0]?.path !== primaryRoot) {
        throw new Error('cleanup exclusions require the protected primary checkout');
    }
    const common = realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const info = join(common, 'info');
    mkdirSync(info, { recursive: true });
    if (!lstatSync(info).isDirectory() || lstatSync(info).isSymbolicLink() || realpathSync(info) !== info) {
        throw new Error('cleanup Git exclusion directory is not regular');
    }
    ensureCleanupExclusionFile(join(info, 'exclude'));
}

/** Never follow an operational-state symlink into a different checkout. */
export function cleanupDirectory(primaryRoot: string): string {
    const root = realpathSync(primaryRoot);
    ensureCleanupExcluded(root);
    for (const part of ['.agents', CLEANUP_DIRECTORY]) {
        const path = join(root, part);
        mkdirSync(path, { recursive: true, mode: 0o700 });
        const stat = lstatSync(path);
        if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
            throw new Error('cleanup state directory is not owned by this primary checkout');
        }
    }
    return join(root, CLEANUP_DIRECTORY);
}

function existingCleanupDirectory(primaryRoot: string): string | undefined {
    const root = realpathSync(primaryRoot);
    for (const part of ['.agents', CLEANUP_DIRECTORY]) {
        const path = join(root, part);
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (stat === undefined) {
            return undefined;
        }
        if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path) {
            throw new Error('cleanup state directory is not owned by this primary checkout');
        }
    }
    return join(root, CLEANUP_DIRECTORY);
}

function readCleanupBackoff(directory: string): number {
    const file = readCleanupFile(join(directory, CIRCUIT_FILE));
    if (file === undefined) {
        return 0;
    }
    const value: unknown = JSON.parse(file.bytes.toString('utf8'));
    if (
        value === null ||
        typeof value !== 'object' ||
        !('nextAttemptAt' in value) ||
        typeof value.nextAttemptAt !== 'number' ||
        !Number.isSafeInteger(value.nextAttemptAt) ||
        value.nextAttemptAt < 0
    ) {
        throw new TypeError('cleanup inspection backoff is invalid');
    }
    return value.nextAttemptAt;
}

function atomicJson(path: string, value: unknown): void {
    // Callers choose fixed state names or hashes of local lane identity. Remote facts and errors
    // remain JSON data; they never choose a destination or become executable source.
    const temporary = `${path}.${randomUUID()}.candidate`;
    const fd = openSync(temporary, 'wx', 0o600);
    try {
        writeFileSync(fd, `${JSON.stringify(value)}\n`);
        fsyncSync(fd);
    } finally {
        closeSync(fd);
    }
    renameSync(temporary, path);
}

function recordKey(identity: LaneIdentity): string {
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

export function readCleanupRecords(primaryRoot: string): CleanupRecord[] {
    const directory = cleanupDirectory(primaryRoot);
    return readCleanupRecordsInDirectory(primaryRoot, directory);
}

function readCleanupRecordsInDirectory(primaryRoot: string, directory: string): CleanupRecord[] {
    return readdirSync(directory)
        .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
        .map((name) => {
            const path = join(directory, name);
            const file = readCleanupFile(path);
            if (file === undefined) {
                throw new Error('cleanup record is not a regular file');
            }
            const record = JSON.parse(file.bytes.toString('utf8')) as CleanupRecord;
            if (
                record.version !== 1 ||
                record.repository !== REQUIRED_REPOSITORY ||
                record.primaryRoot !== primaryRoot ||
                !isValidLaneIdentity(record.identity) ||
                recordKey(record.identity) !== name.slice(0, -5) ||
                !Number.isSafeInteger(record.attempts) ||
                record.attempts < 0 ||
                !Number.isSafeInteger(record.nextAttemptAt) ||
                record.nextAttemptAt < 0 ||
                !validRemovalCheckpoint(record.removal) ||
                !['pending', 'protected', 'removed'].includes(record.status)
            ) {
                throw new Error('cleanup record identity is invalid');
            }
            return record;
        });
}

export function readCleanupStatusState(primaryRoot: string): { records: CleanupRecord[]; backoffUntil: number } {
    const directory = existingCleanupDirectory(primaryRoot);
    if (directory === undefined) {
        return { records: [], backoffUntil: 0 };
    }
    return {
        records: readCleanupRecordsInDirectory(primaryRoot, directory),
        backoffUntil: readCleanupBackoff(directory),
    };
}

function validRemovalCheckpoint(removal: CleanupRecord['removal']): boolean {
    if (removal === undefined || removal?.guardFailure === null) {
        return true;
    }
    const fingerprint = removal?.guardFailure;
    return (
        fingerprint !== undefined &&
        typeof fingerprint === 'object' &&
        /^[a-f0-9]{64}$/.test(fingerprint.hash) &&
        [fingerprint.dev, fingerprint.ino, fingerprint.birthtimeMs].every(
            (value) => Number.isFinite(value) && value >= 0
        )
    );
}

function writeRecord(directory: string, record: CleanupRecord): void {
    atomicJson(join(directory, `${recordKey(record.identity)}.json`), record);
}

function attemptCleanupRemoval(record: CleanupRecord, port: CleanupPort, directory: string): void {
    const registered = port.removal.worktrees().some((lane) => lane.path === record.identity.path);
    const preservedRemainder = !registered && port.removal.ownership?.hasPreserved(record.identity.path) === true;
    if (registered || preservedRemainder) {
        const checkpointRemoval = () => {
            // This boundary is reached only after removeLane's live proof and final safety checks.
            record.removal = { guardFailure: ownedGuardReceipt(record.primaryRoot, record.identity) };
            writeRecord(directory, record);
        };
        let ownership = port.removal.ownership;
        if (ownership !== undefined) {
            const baseOwnership = ownership;
            ownership = {
                ...baseOwnership,
                removeRemainder: (path: string, owned: FailedRemovalOwnershipRecord) => {
                    baseOwnership.removeRemainder(path, owned, checkpointRemoval);
                },
            };
        }
        removeLane(
            record.identity.path,
            {
                ...port.removal,
                ownership,
                remove: (path) => {
                    checkpointRemoval();
                    port.removal.remove(path);
                },
                clearGuardFailure: () => {
                    finishRemovedWorktree(record, port);
                },
            },
            record.identity
        );
    }
    record.reason = finishRemovedWorktree(record, port);
    record.status = 'removed';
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

type CleanupLockOwner = { version: 1; pid: number; token: string; startedAt: string };

function cleanupProcessStartedAt(pid: number, shell: ShellRunner): string {
    let output: string;
    try {
        // Both caller environment and Date.parse's local timezone can differ between delivery and
        // launchd. The trusted system tools and the interpretation must use the same fixed clock.
        output = shell.capture('ps', ['-o', 'lstart=', '-p', String(pid)], { processClock: 'utc' });
    } catch {
        throw new Error('cleanup lock process lifetime inspection is unknown');
    }
    if (!/^[A-Za-z]{3} [A-Za-z]{3} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(output.trim())) {
        throw new Error('cleanup lock process lifetime inspection is unknown');
    }
    const timestamp = Date.parse(`${output.trim()} UTC`);
    if (!Number.isFinite(timestamp)) {
        throw new TypeError('cleanup lock process lifetime inspection is unknown');
    }
    return new Date(timestamp).toISOString();
}

function parseCleanupLockOwner(raw: string): CleanupLockOwner {
    const owner = JSON.parse(raw) as { version?: unknown; pid?: unknown; token?: unknown; startedAt?: unknown };
    if (
        owner === null ||
        owner.version !== 1 ||
        typeof owner.pid !== 'number' ||
        !Number.isSafeInteger(owner.pid) ||
        owner.pid <= 0 ||
        owner.pid > 2 ** 31 - 1 ||
        typeof owner.token !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(owner.token) ||
        typeof owner.startedAt !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000Z$/.test(owner.startedAt) ||
        !Number.isFinite(Date.parse(owner.startedAt)) ||
        new Date(owner.startedAt).toISOString() !== owner.startedAt
    ) {
        throw new Error('cleanup lock owner lifetime is unknown');
    }
    return { version: 1, pid: owner.pid, token: owner.token, startedAt: owner.startedAt };
}

function cleanupOwnerIsGone(owner: CleanupLockOwner, shell: ShellRunner): boolean {
    try {
        process.kill(owner.pid, 0);
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
            return true;
        }
        throw new Error('cleanup lock owner lifetime is unknown', { cause: error });
    }
    return cleanupProcessStartedAt(owner.pid, shell) !== owner.startedAt;
}

/** CAS in Git, rather than a timestamp or filesystem reaper race, serializes workers across crashes. */
export function withCleanupLock<Value>(primaryRoot: string, shell: ShellRunner, operation: () => Value): Value {
    const owner: CleanupLockOwner = {
        version: 1,
        pid: process.pid,
        token: randomUUID(),
        startedAt: cleanupProcessStartedAt(process.pid, shell),
    };
    const oid = spawnCapture('git', ['hash-object', '-w', '--stdin'], {
        cwd: primaryRoot,
        env: githubAuthorizationGitEnv(),
        input: JSON.stringify(owner),
    });
    let previous = '';
    try {
        previous = shell.capture('git', ['rev-parse', '--verify', LOCK_REF]);
    } catch {
        // A missing ref is the only absent lock; a corrupt/unreadable repository refuses below.
        const refs = shell.capture('git', ['for-each-ref', '--format=%(objectname)', LOCK_REF]);
        if (refs !== '') {
            throw new Error('cleanup lock inspection failed');
        }
    }
    if (previous !== '') {
        const existing = parseCleanupLockOwner(shell.capture('git', ['cat-file', 'blob', previous]));
        if (!cleanupOwnerIsGone(existing, shell)) {
            throw new Error('cleanup worker is already running');
        }
    }
    shell.run('git', ['update-ref', LOCK_REF, oid, previous || '0'.repeat(oid.length)]);
    try {
        return operation();
    } finally {
        shell.run('git', ['update-ref', '-d', LOCK_REF, oid]);
    }
}

function queueCleanupCandidates(
    port: CleanupPort,
    primaryRoot: string,
    directory: string,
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
        writeRecord(directory, current);
        candidates.push(current);
    }
    return { candidates, outcomes };
}

function retireReplacedRecord(directory: string, record: CleanupRecord, detail?: string): CleanupOutcome {
    delete record.removal;
    record.status = 'protected';
    record.reason = 'queued worktree identity was replaced; old bookkeeping authority retired';
    if (detail !== undefined) {
        record.reason += `: ${detail}`;
    }
    writeRecord(directory, record);
    return { lane: record.identity.path, status: record.status, reason: record.reason };
}

function queueUnregisteredRecords(
    records: CleanupRecord[],
    registered: Worktree[],
    candidates: CleanupRecord[],
    outcomes: CleanupOutcome[],
    directory: string,
    onlyHead?: string
): void {
    for (const record of records) {
        if (
            record.status === 'removed' ||
            (onlyHead !== undefined && record.identity.head !== onlyHead) ||
            candidates.some((current) => sameLaneIdentity(current.identity, record.identity))
        ) {
            continue;
        }
        if (registered.some((lane) => lane.path === record.identity.path)) {
            // Seeing a replacement permanently retires the old receipt authority, even if that
            // replacement later disappears before another scan.
            outcomes.push(retireReplacedRecord(directory, record));
            continue;
        }
        candidates.push(record);
    }
}

function selectQueuedRecords(
    port: CleanupPort,
    primaryRoot: string,
    directory: string,
    registered: Worktree[],
    records: CleanupRecord[]
): { candidates: CleanupRecord[]; outcomes: CleanupOutcome[] } {
    const candidates: CleanupRecord[] = [];
    const outcomes: CleanupOutcome[] = [];
    for (const record of records) {
        if (record.status === 'removed') {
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
                const outcome = retireReplacedRecord(directory, record, cleanupFailureReason(error));
                outcomes.push(outcome);
                port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
                continue;
            }
            if (!sameLaneIdentity(current, record.identity)) {
                const outcome = retireReplacedRecord(directory, record);
                outcomes.push(outcome);
                port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
                continue;
            }
        }
        candidates.push(record);
    }
    return { candidates, outcomes };
}

type CleanupSelection = { kind: 'discovery'; onlyHead?: string } | { kind: 'queued' };

type CleanupPass = { outcomes: CleanupOutcome[]; due: boolean };

function cleanupPass(port: CleanupPort, selection: CleanupSelection, queueOnly: boolean): CleanupPass {
    return port.serialize(() => {
        const primaryRoot = realpathSync(port.primaryRoot);
        const directory = cleanupDirectory(primaryRoot);
        const registered = port.removal.worktrees();
        if (registered[0]?.path !== primaryRoot) {
            throw new Error('cleanup primary does not match the live worktree registry');
        }
        assertRequiredRepository(port.removal.repository());
        const records = readCleanupRecords(primaryRoot);
        let candidates: CleanupRecord[];
        let outcomes: CleanupOutcome[];
        const replaced: CleanupOutcome[] = [];
        if (selection.kind === 'discovery') {
            ({ candidates, outcomes } = queueCleanupCandidates(
                port,
                primaryRoot,
                directory,
                registered,
                records,
                selection.onlyHead
            ));
            queueUnregisteredRecords(records, registered, candidates, replaced, directory, selection.onlyHead);
        } else {
            ({ candidates, outcomes } = selectQueuedRecords(port, primaryRoot, directory, registered, records));
        }
        // Persist every candidate before network access or removal, including a killed first attempt.
        candidates.sort((left, right) => left.nextAttemptAt - right.nextAttemptAt);
        let attempted = 0;
        const circuitPath = join(directory, CIRCUIT_FILE);
        let circuit = { nextAttemptAt: 0 };
        if (existsSync(circuitPath)) {
            circuit = JSON.parse(readFileSync(circuitPath, 'utf8')) as { nextAttemptAt: number };
        }
        if (!Number.isSafeInteger(circuit.nextAttemptAt)) {
            throw new TypeError('cleanup inspection backoff is invalid');
        }
        const due =
            circuit.nextAttemptAt <= port.now() && candidates.some((record) => record.nextAttemptAt <= port.now());
        let unavailable = queueOnly || circuit.nextAttemptAt > port.now();
        for (const record of candidates) {
            if (!unavailable && record.nextAttemptAt <= port.now() && attempted < MAX_ATTEMPTS_PER_RUN) {
                attempted += 1;
                record.attempts += 1;
                record.status = 'pending';
                record.reason = 'cleanup attempt in progress';
                record.nextAttemptAt = port.now() + cleanupBackoff(record.attempts);
                writeRecord(directory, record);
                try {
                    attemptCleanupRemoval(record, port, directory);
                } catch (error) {
                    record.reason = cleanupFailureReason(error);
                    const safetyRefusal = error instanceof LaneSafetyRefusal;
                    record.status = safetyRefusal ? 'protected' : 'pending';
                    if (safetyRefusal) {
                        // Attempts count consecutive inspection failures; a refusal is a normal cadence check.
                        record.attempts = 0;
                        record.nextAttemptAt = port.now() + cleanupBackoff(1);
                    }
                    if (!safetyRefusal) {
                        unavailable = true;
                        atomicJson(circuitPath, { nextAttemptAt: record.nextAttemptAt, reason: record.reason });
                    }
                }
                writeRecord(directory, record);
            }
            const outcome = { lane: record.identity.path, status: record.status, reason: record.reason };
            outcomes.push(outcome);
            port.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
        }
        return { outcomes: [...outcomes, ...replaced], due };
    });
}

export function cleanupLanes(port: CleanupPort, onlyHead?: string, queueOnly = false): CleanupOutcome[] {
    return cleanupPass(port, { kind: 'discovery', onlyHead }, queueOnly).outcomes;
}

export function retryQueuedLanes(port: CleanupPort): CleanupOutcome[] {
    return cleanupPass(port, { kind: 'queued' }, false).outcomes;
}

export function authenticateCleanup(primaryRoot: string, authenticate: typeof authenticateRole = authenticateRole) {
    return authenticate({ primaryRoot, role: 'author', permissions: CLEANUP_MINT_PERMISSIONS });
}

export async function runCleanup(primaryRoot: string, onlyHead?: string): Promise<CleanupOutcome[]> {
    return runCleanupSelection(primaryRoot, { kind: 'discovery', onlyHead });
}

export async function retryQueuedCleanup(primaryRoot: string): Promise<CleanupOutcome[]> {
    return runCleanupSelection(primaryRoot, { kind: 'queued' });
}

async function runCleanupSelection(primaryRoot: string, selection: CleanupSelection): Promise<CleanupOutcome[]> {
    const root = realpathSync(primaryRoot);
    const gitEnv = githubAuthorizationGitEnv();
    const localShell: ShellRunner = {
        capture: (command, args, options?: ShellCaptureOptions) => {
            if (command === 'lsof' || command === 'ps') {
                return captureRemoval(command, args, options);
            }
            return spawnCapture(command, args, {
                cwd: root,
                env: command === 'git' ? gitEnv : process.env,
                trim: options?.preserveStdout !== true,
            });
        },
        run: (command, args) => spawnRun(command, args, { cwd: root, env: command === 'git' ? gitEnv : process.env }),
    };
    const remote = localShell.capture('git', ['remote', 'get-url', 'origin']);
    if (!['https://github.com/jcosta33/sourdaw.git', 'git@github.com:jcosta33/sourdaw.git'].includes(remote)) {
        throw new Error('cleanup origin is not the required repository');
    }
    const queuedRemoval = { ...shellPort(localShell, root), repository: () => REQUIRED_REPOSITORY };
    const queuedPort: CleanupPort = {
        primaryRoot: root,
        removal: queuedRemoval,
        now: Date.now,
        serialize: (operation) => withCleanupLock(root, localShell, operation),
        log: () => {},
    };
    const prepass = cleanupPass(queuedPort, selection, true);
    if (selection.kind === 'queued' && !prepass.due) {
        for (const outcome of prepass.outcomes) {
            console.log(`${outcome.status} ${outcome.lane}: ${outcome.reason}`);
        }
        return prepass.outcomes;
    }
    const circuitPath = join(cleanupDirectory(root), CIRCUIT_FILE);
    if (
        existsSync(circuitPath) &&
        (JSON.parse(readFileSync(circuitPath, 'utf8')) as { nextAttemptAt: number }).nextAttemptAt > Date.now()
    ) {
        return cleanupPass({ ...queuedPort, log: console.log }, selection, true).outcomes;
    }
    // Use the author App's independent, read-only quota; no shared operator REST dependency.
    let auth: Awaited<ReturnType<typeof authenticateRole>>;
    try {
        auth = await authenticateCleanup(root);
    } catch (error) {
        atomicJson(circuitPath, { nextAttemptAt: Date.now() + cleanupBackoff(1), reason: cleanupFailureReason(error) });
        throw error;
    }
    try {
        const shell: ShellRunner = {
            capture: (command, args, options) => {
                if (command === 'gh') {
                    return spawnCapture(command, args, {
                        cwd: root,
                        env: auth.session.env,
                        trim: options?.preserveStdout !== true,
                    });
                }
                return localShell.capture(command, args, options);
            },
            run: localShell.run,
        };
        const removal = { ...shellPort(shell, root), repository: () => REQUIRED_REPOSITORY };
        let fetched = false;
        return cleanupPass(
            {
                primaryRoot: root,
                removal: {
                    ...removal,
                    currentDirectory: () => root,
                    fetch: () => {
                        if (!fetched) {
                            removal.fetch();
                            fetched = true;
                        }
                    },
                },
                now: Date.now,
                serialize: (operation) => withCleanupLock(root, shell, operation),
                log: console.log,
            },
            selection,
            false
        ).outcomes;
    } finally {
        auth.session.dispose();
    }
}
