#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { constants as osConstants, freemem, platform, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { locateGuardWorktree, readCustomLaneId } from './customLanePath.ts';
import {
    readServingCheckoutMarker,
    SOURDAW_E2E_PORT_ENV,
    SOURDAW_E2E_RUN_TOKEN_ENV,
    originAnswers,
} from './e2eServerIdentity.ts';
import { githubAuthorizationGitEnv, spawnCapture } from './githubAppIdentity.ts';
import {
    GUARD_FAILURES_DIR,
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
import { sameCheckoutRoot } from './guardRecoveryProof.ts';
import { assertCurrentCheckoutModulesBelongToCheckout } from './pnpmModulesPreflight.ts';
import { canonicalPath, containsPath, readGuardFailureReceipt } from './prContract.ts';
import { captureProcessGroupOfPid, captureProcessGroupSnapshot } from './processSnapshot.ts';
import {
    RESOURCE_ROOT_ENV,
    resolveAdmissionRoot,
    type DefaultAdmissionRootPorts,
} from './resourceGuardAdmissionRoot.ts';
import {
    largestGrantableRssBytes,
    pnpmScriptName,
    profiles,
    resolveDefaultMaxRssBytes,
    resolveVitestBudgetBytes,
    type ResourceProfile,
} from './resourceGuardBudgets.ts';
import { cgroupAvailableMemoryBytes } from './resourceGuardCgroup.ts';
import { isVerifiedE2eServerStop } from './resourceGuardE2eStop.ts';
import {
    doesBaselineAwareLintDischargeReceipt,
    parseLintTargetReplacement,
    resolveRecoveryLintCommand,
    type LintTargetReplacement,
    type ResolvedRecoveryLintCommand,
} from './resourceGuardLintRecovery.ts';
import {
    assertReceiptLaneIdentity,
    buildTestFilterSelectionProofCommand,
    parseTestFilterReplacement,
    parseVitestListJson,
    resolveTestFilterRecovery,
    sameLaneIdentity,
    type ListedExecutableTest,
    type ResolvedTestFilterRecovery,
} from './resourceGuardTestFilterRecovery.ts';
import {
    compareStoredStart,
    legacyWindowsProcessStartedAt,
    parseCLocaleStartTime,
    parseWindowsProcessCensus,
    windowsProcessCensusArguments,
    windowsProcessStartedAtArguments,
} from './resourceGuardProcessStart.ts';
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
    createGuardStorage,
    diskStorageFailure,
    resolveGuardStorageRoot,
    DEFAULT_DISK_RESERVE_BYTES,
    DISK_RESERVE_ENV,
    type StorageProcessIdentity,
    type StorageRecoveryPorts,
} from './resourceGuardStorage.ts';

export {
    RESOURCE_ROOT_ENV,
    defaultAdmissionRoot,
    type DefaultAdmissionRootPorts,
} from './resourceGuardAdmissionRoot.ts';
export { pnpmScriptName, resolveDefaultMaxRssBytes, resolveVitestBudgetBytes, type ResourceProfile };
export { parseCgroupAvailableBytes, parseCgroupLimitBytes } from './resourceGuardCgroup.ts';
export { readGuardFailureReceipt };
export {
    clearGuardFailureReceipt,
    clearGuardFailureReceiptIfUnchanged,
    writeGuardFailureReceipt,
    type ClearGuardFailureReceiptPorts,
    type ClearGuardFailureReceiptResult,
    type WriteGuardFailureReceiptPorts,
} from './guardFailureReceipt.ts';
export { parseWindowsProcessCensus, windowsProcessCensusArguments, windowsProcessStartedAtArguments };

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export const RESOURCE_SESSION_ENV = 'SOURDAW_RESOURCE_SESSION';
const PROCESS_SESSION_ENV = 'SOURDAW_PROCESS_SESSION';
const MAX_CONSECUTIVE_PROCESS_SAMPLER_FAILURES = 12;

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

type GroupSnapshot = ReturnType<typeof captureProcessGroupSnapshot>;

export type GuardTerminationDiagnostic = {
    childCode: number | null;
    childSignal: NodeJS.Signals | null;
    interruptedSignal: NodeJS.Signals | null;
    parentPid: number;
    childPid: number | null;
    childStartedAt?: string;
    processGroup: GroupSnapshot;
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
    retainedStorage?: { path: string; reason: string };
    census?: string;
    cleanupUnproved?: true;
    refusedBeforeStart?: true;
    cleanupEvidence?: Omit<GuardOriginalEvidence, 'reason'>;
    termination?: GuardTerminationDiagnostic;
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
    storageHost?: Partial<StorageRecoveryPorts>;
    processHost?: ProcessTreeHost;
};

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
            const observation: RecoveryServerObservation = { observed };
            if (mismatch !== undefined && !observed) {
                observation.mismatch = mismatch;
            }
            return observation;
        },
    };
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

// Pin ps lstart to C's fixed 24-character English layout in UTC so a persisted
// start names one instant, while preserving the inherited character-set locale.
// LC_ALL would override LC_TIME, so move its effective character-set value to
// LC_CTYPE before removing it.
export function psStartTimeEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const { LC_ALL: lcAll, ...env } = source;
    if (lcAll !== undefined && lcAll !== '') {
        env.LC_CTYPE = lcAll;
    }
    env.LC_TIME = 'C';
    env.TZ = 'UTC';
    return env;
}

function processStartedAt(pid: number): string | undefined {
    if (platform() === 'win32') {
        const result = spawnSync('powershell.exe', windowsProcessStartedAtArguments(pid), { encoding: 'utf8' });
        return result.status === 0 ? result.stdout.trim() || undefined : undefined;
    }
    const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        env: psStartTimeEnvironment(),
    });
    if (result.status !== 0) {
        return undefined;
    }
    return parseCLocaleStartTime(result.stdout.trim());
}

function processStartedAtInherited(pid: number): string | undefined {
    if (platform() === 'win32') {
        return legacyWindowsProcessStartedAt(pid);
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

class RecoveryContention extends Error {}

function withReaper<Result>(path: string, action: () => Result): Result {
    const reaperPath = `${path}.reaper`;
    try {
        mkdirSync(reaperPath);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new RecoveryContention(`validation lock recovery is busy at ${reaperPath}`, { cause: error });
        }
        throw error;
    }
    try {
        return action();
    } finally {
        rmSync(reaperPath, { recursive: true, force: true });
    }
}

export function acquireResourceLock(
    input: { root?: string; command?: string; admissionRootPorts?: DefaultAdmissionRootPorts } = {}
): ResourceLock {
    const root = resolveAdmissionRoot(input.root, process.env, input.admissionRootPorts);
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
                if (recoveryError instanceof RecoveryContention) {
                    throw recoveryError;
                }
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
    admissionRootPorts?: DefaultAdmissionRootPorts;
    command?: string;
    requiredRssBytes?: number;
    availableMemoryBytes?: number;
    totalMemoryBytes?: number;
    memorySampler?: () => number | undefined;
    processHost?: ProcessTreeHost;
    memoryReserveBytes?: number;
    waitIntervalMs?: number;
    onWait?: (message: string) => void;
    confirmAdmission?: () => boolean;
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

function confirmReservation(confirm: (() => boolean) | undefined, reservationPath: string): boolean {
    let confirmed = false;
    try {
        confirmed = confirm?.() ?? true;
    } finally {
        if (!confirmed) {
            removeReservation(reservationPath);
        }
    }
    return confirmed;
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
    { status: 'live'; owner: ReservationRecord } | { status: 'dead' } | { status: 'unusable'; reason: string };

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

function liveReservations(root: string, host: ProcessTreeHost): Array<{ owner: ReservationRecord; path: string }> {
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
    const root = resolveAdmissionRoot(input.root, process.env, input.admissionRootPorts);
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
    };
    if (input.processToken !== undefined) {
        owner.processToken = input.processToken;
        owner.orphanUntil = Date.now() + (input.orphanTimeoutMs ?? profiles.focused.timeoutMs);
    }
    let waitReported = false;
    let admissionChangeReported = false;
    let recoveryStartedAt: number | undefined;

    while (true) {
        const previousRecoveryStartedAt = recoveryStartedAt;
        recoveryStartedAt = undefined;
        let lock: ResourceLock;
        try {
            lock = acquireResourceLock({ root, command: 'validation admission' });
        } catch (error) {
            if (error instanceof RecoveryContention) {
                const now = performance.now();
                recoveryStartedAt = previousRecoveryStartedAt ?? now;
                if (previousRecoveryStartedAt === undefined) {
                    input.onWait?.(`waiting for validation lock recovery: ${error.message}`);
                }
                if (now - recoveryStartedAt >= 30_000) {
                    throw new Error(
                        `timed out after 30 seconds waiting for validation lock recovery: ${error.message}`,
                        { cause: error }
                    );
                }
            } else if (!(error instanceof Error) || !error.message.startsWith('validation is busy:')) {
                throw error;
            }
            await new Promise((resolve) => setTimeout(resolve, waitIntervalMs));
            continue;
        }
        try {
            const availableBytes = readAvailableMemory();
            if (availableBytes === undefined) {
                throw new Error('available memory could not be measured');
            }
            // A reservation records a command's ceiling, not memory it will use. Admission counts
            // only this command's budget plus the system reserve; the running-command monitor
            // still enforces that ceiling and stops on host pressure.
            liveReservations(reservationsRoot, processHost);
            const requiredAvailableBytes = reserveBytes + requiredRssBytes;
            let admissionWithdrawn = false;
            if (availableBytes >= requiredAvailableBytes) {
                writeReservation(reservationPath, owner);
                if (confirmReservation(input.confirmAdmission, reservationPath)) {
                    return {
                        root,
                        reservationPath,
                        token,
                        owned: true,
                        release: () => removeReservation(reservationPath),
                    };
                }
                admissionWithdrawn = true;
                if (!admissionChangeReported) {
                    input.onWait?.('waiting for validation capacity: memory changed during admission');
                    admissionChangeReported = true;
                }
            }
            if (!waitReported && !admissionWithdrawn) {
                const availableMiB = Math.floor(availableBytes / 1024 ** 2);
                const requiredMiB = Math.ceil(requiredAvailableBytes / 1024 ** 2);
                input.onWait?.(
                    `waiting for validation capacity: ${availableMiB} MiB available, need ${requiredMiB} MiB`
                );
                waitReported = true;
            }
        } finally {
            lock.release();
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
        const nextState: Omit<ReservationState, 'recordedAt'> = {
            processToken: owner.processToken ?? 'unowned',
            trackedProcesses: [...tree.identities].map(([pid, startedAt]) => ({ pid, startedAt })),
            invalidatedProcesses: [...tree.invalidated].flatMap(([pid, starts]) =>
                [...starts].map((startedAt) => ({ pid, startedAt }))
            ),
            pendingProcesses: [...tree.pending].map(([pid, pending]) => ({ pid, ...pending })),
        };
        if (owner.childPid !== undefined) {
            nextState.childPid = owner.childPid;
        }
        if (owner.childStartedAt !== undefined) {
            nextState.childStartedAt = owner.childStartedAt;
        }
        writeReservationState(session.reservationPath, nextState);
        return true;
    } catch {
        return false;
    }
}

export function availableMemoryBytes(): number | undefined {
    if (platform() === 'darwin') {
        const result = spawnSync('/usr/bin/memory_pressure', ['-Q'], { encoding: 'utf8' });
        const match = /System-wide memory free percentage:\s*(\d+)%/.exec(`${result.stdout}\n${result.stderr}`);
        if (result.status === 0 && match?.[1] !== undefined) {
            return totalmem() * (Number(match[1]) / 100);
        }
        return undefined;
    }
    if (platform() === 'linux') {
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

// psStartTimeEnvironment pins LC_TIME to C and TZ to UTC, so lstart is the
// fixed 24-character English timestamp of one unambiguous instant; keeping it
// in the same census row as the parent edge makes the process identity and its
// authority one coherent observation.
const psColumns = 'pid=,ppid=,pgid=,rss=,lstart=,command=';

export function psSamplingArgs(hostPlatform: NodeJS.Platform, sessionToken: string | undefined): string[] {
    if (sessionToken === undefined) {
        return ['-axo', psColumns];
    }
    if (hostPlatform === 'darwin') {
        return ['eww', '-axo', psColumns];
    }
    return ['eww', 'axo', psColumns];
}

export function parsePsProcessCensus(stdout: string, sessionToken?: string): ProcessRow[] {
    const rows: ProcessRow[] = [];
    for (const line of stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.{24})\s+(.*)$/.exec(line);
        if (match === null) {
            continue;
        }
        const startedAt = parseCLocaleStartTime(match[5]?.trim() ?? '');
        if (startedAt === undefined) {
            continue;
        }
        const command = match[6] ?? '';
        rows.push({
            pid: Number(match[1]),
            parentPid: Number(match[2]),
            processGroupId: Number(match[3]),
            rssBytes: Number(match[4]) * 1024,
            startedAt,
            sessionOwned: sessionToken !== undefined && command.includes(`${PROCESS_SESSION_ENV}=${sessionToken}`),
            command,
        });
    }
    return rows;
}

function processCensus(sessionToken?: string): { rows: ProcessRow[]; rawOutput?: string } | undefined {
    if (platform() === 'win32') {
        const result = spawnSync('powershell.exe', windowsProcessCensusArguments(), {
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
        });
        if (result.status !== 0 || result.stdout.trim() === '') {
            return undefined;
        }
        const rows = parseWindowsProcessCensus(result.stdout);
        if (rows === undefined || !usableProcessRows(rows)) {
            return undefined;
        }
        return { rows };
    }
    const samplingArgs = psSamplingArgs(platform(), sessionToken);
    const result = spawnSync('ps', samplingArgs, {
        encoding: 'utf8',
        timeout: 5_000,
        maxBuffer: 16 * 1024 * 1024,
        env: psStartTimeEnvironment(),
    });
    if (result.status !== 0) {
        return undefined;
    }
    const rows = parsePsProcessCensus(result.stdout, sessionToken);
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
    processStartedAtInherited,
    kill: (pid, signal) => process.kill(pid, signal),
    terminateWindowsTree: (pid) => {
        spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    },
};

function storageIdentityState(identity: StorageProcessIdentity): 'alive' | 'dead' | 'unknown' {
    if (processIsGone(identity.pid)) {
        return 'dead';
    }
    const startedAt = processStartedAt(identity.pid);
    const comparison = compareStoredStart(processTreeHost, identity.pid, identity.startedAt, startedAt);
    if (comparison === 'match') {
        return 'alive';
    }
    if (comparison === 'mismatch') {
        return 'dead';
    }
    return 'unknown';
}

function defaultStoragePorts(override?: Partial<StorageRecoveryPorts>): StorageRecoveryPorts {
    const identityState = override?.identityState ?? storageIdentityState;
    const sessionState =
        override?.sessionState ??
        ((owner) => {
            if (owner.child !== undefined) {
                const state = identityState(owner.child);
                if (state !== 'dead') {
                    return state;
                }
            }
            for (const tracked of owner.tracked) {
                const state = identityState(tracked);
                if (state !== 'dead') {
                    return state;
                }
            }
            const rows = processTable(owner.token);
            if (rows === undefined) {
                return 'unknown';
            }
            return rows.some((row) => row.sessionOwned) ? 'alive' : 'dead';
        });
    const ports: StorageRecoveryPorts = {
        identityState,
        sessionState,
    };
    if (override?.localReleaseAllowed !== undefined) {
        ports.localReleaseAllowed = override.localReleaseAllowed;
    }
    return ports;
}

function boundedPositiveInteger(value: string | undefined, cap: number): string {
    const parsed = value === undefined ? Number.NaN : Number(value);
    return String(Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, cap) : cap);
}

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
    const hasRecheckedCapacity = (): boolean => {
        const recheckedAvailableBytes = readAvailableMemory();
        return recheckedAvailableBytes !== undefined && recheckedAvailableBytes >= memoryReserveBytes + maxRssBytes;
    };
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
            confirmAdmission: hasRecheckedCapacity,
        });
        if (candidate.owned || hasRecheckedCapacity()) {
            session = candidate;
            break;
        }
        if (!recheckWaitReported) {
            console.error('waiting for validation capacity: memory changed during admission');
            recheckWaitReported = true;
        }
        await new Promise((resolve) => setTimeout(resolve, input.admissionWaitIntervalMs ?? 1_000));
    }
    const ownedSession = session.owned;
    const releaseSession = () => {
        if (ownedSession) {
            session.release();
        }
    };
    const unavailable = { phase: 'unavailable', run: null, process: 'not-started', storage: 'unavailable' } as const;
    const earlyResult = (
        reason: NonNullable<GuardedCommandResult['reason']>,
        output: string,
        evidence: GuardedCommandResult['cleanupEvidence'] = unavailable
    ): GuardedCommandResult => ({
        code: null,
        signal: null,
        reason,
        output,
        omittedBytes: 0,
        peakRssBytes: 0,
        maxRssBytes,
        durationMs: 0,
        cleanupEvidence: evidence,
    });
    let availableBytes: number | undefined;
    try {
        availableBytes = readAvailableMemory();
    } catch (error) {
        releaseSession();
        throw error;
    }
    const permittedRssBytes = availableBytes === undefined ? 0 : availableBytes - memoryReserveBytes;
    const requiredBudgetBytes = ownedSession ? maxRssBytes : minimumCommandBudgetBytes;
    if (availableBytes === undefined || permittedRssBytes < requiredBudgetBytes) {
        releaseSession();
        const message =
            availableBytes === undefined
                ? 'available memory could not be measured'
                : `available memory leaves less than ${Math.ceil(requiredBudgetBytes / 1024 ** 2)} MiB after the system reserve`;
        const result = earlyResult('pressure', message);
        if (availableBytes !== undefined) {
            result.refusedBeforeStart = true;
        }
        return result;
    }
    const baseProcessHost = input.processHost ?? processTreeHost;
    if (baseProcessHost.processTable() === undefined) {
        releaseSession();
        return earlyResult('monitor', 'process memory monitoring is unavailable');
    }

    const storagePorts = defaultStoragePorts(input.storageHost);
    let evidenceVerdict: 'alive' | 'dead' | 'unknown' | undefined;
    const baseSessionState = storagePorts.sessionState;
    if (baseSessionState !== undefined) {
        storagePorts.sessionState = (owner, tempDirectory, currentTempDirectory) => {
            const verdict = baseSessionState(owner, tempDirectory, currentTempDirectory);
            if (owner.token === processToken) {
                evidenceVerdict = verdict;
            }
            return verdict;
        };
    }

    let storage: ReturnType<typeof createGuardStorage>;
    try {
        const supervisorStart = processStartedAt(process.pid);
        if (supervisorStart === undefined) {
            throw new Error('cannot identify the current process for guard storage');
        }
        storage = (input.storageFactory ?? createGuardStorage)({
            root: input.storageRoot ?? resolveGuardStorageRoot(cwd),
            token: processToken,
            owner: { pid: process.pid, startedAt: supervisorStart },
            ports: storagePorts,
        });
    } catch (error) {
        releaseSession();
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
        releaseSession();
        return removed;
    };
    const retainedStorageDiagnostic = '; guard storage retained: ownership or process-tree exit unproved';
    function rethrowWithStorage(error: unknown, cleaned: boolean): never {
        if (!cleaned) {
            throw new Error(`${errorMessage(error)}${retainedStorageDiagnostic}`, { cause: error });
        }
        throw error;
    }
    const systemVolume = platform() === 'win32' ? parse(process.env.SystemRoot ?? process.execPath).root : '/';
    const diskPaths = [systemVolume];
    const admissionDiskFailure = diskStorageFailure(diskPaths, diskReserveBytes, input.diskSampler);
    if (admissionDiskFailure !== undefined) {
        const removed = await releaseBeforeSpawn();
        const diskResult = earlyResult(
            admissionDiskFailure.reason,
            `${admissionDiskFailure.message}${removed ? '' : retainedStorageDiagnostic}`,
            cleanupEvidence('not-started')
        );
        if (admissionDiskFailure.reason === 'pressure' && removed) {
            diskResult.refusedBeforeStart = true;
        }
        return diskResult;
    }

    const startedAt = Date.now();
    const tree = createProcessTreeState();
    const tracked = tree.identities;
    const signalFailures: Array<{ pid: number; signal: Parameters<typeof process.kill>[1]; errno: string }> = [];
    let signalFailureCount = 0;
    const commandProcessHost: ProcessTreeHost = {
        ...baseProcessHost,
        kill: (pid, signal) => {
            try {
                return baseProcessHost.kill(pid, signal);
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
    let child: ReturnType<typeof spawn>;
    try {
        storage.markSpawning();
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
        rethrowWithStorage(error, await releaseBeforeSpawn());
    }

    const childCompletion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => resolve({ code, signal }));
    });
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
    const cleanupStorage = async (): Promise<boolean> => {
        if (storageRemoved) {
            return true;
        }
        treeExitProved = await waitForTreeExit(2_000);
        const removed = await storage.release(treeExitProved).catch(() => false);
        if (treeExitProved) {
            releaseSession();
        }
        storageRemoved = removed;
        return removed;
    };

    let peakRssBytes = 0;
    let reason: GuardedCommandResult['reason'];
    let interruptedSignal: NodeJS.Signals | undefined;
    let childStartedAt: string | undefined;
    let stopProcessGroup: GroupSnapshot | undefined;
    let cleanupProcessGroup: GroupSnapshot | undefined;
    let forceKillTimer: NodeJS.Timeout | undefined;
    let processSamplerFailures = 0;
    let publishFailures = 0;
    let hostSamplerFailures = 0;
    let lastHostPressureSample = 0;
    const snapshotGroup = (pid: number | undefined): GroupSnapshot => {
        if (pid === undefined) {
            return { status: 'unavailable' };
        }
        try {
            return (input.processSnapshot ?? captureProcessGroupSnapshot)(pid);
        } catch {
            return { status: 'unavailable' };
        }
    };
    const stop = (nextReason: NonNullable<GuardedCommandResult['reason']>) => {
        const childPid = child.pid;
        if (reason !== undefined || childPid === undefined) {
            return;
        }
        reason = nextReason;
        const stopMonotonicNs = process.hrtime.bigint().toString();
        stopProcessGroup = snapshotGroup(childPid);
        const diagnostic = `guard stop diagnostic: ${JSON.stringify({
            reason: nextReason,
            monotonicNs: stopMonotonicNs,
            command: basename(input.command).slice(0, 256),
            argumentCount: input.args.length,
            parentPid: process.pid,
            childPid,
            processGroup: stopProcessGroup,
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

    const onSigint = () => onInterrupt('SIGINT');
    const onSigterm = () => onInterrupt('SIGTERM');
    const detachListeners = () => {
        process.removeListener('SIGINT', onSigint);
        process.removeListener('SIGTERM', onSigterm);
        if (forceKillTimer !== undefined) {
            clearTimeout(forceKillTimer);
        }
    };
    function onInterrupt(signal: NodeJS.Signals): void {
        if (interruptedSignal !== undefined && child.pid !== undefined) {
            terminateTree('SIGKILL');
            return;
        }
        interruptedSignal = signal;
        stop('signal');
    }
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);

    if (child.pid !== undefined) {
        childStartedAt = processStartedAt(child.pid);
        if (childStartedAt !== undefined) {
            tracked.set(child.pid, childStartedAt);
        }
        let publicationTarget = 'capacity reservation';
        try {
            setSessionProcessIdentity(session, processToken, child.pid);
            publicationTarget = 'guard storage';
            storage.recordProcesses(
                childStartedAt === undefined ? undefined : { pid: child.pid, startedAt: childStartedAt },
                tracked
            );
        } catch (error) {
            terminateProcessTree(child.pid, 'SIGKILL', tree, processToken, processTreeHost);
            const cleaned = await cleanupStorage();
            detachListeners();
            const code = processSignalErrno(error);
            const errno = Object.hasOwn(osConstants.errno, code) ? code : 'unknown';
            throw new Error(
                `validation process identity could not be published (${publicationTarget}, ${errno})${cleaned ? '' : retainedStorageDiagnostic}`,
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
            if (processSamplerFailures >= MAX_CONSECUTIVE_PROCESS_SAMPLER_FAILURES) {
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
            const publishFail = !publishTrackedProcesses(session, tree);
            publishFailures = publishFail ? publishFailures + 1 : 0;
            if (publishFailures >= 3) {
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
            hostSamplerFailures = currentAvailableBytes === undefined ? hostSamplerFailures + 1 : 0;
            if (hostSamplerFailures >= 3) {
                stop('monitor');
            } else if (currentAvailableBytes !== undefined && currentAvailableBytes < memoryReserveBytes) {
                stop('pressure');
            }
        }
    };
    try {
        sample();
    } catch (error) {
        terminateTree('SIGKILL');
        const cleaned = await cleanupStorage();
        detachListeners();
        rethrowWithStorage(error, cleaned);
    }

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
            if (child.pid !== undefined && reason === undefined && !(await waitForTreeExit(500))) {
                terminateTree('SIGTERM');
                if (!(await waitForTreeExit(1_000))) {
                    terminateTree('SIGKILL');
                    if (!(await waitForTreeExit(2_000))) {
                        output.append(Buffer.from('\nprocess-tree exit could not be proved after forced cleanup\n'));
                        reason = 'leak';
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
            detachListeners();
            await cleanupStorage();
        }
    };

    const completion = await completeSpawnedCommand();
    if (!completion.succeeded) {
        rethrowWithStorage(completion.error, storageRemoved);
    }

    let census: string | undefined;
    if (!storageRemoved) {
        census = evidenceVerdict ?? 'unobserved';
        output.append(
            Buffer.from('\nguard storage retained: process-tree exit or storage ownership could not be proved\n')
        );
        reason ??= 'leak';
    }
    if (child.pid !== undefined && !treeExitProved) {
        cleanupProcessGroup = snapshotGroup(child.pid);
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
                    metadataAtReport: { processGroup: cleanupProcessGroup, blockingProcess },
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
        census,
        ...tail,
        peakRssBytes,
        maxRssBytes,
        durationMs: Date.now() - startedAt,
        cleanupEvidence: cleanupEvidence(processState),
    };
    const { code: childCode, signal: childSignal } = completion.result;
    if (reason !== undefined || childSignal !== null || childCode === null || childCode >= 128) {
        const termination: GuardTerminationDiagnostic = {
            childCode,
            childSignal,
            interruptedSignal: interruptedSignal ?? null,
            parentPid: process.pid,
            childPid: child.pid ?? null,
            processGroup: stopProcessGroup ?? cleanupProcessGroup ?? snapshotGroup(child.pid),
        };
        if (childStartedAt !== undefined) {
            termination.childStartedAt = childStartedAt;
        }
        guarded.termination = termination;
    }
    if (!storageRemoved || (child.pid !== undefined && !treeExitProved)) {
        guarded.cleanupUnproved = true;
    }
    return guarded;
}

function formatTerminationDiagnostic(result: GuardedCommandResult): string {
    const t = result.termination;
    return `guard termination diagnostic: ${JSON.stringify({
        code: result.code === null ? 'none' : result.code,
        signal: result.signal ?? 'none',
        reason: result.reason ?? 'none',
        childCode: t === undefined ? 'unavailable' : (t.childCode ?? 'none'),
        childSignal: t === undefined ? 'unavailable' : (t.childSignal ?? 'none'),
        interruptedSignal: t === undefined ? 'unavailable' : (t.interruptedSignal ?? 'none'),
        parentPid: t === undefined ? 'unavailable' : t.parentPid,
        childPid: t === undefined ? 'unavailable' : (t.childPid ?? 'unavailable'),
        childStartedAt: t === undefined ? 'unavailable' : (t.childStartedAt ?? 'unavailable'),
        processGroup: t === undefined ? { status: 'unavailable' } : t.processGroup,
    })}`;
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
    if (result.reason !== undefined || result.signal !== null || result.code === null || result.code >= 128) {
        console.error(formatTerminationDiagnostic(result));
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

const defaultCapture = (command: string, args: string[], cwd?: string): string =>
    spawnCapture(command, args, { cwd, env: githubAuthorizationGitEnv(), trim: false });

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
        link(claimPath, receiptPath);
    } catch (error) {
        if (!isFileSystemError(error, 'EEXIST')) {
            throw new Error(
                `could not restore the orphaned guard-failure receipt claim for lane ${laneName} from ${claimPath}: ${errorMessage(error)}`,
                { cause: error }
            );
        }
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
        // The canonical receipt holds the claimed bytes through the hard link.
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
    timeoutMs?: number;
    diskReserveBytes?: number;
    requireTarget: boolean;
    showOutput: boolean;
    recover: boolean;
    lintTargetReplacements: LintTargetReplacement[];
    originalCwd?: string;
    testFilterReplacement?: string;
    command: string;
    args: string[];
};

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

export function parseCliArgs(args: string[]): CliInput {
    let profile: ResourceProfile = 'focused';
    let explicitProfile = false;
    let maxRssBytes: number | undefined;
    let timeoutMs: number | undefined;
    let diskReserveBytes: number | undefined;
    let requireTarget = false;
    let showOutput = false;
    let recover = false;
    let originalCwd: string | undefined;
    let testFilterReplacement: string | undefined;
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
        if (argument === '--replace-lint-target') {
            lintTargetReplacements.push(parseLintTargetReplacement(args[index + 1]));
            index += 1;
            continue;
        }
        if (argument === '--replace-test-filter') {
            if (testFilterReplacement !== undefined) {
                throw new Error('--replace-test-filter may be specified only once');
            }
            testFilterReplacement = parseTestFilterReplacement(args[index + 1]);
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
        if (argument === '--timeout-ms') {
            const value = Number(args[index + 1]);
            if (!Number.isSafeInteger(value) || value < 1_000) {
                throw new Error('--timeout-ms requires an integer of at least 1000');
            }
            timeoutMs = value;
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
    if (lintTargetReplacements.length > 0 && !recover) {
        throw new Error('--replace-lint-target requires --recover');
    }
    if (originalCwd !== undefined && !recover) {
        throw new Error('--original-cwd requires --recover');
    }
    if (testFilterReplacement !== undefined && !recover) {
        throw new Error('--replace-test-filter requires --recover');
    }
    if (command === undefined) {
        if (recover) {
            const parsed: CliInput = {
                profile,
                explicitProfile,
                maxRssBytes,
                requireTarget,
                showOutput,
                command: '',
                args: [],
                recover,
                lintTargetReplacements,
                originalCwd,
            };
            if (timeoutMs !== undefined) {
                parsed.timeoutMs = timeoutMs;
            }
            if (diskReserveBytes !== undefined) {
                parsed.diskReserveBytes = diskReserveBytes;
            }
            if (testFilterReplacement !== undefined) {
                parsed.testFilterReplacement = testFilterReplacement;
            }
            return parsed;
        }
        throw new Error('missing command after --');
    }
    const commandArgs = args.slice(index + 1);
    const parsed: CliInput = {
        profile,
        explicitProfile,
        maxRssBytes,
        requireTarget,
        showOutput,
        command,
        args: commandArgs,
        recover,
        lintTargetReplacements,
        originalCwd,
    };
    if (timeoutMs !== undefined) {
        parsed.timeoutMs = timeoutMs;
    }
    if (diskReserveBytes !== undefined) {
        parsed.diskReserveBytes = diskReserveBytes;
    }
    if (testFilterReplacement !== undefined) {
        parsed.testFilterReplacement = testFilterReplacement;
    }
    return parsed;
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

        if (input.recover) {
            const lane = detectLane(cwd);
            if (lane === undefined) {
                throw new Error('--recover must be run inside an author worktree');
            }
            if (input.testFilterReplacement !== undefined) {
                if (input.lintTargetReplacements.length > 0) {
                    throw new Error('--replace-test-filter cannot be combined with --replace-lint-target');
                }
                if (input.command !== '') {
                    throw new Error('--replace-test-filter cannot be combined with an explicit recovery proof');
                }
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
                if (input.testFilterReplacement !== undefined) {
                    throw new Error('--replace-test-filter requires an active guard-failure receipt');
                }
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
            let testFilterRecovery: ResolvedTestFilterRecovery | undefined;
            if (input.testFilterReplacement !== undefined) {
                assertReceiptLaneIdentity(receipt, lane);
                testFilterRecovery = resolveTestFilterRecovery(receipt, input.testFilterReplacement);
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
            const observesRecordedE2eServer =
                !hasExplicitProof &&
                input.lintTargetReplacements.length === 0 &&
                receipt.command === 'node' &&
                receipt.args[0] === 'scripts/e2eDevServer.ts';
            const explicitProof =
                hasExplicitProof || observesRecordedE2eServer
                    ? createExplicitRecoveryProof(receipt, recoveryCwd, lane.worktreePath)
                    : undefined;
            let recoveryTarget: ResolvedRecoveryLintCommand;
            if (testFilterRecovery !== undefined) {
                recoveryTarget = {
                    command: testFilterRecovery.command,
                    args: testFilterRecovery.args,
                    translatedFromRawQualityOxlint: false,
                };
            } else if (hasExplicitProof) {
                recoveryTarget = {
                    command: input.command,
                    args: input.args,
                    translatedFromRawQualityOxlint: false,
                };
            } else {
                recoveryTarget = resolveRecoveryLintCommand({
                    receipt,
                    replacements: input.lintTargetReplacements,
                    cwd: recoveryCwd,
                    laneRoot: lane.worktreePath,
                });
            }
            const recoveryCommand = recoveryTarget.command;
            const recoveryArgs = recoveryTarget.args;
            const { translatedFromRawQualityOxlint } = recoveryTarget;
            const resolvedProfile: ResourceProfile = input.explicitProfile
                ? input.profile
                : ((receipt.profile as ResourceProfile) ?? input.profile);
            for (const replacement of input.lintTargetReplacements) {
                log(`guard: recovery lint target '${replacement.oldTarget}' -> '${replacement.newTarget}'`);
            }
            if (translatedFromRawQualityOxlint) {
                log(
                    `guard: translating raw quality oxlint receipt to official baseline-aware '${recoveryCommand} ${recoveryArgs.join(' ')}'`
                );
            }
            log(
                `guard: executing recovery for lane ${lane.laneName} (${receipt.reason} at ${receipt.headSha.slice(0, 9)} during '${receipt.command} ${receipt.args.join(' ')}'${receipt.census === undefined ? '' : `; census: ${receipt.census}`})`
            );
            if (hasExplicitProof) {
                log(`guard: using explicit recovery proof '${recoveryCommand} ${recoveryArgs.join(' ')}'`);
            }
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
            let result: GuardedCommandResult;
            let observationResult: RecoveryServerObservation | undefined;
            const defaultRecoveryMaxRssBytes = resolveDefaultMaxRssBytes({
                profile: resolvedProfile,
                command: recoveryCommand,
                args: recoveryArgs,
            });
            let recoveryMaxRssBytes = receipt.maxRssBytes;
            if (input.maxRssBytes !== undefined) {
                recoveryMaxRssBytes = input.maxRssBytes;
            } else if (hasExplicitProof) {
                recoveryMaxRssBytes = defaultRecoveryMaxRssBytes;
            } else if (translatedFromRawQualityOxlint) {
                recoveryMaxRssBytes = Math.max(receipt.maxRssBytes, defaultRecoveryMaxRssBytes);
            }
            if (testFilterRecovery !== undefined) {
                log(
                    `guard: recovery test-name filter '${testFilterRecovery.recordedFilter}' -> '${testFilterRecovery.correctedFilter}'`
                );
                const proofDirectory = mkdtempSync(join(tmpdir(), 'sourdaw-guard-test-filter-'));
                try {
                    const proof = buildTestFilterSelectionProofCommand({
                        targets: testFilterRecovery.targets,
                        recordedFilter: testFilterRecovery.recordedFilter,
                        jsonPath: join(proofDirectory, 'selection.json'),
                    });
                    log(
                        `guard: checking whether recorded test-name filter '${testFilterRecovery.recordedFilter}' selects no executable tests at head ${lane.headSha} with '${proof.command} ${proof.args.join(' ')}'`
                    );
                    const proofResult = await runCommand({
                        command: proof.command,
                        args: proof.args,
                        profile: resolvedProfile,
                        maxRssBytes: recoveryMaxRssBytes,
                        timeoutMs: input.timeoutMs,
                        diskReserveBytes: input.diskReserveBytes,
                        showOutput: input.showOutput,
                        cwd: recoveryCwd,
                    });
                    if (!isCleanExit(proofResult)) {
                        emitGuardedResult('pnpm exec vitest list', proofResult, input.showOutput);
                        error(
                            `guard: test-name filter selection proof failed; lane ${lane.laneName} remains stopped and the guard-failure receipt is preserved`
                        );
                        return 1;
                    }
                    let listedExecutableTests: ListedExecutableTest[];
                    try {
                        listedExecutableTests = parseVitestListJson(
                            readFileSync(join(proofDirectory, 'selection.json'), 'utf8')
                        );
                    } catch {
                        error(
                            `guard: test-name filter selection proof did not produce a provable test list; lane ${lane.laneName} remains stopped and the guard-failure receipt is preserved`
                        );
                        return 1;
                    }
                    if (listedExecutableTests.length > 0) {
                        error(
                            `guard: recorded test-name filter '${testFilterRecovery.recordedFilter}' still selects ${listedExecutableTests.length} executable ${listedExecutableTests.length === 1 ? 'test' : 'tests'} at head ${lane.headSha}; refusing corrected test filter and preserving the guard-failure receipt`
                        );
                        return 1;
                    }
                    const laneAfterProof = detectLane(cwd);
                    if (!sameLaneIdentity(lane, laneAfterProof)) {
                        error(
                            `guard: lane identity or head changed during the test-name filter selection proof; corrected test-filter evidence is not at the current lane head; lane ${lane.laneName} remains stopped and the guard-failure receipt is preserved`
                        );
                        return 1;
                    }
                    log(
                        `guard: recorded test-name filter '${testFilterRecovery.recordedFilter}' selected 0 executable tests at head ${lane.headSha}; executing corrected '${testFilterRecovery.command} ${testFilterRecovery.args.join(' ')}'`
                    );
                } finally {
                    rmSync(proofDirectory, { recursive: true, force: true });
                }
            }
            try {
                const recoveryInput: GuardedCommandInput = {
                    command: recoveryCommand,
                    args: recoveryArgs,
                    profile: resolvedProfile,
                    maxRssBytes: recoveryMaxRssBytes,
                    timeoutMs: input.timeoutMs,
                    diskReserveBytes: input.diskReserveBytes,
                    showOutput: input.showOutput,
                    cwd: recoveryCwd,
                };
                if (explicitProof !== undefined && runToken !== undefined) {
                    recoveryInput.env = {
                        ...process.env,
                        [SOURDAW_E2E_PORT_ENV]: String(explicitProof.port),
                        [SOURDAW_E2E_RUN_TOKEN_ENV]: runToken,
                    };
                }
                result = await runCommand(recoveryInput);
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
                if (testFilterRecovery !== undefined) {
                    const laneAfterRun = detectLane(cwd);
                    if (!sameLaneIdentity(lane, laneAfterRun)) {
                        error(
                            `guard: corrected test-filter evidence is not at the current lane head; lane ${lane.laneName} remains stopped and the guard-failure receipt is preserved`
                        );
                        return 1;
                    }
                    log(
                        `guard: verified current lane head ${lane.headSha}; clearing guard-failure receipt for lane ${lane.laneName}`
                    );
                }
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
                if (
                    input.lintTargetReplacements.length === 0 &&
                    input.testFilterReplacement === undefined &&
                    isGuardFailureReason(result.reason) &&
                    result.refusedBeforeStart !== true
                ) {
                    writeGuardFailureReceipt(lane.primaryRoot, {
                        ...receipt,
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
                if (testFilterRecovery !== undefined) {
                    error(
                        `guard: corrected test-filter recovery failed; lane ${lane.laneName} remains stopped and the guard-failure receipt is preserved`
                    );
                } else {
                    error(`guard: recovery failed; lane ${lane.laneName} remains stopped`);
                }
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
            timeoutMs: input.timeoutMs,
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
                const dischargesExisting =
                    matchesExisting ||
                    (existingReceipt !== undefined &&
                        doesBaselineAwareLintDischargeReceipt({
                            receipt: existingReceipt,
                            command: input.command,
                            args: input.args,
                            commandCwd,
                            laneRoot: lane.worktreePath,
                        }));
                if (dischargesExisting && existingReceipt !== undefined) {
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
                writeGuardFailureReceipt(lane.primaryRoot, receipt);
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
    process.exitCode = await main();
}
