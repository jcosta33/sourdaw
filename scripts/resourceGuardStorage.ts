import { randomUUID } from 'node:crypto';
import {
    closeSync,
    constants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    rmdirSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { resolvePrimaryRoot } from './githubAppIdentity.ts';
import { guardStorageRootFor } from './resourceGuardDisk.ts';

export const DEFAULT_DISK_RESERVE_BYTES = 5 * 1024 ** 3;
export const DISK_RESERVE_ENV = 'SOURDAW_GUARD_DISK_RESERVE_MIB';

// startTicks is the Linux /proc start time, recorded for the supervisor that creates storage so a
// later recovery can still prove which processes predate that supervisor after it dies.
export type StorageProcessIdentity = { pid: number; startedAt: string; startTicks?: number };
type StorageOwner = {
    version: 1;
    token: string;
    directoryIdentity: string;
    owner: StorageProcessIdentity;
    phase: 'ready' | 'spawning' | 'running';
    child?: StorageProcessIdentity;
    tracked: StorageProcessIdentity[];
};

export type StorageRecoveryPorts = {
    identityState: (identity: StorageProcessIdentity) => 'alive' | 'dead' | 'unknown';
    sessionState: (
        owner: StorageOwner,
        tempDirectory: string,
        currentTempDirectory?: string
    ) => 'alive' | 'dead' | 'unknown';
    localReleaseAllowed?: (owner: StorageOwner, tempDirectory: string, currentTempDirectory?: string) => boolean;
};

export function storageReferenceState(
    processOutput: string | undefined,
    tempDirectory: string
): 'alive' | 'dead' | 'unknown' {
    if (processOutput === undefined || processOutput.trim() === '') {
        return 'unknown';
    }
    // Command/environment output can contain continuation lines without a PID header.
    // A reference vetoes deletion but conveys no process identity or signal authority.
    return processOutput.includes(tempDirectory) ? 'alive' : 'dead';
}

export function sameUserProcessIds(
    output: string,
    uid: number,
    supervisorPid: number,
    ownedPids: number[]
): number[] | undefined {
    const users = new Map<number, number>();
    for (const line of output.trim().split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
        if (match === null) {
            return undefined;
        }
        const pid = Number(match[1]);
        const user = Number(match[2]);
        if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(user) || users.has(pid)) {
            return undefined;
        }
        users.set(pid, user);
    }
    if (users.get(supervisorPid) !== uid || ownedPids.some((pid) => users.has(pid) && users.get(pid) !== uid)) {
        return undefined;
    }
    const pids: number[] = [];
    for (const [pid, user] of users) {
        if (user === uid) {
            pids.push(pid);
        }
    }
    return pids;
}

export function referencesStoragePath(path: string, tempDirectories: string[]): boolean {
    const original = path.endsWith(' (deleted)') ? path.slice(0, -10) : path;
    return tempDirectories.some(
        (tempDirectory) => original === tempDirectory || original.startsWith(`${tempDirectory}/`)
    );
}

const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIdentity(value: unknown): StorageProcessIdentity | undefined {
    if (
        !isRecord(value) ||
        typeof value.pid !== 'number' ||
        !Number.isInteger(value.pid) ||
        value.pid <= 0 ||
        value.pid > 2 ** 31 - 1 ||
        typeof value.startedAt !== 'string' ||
        value.startedAt.trim() !== value.startedAt ||
        value.startedAt.length === 0 ||
        value.startedAt.length > 200 ||
        !isOptionalStartTicks(value.startTicks)
    ) {
        return undefined;
    }
    // An absent startTicks key and an undefined one serialize alike, as record comparison requires.
    return { pid: value.pid, startedAt: value.startedAt, startTicks: value.startTicks };
}

function isOptionalStartTicks(value: unknown): value is number | undefined {
    return value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

function parseOwner(value: unknown, token: string): StorageOwner | undefined {
    if (
        !isRecord(value) ||
        value.version !== 1 ||
        value.token !== token ||
        typeof value.directoryIdentity !== 'string' ||
        !/^\d+:\d+$/.test(value.directoryIdentity) ||
        (value.phase !== 'ready' && value.phase !== 'spawning' && value.phase !== 'running') ||
        !Array.isArray(value.tracked) ||
        value.tracked.length > 8192
    ) {
        return undefined;
    }
    const owner = parseIdentity(value.owner);
    const child = value.child === undefined ? undefined : parseIdentity(value.child);
    const tracked = value.tracked.map(parseIdentity);
    if (
        owner === undefined ||
        (value.child !== undefined && child === undefined) ||
        (value.phase === 'running' && child === undefined) ||
        tracked.some((identity) => identity === undefined)
    ) {
        return undefined;
    }
    const parsed: StorageOwner = {
        version: 1,
        token,
        directoryIdentity: value.directoryIdentity,
        owner,
        phase: value.phase,
        tracked: tracked.filter((identity): identity is StorageProcessIdentity => identity !== undefined),
    };
    if (child !== undefined) {
        parsed.child = child;
    }
    return parsed;
}

function directoryIdentity(path: string): string {
    const metadata = lstatSync(path, { bigint: true });
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error(`guard storage must be a real directory: ${path}`);
    }
    return `${metadata.dev}:${metadata.ino}`;
}

function ensureStorageRoot(root: string): void {
    // Validate every existing component before mkdir; recursive creation must never follow a link.
    let ancestor = resolve(root);
    const missing: string[] = [];
    while (true) {
        try {
            directoryIdentity(ancestor);
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
            missing.push(ancestor);
            ancestor = dirname(ancestor);
        }
    }
    while (ancestor !== dirname(ancestor)) {
        ancestor = dirname(ancestor);
        directoryIdentity(ancestor);
    }
    for (const path of missing.reverse()) {
        try {
            mkdirSync(path, { mode: 0o700 });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                throw error;
            }
        }
        directoryIdentity(path);
    }
}

export function resolveGuardStorageRoot(cwd: string): string {
    let primary: string;
    try {
        primary = resolvePrimaryRoot(undefined, cwd);
    } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('not a git repository')) {
            throw error;
        }
        primary = realpathSync(cwd);
    }
    return guardStorageRootFor(primary);
}

export function readStorageOwner(path: string, token: string): StorageOwner | undefined {
    const identity = directoryIdentity(path);
    directoryIdentity(join(path, 'tmp'));
    const ownerMetadata = lstatSync(join(path, 'owner.json'));
    if (!ownerMetadata.isFile() || ownerMetadata.isSymbolicLink()) {
        return undefined;
    }
    const fd = openSync(join(path, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const metadata = fstatSync(fd);
        if (!metadata.isFile() || metadata.size > 1024 ** 2) {
            return undefined;
        }
        const owner = parseOwner(JSON.parse(readFileSync(fd, 'utf8')), token);
        return owner?.directoryIdentity === identity ? owner : undefined;
    } finally {
        closeSync(fd);
    }
}

function writeStorageOwner(path: string, owner: StorageOwner): void {
    if (directoryIdentity(path) !== owner.directoryIdentity) {
        throw new Error('guard storage ownership changed');
    }
    const candidate = join(path, `owner-${randomUUID()}.candidate`);
    writeFileSync(candidate, `${JSON.stringify(owner)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(candidate, join(path, 'owner.json'));
}

type StorageClaim = {
    version: 1;
    token: string;
    directoryIdentity: string;
    reclaimer: StorageProcessIdentity;
    run: StorageOwner;
};

function readClaim(path: string, token: string): StorageClaim | undefined {
    const identity = directoryIdentity(path);
    const claimMetadata = lstatSync(join(path, 'claim.json'));
    if (!claimMetadata.isFile() || claimMetadata.isSymbolicLink()) {
        return undefined;
    }
    const fd = openSync(join(path, 'claim.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const metadata = fstatSync(fd);
        if (!metadata.isFile() || metadata.size > 1024 ** 2) {
            return undefined;
        }
        const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
        if (!isRecord(value) || value.version !== 1 || value.token !== token || value.directoryIdentity !== identity) {
            return undefined;
        }
        const reclaimer = parseIdentity(value.reclaimer);
        let run: StorageOwner | undefined;
        if (isRecord(value.run) && typeof value.run.token === 'string' && uuidPattern.test(value.run.token)) {
            run = parseOwner(value.run, value.run.token);
        }
        if (
            reclaimer === undefined ||
            run === undefined ||
            readdirSync(path).some((name) => name !== 'claim.json' && name !== run.token)
        ) {
            return undefined;
        }
        return { version: 1, token, directoryIdentity: identity, reclaimer, run };
    } finally {
        closeSync(fd);
    }
}

function removeEmptyClaim(path: string, claim: StorageClaim): void {
    const current = readClaim(path, claim.token);
    if (JSON.stringify(current) !== JSON.stringify(claim) || readdirSync(path).some((name) => name !== 'claim.json')) {
        return;
    }
    unlinkSync(join(path, 'claim.json'));
    rmdirSync(path);
}

// An atomic payload rename serializes competing scavengers. The wrapper publishes its live
// owner before that rename; after SIGKILL another start can claim its payload under a new owner.
export function reclaimGuardStorage(input: {
    root: string;
    owner: StorageOwner;
    reclaimer: StorageProcessIdentity;
    canRemove: (payloadPath: string) => boolean;
    sourceClaim?: StorageClaim;
    // Called once the payload sits under its claim, so a caller whose proof then fails knows where it is.
    onMoved?: (claim: StorageClaim) => void;
    onRemoved?: () => void;
}): boolean {
    const owner = parseOwner(input.owner, input.owner.token);
    if (!uuidPattern.test(input.owner.token) || owner === undefined || parseIdentity(input.reclaimer) === undefined) {
        throw new Error('guard storage reclamation requires valid ownership identities');
    }
    const claimsRoot = join(input.root, '.claims');
    ensureStorageRoot(claimsRoot);
    let source = join(input.root, owner.token);
    if (input.sourceClaim !== undefined) {
        source = join(claimsRoot, input.sourceClaim.token, owner.token);
    }
    if (!input.canRemove(source)) {
        return false;
    }
    if (input.sourceClaim === undefined) {
        if (JSON.stringify(readStorageOwner(source, owner.token)) !== JSON.stringify(owner)) {
            return false;
        }
    } else {
        try {
            if (directoryIdentity(source) !== owner.directoryIdentity) {
                return false;
            }
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                return true;
            }
            throw error;
        }
    }
    const token = randomUUID();
    const path = join(claimsRoot, token);
    mkdirSync(path, { mode: 0o700 });
    const claim: StorageClaim = {
        version: 1,
        token,
        directoryIdentity: directoryIdentity(path),
        reclaimer: input.reclaimer,
        run: owner,
    };
    writeFileSync(join(path, 'claim.json'), `${JSON.stringify(claim)}\n`, { flag: 'wx', mode: 0o600 });
    const payload = join(path, owner.token);
    try {
        renameSync(source, payload);
    } catch (error) {
        removeEmptyClaim(path, claim);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return true;
        }
        throw error;
    }
    input.onMoved?.(claim);
    if (
        directoryIdentity(payload) !== owner.directoryIdentity ||
        JSON.stringify(readClaim(path, token)) !== JSON.stringify(claim) ||
        !input.canRemove(payload)
    ) {
        return false;
    }
    // Keep claim.json outside the recursively deleted payload until deletion has completed.
    rmSync(payload, { recursive: true });
    input.onRemoved?.();
    removeEmptyClaim(path, claim);
    return true;
}

// Startup recovery must not spend a whole-account census on every retained directory:
// accumulated storage would make every guarded lane wait for the entire scan. A pass
// therefore stops after a short wall-clock window of candidates and leaves the rest for
// later starts. Candidate tokens are sorted and a durable, advisory cursor under the root
// remembers the last attempted token per pass: the next start begins after it, wrapping to
// the first token. The cursor is written when a candidate is chosen, before its proof, so
// an interrupted guard keeps the advance. A durable sorted-token cursor and wrap order
// attempts through every candidate across starts while its destination can still be
// atomically rewritten. When no cursor can be persisted — a missing, untrusted,
// unreplaceable or unusable cursor — the pass starts at a random offset drawn from an
// injectable random source (Math.random by default), so repeated starts vary in expectation
// rather than pinning at one token; this grants no deterministic every-candidate guarantee,
// for example under a read-only root. Cursor state proves nothing about ownership. A
// candidate in flight can run its proof plus reclaim rechecks: on the dead-and-reclaimed
// path that is up to three sessionState censuses, each with its own ~5 s deadline. The pass
// budget only gates starting the next candidate. Each pass lists and sorts its candidate
// tokens (and the claims pass ensures its root) before setting its deadline, so startup cost
// is that O(entries) enumeration and sort, which runs uninterrupted, plus the pass window
// plus one in-flight candidate's proof/rechecks, independently per pass.
export const GUARD_STORAGE_RECOVERY_BUDGET_MS = 1_000;

const RECOVERY_CURSOR_FILES = {
    direct: '.recovery-cursor.direct',
    claims: '.recovery-cursor.claims',
} as const;
const RECOVERY_CURSOR_MAX_BYTES = 64;

export type GuardStorageRecoveryOptions = {
    budgetMs?: number;
    now?: () => number;
    random?: () => number;
};

// Cursor files are untrusted local metadata: a bounded, regular-file-only read that never
// follows a symlink and accepts only a UUID token. Anything else grants no ordering, and
// the pass uses its random fallback start.
function readRecoveryCursor(root: string, name: string): string | undefined {
    const path = join(root, name);
    try {
        const metadata = lstatSync(path);
        if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > RECOVERY_CURSOR_MAX_BYTES) {
            return undefined;
        }
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const opened = fstatSync(fd);
            if (!opened.isFile() || opened.size > RECOVERY_CURSOR_MAX_BYTES) {
                return undefined;
            }
            const buffer = Buffer.allocUnsafe(RECOVERY_CURSOR_MAX_BYTES + 1);
            const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
            if (bytesRead !== opened.size || bytesRead > RECOVERY_CURSOR_MAX_BYTES) {
                return undefined;
            }
            const token = buffer.subarray(0, bytesRead).toString('utf8');
            return uuidPattern.test(token) ? token : undefined;
        } finally {
            closeSync(fd);
        }
    } catch {
        return undefined;
    }
}

// Atomic and best-effort: concurrent writers replace the directory entry independently and a
// failed cursor write must never fail a guard run. Reports whether the cursor was replaced.
// Rename replaces a symlink itself, never its target. If a non-symlink directory occupies the
// cursor path in the already validated root, only an empty directory is removed to place the
// cursor; anything else is reported as a failed write.
function writeRecoveryCursor(root: string, name: string, token: string): boolean {
    if (!uuidPattern.test(token)) {
        return false;
    }
    const destination = join(root, name);
    const candidate = join(root, `${name}.${randomUUID()}.candidate`);
    let created = false;
    try {
        writeFileSync(candidate, token, { flag: 'wx', mode: 0o600 });
        created = true;
        try {
            renameSync(candidate, destination);
            created = false;
            return true;
        } catch {
            const metadata = lstatSync(destination);
            if (metadata.isSymbolicLink() || !metadata.isDirectory() || readdirSync(destination).length !== 0) {
                return false;
            }
            const rechecked = lstatSync(destination);
            if (rechecked.isSymbolicLink() || !rechecked.isDirectory()) {
                return false;
            }
            rmdirSync(destination);
            renameSync(candidate, destination);
            created = false;
            return true;
        }
    } catch {
        return false;
    } finally {
        if (created) {
            try {
                unlinkSync(candidate);
            } catch {
                // A failed best-effort cleanup must not escape recovery either.
            }
        }
    }
}

// A stored cursor may order this pass only while its destination can still be atomically
// rewritten. That rewrite is the same best-effort atomic replace used after a choice; a
// directory, read-only root or failed write makes the pass fall back to its random start.
function trustedRecoveryCursor(root: string, name: string): string | undefined {
    const cursor = readRecoveryCursor(root, name);
    return cursor !== undefined && writeRecoveryCursor(root, name, cursor) ? cursor : undefined;
}

function recoveryFallbackStart(random: () => number, count: number): number {
    if (count <= 0) {
        return 0;
    }
    const value = random();
    if (!Number.isFinite(value)) {
        return 0;
    }
    return Math.min(count - 1, Math.max(0, Math.floor(value * count)));
}

// The sorted token order is independent of readdir order. A trusted stored cursor is advisory
// ordering only: candidate tokens after it (wrapping at the end) are tried in order. Without
// one, the pass starts at its random offset so repeated starts still vary in expectation.
function recoveryCandidates(tokens: string[], cursor: string | undefined, fallbackStart: number): string[] {
    const sorted = [...tokens].sort();
    if (sorted.length === 0) {
        return sorted;
    }
    if (cursor === undefined) {
        return [...sorted.slice(fallbackStart), ...sorted.slice(0, fallbackStart)];
    }
    const start = sorted.findIndex((token) => token > cursor);
    return start === -1 ? sorted : [...sorted.slice(start), ...sorted.slice(0, start)];
}

export function recoverGuardStorage(
    root: string,
    ports: StorageRecoveryPorts,
    reclaimer: StorageProcessIdentity,
    options: GuardStorageRecoveryOptions = {}
): void {
    ensureStorageRoot(root);
    const budgetMs = options.budgetMs ?? GUARD_STORAGE_RECOVERY_BUDGET_MS;
    if (!Number.isSafeInteger(budgetMs) || budgetMs < 0) {
        throw new Error('guard storage recovery needs a non-negative safe integer millisecond budget');
    }
    const now = options.now ?? Date.now;
    const random = options.random ?? Math.random;
    let attempted = 0;
    let deadline = 0;
    const budgetExhausted = () => attempted > 0 && now() >= deadline;
    const isDead = (owner: StorageOwner, currentTempDirectory = join(root, owner.token, 'tmp')) =>
        ports.identityState(owner.owner) === 'dead' &&
        ports.sessionState(owner, join(root, owner.token, 'tmp'), currentTempDirectory) === 'dead';
    const directTokens = readdirSync(root).filter((token) => uuidPattern.test(token));
    const directCursor = trustedRecoveryCursor(root, RECOVERY_CURSOR_FILES.direct);
    const direct = recoveryCandidates(
        directTokens,
        directCursor,
        directCursor === undefined ? recoveryFallbackStart(random, directTokens.length) : 0
    );
    // Start the pass window after its listing, sort and cursor inspection: the O(entries)
    // enumeration is additional startup work, not part of this window.
    deadline = now() + budgetMs;
    attempted = 0;
    for (const token of direct) {
        if (budgetExhausted()) {
            break;
        }
        attempted += 1;
        writeRecoveryCursor(root, RECOVERY_CURSOR_FILES.direct, token);
        try {
            const owner = readStorageOwner(join(root, token), token);
            if (owner !== undefined && isDead(owner)) {
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer,
                    canRemove: (payload) => isDead(owner, join(payload, 'tmp')),
                });
            }
        } catch {
            // Malformed records, unavailable census, raced paths, and symlinks grant no deletion.
        }
    }
    const claimsRoot = join(root, '.claims');
    ensureStorageRoot(claimsRoot);
    const claimTokens = readdirSync(claimsRoot).filter((token) => uuidPattern.test(token));
    const claimsCursor = trustedRecoveryCursor(root, RECOVERY_CURSOR_FILES.claims);
    const claimed = recoveryCandidates(
        claimTokens,
        claimsCursor,
        claimsCursor === undefined ? recoveryFallbackStart(random, claimTokens.length) : 0
    );
    // Each pass gets its own window: a full direct pass must not starve the claimed payloads.
    deadline = now() + budgetMs;
    attempted = 0;
    for (const token of claimed) {
        if (budgetExhausted()) {
            break;
        }
        attempted += 1;
        writeRecoveryCursor(root, RECOVERY_CURSOR_FILES.claims, token);
        try {
            const path = join(claimsRoot, token);
            const claim = readClaim(path, token);
            if (
                claim === undefined ||
                ports.identityState(claim.reclaimer) !== 'dead' ||
                !isDead(claim.run, join(path, claim.run.token, 'tmp'))
            ) {
                continue;
            }
            const removed = reclaimGuardStorage({
                root,
                owner: claim.run,
                reclaimer,
                sourceClaim: claim,
                canRemove: (payload) =>
                    JSON.stringify(readClaim(path, token)) === JSON.stringify(claim) &&
                    ports.identityState(claim.reclaimer) === 'dead' &&
                    isDead(claim.run, join(payload, 'tmp')),
            });
            if (removed) {
                removeEmptyClaim(path, claim);
            }
        } catch {
            // An uncertain claim remains owned evidence for a future conservative recovery.
        }
    }
}

export function createGuardStorage(input: {
    root: string;
    token: string;
    owner: StorageProcessIdentity;
    ports: StorageRecoveryPorts;
}): {
    tempDirectory: string;
    markSpawning: () => void;
    recordProcesses: (child: StorageProcessIdentity | undefined, tracked: Map<number, string>) => void;
    release: (treeStopped: boolean) => Promise<boolean>;
    // Where the payload is now: its own path, or under the claim a partly failed release left it in.
    payloadPath: () => string;
    evidence: () => { owner: StorageOwner; removed: boolean };
} {
    if (!uuidPattern.test(input.token) || parseIdentity(input.owner) === undefined) {
        throw new Error('guard storage requires a valid token and supervisor identity');
    }
    recoverGuardStorage(input.root, input.ports, input.owner);
    const path = join(input.root, input.token);
    mkdirSync(path, { mode: 0o700 });
    const tempDirectory = join(path, 'tmp');
    mkdirSync(tempDirectory, { mode: 0o700 });
    writeFileSync(join(tempDirectory, 'package.json'), '{}\n', { mode: 0o600, flag: 'wx' });
    let owner: StorageOwner = {
        version: 1,
        token: input.token,
        directoryIdentity: directoryIdentity(path),
        owner: input.owner,
        phase: 'ready',
        tracked: [],
    };
    writeStorageOwner(path, owner);
    let verifiedOwner: StorageOwner = owner;
    let claimed: StorageClaim | undefined;
    let observedRemoval = false;
    return {
        evidence: () => ({ owner: verifiedOwner, removed: observedRemoval }),
        tempDirectory,
        payloadPath: () => (claimed === undefined ? path : join(input.root, '.claims', claimed.token, input.token)),
        markSpawning: () => {
            owner = { ...owner, phase: 'spawning' };
            writeStorageOwner(path, owner);
            verifiedOwner = owner;
        },
        recordProcesses: (child, tracked) => {
            const nextOwner: StorageOwner = {
                ...owner,
                tracked: Array.from(tracked, ([pid, startedAt]) => ({ pid, startedAt })),
            };
            if (child !== undefined) {
                nextOwner.child = child;
                nextOwner.phase = 'running';
            }
            owner = nextOwner;
            writeStorageOwner(path, owner);
            verifiedOwner = owner;
        },
        release: (treeStopped) => {
            if (!treeStopped) {
                return Promise.resolve(false);
            }
            // Callers `.catch()` the release, so a failed reclaim must reject rather than throw.
            return new Promise((resolve) => {
                const removed = reclaimGuardStorage({
                    root: input.root,
                    owner,
                    reclaimer: input.owner,
                    // A retry resumes from the claim an earlier attempt moved the payload into.
                    sourceClaim: claimed,
                    onRemoved: () => {
                        observedRemoval = true;
                    },
                    onMoved: (claim) => {
                        claimed = claim;
                    },
                    canRemove: (payload) => {
                        if (input.ports.localReleaseAllowed !== undefined) {
                            return input.ports.localReleaseAllowed(owner, tempDirectory, join(payload, 'tmp'));
                        }
                        return input.ports.sessionState(owner, tempDirectory, join(payload, 'tmp')) === 'dead';
                    },
                });
                resolve(removed);
            });
        },
    };
}

export { availableDiskBytes, diskStorageFailure } from './resourceGuardDisk.ts';
export { parseLsofCensus } from './resourceGuardLsofCensus.ts';
