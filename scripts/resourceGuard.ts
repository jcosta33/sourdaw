#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { freemem, platform, tmpdir, totalmem } from 'node:os';
import { basename, dirname, extname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { locateGuardWorktree, readCustomLaneId } from './customLanePath.ts';
import {
    readServingCheckoutMarker,
    SOURDAW_E2E_PORT_ENV,
    SOURDAW_E2E_RUN_TOKEN_ENV,
    originAnswers,
} from './e2eServerIdentity.ts';
import { spawnCapture } from './githubAppIdentity.ts';
import {
    GUARD_FAILURES_DIR,
    cargoTestInvocationDigest,
    writeInitialGuardFailureReceipt,
    guardFailureReceiptPath,
    isGuardFailureReason,
    sameReceiptSnapshot,
    readReceiptSnapshot,
    writeGuardFailureReceipt,
    clearGuardFailureReceiptIfUnchanged,
    type GuardFailureReceipt,
    type GuardOriginalEvidence,
    type GuardReceiptSnapshot,
    type ClearGuardFailureReceiptPorts,
} from './guardFailureReceipt.ts';
import { proveCargoIntegrationTest, resolveCommittedCargoTest, sameCheckoutRoot } from './guardRecoveryProof.ts';
import { assertCurrentCheckoutModulesBelongToCheckout } from './pnpmModulesPreflight.ts';
import { canonicalPath, containsPath, readGuardFailureReceipt } from './prContract.ts';
import { captureProcessGroupOfPid, captureProcessGroupSnapshot } from './processSnapshot.ts';
import {
    darwinExternalBorrowers,
    missedProcessHeirs,
    processFileSnapshot,
    readDarwinProcessBirths,
} from './resourceGuardDarwinFileProof.ts';
import { isVerifiedE2eServerStop } from './resourceGuardE2eStop.ts';
import { parseLsofCensus } from './resourceGuardLsofCensus.ts';
import { classifyLsofRefusals, type LsofRefusal } from './resourceGuardLsofRefusals.ts';
import {
    boundedProcessTreeObservation,
    createProcessTreeState,
    isSameProcess,
    processIsGone,
    processSignalErrno,
    sampleProcessTree,
    terminateProcessTree,
    waitForProcessTreeExit,
    type ProcessRow,
    type ProcessTreeHost,
    type ProcessTreeObservation,
    type ProcessTreeSnapshot,
    type ProcessTreeState,
} from './resourceGuardProcessTree.ts';
import {
    areTransientProofReasons,
    describeStorageProofFailure,
    isDarwinExternalBorrowerProof,
    storageReleaseFailure,
} from './resourceGuardProofReasons.ts';
import {
    createGuardStorage,
    diskStorageFailure,
    resolveGuardStorageRoot,
    sameUserProcessIds,
    readStorageOwner,
    referencesStoragePath,
    DEFAULT_DISK_RESERVE_BYTES,
    DISK_RESERVE_ENV,
} from './resourceGuardStorage.ts';
import {
    storageIdentityState,
    storageRecoveryPorts,
    type StorageRecoveryHost,
} from './resourceGuardStorageProcessProof.ts';

export { readGuardFailureReceipt };
export {
    clearGuardFailureReceipt,
    clearGuardFailureReceiptIfUnchanged,
    writeGuardFailureReceipt,
    type ClearGuardFailureReceiptPorts,
    type ClearGuardFailureReceiptResult,
    type WriteGuardFailureReceiptPorts,
} from './guardFailureReceipt.ts';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export const RESOURCE_SESSION_ENV = 'SOURDAW_RESOURCE_SESSION';
export const RESOURCE_ROOT_ENV = 'SOURDAW_RESOURCE_ROOT';
const PROCESS_SESSION_ENV = 'SOURDAW_PROCESS_SESSION';

export type ResourceProfile = 'focused' | 'broad' | 'extended';

type LockOwner = {
    token: string;
    pid: number;
    cwd: string;
    command: string;
    startedAt: string;
    processStartedAt: string;
};

type ReservationOwner = LockOwner & {
    reservedRssBytes: number;
    processToken?: string;
    orphanUntil?: number;
};

type ReservationState = ProcessTreeSnapshot & {
    recordedAt: number;
    processToken: string;
};

type ReservationRecord = ReservationOwner & Partial<ReservationState>;

export type ResourceLock = {
    path: string;
    token: string;
    release: () => void;
};

export type ResourceSession = {
    root: string;
    reservationPath: string;
    token: string;
    owned: boolean;
    release: () => void;
};

export type GuardedCommandResult = {
    code: number | null;
    signal: NodeJS.Signals | null;
    reason?: 'leak' | 'memory' | 'monitor' | 'pressure' | 'signal' | 'timeout';
    output: string;
    omittedBytes: number;
    peakRssBytes: number;
    maxRssBytes: number;
    durationMs: number;
    // Set when the command's process tree was proved exited but the storage census could not prove
    // its storage free: the storage is kept and a later guarded run reclaims it once provable.
    retainedStorage?: { path: string; reason: string };
    // The census that left storage retained as a leak, recorded in the guard-failure receipt.
    census?: string;
    // Set when the process-tree exit or the storage release could not be proved, whatever the
    // reported reason: an operator interrupt keeps reason 'signal' but must not discharge a proof.
    cleanupUnproved?: true;
    // Set when disk pressure refused the command before it started and the guard storage was
    // released: nothing ran and nothing leaked, so the refusal is not a lane-stopping guard failure.
    // Held storage is a leak and keeps its receipt.
    refusedBeforeStart?: true;
    cleanupEvidence?: Omit<GuardOriginalEvidence, 'reason'>;
};

type GuardedCommandInput = {
    command: string;
    args: string[];
    profile: ResourceProfile;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    maxRssBytes?: number;
    timeoutMs?: number;
    processSnapshot?: typeof captureProcessGroupSnapshot;
    outputLimitBytes?: number;
    showOutput?: boolean;
    availableMemoryBytes?: number;
    memorySampler?: () => number | undefined;
    memoryReserveBytes?: number;
    sampleIntervalMs?: number;
    hostSampleIntervalMs?: number;
    admissionRoot?: string;
    admissionWaitIntervalMs?: number;
    storageRoot?: string;
    diskReserveBytes?: number;
    diskSampler?: (path: string) => number | undefined;
    storageFactory?: typeof createGuardStorage;
    // Test seam for the census host (file-use proof, identity probes).
    storageHost?: Partial<StorageRecoveryHost>;
    beforeSpawn?: (run: NonNullable<GuardOriginalEvidence['run']>) => void;
    onPreSpawnDisposed?: (run: NonNullable<GuardOriginalEvidence['run']>) => void;
};

const profiles: Record<ResourceProfile, { maxRssBytes: number; timeoutMs: number }> = {
    focused: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 10 * 60_000 },
    broad: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 30 * 60_000 },
    extended: { maxRssBytes: 4 * 1024 ** 3, timeoutMs: 60 * 60_000 },
};

// Budgets sized above peaks measured under the guard on this repository; the profile ceiling alone would kill these runs.
const measuredScriptBudgets = new Map<string, number>([
    // A cold private frozen install peaked at 2057 MiB under the guard.
    ['install', 2304 * 1024 ** 2],
    // A focused pnpm exec eslint invocation over seven files peaked at 4015 MiB.
    ['exec', 4608 * 1024 ** 2],
    // A dependency add peaked at 2360 MiB under the guard.
    ['add', 3072 * 1024 ** 2],
    // Directory lints peaked at 4528, 5787 and 6010 MiB under the guard; one was killed at 6184 MiB still climbing.
    ['lint', 7168 * 1024 ** 2],
    // lint:fix runs the same lint pipeline with --fix, so it carries the same budget.
    ['lint:fix', 7168 * 1024 ** 2],
    // A full lint (node scripts/runLint.ts --full) peaked at 6201 MiB under the guard.
    ['lint:full', 6500 * 1024 ** 2],
    // The agent campaign harness and acceptance corpora specs run together peaked at 6794 MiB.
    ['test:run', 7680 * 1024 ** 2],
    // A focused single-crate cargo:test filter peaked at about 4710 MiB under the guard.
    ['cargo:test', 5632 * 1024 ** 2],
    ['test:command-schema', 2 * 1024 ** 3],
    // A guarded pnpm typecheck peaked at 4101 MiB under the guard.
    ['typecheck', 4864 * 1024 ** 2],
    // A guarded pnpm typecheck:test peaked at 7966 MiB.
    ['typecheck:test', 9216 * 1024 ** 2],
    // A single-worker targeted browser diagnostic peaked at 7034 MiB under the guard.
    ['test:e2e', 8 * 1024 ** 3],
    ['test:e2e:browser-ai-webgpu-admission', 5.5 * 1024 ** 3],
    // A guarded pnpm deps:validate peaked at 6660 MiB under the guard.
    ['deps:validate', 7424 * 1024 ** 2],
]);

export function pnpmScriptName(command: string, args: readonly string[]): string | undefined {
    if (command !== 'pnpm') {
        return undefined;
    }
    const optionsWithArgument = new Set(['-C', '--dir', '-F', '--filter', '--filter-prod', '--reporter', '--loglevel']);
    let index = 0;
    while (index < args.length) {
        const arg = args[index];
        if (arg === undefined || arg === '--') {
            return undefined;
        }
        if (arg === 'run') {
            index++;
            continue;
        }
        if (optionsWithArgument.has(arg)) {
            index += 2;
            continue;
        }
        if (
            arg.startsWith('--config.') ||
            arg.startsWith('--filter=') ||
            arg.startsWith('--filter-prod=') ||
            arg.startsWith('-F=') ||
            arg.startsWith('--dir=') ||
            arg.startsWith('-C=') ||
            arg.startsWith('--reporter=') ||
            arg.startsWith('--loglevel=') ||
            arg === '--silent' ||
            arg === '-s' ||
            arg === '--stream' ||
            arg === '-w' ||
            arg === '--workspace-root'
        ) {
            index++;
            continue;
        }
        return arg;
    }
    return undefined;
}

function isCleanExit(result: GuardedCommandResult): boolean {
    return result.code === 0 && result.reason === undefined;
}

type ExplicitRecoveryProof = {
    port: number;
    origin: string;
};

function createNodeE2eRecoveryProof(
    receipt: GuardFailureReceipt,
    recoveryCwd: string,
    laneRoot: string
): ExplicitRecoveryProof {
    const canonicalLaneRoot = realpathSync(laneRoot);
    const entrypoint = join(canonicalLaneRoot, 'scripts', 'e2eDevServer.ts');
    if (
        recoveryCwd !== canonicalLaneRoot ||
        realpathSync(entrypoint) !== entrypoint ||
        !statSync(entrypoint).isFile()
    ) {
        throw new Error('recorded node E2E server must use its own lane-root entrypoint and cwd');
    }
    const rawPort = receipt.args[1];
    if (receipt.args.length !== 2 || rawPort === undefined || !/^[0-9]+$/.test(rawPort)) {
        throw new Error('recorded node E2E server requires exactly one explicit decimal port');
    }
    const port = Number(rawPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`recorded node E2E server has an invalid port: ${rawPort}`);
    }
    return { port, origin: `http://127.0.0.1:${port}` };
}

function createExplicitRecoveryProof(
    receipt: GuardFailureReceipt,
    recoveryCwd: string,
    laneRoot: string
): ExplicitRecoveryProof {
    if (receipt.command === 'node' && receipt.args[0] === 'scripts/e2eDevServer.ts') {
        return createNodeE2eRecoveryProof(receipt, recoveryCwd, laneRoot);
    }
    let port = 5173;
    for (let index = 0; index < receipt.args.length; index++) {
        const argument = receipt.args[index];
        if (argument === undefined) {
            continue;
        }
        const inlinePort = argument.startsWith('--port=') ? argument.slice('--port='.length) : undefined;
        const rawPort = argument === '--port' ? receipt.args[index + 1] : inlinePort;
        if (rawPort === undefined) {
            if (argument === '--port') {
                throw new Error('recorded pnpm dev command has a missing port');
            }
            continue;
        }
        port = Number(rawPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`recorded pnpm dev command has an invalid port: ${rawPort}`);
        }
    }
    return { port, origin: `http://127.0.0.1:${port}` };
}

type RecoveryServerObservation = {
    observed: boolean;
    mismatch?: string;
};

/**
 * The guard's own view of the proof: while the proof command runs, poll the
 * recorded origin and accept only a response whose checkout marker belongs to
 * the recovery checkout AND whose run token is the one this run issued. A file
 * handed to the command tree could be written by the tree itself, so the tree
 * never sees a token file — the guard verifies the server directly, and the
 * token only travels through the tree's environment into the server's marker.
 * Only e2e-mode servers stamp markers, which keeps the accepted proof the same
 * browser-verification server the receipt recorded. The run token binds the
 * observation to this run: a leftover e2e server that binds after the
 * unserved-origin check stamps the checkout root but no token, so it can no
 * longer satisfy the watch without its startup ever running under the guard.
 */
function observeRecoveryServer(
    origin: string,
    expectedRoot: string,
    runToken: string
): { finish: () => Promise<RecoveryServerObservation> } {
    let observed = false;
    let mismatch: string | undefined;
    let stopped = false;
    let inFlight: Promise<void> = Promise.resolve();
    const poll = async (): Promise<void> => {
        if (stopped) {
            return;
        }
        try {
            const marker = await readServingCheckoutMarker(origin);
            if (marker.root === null) {
                return;
            }
            if (!sameCheckoutRoot(marker.root, expectedRoot)) {
                mismatch = `${origin} serves ${marker.root}, not ${expectedRoot}`;
                return;
            }
            if (marker.runToken === runToken) {
                observed = true;
            } else {
                mismatch = `${origin} serves ${expectedRoot} without this run's marker; a server started outside this proof is occupying it`;
            }
        } catch {
            // The proof server is not answering yet; the next poll retries.
        }
    };
    const tick = () => {
        inFlight = inFlight.then(poll);
    };
    const timer = setInterval(tick, 250);
    tick();
    return {
        finish: async () => {
            stopped = true;
            clearInterval(timer);
            await inFlight;
            await poll();
            return mismatch === undefined || observed
                ? { observed, ...(mismatch === undefined ? {} : { mismatch }) }
                : { observed, mismatch };
        },
    };
}

export function resolveDefaultMaxRssBytes(input: {
    profile: ResourceProfile;
    command: string;
    args: readonly string[];
}): number {
    const script = pnpmScriptName(input.command, input.args);
    const measuredBudgetBytes = script === undefined ? undefined : measuredScriptBudgets.get(script);
    return Math.max(profiles[input.profile].maxRssBytes, measuredBudgetBytes ?? 0);
}

const lockName = 'sourdaw-validation.lock';
const reservationName = 'sourdaw-validation.reservations';
const defaultOutputLimitBytes = 16 * 1024;
const defaultMemoryReserveBytes = 2 * 1024 ** 3;
const minimumCommandBudgetBytes = 512 * 1024 ** 2;
const defaultSampleIntervalMs = 250;
const hostPressureSampleIntervalMs = 2_000;

class OutputTail {
    private value = Buffer.alloc(0);
    private totalBytes = 0;
    private readonly limitBytes: number | undefined;

    public constructor(limitBytes?: number) {
        if (limitBytes !== undefined && !Number.isFinite(limitBytes)) {
            throw new Error('OutputTail limitBytes must be a finite byte count when provided');
        }
        this.limitBytes = limitBytes;
    }

    public append(chunk: Buffer): void {
        this.totalBytes += chunk.byteLength;
        if (this.limitBytes === undefined) {
            this.value = Buffer.concat([this.value, chunk]);
            return;
        }
        this.value = Buffer.concat([this.value, chunk]).subarray(-this.limitBytes);
    }

    public result(): { output: string; omittedBytes: number } {
        const text = this.value.toString('utf8');
        return {
            output: this.limitBytes === undefined ? text : text.trim(),
            omittedBytes: Math.max(0, this.totalBytes - this.value.byteLength),
        };
    }
}

function resourceLockPath(root: string): string {
    return join(root, lockName);
}

function resourceReservationRoot(root: string): string {
    return join(root, reservationName);
}

function processStartedAt(pid: number): string | undefined {
    if (platform() === 'win32') {
        const result = spawnSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`,
            ],
            { encoding: 'utf8' }
        );
        return result.status === 0 ? result.stdout.trim() || undefined : undefined;
    }
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
    if (result.status !== 0) {
        return undefined;
    }
    return result.stdout.trim() || undefined;
}

function isCurrentProcess(owner: LockOwner): boolean {
    return isSameProcess(owner.pid, owner.processStartedAt, processTreeHost);
}

function readOwner(path: string): LockOwner {
    return JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8')) as LockOwner;
}

function withReaper<Result>(path: string, action: () => Result): Result {
    const reaperPath = `${path}.reaper`;
    try {
        mkdirSync(reaperPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`validation lock recovery is busy at ${reaperPath}`, { cause: error });
        }
        throw error;
    }
    try {
        return action();
    } finally {
        rmSync(reaperPath, { recursive: true, force: true });
    }
}

export function acquireResourceLock(input: { root?: string; command?: string } = {}): ResourceLock {
    const root = input.root ?? tmpdir();
    const path = resourceLockPath(root);
    const token = randomUUID();
    const candidatePath = `${path}.candidate-${token}`;
    const currentProcessStart = processStartedAt(process.pid);
    if (currentProcessStart === undefined) {
        throw new Error('cannot identify the current process for validation admission');
    }
    const owner: LockOwner = {
        token,
        pid: process.pid,
        cwd: process.cwd(),
        command: input.command ?? process.argv.join(' '),
        startedAt: new Date().toISOString(),
        processStartedAt: currentProcessStart,
    };
    mkdirSync(candidatePath);
    writeFileSync(join(candidatePath, 'owner.json'), `${JSON.stringify(owner, null, 2)}\n`, 'utf8');

    let published = false;
    while (!published) {
        try {
            renameSync(candidatePath, path);
            published = true;
            continue;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST' && code !== 'ENOTEMPTY') {
                rmSync(candidatePath, { recursive: true, force: true });
                throw error;
            }
        }

        let current: LockOwner;
        try {
            current = readOwner(path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                continue;
            }
            try {
                withReaper(path, () => {
                    try {
                        readOwner(path);
                        return;
                    } catch (recheckError) {
                        if ((recheckError as NodeJS.ErrnoException).code === 'ENOENT') {
                            return;
                        }
                    }
                    const corruptPath = `${path}.corrupt-${randomUUID()}`;
                    renameSync(path, corruptPath);
                    rmSync(corruptPath, { recursive: true, force: true });
                });
                continue;
            } catch (recoveryError) {
                rmSync(candidatePath, { recursive: true, force: true });
                throw new Error(`validation lock at ${path} is unreadable and cannot be quarantined`, {
                    cause: recoveryError,
                });
            }
        }
        if (isCurrentProcess(current)) {
            rmSync(candidatePath, { recursive: true, force: true });
            throw new Error(
                `validation is busy: pid ${current.pid} running ${current.command} since ${current.startedAt} from ${current.cwd}`
            );
        }

        try {
            withReaper(path, () => {
                const rechecked = readOwner(path);
                if (rechecked.token !== current.token || isCurrentProcess(rechecked)) {
                    return;
                }
                const stalePath = `${path}.stale-${randomUUID()}`;
                renameSync(path, stalePath);
                rmSync(stalePath, { recursive: true, force: true });
            });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                rmSync(candidatePath, { recursive: true, force: true });
                throw error;
            }
        }
    }

    return {
        path,
        token,
        release: () => {
            try {
                if (readOwner(path).token === token) {
                    rmSync(path, { recursive: true, force: true });
                }
            } catch {
                // Never remove ownership that cannot be proved.
            }
        },
    };
}

type ResourceSessionInput = {
    root?: string;
    command?: string;
    requiredRssBytes?: number;
    availableMemoryBytes?: number;
    memorySampler?: () => number | undefined;
    activeRssSampler?: (owner: ReservationRecord) => number | undefined;
    processHost?: ProcessTreeHost;
    memoryReserveBytes?: number;
    waitIntervalMs?: number;
    onWait?: (message: string) => void;
    processToken?: string;
    orphanTimeoutMs?: number;
};

function readReservation(path: string): ReservationOwner {
    return JSON.parse(readFileSync(path, 'utf8')) as ReservationOwner;
}

function writeReservation(path: string, owner: ReservationOwner): void {
    const candidate = `${path}.candidate-${randomUUID()}`;
    writeFileSync(candidate, `${JSON.stringify(owner, null, 2)}\n`, 'utf8');
    renameSync(candidate, path);
}

function reservationStatePrefix(path: string): string {
    return `${path.slice(0, -'.json'.length)}.state.`;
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
            const state = JSON.parse(readFileSync(statePath, 'utf8')) as ReservationState;
            if (latest === undefined || state.recordedAt > latest.recordedAt) {
                latest = state;
            }
        } catch {
            // Incomplete candidates never replace the last complete state.
        }
    }
    return latest;
}

function writeReservationState(path: string, state: Omit<ReservationState, 'recordedAt'>): void {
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

function removeReservation(path: string): void {
    rmSync(path, { force: true });
    const prefix = reservationStatePrefix(path);
    for (const name of readdirSync(dirname(path))) {
        const statePath = join(dirname(path), name);
        if (statePath.startsWith(prefix)) {
            rmSync(statePath, { force: true });
        }
    }
}

function reservationWithState(path: string): ReservationRecord {
    return { ...readReservation(path), ...readReservationState(path) };
}

export function reservationProcessTree(owner: ReservationRecord): ProcessTreeState {
    const tracked = new Map<number, string>();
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
    const childStartedAt =
        owner.childPid === undefined
            ? owner.childStartedAt
            : (tree.identities.get(owner.childPid) ?? owner.childStartedAt);
    const childRetired =
        owner.childPid !== undefined &&
        childStartedAt !== undefined &&
        tree.invalidated.get(owner.childPid)?.has(childStartedAt) === true;
    return owner.childPid !== undefined && !childRetired && isSameProcess(owner.childPid, childStartedAt, host);
}

function reservationInOrphanGrace(owner: ReservationRecord): boolean {
    return owner.processToken !== undefined && (owner.orphanUntil ?? 0) > Date.now();
}

export function reservationIsLive(owner: ReservationRecord, host: ProcessTreeHost = processTreeHost): boolean {
    if (reservationProcessesAlive(owner, host)) {
        return true;
    }
    const tree = reservationProcessTree(owner);
    const rssBytes = reservationTreeRssBytes(owner, tree, host);
    if (rssBytes === undefined || rssBytes > 0) {
        return true;
    }
    return reservationInOrphanGrace(owner);
}

// An admitted command is killed at its timeout and its orphan grace is that same timeout,
// so no command can hold a reservation longer than two of the longest profile timeouts.
const longestProfileTimeoutMs = Math.max(...Object.values(profiles).map((profile) => profile.timeoutMs));
export const staleUnreadableReservationMs = longestProfileTimeoutMs * 2;

// The most memory any admitted command can reserve: a profile ceiling or a measured script budget.
const largestGrantableRssBytes = Math.max(
    ...Object.values(profiles).map((profile) => profile.maxRssBytes),
    ...measuredScriptBudgets.values()
);

type ReservationProbe =
    { status: 'live'; owner: ReservationRecord } | { status: 'dead' } | { status: 'unusable'; reason: string };

// A record that cannot be read, or whose fields make the liveness check throw (for example a
// non-iterable trackedProcesses), is unusable: its command may still run.
function probeReservation(path: string, host: ProcessTreeHost): ReservationProbe {
    try {
        const owner = reservationWithState(path);
        if (!reservationIsLive(owner, host)) {
            return { status: 'dead' };
        }
        // A live owner short-circuits liveness, so validate the tracked list the sampler will iterate.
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
        // An mtime further ahead than the horizon is clock damage, not a record written by a live command.
        return Math.abs(Date.now() - statSync(path).mtimeMs) > staleUnreadableReservationMs;
    } catch {
        return false;
    }
}

function liveReservations(root: string, host: ProcessTreeHost): Array<{ owner: ReservationRecord; path: string }> {
    mkdirSync(root, { recursive: true });
    const live: Array<{ owner: ReservationRecord; path: string }> = [];
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        const name = entry.name;
        // Only regular files are records; anything else here is not ours to read or delete.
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
            // Records are written atomically, so an unusable one is external damage and its
            // command may still run: hold the largest budget until the file is provably stale.
            removeReservation(path);
        } else if (existsSync(path)) {
            live.push({ owner: unreadableReservationOwner(path), path });
        }
    }
    return live;
}

function inheritedResourceSession(root: string): ResourceSession | undefined {
    const inheritedToken = process.env[RESOURCE_SESSION_ENV];
    if (inheritedToken === undefined) {
        return undefined;
    }
    const path = join(resourceReservationRoot(root), `${inheritedToken}.json`);
    try {
        const owner = readReservation(path);
        if (owner.token === inheritedToken && isCurrentProcess(owner)) {
            return { root, reservationPath: path, token: inheritedToken, owned: false, release: () => undefined };
        }
    } catch {
        // Invalid inherited state must seek fresh admission.
    }
    return undefined;
}

export async function enterResourceSession(input: ResourceSessionInput = {}): Promise<ResourceSession> {
    const root = input.root ?? process.env[RESOURCE_ROOT_ENV] ?? tmpdir();
    const inherited = inheritedResourceSession(root);
    if (inherited !== undefined) {
        return inherited;
    }

    const reservationsRoot = resourceReservationRoot(root);
    const requiredRssBytes = Math.max(
        input.requiredRssBytes ?? profiles.focused.maxRssBytes,
        minimumCommandBudgetBytes
    );
    const reserveBytes = input.memoryReserveBytes ?? defaultMemoryReserveBytes;
    const readAvailableMemory = input.memorySampler ?? (() => input.availableMemoryBytes ?? availableMemoryBytes());
    const processHost = input.processHost ?? processTreeHost;
    const sampleActiveRss = input.activeRssSampler ?? ((owner) => reservationRssBytes(owner, processHost));
    const waitIntervalMs = input.waitIntervalMs ?? 1_000;
    const token = randomUUID();
    const reservationPath = join(reservationsRoot, `${token}.json`);
    const processStart = processStartedAt(process.pid);
    if (processStart === undefined) {
        throw new Error('cannot identify the current process for validation admission');
    }
    const owner: ReservationOwner = {
        token,
        pid: process.pid,
        cwd: process.cwd(),
        command: input.command ?? process.argv.join(' '),
        startedAt: new Date().toISOString(),
        processStartedAt: processStart,
        reservedRssBytes: requiredRssBytes,
        ...(input.processToken === undefined ? {} : { processToken: input.processToken }),
        ...(input.processToken === undefined
            ? {}
            : { orphanUntil: Date.now() + (input.orphanTimeoutMs ?? profiles.focused.timeoutMs) }),
    };
    let waitReported = false;

    while (true) {
        let lock: ResourceLock | undefined;
        try {
            lock = acquireResourceLock({ root, command: 'validation admission' });
            const availableBytes = readAvailableMemory();
            if (availableBytes === undefined) {
                throw new Error('available memory could not be measured');
            }
            const reservations = liveReservations(reservationsRoot, processHost);
            let activeHeadroomBytes = 0;
            for (const reservation of reservations) {
                const rssBytes = sampleActiveRss(reservation.owner);
                if (rssBytes === undefined) {
                    if (!existsSync(reservation.path)) {
                        continue;
                    }
                    // reservationIsLive keeps an unreadable reservation alive, so an unreadable
                    // sample is unknown usage: hold its full reservation and keep waiting while
                    // its owner may still run. A dead owner past its orphan grace never recovers.
                    if (
                        !reservationProcessesAlive(reservation.owner, processHost) &&
                        !reservationInOrphanGrace(reservation.owner)
                    ) {
                        throw new Error('active validation memory could not be measured');
                    }
                    activeHeadroomBytes += reservation.owner.reservedRssBytes;
                    continue;
                }
                activeHeadroomBytes += Math.max(0, reservation.owner.reservedRssBytes - rssBytes);
            }
            const requiredAvailableBytes = reserveBytes + requiredRssBytes + activeHeadroomBytes;
            if (availableBytes >= requiredAvailableBytes) {
                writeReservation(reservationPath, owner);
                return {
                    root,
                    reservationPath,
                    token,
                    owned: true,
                    release: () => removeReservation(reservationPath),
                };
            }
            const message = `waiting for validation capacity: need ${Math.ceil(requiredAvailableBytes / 1024 ** 2)} MiB, ${Math.floor(availableBytes / 1024 ** 2)} MiB available`;
            if (!waitReported) {
                input.onWait?.(message);
                waitReported = true;
            }
        } catch (error) {
            if (!(error instanceof Error) || !error.message.startsWith('validation is busy:')) {
                throw error;
            }
        } finally {
            lock?.release();
        }
        await new Promise((resolve) => setTimeout(resolve, waitIntervalMs));
    }
}

function setSessionProcessIdentity(session: ResourceSession, processToken: string, childPid: number): void {
    if (!session.owned) {
        return;
    }
    const owner = readReservation(session.reservationPath);
    if (owner.token === session.token && isCurrentProcess(owner)) {
        writeReservationState(session.reservationPath, {
            processToken,
            childPid,
            childStartedAt: processStartedAt(childPid),
            trackedProcesses: [],
        });
    }
}

function publishTrackedProcesses(session: ResourceSession, tree: ProcessTreeState): boolean {
    if (!session.owned) {
        return true;
    }
    try {
        const owner = reservationWithState(session.reservationPath);
        if (owner.token !== session.token || !isCurrentProcess(owner)) {
            return false;
        }
        writeReservationState(session.reservationPath, {
            processToken: owner.processToken ?? 'unowned',
            ...(owner.childPid === undefined ? {} : { childPid: owner.childPid }),
            ...(owner.childStartedAt === undefined ? {} : { childStartedAt: owner.childStartedAt }),
            trackedProcesses: [...tree.identities].map(([pid, startedAt]) => ({ pid, startedAt })),
            invalidatedProcesses: [...tree.invalidated].flatMap(([pid, starts]) =>
                [...starts].map((startedAt) => ({ pid, startedAt }))
            ),
            pendingProcesses: [...tree.pending].map(([pid, pending]) => ({ pid, ...pending })),
        });
        return true;
    } catch {
        return false;
    }
}

export function parseCgroupAvailableBytes(limit: string, usage: string): number | undefined {
    if (limit.trim() === 'max') {
        return undefined;
    }
    const limitBytes = Number(limit.trim());
    const usageBytes = Number(usage.trim());
    if (!Number.isFinite(limitBytes) || !Number.isFinite(usageBytes) || limitBytes <= 0 || usageBytes < 0) {
        return undefined;
    }
    if (limitBytes >= 2 ** 60) {
        return undefined;
    }
    return Math.max(0, limitBytes - usageBytes);
}

function cgroupAvailableMemoryBytes(): number | undefined {
    const candidates: Array<readonly [string, string]> = [];
    const addHierarchy = (root: string, relativePath: string, limitName: string, usageName: string) => {
        const segments = relativePath.split('/').filter(Boolean);
        while (true) {
            candidates.push([join(root, ...segments, limitName), join(root, ...segments, usageName)]);
            if (segments.length === 0) {
                break;
            }
            segments.pop();
        }
    };
    try {
        for (const line of readFileSync('/proc/self/cgroup', 'utf8').trim().split('\n')) {
            const [hierarchy, controllers, cgroupPath] = line.split(':');
            if (cgroupPath === undefined) {
                continue;
            }
            const relativePath = cgroupPath.replace(/^\/+/, '');
            if (hierarchy === '0' && controllers === '') {
                addHierarchy('/sys/fs/cgroup', relativePath, 'memory.max', 'memory.current');
            } else if ((controllers ?? '').split(',').includes('memory')) {
                addHierarchy('/sys/fs/cgroup/memory', relativePath, 'memory.limit_in_bytes', 'memory.usage_in_bytes');
            }
        }
    } catch {
        // Standard root paths remain valid outside Linux cgroup namespaces.
    }
    if (candidates.length === 0) {
        candidates.push(
            ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.current'],
            ['/sys/fs/cgroup/memory/memory.limit_in_bytes', '/sys/fs/cgroup/memory/memory.usage_in_bytes']
        );
    }
    let minimumAvailable: number | undefined;
    for (const [limitPath, usagePath] of candidates) {
        try {
            const available = parseCgroupAvailableBytes(
                readFileSync(limitPath, 'utf8'),
                readFileSync(usagePath, 'utf8')
            );
            if (available !== undefined) {
                minimumAvailable = minimumAvailable === undefined ? available : Math.min(minimumAvailable, available);
            }
        } catch {
            // Try the next cgroup layout.
        }
    }
    return minimumAvailable;
}

export function availableMemoryBytes(): number | undefined {
    if (platform() === 'darwin') {
        const result = spawnSync('memory_pressure', ['-Q'], { encoding: 'utf8' });
        const match = /System-wide memory free percentage:\s*(\d+)%/.exec(`${result.stdout}\n${result.stderr}`);
        if (result.status === 0 && match?.[1] !== undefined) {
            return totalmem() * (Number(match[1]) / 100);
        }
        return undefined;
    }
    if (platform() === 'linux') {
        // freemem() reports MemFree, which the page cache keeps near zero on
        // busy hosts; MemAvailable is the kernel's reclaimable estimate.
        try {
            const memAvailableBytes = parseMemAvailableBytes(readFileSync('/proc/meminfo', 'utf8'));
            if (memAvailableBytes !== undefined) {
                const cgroupAvailableBytes = cgroupAvailableMemoryBytes();
                return cgroupAvailableBytes === undefined
                    ? memAvailableBytes
                    : Math.min(memAvailableBytes, cgroupAvailableBytes);
            }
        } catch {
            // Fall through to freemem() when /proc/meminfo is unreadable.
        }
    }
    return freemem();
}

export function parseMemAvailableBytes(meminfo: string): number | undefined {
    const match = /^MemAvailable:\s*(\d+)\s*kB$/m.exec(meminfo);
    return match?.[1] === undefined ? undefined : Number(match[1]) * 1024;
}

const psColumns = 'pid=,ppid=,pgid=,rss=,command=';

export function psSamplingArgs(hostPlatform: NodeJS.Platform, sessionToken: string | undefined): string[] {
    // BSD `ps` (macOS) accepts the mixed form `eww -axo`, and that is what Darwin keeps,
    // unchanged. procps-ng 4.x (current Linux) rejects mixing the undashed BSD prefix with
    // dashed `-axo` — "must set personality to get -x option" — which stopped every
    // guard-wrapped run with reason 'monitor' on such hosts before a command could start.
    // The undashed `axo` selects the same every-process set and is accepted by procps 3.x,
    // 4.x, and BSD alike, so every non-Darwin host samples through it.
    if (sessionToken === undefined) {
        return ['-axo', psColumns];
    }
    if (hostPlatform === 'darwin') {
        return ['eww', '-axo', psColumns];
    }
    return ['eww', 'axo', psColumns];
}

function processCensus(sessionToken?: string): { rows: ProcessRow[]; rawOutput?: string } | undefined {
    if (platform() === 'win32') {
        const result = spawnSync(
            'powershell.exe',
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress',
            ],
            { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
        );
        if (result.status !== 0 || result.stdout.trim() === '') {
            return undefined;
        }
        try {
            const parsed = JSON.parse(result.stdout) as
                | { ProcessId: number; ParentProcessId: number; WorkingSetSize: number }[]
                | { ProcessId: number; ParentProcessId: number; WorkingSetSize: number };
            const rows = (Array.isArray(parsed) ? parsed : [parsed]).map((row) => ({
                pid: row.ProcessId,
                parentPid: row.ParentProcessId,
                processGroupId: row.ProcessId,
                rssBytes: row.WorkingSetSize,
                sessionOwned: false,
                command: '',
            }));
            if (!usableProcessRows(rows)) {
                return undefined;
            }
            return { rows };
        } catch {
            return undefined;
        }
    }
    const samplingArgs = psSamplingArgs(platform(), sessionToken);
    const result = spawnSync('ps', samplingArgs, { encoding: 'utf8', timeout: 5_000, maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0) {
        return undefined;
    }
    const rows = result.stdout
        .split('\n')
        .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line))
        .filter((match): match is RegExpExecArray => match !== null)
        .map((match) => ({
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            processGroupId: Number(match[3]),
            rssBytes: Number(match[4]) * 1024,
            sessionOwned:
                sessionToken !== undefined && match[5]?.includes(`${PROCESS_SESSION_ENV}=${sessionToken}`) === true,
            command: match[5] ?? '',
        }));
    if (!usableProcessRows(rows)) {
        return undefined;
    }
    return { rows, rawOutput: result.stdout };
}

function usableProcessRows(rows: ProcessRow[]): boolean {
    return (
        rows.some((row) => row.pid === process.pid) &&
        rows.every(
            (row) =>
                Number.isSafeInteger(row.pid) &&
                row.pid > 0 &&
                Number.isSafeInteger(row.parentPid) &&
                row.parentPid >= 0 &&
                Number.isSafeInteger(row.processGroupId) &&
                row.processGroupId >= 0 &&
                Number.isSafeInteger(row.rssBytes) &&
                row.rssBytes >= 0
        )
    );
}

function processTable(sessionToken?: string): ProcessRow[] | undefined {
    return processCensus(sessionToken)?.rows;
}

const processTreeHost: ProcessTreeHost = {
    platform,
    processTable,
    processStartedAt,
    kill: (pid, signal) => process.kill(pid, signal),
    terminateWindowsTree: (pid) => {
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    },
};

function boundedPositiveInteger(value: string | undefined, cap: number): string {
    const parsed = value === undefined ? Number.NaN : Number(value);
    return String(Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, cap) : cap);
}

/**
 * The heap ceiling tracks this run's RSS budget rather than a constant.
 *
 * A fixed ceiling below the budget cannot make the run safer: the RSS monitor
 * already kills anything that exceeds `--max-rss-mib`, so that is the limit
 * that binds. What a lower fixed ceiling does instead is abort commands whose
 * legitimate peak sits between the two — V8 aborts on an OOM mark-compact
 * rather than failing the check the caller asked for, and the caller cannot
 * raise it, because a second `--max-old-space-size` appended by a child wins
 * over this one and silently defeats the guard entirely.
 *
 * A caller asking for less than the budget still gets what it asked for.
 */
function boundedNodeOptions(value: string | undefined, ceilingMib: number): string {
    const pattern = /--max[-_]old[-_]space[-_]size(?:=|\s+)(\d+)/g;
    const limits = [...(value ?? '').matchAll(pattern)].map((match) => Number(match[1]));
    const heapLimit = Math.min(ceilingMib, ...limits.filter((limit) => Number.isFinite(limit) && limit > 0));
    const retained = (value ?? '').replaceAll(pattern, '').trim();
    return `${retained} --max-old-space-size=${heapLimit}`.trim();
}

function boundedEnvironment(
    session: ResourceSession,
    source: NodeJS.ProcessEnv,
    processToken: string,
    heapCeilingMib: number,
    tempDirectory: string,
    diskReserveBytes: number
): NodeJS.ProcessEnv {
    return {
        ...source,
        [RESOURCE_SESSION_ENV]: session.token,
        [RESOURCE_ROOT_ENV]: session.root,
        [PROCESS_SESSION_ENV]: processToken,
        TMPDIR: tempDirectory,
        TMP: tempDirectory,
        TEMP: tempDirectory,
        [DISK_RESERVE_ENV]: String(diskReserveBytes / 1024 ** 2),
        NODE_OPTIONS: boundedNodeOptions(source.NODE_OPTIONS, heapCeilingMib),
        CARGO_BUILD_JOBS: boundedPositiveInteger(source.CARGO_BUILD_JOBS, 2),
        RUST_TEST_THREADS: boundedPositiveInteger(source.RUST_TEST_THREADS, 2),
    };
}

type ProcessMetadata = Extract<ReturnType<typeof captureProcessGroupSnapshot>, { status: 'available' }>['rows'][number];

const storageRecoveryHost: Omit<StorageRecoveryHost, 'fileState'> = {
    platform,
    currentPid: process.pid,
    identityState: (identity, report) => storageIdentityState(identity, report, processTreeHost),
    processCensus,
};

function killedByTimeout(error: Error | undefined): boolean {
    return error !== undefined && 'code' in error && error.code === 'ETIMEDOUT';
}

type ScopedFileState =
    | { kind: 'alive' }
    | { kind: 'uncovered'; pids: number[]; reason?: string }
    | { kind: 'expired' }
    | { kind: 'unavailable'; reason: string };

// Reads only the processes a whole catalog missed. A PID absent from a usable read stays
// uncovered even when it has exited: it may have forked a storage user after the process
// lists were taken, so only a fresh observation can cover it. An inspection diagnostic also
// requires a fresh observation, retaining its stable reason. Other failures leave proof unavailable.
function scopedDarwinFileState(
    pids: number[],
    uid: number,
    tempDirectories: string[],
    deadline: number
): ScopedFileState {
    const result = spawnSync('lsof', ['-nP', '-F0pfnt', '-a', '-u', String(uid), '-p', pids.join(',')], {
        encoding: 'utf8',
        timeout: Math.max(1, deadline - Date.now()),
        maxBuffer: 16 * 1024 * 1024,
    });
    if (killedByTimeout(result.error)) {
        return { kind: 'expired' };
    }
    // lsof exits 1 without diagnostics when a selected PID no longer exists; that PID stays uncovered.
    if ((result.status !== 0 && result.status !== 1) || result.stderr !== '') {
        return { kind: 'unavailable', reason: 'lsof-scoped-command-unavailable' };
    }
    let parseReason = 'unclassified';
    const refusals: LsofRefusal[] = [];
    const census =
        result.stdout === ''
            ? { pids: new Set<number>(), files: [] }
            : parseLsofCensus(result.stdout, (reason, detail, pid) => {
                  if (reason === 'file-inspection-diagnostic' && detail !== undefined && pid !== undefined) {
                      refusals.push({ pid, detail });
                      return;
                  }
                  parseReason = reason;
              });
    if (census === undefined) {
        const { liveOrUnknown, departed } =
            parseReason === 'unclassified' ? classifyLsofRefusals(refusals, uid, deadline) : {};
        if (liveOrUnknown !== undefined) {
            return {
                kind: 'uncovered',
                pids,
                reason: `lsof-scoped-fields-unusable:file-inspection-diagnostic:${liveOrUnknown.detail}`,
            };
        }
        if (departed !== undefined) {
            return { kind: 'uncovered', pids };
        }
        return parseReason === 'descriptor-type-missing'
            ? { kind: 'uncovered', pids }
            : { kind: 'unavailable', reason: `lsof-scoped-fields-unusable:${parseReason}` };
    }
    if ([...census.pids].some((pid) => !pids.includes(pid))) {
        return { kind: 'unavailable', reason: 'lsof-scoped-unrequested-pid' };
    }
    if (census.files.some(({ path }) => referencesStoragePath(path, tempDirectories))) {
        return { kind: 'alive' };
    }
    return { kind: 'uncovered', pids: pids.filter((pid) => !census.pids.has(pid)) };
}

export function readStorageDescriptor(
    path: string,
    ports: {
        readLink: (path: string) => string;
        inspectLink: (path: string) => void;
    } = {
        readLink: readlinkSync,
        inspectLink: (path) => {
            lstatSync(path);
        },
    }
): string | undefined {
    try {
        return ports.readLink(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
        try {
            ports.inspectLink(path);
        } catch (inspectionError) {
            if ((inspectionError as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw inspectionError;
            }
            // Enumerating /proc/self/fd would reopen the enumerator's own slot.
            // Metadata checks distinguish a closed slot from a lost FD directory.
            ports.inspectLink(dirname(path));
            return undefined;
        }
        // A recreated or still-present slot cannot grant proof of no file use.
        throw error;
    }
}

type LinuxFileSnapshot = { pid: number; tgid: number; uids: number[]; state: string; threads: number };

export function parseLinuxFileSnapshot(output: string): LinuxFileSnapshot | undefined {
    if (output.length > 16_384 || !output.endsWith('\n')) {
        return undefined;
    }
    const fields = new Map<string, string>();
    for (const line of output.split('\n')) {
        const match = /^(Pid|Tgid|Uid|State|Threads):[\t ]*(.*)$/.exec(line);
        if (match === null) {
            continue;
        }
        const [, key, value] = match;
        if (key === undefined || value === undefined || fields.has(key)) {
            return undefined;
        }
        fields.set(key, value.trim());
    }
    const state = /^([RSDTtXZPI])(?:[\t ]+\([a-z ]+\))?$/.exec(fields.get('State') ?? '')?.[1];
    const ids = ['Pid', 'Tgid', 'Threads'].map((key) => {
        const value = fields.get(key) ?? '';
        return /^\d+$/.test(value) ? Number(value) : NaN;
    });
    const uidField = fields.get('Uid') ?? '';
    const uids = /^\d+[\t ]+\d+[\t ]+\d+[\t ]+\d+$/.test(uidField) ? uidField.split(/[\t ]+/).map(Number) : [];
    const [pid, tgid, threads] = ids;
    if (
        state === undefined ||
        pid === undefined ||
        tgid === undefined ||
        threads === undefined ||
        ids.some((value) => !Number.isSafeInteger(value) || value <= 0) ||
        uids.length !== 4 ||
        uids.some((value) => !Number.isSafeInteger(value))
    ) {
        return undefined;
    }
    return { pid, tgid, threads, uids, state };
}

type LinuxFilePorts = {
    inspectUid: (pid: number) => number;
    readCwd: (pid: number) => string;
    listDescriptors: (pid: number) => string[];
    readDescriptor: (pid: number, fd: string) => string | undefined;
    readStatus: (pid: number) => string;
    isGone: (pid: number) => boolean;
    startedBeforeSupervisor?: (pid: number) => boolean;
    now?: () => number;
    wait?: (milliseconds: number) => void;
};

function waitSynchronously(milliseconds: number): void {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

// A denied FD list is resampled at this pace inside the proof deadline. The cap equals
// the deadline at this pace, so termination never depends on the clock port alone.
const LINUX_EXIT_RESAMPLE_MS = 10;
const LINUX_EXIT_RESAMPLES = 500;

export function parseLinuxStartTicks(stat: string): number | undefined {
    // The command name may contain spaces and parentheses; fields resume after its last ')'.
    const commandEnd = stat.lastIndexOf(') ');
    if (commandEnd < 0 || stat.length > 4096 || !stat.endsWith('\n')) {
        return undefined;
    }
    // proc(5) field 22, starttime, is the twentieth field after the command name.
    const startTime = stat
        .slice(commandEnd + 2)
        .trimEnd()
        .split(' ')[19];
    if (startTime === undefined || !/^\d+$/.test(startTime) || !Number.isSafeInteger(Number(startTime))) {
        return undefined;
    }
    return Number(startTime);
}

function readLinuxStartTicks(pid: number): number | undefined {
    return parseLinuxStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
}

function currentLinuxStartTicks(): number | undefined {
    if (platform() !== 'linux') {
        return undefined;
    }
    try {
        return readLinuxStartTicks(process.pid);
    } catch {
        return undefined;
    }
}

// The bound is the live supervisor's start when it is given, otherwise the start ticks
// recorded by the dead supervisor that created the storage. Ticks count from boot, so a
// record from an earlier boot compares only against processes that cannot descend from it.
export function linuxFilePorts(
    supervisorPid?: number,
    startTicks: (pid: number) => number | undefined = readLinuxStartTicks,
    ownerStartTicks?: number
): LinuxFilePorts {
    return {
        inspectUid: (pid) => lstatSync(`/proc/${pid}`).uid,
        readCwd: (pid) => readlinkSync(`/proc/${pid}/cwd`),
        listDescriptors: (pid) => readdirSync(`/proc/${pid}/fd`),
        readDescriptor: (pid, fd) => readStorageDescriptor(`/proc/${pid}/fd/${fd}`),
        readStatus: (pid) => readFileSync(`/proc/${pid}/status`, 'utf8'),
        isGone: processIsGone,
        startedBeforeSupervisor: (pid) => {
            if (supervisorPid === undefined && ownerStartTicks === undefined) {
                return false;
            }
            try {
                const started = startTicks(pid);
                const supervisorStarted = supervisorPid === undefined ? ownerStartTicks : startTicks(supervisorPid);
                return started !== undefined && supervisorStarted !== undefined && started < supervisorStarted;
            } catch {
                return false;
            }
        },
    };
}

function linuxTerminalFilesReleased(snapshot: LinuxFileSnapshot | undefined, pid: number, uid: number): boolean {
    // Linux drops files/fs before publishing EXIT_ZOMBIE. nr_threads includes
    // the unreaped leader and drops other threads only after their file release.
    return (
        snapshot !== undefined &&
        snapshot.pid === pid &&
        snapshot.tgid === pid &&
        snapshot.uids.every((value) => value === uid) &&
        snapshot.state === 'Z' &&
        snapshot.threads === 1
    );
}

function linuxInspectionFailure(pid: number, phase: string, error: unknown, snapshot: LinuxFileSnapshot | undefined) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    const safeCode = typeof code === 'string' && /^[A-Z][A-Z0-9]{0,15}$/.test(code) ? code : 'unknown';
    const status =
        snapshot === undefined
            ? 'unknown'
            : `${snapshot.pid}/${snapshot.tgid}/${snapshot.uids.join(',')}/${snapshot.state}/${snapshot.threads}`;
    return `proc-inspection-unavailable:pid=${pid}:phase=${phase}:error=${safeCode}:pid/tgid/uids/state/threads=${status}`;
}

export function linuxStorageFileState(
    pids: number[],
    uid: number,
    tempDirectories: string[],
    deadline: number,
    report: (reason: string) => void = () => {},
    ports: LinuxFilePorts = linuxFilePorts()
): 'alive' | 'dead' | 'unknown' {
    const unknown = (reason: string): 'unknown' => {
        report(reason);
        return 'unknown';
    };
    const now = ports.now ?? Date.now;
    const wait = ports.wait ?? waitSynchronously;
    const sampleStatus = (pid: number): LinuxFileSnapshot | undefined => {
        if (now() > deadline) {
            return undefined;
        }
        try {
            return parseLinuxFileSnapshot(ports.readStatus(pid));
        } catch {
            // Diagnostics cannot turn an unavailable inspection into proof.
            return undefined;
        }
    };
    const filesReleased = (pid: number, zombieProves: boolean, snapshot: LinuxFileSnapshot | undefined) =>
        ports.isGone(pid) || (zombieProves && now() <= deadline && linuxTerminalFilesReleased(snapshot, pid, uid));
    let descriptors = 0;
    for (const pid of pids) {
        if (now() > deadline) {
            return unknown('proc-time-bound');
        }
        let phase = 'root';
        try {
            if (ports.inspectUid(pid) !== uid) {
                return unknown(`proc-uid-changed:pid=${pid}`);
            }
            phase = 'cwd';
            if (referencesStoragePath(ports.readCwd(pid), tempDirectories)) {
                return 'alive';
            }
            phase = 'fd-list';
            const fds = ports.listDescriptors(pid);
            phase = 'fd-link';
            for (const fd of fds) {
                if (now() > deadline || ++descriptors > 65_536 || !/^\d+$/.test(fd)) {
                    return unknown('proc-descriptor-bound');
                }
                const path = ports.readDescriptor(pid, fd);
                if (path !== undefined && referencesStoragePath(path, tempDirectories)) {
                    return 'alive';
                }
            }
        } catch (error) {
            if (ports.isGone(pid)) {
                continue;
            }
            const code = (error as NodeJS.ErrnoException).code;
            if (
                phase !== 'root' &&
                (code === 'EACCES' || code === 'EPERM') &&
                ports.startedBeforeSupervisor?.(pid) === true
            ) {
                // A same-UID process this account cannot inspect holds credentials beyond
                // the guard's, as long-lived session services can. Starting before the
                // supervisor proves only that it inherited no working directory or descriptor
                // from the run, not that it never opens the storage path later. An older
                // same-account process explicitly handed that path is, like a descendant that
                // changes privilege, outside what this census can prove.
                continue;
            }
            // An exiting task drops its mm before tearing down its address space, closing its
            // files and turning zombie; from the first step the kernel owns /proc/<pid>/fd as
            // root. A same-UID exit therefore denies the FD list while its status still reads
            // live, or zombie with other threads, until it settles. Only a later gone or
            // single-thread zombie sample proves that the denial was the exit.
            const exitDenial = code === 'EACCES' && phase === 'fd-list';
            let snapshot = sampleStatus(pid);
            let released = filesReleased(pid, code === 'ENOENT' || exitDenial, snapshot);
            for (let resample = 0; !released && exitDenial && resample < LINUX_EXIT_RESAMPLES; resample++) {
                if (now() >= deadline) {
                    break;
                }
                wait(LINUX_EXIT_RESAMPLE_MS);
                snapshot = sampleStatus(pid);
                released = filesReleased(pid, true, snapshot);
            }
            if (released) {
                continue;
            }
            return unknown(linuxInspectionFailure(pid, phase, error, snapshot));
        }
    }
    if (now() > deadline) {
        return unknown('proc-time-bound');
    }
    return 'dead';
}

// Unrelated same-account work, such as a concurrent census's own `ps`, can be born between
// any inspection and its re-list. Each such arrival discards the whole observation for a
// complete replacement until this bound or the original proof deadline runs out.
const LINUX_CENSUS_OBSERVATIONS = 32;

export function linuxStorageFileCensus(
    pids: number[],
    uid: number,
    tempDirectories: string[],
    deadline: number,
    report: (reason: string) => void,
    ports: {
        readProcessUsers: () => number[] | string;
        isGone: (pid: number) => boolean;
        files?: LinuxFilePorts;
        now?: () => number;
    }
): 'alive' | 'dead' | 'unknown' {
    const unknown = (reason: string): 'unknown' => {
        report(reason);
        return 'unknown';
    };
    const now = ports.now ?? Date.now;
    const files = ports.files ?? linuxFilePorts();
    const waitForExit = files.wait ?? waitSynchronously;
    // Processes inspected before a paced exit resample are stale by its end, so an
    // observation that waited can only lead to a fresh complete one, never to proof.
    const resamples = { count: 0 };
    const observedFiles: LinuxFilePorts = {
        ...files,
        wait: (milliseconds) => {
            resamples.count += 1;
            waitForExit(milliseconds);
        },
    };
    for (let observation = 0; observation < LINUX_CENSUS_OBSERVATIONS; observation++) {
        resamples.count = 0;
        const state = linuxStorageFileState(pids, uid, tempDirectories, deadline, report, observedFiles);
        if (state !== 'dead') {
            return state;
        }
        const currentPids = ports.readProcessUsers();
        if (typeof currentPids === 'string') {
            return unknown(currentPids);
        }
        const uninspectedPid = currentPids.find((pid) => !pids.includes(pid) && !ports.isGone(pid));
        if (now() >= deadline) {
            return unknown('proc-time-bound');
        }
        if (uninspectedPid === undefined && resamples.count === 0) {
            return 'dead';
        }
        if (observation === LINUX_CENSUS_OBSERVATIONS - 1) {
            return unknown(
                uninspectedPid === undefined ? 'proc-time-bound' : `proc-live-pid-uninspected:pid=${uninspectedPid}`
            );
        }
        // Discard the stale inspection; each replacement covers the whole fresh list.
        pids = currentPids;
    }
    return unknown('file-census-unavailable');
}

// supervisorPid names the live process that spawned the run, never a later reclaimer:
// only processes that predate it are known not to have inherited from the run.
// ownerStartTicks is that supervisor's recorded start, which outlives it for recovery.
export function storageFileState(
    tempDirectories: string[],
    ownedPids: number[],
    report: (reason: string) => void = () => {},
    supervisorPid?: number,
    ownerStartTicks?: number,
    darwinBirthsBeforeSpawn?: ReadonlyMap<number, number>
): 'alive' | 'dead' | 'unknown' {
    // Every inconclusive exit must retain an inspection failure until fresh proof resolves it.
    let inspectionDiagnostic: string | undefined;
    const unknown = (reason: string): 'unknown' => {
        report(inspectionDiagnostic ?? reason);
        return 'unknown';
    };
    const uid = process.getuid?.();
    if (uid === undefined || process.geteuid?.() !== uid) {
        return unknown('guard-uid-ambiguous');
    }
    const deadline = Date.now() + 5_000;
    try {
        // The automatic census covers this account, relying on private owned storage.
        // It cannot prove safety for a descendant that changes privilege or account.
        for (const path of new Set(tempDirectories.flatMap((temp) => [temp, dirname(temp)]))) {
            try {
                const metadata = lstatSync(path);
                if (!metadata.isDirectory() || metadata.uid !== uid || (metadata.mode & 0o777) !== 0o700) {
                    return unknown('storage-not-private-same-uid');
                }
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    return unknown('storage-metadata-unavailable');
                }
            }
        }
        const readProcessUsers = (): number[] | string => {
            if (Date.now() >= deadline) {
                return 'file-census-time-bound';
            }
            const users = spawnSync('ps', ['-axo', 'pid=,uid='], {
                encoding: 'utf8',
                timeout: Math.max(1, deadline - Date.now()),
                maxBuffer: 16 * 1024 * 1024,
            });
            if (killedByTimeout(users.error)) {
                return 'file-census-time-bound';
            }
            if (users.status !== 0 || users.stderr !== '') {
                return 'process-users-unavailable';
            }
            const pids = sameUserProcessIds(users.stdout, uid, process.pid, ownedPids);
            if (pids === undefined || pids.length > 8192) {
                return 'process-users-unusable';
            }
            return Date.now() >= deadline ? 'file-census-time-bound' : pids;
        };
        let pids = readProcessUsers();
        if (typeof pids === 'string') {
            return unknown(pids);
        }
        if (platform() === 'darwin') {
            // Expiry reports the last omission unless an inspection diagnostic stayed unproved.
            let uncovered = 'file-census-time-bound';
            let sawHolder = false;
            const unproved = (reason: string): 'alive' | 'unknown' => (sawHolder ? 'alive' : unknown(reason));
            const expired = () => unproved(uncovered);
            for (let observation = 0; Date.now() < deadline; observation += 1) {
                if (observation > 0) {
                    pids = readProcessUsers();
                    if (typeof pids === 'string') {
                        return pids === 'file-census-time-bound' ? expired() : unproved(pids);
                    }
                }
                let birthsBefore: Map<number, number> | undefined;
                if (supervisorPid !== undefined && darwinBirthsBeforeSpawn !== undefined) {
                    birthsBefore = readDarwinProcessBirths(deadline);
                }
                const result = spawnSync('lsof', ['-nP', '-F0pfnt', '-a', '-u', String(uid)], {
                    encoding: 'utf8',
                    timeout: Math.max(1, deadline - Date.now()),
                    maxBuffer: 16 * 1024 * 1024,
                });
                if (killedByTimeout(result.error)) {
                    return expired();
                }
                if (result.status !== 0 || result.stderr !== '') {
                    return unproved('lsof-command-unavailable');
                }
                let parseReason = 'unclassified';
                const refusals: LsofRefusal[] = [];
                const census = parseLsofCensus(result.stdout, (reason, detail, pid) => {
                    if (reason === 'file-inspection-diagnostic' && detail !== undefined && pid !== undefined) {
                        refusals.push({ pid, detail });
                        return;
                    }
                    parseReason = reason;
                });
                if (census === undefined) {
                    // A descriptor can close or become uninspectable between lsof's field reads. Discard
                    // that catalog; only a wholly valid fresh observation can prove safety.
                    const { liveOrUnknown, departed } =
                        parseReason === 'unclassified' ? classifyLsofRefusals(refusals, uid, deadline) : {};
                    if (liveOrUnknown !== undefined) {
                        inspectionDiagnostic ??= `lsof-fields-unusable:file-inspection-diagnostic:${liveOrUnknown.detail}`;
                        continue;
                    }
                    if (departed !== undefined) {
                        uncovered = `lsof-inspected-pid-left:${departed.detail}`;
                        continue;
                    }
                    if (parseReason === 'descriptor-type-missing') {
                        uncovered = `lsof-fields-unusable:${parseReason}`;
                        continue;
                    }
                    return unproved(`lsof-fields-unusable:${parseReason}`);
                }
                if (Date.now() >= deadline) {
                    return expired();
                }
                const holders = [
                    ...new Set(
                        census.files
                            .filter(({ path }) => referencesStoragePath(path, tempDirectories))
                            .map(({ pid }) => pid)
                    ),
                ];
                let borrowerProof: string | undefined;
                if (holders.length > 0) {
                    sawHolder = true;
                    if (
                        supervisorPid === undefined ||
                        darwinBirthsBeforeSpawn === undefined ||
                        birthsBefore === undefined
                    ) {
                        return 'alive';
                    }
                    const birthsAfter = readDarwinProcessBirths(deadline);
                    if (birthsAfter === undefined || Date.now() >= deadline) {
                        return 'alive';
                    }
                    borrowerProof = darwinExternalBorrowers(
                        holders,
                        ownedPids,
                        supervisorPid,
                        darwinBirthsBeforeSpawn,
                        birthsBefore,
                        birthsAfter
                    );
                    if (borrowerProof === undefined) {
                        return 'alive';
                    }
                }
                const completeVerdict = (): 'alive' | 'dead' => {
                    if (borrowerProof === undefined) {
                        return 'dead';
                    }
                    report(borrowerProof);
                    return 'alive';
                };
                // lsof can finish a catalog captured before a new borrower starts.
                // Require coverage of processes observed on both sides of inspection.
                const currentPids = readProcessUsers();
                if (typeof currentPids === 'string') {
                    return currentPids === 'file-census-time-bound' ? expired() : unproved(currentPids);
                }
                const missing = new Map<number, string>();
                // A missed process found gone after the closing list was taken may have forked a
                // storage user after it; only a fresh observation, whose lists include any heir,
                // can cover it. A process that left no heir is simply absent from the fresh lists.
                const exited: number[] = [];
                // A missed zombie holds no files, but it may have forked before it exited.
                const zombies: number[] = [];
                const closingPids = new Set(currentPids);
                let onlySameUidPids = true;
                for (const pid of new Set([...pids, ...currentPids])) {
                    if (census.pids.has(pid)) {
                        continue;
                    }
                    if (processIsGone(pid)) {
                        // Gone before the closing list was taken, it left any child in that list.
                        if (closingPids.has(pid)) {
                            exited.push(pid);
                        }
                        continue;
                    }
                    if (Date.now() > deadline) {
                        return expired();
                    }
                    const snapshot = processFileSnapshot(pid, Math.max(1, deadline - Date.now()));
                    // XNU closes the file table before publishing SZOMB. This only
                    // proves absence of file use, never release of the PID identity.
                    if (snapshot?.uid === uid && snapshot.state === 'Z') {
                        zombies.push(pid);
                        continue;
                    }
                    // Found alive after the closing list was taken, it may have outlived that list.
                    if (snapshot === undefined && processIsGone(pid)) {
                        exited.push(pid);
                        continue;
                    }
                    // Any same-UID state, including ps's undetermined `?`, earns inspection, never a skip.
                    onlySameUidPids &&= snapshot?.uid === uid;
                    missing.set(pid, `${pid}/${snapshot?.uid ?? 'unknown'}/${snapshot?.state ?? 'unknown'}`);
                }
                if (Date.now() >= deadline) {
                    return expired();
                }
                if (missing.size === 0 && exited.length === 0 && zombies.length === 0) {
                    return completeVerdict();
                }
                const describe = (pids: number[]) =>
                    `lsof-live-pid-missing:count=${pids.length}:pid/uid/state=${pids
                        .slice(0, 4)
                        .map((pid) => missing.get(pid))
                        .join(',')}`;
                if (!onlySameUidPids) {
                    return unproved(describe([...missing.keys()]));
                }
                if (exited.length > 0) {
                    // This observation cannot prove release, so it spends no scoped read.
                    uncovered = `lsof-missed-pid-exited:count=${exited.length}:pid=${exited.slice(0, 4).join(',')}`;
                    continue;
                }
                if (missing.size > 0) {
                    uncovered = describe([...missing.keys()]);
                    // lsof can omit a live same-UID process, or finish before one is born. Other
                    // work keeps starting processes, so read the missed ones directly; coverage
                    // stays within this observation and is never pooled with earlier catalogs.
                    const scoped = scopedDarwinFileState([...missing.keys()], uid, tempDirectories, deadline);
                    if (scoped.kind === 'alive') {
                        return 'alive';
                    }
                    if (scoped.kind === 'uncovered' && scoped.reason !== undefined) {
                        inspectionDiagnostic ??= scoped.reason;
                    }
                    if (scoped.kind === 'expired' || Date.now() >= deadline) {
                        return expired();
                    }
                    if (scoped.kind === 'unavailable') {
                        return unproved(scoped.reason);
                    }
                    if (scoped.pids.length > 0) {
                        // Discard the whole observation: a fresh catalog must cover what stayed missed.
                        uncovered = describe(scoped.pids);
                        continue;
                    }
                }
                // A missed holder read clean, or a zombie, may already have handed storage to a
                // new process.
                const heirs = missedProcessHeirs(
                    [...missing.keys(), ...zombies],
                    new Set([...pids, ...currentPids]),
                    uid,
                    deadline
                );
                if (heirs === 'file-census-time-bound' || Date.now() >= deadline) {
                    return expired();
                }
                if (typeof heirs === 'string') {
                    return unproved(heirs);
                }
                if (heirs.length === 0) {
                    return completeVerdict();
                }
                uncovered = `lsof-missed-pid-heir:count=${heirs.length}:pid=${heirs.slice(0, 4).join(',')}`;
            }
            return expired();
        }
        if (platform() !== 'linux') {
            return unknown('file-census-platform-unavailable');
        }
        return linuxStorageFileCensus(pids, uid, tempDirectories, deadline, report, {
            readProcessUsers,
            isGone: processIsGone,
            files: linuxFilePorts(supervisorPid, readLinuxStartTicks, ownerStartTicks),
        });
    } catch {
        return unknown('file-census-unavailable');
    }
}

// An inherited override takes whole MiB, as --disk-reserve-mib does. 1.5 MiB converts to a whole
// byte count, so the byte check alone would admit it.
function inheritedDiskReserveBytes(env: NodeJS.ProcessEnv): number {
    const inheritedMib = env[DISK_RESERVE_ENV];
    if (inheritedMib === undefined) {
        return DEFAULT_DISK_RESERVE_BYTES;
    }
    const mib = Number(inheritedMib);
    if (!Number.isSafeInteger(mib) || mib < 1 || !Number.isSafeInteger(mib * 1024 ** 2)) {
        throw new Error(`disk reserve ${DISK_RESERVE_ENV} must be a positive safe integer MiB count`);
    }
    return mib * 1024 ** 2;
}

function resolveDiskReserveBytes(value: number | undefined, env: NodeJS.ProcessEnv): number {
    const bytes = value ?? inheritedDiskReserveBytes(env);
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
        throw new Error('disk reserve must be a positive safe integer byte count');
    }
    return bytes;
}

// A directory whose owner record cannot be read is skipped by every later recovery, so it never reclaims.
function describeCensus(verdict: string | undefined, reasons: readonly string[]): string {
    return [verdict ?? 'unobserved', ...reasons].join(' ');
}

type ObservedStorageOwner = Parameters<ReturnType<typeof storageRecoveryPorts>['sessionState']>[0];

function storageRecordReadable(path: string, token: string, expected?: ObservedStorageOwner): boolean {
    try {
        const owner = readStorageOwner(path, token);
        return owner !== undefined && (expected === undefined || JSON.stringify(owner) === JSON.stringify(expected));
    } catch {
        return false;
    }
}

export async function runGuardedCommand(input: GuardedCommandInput): Promise<GuardedCommandResult> {
    const profile = profiles[input.profile];
    const cwd = input.cwd ?? process.cwd();
    const sourceEnv = input.env ?? process.env;
    const diskReserveBytes = resolveDiskReserveBytes(input.diskReserveBytes, sourceEnv);
    const timeoutMs = input.timeoutMs ?? profile.timeoutMs;
    const output =
        input.showOutput === true
            ? new OutputTail()
            : new OutputTail(input.outputLimitBytes ?? defaultOutputLimitBytes);
    const memoryReserveBytes = input.memoryReserveBytes ?? defaultMemoryReserveBytes;
    const readAvailableMemory = input.memorySampler ?? (() => input.availableMemoryBytes ?? availableMemoryBytes());
    const maxRssBytes =
        input.maxRssBytes ??
        resolveDefaultMaxRssBytes({ profile: input.profile, command: input.command, args: input.args });
    const processToken = randomUUID();
    let session: ResourceSession | undefined;
    let recheckWaitReported = false;
    while (session === undefined) {
        const candidate = await enterResourceSession({
            root: input.admissionRoot,
            command: [input.command, ...input.args].join(' '),
            requiredRssBytes: maxRssBytes,
            memorySampler: readAvailableMemory,
            memoryReserveBytes,
            waitIntervalMs: input.admissionWaitIntervalMs,
            onWait: (message) => console.error(message),
            processToken,
            orphanTimeoutMs: timeoutMs,
        });
        let recheckedAvailableBytes: number | undefined;
        try {
            recheckedAvailableBytes = readAvailableMemory();
        } catch (error) {
            candidate.release();
            throw error;
        }
        if (recheckedAvailableBytes !== undefined && recheckedAvailableBytes >= memoryReserveBytes + maxRssBytes) {
            session = candidate;
            break;
        }
        candidate.release();
        if (!recheckWaitReported) {
            console.error('waiting for validation capacity: memory changed during admission');
            recheckWaitReported = true;
        }
        await new Promise((resolve) => setTimeout(resolve, input.admissionWaitIntervalMs ?? 1_000));
    }
    const ownedSession = session.owned;
    let availableBytes: number | undefined;
    try {
        availableBytes = readAvailableMemory();
    } catch (error) {
        if (ownedSession) {
            session.release();
        }
        throw error;
    }
    const permittedRssBytes = availableBytes === undefined ? 0 : availableBytes - memoryReserveBytes;
    const requiredBudgetBytes = ownedSession ? maxRssBytes : minimumCommandBudgetBytes;
    if (availableBytes === undefined || permittedRssBytes < requiredBudgetBytes) {
        if (ownedSession) {
            session.release();
        }
        return {
            code: null,
            signal: null,
            reason: 'pressure',
            output:
                availableBytes === undefined
                    ? 'available memory could not be measured'
                    : `available memory leaves less than ${Math.ceil(requiredBudgetBytes / 1024 ** 2)} MiB after the system reserve`,
            omittedBytes: 0,
            peakRssBytes: 0,
            maxRssBytes,
            durationMs: 0,
            cleanupEvidence: { phase: 'unavailable', run: null, process: 'not-started', storage: 'unavailable' },
        };
    }
    if (processTable() === undefined) {
        if (ownedSession) {
            session.release();
        }
        return {
            code: null,
            signal: null,
            reason: 'monitor',
            output: 'process memory monitoring is unavailable',
            omittedBytes: 0,
            peakRssBytes: 0,
            maxRssBytes,
            durationMs: 0,
            cleanupEvidence: { phase: 'unavailable', run: null, process: 'not-started', storage: 'unavailable' },
        };
    }
    // The last census verdict and its diagnostics, kept per sessionState call so the final release
    // attempt can tell a proved holder or a stable obstruction from a transient lost proof.
    const storageProof: {
        verdict: 'alive' | 'dead' | 'unknown' | undefined;
        reasons: string[];
        // The first census of this run that proved a holder or hit a stable obstruction. A later,
        // weaker census never clears it: the holder may still be running.
        obstruction: string | undefined;
        diagnostic: string | undefined;
        externalBorrowerOwner: ObservedStorageOwner | undefined;
    } = {
        verdict: undefined,
        reasons: [],
        obstruction: undefined,
        diagnostic: undefined,
        externalBorrowerOwner: undefined,
    };
    let darwinBirthsBeforeSpawn: Map<number, number> | undefined;
    if (platform() === 'darwin') {
        darwinBirthsBeforeSpawn = readDarwinProcessBirths(Date.now() + 1_000);
    }
    const storagePorts = storageRecoveryPorts(
        (reason) => {
            storageProof.reasons.push(reason);
        },
        {
            ...storageRecoveryHost,
            fileState: (...args) => storageFileState(...args, darwinBirthsBeforeSpawn),
            ...input.storageHost,
        }
    );
    let evidenceVerdict: 'alive' | 'dead' | 'unknown' | undefined;
    const censusSessionState = storagePorts.sessionState;
    // localReleaseAllowed reads ports.sessionState at call time, so replacing it observes both paths.
    storagePorts.sessionState = (...args) => {
        storageProof.reasons = [];
        storageProof.verdict = undefined;
        const verdict = censusSessionState(...args);
        storageProof.verdict = verdict;
        const [owner] = args;
        if (owner.token !== processToken) {
            return verdict;
        }
        evidenceVerdict = verdict;
        const externalBorrowers = verdict === 'alive' && isDarwinExternalBorrowerProof(storageProof.reasons);
        if (externalBorrowers) {
            storageProof.externalBorrowerOwner = owner;
        }
        const unstable = verdict === 'unknown' && areTransientProofReasons(storageProof.reasons);
        if (verdict !== 'dead' && !externalBorrowers && !unstable && storageProof.obstruction === undefined) {
            storageProof.obstruction = describeCensus(verdict, storageProof.reasons);
            storageProof.diagnostic = verdict === 'unknown' ? storageProof.reasons[0] : undefined;
        }
        return verdict;
    };
    let storage: ReturnType<typeof createGuardStorage>;
    try {
        const supervisorStart = processStartedAt(process.pid);
        if (supervisorStart === undefined) {
            throw new Error('cannot identify the current process for guard storage');
        }
        storage = (input.storageFactory ?? createGuardStorage)({
            root: input.storageRoot ?? resolveGuardStorageRoot(cwd),
            token: processToken,
            owner: { pid: process.pid, startedAt: supervisorStart, startTicks: currentLinuxStartTicks() },
            ports: storagePorts,
        });
    } catch (error) {
        if (ownedSession) {
            session.release();
        }
        throw error;
    }
    const cleanupEvidence = (processState: GuardOriginalEvidence['process']): Omit<GuardOriginalEvidence, 'reason'> => {
        const evidence = storage.evidence();
        const owner = evidence.owner;
        let storageState: GuardOriginalEvidence['storage'] = 'unknown';
        if (evidence.removed) {
            storageState = 'removed';
        } else if (evidenceVerdict === 'alive') {
            storageState = 'held';
        }
        return {
            phase: owner.phase,
            run: { token: owner.token, supervisor: owner.owner, directoryIdentity: owner.directoryIdentity },
            process: processState,
            storage: storageState,
        };
    };
    const releaseBeforeSpawn = async (): Promise<boolean> => {
        const removed = await storage.release(true).catch(() => false);
        if (ownedSession) {
            session.release();
        }
        return removed;
    };
    const retainedStorageDiagnostic = '; guard storage retained: ownership or process-tree exit unproved';
    const systemVolume = platform() === 'win32' ? parse(process.env.SystemRoot ?? process.execPath).root : '/';
    // Only the system volume freezes the machine when it fills; other volumes carry no reserve.
    const diskPaths = [systemVolume];
    const admissionDiskFailure = diskStorageFailure(diskPaths, diskReserveBytes, input.diskSampler);
    if (admissionDiskFailure !== undefined) {
        const removed = await releaseBeforeSpawn();
        return {
            code: null,
            signal: null,
            reason: admissionDiskFailure.reason,
            ...(admissionDiskFailure.reason === 'pressure' && removed ? { refusedBeforeStart: true as const } : {}),
            output: `${admissionDiskFailure.message}${removed ? '' : retainedStorageDiagnostic}`,
            omittedBytes: 0,
            peakRssBytes: 0,
            maxRssBytes,
            durationMs: 0,
            cleanupEvidence: cleanupEvidence('not-started'),
        };
    }
    const startedAt = Date.now();
    const tree = createProcessTreeState();
    const tracked = tree.identities;
    const signalFailures: Array<{ pid: number; signal: Parameters<typeof process.kill>[1]; errno: string }> = [];
    let signalFailureCount = 0;
    const commandProcessHost: ProcessTreeHost = {
        ...processTreeHost,
        kill: (pid, signal) => {
            try {
                return process.kill(pid, signal);
            } catch (error) {
                const errno = processSignalErrno(error);
                if (signal !== 0 && errno !== 'ESRCH') {
                    signalFailureCount += 1;
                    if (signalFailures.length < 16) {
                        signalFailures.push({ pid, signal, errno });
                    }
                }
                throw error;
            }
        },
    };
    const spawningOwner = () => {
        const owner = storage.evidence().owner;
        return { token: owner.token, supervisor: owner.owner, directoryIdentity: owner.directoryIdentity };
    };
    try {
        storage.markSpawning();
        input.beforeSpawn?.(spawningOwner());
    } catch (error) {
        if (!(await releaseBeforeSpawn())) {
            throw new Error(`${error instanceof Error ? error.message : String(error)}${retainedStorageDiagnostic}`, {
                cause: error,
            });
        }
        input.onPreSpawnDisposed?.(spawningOwner());
        throw error;
    }
    let child: ReturnType<typeof spawn>;
    try {
        child = spawn(input.command, input.args, {
            cwd,
            env: boundedEnvironment(
                session,
                sourceEnv,
                processToken,
                Math.floor(maxRssBytes / 1024 ** 2),
                storage.tempDirectory,
                diskReserveBytes
            ),
            detached: platform() !== 'win32',
            stdio: ['ignore', 'pipe', 'pipe'],
        });
    } catch (error) {
        if (!(await releaseBeforeSpawn())) {
            throw new Error(`${error instanceof Error ? error.message : String(error)}${retainedStorageDiagnostic}`, {
                cause: error,
            });
        }
        input.onPreSpawnDisposed?.(spawningOwner());
        throw error;
    }
    const childCompletion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
    // Setup-error containment may await tree exit before the caller awaits this promise.
    void childCompletion.catch(() => undefined);
    let treeObservation: ProcessTreeObservation | undefined;
    let blockingTreeObservation: ProcessTreeObservation | undefined;
    const waitForTreeExit = async (timeout: number): Promise<boolean> => {
        if (child.pid === undefined) {
            return true;
        }
        return waitForProcessTreeExit(child.pid, tree, processToken, timeout, commandProcessHost, (observation) => {
            treeObservation = observation;
            if (observation.blockedBy !== 'none') {
                blockingTreeObservation = observation;
            }
        });
    };
    const terminateTree = (signal: NodeJS.Signals) => {
        if (child.pid !== undefined) {
            terminateProcessTree(child.pid, signal, tree, processToken, commandProcessHost);
        }
    };
    let storageRemoved = false;
    let treeExitProved = false;
    let releaseThrew = false;
    let releaseFailure: ReturnType<typeof storageReleaseFailure> | undefined;
    const cleanupStorage = async (): Promise<boolean> => {
        if (storageRemoved) {
            return true;
        }
        const treeStopped = await waitForTreeExit(2_000);
        treeExitProved = treeStopped;
        storageProof.verdict = undefined;
        storageProof.reasons = [];
        const removed = await storage.release(treeStopped).catch((error: unknown) => {
            releaseThrew = true;
            releaseFailure ??= storageReleaseFailure(error, storageProof.verdict);
            return false;
        });
        if (ownedSession && treeStopped) {
            session.release();
        }
        storageRemoved = removed;
        return removed;
    };
    let peakRssBytes = 0;
    let reason: GuardedCommandResult['reason'];
    let interruptedSignal: NodeJS.Signals | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let processSamplerFailures = 0;
    let hostSamplerFailures = 0;
    let lastHostPressureSample = 0;
    const stop = (nextReason: NonNullable<GuardedCommandResult['reason']>) => {
        const childPid = child.pid;
        if (reason !== undefined || childPid === undefined) {
            return;
        }
        reason = nextReason;
        const stopMonotonicNs = process.hrtime.bigint().toString();
        let processGroup: ReturnType<typeof captureProcessGroupSnapshot>;
        try {
            processGroup = (input.processSnapshot ?? captureProcessGroupSnapshot)(childPid);
        } catch {
            processGroup = { status: 'unavailable' };
        }
        const diagnostic = `guard stop diagnostic: ${JSON.stringify({
            reason: nextReason,
            monotonicNs: stopMonotonicNs,
            command: basename(input.command).slice(0, 256),
            argumentCount: input.args.length,
            parentPid: process.pid,
            childPid,
            processGroup,
        })}\n`;
        output.append(Buffer.from(diagnostic));
        try {
            process.stderr.write(diagnostic);
        } catch {
            /* The stop must still proceed. */
        }
        terminateTree('SIGTERM');
        forceKillTimer = setTimeout(() => terminateTree('SIGKILL'), 5_000);
    };
    // Hoisted so the process.on registrations above the spawn-gap comment can name them
    // before these lines execute; they only ever run on a later loop turn.
    function onSigint(): void {
        onInterrupt('SIGINT');
    }
    function onSigterm(): void {
        onInterrupt('SIGTERM');
    }
    function onInterrupt(signal: NodeJS.Signals): void {
        if (interruptedSignal !== undefined && child.pid !== undefined) {
            terminateTree('SIGKILL');
            return;
        }
        interruptedSignal = signal;
        stop('signal');
    }
    // Handlers must exist before the blocking post-spawn work below (start-time probing,
    // identity publication): until they are registered, a SIGINT or SIGTERM kills this
    // process by default disposition — orphaning the just-spawned, detached child this
    // guard exists to contain. They cannot run before the current synchronous region,
    // which initializes every binding they read, has finished, because libuv delivers
    // signals to the event loop, never mid-tick.
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    if (child.pid !== undefined) {
        const childStartedAt = processStartedAt(child.pid);
        if (childStartedAt !== undefined) {
            tracked.set(child.pid, childStartedAt);
        }
        try {
            setSessionProcessIdentity(session, processToken, child.pid);
            storage.recordProcesses(
                childStartedAt === undefined ? undefined : { pid: child.pid, startedAt: childStartedAt },
                tracked
            );
        } catch (error) {
            terminateProcessTree(child.pid, 'SIGKILL', tree, processToken, processTreeHost);
            const cleaned = await cleanupStorage();
            if (forceKillTimer !== undefined) {
                clearTimeout(forceKillTimer);
            }
            process.removeListener('SIGINT', onSigint);
            process.removeListener('SIGTERM', onSigterm);
            throw new Error(
                `validation process identity could not be published${cleaned ? '' : '; guard storage retained: ownership or process-tree exit unproved'}`,
                { cause: error }
            );
        }
    }
    child.stdout?.on('data', (chunk: Buffer) => output.append(chunk));
    child.stderr?.on('data', (chunk: Buffer) => output.append(chunk));

    const sample = () => {
        if (child.pid === undefined) {
            return;
        }
        const rssBytes = sampleProcessTree(child.pid, tree, processToken, commandProcessHost);
        if (rssBytes === undefined) {
            processSamplerFailures += 1;
            if (processSamplerFailures >= 3) {
                stop('monitor');
            }
            return;
        }
        processSamplerFailures = 0;
        peakRssBytes = Math.max(peakRssBytes, rssBytes);
        if (rssBytes > maxRssBytes) {
            stop('memory');
        }
        const now = Date.now();
        if (now - lastHostPressureSample >= (input.hostSampleIntervalMs ?? hostPressureSampleIntervalMs)) {
            lastHostPressureSample = now;
            if (!publishTrackedProcesses(session, tree)) {
                stop('monitor');
                return;
            }
            storage.recordProcesses(undefined, tracked);
            const diskFailure = diskStorageFailure(diskPaths, diskReserveBytes, input.diskSampler);
            if (diskFailure !== undefined) {
                output.append(Buffer.from(`\n${diskFailure.message}\n`));
                stop(diskFailure.reason);
                return;
            }
            const currentAvailableBytes = readAvailableMemory();
            if (currentAvailableBytes === undefined) {
                hostSamplerFailures += 1;
                if (hostSamplerFailures >= 3) {
                    stop('monitor');
                }
            } else {
                hostSamplerFailures = 0;
                if (currentAvailableBytes < memoryReserveBytes) {
                    stop('pressure');
                }
            }
        }
    };
    try {
        sample();
    } catch (error) {
        if (child.pid !== undefined) {
            terminateTree('SIGKILL');
        }
        const cleaned = await cleanupStorage();
        if (forceKillTimer !== undefined) {
            clearTimeout(forceKillTimer);
        }
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        if (!cleaned) {
            throw new Error(
                `${error instanceof Error ? error.message : String(error)}; guard storage retained: ownership or process-tree exit unproved`,
                { cause: error }
            );
        }
        throw error;
    }
    // A sampler that throws on a tick cannot reject the caller (the run is already awaited
    // elsewhere), so it counts as a sampler failure and stops the run under reason 'monitor',
    // preserving containment instead of crashing the host.
    const sampleTick = () => {
        try {
            sample();
        } catch {
            hostSamplerFailures += 1;
            if (hostSamplerFailures >= 3) {
                stop('monitor');
            }
        }
    };
    const sampleTimer = setInterval(sampleTick, input.sampleIntervalMs ?? defaultSampleIntervalMs);
    const timeoutTimer = setTimeout(() => stop('timeout'), timeoutMs);

    const completeSpawnedCommand = async () => {
        try {
            const result = await childCompletion;
            if (child.pid !== undefined && reason === undefined) {
                const exitedCleanly = await waitForTreeExit(500);
                if (!exitedCleanly) {
                    terminateTree('SIGTERM');
                    const exitedAfterTerm = await waitForTreeExit(1_000);
                    if (!exitedAfterTerm) {
                        terminateTree('SIGKILL');
                        const exitedAfterKill = await waitForTreeExit(2_000);
                        if (!exitedAfterKill) {
                            output.append(
                                Buffer.from('\nprocess-tree exit could not be proved after forced cleanup\n')
                            );
                            reason = 'leak';
                        }
                    }
                }
            }
            if (child.pid !== undefined && reason !== undefined) {
                await waitForTreeExit(7_000);
            }
            await cleanupStorage();
            return { succeeded: true as const, result };
        } catch (error) {
            await cleanupStorage();
            return { succeeded: false as const, error };
        } finally {
            clearInterval(sampleTimer);
            clearTimeout(timeoutTimer);
            process.removeListener('SIGINT', onSigint);
            process.removeListener('SIGTERM', onSigterm);
            if (forceKillTimer !== undefined) {
                clearTimeout(forceKillTimer);
            }
            // The existing final attempt can prove removal after the first attempt could not.
            await cleanupStorage();
        }
    };
    const completion = await completeSpawnedCommand();
    if (!completion.succeeded) {
        if (!storageRemoved) {
            throw new Error(
                `${completion.error instanceof Error ? completion.error.message : String(completion.error)}; guard storage retained: ownership or process-tree exit unproved`,
                { cause: completion.error }
            );
        }
        if (child.pid === undefined) input.onPreSpawnDisposed?.(spawningOwner());
        throw completion.error;
    }
    // A tree that exited with only the storage census unproved is a verdict about the census, not
    // the command: keeping the storage is the safe outcome and a later guarded run reclaims it.
    let retainedStorage: GuardedCommandResult['retainedStorage'];
    let census: string | undefined;
    if (!storageRemoved) {
        const transientlyUnproved =
            storageProof.externalBorrowerOwner === undefined &&
            storageProof.verdict === 'unknown' &&
            areTransientProofReasons(storageProof.reasons);
        const heldOnlyByExternalBorrowers =
            completion.result.code === 0 &&
            reason === undefined &&
            storageProof.verdict === 'alive' &&
            isDarwinExternalBorrowerProof(storageProof.reasons);
        if (
            treeExitProved &&
            reason !== 'leak' &&
            !releaseThrew &&
            storageProof.obstruction === undefined &&
            (transientlyUnproved || heldOnlyByExternalBorrowers) &&
            storageRecordReadable(storage.payloadPath(), processToken, storageProof.externalBorrowerOwner)
        ) {
            retainedStorage = { path: storage.payloadPath(), reason: storageProof.reasons.join('; ') };
        } else {
            census = storageProof.obstruction ?? describeCensus(storageProof.verdict, storageProof.reasons);
            const finalCensus = describeCensus(storageProof.verdict, storageProof.reasons);
            if (storageProof.diagnostic !== undefined) {
                output.append(Buffer.from(`\nguard storage file-use proof unavailable: ${storageProof.diagnostic}\n`));
            }
            output.append(
                Buffer.from(
                    `\nguard storage retained: process-tree exit or storage ownership could not be proved\nguard storage final census: ${finalCensus}\n`
                )
            );
            const diagnostic = describeStorageProofFailure(
                storageProof.obstruction,
                storageProof.diagnostic,
                storageProof.verdict,
                storageProof.reasons,
                releaseFailure
            );
            if (diagnostic !== undefined) {
                output.append(Buffer.from(`\nguard storage diagnostic: ${diagnostic}\n`));
            }
            reason ??= 'leak';
        }
    }
    if (child.pid !== undefined && !treeExitProved) {
        let processGroup: ReturnType<typeof captureProcessGroupSnapshot>;
        try {
            processGroup = (input.processSnapshot ?? captureProcessGroupSnapshot)(child.pid);
        } catch {
            processGroup = { status: 'unavailable' };
        }
        const blockingPid =
            blockingTreeObservation?.blockingTracked?.pid ??
            blockingTreeObservation?.sessionPid ??
            blockingTreeObservation?.ownedPid;
        let blockingProcess: { status: 'unavailable' } | { status: 'available'; row: ProcessMetadata | undefined } = {
            status: 'unavailable',
        };
        if (blockingPid !== undefined) {
            try {
                const snapshot = captureProcessGroupOfPid(blockingPid);
                if (snapshot.status === 'available') {
                    blockingProcess = {
                        status: 'available',
                        row: snapshot.rows.find((row) => row.pid === blockingPid),
                    };
                }
            } catch {
                // Diagnostic failure must not replace the cleanup failure.
            }
        }
        output.append(
            Buffer.from(
                `\nguard cleanup diagnostic: ${JSON.stringify({
                    treeExitProved,
                    lastObservation: boundedProcessTreeObservation(treeObservation),
                    blockingObservation: boundedProcessTreeObservation(blockingTreeObservation),
                    metadataAtReport: { processGroup, blockingProcess },
                    signalFailures,
                    signalFailuresTruncated: signalFailureCount > signalFailures.length,
                })}\n`
            )
        );
    }
    const tail = output.result();
    let processState: GuardOriginalEvidence['process'] = 'unknown';
    if (child.pid === undefined) {
        processState = 'not-started';
    } else if (treeExitProved) {
        processState = 'exited';
    }
    const guarded: GuardedCommandResult = {
        ...completion.result,
        signal: interruptedSignal ?? completion.result.signal,
        reason,
        retainedStorage,
        census,
        ...tail,
        peakRssBytes,
        maxRssBytes,
        durationMs: Date.now() - startedAt,
        cleanupEvidence: cleanupEvidence(processState),
    };
    if (!storageRemoved || (child.pid !== undefined && !treeExitProved)) {
        guarded.cleanupUnproved = true;
    }
    return guarded;
}

export function emitGuardedResult(label: string, result: GuardedCommandResult, showSuccessOutput = false): number {
    const peakMiB = Math.ceil(result.peakRssBytes / 1024 ** 2);
    const durationSeconds = (result.durationMs / 1000).toFixed(1);
    const succeeded = result.code === 0 && result.reason === undefined;
    const retainedWarning =
        result.retainedStorage === undefined
            ? undefined
            : `${label}: warning: guard storage retained, not proved free (${result.retainedStorage.reason}): ${result.retainedStorage.path}`;
    if (succeeded) {
        if (showSuccessOutput && result.output !== '') {
            console.log(result.output);
        }
        console.log(`${label}: OK (${durationSeconds}s, peak ${peakMiB} MiB)`);
        if (retainedWarning !== undefined) {
            console.warn(retainedWarning);
        }
        return 0;
    }

    const outcome = result.reason ?? `exit ${result.code ?? result.signal ?? 'unknown'}`;
    console.error(`${label}: FAILED (${outcome}, ${durationSeconds}s, peak ${peakMiB} MiB)`);
    if (result.reason === 'memory') {
        const budgetMiB = Math.ceil(result.maxRssBytes / 1024 ** 2);
        console.error(
            `${label}: peak ${peakMiB} MiB exceeded the ${budgetMiB} MiB RSS budget; rerun with --max-rss-mib above the peak, or record a budget above it in measuredScriptBudgets`
        );
    }
    if (result.omittedBytes > 0) {
        console.error(`[${result.omittedBytes} earlier output bytes suppressed]`);
    }
    if (result.output !== '') {
        console.error(result.output);
    }
    if (retainedWarning !== undefined) {
        console.error(retainedWarning);
    }
    if (result.reason === 'signal') {
        return result.signal === 'SIGINT' ? 130 : 143;
    }
    return 1;
}

export function hasExplicitTarget(args: string[]): boolean {
    const ignoredRoots = new Set(['.', 'bench', 'check', 'clippy', 'fuzz', 'run', 'scripts', 'src', 'test', 'watch']);
    const scopedOptions = new Set(['--bench', '--bin', '--example', '--package', '--test', '-p']);
    return args.some((argument, index) => {
        if (argument === '--' || argument.startsWith('-') || ignoredRoots.has(argument)) {
            return false;
        }
        const previous = args[index - 1];
        if (previous !== undefined && scopedOptions.has(previous)) {
            return true;
        }
        if (previous !== undefined && previous !== '--' && previous.startsWith('-')) {
            return false;
        }
        return true;
    });
}

export type DetectedLane = {
    primaryRoot: string;
    laneName: string;
    branch: string;
    headSha: string;
    worktreePath: string;
};

type CargoProofRun = NonNullable<GuardOriginalEvidence['run']>;
type CargoProofClaim = { path: string; bytes: Buffer; dev: number; ino: number; run: CargoProofRun };

function cargoProofClaimPath(lane: DetectedLane, digest: string): string {
    return `${guardFailureReceiptPath(lane.primaryRoot, lane.laneName)}.cargo-proof-${digest}`;
}

function hasCargoProofOrphan(path: string): boolean {
    return readdirSync(dirname(path)).some((name) => name.startsWith(`${basename(path)}.release-`));
}

function claimCargoProofAttempt(
    lane: DetectedLane,
    snapshot: GuardReceiptSnapshot,
    digest: string,
    run: CargoProofRun
): CargoProofClaim {
    const path = cargoProofClaimPath(lane, digest);
    const bytes = Buffer.from(`${JSON.stringify({ version: 1, digest, dev: snapshot.dev, ino: snapshot.ino, run })}\n`);
    try {
        writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
        throw new Error('Cargo recovery has an existing or unclaimable attempt; receipt remains stopped', {
            cause: error,
        });
    }
    if (hasCargoProofOrphan(path)) throw new Error('Cargo recovery found a concurrent orphan; attempt remains held');
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Cargo recovery attempt claim is ambiguous');
    return { path, bytes, dev: stat.dev, ino: stat.ino, run };
}

function releaseCargoProofAttempt(claim: CargoProofClaim): void {
    const claimedPath = `${claim.path}.release-${randomUUID()}`;
    renameSync(claim.path, claimedPath);
    const stat = lstatSync(claimedPath);
    if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.dev !== claim.dev ||
        stat.ino !== claim.ino ||
        !readFileSync(claimedPath).equals(claim.bytes)
    ) {
        throw new Error('Cargo recovery attempt claim changed; preserving its orphan');
    }
    rmSync(claimedPath);
}

export function readBoundCargoRecoverySnapshot(lane: DetectedLane, cwd: string, digest: string): GuardReceiptSnapshot {
    const root = realpathSync(lane.worktreePath);
    if (realpathSync(cwd) !== root) throw new Error('Cargo recovery must run at the author lane root');
    const snapshot = readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName), true);
    if (snapshot === undefined) throw new Error('Cargo recovery requires an active canonical receipt');
    const receipt = snapshot.receipt;
    if (
        createHash('sha256').update(snapshot.bytes).digest('hex') !== digest ||
        receipt.originalInvocationDigest === undefined ||
        receipt.originalInvocationDigest !== cargoTestInvocationDigest(receipt) ||
        receipt.lane !== lane.laneName ||
        receipt.branch !== lane.branch ||
        receipt.headSha !== lane.headSha ||
        receipt.cwd !== root
    )
        throw new Error('Cargo recovery receipt or lane identity does not match');
    if (
        spawnCapture('git', ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all'], {
            cwd: root,
            trim: false,
        }) !== ''
    ) {
        throw new Error('Cargo recovery requires a clean author lane');
    }
    return snapshot;
}

const defaultCapture = (command: string, args: string[], cwd?: string): string =>
    spawnCapture(command, args, { cwd, trim: false });

export function detectAuthorLane(
    cwd: string = process.cwd(),
    capture: (command: string, args: string[], cwd?: string) => string = defaultCapture,
    resolveExisting: (path: string) => string = realpathSync
): DetectedLane | undefined {
    let checkout: ReturnType<typeof locateGuardWorktree>;
    try {
        checkout = locateGuardWorktree(cwd, capture, resolveExisting);
    } catch {
        return undefined;
    }
    if (checkout === undefined) {
        return undefined;
    }
    const { primaryRoot, toplevel, canonicalToplevel, managed } = checkout;
    // Invalid registration is a refusal. Running without a receipt would bypass recovery.
    const laneName = readCustomLaneId(primaryRoot, canonicalToplevel) ?? (managed ? basename(toplevel) : undefined);
    if (laneName === undefined) {
        return undefined;
    }
    return {
        primaryRoot,
        laneName,
        branch: capture('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim(),
        headSha: capture('git', ['rev-parse', 'HEAD'], cwd).trim(),
        worktreePath: managed ? toplevel : canonicalToplevel,
    };
}

function isFileSystemError(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

export type RecoverGuardFailureReceiptPorts = {
    readdirSync?: typeof readdirSync;
    linkSync?: typeof linkSync;
    rmSync?: typeof rmSync;
};

type RecoveredGuardFailureReceipt = {
    snapshot?: GuardReceiptSnapshot;
    adoptedFromClaimPath?: string;
};

function listGuardFailureReceiptClaimPaths(receiptsDir: string, laneName: string, list: typeof readdirSync): string[] {
    let entries: string[];
    try {
        entries = list(receiptsDir);
    } catch (error) {
        if (isFileSystemError(error, 'ENOENT')) {
            return [];
        }
        throw error;
    }
    const prefix = `${laneName}.json.claim-`;
    return entries
        .filter((name) => name.startsWith(prefix))
        .sort()
        .map((name) => join(receiptsDir, name));
}

// Recovery read for a lane whose canonical receipt is absent: a kill between the clear flow's
// claim rename and its remove or restore strands the receipt bytes under
// `<receipt>.claim-<uuid>` while nothing reads them (#4514). A single orphan holding this lane's
// receipt is restored to the canonical path so the lane's stopped obligation is honored instead
// of silently dropped; anything else found under the claim namespace is refused rather than
// dropped or guessed at.
function readGuardFailureReceiptAdoptingOrphans(
    primaryRoot: string,
    laneName: string,
    ports: RecoverGuardFailureReceiptPorts = {}
): RecoveredGuardFailureReceipt {
    const canonical = readReceiptSnapshot(guardFailureReceiptPath(primaryRoot, laneName));
    if (canonical !== undefined) {
        return { snapshot: canonical };
    }

    const list = ports.readdirSync ?? readdirSync;
    const link = ports.linkSync ?? linkSync;
    const remove = ports.rmSync ?? rmSync;
    const claimPaths = listGuardFailureReceiptClaimPaths(join(primaryRoot, GUARD_FAILURES_DIR), laneName, list);
    if (claimPaths.length === 0) {
        return {};
    }
    if (claimPaths.length > 1) {
        throw new Error(
            `multiple orphaned guard-failure receipt claims for lane ${laneName} (${claimPaths.join(', ')}); refusing to pick one`
        );
    }
    const claimPath = claimPaths[0];
    if (claimPath === undefined) {
        throw new Error(`expected exactly one orphaned guard-failure receipt claim for lane ${laneName}`);
    }

    let claimed: GuardFailureReceipt;
    let claimedSnapshot: GuardReceiptSnapshot;
    try {
        const snapshot = readReceiptSnapshot(claimPath);
        if (snapshot === undefined) {
            throw new Error('claim disappeared');
        }
        claimedSnapshot = snapshot;
        claimed = snapshot.receipt;
    } catch (error) {
        throw new Error(
            `orphaned guard-failure receipt claim for lane ${laneName} at ${claimPath} does not hold this lane's receipt (${errorMessage(error)}); refusing to drop or adopt it`,
            { cause: error }
        );
    }
    if (claimed.lane !== laneName) {
        throw new Error(
            `orphaned guard-failure receipt claim for lane ${laneName} at ${claimPath} records lane ${claimed.lane}; refusing to drop or adopt it`
        );
    }

    const receiptPath = guardFailureReceiptPath(primaryRoot, laneName);
    try {
        // linkSync refuses an existing target, so a receipt a concurrent writer installs at the
        // canonical path between the absent read and this link is preserved rather than clobbered.
        link(claimPath, receiptPath);
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) {
            throw new Error(
                `could not restore the orphaned guard-failure receipt claim for lane ${laneName} from ${claimPath}: ${errorMessage(error)}`,
                { cause: error }
            );
        }
        // The canonical receipt is intact, so the obligation is honored from it and the stale
        // claim may go.
        try {
            remove(claimPath);
        } catch {
            // A leftover claim file is harmless while the canonical receipt is intact.
        }
        const snapshot = readReceiptSnapshot(receiptPath);
        return { snapshot };
    }
    try {
        remove(claimPath);
    } catch {
        // The canonical receipt holds the claimed bytes through the hard link; a leftover claim
        // file is harmless.
    }
    const snapshot = readReceiptSnapshot(receiptPath);
    if (snapshot === undefined || !sameReceiptSnapshot(snapshot, claimedSnapshot)) {
        throw new Error('adopted guard-failure receipt changed during inspection');
    }
    return { snapshot, adoptedFromClaimPath: claimPath };
}
type CliInput = {
    profile: ResourceProfile;
    explicitProfile: boolean;
    maxRssBytes?: number;
    diskReserveBytes?: number;
    requireTarget: boolean;
    showOutput: boolean;
    recover: boolean;
    recoverCargoTest?: string;
    lintTargetReplacements: LintTargetReplacement[];
    originalCwd?: string;
    command: string;
    args: string[];
};

type LintTargetReplacement = {
    oldTarget: string;
    newTarget: string;
};

function parseLintTargetReplacement(value: string | undefined): LintTargetReplacement {
    const separator = value?.indexOf('=') ?? -1;
    if (value === undefined || separator <= 0 || separator === value.length - 1) {
        throw new Error('--replace-lint-target requires OLD=NEW');
    }
    return {
        oldTarget: value.slice(0, separator),
        newTarget: value.slice(separator + 1),
    };
}

function hasTraversal(path: string): boolean {
    return path.split(/[\\/]/).includes('..');
}

function hasGlob(path: string): boolean {
    return /[*?[\]{}]/.test(path);
}

function assertRecoveryTargetShape(target: string, label: 'OLD' | 'NEW'): void {
    if (target.startsWith('-')) {
        throw new Error(`--replace-lint-target ${label} cannot be a flag`);
    }
    if (hasGlob(target)) {
        throw new Error(`--replace-lint-target ${label} cannot be a glob`);
    }
    if (hasTraversal(target)) {
        throw new Error(`--replace-lint-target ${label} cannot contain path traversal`);
    }
}

function canonicalRecoveryDirectory(path: string, invocationCwd: string, laneRoot: string, label: string): string {
    const canonicalLaneRoot = realpathSync(laneRoot);
    let canonicalDirectory: string;
    try {
        canonicalDirectory = realpathSync(resolve(invocationCwd, path));
    } catch {
        throw new Error(`${label} must identify an existing directory`);
    }
    if (!statSync(canonicalDirectory).isDirectory()) {
        throw new Error(`${label} must identify an existing directory`);
    }
    if (!containsPath(canonicalLaneRoot, canonicalDirectory)) {
        throw new Error(`${label} is outside the author lane`);
    }
    return canonicalDirectory;
}

function resolveRecoveryCwd(input: {
    receipt: GuardFailureReceipt;
    originalCwd?: string;
    invocationCwd: string;
    laneRoot: string;
}): string {
    const attestedCwd =
        input.originalCwd === undefined
            ? undefined
            : canonicalRecoveryDirectory(input.originalCwd, input.invocationCwd, input.laneRoot, '--original-cwd');
    if (input.receipt.cwd === undefined) {
        if (attestedCwd === undefined) {
            throw new Error('legacy guard-failure receipt requires --original-cwd to attest its original directory');
        }
        return attestedCwd;
    }

    const recordedCwd = canonicalRecoveryDirectory(
        input.receipt.cwd,
        input.invocationCwd,
        input.laneRoot,
        'guard-failure receipt cwd'
    );
    if (recordedCwd !== input.receipt.cwd) {
        throw new Error('guard-failure receipt cwd is not canonical');
    }
    if (attestedCwd !== undefined && attestedCwd !== recordedCwd) {
        throw new Error('--original-cwd conflicts with recorded cwd');
    }
    return recordedCwd;
}

const PNPM_PREFIX_MARKERS = [
    'node_modules',
    'package.json',
    'package.json5',
    'package.yaml',
    'pnpm-workspace.yaml',
] as const;

function resolvePnpmPackageDirectory(cwd: string, laneRoot: string): string {
    const canonicalLaneRoot = realpathSync(laneRoot);
    let currentDirectory = realpathSync(cwd);

    while (basename(currentDirectory) === 'node_modules' && currentDirectory !== canonicalLaneRoot) {
        currentDirectory = dirname(currentDirectory);
    }

    while (containsPath(canonicalLaneRoot, currentDirectory)) {
        const directoryEntries = new Set(readdirSync(currentDirectory));
        const prefixMarkers = PNPM_PREFIX_MARKERS.filter((marker) => directoryEntries.has(marker));
        if (prefixMarkers.length > 0) {
            if (!directoryEntries.has('package.json')) {
                throw new Error(
                    `--replace-lint-target cannot validate pnpm package owner from prefix marker: ${prefixMarkers.join(', ')}`
                );
            }
            try {
                if (statSync(join(currentDirectory, 'package.json')).isFile()) {
                    return currentDirectory;
                }
            } catch {
                throw new Error('--replace-lint-target found a pnpm package manifest that is not a regular file');
            }
            throw new Error('--replace-lint-target found a pnpm package manifest that is not a regular file');
        }
        if (currentDirectory === canonicalLaneRoot) {
            break;
        }
        currentDirectory = dirname(currentDirectory);
    }

    throw new Error('--replace-lint-target cannot resolve the pnpm package directory from the recorded cwd');
}

function resolveRecoveryLintArgs(input: {
    receipt: GuardFailureReceipt;
    replacements: LintTargetReplacement[];
    cwd: string;
    laneRoot: string;
}): string[] {
    if (input.replacements.length === 0) {
        return input.receipt.args;
    }
    if (input.receipt.command !== 'pnpm' || input.receipt.args[0] !== 'lint') {
        throw new Error('--replace-lint-target is only valid when recovering a recorded pnpm lint command');
    }

    const laneRoot = realpathSync(input.laneRoot);
    const targetDirectory = resolvePnpmPackageDirectory(input.cwd, laneRoot);
    const fileTargetIndexes = input.receipt.args
        .map((argument, index) => ({ argument, index }))
        .filter(({ argument, index }) => index > 0 && argument !== '--' && !argument.startsWith('-'));
    const replacementsByIndex = new Map<number, LintTargetReplacement>();
    const seenOldTargets = new Set<string>();
    const seenNewTargets = new Set<string>();

    for (const replacement of input.replacements) {
        assertRecoveryTargetShape(replacement.oldTarget, 'OLD');
        assertRecoveryTargetShape(replacement.newTarget, 'NEW');
        const oldPath = resolve(targetDirectory, replacement.oldTarget);
        if (!containsPath(laneRoot, oldPath)) {
            throw new Error(`--replace-lint-target OLD is outside the author lane: ${replacement.oldTarget}`);
        }
        if (seenOldTargets.has(oldPath)) {
            throw new Error(`--replace-lint-target repeats OLD: ${replacement.oldTarget}`);
        }
        seenOldTargets.add(oldPath);

        const recordedMatches = fileTargetIndexes.filter(({ argument }) => argument === replacement.oldTarget);
        if (recordedMatches.length !== 1) {
            throw new Error(
                `--replace-lint-target OLD must match exactly one recorded lint file target: ${replacement.oldTarget}`
            );
        }
        if (existsSync(oldPath)) {
            throw new Error(`--replace-lint-target OLD still exists: ${replacement.oldTarget}`);
        }

        const oldExtension = extname(replacement.oldTarget);
        const newExtension = extname(replacement.newTarget);
        if (oldExtension === '' || oldExtension !== newExtension) {
            throw new Error(
                `--replace-lint-target requires the same source extension: ${replacement.oldTarget} -> ${replacement.newTarget}`
            );
        }

        const newPath = resolve(targetDirectory, replacement.newTarget);
        let canonicalNewPath: string;
        try {
            canonicalNewPath = realpathSync(newPath);
        } catch {
            throw new Error(`--replace-lint-target NEW must be an existing regular file: ${replacement.newTarget}`);
        }
        if (!containsPath(laneRoot, canonicalNewPath)) {
            throw new Error(`--replace-lint-target NEW is outside the author lane: ${replacement.newTarget}`);
        }
        if (!statSync(canonicalNewPath).isFile()) {
            throw new Error(`--replace-lint-target NEW must be an existing regular file: ${replacement.newTarget}`);
        }
        if (seenNewTargets.has(canonicalNewPath)) {
            throw new Error(`--replace-lint-target NEW duplicates another replacement: ${replacement.newTarget}`);
        }
        const recordedMatch = recordedMatches[0];
        if (recordedMatch === undefined) {
            throw new Error(`--replace-lint-target OLD is not a recorded lint target: ${replacement.oldTarget}`);
        }
        seenNewTargets.add(canonicalNewPath);
        replacementsByIndex.set(recordedMatch.index, replacement);
    }

    for (const { argument, index } of fileTargetIndexes) {
        if (replacementsByIndex.has(index)) {
            continue;
        }
        const retainedPath = canonicalPath(resolve(targetDirectory, argument), realpathSync);
        if (seenNewTargets.has(retainedPath)) {
            throw new Error(`--replace-lint-target NEW aliases retained lint target: ${argument}`);
        }
    }

    return input.receipt.args.map((argument, index) => replacementsByIndex.get(index)?.newTarget ?? argument);
}

export function parseCliArgs(args: string[]): CliInput {
    let profile: ResourceProfile = 'focused';
    let explicitProfile = false;
    let maxRssBytes: number | undefined;
    let diskReserveBytes: number | undefined;
    let requireTarget = false;
    let showOutput = false;
    let recover = false;
    let recoverCargoTest: string | undefined;
    let originalCwd: string | undefined;
    const lintTargetReplacements: LintTargetReplacement[] = [];
    let index = 0;
    for (; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--') {
            index += 1;
            break;
        }
        if (argument === '--recover') {
            recover = true;
            continue;
        }
        if (argument === '--recover-cargo-test') {
            const value = args[index + 1];
            if (recoverCargoTest !== undefined || value === undefined || !/^[a-f0-9]{64}$/.test(value)) {
                throw new Error('--recover-cargo-test requires one lowercase SHA-256 digest');
            }
            recoverCargoTest = value;
            index += 1;
            continue;
        }
        if (argument === '--replace-lint-target') {
            lintTargetReplacements.push(parseLintTargetReplacement(args[index + 1]));
            index += 1;
            continue;
        }
        if (argument === '--original-cwd') {
            const value = args[index + 1];
            if (value === undefined || value.startsWith('--')) {
                throw new Error('--original-cwd requires a directory');
            }
            if (originalCwd !== undefined) {
                throw new Error('--original-cwd may be specified only once');
            }
            originalCwd = value;
            index += 1;
            continue;
        }
        if (argument === '--profile') {
            const value = args[index + 1];
            if (value !== 'focused' && value !== 'broad' && value !== 'extended') {
                throw new Error('--profile requires focused, broad, or extended');
            }
            profile = value;
            explicitProfile = true;
            index += 1;
            continue;
        }
        if (argument === '--require-target') {
            requireTarget = true;
            continue;
        }
        if (argument === '--max-rss-mib') {
            const value = Number(args[index + 1]);
            if (!Number.isInteger(value) || value < 512) {
                throw new Error('--max-rss-mib requires an integer of at least 512');
            }
            maxRssBytes = value * 1024 ** 2;
            index += 1;
            continue;
        }
        if (argument === '--disk-reserve-mib') {
            const value = Number(args[index + 1]);
            if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(value * 1024 ** 2)) {
                throw new Error('--disk-reserve-mib requires a positive safe integer');
            }
            diskReserveBytes = value * 1024 ** 2;
            index += 1;
            continue;
        }
        if (argument === '--show-output') {
            showOutput = true;
            continue;
        }
        throw new Error(`unknown option: ${argument ?? ''}`);
    }
    const command = args[index];
    if (
        recoverCargoTest !== undefined &&
        (!recover || command !== undefined || originalCwd !== undefined || lintTargetReplacements.length > 0)
    ) {
        throw new Error('--recover-cargo-test requires --recover and forbids a command, cwd override, or lint mapping');
    }
    if (lintTargetReplacements.length > 0 && !recover) {
        throw new Error('--replace-lint-target requires --recover');
    }
    if (originalCwd !== undefined && !recover) {
        throw new Error('--original-cwd requires --recover');
    }
    if (command === undefined) {
        if (recover) {
            return {
                profile,
                explicitProfile,
                maxRssBytes,
                ...(diskReserveBytes === undefined ? {} : { diskReserveBytes }),
                requireTarget,
                showOutput,
                command: '',
                args: [],
                recover,
                ...(recoverCargoTest === undefined ? {} : { recoverCargoTest }),
                lintTargetReplacements,
                originalCwd,
            };
        }
        throw new Error('missing command after --');
    }
    const commandArgs = args.slice(index + 1);
    return {
        profile,
        explicitProfile,
        maxRssBytes,
        ...(diskReserveBytes === undefined ? {} : { diskReserveBytes }),
        requireTarget,
        showOutput,
        command,
        args: commandArgs,
        recover,
        ...(recoverCargoTest === undefined ? {} : { recoverCargoTest }),
        lintTargetReplacements,
        originalCwd,
    };
}

export async function main(
    argv: string[] = process.argv.slice(2),
    options: {
        cwd?: string;
        detectLane?: (cwd: string) => DetectedLane | undefined;
        runCommand?: typeof runGuardedCommand;
        assertModulesPreflight?: (cwd: string) => void;
        clearReceiptPorts?: ClearGuardFailureReceiptPorts;
        recoverReadPorts?: RecoverGuardFailureReceiptPorts;
        log?: (message: string) => void;
        error?: (message: string) => void;
    } = {}
): Promise<number> {
    const cwd = options.cwd ?? process.cwd();
    const detectLane = options.detectLane ?? detectAuthorLane;
    const runCommand = options.runCommand ?? runGuardedCommand;
    const assertModulesPreflight = options.assertModulesPreflight ?? assertCurrentCheckoutModulesBelongToCheckout;
    const log = options.log ?? console.log;
    const error = options.error ?? console.error;

    try {
        const input = parseCliArgs(argv);

        // Issue #4118 preflight, before anything runs — including a `--recover` re-execution. The
        // guarded pnpm command is the write event: from a lane whose `node_modules` symlinks into
        // another checkout, it resolves the link and rewrites that checkout's install metadata,
        // and the next pnpm run in the real owner aborts every trusted delivery script with
        // ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY. Refusing here prints the restore steps
        // instead. The guard is the shared entry every local verification flows through, so this
        // one check covers the fleet; `trustedGithubWriteBootstrap.ts` stays out of it by design
        // (see scripts/pnpmModulesPreflight.ts).
        if (input.recoverCargoTest !== undefined) {
            const lane = detectLane(cwd);
            if (lane === undefined) throw new Error('Cargo recovery requires an author lane');
            const digest = input.recoverCargoTest;
            const snapshot = readBoundCargoRecoverySnapshot(lane, cwd, digest);
            const receipt = snapshot.receipt;
            const target = receipt.args[3];
            const caseName = receipt.args[4];
            if (target === undefined || caseName === undefined) throw new Error('invalid Cargo recovery invocation');
            const resolved = await resolveCommittedCargoTest(lane.worktreePath, lane.headSha, target);
            assertModulesPreflight(lane.worktreePath);
            const recheck = () => {
                const currentLane = detectLane(cwd);
                if (currentLane === undefined) throw new Error('Cargo recovery lane disappeared');
                const current = readBoundCargoRecoverySnapshot(currentLane, cwd, digest);
                if (!sameReceiptSnapshot(snapshot, current)) throw new Error('Cargo recovery receipt was replaced');
            };
            const claimPath = cargoProofClaimPath(lane, digest);
            if (existsSync(claimPath) || hasCargoProofOrphan(claimPath))
                throw new Error('Cargo recovery has an existing attempt or orphan; receipt remains stopped');
            const attempt: { claim?: CargoProofClaim } = {};
            let cleanupProved = false;
            try {
                const result = await runCommand({
                    command: process.execPath,
                    args: [
                        fileURLToPath(import.meta.url),
                        '--internal-cargo-proof',
                        JSON.stringify({
                            laneRoot: lane.worktreePath,
                            ...resolved,
                            target,
                            caseName,
                        }),
                    ],
                    profile: input.explicitProfile ? input.profile : (receipt.profile as ResourceProfile),
                    maxRssBytes:
                        input.maxRssBytes ??
                        resolveDefaultMaxRssBytes({ profile: input.profile, command: 'pnpm', args: ['cargo:test'] }),
                    diskReserveBytes: input.diskReserveBytes,
                    showOutput: input.showOutput,
                    cwd: lane.worktreePath,
                    beforeSpawn: (run) => {
                        recheck();
                        attempt.claim = claimCargoProofAttempt(lane, snapshot, digest, run);
                    },
                    onPreSpawnDisposed: (run) => {
                        if (attempt.claim !== undefined && JSON.stringify(attempt.claim.run) === JSON.stringify(run)) {
                            releaseCargoProofAttempt(attempt.claim);
                            delete attempt.claim;
                        }
                    },
                });
                cleanupProved =
                    attempt.claim !== undefined &&
                    result.cleanupUnproved !== true &&
                    result.retainedStorage === undefined &&
                    result.cleanupEvidence?.phase === 'running' &&
                    result.cleanupEvidence.run !== null &&
                    result.cleanupEvidence.run.token !== receipt.original?.run?.token &&
                    JSON.stringify(result.cleanupEvidence.run) === JSON.stringify(attempt.claim.run) &&
                    result.cleanupEvidence.process === 'exited' &&
                    result.cleanupEvidence.storage === 'removed';
                if (!isCleanExit(result) || result.signal !== null || !cleanupProved) {
                    if (!isCleanExit(result) || result.signal !== null) {
                        emitGuardedResult(process.execPath, result, input.showOutput);
                    }
                    throw new Error('Cargo recovery proof or cleanup failed; receipt remains stopped');
                }
                recheck();
                const cleared = clearGuardFailureReceiptIfUnchanged(lane.primaryRoot, lane.laneName, receipt, {
                    ...options.clearReceiptPorts,
                    snapshot,
                });
                if (
                    cleared.status !== 'cleared' ||
                    readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName), true) !== undefined
                ) {
                    throw new Error('Cargo recovery receipt changed or could not be cleared');
                }
            } finally {
                if (cleanupProved && attempt.claim !== undefined) releaseCargoProofAttempt(attempt.claim);
            }
            log(
                `guard: Cargo recovery succeeded for package ${resolved.packageName}, target ${target}, case ${caseName}; guard-failure receipt cleared for lane ${lane.laneName}`
            );
            return 0;
        }
        if (input.recover) {
            const lane = detectLane(cwd);
            if (lane === undefined) {
                throw new Error('--recover must be run inside an author worktree');
            }
            const recoveredReceipt = readGuardFailureReceiptAdoptingOrphans(
                lane.primaryRoot,
                lane.laneName,
                options.recoverReadPorts
            );
            if (recoveredReceipt.adoptedFromClaimPath !== undefined) {
                log(
                    `guard: restored an orphaned guard-failure receipt for lane ${lane.laneName} from ${recoveredReceipt.adoptedFromClaimPath}`
                );
            }
            const snapshot = recoveredReceipt.snapshot;
            const receipt = snapshot?.receipt;
            if (receipt === undefined) {
                if (input.command !== '') {
                    throw new Error('explicit recovery proof requires an active guard-failure receipt');
                }
                if (input.lintTargetReplacements.length > 0) {
                    throw new Error('--replace-lint-target requires an active pnpm lint guard-failure receipt');
                }
                if (input.originalCwd !== undefined) {
                    throw new Error('--original-cwd requires an active guard-failure receipt');
                }
                log(`guard: no active guard-failure receipt for lane ${lane.laneName}`);
                return 0;
            }
            const recoveryCwd = resolveRecoveryCwd({
                receipt,
                originalCwd: input.originalCwd,
                invocationCwd: cwd,
                laneRoot: lane.worktreePath,
            });
            assertModulesPreflight(recoveryCwd);
            const hasExplicitProof = input.command !== '';
            if (
                hasExplicitProof &&
                pnpmScriptName(receipt.command, receipt.args) !== 'dev' &&
                !(receipt.command === 'node' && receipt.args[0] === 'scripts/e2eDevServer.ts')
            ) {
                throw new Error(
                    'explicit recovery proof is only valid for a recorded pnpm dev command or node scripts/e2eDevServer.ts PORT command'
                );
            }
            if (hasExplicitProof && input.lintTargetReplacements.length > 0) {
                throw new Error('--replace-lint-target cannot be combined with an explicit recovery proof');
            }
            // A bare recovery of a recorded e2e server re-runs that server itself, so it is
            // observed under a run token exactly like an explicit proof; a lint-target
            // replacement keeps its own refusal in resolveRecoveryLintArgs.
            const observesRecordedE2eServer =
                !hasExplicitProof &&
                input.lintTargetReplacements.length === 0 &&
                receipt.command === 'node' &&
                receipt.args[0] === 'scripts/e2eDevServer.ts';
            const explicitProof =
                hasExplicitProof || observesRecordedE2eServer
                    ? createExplicitRecoveryProof(receipt, recoveryCwd, lane.worktreePath)
                    : undefined;
            const recoveryCommand = hasExplicitProof ? input.command : receipt.command;
            const recoveryArgs = hasExplicitProof
                ? input.args
                : resolveRecoveryLintArgs({
                      receipt,
                      replacements: input.lintTargetReplacements,
                      cwd: recoveryCwd,
                      laneRoot: lane.worktreePath,
                  });
            const resolvedProfile: ResourceProfile = input.explicitProfile
                ? input.profile
                : ((receipt.profile as ResourceProfile) ?? input.profile);
            for (const replacement of input.lintTargetReplacements) {
                log(`guard: recovery lint target '${replacement.oldTarget}' -> '${replacement.newTarget}'`);
            }
            log(
                `guard: executing recovery for lane ${lane.laneName} (${receipt.reason} at ${receipt.headSha.slice(0, 9)} during '${receipt.command} ${receipt.args.join(' ')}'${receipt.census === undefined ? '' : `; census: ${receipt.census}`})`
            );
            if (hasExplicitProof) {
                log(`guard: using explicit recovery proof '${recoveryCommand} ${recoveryArgs.join(' ')}'`);
            }
            // The guard itself watches the recorded origin while the proof runs: the proof
            // child receives the recorded port and a freshly issued run token, and the
            // observation accepts only a server stamping both this checkout and that
            // token. An occupied origin is refused before spawning because the proof's own
            // server cannot take the port — the run would exercise the occupying server and
            // prove nothing about this checkout's recovery. The token closes the remaining
            // window, where a leftover binds between that check and the observation and stamps
            // the same checkout root without ever running under the guard. The root marker is
            // compared with the lane root because the e2e server stamps the checkout
            // root, which a receipt recorded from an in-lane subdirectory is not.
            if (explicitProof !== undefined && (await originAnswers(explicitProof.origin))) {
                error(
                    `guard: explicit recovery proof requires the recorded origin unserved, but ${explicitProof.origin} already answers; stop that server and retry; lane ${lane.laneName} remains stopped`
                );
                return 1;
            }
            const runToken = explicitProof === undefined ? undefined : randomUUID();
            const observation =
                explicitProof === undefined || runToken === undefined
                    ? undefined
                    : observeRecoveryServer(explicitProof.origin, lane.worktreePath, runToken);
            // The observer's interval would outlive a throwing proof (one that
            // cannot even spawn) and hold the event loop open, so it finishes
            // whether the run resolves or rejects.
            let result: GuardedCommandResult;
            let observationResult: RecoveryServerObservation | undefined;
            try {
                result = await runCommand({
                    command: recoveryCommand,
                    args: recoveryArgs,
                    profile: resolvedProfile,
                    maxRssBytes:
                        input.maxRssBytes ??
                        (!hasExplicitProof
                            ? receipt.maxRssBytes
                            : resolveDefaultMaxRssBytes({
                                  profile: resolvedProfile,
                                  command: recoveryCommand,
                                  args: recoveryArgs,
                              })),
                    diskReserveBytes: input.diskReserveBytes,
                    showOutput: input.showOutput,
                    cwd: recoveryCwd,
                    ...(explicitProof === undefined || runToken === undefined
                        ? {}
                        : {
                              env: {
                                  ...process.env,
                                  [SOURDAW_E2E_PORT_ENV]: String(explicitProof.port),
                                  [SOURDAW_E2E_RUN_TOKEN_ENV]: runToken,
                              },
                          }),
                });
            } finally {
                observationResult = await observation?.finish();
            }
            if (explicitProof !== undefined && observationResult !== undefined) {
                const { observed, mismatch } = observationResult;
                if (isCleanExit(result) && !observed) {
                    emitGuardedResult(recoveryCommand, result, input.showOutput);
                    error(
                        `guard: explicit recovery proof did not verify the recorded dev server at ${explicitProof.origin}; lane ${lane.laneName} remains stopped${mismatch === undefined ? '' : `: ${mismatch}`}`
                    );
                    return 1;
                }
            }
            const stoppedVerifiedE2eServer =
                receipt.command === 'node' &&
                observationResult !== undefined &&
                isVerifiedE2eServerStop(result, observationResult);
            if (isCleanExit(result) || stoppedVerifiedE2eServer) {
                emitGuardedResult(recoveryCommand, result, input.showOutput);
                const cleared = clearGuardFailureReceiptIfUnchanged(lane.primaryRoot, lane.laneName, receipt, {
                    ...options.clearReceiptPorts,
                    snapshot,
                });
                if (cleared.status === 'cleared') {
                    log(`guard: recovery succeeded; guard-failure receipt cleared for lane ${lane.laneName}`);
                    return 0;
                }
                if (cleared.status === 'absent') {
                    log(`guard: recovery succeeded; guard-failure receipt already cleared for lane ${lane.laneName}`);
                    return 0;
                }
                if (cleared.status === 'mismatch') {
                    error(
                        `guard: recovery succeeded but the guard-failure receipt changed for lane ${lane.laneName}; preserving the current receipt`
                    );
                    return 1;
                }
                error(
                    `guard: recovery failed to clear the guard-failure receipt for lane ${lane.laneName}: ${cleared.message}`
                );
                return 1;
            } else {
                if (input.lintTargetReplacements.length === 0 && isGuardFailureReason(result.reason)) {
                    const { originalInvocationDigest: _originalInvocationDigest, ...priorReceipt } = receipt;
                    writeGuardFailureReceipt(lane.primaryRoot, {
                        ...priorReceipt,
                        cwd: recoveryCwd,
                        headSha: lane.headSha,
                        failedAt: new Date().toISOString(),
                        reason: result.reason,
                        census: result.census,
                        peakRssBytes: result.peakRssBytes,
                        maxRssBytes: result.maxRssBytes,
                        durationMs: result.durationMs,
                    });
                }
                emitGuardedResult(recoveryCommand, result, input.showOutput);
                error(`guard: recovery failed; lane ${lane.laneName} remains stopped`);
                return 1;
            }
        }

        if (input.requireTarget && !hasExplicitTarget(input.args)) {
            throw new Error('target required; specify an affected file, crate, or filter');
        }

        const commandCwd = canonicalPath(cwd, realpathSync);
        assertModulesPreflight(commandCwd);

        const lane = detectLane(cwd);
        let existingReceipt: GuardFailureReceipt | undefined;
        let existingSnapshot: GuardReceiptSnapshot | undefined;
        if (lane !== undefined) {
            existingSnapshot = readReceiptSnapshot(guardFailureReceiptPath(lane.primaryRoot, lane.laneName));
            existingReceipt = existingSnapshot?.receipt;
            if (existingReceipt !== undefined && lane.headSha === existingReceipt.headSha) {
                throw new Error(
                    `guard: refusing verification: active guard-failure receipt exists for lane ${lane.laneName} (${existingReceipt.reason} at ${existingReceipt.headSha.slice(0, 9)} during '${existingReceipt.command} ${existingReceipt.args.join(' ')}'). A timeout, RSS kill, or memory-monitor failure is a stop. Commit a relevant change or run 'pnpm guard --recover' before re-verifying.`
                );
            }
        }

        const result = await runCommand({
            command: input.command,
            args: input.args,
            profile: input.profile,
            maxRssBytes: input.maxRssBytes,
            diskReserveBytes: input.diskReserveBytes,
            showOutput: input.showOutput,
            cwd: commandCwd,
        });

        if (lane !== undefined) {
            if (result.code === 0 && result.reason === undefined) {
                const matchesExisting =
                    existingReceipt !== undefined &&
                    existingReceipt.cwd === commandCwd &&
                    existingReceipt.command === input.command &&
                    existingReceipt.args.length === input.args.length &&
                    existingReceipt.args.every((arg, index) => arg === input.args[index]);
                if (matchesExisting && existingReceipt !== undefined) {
                    const cleared = clearGuardFailureReceiptIfUnchanged(
                        lane.primaryRoot,
                        lane.laneName,
                        existingReceipt,
                        { ...options.clearReceiptPorts, snapshot: existingSnapshot }
                    );
                    if (cleared.status === 'cleared') {
                        log(`guard: failure resolved by committed change ${lane.headSha.slice(0, 9)}; receipt cleared`);
                    } else if (cleared.status === 'absent') {
                        log(
                            `guard: failure resolved by committed change ${lane.headSha.slice(0, 9)}; no guard-failure receipt to clear`
                        );
                    } else if (cleared.status === 'mismatch') {
                        error(
                            `guard: failure resolved by committed change but the guard-failure receipt changed for lane ${lane.laneName}; preserving the current receipt`
                        );
                        return 1;
                    } else {
                        error(
                            `guard: failed to clear the guard-failure receipt for lane ${lane.laneName}: ${cleared.message}`
                        );
                        return 1;
                    }
                }
            } else if (isGuardFailureReason(result.reason) && result.refusedBeforeStart !== true) {
                let original = existingReceipt?.original;
                if (existingReceipt === undefined) {
                    const evidence =
                        result.cleanupEvidence ??
                        ({
                            phase: 'unavailable',
                            run: null,
                            process: 'unknown',
                            storage: 'unavailable',
                        } as const);
                    original = { reason: result.reason, ...evidence };
                }
                const receipt: GuardFailureReceipt = {
                    version: 1,
                    lane: lane.laneName,
                    branch: lane.branch,
                    headSha: lane.headSha,
                    failedAt: new Date().toISOString(),
                    reason: result.reason,
                    census: result.census,
                    command: input.command,
                    args: input.args,
                    cwd: commandCwd,
                    profile: input.profile,
                    peakRssBytes: result.peakRssBytes,
                    maxRssBytes: result.maxRssBytes,
                    durationMs: result.durationMs,
                };
                if (original !== undefined) {
                    receipt.original = original;
                }
                const digest = existingReceipt === undefined ? cargoTestInvocationDigest(receipt) : undefined;
                if (digest !== undefined) {
                    receipt.originalInvocationDigest = digest;
                    if (!writeInitialGuardFailureReceipt(lane.primaryRoot, receipt)) {
                        emitGuardedResult(input.command, result, input.showOutput);
                        error(`guard: another receipt already exists for lane ${lane.laneName}; preserving it`);
                        return 1;
                    }
                } else {
                    writeGuardFailureReceipt(lane.primaryRoot, receipt);
                }
                error(
                    `guard: recorded guard-failure receipt in ${GUARD_FAILURES_DIR}/${lane.laneName}.json; lane is stopped`
                );
            }
        }

        return emitGuardedResult(input.command, result, input.showOutput);
    } catch (error_) {
        error(error_ instanceof Error ? error_.message : String(error_));
        return 1;
    }
}

const invokedPath = process.argv[1] === undefined ? '' : resolve(process.argv[1]);
if (invokedPath === fileURLToPath(import.meta.url)) {
    if (process.argv[2] === '--internal-cargo-proof') {
        try {
            if (
                process.argv.length !== 4 ||
                process.env[RESOURCE_SESSION_ENV] === undefined ||
                process.env.TMPDIR === undefined
            ) {
                throw new Error('Cargo proof requires an admitted guard session');
            }
            const tempRoot = process.env.TMPDIR;
            const token = process.env[PROCESS_SESSION_ENV];
            if (token === undefined || basename(tempRoot) !== 'tmp' || realpathSync(tempRoot) !== tempRoot) {
                throw new Error('Cargo proof requires Guard-owned temporary storage');
            }
            const owner = readStorageOwner(dirname(tempRoot), token);
            if (
                owner === undefined ||
                owner.owner.pid !== process.ppid ||
                !['spawning', 'running'].includes(owner.phase) ||
                (owner.child !== undefined && owner.child.pid !== process.pid)
            ) {
                throw new Error('Cargo proof storage owner does not match this child');
            }
            const input = JSON.parse(process.argv[3] ?? '') as Omit<
                Parameters<typeof proveCargoIntegrationTest>[0],
                'tempRoot'
            >;
            proveCargoIntegrationTest({ ...input, tempRoot });
        } catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
        }
    } else {
        process.exitCode = await main();
    }
}
