import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
    appendFileSync,
    chmodSync,
    existsSync,
    lstatSync,
    mkdtempSync,
    mkdirSync,
    readFileSync,
    readdirSync,
    renameSync,
    realpathSync,
    rmSync,
    symlinkSync,
    statSync,
    writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkpointReceiptRoot } from '../gitCheckpointMount';
import { guardFailureReceiptPath } from '../prContract';
import {
    main,
    parseCliArgs,
    runGuardedCommand,
    storageFileState,
    readStorageDescriptor,
    linuxStorageFileState,
    linuxStorageFileCensus,
    linuxFilePorts,
    parseLinuxFileSnapshot,
    parseLinuxStartTicks,
} from '../resourceGuard';
import { readDarwinProcessBirths } from '../resourceGuardDarwinFileProof';
import { guardStorageRootFor, type StorageRootFilesystem } from '../resourceGuardDisk';
import { type ProcessRow } from '../resourceGuardProcessTree';
import { areTransientProofReasons } from '../resourceGuardProofReasons';
import {
    createGuardStorage,
    diskStorageFailure,
    readStorageOwner,
    reclaimGuardStorage,
    recoverGuardStorage,
    resolveGuardStorageRoot,
    storageReferenceState,
    sameUserProcessIds,
    parseLsofCensus,
    referencesStoragePath,
    DEFAULT_DISK_RESERVE_BYTES,
    DISK_RESERVE_ENV,
    type StorageProcessIdentity,
    type StorageRecoveryPorts,
} from '../resourceGuardStorage';
import {
    startTimeExcuseSupervisor,
    storageRecoveryPorts,
    storageIdentityState,
} from '../resourceGuardStorageProcessProof';

const roots: string[] = [];
// Each process a case started, by PID, with the start time it had when registered. A PID can be
// reused once its process exits, so cleanup and fixtures signal only a PID whose start still matches.
const childStarts = new Map<number, string>();
const childPids = {
    add: (pid: number): void => {
        const start = processStart(pid);
        if (start !== undefined) {
            childStarts.set(pid, start);
        }
    },
    delete: (pid: number): boolean => childStarts.delete(pid),
};
const abundantMemoryBytes = 128 * 1024 ** 3;
const linuxCensusObservationLimit = 32;
const guardPath = resolve('scripts/resourceGuard.ts');
const storagePath = resolve('scripts/resourceGuardStorage.ts');
const atomicJsonMarkerPath = resolve('scripts/__tests__/fixtures/atomicJsonMarker.cjs');
const { publishJson: publishFixtureJson } = createRequire(import.meta.url)(atomicJsonMarkerPath);
const guardReadinessMarkersPath = resolve('scripts/__tests__/fixtures/guardReadinessMarkers.cjs');
const fixtureTracePath = resolve('scripts/__tests__/fixtures/guardFixtureTrace.cjs');
const { mark: markFixtureTrace, collectMonotonic, renameWithTrace } = createRequire(import.meta.url)(fixtureTracePath);
const { publishDescendantReady, publishRootPid } = createRequire(import.meta.url)(guardReadinessMarkersPath);

function fixture(): string {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'sourdaw-guard-storage-'));
    roots.push(root);
    return root;
}

function isWithin(path: string, directory: string): boolean {
    const offset = relative(directory, path);
    return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}

type StorageRootLayout = { layout: string; primary: string; home: string; mounts: Record<string, bigint> };

// Each path belongs to the device of its longest mount-point prefix, as stat reports for a real tree.
function mountTable(
    home: string,
    mounts: Record<string, bigint>,
    homeTarget = home,
    files: readonly string[] = []
): StorageRootFilesystem {
    const device = (path: string): bigint => {
        const holder = Object.entries(mounts)
            .filter(([mount]) => isWithin(path, mount))
            .sort(([left], [right]) => right.length - left.length)[0];
        if (holder === undefined) {
            throw new Error(`no mount holds ${path}`);
        }
        return holder[1];
    };
    const occupiedPaths = [homeTarget, ...Object.keys(mounts), ...files];
    return {
        device,
        home: () => home,
        realpath: (path) => (path === home ? homeTarget : path),
        entry: (path) => {
            if (!occupiedPaths.some((occupied) => isWithin(occupied, path))) {
                return undefined;
            }
            return { device: device(path), directory: !files.includes(path) };
        },
    };
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function waitUntil(
    predicate: () => boolean,
    timeoutMs = 10_000,
    onStart?: (startedAt: number) => void,
    onDeadline?: (start: bigint, end: bigint, expired: boolean) => void
): Promise<void> {
    const startedAt = Date.now();
    const deadline = startedAt + timeoutMs;
    onStart?.(startedAt);
    while (!predicate()) {
        const deadlineReadStart = onDeadline === undefined ? undefined : process.hrtime.bigint();
        const expired = Date.now() >= deadline;
        if (deadlineReadStart !== undefined) {
            onDeadline?.(deadlineReadStart, process.hrtime.bigint(), expired);
        }
        if (expired) {
            throw new Error('storage fixture condition timed out');
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

// The absolute path keeps a case's fake `ps` on PATH from answering for the real one.
function processStart(pid: number): string | undefined {
    const sample = spawnSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' });
    const start = sample.stdout.trim();
    return sample.status === 0 && start !== '' ? start : undefined;
}

// Kills a registered process at most once, and never a later process that reused its PID.
async function kill(pid: number): Promise<void> {
    const registered = childStarts.get(pid);
    childStarts.delete(pid);
    if (registered === undefined || processStart(pid) !== registered) {
        return;
    }
    process.kill(pid, 'SIGKILL');
    await waitUntil(() => !isAlive(pid));
}

// Each census bounds itself at five seconds, so a loaded host may need several before one
// concludes. The barrier is a census returning dead; the bound only ends a wait that never does.
const ABANDONMENT_PROOF_TIMEOUT_MS = 30_000;

async function waitForStorageAbandonment(
    tempDirectories: string[],
    timeoutMs = ABANDONMENT_PROOF_TIMEOUT_MS
): Promise<void> {
    let lastState = 'unknown';
    let lastReason = 'not sampled';
    try {
        // A census that concluded dead is the proof even when it finished past the bound.
        await waitUntil(() => {
            lastReason = 'no diagnostic';
            // This test process supervised every fixture run whose storage is checked.
            lastState = storageFileState(
                tempDirectories,
                [],
                (reason) => {
                    lastReason = reason;
                },
                process.pid
            );
            return lastState === 'dead';
        }, timeoutMs);
    } catch (error) {
        throw new Error(`storage fixture abandonment proof timed out: ${lastState}: ${lastReason}`, { cause: error });
    }
}

afterEach(async () => {
    for (const pid of [...childStarts.keys()]) {
        await kill(pid);
    }
    for (const root of roots) {
        rmSync(root, { recursive: true, force: true });
    }
    roots.length = 0;
});

describe('readiness timing evidence', () => {
    it('accepts a marker visible when a delayed waiter resumes after its deadline', async () => {
        const root = fixture();
        const marker = join(root, 'ready.json');
        const baseline = process.hrtime.bigint();
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.setSystemTime(0);
        const clock = vi.spyOn(Date, 'now');
        try {
            const waiting = waitUntil(() => existsSync(marker));
            publishFixtureJson(
                marker,
                { ready: true },
                {
                    writeFileSync,
                    renameSync: (...args: Parameters<typeof renameSync>) =>
                        renameWithTrace(root, { renameSync }, ...args),
                }
            );
            vi.setSystemTime(10_020);
            await vi.advanceTimersByTimeAsync(20);
            await expect(waiting).resolves.toBeUndefined();
            expect(clock).toHaveBeenCalledTimes(2);
            const evidence = collectMonotonic(root, baseline);
            expect(evidence.markerRename.result).toBe('return');
            expect(BigInt(evidence.markerRename.start)).toBeGreaterThanOrEqual(0n);
            expect(evidence.parentTimerEntry).toBe('unknown');
        } finally {
            clock.mockRestore();
            vi.useRealTimers();
        }
    });

    it('times out on a false lookup even if the marker appears before the deadline comparison', async () => {
        const root = fixture();
        const marker = join(root, 'ready.json');
        const baseline = process.hrtime.bigint();
        const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(10_000);
        let compared: boolean | undefined;
        const brackets: { start: bigint; end: bigint }[] = [];
        try {
            await expect(
                waitUntil(
                    () => {
                        const present = existsSync(marker);
                        publishFixtureJson(
                            marker,
                            { ready: true },
                            {
                                writeFileSync,
                                renameSync: (...args: Parameters<typeof renameSync>) =>
                                    renameWithTrace(root, { renameSync }, ...args),
                            }
                        );
                        return present;
                    },
                    10_000,
                    undefined,
                    (start, end, expired) => {
                        compared = expired;
                        brackets.push({ start, end });
                    }
                )
            ).rejects.toThrow('storage fixture condition timed out');
            expect(compared).toBe(true);
            expect(brackets).toHaveLength(1);
            const bracket = brackets[0];
            if (bracket === undefined) {
                throw new Error('missing deadline bracket');
            }
            expect(bracket.end >= bracket.start).toBe(true);
            expect(existsSync(marker)).toBe(true);
            expect(collectMonotonic(root, baseline).markerRename.result).toBe('return');
        } finally {
            clock.mockRestore();
        }
    });

    it('times out before a genuinely late marker is published', async () => {
        const root = fixture();
        const marker = join(root, 'ready.json');
        const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(10_000);
        try {
            await expect(waitUntil(() => existsSync(marker))).rejects.toThrow('storage fixture condition timed out');
            expect(existsSync(marker)).toBe(false);
            publishFixtureJson(marker, { ready: true });
            expect(existsSync(marker)).toBe(true);
        } finally {
            clock.mockRestore();
        }
    });

    it('reports missing and malformed timing records as unknown', () => {
        const root = fixture();
        const baseline = process.hrtime.bigint();
        expect(collectMonotonic(root, baseline).markerRename).toBe('unknown');
        writeFileSync(join(root, 'marker-rename-span'), '{bad');
        expect(collectMonotonic(root, baseline).markerRename).toBe('unknown');
    });
});

describe('atomic JSON fixture markers', () => {
    it('keeps the readiness marker absent until all JSON bytes are written', () => {
        const root = fixture();
        const marker = join(root, 'started.json');
        const record = { pid: 12345, tmp: join(root, 'tmp') };
        let observedPartialWrite = false;
        const filesystem = {
            writeFileSync(
                path: string,
                contents: string,
                options: { encoding: BufferEncoding; flag: string; mode: number }
            ) {
                const splitAt = Math.floor(contents.length / 2);
                writeFileSync(path, contents.slice(0, splitAt), options);
                expect(path).not.toBe(marker);
                expect(existsSync(marker)).toBe(false);
                expect(() => JSON.parse(readFileSync(path, 'utf8'))).toThrow();
                expect(existsSync(marker)).toBe(false);
                observedPartialWrite = true;
                appendFileSync(path, contents.slice(splitAt), 'utf8');
                expect(existsSync(marker)).toBe(false);
            },
            renameSync,
        };

        publishFixtureJson(marker, record, filesystem);

        expect(observedPartialWrite).toBe(true);
        expect(existsSync(marker)).toBe(true);
        expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(record);
    });

    it.each([
        {
            markerName: 'started.json',
            record: { pid: 12345, tmp: '/guard-fixture/tmp' },
            publish: publishDescendantReady,
        },
        { markerName: 'root.pid', record: 12345, publish: publishRootPid },
    ])(
        'keeps the guard readiness marker $markerName absent during a partial write',
        ({ markerName, record, publish }) => {
            const marker = join(fixture(), markerName);
            let observedPartialWrite = false;
            const filesystem = {
                writeFileSync(path: string, contents: string, options?: Parameters<typeof writeFileSync>[2]) {
                    // Leaving out the last digit of root.pid gives a valid but incorrect PID.
                    const prefix = contents.slice(0, -1);
                    writeFileSync(path, prefix, options);
                    const visibleBytes = existsSync(marker) ? readFileSync(marker, 'utf8') : undefined;
                    expect(visibleBytes).toBeUndefined();
                    observedPartialWrite = true;
                    appendFileSync(path, contents.slice(-1), 'utf8');
                },
                renameSync,
            };

            publish(marker, record, filesystem);

            expect(observedPartialWrite).toBe(true);
            expect(readFileSync(marker, 'utf8')).toBe(JSON.stringify(record));
        }
    );
});

function proofDiagnostic(result: Awaited<ReturnType<typeof runGuardedCommand>>): string {
    return JSON.stringify({
        reason: result.reason ?? 'none',
        evidence: result.output
            .split('\n')
            .filter((line) => line.startsWith('guard storage'))
            .slice(-4)
            .join('\n')
            .slice(0, 2048),
    });
}

// The guard appends its own storage evidence after the child's output, so a child's one-line
// report is the first line of the result output.
function childReport(result: Awaited<ReturnType<typeof runGuardedCommand>>): string {
    return result.output.split('\n')[0] ?? '';
}

type RunStorageDisposition = {
    tempDirectory: string;
    storageRoot: string;
    tempExists: boolean;
    retainedPath: string | undefined;
    retainedTempExists: boolean;
};

// Release can move the payload into a claim before its proof is lost, so retained storage is the
// run directory itself or this run's claimed payload.
function isRunStoragePath(path: string, tempDirectory: string, storageRoot: string): boolean {
    const runDirectory = dirname(tempDirectory);
    const claimed =
        dirname(dirname(path)) === join(storageRoot, '.claims') && basename(path) === basename(runDirectory);
    return path === runDirectory || claimed;
}

// A busy host can leave the release proof transiently unproved. The guard then keeps and reports
// the storage; only that report lets the run's temp outlive the run, and it must name where it is.
function expectRunStorageDisposition(run: RunStorageDisposition): void {
    if (run.retainedPath === undefined) {
        expect(run.tempExists).toBe(false);
        return;
    }
    expect(run.retainedTempExists).toBe(true);
    expect(isRunStoragePath(run.retainedPath, run.tempDirectory, run.storageRoot)).toBe(true);
}

function expectReleasedUnlessTransientlyRetained(
    result: Awaited<ReturnType<typeof runGuardedCommand>>,
    tempDirectory: string,
    storageRoot: string
): void {
    expect(result.reason, proofDiagnostic(result)).toBeUndefined();
    const retainedPath = result.retainedStorage?.path;
    expectRunStorageDisposition({
        tempDirectory,
        storageRoot,
        tempExists: existsSync(tempDirectory),
        retainedPath,
        retainedTempExists: retainedPath !== undefined && existsSync(join(retainedPath, 'tmp')),
    });
}

function guarded(root: string, input: Partial<Parameters<typeof runGuardedCommand>[0]> = {}) {
    return runGuardedCommand({
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        profile: 'focused',
        availableMemoryBytes: abundantMemoryBytes,
        maxRssBytes: 512 * 1024 ** 2,
        admissionRoot: root,
        storageRoot: join(root, 'storage'),
        diskReserveBytes: 1,
        ...input,
    });
}

// A guarded cleanup can spend its whole five-second file-proof deadline retaking
// catalogs on a busy host, so a case running one cannot use the five-second default.
const GUARDED_CASE_TIMEOUT_MS = 15_000;

const fakeOwner = { pid: 999990, startedAt: '2026-11-08T09:00:00.000Z' };
const fakeReclaimer = { pid: 999991, startedAt: '2026-11-09T09:00:00.000Z' };
const deadPorts: StorageRecoveryPorts = { identityState: () => 'dead', sessionState: () => 'dead' };

function ownedStorage(root: string, ports: StorageRecoveryPorts = deadPorts) {
    return createGuardStorage({ root, token: randomUUID(), owner: fakeOwner, ports });
}

function readOwner(tempDirectory: string): Parameters<typeof reclaimGuardStorage>[0]['owner'] {
    return JSON.parse(readFileSync(join(dirname(tempDirectory), 'owner.json'), 'utf8'));
}

function claimPayloads(root: string): string[] {
    const claims = join(root, '.claims');
    return readdirSync(claims).flatMap((claim) =>
        readdirSync(join(claims, claim))
            .filter((name) => name !== 'claim.json')
            .map((name) => join(claims, claim, name))
    );
}

// A run's storage is its own directory or the payload a reclaimer moved under a claim.
function runStoragePaths(storageRoot: string, token: string): string[] {
    const claims = join(storageRoot, '.claims');
    const claimed = existsSync(claims) ? readdirSync(claims).map((claim) => join(claims, claim, token)) : [];
    return [join(storageRoot, token), ...claimed].filter((path) => existsSync(path));
}

const recordedRecoveryPath = resolve('scripts/__tests__/fixtures/recordedStorageRecovery.ts');
// Each recovery census bounds itself at five seconds, so on a loaded host one can end unproved.
// Retention of dead storage is then correct, and only a later start's census can reclaim it.
const RECOVERY_ATTEMPTS = 4;

type RecordedRecovery = {
    code: number | null;
    reason: string | undefined;
    output: string;
    censuses: { verdict: 'alive' | 'dead' | 'unknown'; reasons: string[] }[];
};

async function recordedRecovery(root: string, watched: string[], attempt: number): Promise<RecordedRecovery> {
    const resultPath = join(root, `recovery-${attempt}.json`);
    // The watched paths reach the recovery by file: on its command line, the process census would
    // read them as a live reference to the storage it is meant to reclaim.
    const watchedPath = join(root, `recovery-${attempt}-watched.json`);
    writeFileSync(watchedPath, JSON.stringify(watched));
    const options = {
        command: process.execPath,
        args: ['-e', 'process.exit(0)'],
        profile: 'focused',
        availableMemoryBytes: abundantMemoryBytes,
        maxRssBytes: 512 * 1024 ** 2,
        admissionRoot: root,
        storageRoot: join(root, 'storage'),
        diskReserveBytes: 1,
    };
    const recovery = spawn(process.execPath, [recordedRecoveryPath, JSON.stringify(options), watchedPath, resultPath], {
        stdio: 'ignore',
    });
    if (recovery.pid === undefined) {
        throw new Error('recorded storage recovery did not start');
    }
    childPids.add(recovery.pid);
    const exitCode = await new Promise<number | null>((resolve) => recovery.once('exit', resolve));
    childPids.delete(recovery.pid);
    expect(exitCode).toBe(0);
    return JSON.parse(readFileSync(resultPath, 'utf8'));
}

// Starts guards until one reclaims the dead run's storage. A start may keep it only when its last
// census of that storage could not finish. Keeping it after a census proved it free, without
// any census, or after any census found it in use fails the case.
async function expectRecoveryReclaims(root: string, watched: string[], token: string): Promise<void> {
    const storageRoot = join(root, 'storage');
    for (let attempt = 1; ; attempt++) {
        const recovery = await recordedRecovery(root, watched, attempt);
        const evidence = JSON.stringify({
            attempt,
            reason: recovery.reason ?? 'none',
            censuses: recovery.censuses,
            storage: recovery.output
                .split('\n')
                .filter((line) => line.startsWith('guard storage'))
                .slice(-4),
        });
        expect(recovery.code, evidence).toBe(0);
        const retained = runStoragePaths(storageRoot, token);
        if (retained.length === 0) {
            return;
        }
        const last = recovery.censuses.at(-1);
        const unfinished = last?.verdict === 'unknown' && areTransientProofReasons(last.reasons);
        const inUse = recovery.censuses.some((census) => census.verdict === 'alive');
        expect({ retained, unfinished, inUse }, evidence).toEqual({ retained, unfinished: true, inUse: false });
        expect(attempt, evidence).toBeLessThan(RECOVERY_ATTEMPTS);
    }
}

// `provedFileState` gives the child supervisor a file census that proves every storage free, for
// cases whose subject is the process-list reference check: a real census cannot converge while
// other work keeps starting short-lived processes.
async function runMarkedGuard(
    root: string,
    census: 'host' | 'provedFileState' = 'host'
): Promise<{
    result: Awaited<ReturnType<typeof runGuardedCommand>>;
    tempDirectory: string;
    token: string;
    pid: number;
    supervisorPid: number;
    ownerPid: number;
}> {
    const run = randomUUID();
    const marker = join(root, `guard-${run}.json`);
    const preparedResult = join(root, `guard-${run}.pending`);
    const resultPath = join(root, `guard-${run}.result.json`);
    const options: Parameters<typeof runGuardedCommand>[0] = {
        command: process.execPath,
        args: [
            '-e',
            `const fs=require('node:fs'),path=require('node:path'),tmp=require('node:os').tmpdir();const owner=JSON.parse(fs.readFileSync(path.join(path.dirname(tmp),'owner.json'),'utf8'));fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,tmp,ownerPid:owner.owner.pid}))`,
        ],
        profile: 'focused',
        availableMemoryBytes: abundantMemoryBytes,
        maxRssBytes: 512 * 1024 ** 2,
        admissionRoot: root,
        storageRoot: join(root, 'storage'),
        diskReserveBytes: 1,
    };
    const supervisor = spawn(
        process.execPath,
        [
            '--input-type=module',
            '-e',
            `const {writeFileSync,renameSync}=await import('node:fs');const {runGuardedCommand}=await import(${JSON.stringify(guardPath)});const options=${JSON.stringify(options)};${census === 'provedFileState' ? "options.storageHost={fileState:()=>'dead'};" : ''}const result=await runGuardedCommand(options);writeFileSync(${JSON.stringify(preparedResult)},JSON.stringify(result));renameSync(${JSON.stringify(preparedResult)},${JSON.stringify(resultPath)});`,
        ],
        { stdio: 'ignore' }
    );
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        supervisor.once('error', reject);
        supervisor.once('close', (code, signal) => resolve({ code, signal }));
    });
    const supervisorPid = supervisor.pid;
    if (supervisorPid !== undefined) {
        childPids.add(supervisorPid);
    }
    const exit = await closed;
    let observed: { pid: number; tmp: string; ownerPid: number } | undefined;
    if (existsSync(marker)) {
        observed = JSON.parse(readFileSync(marker, 'utf8'));
    }
    if (observed !== undefined) {
        childPids.add(observed.pid);
    }
    if (supervisorPid === undefined || exit.code !== 0 || exit.signal !== null) {
        throw new Error(
            `marked guard supervisor failed: pid=${supervisorPid ?? 'missing'} code=${exit.code} signal=${exit.signal}`
        );
    }
    if (observed === undefined || !existsSync(resultPath)) {
        throw new Error('marked guard child marker or complete supervisor result is missing');
    }
    const result: Awaited<ReturnType<typeof runGuardedCommand>> = JSON.parse(readFileSync(resultPath, 'utf8'));
    expect(isAlive(observed.pid)).toBe(false);
    expect(isAlive(supervisorPid)).toBe(false);
    const token = basename(dirname(observed.tmp));
    expect(observed.tmp).toBe(join(root, 'storage', token, 'tmp'));
    return {
        result,
        tempDirectory: observed.tmp,
        token,
        pid: observed.pid,
        supervisorPid,
        ownerPid: observed.ownerPid,
    };
}

const storageTokenPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const recoveryCursorFiles = {
    direct: '.recovery-cursor.direct',
    claims: '.recovery-cursor.claims',
} as const;

function removeRecoveryCursors(root: string): void {
    for (const name of Object.values(recoveryCursorFiles)) {
        rmSync(join(root, name), { force: true });
    }
}

// Map a chosen candidate offset to a random value in [0, 1), the inverse of the fallback's
// Math.floor(value * count) selection.
function randomAtOffset(count: number, offset: number): () => number {
    return () => (offset + 0.5) / count;
}

function retainedStorageTokens(root: string): { direct: string[]; claims: string[] } {
    const storageRoot = join(root, 'storage');
    const direct = readdirSync(storageRoot)
        .filter((name) => name !== '.claims' && !name.startsWith('.recovery-cursor.'))
        .map((token) => {
            expect(storageTokenPattern.test(token)).toBe(true);
            expect(readOwner(join(storageRoot, token, 'tmp')).token).toBe(token);
            return token;
        });
    const claims = claimPayloads(storageRoot).map((payload) => {
        const token = readOwner(join(payload, 'tmp')).token;
        expect(basename(payload)).toBe(token);
        return token;
    });
    return { direct, claims };
}

type PriorMarkedGuard = { tempDirectory: string; token: string; supervisorPid?: number };

function expectMarkedRecovery(
    root: string,
    prior: PriorMarkedGuard[],
    fresh: Awaited<ReturnType<typeof runMarkedGuard>>,
    originalStillLive = false
): void {
    const knownTokens = [...prior.map((run) => run.token), fresh.token];
    expect(new Set(knownTokens).size).toBe(knownTokens.length);
    const diagnostics = fresh.result.output
        .split('\n')
        .filter((line) => line.startsWith('guard storage file-use proof unavailable: '));
    const retained = retainedStorageTokens(root);
    const retainedTokens = [...retained.direct, ...retained.claims];
    console.log(
        JSON.stringify({
            recovery: fresh.result,
            firstDiagnostic: diagnostics[0] ?? null,
            originalToken: prior[0]?.token,
            freshToken: fresh.token,
            freshSupervisorPid: fresh.supervisorPid,
            freshOwnerPid: fresh.ownerPid,
            priorTokens: prior.map((run) => run.token),
            retained,
        })
    );
    expect(fresh.result.code).toBe(0);
    expect(Number.isInteger(fresh.supervisorPid) && fresh.supervisorPid > 0).toBe(true);
    expect(fresh.supervisorPid).not.toBe(process.pid);
    expect(fresh.ownerPid).toBe(fresh.supervisorPid);
    expect(isAlive(fresh.supervisorPid)).toBe(false);
    expect(isAlive(fresh.pid)).toBe(false);
    expect(retainedTokens.every((token) => knownTokens.includes(token))).toBe(true);
    expect(new Set(retainedTokens).size).toBe(retainedTokens.length);
    for (const run of [...prior, fresh]) {
        expect(existsSync(run.tempDirectory)).toBe(retained.direct.includes(run.token));
        if (run.supervisorPid !== undefined) {
            expect(run.supervisorPid).not.toBe(process.pid);
            expect(isAlive(run.supervisorPid)).toBe(false);
        }
    }
    const expectedDiagnostics: unknown[] = [];
    // Other same-UID work can leave lsof unable to inspect one descriptor mid-census; the guard
    // fails closed on that stable reason, so the run is a leak that keeps its storage.
    if (diagnostics.length > 0) {
        expectedDiagnostics.push(
            expect.stringMatching(
                /^guard storage file-use proof unavailable: (?:lsof-live-pid-missing:count=[1-9]\d*:pid\/uid\/state=\S+|lsof-missed-pid-(?:exited|heir):count=[1-9]\d*:pid=\S+|lsof-fields-unusable:descriptor-type-missing|lsof-fields-unusable:file-inspection-diagnostic:pid=[1-9]\d*:fd=[a-z0-9.]+:type=[a-zA-Z0-9]+:name=(?:absolute-path|text):match=(?:permission-denied|operation-not-permitted|no-info|stat|readlink))$/
            )
        );
    }
    expect(diagnostics).toEqual(expectedDiagnostics);
    const freshRetained = retainedTokens.includes(fresh.token);
    if (fresh.result.reason === undefined && fresh.result.retainedStorage === undefined) {
        expect(freshRetained).toBe(false);
        expect(fresh.result.output).not.toContain('guard storage retained:');
    } else if (fresh.result.reason === undefined) {
        // A transient lost census proof warns instead of failing; the storage stays for a later start.
        // The guard prints file-use diagnostics only for a leak, so the reason rides the record.
        expect(diagnostics).toEqual([]);
        expect(areTransientProofReasons(fresh.result.retainedStorage?.reason.split('; ') ?? [])).toBe(true);
        expect(fresh.result.retainedStorage?.path).toBe(dirname(fresh.tempDirectory));
        expect(freshRetained).toBe(true);
    } else {
        expect(fresh.result.reason).toBe('leak');
        expect(diagnostics).toHaveLength(1);
        expect(fresh.result.output).toContain(
            'guard storage retained: process-tree exit or storage ownership could not be proved'
        );
        // The verdict is classified after the final cleanup attempt, so a leak keeps this run's storage.
        expect(freshRetained).toBe(true);
    }
    if (originalStillLive) {
        expect(retained.direct).toContain(prior[0]?.token);
    } else if (diagnostics.length === 0 && fresh.result.retainedStorage === undefined) {
        expect(fresh.result.reason).toBeUndefined();
        expect(retained.direct).toEqual([]);
        expect(retained.claims).toEqual([]);
    }
}

// Cases here that run the real file census need a host without heavy process churn: that census is
// fail-closed by contract, so while short-lived processes keep starting it returns unknown, not dead.
describe('guard-owned temporary storage', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it('defaults outside the canonical Git primary or the non-Git command directory', () => {
        const commonDirectory = execFileSync('git', ['rev-parse', '--git-common-dir'], { encoding: 'utf8' }).trim();
        const primary = dirname(realpathSync(resolve(commonDirectory)));
        const storage = resolveGuardStorageRoot(process.cwd());
        expect(storage).toBe(guardStorageRootFor(primary));
        expect(storage.endsWith(join('.agents', 'artifacts', 'sourdaw', 'guard-storage'))).toBe(true);
        expect(isWithin(storage, primary)).toBe(false);
        expect(isWithin(storage, realpathSync(process.cwd()))).toBe(false);

        const root = fixture();
        const observed = execFileSync(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `import { resolveGuardStorageRoot } from ${JSON.stringify(pathToFileURL(storagePath).href)}; console.log(JSON.stringify(resolveGuardStorageRoot(process.cwd())));`,
            ],
            {
                cwd: root,
                env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(root) },
                encoding: 'utf8',
                stdio: ['ignore', 'pipe', 'pipe'],
            }
        );
        expect(JSON.parse(observed)).toBe(guardStorageRootFor(realpathSync(root)));
        expect(isWithin(JSON.parse(observed), realpathSync(root))).toBe(false);
    });

    it.each<StorageRootLayout & { homeTarget?: string; expected: string }>([
        {
            layout: 'a checkout drive mounted apart from home',
            primary: '/Volumes/Development/sourdaw',
            home: '/Users/me',
            mounts: { '/': 1n, '/Volumes/Development': 2n },
            expected: '/Volumes/Development/.agents/artifacts/sourdaw/guard-storage',
        },
        {
            layout: 'a checkout nested below its drive mount point',
            primary: '/mnt/work/projects/sourdaw',
            home: '/home/me',
            mounts: { '/': 1n, '/mnt/work': 2n },
            expected: '/mnt/work/.agents/artifacts/sourdaw/guard-storage',
        },
        {
            layout: 'a checkout on the drive that holds home',
            primary: '/home/me/dev/sourdaw',
            home: '/home/me',
            mounts: { '/': 1n, '/home': 2n },
            expected: '/home/me/.agents/artifacts/sourdaw/guard-storage',
        },
        {
            layout: 'a checkout beside home on one drive',
            primary: '/srv/sourdaw',
            home: '/home/me',
            mounts: { '/': 1n },
            expected: '/home/me/.agents/artifacts/sourdaw/guard-storage',
        },
        {
            layout: 'a home reached through a link onto the checkout drive',
            primary: '/Volumes/Development/sourdaw',
            home: '/Users/me',
            homeTarget: '/Volumes/Development/me',
            mounts: { '/': 1n, '/Volumes/Development': 2n },
            expected: '/Volumes/Development/me/.agents/artifacts/sourdaw/guard-storage',
        },
    ])('places storage in the artifacts root for $layout', ({ primary, home, homeTarget, mounts, expected }) => {
        const storage = guardStorageRootFor(primary, mountTable(home, mounts, homeTarget));
        expect(storage).toBe(expected);
        expect(isWithin(storage, primary)).toBe(false);
    });

    it.each([
        {
            layout: 'home and primary on one mount',
            primary: '/work/sourdaw',
            home: '/work/home',
            primaryMount: '/work',
            homeMount: '/work',
            mounts: { '/': 1n, '/work': 2n },
        },
        {
            layout: 'home and primary on different mounts',
            primary: '/work/sourdaw',
            home: '/home/me',
            primaryMount: '/work',
            homeMount: '/',
            mounts: { '/': 1n, '/work': 2n },
        },
    ])('agrees with checkpoint discovery for $layout', ({ primary, home, primaryMount, homeMount, mounts }) => {
        const command = (executable: string, args: string[]): string => {
            if (executable === 'git') {
                return join(primary, '.git');
            }
            if (executable !== 'df' || (args[1] !== primary && args[1] !== home)) {
                throw new Error(`unexpected discovery command: ${executable} ${args.join(' ')}`);
            }
            const mountPoint = args[1] === home ? homeMount : primaryMount;
            return `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/mock 1000 100 900 10% ${mountPoint}`;
        };
        const filesystem = mountTable(home, mounts);
        const checkpoint = checkpointReceiptRoot(undefined, home, command, filesystem);
        const guard = guardStorageRootFor(primary, filesystem);
        expect(dirname(checkpoint)).toBe(dirname(guard));
        expect(basename(checkpoint)).toBe('git-checkpoints');
        expect(basename(guard)).toBe('guard-storage');
    });

    it.each<StorageRootLayout>([
        {
            layout: 'a checkout that is its own drive mount point',
            primary: '/Volumes/Sourdaw',
            home: '/Users/me',
            mounts: { '/': 1n, '/Volumes/Sourdaw': 2n },
        },
        {
            layout: 'a checkout that is the home directory',
            primary: '/home/me',
            home: '/home/me',
            mounts: { '/': 1n },
        },
        {
            layout: 'a home directory inside the checkout',
            primary: '/work/sourdaw',
            home: '/work/sourdaw/home',
            mounts: { '/': 1n },
        },
    ])('refuses $layout instead of storing inside the checkout', ({ primary, home, mounts }) => {
        expect(() => guardStorageRootFor(primary, mountTable(home, mounts))).toThrow(
            `guard storage would land inside the checkout ${primary}`
        );
    });

    it.each([
        { home: '/home/linked', checkout: '/home/linked' },
        { home: '/home/linked/private/profile', checkout: '/home/linked' },
    ])('rejects linked-worktree storage when home is $home', ({ home, checkout }) => {
        const filesystem = mountTable(home, { '/': 1n }, home, [join(checkout, '.git')]);
        expect(() => guardStorageRootFor('/work/sourdaw', filesystem)).toThrow(
            `guard storage would land inside the checkout ${checkout}`
        );
    });

    it('rejects an artifact mount on another volume before guard storage exists', () => {
        const home = '/home/me';
        const artifacts = join(home, '.agents', 'artifacts');
        const filesystem = mountTable(home, { '/': 1n, [artifacts]: 2n });
        expect(filesystem.entry(join(artifacts, 'sourdaw', 'guard-storage'))).toBeUndefined();
        expect(() => guardStorageRootFor('/work/sourdaw', filesystem)).toThrow(
            `guard storage ancestor ${artifacts} is on a different volume than the checkout /work/sourdaw`
        );
    });

    it('owns all child temp paths before startup and removes them after normal exit', async () => {
        const root = mkdtempSync(join(realpathSync(tmpdir()), 'sourdaw-guard-storage-startup-'));
        const storageRoot = join(root, 'storage');
        try {
            const result = await runGuardedCommand({
                command: process.execPath,
                args: [
                    '-e',
                    `console.log(JSON.stringify({ tmp: require('node:os').tmpdir(), TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP }));`,
                ],
                profile: 'focused',
                admissionRoot: root,
                storageRoot,
                availableMemoryBytes: 128 * 1024 ** 3,
                maxRssBytes: 512 * 1024 ** 2,
                env: { ...process.env, TMPDIR: root, TMP: root, TEMP: root },
            });
            expect(result.reason).toBeUndefined();
            expect(result.code).toBe(0);
            const paths: { tmp: string; TMPDIR: string; TMP: string; TEMP: string } = JSON.parse(childReport(result));
            expect(paths.tmp.startsWith(`${storageRoot}/`)).toBe(true);
            expect(paths.TMPDIR).toBe(paths.tmp);
            expect(paths.TMP).toBe(paths.tmp);
            expect(paths.TEMP).toBe(paths.tmp);
            expectReleasedUnlessTransientlyRetained(result, paths.tmp, storageRoot);
            expect(existsSync(root)).toBe(true);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('preserves extensionless require and import scripts in repository-owned temp', async () => {
        expect(JSON.parse(readFileSync(resolve('package.json'), 'utf8')).type).toBe('module');
        const root = fixture();
        const result = await guarded(root, {
            args: [
                '-e',
                `const fs = require('node:fs');
                const path = require('node:path');
                const tmp = require('node:os').tmpdir();
                const scripts = [
                    ['require-probe', 'const fs = require("node:fs"); console.log("require:ok", typeof fs.readFileSync);'],
                    ['import-probe', 'import { readFileSync } from "node:fs"; console.log("import:ok", typeof readFileSync);'],
                ];
                const statuses = scripts.map(([name, source]) => {
                    const file = path.join(tmp, name);
                    fs.writeFileSync(file, '#!/usr/bin/env node\\n' + source + '\\n', { mode: 0o700, flag: 'wx' });
                    const child = require('node:child_process').spawnSync(file, [], { encoding: 'utf8' });
                    process.stdout.write(child.stdout || '');
                    process.stdout.write(child.stderr || '');
                    return child.status;
                });
                const boundary = path.join(tmp, 'package.json');
                console.log(JSON.stringify({ tmp, statuses,
                    package: fs.existsSync(boundary) ? fs.readFileSync(boundary, 'utf8') : null,
                    mode: fs.existsSync(boundary) ? fs.statSync(boundary).mode & 0o777 : null }));
                process.exitCode = statuses.every(status => status === 0) ? 0 : 1;`,
            ],
        });
        expect(result.output).toContain('require:ok function');
        expect(result.output).toContain('import:ok function');
        expect(result.reason, proofDiagnostic(result)).toBeUndefined();
        expect(result.code).toBe(0);
        const observed = JSON.parse(result.output.trim().split('\n').at(-1) ?? '');
        expect(observed.statuses).toEqual([0, 0]);
        expect(observed.package).toBe('{}\n');
        if (process.platform !== 'win32') {
            expect(observed.mode).toBe(0o600);
        }
        expect(observed.tmp.startsWith(`${join(root, 'storage')}/`)).toBe(true);
        expect(existsSync(observed.tmp)).toBe(false);
        expect(existsSync(join(observed.tmp, 'package.json'))).toBe(false);
        expect(existsSync(root)).toBe(true);
    });

    it('contains spawn errors without an unhandled child error and cleans only its run', async () => {
        const root = fixture();
        const foreign = join(root, 'keep');
        writeFileSync(foreign, 'foreign');
        await expect(guarded(root, { command: join(root, 'missing-executable') })).rejects.toThrow(/ENOENT/);
        expect(readdirSync(join(root, 'storage')).filter((name) => !name.startsWith('.'))).toEqual([]);
        expect(readFileSync(foreign, 'utf8')).toBe('foreign');
    });

    it.each([
        {
            scenario: 'successful child and final proof',
            proof: 'complete',
            childExit: 0,
            diskPressure: false,
            reason: undefined,
        },
        {
            scenario: 'nonzero child and final proof',
            proof: 'complete',
            childExit: 7,
            diskPressure: false,
            reason: undefined,
        },
        {
            scenario: 'earlier disk pressure and final proof',
            proof: 'complete',
            childExit: 0,
            diskPressure: true,
            reason: 'pressure',
        },
        {
            scenario: 'persistent incomplete proof',
            proof: 'incomplete',
            childExit: 0,
            diskPressure: false,
            reason: 'leak',
        },
        { scenario: 'persistent thrown proof', proof: 'throws', childExit: 0, diskPressure: false, reason: 'leak' },
    ] as const)(
        'reports final owned-storage disposition for $scenario',
        async ({ proof, childExit, diskPressure, reason }) => {
            const root = fixture();
            const marker = join(root, 'child.json');
            const proofPaths: string[] = [];
            const releases: { treeStopped: boolean; removed?: boolean; threw?: boolean }[] = [];
            const retainedLine = 'guard storage retained: process-tree exit or storage ownership could not be proved';
            let tempExistedWhileAlive = false;
            let tempDirectory: string | undefined;
            let childAction = `process.exitCode=${childExit}`;
            if (diskPressure) {
                childAction = 'setInterval(() => {}, 1000)';
            } else if (childExit === 7) {
                childAction = `process.stdout.write(${JSON.stringify(`${retainedLine}\n`)});${childAction}`;
            }
            const options: Partial<Parameters<typeof runGuardedCommand>[0]> = {
                args: [
                    '-e',
                    `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,tmp:require('node:os').tmpdir()}));${childAction}`,
                ],
                storageFactory: (input) => {
                    const storage = createGuardStorage({
                        ...input,
                        ports: {
                            ...input.ports,
                            localReleaseAllowed: (_owner, _original, current) => {
                                proofPaths.push(current ?? 'missing');
                                if (proof === 'throws') {
                                    throw new Error('controlled proof unavailable');
                                }
                                return proof === 'complete' && proofPaths.length > 1;
                            },
                        },
                    });
                    tempDirectory = storage.tempDirectory;
                    return {
                        ...storage,
                        release: async (treeStopped) => {
                            try {
                                const removed = await storage.release(treeStopped);
                                releases.push({ treeStopped, removed });
                                return removed;
                            } catch (error) {
                                releases.push({ treeStopped, threw: true });
                                throw error;
                            }
                        },
                    };
                },
            };
            if (diskPressure) {
                options.hostSampleIntervalMs = 20;
                options.sampleIntervalMs = 20;
                options.diskSampler = () => {
                    if (!existsSync(marker)) {
                        return 1000;
                    }
                    const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
                    tempExistedWhileAlive ||= isAlive(started.pid) && existsSync(started.tmp);
                    return 0;
                };
            }
            const result = await guarded(root, options);
            expect(existsSync(marker)).toBe(true);
            const child: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
            childPids.add(child.pid);
            if (diskPressure) {
                expect(tempExistedWhileAlive).toBe(true);
            }
            expect(isAlive(child.pid)).toBe(false);
            expect(child.tmp).toBe(tempDirectory);
            expect(tempDirectory).toBeDefined();
            if (tempDirectory === undefined) {
                throw new Error('guard storage was not created');
            }
            const token = basename(dirname(tempDirectory));
            const retained = proof !== 'complete';
            let expectedReleases: { treeStopped: boolean; removed?: boolean; threw?: boolean }[] = [
                { treeStopped: true, removed: false },
                { treeStopped: true, removed: true },
            ];
            if (proof === 'incomplete') {
                expectedReleases = [
                    { treeStopped: true, removed: false },
                    { treeStopped: true, removed: false },
                ];
            } else if (proof === 'throws') {
                expectedReleases = [
                    { treeStopped: true, threw: true },
                    { treeStopped: true, threw: true },
                ];
            }
            expect(releases).toEqual(expectedReleases);
            expect(proofPaths).toHaveLength(retained ? 2 : 3);
            expect(proofPaths[0]).toBe(join(root, 'storage', token, 'tmp'));
            expect(proofPaths[1]).toBe(proofPaths[0]);
            if (!retained) {
                expect(proofPaths[2]).toContain('/.claims/');
            }
            expect(existsSync(tempDirectory)).toBe(retained);
            const ownerPath = join(dirname(tempDirectory), 'owner.json');
            expect(existsSync(ownerPath)).toBe(retained);
            if (retained) {
                expect(JSON.parse(readFileSync(ownerPath, 'utf8')).token).toBe(token);
            }
            expect(claimPayloads(join(root, 'storage'))).toEqual([]);
            expect(result.code).toBe(diskPressure ? null : childExit);
            expect(result.reason).toBe(reason);
            expect(result.output.split(retainedLine).length - 1).toBe(retained || childExit === 7 ? 1 : 0);
            if (diskPressure) {
                expect(result.output).toContain('disk space below');
            }
        },
        10_000
    );

    it('contains post-spawn publication failure and retains uncertain storage without masking the failure', async () => {
        const root = fixture();
        let childPid: number | undefined;
        let temp: string | undefined;
        const foreign = join(root, 'keep');
        writeFileSync(foreign, 'foreign');
        await expect(
            guarded(root, {
                args: ['-e', 'setInterval(() => {}, 1000)'],
                storageFactory: (input) => {
                    const storage = createGuardStorage(input);
                    temp = storage.tempDirectory;
                    return {
                        ...storage,
                        recordProcesses: (child, tracked) => {
                            childPid = child?.pid;
                            const metadataPath = join(dirname(storage.tempDirectory), 'owner.json');
                            rmSync(metadataPath);
                            mkdirSync(metadataPath);
                            storage.recordProcesses(child, tracked);
                        },
                    };
                },
            })
        ).rejects.toThrow(/validation process identity could not be published; guard storage retained/);
        expect(childPid).toBeDefined();
        if (childPid !== undefined) {
            expect(isAlive(childPid)).toBe(false);
        }
        expect(temp).toBeDefined();
        if (temp !== undefined) {
            expect(existsSync(temp)).toBe(true);
        }
        expect(readFileSync(foreign, 'utf8')).toBe('foreign');
    });

    it('blocks child startup when the system volume is low or cannot be measured', async () => {
        for (const unavailable of [false, true]) {
            const root = fixture();
            const marker = join(root, 'spawned');
            const sampled: string[] = [];
            const result = await guarded(root, {
                args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
                diskReserveBytes: 100,
                diskSampler: (path) => {
                    sampled.push(path);
                    return unavailable ? undefined : 99;
                },
                // The released refusal is the subject. Real file censuses cannot converge while other
                // work keeps starting short-lived processes, and would retain the storage instead.
                storageHost: { fileState: () => 'dead' },
            });
            expect(result.reason).toBe(unavailable ? 'monitor' : 'pressure');
            expect(result.output).toMatch(unavailable ? /disk space could not be measured/ : /disk space below/);
            if (!unavailable) {
                expect(result.output).toContain('definite caches');
                expect(result.output).toContain('never anything a running process holds');
            }
            expect(result.refusedBeforeStart).toBe(unavailable ? undefined : true);
            expect(sampled).toEqual(['/']);
            expect(existsSync(marker)).toBe(false);
        }
    });

    it('keeps the lane-stopping failure when admission pressure leaves the guard storage held', async () => {
        const held: [string, 'alive' | 'unknown', ...string[]][] = [
            ['a live process still holds it', 'alive'],
            ['the census is unproved with a stable reason', 'unknown', 'storage-not-private-same-uid'],
        ];
        for (const [, verdict, ...reasons] of held) {
            const root = fixture();
            const marker = join(root, 'spawned');
            const result = await guarded(root, {
                args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
                diskReserveBytes: 100,
                diskSampler: () => 99,
                storageHost: {
                    fileState: (_tempDirectories, _ownedPids, report) => {
                        for (const reason of reasons) {
                            report(reason);
                        }
                        return verdict;
                    },
                },
            });
            expect(result.reason).toBe('pressure');
            expect(result.output).toMatch(/guard storage retained/);
            expect(result.refusedBeforeStart).toBeUndefined();
            expect(existsSync(marker)).toBe(false);
        }
    });

    it('admits a command when the system volume has room however full another volume is', async () => {
        const root = fixture();
        const sampled: string[] = [];
        const result = await guarded(root, {
            diskReserveBytes: 5 * 1024 ** 3,
            diskSampler: (path) => {
                sampled.push(path);
                return path === '/' ? 6 * 1024 ** 3 : 1024 ** 3;
            },
        });
        expect(result.code).toBe(0);
        expect(result.reason).toBeUndefined();
        expect(new Set(sampled)).toEqual(new Set(['/']));
    });

    it('does not mark disk pressure during the run as a refusal before start', async () => {
        const root = fixture();
        const marker = join(root, 'started');
        const result = await guarded(root, {
            args: [
                '-e',
                `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); setInterval(() => {}, 1000)`,
            ],
            hostSampleIntervalMs: 20,
            sampleIntervalMs: 20,
            diskSampler: () => (existsSync(marker) ? 0 : 1000),
        });
        expect(result.reason).toBe('pressure');
        expect(result.refusedBeforeStart).toBeUndefined();
    });

    it('preserves pre-spawn failure and releases admission when storage cleanup rejects', async () => {
        for (const setupFailure of [false, true]) {
            const root = fixture();
            const marker = join(root, 'spawned');
            const pending = guarded(root, {
                args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`],
                diskSampler: () => (setupFailure ? 1000 : 0),
                storageFactory: (input) => {
                    const storage = createGuardStorage(input);
                    return {
                        ...storage,
                        markSpawning: () => {
                            throw new Error('injected pre-spawn publication failure');
                        },
                        release: async () => {
                            throw new Error('injected cleanup rejection');
                        },
                    };
                },
            });
            if (setupFailure) {
                await expect(pending).rejects.toThrow(/injected pre-spawn publication failure; guard storage retained/);
            } else {
                const result = await pending;
                expect(result.reason).toBe('pressure');
                expect(result.output).toMatch(/disk space below.*guard storage retained/s);
            }
            expect(existsSync(marker)).toBe(false);
            expect(readdirSync(join(root, 'sourdaw-validation.reservations'))).toEqual([]);
        }
    });

    it('stops a real child on disk pressure, retaining its temp until the child has stopped', async () => {
        const root = fixture();
        const marker = join(root, 'started.json');
        let tempExistedWhileAlive = false;
        const result = await guarded(root, {
            args: [
                '-e',
                `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, tmp: require('node:os').tmpdir() })); setInterval(() => {}, 1000);`,
            ],
            hostSampleIntervalMs: 20,
            sampleIntervalMs: 20,
            diskSampler: () => {
                if (!existsSync(marker)) {
                    return 1000;
                }
                const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
                tempExistedWhileAlive = isAlive(started.pid) && existsSync(started.tmp);
                return 0;
            },
        });
        const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
        expect(result.reason).toBe('pressure');
        expect(result.output).toMatch(/disk space below/);
        expect(tempExistedWhileAlive).toBe(true);
        expect(isAlive(started.pid)).toBe(false);
        expect(existsSync(started.tmp)).toBe(false);
    });

    // Nominal timeout, escalation, tree waits and four file proofs can total 37s
    // (1 + 5 + 7 + 2 * 2 + 4 * 5). Leave setup headroom; these are not hard wall-clock bounds.
    it.each([
        { proof: 'native census', slowProof: false },
        { proof: 'controlled slow complete proof', slowProof: true },
    ])(
        'keeps storage through SIGTERM resistance and removes it only after forced descendant exit: $proof',
        async ({ slowProof }) => {
            const root = fixture();
            const marker = join(root, 'started.json');
            const terminated = join(root, 'term');
            const lastLiveSample = join(root, 'live');
            const proofDurations: number[] = [];
            let storageHost: Parameters<typeof runGuardedCommand>[0]['storageHost'];
            if (slowProof) {
                storageHost = {
                    // Simulate complete proofs nominally inside their five-second allowance.
                    // Scheduler delay is not a correctness failure.
                    // Process termination, tree checks and storage ownership remain real.
                    fileState: (): 'dead' => {
                        const started = process.hrtime.bigint();
                        const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
                        Atomics.wait(waitBuffer, 0, 0, 4600);
                        proofDurations.push(Number(process.hrtime.bigint() - started) / 1e6);
                        return 'dead';
                    },
                };
            }
            const descendantPath = join(root, 'descendant.cjs');
            const parentPath = join(root, 'parent.cjs');
            writeFileSync(
                descendantPath,
                `const fs = require('node:fs');
const [terminated, marker, lastLiveSample] = process.argv.slice(2);
const tmp = require('node:os').tmpdir();
process.on('SIGTERM', () => fs.writeFileSync(terminated, 'received'));
fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, tmp }));
setInterval(() => {
    fs.writeFileSync(lastLiveSample + '.candidate', String(fs.existsSync(tmp)));
    fs.renameSync(lastLiveSample + '.candidate', lastLiveSample);
}, 20);
`
            );
            writeFileSync(
                parentPath,
                `process.on('SIGTERM', () => {});
const [descendantPath, ...paths] = process.argv.slice(2);
require('node:child_process').spawn(process.execPath, [descendantPath, ...paths], { detached: true, stdio: 'ignore' });
setInterval(() => {}, 1000);
`
            );
            const result = await guarded(root, {
                args: [parentPath, descendantPath, terminated, marker, lastLiveSample],
                timeoutMs: 1000,
                sampleIntervalMs: 20,
                hostSampleIntervalMs: 20,
                storageHost,
            });
            const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
            expect(result.reason).toBe('timeout');
            expect(result.signal).toBe('SIGKILL');
            expect(readFileSync(terminated, 'utf8')).toBe('received');
            expect(readFileSync(lastLiveSample, 'utf8')).toBe('true');
            expect(isAlive(started.pid)).toBe(false);
            expect(existsSync(started.tmp)).toBe(false);
            expect(proofDurations).toHaveLength(slowProof ? 2 : 0);
            for (const duration of proofDurations) {
                expect(duration).toBeGreaterThanOrEqual(4600);
            }
            if (slowProof) {
                expect(result.durationMs).toBeGreaterThan(15_000);
            }
        },
        45_000
    );

    it('preserves a killed supervisors storage while descendants live and reclaims it on a later start', async () => {
        const root = fixture();
        const marker = join(root, 'started.json');
        const rootMarker = join(root, 'root.pid');
        const descendant = [
            'const [marker, readinessWriter] = process.argv.slice(1);',
            "require(readinessWriter).publishDescendantReady(marker, { pid: process.pid, tmp: require('node:os').tmpdir() });",
            'setInterval(() => {}, 1000);',
        ].join(' ');
        const child = [
            'const [descendant, marker, rootMarker, readinessWriter] = process.argv.slice(1);',
            "require('node:child_process').spawn(process.execPath, ['-e', descendant, marker, readinessWriter], { detached: true, stdio: 'ignore' });",
            'require(readinessWriter).publishRootPid(rootMarker, process.pid);',
            'setInterval(() => {}, 1000);',
        ].join(' ');
        const options = {
            command: process.execPath,
            args: ['-e', child, descendant, marker, rootMarker, guardReadinessMarkersPath],
            profile: 'focused',
            availableMemoryBytes: abundantMemoryBytes,
            maxRssBytes: 512 * 1024 ** 2,
            admissionRoot: root,
            storageRoot: join(root, 'storage'),
            diskReserveBytes: 1,
            sampleIntervalMs: 20,
            hostSampleIntervalMs: 20,
        };
        const supervisor = spawn(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `const { runGuardedCommand } = await import(${JSON.stringify(guardPath)}); await runGuardedCommand(${JSON.stringify(options)});`,
            ],
            { stdio: 'ignore' }
        );
        expect(supervisor.pid).toBeDefined();
        if (supervisor.pid !== undefined) {
            childPids.add(supervisor.pid);
        }
        await waitUntil(() => existsSync(marker) && existsSync(rootMarker));
        const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
        const rootPid = Number(readFileSync(rootMarker, 'utf8'));
        childPids.add(started.pid);
        childPids.add(rootPid);
        await waitUntil(() => readOwner(started.tmp).tracked.some((identity) => identity.pid === started.pid));
        if (supervisor.pid !== undefined) {
            await kill(supervisor.pid);
        }
        expect(existsSync(started.tmp)).toBe(true);
        expect((await guarded(root)).code).toBe(0);
        expect(existsSync(started.tmp)).toBe(true);
        await kill(rootPid);
        await kill(started.pid);
        await waitForStorageAbandonment([started.tmp]);
        const recovery = await guarded(root);
        expect(recovery.code, proofDiagnostic(recovery)).toBe(0);
        expect(existsSync(started.tmp), proofDiagnostic(recovery)).toBe(false);
    }, 30_000);

    it.each([
        { scenario: 'parent exit', program: 'single-line program' },
        { scenario: 'supervisor crash', program: 'single-line program' },
        { scenario: 'parent exit', program: 'multiline program' },
        { scenario: 'supervisor crash', program: 'multiline program' },
    ] as const)(
        'retains storage for a detached descendant that replaces its environment: $scenario ($program)',
        async ({ scenario, program }) => {
            const root = fixture();
            const marker = join(root, 'escaped.json');
            const rootMarker = join(root, 'root.pid');
            const resultPath = join(root, 'result.json');
            const trace = join(root, 'trace');
            const lifetime = join(root, 'lifetime');
            mkdirSync(trace);
            writeFileSync(lifetime, 'alive');
            const observationStartedAt = Date.now();
            const monotonicStartedAt = process.hrtime.bigint();
            // Every variable part reaches both programs by argv, never by program-text construction:
            // the descendant runs from its own file, so the spec builds no code from values.
            const descendantPath = join(root, 'descendant.cjs');
            writeFileSync(
                descendantPath,
                [
                    "const fs = require('node:fs');",
                    'const [marker, , markerWriter, trace, lifetime, traceWriter] = process.argv.slice(2);',
                    'const mark = (stage) => require(traceWriter).mark(trace, stage);',
                    'mark("descendant-entry");',
                    'if (!fs.existsSync(lifetime)) process.exit(0);',
                    'try { const renameWithTrace = require(traceWriter).renameWithTrace; require(markerWriter).publishJson(marker, { pid: process.pid, tmp: require("node:os").tmpdir() }, { ...fs, renameSync: (...args) => renameWithTrace(trace, fs, ...args) }); mark("marker-published"); } catch { mark("marker-error"); process.exit(1); }',
                    'setInterval(() => { if (!fs.existsSync(lifetime)) process.exit(0); }, 1000);',
                ].join(program === 'multiline program' ? '\n' : ' ')
            );
            // The descendant must be born only after the guard's synchronous startup settles: its
            // identity publication and first process-table sample each spawn `ps`, and on a loaded
            // hosted runner those stalls reached ~400 ms, landing a sample inside a shorter delay's
            // window between the descendant's birth and the parent's exit — the sample then closed
            // the hidden user into the tracked tree and the guard's normal-exit cleanup killed it.
            // The two-second birth also clears the 2 000 ms host-publication gate; the
            // `sampleIntervalMs` override below removes every later sample tick, so no census can
            // run while the descendant lives under a still-alive parent.
            const parent = [
                "const fs = require('node:fs');",
                'const [descendantPath, marker, rootMarker, programExtra, exitWhenMarker, markerWriter, trace, lifetime, traceWriter] = process.argv.slice(1);',
                'const mark = (stage) => require(traceWriter).mark(trace, stage);',
                'mark("parent-entry");',
                'if (!fs.existsSync(lifetime)) process.exit(0);',
                'fs.writeFileSync(rootMarker, String(process.pid));',
                'const spawn = require("node:child_process").spawn;',
                'setTimeout(() => {',
                'require(traceWriter).markMonotonic(trace, "parent-timer-entry");',
                'if (!fs.existsSync(lifetime)) return;',
                'try {',
                'const child = require(traceWriter).launchWithTrace(trace, () => spawn(process.execPath, [descendantPath, marker, programExtra, markerWriter, trace, lifetime, traceWriter],',
                '{ detached: true, stdio: "ignore", env: { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP, PATH: process.env.PATH } }));',
                'child.on("spawn", () => mark("descendant-spawned"));',
                'child.on("error", () => mark("descendant-spawn-error"));',
                'child.unref();',
                '} catch { mark("descendant-spawn-error"); }',
                '}, 2_000);',
                'const timer = setInterval(() => { if (!fs.existsSync(lifetime) || (fs.existsSync(marker) && exitWhenMarker === "true")) { clearInterval(timer); process.exit(0); } }, 5);',
            ].join(' ');
            // The multiline variant rides a newline-containing argument on the descendant's command
            // line, so the census still samples a multiline command row in that variant.
            const programExtra =
                program === 'multiline program' ? 'depth\nrecorded\nunder\nrange' : 'depth recorded under range';
            const options = {
                command: process.execPath,
                args: [
                    '-e',
                    parent,
                    descendantPath,
                    marker,
                    rootMarker,
                    programExtra,
                    String(scenario === 'parent exit'),
                    atomicJsonMarkerPath,
                    trace,
                    lifetime,
                    fixtureTracePath,
                ],
                profile: 'focused',
                availableMemoryBytes: abundantMemoryBytes,
                maxRssBytes: 512 * 1024 ** 2,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                diskReserveBytes: 1,
                sampleIntervalMs: 60_000,
            };
            const supervisor = spawn(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    [
                        'const [trace, traceWriter, guardPath, resultPath] = process.argv.slice(1);',
                        "const { createRequire } = await import('node:module');",
                        'const mark = (stage) => createRequire(import.meta.url)(traceWriter).mark(trace, stage);',
                        "mark('supervisor-entry');",
                        'try {',
                        "const { writeFileSync } = await import('node:fs');",
                        'const { runGuardedCommand } = await import(guardPath);',
                        "mark('guard-imported');",
                        `const result = await runGuardedCommand(${JSON.stringify(options)});`,
                        "mark('guard-result-' + (result.reason ?? 'completed'));",
                        'writeFileSync(resultPath, JSON.stringify(result));',
                        "} catch { mark('supervisor-error'); process.exitCode = 1; }",
                    ].join(' '),
                    trace,
                    fixtureTracePath,
                    guardPath,
                    resultPath,
                ],
                { stdio: 'ignore' }
            );
            supervisor.on('spawn', () => markFixtureTrace(trace, 'supervisor-spawned'));
            supervisor.on('error', () => markFixtureTrace(trace, 'supervisor-spawn-error'));
            const supervisorPid = supervisor.pid;
            if (supervisorPid === undefined) {
                rmSync(lifetime, { force: true });
                console.log(
                    JSON.stringify({ fixtureReadiness: { scenario, program, outcome: 'supervisor-spawn-failed' } })
                );
                throw new Error('storage fixture supervisor did not start');
            }
            expect(supervisorPid).toBeDefined();
            childPids.add(supervisorPid);
            const stages = [
                'supervisor-spawned',
                'supervisor-spawn-error',
                'supervisor-entry',
                'guard-imported',
                'guard-result-completed',
                'guard-result-leak',
                'guard-result-memory',
                'guard-result-monitor',
                'guard-result-pressure',
                'guard-result-signal',
                'guard-result-timeout',
                'supervisor-error',
                'parent-entry',
                'descendant-spawned',
                'descendant-spawn-error',
                'descendant-entry',
                'marker-published',
                'marker-error',
                'trace-write-error',
            ];
            const readinessTimeoutMs = 10_000;
            let waitStartedAt = observationStartedAt;
            let lastPollAt = observationStartedAt;
            let observationEndedAt = observationStartedAt;
            let lastMarkerPresent = false;
            let lookup: { start: bigint; end: bigint; present: boolean } | undefined;
            let previousLookup: typeof lookup;
            let deadlineRead: { start: bigint; end: bigint; expired: boolean } | undefined;
            let outcome = 'ready';
            let emittedReceipt: unknown;
            try {
                await waitUntil(
                    () => {
                        previousLookup = lookup;
                        const start = process.hrtime.bigint();
                        lastMarkerPresent = existsSync(marker);
                        const end = process.hrtime.bigint();
                        lookup = { start, end, present: lastMarkerPresent };
                        lastPollAt = Date.now();
                        return lastMarkerPresent;
                    },
                    readinessTimeoutMs,
                    (startedAt) => {
                        waitStartedAt = startedAt;
                    },
                    (start, end, expired) => {
                        deadlineRead = { start, end, expired };
                    }
                );
                observationEndedAt = Date.now();
            } catch (error) {
                observationEndedAt = Date.now();
                outcome = 'timeout';
                rmSync(lifetime, { force: true });
                throw new Error('detached fixture readiness timed out', { cause: error });
            } finally {
                const traceReadErrors: string[] = [];
                const observations = stages.flatMap((stage) => {
                    const path = join(trace, stage);
                    try {
                        const timestamp = Number(readFileSync(path, 'utf8'));
                        if (Number.isSafeInteger(timestamp)) {
                            return [{ stage, elapsedMs: timestamp - observationStartedAt }];
                        }
                        traceReadErrors.push(stage);
                        return [];
                    } catch (error) {
                        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
                            traceReadErrors.push(stage);
                        }
                        return [];
                    }
                });
                const relativeNs = (value: unknown): string => {
                    if (typeof value !== 'string' || !/^[0-9]{1,24}$/.test(value)) {
                        return 'unknown';
                    }
                    const elapsed = BigInt(value) - monotonicStartedAt;
                    return elapsed >= 0n && elapsed <= 60_000_000_000n ? String(elapsed) : 'unknown';
                };
                const relativeSpan = (span: { start: bigint; end: bigint } | undefined) => {
                    if (span === undefined) {
                        return 'unknown';
                    }
                    const start = relativeNs(String(span.start));
                    const end = relativeNs(String(span.end));
                    if (start === 'unknown' || end === 'unknown' || span.start > span.end) {
                        return 'unknown';
                    }
                    return { start, end };
                };
                const output = JSON.stringify({
                    fixtureReadiness: {
                        scenario,
                        program,
                        outcome,
                        deadlineMs: readinessTimeoutMs,
                        lookup: { span: relativeSpan(lookup), present: lookup?.present ?? 'unknown' },
                        previousLookup: {
                            span: relativeSpan(previousLookup),
                            present: previousLookup?.present ?? 'unknown',
                        },
                        deadlineRead: {
                            span: relativeSpan(deadlineRead),
                            expired: deadlineRead?.expired ?? 'unknown',
                        },
                        monotonicNs: collectMonotonic(trace, monotonicStartedAt),
                        waitStartedMs: waitStartedAt - observationStartedAt,
                        lastPollMs: lastPollAt - observationStartedAt,
                        observationEndedMs: observationEndedAt - observationStartedAt,
                        lastMarkerPresent,
                        observations,
                        traceReadErrors,
                    },
                });
                const log = vi.spyOn(console, 'log');
                try {
                    console.log(output);
                    emittedReceipt = log.mock.calls[0]?.[0];
                } finally {
                    log.mockRestore();
                }
            }
            const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
            const rootPid = Number(readFileSync(rootMarker, 'utf8'));
            const originalToken = readOwner(started.tmp).token;
            childPids.add(started.pid);
            childPids.add(rootPid);
            const startedAt = execFileSync('ps', ['-p', String(started.pid), '-o', 'lstart='], {
                encoding: 'utf8',
            }).trim();
            expect(startedAt).not.toBe('');
            if (scenario === 'supervisor crash') {
                expect(readOwner(started.tmp).tracked.some((identity) => identity.pid === started.pid)).toBe(false);
                await kill(supervisorPid);
                await kill(rootPid);
            } else {
                await waitUntil(() => existsSync(resultPath) && !isAlive(supervisorPid));
            }
            const alive = isAlive(started.pid);
            const tempExists = existsSync(started.tmp);
            console.log(JSON.stringify({ scenario, program, pid: started.pid, startedAt, alive, tempExists }));
            expect(alive && !tempExists).toBe(false);
            const prior: PriorMarkedGuard[] = [{ tempDirectory: started.tmp, token: originalToken }];
            if (alive) {
                if (scenario === 'parent exit') {
                    expect(JSON.parse(readFileSync(resultPath, 'utf8')).reason).toBe('leak');
                }
                const interim = await runMarkedGuard(root, 'provedFileState');
                expectMarkedRecovery(root, prior, interim, true);
                prior.push({
                    tempDirectory: interim.tempDirectory,
                    token: interim.token,
                    supervisorPid: interim.supervisorPid,
                });
                expect(isAlive(started.pid)).toBe(true);
                expect(existsSync(started.tmp)).toBe(true);
                await kill(started.pid);
            }
            const recovery = await runMarkedGuard(root, 'provedFileState');
            expect(isAlive(started.pid)).toBe(false);
            expectMarkedRecovery(root, prior, recovery);
            {
                const receipt = JSON.parse(String(emittedReceipt));
                expect(receipt).toMatchObject({
                    fixtureReadiness: {
                        deadlineMs: 10_000,
                        lookup: { span: expect.anything(), present: true },
                        previousLookup: { span: expect.anything(), present: expect.anything() },
                        deadlineRead: { span: expect.anything(), expired: expect.anything() },
                        monotonicNs: {
                            parentTimerEntry: expect.any(String),
                            parentLaunchIntent: expect.any(String),
                            parentLaunch: expect.anything(),
                            markerRenameIntent: expect.any(String),
                            markerRename: expect.anything(),
                            traceWriteError: expect.any(Boolean),
                        },
                    },
                });
                const { lookup, previousLookup, deadlineRead } = receipt.fixtureReadiness;
                const validSpan = (span: unknown): boolean => {
                    if (span === 'unknown') {
                        return true;
                    }
                    if (typeof span !== 'object' || span === null || !('start' in span) || !('end' in span)) {
                        return false;
                    }
                    if (
                        Object.keys(span).length !== 2 ||
                        typeof span.start !== 'string' ||
                        typeof span.end !== 'string'
                    ) {
                        return false;
                    }
                    if (!/^\d+$/.test(span.start) || !/^\d+$/.test(span.end)) {
                        return false;
                    }
                    return BigInt(span.start) <= BigInt(span.end) && BigInt(span.end) <= 60_000_000_000n;
                };
                expect([lookup.span, previousLookup.span, deadlineRead.span].every(validSpan)).toBe(true);
                expect([true, false, 'unknown']).toContain(previousLookup.present);
                expect([true, false, 'unknown']).toContain(deadlineRead.expired);
            }
        },
        15_000
    );

    // Every step waits on its own completion barrier: the hidden user's marker, the supervisor's
    // exit, a heartbeat, a dead census, a recovery's exit. Under host load each step takes several
    // times its idle cost, so the bounds only end a step that never completes.
    const HIDDEN_USER_STEP_TIMEOUT_MS = 30_000;
    const HIDDEN_USER_CASE_TIMEOUT_MS = 180_000;

    it.each([
        { consumer: 'cwd', scenario: 'parent exit' },
        { consumer: 'open file', scenario: 'parent exit' },
        { consumer: 'cwd', scenario: 'supervisor crash' },
        { consumer: 'open file', scenario: 'supervisor crash' },
        { consumer: 'cwd', scenario: 'moved claim' },
        { consumer: 'open file', scenario: 'moved claim' },
    ] as const)(
        'retains hidden temp users: $consumer after $scenario',
        async ({ consumer, scenario }) => {
            const root = fixture();
            const marker = join(root, 'hidden.json');
            const heartbeat = join(root, 'heartbeat');
            const rootMarker = join(root, 'root.pid');
            const resultPath = join(root, 'result.json');
            const descendantPath = join(root, 'hidden-user.cjs');
            // Every variable part reaches both programs by argv, never by program-text construction:
            // the descendant runs from its own file, so the spec builds no code from values.
            writeFileSync(
                descendantPath,
                [
                    "const fs = require('node:fs');",
                    'const [marker, heartbeat, holdsFile, markerWriter] = process.argv.slice(2);',
                    'const tmp = process.cwd();',
                    "const fd = fs.openSync('held', 'w');",
                    'if (holdsFile === "open file") process.chdir("/");',
                    'else fs.closeSync(fd);',
                    'require(markerWriter).publishJson(marker, { pid: process.pid, tmp });',
                    'let n = 0;',
                    'setInterval(() => {',
                    '  if (holdsFile === "open file") fs.writeSync(fd, "x");',
                    "  else fs.writeFileSync('held', String(n));",
                    '  fs.writeFileSync(heartbeat, String(++n));',
                    '}, 50);',
                ].join('\n')
            );
            // Same reason as the descendant-spawn delay above: the hidden user may only be born
            // after the guard's synchronous startup and its first process-table sample settle, so
            // no sample can close it into the tracked tree and have the exit cleanup kill it; the
            // 60-second `sampleIntervalMs` override below removes every later sample tick outright.
            const parent = [
                "const fs = require('node:fs');",
                'const [descendantPath, marker, heartbeat, rootMarker, holdsFile, exitWhenMarker, markerWriter] = process.argv.slice(1);',
                'fs.writeFileSync(rootMarker, String(process.pid));',
                'setTimeout(() => { const child = require("node:child_process").spawn(process.execPath, [descendantPath, marker, heartbeat, holdsFile, markerWriter], { detached: true, stdio: "ignore", cwd: process.env.TMPDIR, env: { PATH: process.env.PATH } }); child.unref(); }, 2_000);',
                'setInterval(() => { if (fs.existsSync(marker) && exitWhenMarker === "true") process.exit(0); }, 5);',
            ].join(' ');
            const options = {
                command: process.execPath,
                args: [
                    '-e',
                    parent,
                    descendantPath,
                    marker,
                    heartbeat,
                    rootMarker,
                    consumer,
                    String(scenario === 'parent exit'),
                    atomicJsonMarkerPath,
                ],
                profile: 'focused',
                // The guard samples the tree at spawn and then per interval; a sample taken while the
                // descendant is still the parent's child tracks it, and normal exit then kills it.
                // One spawn-time sample, before the descendant exists, keeps it a hidden user.
                sampleIntervalMs: 60_000,
                availableMemoryBytes: abundantMemoryBytes,
                maxRssBytes: 512 * 1024 ** 2,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                diskReserveBytes: 1,
            };
            const supervisor = spawn(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `const {writeFileSync}=await import('node:fs');const {runGuardedCommand}=await import(${JSON.stringify(guardPath)});const result=await runGuardedCommand(${JSON.stringify(options)});writeFileSync(${JSON.stringify(resultPath)},JSON.stringify(result));`,
                ],
                { stdio: 'ignore' }
            );
            const supervisorPid = supervisor.pid;
            if (supervisorPid === undefined) {
                throw new Error('hidden temp supervisor did not start');
            }
            childPids.add(supervisorPid);
            await waitUntil(() => existsSync(marker), HIDDEN_USER_STEP_TIMEOUT_MS);
            const started: { pid: number; tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
            childPids.add(started.pid);
            const rootPid = Number(readFileSync(rootMarker, 'utf8'));
            childPids.add(rootPid);
            const owner = scenario === 'parent exit' ? undefined : readOwner(started.tmp);
            if (scenario === 'parent exit') {
                await waitUntil(() => existsSync(resultPath) && !isAlive(supervisorPid), HIDDEN_USER_STEP_TIMEOUT_MS);
            } else {
                await kill(supervisorPid);
                await kill(rootPid);
            }
            let currentTemp = started.tmp;
            if (scenario === 'moved claim') {
                if (owner === undefined) {
                    throw new Error('missing owned claim fixture');
                }
                let checks = 0;
                expect(
                    reclaimGuardStorage({
                        root: join(root, 'storage'),
                        owner,
                        reclaimer: fakeReclaimer,
                        canRemove: () => checks++ === 0,
                    })
                ).toBe(false);
                const payloads = claimPayloads(join(root, 'storage'));
                expect(payloads).toHaveLength(1);
                currentTemp = join(payloads[0] ?? '', 'tmp');
            }
            await waitUntil(
                () => existsSync(heartbeat) && Number(readFileSync(heartbeat, 'utf8')) >= 2,
                HIDDEN_USER_STEP_TIMEOUT_MS
            );
            expect(isAlive(started.pid)).toBe(true);
            const tick = Number(readFileSync(heartbeat, 'utf8'));
            console.log(
                JSON.stringify({
                    consumer,
                    scenario,
                    pid: started.pid,
                    alive: isAlive(started.pid),
                    tempExists: existsSync(currentTemp),
                    tick,
                })
            );
            expect(existsSync(currentTemp)).toBe(true);
            expect((await guarded(root)).code).toBe(0);
            expect(isAlive(started.pid)).toBe(true);
            expect(existsSync(currentTemp)).toBe(true);
            await waitUntil(() => Number(readFileSync(heartbeat, 'utf8')) > tick, HIDDEN_USER_STEP_TIMEOUT_MS);
            await kill(started.pid);
            await waitForStorageAbandonment([started.tmp, currentTemp]);
            await expectRecoveryReclaims(root, [started.tmp, currentTemp], basename(dirname(started.tmp)));
        },
        HIDDEN_USER_CASE_TIMEOUT_MS
    );

    function emptyProcessCensusFixture(holdPreparedRecord: boolean) {
        const root = fixture();
        const marker = join(root, 'empty.json');
        const resultPath = join(root, 'result.json');
        const rootMarker = join(root, 'root.pid');
        const childMarker = join(root, 'child.pid');
        const admitted = join(root, 'admission.json');
        const prepared = join(root, 'admission.pending');
        const preparationReady = join(root, 'preparation-ready');
        const publishPrepared = join(root, 'publish-prepared');
        const samplesPath = join(root, 'samples.jsonl');
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const fakePs = join(bin, 'ps');
        writeFileSync(join(bin, 'package.json'), '{}\n');
        writeFileSync(
            fakePs,
            `#!${process.execPath}
const fs=require('node:fs');const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2),marker=${JSON.stringify(marker)},rootMarker=${JSON.stringify(rootMarker)},childMarker=${JSON.stringify(childMarker)};
if(!args.includes('pid=,ppid=,pgid=,rss=,lstart=,command=')){
 process.stdout.write(execFileSync('/bin/ps',args,{encoding:'utf8',maxBuffer:16*1024*1024}));
}else if(fs.existsSync(marker)){
 fs.appendFileSync(${JSON.stringify(samplesPath)},JSON.stringify({empty:true})+'\\n');
}else{
 const output=execFileSync('/bin/ps',args,{encoding:'utf8',maxBuffer:16*1024*1024});
 const rootPid=fs.existsSync(rootMarker)?Number(fs.readFileSync(rootMarker,'utf8')):undefined;
 const rows=output.trimEnd().split('\\n').map(line=>{
  const match=/^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+/.exec(line);
  if(!match)throw new Error('unusable controlled monitor row');
  return {line,pid:Number(match[1]),parentPid:Number(match[2]),group:Number(match[3])};
 });
 const descendants=new Set();let changed=true;
 while(changed){changed=false;for(const row of rows){if(row.pid!==rootPid&&(row.parentPid===rootPid||descendants.has(row.parentPid))&&!descendants.has(row.pid)){descendants.add(row.pid);changed=true}}}
 const visible=rows.filter(row=>!descendants.has(row.pid));
 const pids=visible.map(row=>row.pid);
 const childPid=fs.existsSync(childMarker)?Number(fs.readFileSync(childMarker,'utf8')):undefined;
 const rootRow=rows.find(row=>row.pid===rootPid);
 const sample={empty:false,rootPid,supervisorPid:process.ppid,rootPresent:pids.includes(rootPid),supervisorPresent:pids.includes(process.ppid),admittedDescendants:visible.filter(row=>descendants.has(row.pid)).map(row=>row.pid),childPid,childPresent:pids.includes(childPid),rootGroup:rootRow?.group};
 fs.appendFileSync(${JSON.stringify(samplesPath)},JSON.stringify(sample)+'\\n');
 const catalog=visible.map(row=>row.line).join('\\n')+'\\n';
 if(childPid!==undefined&&descendants.has(childPid)&&sample.rootPresent&&sample.supervisorPresent&&!fs.existsSync(${JSON.stringify(admitted)})){
  const record=JSON.stringify({childPid,rootPid,rootGroup:rootRow.group});
  if(${holdPreparedRecord}){
   fs.writeFileSync(${JSON.stringify(prepared)},'');
   fs.writeFileSync(${JSON.stringify(preparationReady)},'prepared');
   let published=false;
   const watch=fs.watch(${JSON.stringify(root)},()=>publish());
   function publish(){
    if(published||!fs.existsSync(${JSON.stringify(publishPrepared)}))return;
    published=true;watch.close();
    fs.writeFileSync(${JSON.stringify(prepared)},record);fs.renameSync(${JSON.stringify(prepared)},${JSON.stringify(admitted)});
    process.stdout.write(catalog);
   }
   publish();
  }else{fs.writeFileSync(${JSON.stringify(prepared)},record);fs.renameSync(${JSON.stringify(prepared)},${JSON.stringify(admitted)});process.stdout.write(catalog)}
 }else process.stdout.write(catalog);
}
`
        );
        chmodSync(fakePs, 0o700);
        return {
            root,
            marker,
            resultPath,
            rootMarker,
            childMarker,
            admitted,
            prepared,
            preparationReady,
            publishPrepared,
            samplesPath,
            bin,
            fakePs,
        };
    }

    function syntheticProcessCatalog(
        input: ReturnType<typeof emptyProcessCensusFixture>,
        catalog: string,
        args: string[]
    ) {
        const producer = join(input.root, 'catalog.cjs');
        const preload = join(input.root, 'catalog-transport.cjs');
        writeFileSync(producer, `process.stdout.write(${JSON.stringify(catalog)});\n`);
        writeFileSync(
            preload,
            `const cp=require('node:child_process');const execute=cp.execFileSync;
cp.execFileSync=(file,args,options)=>{
 if(file!=='/bin/ps')throw new Error('Unexpected fixture transport');
 return execute(process.execPath,[${JSON.stringify(producer)}],options);
};\n`
        );
        return spawnSync(process.execPath, ['--require', preload, input.fakePs, ...args], {
            encoding: 'utf8',
            timeout: 5_000,
            maxBuffer: 20 * 1024 * 1024,
        });
    }

    it.each(['catalog', 'forwarded'])(
        'forwards a valid process catalog above one MiB through the %s fixture route',
        (route) => {
            const input = emptyProcessCensusFixture(false);
            const catalog = `${process.pid} 1 ${process.pid} 1 Thu Dec 17 23:34:00 2026 ${'synthetic-opaque-command '.repeat(50_000)}end\n`;
            expect(Buffer.byteLength(catalog)).toBeGreaterThan(1024 * 1024);
            const args =
                route === 'catalog' ? ['-axo', 'pid=,ppid=,pgid=,rss=,lstart=,command='] : ['-p', String(process.pid)];
            const result = syntheticProcessCatalog(input, catalog, args);
            expect(result.error).toBeUndefined();
            expect(result.status, result.stderr.slice(0, 512)).toBe(0);
            expect(Buffer.byteLength(result.stdout)).toBe(Buffer.byteLength(catalog));
            expect(Buffer.from(result.stdout).equals(Buffer.from(catalog))).toBe(true);
            expect(result.stderr).toBe('');
        }
    );

    it.each(['catalog', 'forwarded'])(
        'refuses an over-ceiling process catalog without forwarding partial %s output',
        (route) => {
            const input = emptyProcessCensusFixture(false);
            const catalog = `${process.pid} 1 ${process.pid} 1 Thu Dec 17 23:34:00 2026 ${'x'.repeat(16 * 1024 * 1024 + 65_536)}\n`;
            const args =
                route === 'catalog' ? ['-axo', 'pid=,ppid=,pgid=,rss=,lstart=,command='] : ['-p', String(process.pid)];
            const result = syntheticProcessCatalog(input, catalog, args);
            expect(result.error).toBeUndefined();
            expect(result.status).not.toBe(0);
            expect(result.stdout).toBe('');
            expect(result.stderr).toContain('ENOBUFS');
        }
    );

    it('refuses opaque process catalog output before publishing a readiness record', () => {
        const input = emptyProcessCensusFixture(false);
        const result = syntheticProcessCatalog(input, 'not a process catalog\n', [
            '-axo',
            'pid=,ppid=,pgid=,rss=,lstart=,command=',
        ]);
        expect(result.error).toBeUndefined();
        expect(result.status).not.toBe(0);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('unusable controlled monitor row');
        expect(existsSync(input.admitted)).toBe(false);
        expect(existsSync(input.preparationReady)).toBe(false);
    });

    async function verifyEmptyProcessCensusAdmission(holdPreparedRecord: boolean): Promise<void> {
        const {
            root,
            marker,
            resultPath,
            rootMarker,
            childMarker,
            admitted,
            prepared,
            preparationReady,
            publishPrepared,
            samplesPath,
            bin,
        } = emptyProcessCensusFixture(holdPreparedRecord);
        const descendant = `
const fs=require('node:fs');const {execFileSync}=require('node:child_process');const {publishJson}=require(${JSON.stringify(atomicJsonMarkerPath)});
fs.writeFileSync(${JSON.stringify(childMarker)},String(process.pid));
const watch=fs.watch(${JSON.stringify(root)},()=>ready());
function ready(){
 if(!fs.existsSync(${JSON.stringify(admitted)}))return;
 const admission=JSON.parse(fs.readFileSync(${JSON.stringify(admitted)},'utf8'));
 if(admission.childPid!==process.pid)return;
 watch.close();
 publishJson(${JSON.stringify(marker)},{pid:process.pid,tmp:require('node:os').tmpdir(),group:Number(execFileSync('/bin/ps',['-p',String(process.pid),'-o','pgid='],{encoding:'utf8'})),sessionPresent:process.env.SOURDAW_PROCESS_SESSION!==undefined});
 setInterval(()=>{},1000);
}
ready();
`;
        const parent = `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(rootMarker)},String(process.pid));const child=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore',env:{TMPDIR:process.env.TMPDIR,TMP:process.env.TMP,TEMP:process.env.TEMP,PATH:process.env.PATH}});child.unref();setInterval(()=>{},1000);`;
        const options = {
            command: process.execPath,
            args: ['-e', parent],
            profile: 'focused',
            availableMemoryBytes: abundantMemoryBytes,
            maxRssBytes: 512 * 1024 ** 2,
            admissionRoot: root,
            storageRoot: join(root, 'storage'),
            diskReserveBytes: 1,
        };
        const supervisor = spawn(
            process.execPath,
            [
                '--input-type=module',
                '-e',
                `const {createRequire}=await import('node:module');const {publishJson}=createRequire(import.meta.url)(${JSON.stringify(atomicJsonMarkerPath)});const {runGuardedCommand}=await import(${JSON.stringify(guardPath)});const result=await runGuardedCommand(${JSON.stringify(options)});publishJson(${JSON.stringify(resultPath)},result);`,
            ],
            { stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }
        );
        if (supervisor.pid === undefined) {
            throw new Error('empty census supervisor did not start');
        }
        childPids.add(supervisor.pid);
        if (holdPreparedRecord) {
            await waitUntil(() => existsSync(preparationReady));
            const childPid = Number(readFileSync(childMarker, 'utf8'));
            const rootPid = Number(readFileSync(rootMarker, 'utf8'));
            childPids.add(childPid);
            childPids.add(rootPid);
            try {
                expect(readFileSync(prepared, 'utf8')).toBe('');
                expect(existsSync(admitted)).toBe(false);
                expect(existsSync(marker)).toBe(false);
                expect(isAlive(childPid)).toBe(true);
            } finally {
                writeFileSync(publishPrepared, 'publish');
            }
        }
        await waitUntil(() => existsSync(marker));
        const started: { pid: number; tmp: string; group: number; sessionPresent: boolean } = JSON.parse(
            readFileSync(marker, 'utf8')
        );
        childPids.add(started.pid);
        const admission: { childPid: number; rootPid: number; rootGroup: number } = JSON.parse(
            readFileSync(admitted, 'utf8')
        );
        childPids.add(admission.rootPid);
        const originalToken = readOwner(started.tmp).token;
        const ownerTrackedAtChildReady = readOwner(started.tmp).tracked.map((identity) => identity.pid);
        // Unknown-tree monitor cleanup includes the guard's 7s wait and two 2s cleanup waits.
        await waitUntil(() => existsSync(resultPath), 15_000);
        const result = JSON.parse(readFileSync(resultPath, 'utf8'));
        console.log(
            JSON.stringify({
                reason: result.reason,
                code: result.code,
                alive: isAlive(started.pid),
                tempExists: existsSync(started.tmp),
                admission,
                ownerTrackedAtChildReady,
                ownerTrackedAtGuardReturn: readOwner(started.tmp).tracked.map((identity) => identity.pid),
                sessionPresent: started.sessionPresent,
                childGroup: started.group,
            })
        );
        expect(isAlive(started.pid)).toBe(true);
        expect(existsSync(started.tmp)).toBe(true);
        const samples: {
            empty: boolean;
            childPresent?: boolean;
            rootPid?: number;
            rootPresent?: boolean;
            supervisorPresent?: boolean;
            admittedDescendants?: number[];
        }[] = readFileSync(samplesPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
        const usable = samples.filter((sample) => !sample.empty);
        expect(usable.length).toBeGreaterThan(0);
        expect(usable.every((sample) => sample.supervisorPresent)).toBe(true);
        expect(usable.filter((sample) => sample.rootPid !== undefined).every((sample) => sample.rootPresent)).toBe(
            true
        );
        expect(usable.some((sample) => sample.rootPid === admission.rootPid && sample.rootPresent)).toBe(true);
        expect(
            usable.every((sample) => sample.childPresent === false && sample.admittedDescendants?.length === 0)
        ).toBe(true);
        expect(samples.filter((sample) => sample.empty).length).toBeGreaterThanOrEqual(3);
        expect(ownerTrackedAtChildReady).not.toContain(started.pid);
        expect(readOwner(started.tmp).tracked.map((identity) => identity.pid)).not.toContain(started.pid);
        expect(started.sessionPresent).toBe(false);
        expect(started.group).not.toBe(admission.rootGroup);

        expect(result.reason).toBe('monitor');
        expect(result.code).not.toBe(0);
        await kill(started.pid);
        await waitUntil(() => supervisor.exitCode !== null || supervisor.signalCode !== null);
        await kill(admission.rootPid);
        expect(isAlive(supervisor.pid)).toBe(false);
        expect(isAlive(admission.rootPid)).toBe(false);
        await waitForStorageAbandonment([started.tmp]);
        const recovery = await runMarkedGuard(root);
        expectMarkedRecovery(root, [{ tempDirectory: started.tmp, token: originalToken }], recovery);
    }

    // Beyond the monitor cleanup waits, the recovering guard's file proofs can each spend their
    // whole five-second deadline retaking catalogs on a busy host.
    it('treats an exit-zero empty process census as unavailable monitoring evidence and retains live storage', async () => {
        await verifyEmptyProcessCensusAdmission(false);
    }, 30_000);

    it('keeps admission readiness pending until its complete record is published', async () => {
        await verifyEmptyProcessCensusAdmission(true);
    }, 30_000);

    const retainedNotice = 'guard storage retained: process-tree exit or storage ownership could not be proved';
    it.each([
        {
            scenario: 'a later release proof supersedes an unavailable one',
            earlier: 'retained',
            own: 'first unavailable',
        },
        { scenario: 'every release proof stays unavailable', earlier: 'retained', own: 'unavailable' },
        { scenario: 'startup recovery retains an earlier run', earlier: 'unavailable', own: 'released' },
        {
            scenario: 'startup recovery evidence precedes this runs retained storage',
            earlier: 'unavailable',
            own: 'unavailable',
        },
    ] as const)(
        'keeps storage proof evidence out of the child output unless it explains retention: $scenario',
        async ({ earlier: earlierProof, own }) => {
            const root = fixture();
            // The guard returns its output tail trimmed.
            const childOutput = JSON.stringify({ child: 'output' });
            const earlier = createGuardStorage({
                root: join(root, 'storage'),
                token: randomUUID(),
                owner: fakeOwner,
                ports: deadPorts,
            });
            const earlierToken = basename(dirname(earlier.tempDirectory));
            const states: string[] = [];
            let releases = 0;
            // The guard's own census reports why each proof is unavailable: shared earlier
            // storage is outside the automatic proof, and an unsearchable run directory hides
            // this run's storage metadata, so the two reasons stay distinguishable.
            const unavailableProof = (
                lock: { path: string; mode: number },
                sessionState: StorageRecoveryPorts['sessionState'],
                ...args: Parameters<StorageRecoveryPorts['sessionState']>
            ) => {
                chmodSync(lock.path, lock.mode);
                try {
                    const state = sessionState(...args);
                    states.push(state);
                    return state;
                } finally {
                    chmodSync(lock.path, 0o700);
                }
            };
            const result = await guarded(root, {
                args: ['-e', `process.stdout.write(${JSON.stringify(`${childOutput}\n`)})`],
                storageFactory: (input) =>
                    createGuardStorage({
                        ...input,
                        ports: {
                            identityState: input.ports.identityState,
                            sessionState: (owner, original, current) => {
                                if (owner.token !== earlierToken) {
                                    return input.ports.sessionState(owner, original, current);
                                }
                                if (earlierProof === 'retained') {
                                    return 'alive';
                                }
                                return unavailableProof(
                                    { path: original, mode: 0o755 },
                                    input.ports.sessionState,
                                    owner,
                                    original,
                                    current
                                );
                            },
                            localReleaseAllowed: (owner, original, current) => {
                                releases += 1;
                                if (own === 'released' || (own === 'first unavailable' && releases > 1)) {
                                    return true;
                                }
                                let lock = { path: original, mode: 0o755 };
                                if (earlierProof === 'unavailable') {
                                    lock = { path: dirname(original), mode: 0o600 };
                                }
                                return (
                                    unavailableProof(lock, input.ports.sessionState, owner, original, current) ===
                                    'dead'
                                );
                            },
                        },
                    }),
            });
            expect(states.length).toBeGreaterThan(0);
            expect(states.every((state) => state === 'unknown')).toBe(true);
            expect(existsSync(earlier.tempDirectory)).toBe(true);
            if (own === 'unavailable') {
                const evidence =
                    earlierProof === 'unavailable' ? 'storage-metadata-unavailable' : 'storage-not-private-same-uid';
                expect(result.reason).toBe('leak');
                expect(result.output).toBe(
                    `${childOutput}\n\nguard storage file-use proof unavailable: ${evidence}\n\n${retainedNotice}\nguard storage final census: unknown ${evidence}`
                );
                return;
            }
            expect(releases).toBeGreaterThan(own === 'first unavailable' ? 1 : 0);
            expect(result.reason, proofDiagnostic(result)).toBeUndefined();
            expect(result.output).toBe(childOutput);
            expect(JSON.parse(result.output)).toEqual({ child: 'output' });
        },
        15_000
    );

    it('gives a nested guard its own temp and reserve without cleaning the live parents temp', async () => {
        const root = fixture();
        const nestedOptions = {
            command: process.execPath,
            args: ['-e', "console.log(require('node:os').tmpdir())"],
            profile: 'focused',
            availableMemoryBytes: abundantMemoryBytes,
            maxRssBytes: 512 * 1024 ** 2,
            admissionRoot: root,
            storageRoot: join(root, 'storage'),
        };
        const result = await guarded(root, {
            diskReserveBytes: 123 * 1024 ** 2,
            args: [
                '--input-type=module',
                '-e',
                `import { tmpdir } from 'node:os'; import { existsSync } from 'node:fs'; import { join } from 'node:path'; const parent = tmpdir(); const { runGuardedCommand } = await import(${JSON.stringify(guardPath)}); const result = await runGuardedCommand(${JSON.stringify(nestedOptions)}); const nested = result.output.split('\\n')[0]; const retained = result.retainedStorage?.path; console.log(JSON.stringify({ parent, nested, nestedCode: result.code, nestedReason: result.reason ?? null, nestedRetained: retained ?? null, nestedRetainedTempExists: retained !== undefined && existsSync(join(retained, 'tmp')), parentExists: existsSync(parent), nestedExists: existsSync(nested), reserve: process.env.${DISK_RESERVE_ENV} }));`,
            ],
        });
        expect(result.code).toBe(0);
        const observed: {
            parent: string;
            nested: string;
            nestedCode: number;
            nestedReason: string | null;
            nestedRetained: string | null;
            nestedRetainedTempExists: boolean;
            parentExists: boolean;
            nestedExists: boolean;
            reserve: string;
        } = JSON.parse(childReport(result));
        expect(observed.nestedCode).toBe(0);
        expect(observed.nestedReason).toBeNull();
        expect(observed.nested.startsWith(`${join(root, 'storage')}/`)).toBe(true);
        expect(observed.nested).not.toBe(observed.parent);
        expect(observed.parentExists).toBe(true);
        expectRunStorageDisposition({
            tempDirectory: observed.nested,
            storageRoot: join(root, 'storage'),
            tempExists: observed.nestedExists,
            retainedPath: observed.nestedRetained ?? undefined,
            retainedTempExists: observed.nestedRetainedTempExists,
        });
        expect(observed.reserve).toBe('123');
        expectReleasedUnlessTransientlyRetained(result, observed.parent, join(root, 'storage'));
    }, 15_000);
});

describe('storage ownership recovery', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it.each([
        { scenario: 'unrelated newborn', released: true, state: 'dead' },
        { scenario: 'newborn cwd borrower', released: false, state: 'alive' },
        { scenario: 'newborn descriptor borrower', released: false, state: 'alive' },
        { scenario: 'previously inspected process becomes a borrower', released: false, state: 'alive' },
        { scenario: 'second process arrival', released: true, state: 'dead' },
        { scenario: 'repeated process arrival', released: false, state: 'unknown' },
        { scenario: 'denied replacement census', released: false, state: 'unknown' },
        { scenario: 'incomplete replacement census', released: false, state: 'unknown' },
        { scenario: 'denied newborn inspection', released: false, state: 'unknown' },
        { scenario: 'incomplete newborn descriptors', released: false, state: 'unknown' },
        { scenario: 'expired first census', released: false, state: 'unknown' },
        { scenario: 'expired replacement inspection', released: false, state: 'unknown' },
    ] as const)('bounds complete Linux replacement proof for $scenario', async ({ scenario, released, state }) => {
        const root = fixture();
        const reports: string[] = [];
        const inspections: number[][] = [];
        const states: string[] = [];
        // Each re-list adds one new live PID until this many have arrived.
        let arrivals = 1;
        if (scenario === 'second process arrival') {
            arrivals = 2;
        }
        if (scenario === 'repeated process arrival') {
            arrivals = linuxCensusObservationLimit;
        }
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (_owner, original, current = original) => {
                let sampledAt = 0;
                let lists = 0;
                const inspected: number[] = [];
                const observed = linuxStorageFileCensus(
                    [123],
                    501,
                    [original, current],
                    5_000,
                    (reason) => reports.push(reason),
                    {
                        readProcessUsers: () => {
                            lists++;
                            if (lists === 1) {
                                if (scenario === 'expired first census') {
                                    sampledAt = 5_000;
                                }
                                return [123, 124];
                            }
                            if (scenario === 'denied replacement census') {
                                return 'process-users-unavailable';
                            }
                            if (scenario === 'incomplete replacement census') {
                                return 'process-users-unusable';
                            }
                            return Array.from({ length: Math.min(lists, arrivals) + 1 }, (_, index) => 123 + index);
                        },
                        isGone: () => false,
                        now: () => sampledAt,
                        files: {
                            inspectUid: (pid) => {
                                inspected.push(pid);
                                return 501;
                            },
                            readCwd: (pid) => {
                                if (pid === 124 && scenario === 'denied newborn inspection') {
                                    throw Object.assign(new Error('inspection denied'), { code: 'EACCES' });
                                }
                                return (pid === 124 && scenario === 'newborn cwd borrower') ||
                                    (pid === 123 &&
                                        inspected.length === 2 &&
                                        scenario === 'previously inspected process becomes a borrower')
                                    ? current
                                    : '/outside-storage';
                            },
                            listDescriptors: (pid) =>
                                pid === 124 && scenario === 'incomplete newborn descriptors' ? ['malformed'] : ['27'],
                            readDescriptor: (pid) => {
                                if (pid === 124 && scenario === 'expired replacement inspection') {
                                    sampledAt = 5_001;
                                }
                                if (pid === 124 && scenario === 'newborn descriptor borrower') {
                                    return join(original, 'held');
                                }
                                return '/outside-storage/held';
                            },
                            readStatus: () => '',
                            isGone: () => false,
                            now: () => sampledAt,
                        },
                    }
                );
                states.push(observed);
                inspections.push(inspected);
                expect(lists).toBeLessThanOrEqual(Math.min(arrivals + 1, linuxCensusObservationLimit));
                return observed;
            },
        };
        const storage = ownedStorage(root, ports);
        expect(await storage.release(true), reports.join('; ')).toBe(released);
        expect(existsSync(storage.tempDirectory)).toBe(!released);
        expect(states.every((observed) => observed === state)).toBe(true);
        expect(inspections).not.toHaveLength(0);
        // Every observation inspects the whole list the previous re-list returned.
        let expectedInspection = Array.from(
            { length: Math.min(arrivals + 1, linuxCensusObservationLimit) },
            (_, round) => Array.from({ length: round + 1 }, (_, index) => 123 + index)
        ).flat();
        if (scenario === 'expired first census') {
            expectedInspection = [123];
        }
        if (scenario === 'previously inspected process becomes a borrower') {
            expectedInspection = [123, 123];
        }
        for (const observed of inspections) {
            expect(observed).toEqual(expectedInspection);
        }
        if (!released && state === 'unknown') {
            expect(reports).not.toHaveLength(0);
        }
        if (scenario === 'repeated process arrival') {
            expect(new Set(reports)).toEqual(
                new Set([`proc-live-pid-uninspected:pid=${123 + linuxCensusObservationLimit}`])
            );
        }
    });

    it.each(['original', 'moved claim'] as const)(
        'requires complete file proof before final recovery of %s storage',
        (payload) => {
            const root = fixture();
            const storage = ownedStorage(root);
            let currentTemp = storage.tempDirectory;
            if (payload === 'moved claim') {
                let checks = 0;
                expect(
                    reclaimGuardStorage({
                        root,
                        owner: readOwner(storage.tempDirectory),
                        reclaimer: fakeReclaimer,
                        canRemove: () => checks++ === 0,
                    })
                ).toBe(false);
                const payloads = claimPayloads(root);
                expect(payloads).toHaveLength(1);
                currentTemp = join(payloads[0] ?? '', 'tmp');
            }
            const reports: string[] = [];
            const states: string[] = [];
            let snapshot = 'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tZ (zombie)\nThreads:\t2\n';
            const ports: StorageRecoveryPorts = {
                identityState: () => 'dead',
                sessionState: (_owner, original, current = original) => {
                    const state = linuxStorageFileState(
                        [123],
                        501,
                        [original, current],
                        5_000,
                        (reason) => reports.push(reason),
                        {
                            inspectUid: () => 501,
                            readCwd: () => {
                                throw Object.assign(new Error('closed cwd'), { code: 'ENOENT' });
                            },
                            listDescriptors: () => [],
                            readDescriptor: () => undefined,
                            readStatus: () => snapshot,
                            isGone: () => false,
                            now: () => 0,
                        }
                    );
                    states.push(state);
                    return state;
                },
            };
            recoverGuardStorage(root, ports, fakeReclaimer);
            expect(states).toEqual(['unknown']);
            expect(reports[0]).toContain('pid/tgid/uids/state/threads=123/123/501,501,501,501/Z/2');
            expect(existsSync(currentTemp)).toBe(true);
            snapshot = snapshot.replace('Threads:\t2', 'Threads:\t1');
            recoverGuardStorage(root, ports, fakeReclaimer);
            expect(states.at(-1)).toBe('dead');
            expect(existsSync(currentTemp)).toBe(false);
        }
    );

    it('retains Linux storage when the last successful file read exceeds the proof deadline', async () => {
        const root = fixture();
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (_owner, original, current = original) => {
                let sampledAt = 0;
                return linuxStorageFileState([123], 501, [original, current], 5_000, () => {}, {
                    inspectUid: () => 501,
                    readCwd: () => '/outside-storage',
                    listDescriptors: () => ['27'],
                    readDescriptor: () => {
                        sampledAt = 5_001;
                        return '/outside-storage/held';
                    },
                    readStatus: () => {
                        throw new Error('successful inspection must not request terminal proof');
                    },
                    isGone: () => false,
                    now: () => sampledAt,
                });
            },
        };
        const storage = ownedStorage(root, ports);
        expect(await storage.release(true)).toBe(false);
        expect(existsSync(storage.tempDirectory)).toBe(true);
    });

    const terminalStatus = 'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tZ (zombie)\nThreads:\t1\n';
    it.each([
        { scenario: 'terminal thread group', status: terminalStatus, released: true },
        { scenario: 'runnable process', status: terminalStatus.replace('Z (zombie)', 'R (running)'), released: false },
        {
            scenario: 'zombie leader with another thread',
            status: terminalStatus.replace('Threads:\t1', 'Threads:\t2'),
            released: false,
        },
        {
            scenario: 'changed UID',
            status: terminalStatus.replace('501\t501\t501\t501', '501\t0\t501\t501'),
            released: false,
        },
        { scenario: 'different PID', status: terminalStatus.replace('Pid:\t123', 'Pid:\t124'), released: false },
        {
            scenario: 'different thread group',
            status: terminalStatus.replace('Tgid:\t123', 'Tgid:\t124'),
            released: false,
        },
        { scenario: 'unknown status', status: '', released: false },
        { scenario: 'truncated status', status: terminalStatus.slice(0, -1), released: false },
        { scenario: 'duplicate status field', status: `${terminalStatus}Threads:\t1\n`, released: false },
        { scenario: 'missing status field', status: terminalStatus.replace('Threads:\t1\n', ''), released: false },
        {
            scenario: 'malformed thread count',
            status: terminalStatus.replace('Threads:\t1', 'Threads:\tNaN'),
            released: false,
        },
        { scenario: 'denied status inspection', status: terminalStatus, released: false, statusDenied: true },
        { scenario: 'denied cwd inspection', status: terminalStatus, released: false, cwdDenied: true },
        { scenario: 'expired status sample', status: terminalStatus, released: false, expired: true },
    ])(
        'requires complete Linux file-release proof for a $scenario',
        async ({ status, released, statusDenied, cwdDenied, expired }) => {
            const root = fixture();
            const reports: string[] = [];
            const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EPERM' });
            const missing = Object.assign(new Error('private path must not be emitted'), { code: 'ENOENT' });
            let sampledAt = 0;
            const ports: StorageRecoveryPorts = {
                identityState: () => 'dead',
                sessionState: (_owner, tempDirectory, currentTempDirectory) =>
                    linuxStorageFileState(
                        [123],
                        501,
                        [tempDirectory, currentTempDirectory ?? tempDirectory],
                        5_000,
                        (reason) => reports.push(reason),
                        {
                            inspectUid: () => 501,
                            readCwd: () => {
                                throw cwdDenied ? denied : missing;
                            },
                            listDescriptors: () => {
                                throw new Error('cwd failure must precede FD enumeration');
                            },
                            readDescriptor: () => {
                                throw new Error('cwd failure must precede FD inspection');
                            },
                            isGone: () => false,
                            readStatus: () => {
                                if (statusDenied) {
                                    throw denied;
                                }
                                if (expired) {
                                    sampledAt = 5_001;
                                }
                                return status;
                            },
                            now: () => sampledAt,
                        }
                    ),
            };
            const storage = ownedStorage(root, ports);
            expect(await storage.release(true)).toBe(released);
            expect(existsSync(storage.tempDirectory)).toBe(!released);
            if (!released) {
                expect(reports).toHaveLength(1);
                expect(reports[0]).toContain(`pid=123:phase=cwd:error=${cwdDenied ? 'EPERM' : 'ENOENT'}`);
                expect(reports[0]).not.toContain('private path');
            }
        }
    );

    // Each injected wait advances the clock by this step, so the proof deadline ends resampling.
    const resampleStep = 25;
    it.each([
        { scenario: 'reaped after an FD-list denial', phase: 'fd-list', samples: ['reaped'], state: 'dead', waits: 0 },
        { scenario: 'zombie after an FD-list denial', phase: 'fd-list', samples: ['zombie'], state: 'dead', waits: 0 },
        {
            scenario: 'reaped after an FD-list denial that first reads live',
            phase: 'fd-list',
            samples: ['running', 'sleeping', 'reaped'],
            state: 'dead',
            waits: 2,
        },
        {
            scenario: 'single-thread zombie after an FD-list denial that first reads a multithreaded zombie',
            phase: 'fd-list',
            samples: ['running', 'multithreaded zombie', 'zombie'],
            state: 'dead',
            waits: 2,
        },
        // A denied FD list that still reads live is resampled until the proof deadline, then retained.
        {
            scenario: 'running after an FD-list denial',
            phase: 'fd-list',
            samples: ['running'],
            state: 'unknown',
            waits: 5_000 / resampleStep,
        },
        { scenario: 'zombie after a cwd denial', phase: 'cwd', samples: ['zombie'], state: 'unknown', waits: 0 },
    ] as const)(
        'counts a denied same-UID process as released only once it is gone or a zombie: $scenario',
        ({ phase, samples, state, waits }) => {
            const reports: string[] = [];
            // An exiting task's dropped mm makes the kernel own /proc/<pid>/fd as root.
            const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EACCES' });
            const statuses = {
                running: terminalStatus.replace('Z (zombie)', 'R (running)'),
                sleeping: terminalStatus.replace('Z (zombie)', 'S (sleeping)'),
                'multithreaded zombie': terminalStatus.replace('Threads:\t1', 'Threads:\t3'),
                zombie: terminalStatus,
            };
            let reaped = false;
            let sampled = 0;
            let clock = 0;
            let waited = 0;
            const observed = linuxStorageFileState(
                [123],
                501,
                ['/owned/run/tmp'],
                5_000,
                (reason) => reports.push(reason),
                {
                    inspectUid: () => 501,
                    readCwd: () => {
                        if (phase === 'cwd') {
                            throw denied;
                        }
                        return '/elsewhere';
                    },
                    listDescriptors: () => {
                        throw denied;
                    },
                    readDescriptor: () => undefined,
                    readStatus: () => {
                        const sample = samples[Math.min(sampled, samples.length - 1)] ?? 'reaped';
                        sampled += 1;
                        if (sample === 'reaped') {
                            reaped = true;
                            throw Object.assign(new Error('private path must not be emitted'), { code: 'ENOENT' });
                        }
                        return statuses[sample];
                    },
                    isGone: () => reaped,
                    now: () => clock,
                    wait: (milliseconds) => {
                        expect(milliseconds).toBeGreaterThan(0);
                        waited += 1;
                        clock += resampleStep;
                    },
                }
            );
            expect(observed).toBe(state);
            expect(waited).toBe(waits);
            const expectedReports: string[] = [];
            if (state === 'unknown') {
                const snapshot = samples.at(-1) === 'zombie' ? 'Z' : 'R';
                expectedReports.push(
                    `proc-inspection-unavailable:pid=123:phase=${phase}:error=EACCES:pid/tgid/uids/state/threads=123/123/501,501,501,501/${snapshot}/1`
                );
            }
            expect(reports).toEqual(expectedReports);
        }
    );

    it.each([
        { scenario: 'a process inspected before the wait then holds storage', recurring: false, borrower: true },
        { scenario: 'a clean fresh observation follows the wait', recurring: false, borrower: false },
        { scenario: 'every observation waits on an exit', recurring: true, borrower: false },
    ] as const)(
        'never proves Linux release from an observation that waited on an exit: $scenario',
        ({ recurring, borrower }) => {
            const temp = '/owned/run/tmp';
            const reports: string[] = [];
            const inspected: number[] = [];
            const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EACCES' });
            const running = terminalStatus.replace('Z (zombie)', 'R (running)');
            let clock = 0;
            let waits = 0;
            let samples = 0;
            let reaped = false;
            // Pid 123 is exiting with its FD list denied: it reads running for three paced
            // samples and is then reaped, or with recurring exits reads running once and then
            // a single-thread zombie in every observation.
            const readStatus = () => {
                samples += 1;
                if (recurring) {
                    return samples % 2 === 1 ? running : terminalStatus;
                }
                if (samples <= 3) {
                    return running;
                }
                reaped = true;
                throw Object.assign(new Error('private path must not be emitted'), { code: 'ENOENT' });
            };
            const isGone = (pid: number) => pid === 123 && reaped;
            const observed = linuxStorageFileCensus([100, 123], 501, [temp], 5_000, (reason) => reports.push(reason), {
                readProcessUsers: () => (reaped ? [100] : [100, 123]),
                isGone,
                now: () => clock,
                files: {
                    inspectUid: (pid) => {
                        inspected.push(pid);
                        return 501;
                    },
                    readCwd: (pid) => {
                        const laterInspection = inspected.filter((entry) => entry === 100).length > 1;
                        if (pid === 100 && borrower && laterInspection) {
                            return temp;
                        }
                        return '/elsewhere';
                    },
                    listDescriptors: (pid) => {
                        if (pid === 123) {
                            throw denied;
                        }
                        return [];
                    },
                    readDescriptor: () => undefined,
                    readStatus,
                    isGone,
                    now: () => clock,
                    wait: () => {
                        waits += 1;
                        clock += 25;
                    },
                },
            });
            if (recurring) {
                expect(observed).toBe('unknown');
                expect(reports).toEqual(['proc-time-bound']);
                expect(waits).toBe(linuxCensusObservationLimit);
                expect(inspected).toEqual(Array.from({ length: linuxCensusObservationLimit }, () => [100, 123]).flat());
                return;
            }
            expect(waits).toBe(3);
            // The fresh observation re-inspects every listed process after the waited one.
            expect(inspected).toEqual([100, 123, 100]);
            expect(observed).toBe(borrower ? 'alive' : 'dead');
            expect(reports).toEqual([]);
        }
    );

    it.each([
        { scenario: 'denied cwd predating the supervisor', code: 'EACCES', predates: true, consumer: false },
        { scenario: 'denied cwd predating the supervisor (EPERM)', code: 'EPERM', predates: true, consumer: false },
        { scenario: 'denied cwd started after the supervisor', code: 'EACCES', predates: false, consumer: false },
        { scenario: 'unreadable cwd predating the supervisor', code: 'EIO', predates: true, consumer: false },
        { scenario: 'later consumer beside an excused process', code: 'EACCES', predates: true, consumer: true },
    ])(
        'excuses only uninspectable same-UID processes older than the supervisor: $scenario',
        ({ code, predates, consumer }) => {
            const temp = '/owned/run/tmp';
            const reports: string[] = [];
            const failure = Object.assign(new Error('private path must not be emitted'), { code });
            const excused = code !== 'EIO' && predates;
            const state = linuxStorageFileState([123, 124], 501, [temp], 5_000, (reason) => reports.push(reason), {
                inspectUid: () => 501,
                readCwd: (pid) => {
                    if (pid === 123) {
                        throw failure;
                    }
                    return consumer ? temp : '/elsewhere';
                },
                listDescriptors: () => [],
                readDescriptor: () => undefined,
                readStatus: () =>
                    'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tS (sleeping)\nThreads:\t1\n',
                isGone: () => false,
                startedBeforeSupervisor: (pid) => pid === 123 && predates,
                now: () => 0,
            });
            if (consumer) {
                expect(state).toBe('alive');
            } else {
                expect(state).toBe(excused ? 'dead' : 'unknown');
            }
            const expectedReports: string[] = [];
            if (!excused) {
                expectedReports.push(
                    `proc-inspection-unavailable:pid=123:phase=cwd:error=${code}:pid/tgid/uids/state/threads=123/123/501,501,501,501/S/1`
                );
            }
            expect(reports).toEqual(expectedReports);
        }
    );

    it('reads the proc start time after a command name holding spaces and parentheses', () => {
        const fields = ['S', '1', '42', '42', '0', '-1', '4194560', '100', '0', '0', '0', '1', '2', '0', '0', '20'];
        const stat = `42 (a) b (c) ${[...fields, '0', '1', '0', '98765', '1000', '10'].join(' ')}\n`;
        expect(parseLinuxStartTicks(stat)).toBe(98765);
        expect(parseLinuxStartTicks(stat.slice(0, -1))).toBeUndefined();
        expect(parseLinuxStartTicks(`42 (a) ${fields.join(' ')}\n`)).toBeUndefined();
        expect(parseLinuxStartTicks(stat.replace('98765', '9x765'))).toBeUndefined();
    });

    it.skipIf(process.platform !== 'linux')('orders real processes against the supervisor start time', async () => {
        const later = spawn('sleep', ['5'], { stdio: 'ignore' });
        if (later.pid === undefined) {
            throw new Error('later process did not start');
        }
        childPids.add(later.pid);
        const ports = linuxFilePorts(process.pid);
        expect(ports.startedBeforeSupervisor?.(1)).toBe(true);
        expect(ports.startedBeforeSupervisor?.(later.pid)).toBe(false);
        expect(ports.startedBeforeSupervisor?.(process.pid)).toBe(false);
        expect(linuxFilePorts().startedBeforeSupervisor?.(1)).toBe(false);
    });

    const supervisorIdentity = { pid: 4242, startedAt: 'supervisor-start' };
    it.each([
        { scenario: 'this live supervisor on Linux', owner: supervisorIdentity, live: [], host: 'linux', bound: 4242 },
        {
            scenario: 'a crashed owner',
            owner: { pid: 4141, startedAt: 'crashed-start' },
            live: [],
            host: 'linux',
            bound: undefined,
        },
        {
            scenario: 'a foreign live owner',
            owner: { pid: 4343, startedAt: 'foreign-start' },
            live: [{ pid: 4343, startedAt: 'foreign-start' }],
            host: 'linux',
            bound: undefined,
        },
        {
            scenario: 'a reused PID whose start identity differs',
            owner: { pid: 4242, startedAt: 'earlier-start' },
            live: [],
            host: 'linux',
            bound: undefined,
        },
        {
            scenario: 'this live supervisor on macOS',
            owner: supervisorIdentity,
            live: [],
            host: 'darwin',
            bound: undefined,
        },
        {
            scenario: 'this live supervisor on Windows',
            owner: supervisorIdentity,
            live: [],
            host: 'win32',
            bound: undefined,
        },
    ] satisfies {
        scenario: string;
        owner: StorageProcessIdentity;
        live: StorageProcessIdentity[];
        host: NodeJS.Platform;
        bound: number | undefined;
    }[])(
        'bounds the start-time excuse only by the live supervisor itself: $scenario',
        ({ owner, live, host, bound }) => {
            const table = [supervisorIdentity, ...live];
            // Mirrors storage identity liveness: a matching PID with another start time is a reuse.
            const identityState = (identity: StorageProcessIdentity) => {
                if (table.some((entry) => entry.pid === identity.pid && entry.startedAt === identity.startedAt)) {
                    return 'alive';
                }
                return table.some((entry) => entry.pid === identity.pid) ? 'replaced' : 'dead';
            };
            expect(startTimeExcuseSupervisor(owner, supervisorIdentity.pid, host, identityState)).toBe(bound);
        }
    );

    it.each([
        { scenario: 'a recovered crashed owner retains its storage', recovered: true },
        { scenario: 'this live supervisor releases its own storage', recovered: false },
    ])(
        'excuses an uninspectable process predating the current process end to end only for the live supervisor: $scenario',
        async ({ recovered }) => {
            const root = fixture();
            const supervisor = { pid: process.pid, startedAt: 'supervisor-start' };
            const reports: string[] = [];
            const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EACCES' });
            // pid 123 started before the current process and holds the storage beyond inspection.
            const startTicks = (pid: number) => (pid === 123 ? 1 : 2);
            const identityState = (identity: StorageProcessIdentity) =>
                !recovered && identity.pid === supervisor.pid && identity.startedAt === supervisor.startedAt
                    ? 'alive'
                    : 'dead';
            const ports: StorageRecoveryPorts = {
                identityState,
                sessionState: (owner, original, current = original) =>
                    linuxStorageFileState([123], 501, [original, current], 5_000, (reason) => reports.push(reason), {
                        inspectUid: () => 501,
                        readCwd: () => {
                            throw denied;
                        },
                        listDescriptors: () => [],
                        readDescriptor: () => undefined,
                        readStatus: () =>
                            'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tS (sleeping)\nThreads:\t1\n',
                        isGone: () => false,
                        startedBeforeSupervisor: linuxFilePorts(
                            startTimeExcuseSupervisor(owner.owner, process.pid, 'linux', identityState),
                            startTicks
                        ).startedBeforeSupervisor,
                        now: () => 0,
                    }),
            };
            const storage = createGuardStorage({
                root,
                token: randomUUID(),
                owner: recovered ? fakeOwner : supervisor,
                ports,
            });
            if (recovered) {
                recoverGuardStorage(root, ports, fakeReclaimer);
                expect(existsSync(storage.tempDirectory)).toBe(true);
                expect(reports).toEqual([
                    'proc-inspection-unavailable:pid=123:phase=cwd:error=EACCES:pid/tgid/uids/state/threads=123/123/501,501,501,501/S/1',
                ]);
                return;
            }
            expect(await storage.release(true)).toBe(true);
            expect(existsSync(storage.tempDirectory)).toBe(false);
            expect(reports).toEqual([]);
        }
    );

    it.each([
        { scenario: 'a crashed owner retains its storage', recovered: true },
        { scenario: 'this live supervisor reclaims its own storage', recovered: false },
    ])('bounds the Linux start-time excuse through the guard recovery ports: $scenario', async ({ recovered }) => {
        const root = fixture();
        const supervisor = { pid: process.pid, startedAt: 'supervisor-start' };
        const reports: string[] = [];
        const supervisorBounds: (number | undefined)[] = [];
        const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EACCES' });
        // pid 123 shares the account, started before this process, and denies inspection.
        const startTicks = (pid: number) => (pid === 123 ? 1 : 2);
        const ports = storageRecoveryPorts((reason) => reports.push(reason), {
            platform: () => 'linux',
            currentPid: supervisor.pid,
            identityState: (identity) =>
                !recovered && identity.pid === supervisor.pid && identity.startedAt === supervisor.startedAt
                    ? 'alive'
                    : 'dead',
            processCensus: () => ({ rows: [], rawOutput: 'unrelated process output' }),
            fileState: (tempDirectories, _ownedPids, report, supervisorPid) => {
                supervisorBounds.push(supervisorPid);
                return linuxStorageFileState([123], 501, tempDirectories, 5_000, report, {
                    inspectUid: () => 501,
                    readCwd: () => {
                        throw denied;
                    },
                    listDescriptors: () => [],
                    readDescriptor: () => undefined,
                    readStatus: () =>
                        'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tS (sleeping)\nThreads:\t1\n',
                    isGone: () => false,
                    startedBeforeSupervisor: linuxFilePorts(supervisorPid, startTicks).startedBeforeSupervisor,
                    now: () => 0,
                });
            },
        });
        const storage = createGuardStorage({
            root,
            token: randomUUID(),
            owner: recovered ? fakeOwner : supervisor,
            ports,
        });
        if (recovered) {
            recoverGuardStorage(root, ports, fakeReclaimer);
            expect(existsSync(storage.tempDirectory)).toBe(true);
            expect(supervisorBounds).toEqual([undefined]);
            expect(reports).toEqual([
                'proc-inspection-unavailable:pid=123:phase=cwd:error=EACCES:pid/tgid/uids/state/threads=123/123/501,501,501,501/S/1',
            ]);
            return;
        }
        expect(await storage.release(true)).toBe(true);
        expect(existsSync(storage.tempDirectory)).toBe(false);
        expect(supervisorBounds.length).toBeGreaterThan(0);
        expect(supervisorBounds.every((bound) => bound === supervisor.pid)).toBe(true);
        expect(reports).toEqual([]);
    });

    it.each([
        { scenario: 'older than the dead owner', ownerTicks: 2, deniedTicks: 1, claim: false, reclaimed: true },
        { scenario: 'older than a moved claims owner', ownerTicks: 2, deniedTicks: 1, claim: true, reclaimed: true },
        { scenario: 'started with the dead owner', ownerTicks: 2, deniedTicks: 2, claim: false, reclaimed: false },
        { scenario: 'started after the dead owner', ownerTicks: 2, deniedTicks: 5, claim: false, reclaimed: false },
        {
            scenario: 'started after a moved claims owner',
            ownerTicks: 2,
            deniedTicks: 5,
            claim: true,
            reclaimed: false,
        },
        {
            scenario: 'beside an unrecorded owner start',
            ownerTicks: undefined,
            deniedTicks: 1,
            claim: false,
            reclaimed: false,
        },
    ])(
        'bounds the Linux start-time excuse during recovery by the recorded owner start: denied process $scenario',
        ({ ownerTicks, deniedTicks, claim, reclaimed }) => {
            const root = fixture();
            const reclaimer = { pid: process.pid, startedAt: 'reclaimer-start' };
            const reports: string[] = [];
            const denied = Object.assign(new Error('private path must not be emitted'), { code: 'EACCES' });
            // The live reclaimer started after everything, so only the dead owner's record can bound the excuse.
            const startTicks = (pid: number) => (pid === 123 ? deniedTicks : 10);
            const ports = storageRecoveryPorts((reason) => reports.push(reason), {
                platform: () => 'linux',
                currentPid: reclaimer.pid,
                identityState: (identity) =>
                    identity.pid === reclaimer.pid && identity.startedAt === reclaimer.startedAt ? 'alive' : 'dead',
                processCensus: () => ({ rows: [], rawOutput: 'unrelated process output' }),
                fileState: (tempDirectories, _ownedPids, report, supervisorPid, ownerStartTicks) =>
                    linuxStorageFileState([123], 501, tempDirectories, 5_000, report, {
                        inspectUid: () => 501,
                        readCwd: () => {
                            throw denied;
                        },
                        listDescriptors: () => [],
                        readDescriptor: () => undefined,
                        readStatus: () =>
                            'Pid:\t123\nTgid:\t123\nUid:\t501\t501\t501\t501\nState:\tS (sleeping)\nThreads:\t1\n',
                        isGone: () => false,
                        startedBeforeSupervisor: linuxFilePorts(supervisorPid, startTicks, ownerStartTicks)
                            .startedBeforeSupervisor,
                        now: () => 0,
                    }),
            });
            const storage = createGuardStorage({
                root,
                token: randomUUID(),
                owner: { ...fakeOwner, startTicks: ownerTicks },
                ports: deadPorts,
            });
            expect(readOwner(storage.tempDirectory).owner.startTicks).toBe(ownerTicks);
            let currentTemp = storage.tempDirectory;
            if (claim) {
                let checks = 0;
                expect(
                    reclaimGuardStorage({
                        root,
                        owner: readOwner(storage.tempDirectory),
                        reclaimer: fakeReclaimer,
                        canRemove: () => checks++ === 0,
                    })
                ).toBe(false);
                const payloads = claimPayloads(root);
                expect(payloads).toHaveLength(1);
                currentTemp = join(payloads[0] ?? '', 'tmp');
                expect(readOwner(currentTemp).owner.startTicks).toBe(ownerTicks);
            }
            recoverGuardStorage(root, ports, reclaimer);
            expect(existsSync(currentTemp)).toBe(!reclaimed);
            const expectedReports: string[] = [];
            if (!reclaimed) {
                expectedReports.push(
                    'proc-inspection-unavailable:pid=123:phase=cwd:error=EACCES:pid/tgid/uids/state/threads=123/123/501,501,501,501/S/1'
                );
            }
            expect(reports).toEqual(expectedReports);
        }
    );

    it('records the supervisors own Linux start ticks in its storage and none on other hosts', async () => {
        const root = fixture();
        const result = await guarded(root, {
            args: [
                '-e',
                "const fs=require('node:fs'),path=require('node:path');const owner=JSON.parse(fs.readFileSync(path.join(path.dirname(require('node:os').tmpdir()),'owner.json'),'utf8'));process.stdout.write(JSON.stringify({pid:owner.owner.pid,ticks:owner.owner.startTicks ?? null})+'\\n')",
            ],
        });
        expect(result.code, proofDiagnostic(result)).toBe(0);
        const recorded: { pid: number; ticks: number | null } = JSON.parse(result.output.split('\n')[0] ?? '');
        expect(recorded.pid).toBe(process.pid);
        if (process.platform === 'linux') {
            const ticks = parseLinuxStartTicks(readFileSync(`/proc/${process.pid}/stat`, 'utf8'));
            expect(Number.isSafeInteger(ticks)).toBe(true);
            expect(recorded.ticks).toBe(ticks);
            return;
        }
        expect(recorded.ticks).toBeNull();
    });

    it.each([
        {
            scenario: 'closed enumeration descriptor',
            recreated: false,
            removed: true,
            rootMissing: false,
            denied: false,
        },
        {
            scenario: 'genuinely recreated live descriptor',
            recreated: true,
            removed: false,
            rootMissing: false,
            denied: false,
        },
        {
            scenario: 'unavailable descriptor directory',
            recreated: false,
            removed: false,
            rootMissing: true,
            denied: false,
        },
        {
            scenario: 'permission-denied descriptor',
            recreated: false,
            removed: false,
            rootMissing: false,
            denied: true,
        },
    ])('uses current file evidence for a $scenario', async ({ recreated, removed, rootMissing, denied }) => {
        const root = fixture();
        const missing = Object.assign(new Error('descriptor closed'), { code: 'ENOENT' });
        const permission = Object.assign(new Error('inspection denied'), { code: 'EPERM' });
        const inspections: string[] = [];
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => {
                try {
                    const path = readStorageDescriptor('/proc/123/fd/27', {
                        readLink: () => {
                            throw denied ? permission : missing;
                        },
                        inspectLink: (path) => {
                            inspections.push(path);
                            if (path === '/proc/123/fd' && rootMissing) {
                                throw missing;
                            }
                            if (path.endsWith('/27') && !recreated) {
                                throw missing;
                            }
                        },
                    });
                    return path === undefined ? 'dead' : 'alive';
                } catch {
                    return 'unknown';
                }
            },
        };
        const storage = ownedStorage(root, ports);
        expect(await storage.release(true)).toBe(removed);
        expect(existsSync(storage.tempDirectory)).toBe(!removed);
        let expectedInspections: string[] = [];
        if (removed) {
            expectedInspections = ['/proc/123/fd/27', '/proc/123/fd', '/proc/123/fd/27', '/proc/123/fd'];
        } else if (rootMissing) {
            expectedInspections = ['/proc/123/fd/27', '/proc/123/fd'];
        } else if (!denied) {
            expectedInspections = ['/proc/123/fd/27'];
        }
        expect(inspections).toEqual(expectedInspections);
    });

    // Every simulated lsof call, whole or PID-scoped, costs 100 ms (2500 ms for the expired case), and
    // a PID-scoped read omits the missed process as well. A census that keeps an observation uncovered
    // therefore retakes whole catalogs until it has spent the entire five-second deadline.
    it.skipIf(process.getuid === undefined).each([
        {
            scenario: 'third complete census',
            omissions: 2,
            state: 'dead',
            samples: 3,
            scopedSamples: 0,
            reason: undefined,
        },
        {
            scenario: 'persistent omission',
            omissions: Infinity,
            state: 'unknown',
            samples: 50,
            scopedSamples: 0,
            reason: 'lsof-fields-unusable:descriptor-type-missing',
        },
        {
            scenario: 'third live borrower',
            omissions: 2,
            state: 'alive',
            samples: 3,
            scopedSamples: 0,
            reason: undefined,
        },
        {
            scenario: 'descriptor omission then complete PID coverage',
            omissions: 1,
            state: 'dead',
            samples: 3,
            scopedSamples: 1,
            processSamples: 5,
            reason: undefined,
        },
        {
            scenario: 'descriptor omission then live borrower',
            omissions: 1,
            state: 'alive',
            samples: 3,
            scopedSamples: 1,
            processSamples: 4,
            reason: undefined,
        },
        {
            scenario: 'descriptor omission then persistent PID gap',
            omissions: 1,
            state: 'unknown',
            samples: 26,
            scopedSamples: 24,
            reason: 'lsof-live-pid-missing:count=1',
        },
        {
            scenario: 'descriptor omission then another new PID',
            omissions: 1,
            state: 'unknown',
            samples: 26,
            scopedSamples: 24,
            reason: 'lsof-live-pid-missing:count=1',
        },
        {
            scenario: 'expired second observation',
            omissions: 2,
            state: 'unknown',
            samples: 2,
            scopedSamples: 0,
            reason: 'lsof-fields-unusable:descriptor-type-missing',
        },
        {
            scenario: 'third missing live PID',
            omissions: 2,
            state: 'unknown',
            samples: 26,
            scopedSamples: 24,
            reason: 'lsof-live-pid-missing:count=1',
        },
        {
            scenario: 'persistent first PID gap despite another newborn',
            omissions: 0,
            state: 'unknown',
            samples: 25,
            scopedSamples: 25,
            reason: 'lsof-live-pid-missing:count=2',
        },
        {
            scenario: 'unknown descriptor type',
            omissions: 0,
            state: 'unknown',
            samples: 1,
            scopedSamples: 0,
            reason: 'lsof-fields-unusable:unknown-file-type',
        },
        {
            scenario: 'post-death recovery live PID gap',
            omissions: 0,
            state: 'unknown',
            samples: 26,
            scopedSamples: 25,
            reason: 'lsof-live-pid-missing:count=1',
        },
    ])(
        'bounds Darwin census observations for $scenario',
        ({ scenario, omissions, state, samples, scopedSamples, processSamples, reason }) => {
            const root = fixture();
            // Isolate builtin substitutions in a child; the real parser, census and
            // private-storage checks run without changing the test worker's globals.
            const program = `
            import childProcess from 'node:child_process';
            import os from 'node:os';
            import {syncBuiltinESMExports} from 'node:module';
            const scenario=${JSON.stringify(scenario)},omissions=${omissions};
            const mixedOmission=scenario.startsWith('descriptor omission then ');
            const uid=process.getuid(),pid=process.pid,newPid=pid+100000,newerPid=pid+100001;
            let samples=0,scopedSamples=0,processSamples=0,now=0;
            const timeouts=[],scopedArgs=[];
            os.platform=()=> 'darwin';
            Date.now=()=>now;
            process.kill=()=>true;
            childProcess.spawnSync=(command,args,options)=>{
                timeouts.push({command,timeout:options.timeout});
                let stdout;
                if(command==='ps'){
                    if(args[0]==='-p')stdout=uid+' S\\n';
                    else {
                        processSamples++;
                        let pids=[pid];
                        if(scenario==='third missing live PID')pids.push(newPid);
                        if(scenario==='post-death recovery live PID gap'&&processSamples>=3)pids.push(newPid);
                        if(scenario==='persistent first PID gap despite another newborn'){
                            if(processSamples>=2)pids.push(newPid);
                            if(processSamples>=4)pids.push(newerPid);
                        }
                        if(mixedOmission&&processSamples>=3)pids.push(newPid);
                        if(scenario==='descriptor omission then another new PID'&&processSamples>=5)pids.push(newerPid);
                        stdout=pids.map(pid=>pid+' '+uid).join('\\n')+'\\n';
                    }
                }else if(command==='lsof'&&args.includes('-p')){
                    // The PID-scoped read omits the missed processes too and lists nothing.
                    scopedSamples++;
                    scopedArgs.push(args);
                    now+=100;
                    return {status:1,stdout:'',stderr:''};
                }else if(command==='lsof'){
                    samples++;
                    now+=scenario==='expired second observation'?2500:100;
                    if(samples<=omissions){
                        stdout='p'+pid+'\\0\\nf3\\0nFD unavailable\\0\\n';
                        if(mixedOmission)stdout='p'+pid+'\\0\\nfcwd\\0tDIR\\0n'+${JSON.stringify(join(root, 'tmp'))}+'\\0\\np'+newPid+'\\0\\nf3\\0nFD unavailable\\0\\n';
                    }
                    else {
                        const type=scenario==='unknown descriptor type'?'UNKNOWN':'DIR';
                        const path=scenario==='third live borrower'?${JSON.stringify(join(root, 'tmp'))}:'/outside';
                        stdout='p'+pid+'\\0\\nfcwd\\0t'+type+'\\0n'+path+'\\0\\n';
                        if(mixedOmission&&samples>=3&&scenario!=='descriptor omission then persistent PID gap'){
                            const borrowed=scenario==='descriptor omission then live borrower'?${JSON.stringify(join(root, 'tmp'))}:'/outside';
                            stdout+='p'+newPid+'\\0\\nfcwd\\0tDIR\\0n'+borrowed+'\\0\\n';
                        }
                    }
                }else throw new Error('unexpected command '+command);
                return {status:0,stdout,stderr:''};
            };
            syncBuiltinESMExports();
            const {storageFileState}=await import(${JSON.stringify(guardPath)});
            const reasons=[];
            let state,retained,proofBeforeRecovery,claimPayloadCount;
            if(scenario==='post-death recovery live PID gap'){
                const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
                const {randomUUID}=await import('node:crypto');
                const {existsSync,readdirSync}=await import('node:fs');
                const storageRoot=${JSON.stringify(join(root, 'storage'))};
                const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>state=storageFileState([original,current],[],reason=>reasons.push(reason))};
                const storage=createGuardStorage({root:storageRoot,token:randomUUID(),owner:${JSON.stringify(fakeOwner)},ports});
                proofBeforeRecovery=storageFileState([storage.tempDirectory],[]);
                createGuardStorage({root:storageRoot,token:randomUUID(),owner:${JSON.stringify(fakeReclaimer)},ports});
                retained=existsSync(storage.tempDirectory);
                claimPayloadCount=readdirSync(storageRoot+'/.claims').length;
            }else state=storageFileState([${JSON.stringify(join(root, 'tmp'))}],[],reason=>reasons.push(reason));
            console.log(JSON.stringify({state,reasons,samples,scopedSamples,processSamples,timeouts,scopedArgs,retained,proofBeforeRecovery,claimPayloadCount,uid}));
        `;
            chmodSync(root, 0o700);
            const observed: {
                state: string;
                reasons: string[];
                samples: number;
                scopedSamples: number;
                processSamples: number;
                timeouts: { command: string; timeout: number }[];
                scopedArgs: string[][];
                retained?: boolean;
                proofBeforeRecovery?: string;
                claimPayloadCount?: number;
                uid: number;
            } = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 10_000,
                })
            );
            expect(observed.state).toBe(state);
            expect(observed.samples).toBe(samples);
            expect(observed.scopedSamples).toBe(scopedSamples);
            expect(observed.reasons).toEqual(reason === undefined ? [] : [expect.stringContaining(reason)]);
            for (const args of observed.scopedArgs) {
                expect(args.slice(0, -1)).toEqual(['-nP', '-F0pfnt', '-a', '-u', String(observed.uid), '-p']);
            }
            // Recovery opens its own five-second deadline after the one earlier whole catalog.
            const censusTimeouts = observed.timeouts.filter((sample) => sample.command === 'lsof');
            expect(censusTimeouts.map((sample) => sample.timeout)).toEqual(
                Array.from({ length: samples + scopedSamples }, (_, index) => {
                    if (scenario === 'post-death recovery live PID gap') {
                        return index === 0 ? 5000 : 5000 - (index - 1) * 100;
                    }
                    const elapsedPerCall = scenario === 'expired second observation' ? 2500 : 100;
                    return 5000 - index * elapsedPerCall;
                })
            );
            if (processSamples !== undefined) {
                expect(observed.processSamples).toBe(processSamples);
            } else if (state === 'dead') {
                expect(observed.processSamples).toBe(4);
            }
            if (scenario === 'post-death recovery live PID gap') {
                expect(observed.proofBeforeRecovery).toBe('dead');
                expect(observed.claimPayloadCount).toBe(0);
                expect(observed.retained).toBe(true);
            }
        }
    );

    it.skipIf(process.getuid === undefined).each([
        { route: 'whole', ending: 'clear', state: 'dead', samples: 2, scopedSamples: 0 },
        { route: 'whole', ending: 'holder', state: 'alive', samples: 2, scopedSamples: 0 },
        { route: 'whole', ending: 'diagnostic', state: 'unknown', samples: 50, scopedSamples: 0 },
        { route: 'whole', ending: 'omission', state: 'unknown', samples: 50, scopedSamples: 0 },
        { route: 'scoped', ending: 'clear', state: 'dead', samples: 2, scopedSamples: 1 },
        { route: 'scoped', ending: 'holder', state: 'alive', samples: 2, scopedSamples: 1 },
        { route: 'scoped', ending: 'diagnostic', state: 'unknown', samples: 25, scopedSamples: 25 },
        { route: 'scoped', ending: 'omission', state: 'unknown', samples: 49, scopedSamples: 1 },
    ])(
        'refreshes an incomplete Darwin $route inspection until $ending proof',
        async ({ route, ending, state, samples, scopedSamples }) => {
            const root = fixture();
            chmodSync(root, 0o700);
            // Use the real parser, census and storage release with a deterministic clock.
            // Every lsof read costs 100 ms; ps reads leave time unchanged.
            const program = `
                import childProcess from 'node:child_process';
                import os from 'node:os';
                import {syncBuiltinESMExports} from 'node:module';
                import {existsSync} from 'node:fs';
                const route=${JSON.stringify(route)},ending=${JSON.stringify(ending)};
                const uid=process.getuid(),pid=process.pid,missed=pid+100000;
                let now=0,samples=0,scopedSamples=0,processSamples=0,temp;
                let reads=[],timeouts=[];
                os.platform=()=> 'darwin';
                Date.now=()=>now;
                process.kill=()=>true;
                const entry=(pid,path)=>'p'+pid+'\\0\\nfcwd\\0tDIR\\0n'+path+'\\0\\n';
                const diagnostic=(pid)=>'p'+pid+'\\0\\nf3\\0tREG\\0nPermission denied\\0\\n';
                const omission=(pid)=>'p'+pid+'\\0\\nf3\\0nFD unavailable\\0\\n';
                childProcess.spawnSync=(command,args,options)=>{
                    let stdout;
                    if(command==='ps'){
                        if(args[0]==='-p')stdout=uid+' S\\n';
                        else{
                            processSamples++;
                            stdout=pid+' '+uid+'\\n'+(route==='scoped'?missed+' '+uid+'\\n':'');
                        }
                    }else if(command==='lsof'){
                        const scoped=args.includes('-p');
                        reads.push(scoped?'scoped':'whole');
                        timeouts.push(options.timeout);
                        now+=100;
                        if(scoped){
                            scopedSamples++;
                            stdout=diagnostic(missed);
                        }else{
                            samples++;
                            if(ending==='omission'&&samples>1)stdout=omission(pid);
                            else if(route==='whole'&&(samples===1||ending==='diagnostic')){
                                // A path before the diagnostic must not survive the discarded catalog.
                                stdout=entry(pid,temp)+diagnostic(missed);
                            }else{
                                stdout=entry(pid,'/outside');
                                if(route==='scoped'&&samples>1&&ending!=='diagnostic')stdout+=entry(missed,ending==='holder'?temp:'/outside');
                                if(route==='whole'&&ending==='holder')stdout=entry(pid,temp);
                            }
                        }
                    }else throw Error('unexpected command '+command);
                    return {status:0,stdout,stderr:''};
                };
                syncBuiltinESMExports();
                const {storageFileState}=await import(${JSON.stringify(guardPath)});
                const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
                const reasons=[];
                const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],reason=>reasons.push(reason))};
                const storage=createGuardStorage({root:${JSON.stringify(join(root, 'storage'))},token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
                temp=storage.tempDirectory;
                const state=storageFileState([temp],[],reason=>reasons.push(reason));
                const initial={state,reasons:[...reasons],diagnosticPid:missed,samples,scopedSamples,processSamples,reads:[...reads],timeouts:[...timeouts],elapsed:now};
                now=0;samples=0;scopedSamples=0;processSamples=0;reads=[];timeouts=[];
                const released=await storage.release(true);
                console.log(JSON.stringify({initial,released,retained:existsSync(temp)}));
            `;
            const observed: {
                initial: {
                    state: string;
                    reasons: string[];
                    diagnosticPid: number;
                    samples: number;
                    scopedSamples: number;
                    processSamples: number;
                    reads: string[];
                    timeouts: number[];
                    elapsed: number;
                };
                released: boolean;
                retained: boolean;
            } = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 10_000,
                })
            );
            const initial = observed.initial;
            expect(initial.state).toBe(state);
            expect(initial.samples).toBe(samples);
            expect(initial.scopedSamples).toBe(scopedSamples);
            expect(initial.timeouts).toEqual(
                Array.from({ length: samples + scopedSamples }, (_, index) => 5000 - index * 100)
            );
            expect(initial.elapsed).toBe(state === 'unknown' ? 5000 : (samples + scopedSamples) * 100);
            const reason = `lsof-${route === 'scoped' ? 'scoped-' : ''}fields-unusable:file-inspection-diagnostic:pid=${initial.diagnosticPid}:fd=3:type=REG:name=text:match=permission-denied`;
            expect(initial.reasons).toEqual(state === 'unknown' ? [reason] : []);
            expect(observed.released).toBe(state === 'dead');
            expect(observed.retained).toBe(state !== 'dead');
            if (state !== 'unknown') {
                expect(initial.reads).toEqual(route === 'whole' ? ['whole', 'whole'] : ['whole', 'scoped', 'whole']);
                // Both the opening and closing list belong to the complete replacement catalog.
                let expectedProcessSamples = 2;
                if (route === 'scoped') {
                    expectedProcessSamples += 1;
                }
                if (state === 'dead') {
                    expectedProcessSamples += 1;
                }
                expect(initial.processSamples).toBe(expectedProcessSamples);
            }
        }
    );

    it
        .skipIf(process.getuid === undefined)
        .each(
            ['whole', 'scoped'].flatMap((route) =>
                [
                    'opening ps command',
                    'opening ps fields',
                    'closing ps command',
                    'closing ps fields',
                    'missing identity',
                    'whole command',
                    'whole fields',
                    'scoped command',
                    'scoped fields',
                    'parent command',
                    'parent fields',
                    'thrown command',
                ].map((failure) => ({ route, failure }))
            )
        )('keeps a Darwin $route diagnostic stable after $failure fails', ({ route, failure }) => {
        const root = fixture();
        chmodSync(root, 0o700);
        const program = `
            import childProcess from 'node:child_process';
            import os from 'node:os';
            import {syncBuiltinESMExports} from 'node:module';
            import {existsSync} from 'node:fs';
            const route=${JSON.stringify(route)},failure=${JSON.stringify(failure)};
            const uid=process.getuid(),pid=process.pid,missed=pid+100000;
            let diagnosed=false,userLists=0,failureReached=false;
            os.platform=()=> 'darwin';
            process.kill=()=>true;
            const entry=(pid)=>'p'+pid+'\\0\\nfcwd\\0tDIR\\0n/outside\\0\\n';
            const diagnostic=()=>{diagnosed=true;return 'p'+missed+'\\0\\nf3\\0tREG\\0nPermission denied\\0\\n'};
            const failed=(command)=>{failureReached=true;return {status:command?2:0,stdout:command?'':'malformed\\n',stderr:''}};
            childProcess.spawnSync=(command,args)=>{
                let stdout;
                if(command==='ps'){
                    if(args[0]==='-p'){
                        if(diagnosed&&failure==='missing identity')return failed(true);
                        stdout=uid+' S\\n';
                    }else if(args[1]==='pid=,ppid=,uid='){
                        if(failure==='parent command')return failed(true);
                        if(failure==='parent fields')return failed(false);
                        throw Error('unexpected successful parent list');
                    }else{
                        if(diagnosed){
                            userLists++;
                            const stage=userLists===1?'opening':'closing';
                            if(failure===stage+' ps command')return failed(true);
                            if(failure===stage+' ps fields')return failed(false);
                        }
                        stdout=pid+' '+uid+'\\n'+missed+' '+uid+'\\n';
                    }
                }else if(command==='lsof'){
                    const scoped=args.includes('-p');
                    if(!diagnosed){
                        stdout=route==='whole'?entry(pid)+diagnostic():scoped?diagnostic():entry(pid);
                    }else if(scoped){
                        if(failure==='scoped command')return failed(true);
                        if(failure==='scoped fields')return failed(false);
                        stdout=entry(missed);
                    }else{
                        if(failure==='whole command')return failed(true);
                        if(failure==='whole fields')return failed(false);
                        if(failure==='thrown command'){failureReached=true;throw Error('inspection unavailable')}
                        const missing=['missing identity','scoped command','scoped fields','parent command','parent fields'].includes(failure);
                        stdout=entry(pid)+(missing?'':entry(missed));
                    }
                }else throw Error('unexpected command '+command);
                return {status:0,stdout,stderr:''};
            };
            syncBuiltinESMExports();
            const {storageFileState}=await import(${JSON.stringify(guardPath)});
            const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
            const {areTransientProofReasons}=await import(${JSON.stringify(resolve('scripts/resourceGuardProofReasons.ts'))});
            const reasons=[];
            const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],reason=>reasons.push(reason))};
            const storage=createGuardStorage({root:${JSON.stringify(join(root, 'storage'))},token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
            const state=storageFileState([storage.tempDirectory],[],reason=>reasons.push(reason));
            const initial={state,reasons:[...reasons],diagnosticPid:missed,failureReached,transient:areTransientProofReasons(reasons)};
            diagnosed=false;userLists=0;failureReached=false;
            const released=await storage.release(true);
            console.log(JSON.stringify({initial,released,retained:existsSync(storage.tempDirectory)}));
        `;
        const observed = JSON.parse(
            execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                cwd: root,
                encoding: 'utf8',
                timeout: 10_000,
            })
        );
        expect(observed.initial).toEqual({
            state: 'unknown',
            reasons: [
                `lsof-${route === 'scoped' ? 'scoped-' : ''}fields-unusable:file-inspection-diagnostic:pid=${observed.initial.diagnosticPid}:fd=3:type=REG:name=text:match=permission-denied`,
            ],
            diagnosticPid: observed.initial.diagnosticPid,
            failureReached: true,
            transient: false,
        });
        expect(observed.released).toBe(false);
        expect(observed.retained).toBe(true);
    });

    // lsof lists a forked same-UID process, then is refused its files once it execs a set-user-ID
    // binary such as another guard's `ps`. Every simulated lsof call costs 100 ms. At the deadline
    // the process lists still name the departed process, so only the reason separates the rows.
    it.skipIf(process.getuid === undefined).each([
        { route: 'whole', departure: 'exited', ending: 'complete', state: 'dead', reason: 'none' },
        { route: 'whole', departure: 'changed UID', ending: 'complete', state: 'dead', reason: 'none' },
        { route: 'whole', departure: 'exited', ending: 'holder', state: 'alive', reason: 'none' },
        { route: 'whole', departure: 'exited', ending: 'deadline', state: 'unknown', reason: 'left' },
        { route: 'whole', departure: 'changed UID', ending: 'deadline', state: 'unknown', reason: 'left' },
        { route: 'whole', departure: 'stays', ending: 'deadline', state: 'unknown', reason: 'whole stable' },
        { route: 'scoped', departure: 'exited', ending: 'complete', state: 'dead', reason: 'none' },
        { route: 'scoped', departure: 'changed UID', ending: 'complete', state: 'dead', reason: 'none' },
        { route: 'scoped', departure: 'changed UID', ending: 'holder', state: 'alive', reason: 'none' },
        { route: 'scoped', departure: 'exited', ending: 'deadline', state: 'unknown', reason: 'exited' },
        { route: 'scoped', departure: 'changed UID', ending: 'deadline', state: 'unknown', reason: 'other UID' },
        { route: 'scoped', departure: 'stays', ending: 'deadline', state: 'unknown', reason: 'scoped stable' },
    ])(
        'classifies a Darwin $route refusal whose process $departure by the $ending observation',
        async ({ route, departure, ending, state, reason }) => {
            const root = fixture();
            chmodSync(root, 0o700);
            const program = `
                import childProcess from 'node:child_process';
                import os from 'node:os';
                import {syncBuiltinESMExports} from 'node:module';
                import {existsSync} from 'node:fs';
                const route=${JSON.stringify(route)},departure=${JSON.stringify(departure)},ending=${JSON.stringify(ending)};
                const uid=process.getuid(),pid=process.pid,missed=pid+100000;
                let now=0,refused=false,temp;
                const departed=()=>refused&&departure!=='stays';
                os.platform=()=> 'darwin';
                Date.now=()=>now;
                process.kill=(target)=>{
                    if(target===missed&&departed()&&departure==='exited'){
                        const error=Error('gone');
                        error.code='ESRCH';
                        throw error;
                    }
                    return true;
                };
                const entry=(owner,path)=>'p'+owner+'\\0\\nfcwd\\0tDIR\\0n'+path+'\\0\\n';
                // The record shape macOS lsof printed for a forked shell mid-exec of /bin/ps.
                const refusal=()=>{refused=true;return 'p'+missed+'\\0\\nftxt\\0nregion info error: Operation not permitted\\0\\nferr\\0nFD info error: Operation not permitted\\0\\n'};
                childProcess.spawnSync=(command,args)=>{
                    let stdout;
                    if(command==='ps'){
                        if(args[0]==='-p'){
                            if(Number(args[1])===missed&&departed()){
                                if(departure==='exited')return {status:1,stdout:'',stderr:''};
                                stdout='0 S\\n';
                            }else stdout=uid+' S\\n';
                        }else if(args[1]==='pid=,uid='){
                            stdout=pid+' '+uid+'\\n';
                            if(!departed()||ending==='deadline')stdout+=missed+' '+uid+'\\n';
                            else if(departure==='changed UID')stdout+=missed+' 0\\n';
                        }else throw Error('unexpected ps '+args.join(' '));
                    }else if(command==='lsof'){
                        now+=100;
                        const scoped=args.includes('-p');
                        if(scoped)stdout=refusal();
                        else if(route==='whole'&&(!refused||ending==='deadline'))stdout=entry(pid,'/outside')+refusal();
                        else stdout=entry(pid,departed()&&ending==='holder'?temp:'/outside');
                    }else throw Error('unexpected command '+command);
                    return {status:0,stdout,stderr:''};
                };
                syncBuiltinESMExports();
                const {storageFileState}=await import(${JSON.stringify(guardPath)});
                const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
                const {areTransientProofReasons}=await import(${JSON.stringify(resolve('scripts/resourceGuardProofReasons.ts'))});
                const reasons=[];
                const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],value=>reasons.push(value))};
                const storage=createGuardStorage({root:${JSON.stringify(join(root, 'storage'))},token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
                temp=storage.tempDirectory;
                const state=storageFileState([temp],[],value=>reasons.push(value));
                const initial={state,reasons:[...reasons],missed,transient:areTransientProofReasons(reasons)};
                now=0;
                const released=await storage.release(true);
                console.log(JSON.stringify({initial,released,retained:existsSync(temp)}));
            `;
            const observed: {
                initial: { state: string; reasons: string[]; missed: number; transient: boolean };
                released: boolean;
                retained: boolean;
            } = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 10_000,
                })
            );
            const missed = observed.initial.missed;
            const detail = `pid=${missed}:fd=txt:type=missing:name=text:match=operation-not-permitted`;
            const expectedReasons = new Map<string, string[]>([
                ['none', []],
                ['left', [`lsof-inspected-pid-left:${detail}`]],
                ['exited', [`lsof-missed-pid-exited:count=1:pid=${missed}`]],
                ['other UID', [`lsof-live-pid-missing:count=1:pid/uid/state=${missed}/0/S`]],
                ['whole stable', [`lsof-fields-unusable:file-inspection-diagnostic:${detail}`]],
                ['scoped stable', [`lsof-scoped-fields-unusable:file-inspection-diagnostic:${detail}`]],
            ]);
            expect(observed.initial.state).toBe(state);
            expect(observed.initial.reasons).toEqual(expectedReasons.get(reason));
            expect(observed.initial.transient).toBe(!['none', 'whole stable', 'scoped stable'].includes(reason));
            expect(observed.released).toBe(state === 'dead');
            expect(observed.retained).toBe(state !== 'dead');
        }
    );

    it.skipIf(process.getuid === undefined).each([
        { route: 'whole', second: 'live' },
        { route: 'whole', second: 'unknown' },
        { route: 'whole', second: 'departed-only' },
        { route: 'scoped', second: 'live' },
        { route: 'scoped', second: 'unknown' },
        { route: 'scoped', second: 'departed-only' },
    ] as const)(
        'prioritizes a Darwin $route $second refusal after a departed PID without reclaiming storage',
        async ({ route, second }) => {
            const root = fixture();
            chmodSync(root, 0o700);
            const program = `
                import childProcess from 'node:child_process';
                import os from 'node:os';
                import {syncBuiltinESMExports} from 'node:module';
                import {existsSync} from 'node:fs';
                const route=${JSON.stringify(route)},second=${JSON.stringify(second)};
                const uid=process.getuid(),pid=process.pid,departed=pid+100000;
                const liveOrUnknown=pid+100001,unknownTail=pid+100002;
                const hasSecond=second!=='departed-only';
                const unknownPids=[...(second==='unknown'?[liveOrUnknown]:[]),...(second==='live'?[unknownTail]:[])];
                const refusedPids=[departed,...(hasSecond?[liveOrUnknown]:[]),...(second==='live'?[unknownTail]:[])];
                let now=0,refused=false;
                const inspected=[];
                os.platform=()=> 'darwin';
                Date.now=()=>now;
                process.kill=(target,signal)=>{
                    if(signal===0&&refused&&refusedPids.includes(target)&&!inspected.includes(target))inspected.push(target);
                    if(target===departed&&refused){const error=Error('gone');error.code='ESRCH';throw error;}
                    return true;
                };
                const entry=(owner)=>'p'+owner+'\\0\\nfcwd\\0tDIR\\0n/outside\\0\\n';
                const refusal=(owner)=>{
                    if(owner===departed)return entry(owner).replace('fcwd\\0tDIR\\0n/outside','ftxt\\0nregion info error: Operation not permitted');
                    const fd=owner===unknownTail?'4':'3';
                    const name=owner===unknownTail?'no info':'Permission denied';
                    return 'p'+owner+'\\0\\nf'+fd+'\\0tREG\\0n'+name+'\\0\\n';
                };
                childProcess.spawnSync=(command,args)=>{
                    if(command==='ps'){
                        if(args[0]==='-p'){
                            const inspectedPid=Number(args[1]);
                            if(refused&&unknownPids.includes(inspectedPid))return {status:1,stdout:'',stderr:''};
                            return {status:0,stdout:uid+' S\\n',stderr:''};
                        }
                        if(args[1]==='pid=,uid='){
                            return {status:0,stdout:[pid,...refusedPids].map(value=>value+' '+uid).join('\\n')+'\\n',stderr:''};
                        }
                        throw Error('unexpected ps '+args.join(' '));
                    }
                    if(command==='lsof'){
                        now+=100;
                        const scoped=args.includes('-p');
                        let stdout;
                        if(route==='whole'||scoped){
                            refused=true;
                            stdout=entry(pid)+refusedPids.map(refusal).join('');
                        }else stdout=entry(pid);
                        return {status:0,stdout,stderr:''};
                    }
                    throw Error('unexpected command '+command);
                };
                syncBuiltinESMExports();
                const {storageFileState}=await import(${JSON.stringify(guardPath)});
                const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
                const {areTransientProofReasons}=await import(${JSON.stringify(resolve('scripts/resourceGuardProofReasons.ts'))});
                const reasons=[];
                const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],reason=>reasons.push(reason))};
                const storage=createGuardStorage({root:${JSON.stringify(join(root, 'storage'))},token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
                const state=storageFileState([storage.tempDirectory],[],reason=>reasons.push(reason));
                const initial={state,reasons:[...reasons],transient:areTransientProofReasons(reasons),inspected:[...inspected],departed,liveOrUnknown,unknownTail};
                now=0;
                const released=await storage.release(true);
                console.log(JSON.stringify({initial,released,retained:existsSync(storage.tempDirectory)}));
            `;
            const observed: {
                initial: {
                    state: string;
                    reasons: string[];
                    transient: boolean;
                    inspected: number[];
                    departed: number;
                    liveOrUnknown: number;
                    unknownTail: number;
                };
                released: boolean;
                retained: boolean;
            } = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 10_000,
                })
            );
            const { initial } = observed;
            const inspectedCount = { live: 3, unknown: 2, 'departed-only': 1 }[second];
            const expectedInspected = [initial.departed, initial.liveOrUnknown, initial.unknownTail].slice(
                0,
                inspectedCount
            );
            const departedDetail = `pid=${initial.departed}:fd=txt:type=missing:name=text:match=operation-not-permitted`;
            const stableDetail = `pid=${initial.liveOrUnknown}:fd=3:type=REG:name=text:match=permission-denied`;
            const noInspectionDiagnostic = expect.not.arrayContaining([
                expect.stringContaining('file-inspection-diagnostic'),
            ]);
            let expectedReasons = noInspectionDiagnostic;
            if (second !== 'departed-only') {
                expectedReasons = [
                    `lsof-${route === 'scoped' ? 'scoped-' : ''}fields-unusable:file-inspection-diagnostic:${stableDetail}`,
                ];
            } else if (route === 'whole') {
                expectedReasons = [`lsof-inspected-pid-left:${departedDetail}`];
            }
            expect(initial.state).toBe('unknown');
            expect(initial.inspected).toEqual(expectedInspected);
            expect(initial.transient).toBe(second === 'departed-only');
            expect(initial.reasons).toEqual(expectedReasons);
            expect(observed.released).toBe(false);
            expect(observed.retained).toBe(true);
        }
    );

    // Each newborn is first missed by a whole catalog and by its PID-scoped read, so only a later
    // whole catalog covers it. Every simulated lsof call costs 100 ms of the five-second deadline.
    it.skipIf(process.getuid === undefined).each([
        {
            scenario: 'successive newborns reach complete third catalog',
            ending: 'complete',
            secondSnapshot: 'live',
            state: 'dead',
            samples: 3,
            scopedSamples: 2,
            processSamples: 6,
        },
        {
            scenario: 'successive newborns reveal protected third-catalog borrower',
            ending: 'borrower',
            secondSnapshot: 'live',
            state: 'alive',
            samples: 3,
            scopedSamples: 2,
            processSamples: 5,
        },
        {
            scenario: 'a persistently missed third newborn retains at the deadline',
            ending: 'third newborn',
            secondSnapshot: 'live',
            state: 'unknown',
            samples: 25,
            scopedSamples: 25,
            processSamples: 50,
        },
        {
            scenario: 'successive newborns reach the original deadline',
            ending: 'deadline',
            secondSnapshot: 'live',
            state: 'unknown',
            samples: 3,
            scopedSamples: 2,
            processSamples: 5,
        },
        {
            scenario: 'second newborn has another UID',
            ending: 'complete',
            secondSnapshot: 'wrong UID',
            state: 'unknown',
            samples: 2,
            scopedSamples: 1,
            processSamples: 4,
        },
        {
            scenario: 'second newborn in the undetermined state is inspected',
            ending: 'complete',
            secondSnapshot: 'unknown state',
            state: 'dead',
            samples: 3,
            scopedSamples: 2,
            processSamples: 6,
        },
        {
            scenario: 'second newborn snapshot is denied',
            ending: 'complete',
            secondSnapshot: 'denied',
            state: 'unknown',
            samples: 2,
            scopedSamples: 1,
            processSamples: 4,
        },
    ] as const)(
        'bounds successive Darwin PID arrivals for $scenario',
        ({ ending, secondSnapshot, state, samples, scopedSamples, processSamples }) => {
            const root = fixture();
            chmodSync(root, 0o700);
            const temp = join(root, 'tmp');
            const program = `
                import childProcess from 'node:child_process';
                import os from 'node:os';
                import {syncBuiltinESMExports} from 'node:module';
                const ending=${JSON.stringify(ending)},secondSnapshot=${JSON.stringify(secondSnapshot)};
                const uid=process.getuid(),pid=process.pid,firstPid=pid+100000,secondPid=pid+100001,thirdPid=pid+100002;
                const temp=${JSON.stringify(temp)};
                let fileSamples=0,scopedSamples=0,processSamples=0,now=0;
                const timeouts=[],accountPids=[],catalogPids=[],snapshotPids=[];
                os.platform=()=> 'darwin';
                Date.now=()=>now;
                process.kill=()=>true;
                childProcess.spawnSync=(command,args,options)=>{
                    timeouts.push({command,timeout:options.timeout});
                    if(command==='ps'&&args[0]==='-p'){
                        const inspected=Number(args[1]);
                        snapshotPids.push(inspected);
                        if(inspected===secondPid&&secondSnapshot==='denied')return {status:1,stdout:'',stderr:'denied'};
                        const user=inspected===secondPid&&secondSnapshot==='wrong UID'?uid+1:uid;
                        const state=inspected===secondPid&&secondSnapshot==='unknown state'?'?':'S';
                        return {status:0,stdout:user+' '+state+'\\n',stderr:''};
                    }
                    if(command==='ps'){
                        processSamples++;
                        const accounts=[
                            [pid],[pid,firstPid],[pid,firstPid],[pid,firstPid,secondPid],
                            [pid,firstPid,secondPid],
                            ending==='third newborn'?[pid,firstPid,secondPid,thirdPid]:[pid,firstPid,secondPid],
                        ];
                        const pids=accounts[Math.min(processSamples,accounts.length)-1];
                        accountPids.push(pids);
                        return {status:0,stdout:pids.map(value=>value+' '+uid).join('\\n')+'\\n',stderr:''};
                    }
                    if(command==='lsof'&&args.includes('-p')){
                        // The PID-scoped read omits the newborn too and lists nothing.
                        scopedSamples++;
                        now+=100;
                        return {status:1,stdout:'',stderr:''};
                    }
                    if(command==='lsof'){
                        fileSamples++;
                        now+=ending==='deadline'&&fileSamples===3?4800:100;
                        const pids=fileSamples===1?[pid]:fileSamples===2?[pid,firstPid]:[pid,firstPid,secondPid];
                        catalogPids.push(pids);
                        const stdout=pids.map(value=>{
                            const path=ending==='borrower'&&fileSamples===3&&value===secondPid?temp:'/outside';
                            return 'p'+value+'\\0\\nfcwd\\0tDIR\\0n'+path+'\\0\\n';
                        }).join('');
                        return {status:0,stdout,stderr:''};
                    }
                    throw new Error('unexpected command '+command);
                };
                syncBuiltinESMExports();
                const {storageFileState}=await import(${JSON.stringify(guardPath)});
                const reasons=[];
                const result=storageFileState([temp],[],reason=>reasons.push(reason));
                console.log(JSON.stringify({result,reasons,fileSamples,scopedSamples,processSamples,timeouts,accountPids,catalogPids,snapshotPids,pid,firstPid,secondPid,thirdPid,uid}));
            `;
            const observed: {
                result: string;
                reasons: string[];
                fileSamples: number;
                scopedSamples: number;
                processSamples: number;
                timeouts: { command: string; timeout: number }[];
                accountPids: number[][];
                catalogPids: number[][];
                snapshotPids: number[];
                pid: number;
                firstPid: number;
                secondPid: number;
                thirdPid: number;
                uid: number;
            } = JSON.parse(
                execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                    cwd: root,
                    encoding: 'utf8',
                    timeout: 10_000,
                })
            );
            const { pid, firstPid, secondPid, thirdPid, uid } = observed;
            const thirdAccounts =
                ending === 'third newborn' ? [pid, firstPid, secondPid, thirdPid] : [pid, firstPid, secondPid];
            const expectedAccounts = [
                [pid],
                [pid, firstPid],
                [pid, firstPid],
                [pid, firstPid, secondPid],
                [pid, firstPid, secondPid],
                thirdAccounts,
            ];
            const expectedCatalogs = [[pid], [pid, firstPid], [pid, firstPid, secondPid]];
            expect(observed.result).toBe(state);
            expect(observed.fileSamples).toBe(samples);
            expect(observed.scopedSamples).toBe(scopedSamples);
            expect(observed.processSamples).toBe(processSamples);
            expect(observed.accountPids).toEqual(
                Array.from({ length: processSamples }, (_, index) => expectedAccounts[Math.min(index, 5)])
            );
            expect(observed.catalogPids).toEqual(
                Array.from({ length: samples }, (_, index) => expectedCatalogs[Math.min(index, 2)])
            );
            // Every observation after the first two samples the persistently missed third newborn.
            const thirdSnapshots = ending === 'third newborn' ? scopedSamples - 2 : 0;
            expect(observed.snapshotPids).toEqual([
                firstPid,
                secondPid,
                ...Array.from({ length: thirdSnapshots }, () => thirdPid),
            ]);
            expect(
                observed.timeouts.filter((sample) => sample.command === 'lsof').map((sample) => sample.timeout)
            ).toEqual(Array.from({ length: samples + scopedSamples }, (_, index) => 5000 - index * 100));
            let expectedReason: string | undefined;
            if (ending === 'deadline') {
                // Expiry names the newborn the last observation left uncovered.
                expectedReason = `lsof-live-pid-missing:count=1:pid/uid/state=${secondPid}/${uid}/S`;
            }
            if (ending === 'third newborn') {
                expectedReason = `lsof-live-pid-missing:count=1:pid/uid/state=${thirdPid}/${uid}/S`;
            }
            if (secondSnapshot === 'wrong UID') {
                expectedReason = `lsof-live-pid-missing:count=1:pid/uid/state=${secondPid}/${uid + 1}/S`;
            }
            if (secondSnapshot === 'denied') {
                expectedReason = `lsof-live-pid-missing:count=1:pid/uid/state=${secondPid}/unknown/unknown`;
            }
            expect(observed.reasons).toEqual(expectedReason === undefined ? [] : [expectedReason]);
        }
    );

    it.skipIf(process.getuid === undefined).each([
        { scenario: 'complete current coverage', gap: false, expectedStates: ['dead', 'dead', 'dead'] },
        { scenario: 'new uncovered live PID', gap: true, expectedStates: ['unknown'] },
    ] as const)('requires fresh startup recovery proof for $scenario', ({ gap, expectedStates }) => {
        const root = fixture();
        const program = `
            import childProcess from 'node:child_process';
            import os from 'node:os';
            import {syncBuiltinESMExports} from 'node:module';
            import {randomUUID} from 'node:crypto';
            import {existsSync,readFileSync,readdirSync} from 'node:fs';
            import {join} from 'node:path';
            const gap=${gap},uid=process.getuid(),pid=process.pid,newPid=pid+100000,newerPid=pid+100001;
            const storageRoot=${JSON.stringify(join(root, 'storage'))};
            let fileSamples=0,processSamples=0,now=0;
            const timeouts=[],proofPaths=[],accountPids=[],catalogPids=[];
            os.platform=()=> 'darwin';
            Date.now=()=>now;
            process.kill=()=>true;
            childProcess.spawnSync=(command,args,options)=>{
                timeouts.push({command,timeout:options.timeout});
                let stdout;
                if(command==='ps'){
                    if(args[0]==='-p')stdout=uid+' S\\n';
                    else {
                        processSamples++;
                        const pids=[pid];
                        if((gap&&processSamples>=3)||(!gap&&processSamples>=4))pids.push(newPid);
                        if(!gap&&processSamples>=6)pids.push(newerPid);
                        accountPids.push(pids);
                        stdout=pids.map(value=>value+' '+uid).join('\\n')+'\\n';
                    }
                }else if(command==='lsof'&&args.includes('-p')){
                    // The PID-scoped read omits the newborn too and lists nothing.
                    now+=100;
                    return {status:1,stdout:'',stderr:''};
                }else if(command==='lsof'){
                    fileSamples++;
                    now+=100;
                    const covered=gap||fileSamples<=2?[pid]:fileSamples===3?[pid,newPid]:[pid,newPid,newerPid];
                    catalogPids.push(covered);
                    stdout=covered.map(value=>'p'+value+'\\0\\nfcwd\\0tDIR\\0n/outside\\0\\n').join('');
                }else throw new Error('unexpected command '+command);
                return {status:0,stdout,stderr:''};
            };
            syncBuiltinESMExports();
            const {storageFileState}=await import(${JSON.stringify(guardPath)});
            const {createGuardStorage,recoverGuardStorage}=await import(${JSON.stringify(storagePath)});
            const reasons=[],states=[];
            const ports={
                identityState:()=> 'dead',
                sessionState:(_owner,original,current=original)=>{
                    proofPaths.push({original,current});
                    const state=storageFileState([original,current],[],reason=>reasons.push(reason));
                    states.push(state);
                    return state;
                },
            };
            const originalToken=randomUUID();
            const storage=createGuardStorage({root:storageRoot,token:originalToken,owner:${JSON.stringify(fakeOwner)},ports});
            const proofBeforeRecovery=storageFileState([storage.tempDirectory],[]);
            recoverGuardStorage(storageRoot,ports,${JSON.stringify(fakeReclaimer)});
            const originalRetained=existsSync(storage.tempDirectory);
            const ownerPath=join(storageRoot,originalToken,'owner.json');
            const originalOwner=existsSync(ownerPath)?JSON.parse(readFileSync(ownerPath,'utf8')):undefined;
            const claims=readdirSync(join(storageRoot,'.claims')).flatMap(token=>{
                const claim=join(storageRoot,'.claims',token);
                return readdirSync(claim).filter(name=>name!=='claim.json').map(name=>{
                    const path=join(claim,name);
                    return {name,owner:JSON.parse(readFileSync(join(path,'owner.json'),'utf8'))};
                });
            });
            console.log(JSON.stringify({proofBeforeRecovery,states,reasons,fileSamples,processSamples,timeouts,proofPaths,accountPids,catalogPids,originalRetained,originalOwner,claims,pid,newPid,newerPid,uid,originalToken}));
        `;
        const observed: {
            proofBeforeRecovery: string;
            states: string[];
            reasons: string[];
            fileSamples: number;
            processSamples: number;
            timeouts: { command: string; timeout: number }[];
            proofPaths: { original: string; current: string }[];
            accountPids: number[][];
            catalogPids: number[][];
            originalRetained: boolean;
            originalOwner?: { token: string };
            claims: { name: string; owner: { token: string } }[];
            pid: number;
            newPid: number;
            newerPid: number;
            uid: number;
            originalToken: string;
        } = JSON.parse(
            execFileSync(process.execPath, ['--input-type=module', '-e', program], {
                cwd: root,
                encoding: 'utf8',
                timeout: 10_000,
            })
        );
        expect(observed.proofBeforeRecovery).toBe('dead');
        expect(observed.states).toEqual(expectedStates);
        expect(observed.reasons).toEqual(
            gap ? [`lsof-live-pid-missing:count=1:pid/uid/state=${observed.newPid}/${observed.uid}/S`] : []
        );
        // A persistent gap retakes a whole catalog and a scoped read per observation until the
        // recovery proof's own five-second deadline expires.
        expect(observed.fileSamples).toBe(gap ? 26 : 6);
        expect(observed.processSamples).toBe(gap ? 52 : 12);
        const { pid, newPid, newerPid } = observed;
        let expectedAccountPids = [
            [pid],
            [pid],
            [pid],
            [pid, newPid],
            [pid, newPid],
            [pid, newPid, newerPid],
            ...Array.from({ length: 6 }, () => [pid, newPid, newerPid]),
        ];
        let expectedCatalogPids = [
            [pid],
            [pid],
            [pid, newPid],
            [pid, newPid, newerPid],
            [pid, newPid, newerPid],
            [pid, newPid, newerPid],
        ];
        let expectedLsofTimeouts = [5000, 5000, 4900, 4800, 4700, 4600, 5000, 5000];
        if (gap) {
            expectedAccountPids = [[pid], [pid], ...Array.from({ length: 50 }, () => [pid, newPid])];
            expectedCatalogPids = Array.from({ length: 26 }, () => [pid]);
            expectedLsofTimeouts = [5000, ...Array.from({ length: 50 }, (_, index) => 5000 - index * 100)];
        }
        expect(observed.accountPids).toEqual(expectedAccountPids);
        expect(observed.catalogPids).toEqual(expectedCatalogPids);
        expect(observed.timeouts.filter((sample) => sample.command === 'lsof').map((sample) => sample.timeout)).toEqual(
            expectedLsofTimeouts
        );
        expect(observed.proofPaths).toHaveLength(gap ? 1 : 3);
        expect(observed.proofPaths[0]?.current).toBe(observed.proofPaths[0]?.original);
        if (!gap) {
            expect(observed.proofPaths[1]?.current).toBe(observed.proofPaths[1]?.original);
            expect(observed.proofPaths[2]?.current).toContain('/.claims/');
            expect(observed.proofPaths[2]?.current).not.toBe(observed.proofPaths[2]?.original);
        }
        expect(observed.originalRetained).toBe(gap);
        expect(observed.originalOwner?.token).toBe(gap ? observed.originalToken : undefined);
        expect(observed.claims).toEqual([]);
    });

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'valid replacement reclaims', omissions: 1, persistent: false, consumer: false, released: true },
        { scenario: 'third observation reclaims', omissions: 2, persistent: false, consumer: false, released: true },
        { scenario: 'third live consumer retains', omissions: 2, persistent: false, consumer: true, released: false },
        {
            scenario: 'live consumer replacement retains',
            omissions: 1,
            persistent: false,
            consumer: true,
            released: false,
        },
        {
            scenario: 'persistent missing type retains',
            omissions: 3,
            persistent: true,
            consumer: false,
            released: false,
        },
    ])(
        'takes bounded fresh file proof for a missing descriptor type: $scenario',
        async ({ omissions, persistent, consumer, released }) => {
            const root = fixture();
            const bin = join(root, 'bin');
            mkdirSync(bin);
            const count = join(root, 'samples');
            const utility = join(bin, 'lsof');
            writeFileSync(
                utility,
                `#!/bin/sh\nif ${persistent ? 'true' : `[ ! -e '${count}' ] || [ $(/usr/bin/wc -l < '${count}') -lt ${omissions} ]`}; then\n echo incomplete >> '${count}'\n printf 'p1\\0\\nf3\\0n/not-owned\\0\\n'\nelse\n echo complete >> '${count}'\n exec /usr/sbin/lsof "$@"\nfi\n`
            );
            chmodSync(utility, 0o700);
            const resultPath = join(root, 'result.json');
            const diagnosticPath = join(root, 'proof-diagnostic.json');
            const program = `
            const {writeFileSync,existsSync,readdirSync}=await import('node:fs');
            const {join}=await import('node:path');
            const {spawn}=await import('node:child_process');
            const {createGuardStorage}=await import(${JSON.stringify(storagePath)});
            const {storageFileState}=await import(${JSON.stringify(guardPath)});
            const reasons=[];const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],reason=>reasons.push(reason))};
            const storage=createGuardStorage({root:${JSON.stringify(join(root, 'storage'))},token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
            let holder;let closed;
            try {
                if(${consumer}) {
                    holder=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:storage.tempDirectory,stdio:'ignore'});
                    closed=new Promise(resolve=>holder.once('close',resolve));
                    await new Promise((resolve,reject)=>{holder.once('spawn',resolve);holder.once('error',reject)});
                }
                const released=await storage.release(true);
                const claimsRoot=${JSON.stringify(join(root, 'storage', '.claims'))};
                const claimPayloads=readdirSync(claimsRoot).flatMap(claim=>readdirSync(join(claimsRoot,claim)).filter(name=>name!=='claim.json')).length;
                writeFileSync(${JSON.stringify(resultPath)},JSON.stringify({released,exists:existsSync(storage.tempDirectory),claimPayloads}));
                writeFileSync(${JSON.stringify(diagnosticPath)},JSON.stringify(reasons));
            } finally {if(holder){holder.kill('SIGKILL');await closed}}
        `;
            const supervisor = spawn(process.execPath, ['--input-type=module', '-e', program], {
                cwd: root,
                stdio: 'ignore',
                env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            });
            if (supervisor.pid === undefined) {
                throw new Error('missing-type proof fixture did not start');
            }
            childPids.add(supervisor.pid);
            await waitUntil(() => existsSync(resultPath) && !isAlive(supervisor.pid ?? -1));
            expect(JSON.parse(readFileSync(resultPath, 'utf8')), readFileSync(diagnosticPath, 'utf8')).toEqual({
                released,
                exists: !released,
                claimPayloads: 0,
            });
            const samples = readFileSync(count, 'utf8').trim().split('\n');
            expect(samples.slice(0, omissions)).toEqual(Array.from({ length: omissions }, () => 'incomplete'));
            if (!persistent) {
                expect(samples[omissions]).toBe('complete');
            }
            if (released) {
                // Busy hosts can need further fresh catalogs; only complete ones may follow.
                expect(samples.length).toBeGreaterThanOrEqual(omissions + 2);
                expect(samples.slice(omissions).every((sample) => sample === 'complete')).toBe(true);
            } else if (persistent) {
                // A persistent race shape takes fresh catalogs until the proof deadline.
                expect(samples.length).toBeGreaterThan(omissions);
                expect(samples.every((sample) => sample === 'incomplete')).toBe(true);
                expect(readFileSync(diagnosticPath, 'utf8')).toContain('lsof-fields-unusable:descriptor-type-missing');
            } else {
                // The consumer retains on the first wholly valid catalog. A busy host can discard
                // racing catalogs before that one, but only complete catalogs may follow.
                expect(samples.length).toBeGreaterThanOrEqual(omissions + 1);
                expect(samples.slice(omissions).every((sample) => sample === 'complete')).toBe(true);
            }
        },
        15_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'reclaims storage after an unreaped same-UID consumer has exited',
        async () => {
            const root = fixture();
            const ports: StorageRecoveryPorts = {
                identityState: () => 'dead',
                sessionState: (_owner, original, current = original) => storageFileState([original, current], []),
            };
            const storage = ownedStorage(join(root, 'storage'), ports);
            const marker = join(root, 'unreaped.pid');
            const owner = spawn(
                process.execPath,
                [
                    '-e',
                    `const child=require('node:child_process').spawn(process.execPath,['-e',"require('node:fs').openSync('held','w');process.exit(0)"],{cwd:${JSON.stringify(storage.tempDirectory)},stdio:'ignore'});require('node:fs').writeFileSync(${JSON.stringify(marker)},String(child.pid));Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,8000)`,
                ],
                { cwd: root, stdio: 'ignore' }
            );
            if (owner.pid === undefined) {
                throw new Error('unreaped consumer parent did not start');
            }
            childPids.add(owner.pid);
            await waitUntil(() => existsSync(marker));
            const pid = Number(readFileSync(marker, 'utf8'));
            childPids.add(pid);
            await waitUntil(() => {
                const snapshot = execFileSync('ps', ['-p', String(pid), '-o', 'uid=,stat='], { encoding: 'utf8' });
                return new RegExp(`^\\s*${process.getuid?.()}\\s+Z`).test(snapshot);
            });
            expect(isAlive(pid)).toBe(true);
            expect(existsSync(join(storage.tempDirectory, 'held'))).toBe(true);
            expect(await storage.release(true)).toBe(true);
            expect(existsSync(storage.tempDirectory)).toBe(false);
        },
        15_000
    );

    it.skipIf(process.platform !== 'linux')(
        'reclaims native Linux storage after the last file-using thread exits unreaped',
        async () => {
            const root = fixture();
            const ports: StorageRecoveryPorts = {
                identityState: () => 'dead',
                sessionState: (_owner, original, current = original) =>
                    storageFileState([original, current], [], () => {}, process.pid),
            };
            const storage = ownedStorage(join(root, 'storage'), ports);
            const program = [
                'import os, sys',
                'temp = sys.stdin.readline().rstrip("\\n")',
                'pid = os.fork()',
                'if pid == 0:',
                '    os.chdir(temp)',
                '    fd = os.open("held", os.O_CREAT | os.O_WRONLY, 0o600)',
                '    os.write(fd, b"released on exit")',
                '    os._exit(0)',
                'print(pid, flush=True)',
                'sys.stdin.readline()',
                'os.waitpid(pid, 0)',
            ].join('\n');
            const owner = spawn('python3', ['-c', program], {
                cwd: root,
                env: { PATH: process.env.PATH },
                stdio: ['pipe', 'pipe', 'ignore'],
            });
            let startupError: Error | undefined;
            owner.on('error', (error) => {
                startupError = error;
            });
            let closed = false;
            owner.on('close', () => {
                closed = true;
            });
            owner.stdin.on('error', () => {});
            let output = '';
            owner.stdout.on('data', (chunk: Buffer) => {
                output += chunk.toString();
            });
            if (owner.pid !== undefined) {
                childPids.add(owner.pid);
            }
            try {
                owner.stdin.write(`${storage.tempDirectory}\n`);
                await waitUntil(() => {
                    if (startupError !== undefined) {
                        throw startupError;
                    }
                    return /^\d+\n$/.test(output);
                });
                expect(startupError).toBeUndefined();
                expect(owner.pid).toBeDefined();
                const pid = Number(output.trim());
                expect(Number.isSafeInteger(pid)).toBe(true);
                await waitUntil(() => {
                    const snapshot = parseLinuxFileSnapshot(readFileSync(`/proc/${pid}/status`, 'utf8'));
                    return snapshot?.state === 'Z' && snapshot.threads === 1;
                });
                const snapshot = parseLinuxFileSnapshot(readFileSync(`/proc/${pid}/status`, 'utf8'));
                expect(snapshot).toEqual({
                    pid,
                    tgid: pid,
                    state: 'Z',
                    threads: 1,
                    uids: Array(4).fill(process.getuid?.()),
                });
                expect(isAlive(pid)).toBe(true);
                expect(existsSync(join(storage.tempDirectory, 'held'))).toBe(true);
                expect(await storage.release(true)).toBe(true);
                expect(existsSync(storage.tempDirectory)).toBe(false);
            } finally {
                owner.stdin.end('reap\n');
                await waitUntil(() => closed);
                if (owner.pid !== undefined) {
                    childPids.delete(owner.pid);
                }
            }
        },
        20_000
    );

    it('admits only complete same-UID evidence and retains ambiguous or observed cross-UID owners', () => {
        const output = '10 501\n11 501\n12 0\n';
        expect(sameUserProcessIds(output, 501, 10, [11])).toEqual([10, 11]);
        expect(sameUserProcessIds(output, 501, 10, [12])).toBeUndefined();
        expect(sameUserProcessIds('10 501\n11 ?\n', 501, 10, [11])).toBeUndefined();
        expect(sameUserProcessIds('11 501\n', 501, 10, [])).toBeUndefined();
        expect(sameUserProcessIds('10 501\n10 501\n', 501, 10, [])).toBeUndefined();
        expect(sameUserProcessIds('', 501, 10, [])).toBeUndefined();
    });

    it.skipIf(process.platform !== 'darwin').each([
        { route: 'local release', consumer: true, missing: false },
        { route: 'startup recovery', consumer: true, missing: false },
        { route: 'unrelated newborn', consumer: false, missing: false },
        { route: 'missing replacement', consumer: false, missing: true },
    ])(
        'checks a borrower born during final file inspection: $route',
        async ({ route, consumer, missing }) => {
            const root = fixture();
            const storageRoot = join(root, 'storage');
            const bin = join(root, 'bin');
            const marker = join(root, 'borrower.json');
            const count = join(root, 'catalog-count');
            const processSamples = join(root, 'process-samples.jsonl');
            mkdirSync(bin, { mode: 0o700 });
            const outside = join(root, 'outside');
            mkdirSync(outside, { mode: 0o700 });
            writeFileSync(join(bin, 'package.json'), '{}\n', { mode: 0o600 });
            // Owner identity is controlled; same-UID process discovery and the detached
            // writer are real. The catalog intentionally freezes before the writer starts.
            const borrowerProgram = `const fs=require('node:fs');const fd=fs.openSync('held','w');fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,cwd:process.cwd()}));setInterval(()=>fs.writeSync(fd,'x'),20);`;
            writeFileSync(
                join(bin, 'lsof'),
                `#!${process.execPath}
const {execFileSync,spawn}=require('node:child_process');
const fs=require('node:fs');const {join}=require('node:path');
const countPath=${JSON.stringify(count)},marker=${JSON.stringify(marker)};
const count=fs.existsSync(countPath)?Number(fs.readFileSync(countPath,'utf8'))+1:1;
fs.writeFileSync(countPath,String(count));
const uid=process.getuid();let catalog='';
const args=process.argv.slice(2);const requested=args.includes('-p')?args[args.indexOf('-p')+1].split(',').map(Number):undefined;
for(const row of execFileSync('/bin/ps',['-axo','pid=,uid='],{encoding:'utf8'}).trim().split('\\n')){
 const [pid,user]=row.trim().split(/\\s+/).map(Number);
 if(requested!==undefined&&!requested.includes(pid))continue;
 if(user===uid){let path='/';if(fs.existsSync(marker)){const borrower=JSON.parse(fs.readFileSync(marker,'utf8'));if(pid===borrower.pid){if(${missing})continue;path=borrower.cwd;}}
 catalog+='p'+pid+'\\0\\nfcwd\\0tDIR\\0n'+path+'\\0\\n';}
}
if(count===${route === 'startup recovery' ? 3 : 2}){
 const claims=join(${JSON.stringify(storageRoot)},'.claims');
 const claim=join(claims,fs.readdirSync(claims)[0]);
 const run=fs.readdirSync(claim).find(name=>name!=='claim.json');
 const child=spawn(process.execPath,['-e',${JSON.stringify(borrowerProgram)}],{cwd:${consumer ? "join(claim,run,'tmp')" : JSON.stringify(outside)},detached:true,stdio:'ignore',env:{PATH:process.env.PATH}});child.unref();
 const deadline=Date.now()+3000;while(!fs.existsSync(marker)&&Date.now()<deadline)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
 if(!fs.existsSync(marker))process.exit(88);
}
process.stdout.write(catalog);
`,
                { mode: 0o700 }
            );
            writeFileSync(
                join(bin, 'ps'),
                `#!${process.execPath}
const {execFileSync}=require('node:child_process');const fs=require('node:fs');
if(process.argv[2]==='-axo'){
 const marker=${JSON.stringify(marker)};const ids=[${process.pid}];
 if(fs.existsSync(marker))ids.push(JSON.parse(fs.readFileSync(marker,'utf8')).pid);
 const output=execFileSync('/bin/ps',['-p',ids.join(','),'-o',process.argv[3]],{encoding:'utf8'});
 fs.appendFileSync(${JSON.stringify(processSamples)},JSON.stringify({catalogCount:fs.existsSync(${JSON.stringify(count)})?Number(fs.readFileSync(${JSON.stringify(count)},'utf8')):0,pids:output.trim().split('\\n').map(row=>Number(row.trim().split(/\\s+/)[0]))})+'\\n');
 process.stdout.write(output);
}else process.stdout.write(execFileSync('/bin/ps',process.argv.slice(2),{encoding:'utf8'}));
`,
                { mode: 0o700 }
            );
            const ports: StorageRecoveryPorts = {
                identityState: () => 'dead',
                sessionState: (_owner, original, current = original) => storageFileState([original, current], []),
            };
            const storage = ownedStorage(storageRoot, ports);
            const identity = statSync(dirname(storage.tempDirectory)).ino;
            const previousPath = process.env.PATH;
            process.env.PATH = `${bin}:${previousPath}`;
            try {
                let released = false;
                if (route !== 'startup recovery') {
                    released = await storage.release(true);
                } else {
                    recoverGuardStorage(storageRoot, ports, fakeReclaimer);
                }
                const borrower: { pid: number; cwd: string } = JSON.parse(readFileSync(marker, 'utf8'));
                childPids.add(borrower.pid);
                expect(isAlive(borrower.pid)).toBe(true);
                const samples: { catalogCount: number; pids: number[] }[] = readFileSync(processSamples, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line));
                expect(samples[0]?.pids).toEqual([process.pid]);
                expect(
                    samples.find((sample) => sample.catalogCount === (route === 'startup recovery' ? 3 : 2))?.pids
                ).toContain(borrower.pid);
                const reclaimable = !consumer && !missing;
                expect(released).toBe(reclaimable);
                const observedCatalogs = Number(readFileSync(count, 'utf8'));
                if (route !== 'startup recovery') {
                    // A persistent omission takes fresh catalogs until the proof deadline.
                    if (missing) {
                        expect(observedCatalogs).toBeGreaterThan(3);
                    } else {
                        expect(observedCatalogs).toBe(3);
                    }
                }
                const held = join(borrower.cwd, 'held');
                await waitUntil(() => existsSync(held) && statSync(held).size > 0);
                const written = statSync(held).size;
                await waitUntil(() => statSync(held).size > written);
                const payloads = claimPayloads(storageRoot);
                if (reclaimable) {
                    expect(payloads).toHaveLength(0);
                    expect(existsSync(storage.tempDirectory)).toBe(false);
                    await kill(borrower.pid);
                    return;
                }
                expect(payloads).toHaveLength(1);
                const payload = payloads[0];
                if (payload === undefined) {
                    throw new Error('retained claim payload missing');
                }
                expect(statSync(payload).ino).toBe(identity);
                if (consumer) {
                    expect(borrower.cwd).toBe(join(payload, 'tmp'));
                } else {
                    expect(borrower.cwd).toBe(outside);
                }
                recoverGuardStorage(storageRoot, ports, fakeReclaimer);
                expect(existsSync(held)).toBe(true);
                await kill(borrower.pid);
                recoverGuardStorage(storageRoot, ports, fakeReclaimer);
                expect(existsSync(payload)).toBe(false);
            } finally {
                process.env.PATH = previousPath;
            }
        },
        20_000
    );

    // Darwin census fixtures. The fake `ps` limits discovery to this runner and the named
    // residents (`call` counts process listings) and may override their state samples. The
    // fake `lsof` logs whole and PID-scoped reads; `whole` numbers the whole catalogs. Both
    // read their values as `fixture` from fixture.json beside them, never from generated source.
    // Scenario code may append to `fixture.events` to prove which branch actually ran.
    function darwinCensusFixture(
        root: string,
        values: Record<string, unknown>,
        scripts: { listed: string; afterListing?: string; sample?: string; lsof: string }
    ): { bin: string; reads: () => string[]; events: () => string[] } {
        const bin = join(root, 'bin');
        const log = join(root, 'lsof-reads');
        const events = join(root, 'fixture-events');
        mkdirSync(bin, { mode: 0o700 });
        writeFileSync(join(bin, 'package.json'), '{}\n', { mode: 0o600 });
        writeFileSync(
            join(bin, 'fixture.json'),
            JSON.stringify({
                starts: Object.fromEntries(childStarts),
                ...values,
                runner: process.pid,
                calls: join(root, 'ps-calls'),
                log,
                events,
            }),
            { mode: 0o600 }
        );
        // The fake tools run on every census invocation, so a process they signal may have exited
        // and its PID been reused. `signalOnce` signals a PID at most once per fixture, after a
        // marker records the request, and only while its start still matches `fixture.starts`
        // (each registered process's start, see childPids); otherwise it exits 4 without signalling.
        // `forkAndExit` signals a forking holder (see startForkingHolder) and waits until it has
        // recorded its child and exited; `forkAndZombie` waits until an unreaped holder has recorded
        // its child and become a zombie; `handOff` waits until a live holder has recorded its heir.
        const prologue = `const fs=require('node:fs');const fixture=JSON.parse(fs.readFileSync(require('node:path').join(__dirname,'fixture.json'),'utf8'));
const signalOnce=(pid,signal)=>{const marker=require('node:path').join(__dirname,'signalled-'+pid+'-'+signal);if(fs.existsSync(marker))return;
 const sample=require('node:child_process').spawnSync('/bin/ps',['-o','lstart=','-p',String(pid)],{encoding:'utf8'});
 if(sample.status!==0||sample.stdout.trim()!==fixture.starts[pid]){process.stderr.write('fixture-signal-refused:pid='+pid+':start-mismatch\\n');process.exit(4)}
 fs.writeFileSync(marker,signal,{flag:'wx'});process.kill(pid,signal);};
const forkAndExit=()=>{signalOnce(fixture.holder,'SIGUSR1');const deadline=Date.now()+3000;let gone=false;
 while(Date.now()<deadline&&!gone){try{process.kill(fixture.holder,0)}catch(error){gone=error.code==='ESRCH'&&fs.existsSync(fixture.childPath)}if(!gone)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}
 if(!gone)process.exit(3);};
const forkAndZombie=()=>{signalOnce(fixture.holder,'SIGUSR1');const deadline=Date.now()+3000;let zombie=false;
 while(Date.now()<deadline&&!zombie){zombie=fs.existsSync(fixture.childPath)&&/^\\s*Z/.test(require('node:child_process').execFileSync('/bin/ps',['-o','stat=','-p',String(fixture.holder)],{encoding:'utf8'}));if(!zombie)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}
 if(!zombie)process.exit(3);fs.appendFileSync(fixture.events,'zombie\\n');};
const handOff=(signal)=>{signalOnce(fixture.holder,signal);const deadline=Date.now()+3000;let ready=false;
 while(Date.now()<deadline&&!ready){ready=fs.existsSync(fixture.childPath)&&(signal!=='SIGHUP'||require('node:child_process').execFileSync('/bin/ps',['-o','ppid=','-p',fs.readFileSync(fixture.childPath,'utf8')],{encoding:'utf8'}).trim()==='1');if(!ready)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}
 if(!ready)process.exit(3);};`;
        writeFileSync(
            join(bin, 'ps'),
            `#!${process.execPath}
${prologue}
const {execFileSync}=require('node:child_process');
const args=process.argv.slice(2);
if(args[0]==='-axo'){
 const call=fs.existsSync(fixture.calls)?Number(fs.readFileSync(fixture.calls,'utf8'))+1:1;
 fs.writeFileSync(fixture.calls,String(call));
 // Like the real process list, list only processes that still exist, including other accounts'.
 const live=(pid)=>{try{process.kill(pid,0);return true}catch(error){return error.code==='EPERM'}};
 const ids=[fixture.runner,...(${scripts.listed})].filter(live);
 const output=execFileSync('/bin/ps',['-p',ids.join(','),'-o',process.argv[3]],{encoding:'utf8'});
 ${scripts.afterListing ?? ''}
 process.stdout.write(output);
}else{
 ${scripts.sample ?? ''}
 process.stdout.write(execFileSync('/bin/ps',args,{encoding:'utf8'}));
}
`,
            { mode: 0o700 }
        );
        writeFileSync(
            join(bin, 'lsof'),
            `#!${process.execPath}
${prologue}
const args=process.argv.slice(2);
const scoped=args.includes('-p');const requested=scoped?args[args.indexOf('-p')+1].split(',').map(Number):[];
const log=fixture.log;
const whole=(fs.existsSync(log)?fs.readFileSync(log,'utf8').split('\\n').filter((read)=>read==='whole').length:0)+(scoped?0:1);
fs.appendFileSync(log,(scoped?'scoped':'whole')+'\\n');
const entry=(pid,path)=>'p'+pid+'\\0\\nfcwd\\0tDIR\\0n'+path+'\\0\\n';
let catalog=scoped?'':entry(fixture.runner,'/');
${scripts.lsof}
process.stdout.write(catalog);
`,
            { mode: 0o700 }
        );
        return {
            bin,
            reads: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []),
            events: () => (existsSync(events) ? readFileSync(events, 'utf8').trim().split('\n') : []),
        };
    }

    async function withCensusPath<T>(bin: string, run: () => T | Promise<T>): Promise<T> {
        const previousPath = process.env.PATH;
        process.env.PATH = `${bin}:${previousPath}`;
        try {
            return await run();
        } finally {
            process.env.PATH = previousPath;
        }
    }

    function censusStorage(root: string, reasons: string[]) {
        return ownedStorage(join(root, 'storage'), {
            identityState: () => 'dead',
            sessionState: (_owner, original, current = original) =>
                storageFileState([original, current], [], (reason) => reasons.push(reason)),
        });
    }

    function spawnResident(cwd: string): number {
        const resident = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, stdio: 'ignore' });
        if (resident.pid === undefined) {
            throw new Error('resident same-UID process did not start');
        }
        childPids.add(resident.pid);
        return resident.pid;
    }

    function outsideDirectory(root: string): string {
        const outside = join(root, 'outside');
        mkdirSync(outside, { mode: 0o700 });
        return outside;
    }

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'transient omission of an unrelated process reclaims', persistent: false, borrower: false },
        { scenario: 'transient omission of a borrower retains', persistent: false, borrower: true },
        { scenario: 'persistent omission retains at the proof deadline', persistent: true, borrower: false },
    ])(
        'takes fresh whole catalogs after lsof omits a live same-UID process: $scenario',
        async ({ persistent, borrower }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const residentCwd = borrower ? storage.tempDirectory : outsideDirectory(root);
            const resident = spawnResident(residentCwd);
            // The resident is listed before the first catalog, and scoped reads never list it,
            // so only a later whole catalog can cover it.
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident, residentCwd, persistent },
                {
                    listed: '[fixture.resident]',
                    lsof: 'if(!scoped&&!fixture.persistent&&whole>1)catalog+=entry(fixture.resident,fixture.residentCwd);',
                }
            );
            const startedAt = Date.now();
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            const elapsed = Date.now() - startedAt;
            if (persistent) {
                expect(state, reasons.join('; ')).toBe('unknown');
                expect(reasons.at(-1)).toMatch(
                    new RegExp(
                        `^lsof-live-pid-missing:count=1:pid/uid/state=${resident}/${process.getuid?.()}/[RSITU]$`
                    )
                );
                expect(reads().filter((read) => read === 'whole').length).toBeGreaterThan(1);
                expect(elapsed).toBeLessThan(6_500);
                expect(existsSync(storage.tempDirectory)).toBe(true);
                return;
            }
            expect(state, reasons.join('; ')).toBe(borrower ? 'alive' : 'dead');
            expect(reads()).toEqual(['whole', 'scoped', 'whole']);
            expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(!borrower);
            expect(existsSync(storage.tempDirectory)).toBe(borrower);
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'the same pre-existing holder surrounds the catalog', before: 8, after: 8, qualified: true },
        { scenario: 'the PID acquired a new start before the closing check', before: 8, after: 9, qualified: false },
        { scenario: 'a holder started in the same second as the guard', before: 10, after: 10, qualified: false },
        { scenario: 'a second holder started after the guard', before: 8, after: 8, qualified: false, mixed: true },
        { scenario: 'a tracked PID predated the guard', before: 8, after: 8, qualified: false, tracked: true },
        {
            scenario: 'an ostensibly older PID was absent before spawn',
            before: 8,
            after: 8,
            qualified: false,
            newPid: true,
        },
    ])('retains a Darwin descriptor when $scenario', async ({ before, after, qualified, mixed, tracked, newPid }) => {
        const root = fixture();
        const reasons: string[] = [];
        const storage = censusStorage(root, reasons);
        const holder = spawnResident(outsideDirectory(root));
        const other = mixed ? spawnResident(root) : undefined;
        const held = join(storage.tempDirectory, 'Sourdaw.app', 'Contents', 'Resources', 'app.asar');
        const { bin } = darwinCensusFixture(
            root,
            { holder, other, held, before, after },
            {
                listed: 'fixture.other===undefined?[fixture.holder]:[fixture.holder,fixture.other]',
                afterListing: `if(args[1]==='pid=,lstart='){
                const start=(pid,second)=>pid+' Tue Dec 1 12:00:'+String(second).padStart(2,'0')+' 2026\\n';
                process.stdout.write(start(fixture.runner,10));
                process.stdout.write(start(fixture.holder,fs.existsSync(fixture.log)?fixture.after:fixture.before));
                if(fixture.other!==undefined)process.stdout.write(start(fixture.other,11));
                process.exit(0);
            }`,
                lsof: `if(!scoped){
                const descriptor=(pid)=>'p'+pid+'\\0\\nf3\\0tREG\\0n'+fixture.held+'\\0\\n';
                catalog+=descriptor(fixture.holder);
                if(fixture.other!==undefined)catalog+=descriptor(fixture.other);
            }`,
            }
        );
        const state = await withCensusPath(bin, () => {
            const beforeSpawn = readDarwinProcessBirths(Date.now() + 1_000);
            expect(beforeSpawn?.has(holder)).toBe(true);
            if (newPid) {
                beforeSpawn?.delete(holder);
            }
            return storageFileState(
                [storage.tempDirectory],
                tracked ? [holder] : [],
                (reason) => reasons.push(reason),
                process.pid,
                undefined,
                beforeSpawn
            );
        });
        expect(state, reasons.join('; ')).toBe('alive');
        expect(reasons).toEqual(qualified ? [`darwin-external-file-holders:pid=${holder}`] : []);
        expect(existsSync(storage.tempDirectory)).toBe(true);
    });

    it.skipIf(process.platform !== 'darwin')(
        'never pools coverage across catalogs that alternately omit two live same-UID processes',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            const first = spawnResident(outside);
            const second = spawnResident(outside);
            // Odd whole catalogs omit the first resident, even ones the second; together they
            // cover both, but no single catalog does.
            const { bin, reads } = darwinCensusFixture(
                root,
                { first, second, outside },
                {
                    listed: '[fixture.first,fixture.second]',
                    lsof: 'if(!scoped)catalog+=entry(whole%2===1?fixture.second:fixture.first,fixture.outside);',
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe('unknown');
            expect(reasons.at(-1)).toMatch(/^lsof-live-pid-missing:count=1:/);
            expect(reads().filter((read) => read === 'whole').length).toBeGreaterThan(2);
            expect(existsSync(storage.tempDirectory)).toBe(true);
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'clean scoped read reclaims', scoped: 'clean', expected: 'dead' },
        { scenario: 'scoped storage path retains', scoped: 'borrower', expected: 'alive' },
        { scenario: 'failed scoped read retains', scoped: 'failure', expected: 'unknown' },
    ] as const)(
        'reads only the missed processes when every whole catalog misses a newborn: $scenario',
        async ({ scoped, expected }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const residentCwd = scoped === 'borrower' ? storage.tempDirectory : outsideDirectory(root);
            const resident = spawnResident(residentCwd);
            const scopedRead =
                scoped === 'failure'
                    ? "if(scoped){process.stderr.write('lsof: inspection denied\\n');process.exit(1)}"
                    : 'if(scoped&&requested.includes(fixture.resident))catalog+=entry(fixture.resident,fixture.residentCwd);';
            // The resident first appears after the opening process list, and no whole catalog lists it.
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident, residentCwd },
                { listed: 'call>1?[fixture.resident]:[]', lsof: scopedRead }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe(expected);
            expect(reads()).toEqual(['whole', 'scoped']);
            if (scoped === 'failure') {
                expect(reasons.at(-1)).toBe('lsof-scoped-command-unavailable');
            }
            expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(
                expected === 'dead'
            );
            expect(existsSync(storage.tempDirectory)).toBe(expected !== 'dead');
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'failed state sample of a live process', sample: 'failed', expected: 'unknown' },
        { scenario: 'another user', sample: 'foreign', expected: 'unknown' },
        { scenario: 'undetermined state', sample: 'undetermined', expected: 'alive' },
    ] as const)(
        'classifies an omitted process by its state sample: $scenario',
        async ({ sample, expected }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const resident = spawnResident(storage.tempDirectory);
            const replies = {
                failed: 'process.exit(1)',
                foreign: "process.stdout.write('0 S\\n');process.exit(0)",
                undetermined:
                    "fs.appendFileSync(fixture.events,'served ?\\n');process.stdout.write(process.getuid()+' ?\\n');process.exit(0)",
            };
            // Whole catalogs never list the resident; a scoped read shows its storage cwd.
            const { bin, reads, events } = darwinCensusFixture(
                root,
                { resident, temp: storage.tempDirectory },
                {
                    listed: '[fixture.resident]',
                    sample: `if(args[0]==='-p'&&args[1]===String(fixture.resident)){${replies[sample]}}`,
                    lsof: 'if(scoped&&requested.includes(fixture.resident))catalog+=entry(fixture.resident,fixture.temp);',
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe(expected);
            expect(isAlive(resident)).toBe(true);
            if (sample === 'undetermined') {
                // `?` earns inspection: the scoped read finds the storage cwd.
                expect(events()).toEqual(['served ?']);
                expect(reads()).toEqual(['whole', 'scoped']);
                return;
            }
            // Unsampled or foreign identity retains at once, without any further read.
            expect(reads()).toEqual(['whole']);
            expect(reasons.at(-1)).toBe(
                `lsof-live-pid-missing:count=1:pid/uid/state=${resident}/${sample === 'failed' ? 'unknown/unknown' : '0/S'}`
            );
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'exit status 2', ending: 'process.exit(2)' },
        { scenario: 'signal', ending: "process.kill(process.pid,'SIGKILL')" },
    ])(
        'retains when a scoped read ends abnormally after listing the missed process: $scenario',
        async ({ ending }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            const resident = spawnResident(outside);
            // The scoped read lists the missed resident outside storage, with no diagnostics,
            // then ends abnormally; its partial output cannot count as coverage.
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident, outside },
                {
                    listed: '[fixture.resident]',
                    lsof: `if(scoped){fs.writeSync(1,entry(fixture.resident,fixture.outside));${ending}}`,
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe('unknown');
            expect(reasons.at(-1)).toBe('lsof-scoped-command-unavailable');
            expect(reads()).toEqual(['whole', 'scoped']);
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { identity: 'a reused PID', start: 'Thu Jan  1 00:00:00 1970', statuses: [4, 4], received: [] },
        { identity: 'the registered holder', start: undefined, statuses: [3, 3], received: ['SIGUSR1'] },
    ])(
        'signals a fixture holder at most once and never $identity',
        async ({ start, statuses, received }) => {
            const root = fixture();
            const log = join(root, 'sentinel-signals');
            const ready = join(root, 'sentinel.ready');
            // The sentinel stands in for whatever process holds the holder's PID; it records every
            // SIGUSR1 it receives and never exits, so each forkAndExit waits out its deadline.
            const sentinel = spawn(
                process.execPath,
                [
                    '-e',
                    "const fs=require('node:fs');const [log,ready]=process.argv.slice(1);for(const signal of ['SIGUSR1','SIGUSR2'])process.on(signal,()=>fs.appendFileSync(log,signal+'\\n'));fs.writeFileSync(ready,'ready');setInterval(()=>{},1000)",
                    log,
                    ready,
                ],
                { stdio: 'ignore' }
            );
            if (sentinel.pid === undefined) {
                throw new Error('signal sentinel did not start');
            }
            const sentinelPid = sentinel.pid;
            childPids.add(sentinelPid);
            await waitUntil(() => existsSync(ready));
            const values: Record<string, unknown> = { holder: sentinelPid, childPath: join(root, 'child.pid') };
            if (start !== undefined) {
                values.starts = { [sentinelPid]: start };
            }
            const { bin } = darwinCensusFixture(root, values, { listed: '[]', lsof: 'if(scoped)forkAndExit();' });
            const invocations = [1, 2].map(() =>
                spawnSync(join(bin, 'lsof'), ['-p', String(sentinelPid)], { encoding: 'utf8' })
            );
            // SIGUSR2 is a barrier: once it is recorded, every earlier fixture signal has been too.
            process.kill(sentinelPid, 'SIGUSR2');
            await waitUntil(() => existsSync(log) && readFileSync(log, 'utf8').includes('SIGUSR2'));
            expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual([...received, 'SIGUSR2']);
            expect(invocations.map((invocation) => invocation.status)).toEqual(statuses);
            if (start !== undefined) {
                expect(invocations[1]?.stderr).toBe(`fixture-signal-refused:pid=${sentinelPid}:start-mismatch\n`);
            }
        },
        20_000
    );

    // Starts a detached holder with its cwd in `temp`. Its launcher exits, so launchd reaps the
    // holder once it exits; an `unreaped` launcher instead blocks without reaping, so the exited
    // holder stays a zombie until the launcher is killed. On SIGUSR1 the holder forks a child into
    // `temp`, records the child's PID, and exits. On SIGUSR2 it forks that child, records it, and
    // moves its own cwd out while staying alive. On SIGHUP it does the same through an
    // intermediate that exits, so the recorded heir's parent becomes launchd.
    async function startForkingHolder(
        root: string,
        temp: string,
        parent: 'launchd' | 'unreaped' = 'launchd'
    ): Promise<{ holder: number; childPath: string }> {
        const holderPath = join(root, 'holder.pid');
        const childPath = join(root, 'child.pid');
        const holderProgram =
            "const [temp,childPath,holderPath]=process.argv.slice(1);const fs=require('node:fs');const {spawn}=require('node:child_process');const heir=()=>{const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',cwd:temp});child.unref();fs.writeFileSync(childPath,String(child.pid))};process.on('SIGUSR1',()=>{heir();process.exit(0)});process.on('SIGUSR2',()=>{heir();process.chdir('/')});process.on('SIGHUP',()=>{spawn(process.execPath,['-e',\"const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',cwd:process.argv[1]});c.unref();require('node:fs').writeFileSync(process.argv[2],String(c.pid))\",temp,childPath],{stdio:'ignore'});process.chdir('/')});fs.writeFileSync(holderPath,String(process.pid));setInterval(()=>{},1000)";
        // A blocked event loop never collects its child's exit status.
        const launcher = spawn(
            process.execPath,
            [
                '-e',
                "const [program,...rest]=process.argv.slice(1);require('node:child_process').spawn(process.execPath,['-e',program,...rest],{detached:true,stdio:'ignore',cwd:rest[0]}).unref();if(rest[3]==='unreaped')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20000)",
                holderProgram,
                temp,
                childPath,
                holderPath,
                parent,
            ],
            { stdio: 'ignore' }
        );
        if (launcher.pid !== undefined) {
            childPids.add(launcher.pid);
        }
        await waitUntil(() => existsSync(holderPath));
        const holder = Number(readFileSync(holderPath, 'utf8'));
        childPids.add(holder);
        return { holder, childPath };
    }

    it.skipIf(process.platform !== 'darwin').each([
        {
            check: 'its first liveness check',
            afterListing: 'if(call===2)forkAndExit();',
            sample: '',
            scoped: '',
            reads: ['whole', 'whole'],
        },
        {
            check: 'its state sample',
            afterListing: '',
            sample: "if(args[0]==='-p'&&args[1]===String(fixture.holder)){forkAndExit();process.exit(1)}",
            scoped: '',
            reads: ['whole', 'whole'],
        },
        {
            check: 'its scoped read',
            afterListing: '',
            sample: '',
            scoped: 'forkAndExit();',
            reads: ['whole', 'scoped', 'whole'],
        },
    ])(
        'takes a fresh observation when a missed holder forks into storage and exits before $check',
        async ({ afterListing, sample, scoped, reads: expectedReads }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const { holder, childPath } = await startForkingHolder(root, storage.tempDirectory);
            // Whole catalogs omit the holder and list its child once it exists. The holder forks
            // and exits after the second process listing, at its state sample, or at its scoped read.
            const { bin, reads } = darwinCensusFixture(
                root,
                { holder, childPath, temp: storage.tempDirectory },
                {
                    listed: "[fixture.holder,...(fs.existsSync(fixture.childPath)?[Number(fs.readFileSync(fixture.childPath,'utf8'))]:[])]",
                    afterListing,
                    sample,
                    lsof: `if(scoped){${scoped}}else if(fs.existsSync(fixture.childPath))catalog+=entry(Number(fs.readFileSync(fixture.childPath,'utf8')),fixture.temp);`,
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('alive');
                expect(reads()).toEqual(expectedReads);
                expect(isAlive(holder)).toBe(false);
            } finally {
                if (existsSync(childPath)) {
                    childPids.add(Number(readFileSync(childPath, 'utf8')));
                }
            }
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'takes a fresh observation when a missed holder forks into storage and stays an unreaped zombie',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const { holder, childPath } = await startForkingHolder(root, storage.tempDirectory, 'unreaped');
            // Whole catalogs omit the holder and list its child once it exists. After the closing
            // process list the holder forks into storage and exits, and nothing reaps it.
            const { bin, reads, events } = darwinCensusFixture(
                root,
                { holder, childPath, temp: storage.tempDirectory },
                {
                    listed: "[fixture.holder,...(fs.existsSync(fixture.childPath)?[Number(fs.readFileSync(fixture.childPath,'utf8'))]:[])]",
                    afterListing: 'if(call===2)forkAndZombie();',
                    lsof: "if(!scoped&&fs.existsSync(fixture.childPath))catalog+=entry(Number(fs.readFileSync(fixture.childPath,'utf8')),fixture.temp);",
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('alive');
                expect(events()).toEqual(['zombie']);
                expect(reads()).toEqual(['whole', 'whole']);
                // Still a zombie, so the census skipped it rather than finding it gone.
                expect(execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(holder)], { encoding: 'utf8' })).toMatch(
                    /^\s*Z/
                );
            } finally {
                if (existsSync(childPath)) {
                    childPids.add(Number(readFileSync(childPath, 'utf8')));
                }
            }
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'takes a fresh observation when a missed holder exits at its scoped read after a covered process starts a storage user',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            // The holder is detached, so launchd reaps it and its exit reads as exact absence.
            const { holder } = await startForkingHolder(root, storage.tempDirectory);
            // A covered spawner outside storage starts the storage user, so the user's parent is
            // neither a missed process nor launchd and the closing parent listing cannot reach it.
            const ready = join(root, 'spawner.ready');
            const userPath = join(root, 'user.pid');
            const spawner = spawn(
                process.execPath,
                [
                    '-e',
                    "const [temp,userPath,ready]=process.argv.slice(1);const fs=require('node:fs');process.on('SIGUSR2',()=>{const user=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore',cwd:temp});user.unref();fs.writeFileSync(userPath,String(user.pid))});fs.writeFileSync(ready,'ready');setInterval(()=>{},1000)",
                    storage.tempDirectory,
                    userPath,
                    ready,
                ],
                { cwd: outside, stdio: 'ignore' }
            );
            if (spawner.pid === undefined) {
                throw new Error('covered spawner did not start');
            }
            childPids.add(spawner.pid);
            await waitUntil(() => existsSync(ready));
            // Whole catalogs omit the holder and cover the spawner and its storage user. At the
            // scoped read the spawner starts that user, then the holder exits unlisted.
            const { bin, reads } = darwinCensusFixture(
                root,
                { holder, spawner: spawner.pid, userPath, outside, temp: storage.tempDirectory },
                {
                    listed: "[fixture.holder,fixture.spawner,...(fs.existsSync(fixture.userPath)?[Number(fs.readFileSync(fixture.userPath,'utf8'))]:[])]",
                    lsof: `if(scoped){if(!fs.existsSync(fixture.userPath)){
 const deadline=Date.now()+3000;const pause=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10);
 signalOnce(fixture.spawner,'SIGUSR2');while(!fs.existsSync(fixture.userPath)&&Date.now()<deadline)pause();
 signalOnce(fixture.holder,'SIGKILL');let gone=false;
 while(!gone&&Date.now()<deadline){try{process.kill(fixture.holder,0)}catch(error){gone=error.code==='ESRCH'}if(!gone)pause()}
 if(!gone||!fs.existsSync(fixture.userPath))process.exit(3);
}}else{catalog+=entry(fixture.spawner,fixture.outside);if(fs.existsSync(fixture.userPath))catalog+=entry(Number(fs.readFileSync(fixture.userPath,'utf8')),fixture.temp)}`,
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('alive');
                expect(reads()).toEqual(['whole', 'scoped', 'whole']);
                expect(isAlive(holder)).toBe(false);
            } finally {
                if (existsSync(userPath)) {
                    childPids.add(Number(readFileSync(userPath, 'utf8')));
                }
            }
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { heir: 'a child', signal: 'SIGUSR2' },
        { heir: 'a launchd-parented grandchild', signal: 'SIGHUP' },
    ])(
        'takes a fresh observation when a live missed holder hands storage to $heir before its scoped read',
        async ({ signal }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const { holder, childPath } = await startForkingHolder(root, storage.tempDirectory);
            // Whole catalogs omit the holder and list its heir once it exists. At the scoped read the
            // holder hands storage to the heir, moves out, and is listed clean.
            const { bin, reads } = darwinCensusFixture(
                root,
                { holder, childPath, signal, temp: storage.tempDirectory },
                {
                    listed: "[fixture.holder,...(fs.existsSync(fixture.childPath)?[Number(fs.readFileSync(fixture.childPath,'utf8'))]:[])]",
                    lsof: `if(scoped){if(!fs.existsSync(fixture.childPath))handOff(fixture.signal);if(requested.includes(fixture.holder))catalog+=entry(fixture.holder,'/')}
else if(fs.existsSync(fixture.childPath))catalog+=entry(Number(fs.readFileSync(fixture.childPath,'utf8')),fixture.temp);`,
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('alive');
                expect(reads()).toEqual(['whole', 'scoped', 'whole']);
                expect(isAlive(holder)).toBe(true);
            } finally {
                if (existsSync(childPath)) {
                    childPids.add(Number(readFileSync(childPath, 'utf8')));
                }
            }
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'ignores an unrelated newcomer born during the scoped read and releases',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            const resident = spawnResident(outside);
            // A covered spawner outside storage starts an unrelated child during the scoped read.
            const { holder, childPath } = await startForkingHolder(root, outside);
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident, holder, childPath, outside },
                {
                    listed: "[fixture.resident,fixture.holder,...(fs.existsSync(fixture.childPath)?[Number(fs.readFileSync(fixture.childPath,'utf8'))]:[])]",
                    lsof: `if(scoped){if(!fs.existsSync(fixture.childPath))handOff('SIGUSR2');if(requested.includes(fixture.resident))catalog+=entry(fixture.resident,fixture.outside)}
else{catalog+=entry(fixture.holder,fixture.outside);if(fs.existsSync(fixture.childPath))catalog+=entry(Number(fs.readFileSync(fixture.childPath,'utf8')),fixture.outside)}`,
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('dead');
                expect(reads()).toEqual(['whole', 'scoped']);
                expect(existsSync(childPath)).toBe(true);
                expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(true);
                expect(existsSync(storage.tempDirectory)).toBe(false);
            } finally {
                if (existsSync(childPath)) {
                    childPids.add(Number(readFileSync(childPath, 'utf8')));
                }
            }
        },
        20_000
    );

    // A launchd child of another account, as every real process list holds.
    function foreignLaunchdChild(): number {
        const uid = process.getuid?.();
        for (const row of execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,uid='], { encoding: 'utf8' })
            .trim()
            .split('\n')) {
            const [pid, parent, user] = row.trim().split(/\s+/).map(Number);
            if (pid !== undefined && parent === 1 && user !== uid) {
                return pid;
            }
        }
        throw new Error('no launchd child of another account is listed');
    }

    it.skipIf(process.platform !== 'darwin')(
        "ignores another account's launchd child in the closing parent listing and releases",
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            const resident = spawnResident(outside);
            const foreign = foreignLaunchdChild();
            // Every listing holds the foreign process. Whole catalogs omit the resident, whose clean
            // scoped read sends the census to the closing parent listing, which records its sighting.
            const { bin, reads, events } = darwinCensusFixture(
                root,
                { resident, outside, foreign },
                {
                    listed: '[fixture.resident,fixture.foreign]',
                    afterListing:
                        "if(args[1]==='pid=,ppid=,uid=')fs.appendFileSync(fixture.events,'parents '+output.trim().split('\\n').some((row)=>row.trim().split(/\\s+/)[0]===String(fixture.foreign))+'\\n');",
                    lsof: 'if(scoped&&requested.includes(fixture.resident))catalog+=entry(fixture.resident,fixture.outside);',
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe('dead');
            expect(events()).toEqual(['parents true']);
            expect(reads()).toEqual(['whole', 'scoped']);
            expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(true);
            expect(existsSync(storage.tempDirectory)).toBe(false);
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin')(
        'spends no scoped read on an observation in which a missed process exited',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const outside = outsideDirectory(root);
            const resident = spawnResident(outside);
            const { holder, childPath } = await startForkingHolder(root, storage.tempDirectory);
            // Both are missed: the resident would read clean, while the holder forks into storage
            // and exits after the second process listing.
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident, holder, childPath, outside, temp: storage.tempDirectory },
                {
                    listed: "[fixture.resident,fixture.holder,...(fs.existsSync(fixture.childPath)?[Number(fs.readFileSync(fixture.childPath,'utf8'))]:[])]",
                    afterListing: 'if(call===2)forkAndExit();',
                    lsof: `if(scoped){if(requested.includes(fixture.resident))catalog+=entry(fixture.resident,fixture.outside)}
else if(fs.existsSync(fixture.childPath))catalog+=entry(Number(fs.readFileSync(fixture.childPath,'utf8')),fixture.temp);`,
                }
            );
            try {
                const state = await withCensusPath(bin, () =>
                    storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
                );
                expect(state, reasons.join('; ')).toBe('alive');
                expect(reads()).toEqual(['whole', 'whole']);
            } finally {
                if (existsSync(childPath)) {
                    childPids.add(Number(readFileSync(childPath, 'utf8')));
                }
            }
        },
        20_000
    );

    // A detached grandchild is reaped by launchd once killed, so its exit yields exact ESRCH.
    async function startReapedResident(root: string): Promise<number> {
        const pidPath = join(root, 'resident.pid');
        const launcher = spawn(
            process.execPath,
            [
                '-e',
                "const child=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});child.unref();require('node:fs').writeFileSync(process.argv[1],String(child.pid))",
                pidPath,
            ],
            { stdio: 'ignore' }
        );
        if (launcher.pid !== undefined) {
            childPids.add(launcher.pid);
        }
        await waitUntil(() => existsSync(pidPath));
        const residentPid = Number(readFileSync(pidPath, 'utf8'));
        childPids.add(residentPid);
        return residentPid;
    }

    it.skipIf(process.platform !== 'darwin')(
        'releases without a fresh observation when an omitted process exits before the closing process list',
        async () => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const residentPid = await startReapedResident(root);
            // Whole catalogs never list the resident, which exits right after the opening process
            // list; any child it forked by then would be in the closing list.
            const { bin, reads, events } = darwinCensusFixture(
                root,
                { resident: residentPid },
                {
                    listed: '[fixture.resident]',
                    afterListing: `if(call===1){
 signalOnce(fixture.resident,'SIGKILL');
 const deadline=Date.now()+3000;let gone=false;
 while(!gone&&Date.now()<deadline){try{process.kill(fixture.resident,0)}catch(error){gone=error.code==='ESRCH'}if(!gone)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}
 if(!gone)process.exit(3);
 fs.appendFileSync(fixture.events,'exited\\n');
}`,
                    lsof: '',
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            expect(state, reasons.join('; ')).toBe('dead');
            expect(events()).toEqual(['exited']);
            expect(reads()).toEqual(['whole']);
            expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(true);
            expect(existsSync(storage.tempDirectory)).toBe(false);
        },
        20_000
    );

    it.skipIf(process.platform !== 'darwin').each([
        { listing: 'both process lists', listed: '[fixture.resident]' },
        // Found alive after the closing list though absent from it, it may have outlived that list.
        { listing: 'only the opening process list', listed: 'call===1?[fixture.resident]:[]' },
    ])(
        'takes a fresh observation when an omitted process in $listing exits before its state sample, then releases',
        async ({ listed }) => {
            const root = fixture();
            const reasons: string[] = [];
            const storage = censusStorage(root, reasons);
            const residentPid = await startReapedResident(root);
            // The state sample for the omitted resident kills it and reports ps's missing-PID failure.
            const { bin, reads } = darwinCensusFixture(
                root,
                { resident: residentPid },
                {
                    listed,
                    sample: `if(args[0]==='-p'&&args[1]===String(fixture.resident)){
 signalOnce(fixture.resident,'SIGKILL');
 const deadline=Date.now()+3000;
 while(Date.now()<deadline){try{process.kill(fixture.resident,0)}catch(error){if(error.code==='ESRCH')process.exit(1)}Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,10)}
 process.exit(2);
}`,
                    lsof: '',
                }
            );
            const state = await withCensusPath(bin, () =>
                storageFileState([storage.tempDirectory], [], (reason) => reasons.push(reason))
            );
            // Its exit proves nothing in that observation; the fresh one no longer lists it.
            expect(state, reasons.join('; ')).toBe('dead');
            expect(reads()).toEqual(['whole', 'whole']);
            expect(isAlive(residentPid)).toBe(false);
            expect(await withCensusPath(bin, () => storage.release(true)), reasons.join('; ')).toBe(true);
            expect(existsSync(storage.tempDirectory)).toBe(false);
        },
        20_000
    );

    it('accepts complete Darwin fileport records without bypassing uncertain fields', async () => {
        const catalog = 'p10\0\nffp.\0tREG\0n/outside/held\0\n';
        expect(parseLsofCensus(catalog)).toEqual({ pids: new Set([10]), files: [{ pid: 10, path: '/outside/held' }] });
        for (const fields of [
            'ffp',
            'ffp..',
            'ffp.1',
            'ffpX',
            'ffp.\0tREG',
            'ffp.\0tREG\0nPermission denied',
            'ffp.\0tunknown\0n/outside/held',
            'ffp.\0n/outside/held',
        ]) {
            const output = `p10\0\n${fields}\0\n`;
            expect(parseLsofCensus(output)).toBeUndefined();
            const root = fixture();
            const storage = ownedStorage(root, {
                identityState: () => 'dead',
                sessionState: () => (parseLsofCensus(output) === undefined ? 'unknown' : 'dead'),
            });
            expect(await storage.release(true)).toBe(false);
            expect(existsSync(storage.tempDirectory)).toBe(true);
        }
    });

    it.skipIf(process.platform !== 'darwin').each(
        [
            { payload: 'outside', type: 'REG', expected: 'dead' },
            { payload: 'original', type: 'REG', expected: 'alive' },
            { payload: 'moved claim', type: 'REG', expected: 'alive' },
            { payload: 'original', type: 'DIR', expected: 'alive' },
            { payload: 'moved claim', type: 'DIR', expected: 'alive' },
            { payload: 'outside', type: 'LINK', expected: 'dead' },
            { payload: 'original', type: 'LINK', expected: 'alive' },
            { payload: 'moved claim', type: 'LINK', expected: 'alive' },
            { payload: 'original', type: 'LINK', expected: 'alive', deleted: true },
            { payload: 'moved claim', type: 'LINK', expected: 'alive', deleted: true },
        ].map((testCase) => ({ deleted: false, ...testCase }))
    )(
        'inspects complete Darwin fileport paths: $type $payload deleted=$deleted',
        async ({ payload, type, expected, deleted }) => {
            const root = fixture();
            const bin = join(root, 'bin');
            mkdirSync(bin);
            const catalogPath = join(root, 'catalog.json');
            const utility = join(bin, 'lsof');
            writeFileSync(
                utility,
                `#!${process.execPath}\nimport {execFileSync} from 'node:child_process';import {readFileSync} from 'node:fs';const {path,type}=JSON.parse(readFileSync(${JSON.stringify(catalogPath)},'utf8'));const args=process.argv.slice(2);const requested=args.includes('-p')?args[args.indexOf('-p')+1].split(',').map(Number):undefined;const users=execFileSync('ps',['-axo','pid=,uid='],{encoding:'utf8'});for(const row of users.trim().split('\\n')){const [pid,uid]=row.trim().split(/\\s+/).map(Number);if(uid===process.getuid()&&(requested===undefined||requested.includes(pid)))process.stdout.write('p'+pid+'\\0\\nffp.\\0t'+type+'\\0n'+path+'\\0\\n')}\n`,
                { mode: 0o700 }
            );
            const resultPath = join(root, 'result.json');
            const diagnosticPath = join(root, 'proof-diagnostic.json');
            const program = `
                const {writeFileSync,existsSync}=await import('node:fs');
                const {join}=await import('node:path');
                const {createGuardStorage,reclaimGuardStorage,recoverGuardStorage}=await import(${JSON.stringify(storagePath)});
                const {storageFileState}=await import(${JSON.stringify(guardPath)});
                const root=${JSON.stringify(join(root, 'storage'))};
                const reasons=[];const ports={identityState:()=> 'dead',sessionState:(_owner,original,current=original)=>storageFileState([original,current],[],reason=>reasons.push(reason))};
                writeFileSync(${JSON.stringify(catalogPath)},JSON.stringify({path:${JSON.stringify(root)},type:'REG'}));
                const storage=createGuardStorage({root,token:${JSON.stringify(randomUUID())},owner:${JSON.stringify(fakeOwner)},ports});
                let current=storage.tempDirectory;
                if(${JSON.stringify(payload)}==='moved claim') {
                    const {readFileSync,readdirSync}=await import('node:fs');
                    const {dirname}=await import('node:path');
                    let checks=0;
                    const owner=JSON.parse(readFileSync(join(dirname(current),'owner.json'),'utf8'));
                    if(await reclaimGuardStorage({root,owner,reclaimer:${JSON.stringify(fakeReclaimer)},canRemove:()=>checks++===0}))throw Error('claim unexpectedly removed');
                    const claims=join(root,'.claims');const claim=join(claims,readdirSync(claims)[0]);
                    current=join(claim,readdirSync(claim).find(name=>name!=='claim.json'),'tmp');
                }
                const name=${JSON.stringify(type === 'LINK' ? `held link ${'long '.repeat(30)}` : 'held')};
                const path=(${JSON.stringify(payload)}==='outside'?${JSON.stringify(root)}:${JSON.stringify(type)}==='DIR'?current:join(current,name))+${JSON.stringify(deleted ? ' (deleted)' : '')};
                writeFileSync(${JSON.stringify(catalogPath)},JSON.stringify({path,type:${JSON.stringify(type)}}));
                const state=storageFileState([storage.tempDirectory,current],[]);
                let released;
                if(${JSON.stringify(payload)}==='moved claim'){await recoverGuardStorage(root,ports,${JSON.stringify(fakeReclaimer)});released=!existsSync(current)}
                else released=await storage.release(true);
                const retained=existsSync(current);
                writeFileSync(${JSON.stringify(catalogPath)},JSON.stringify({path:${JSON.stringify(root)},type:'REG'}));
                await recoverGuardStorage(root,ports,${JSON.stringify(fakeReclaimer)});
                writeFileSync(${JSON.stringify(resultPath)},JSON.stringify({state,released,retained,reclaimed:!existsSync(current)}));
                writeFileSync(${JSON.stringify(diagnosticPath)},JSON.stringify(reasons));
            `;
            const supervisor = spawn(process.execPath, ['--input-type=module', '-e', program], {
                cwd: root,
                stdio: 'ignore',
                env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            });
            if (supervisor.pid === undefined) {
                throw new Error('fileport proof fixture did not start');
            }
            childPids.add(supervisor.pid);
            await waitUntil(() => existsSync(resultPath) && !isAlive(supervisor.pid ?? -1));
            expect(JSON.parse(readFileSync(resultPath, 'utf8')), readFileSync(diagnosticPath, 'utf8')).toEqual({
                state: expected,
                released: expected === 'dead',
                retained: expected === 'alive',
                reclaimed: true,
            });
        },
        15_000
    );

    it.each(['REG', 'DIR', 'LINK', 'FIFO', 'unix', 'CHR', 'BLK'])(
        'keeps diagnostic words in absolute Darwin $type paths as storage references',
        async (type) => {
            const root = fixture();
            const storage = ownedStorage(root, {
                identityState: () => 'dead',
                sessionState: (_owner, temp) => {
                    const census = parseLsofCensus(`p123\0\nf3\0t${type}\0n${temp}/no info.txt\0\n`);
                    if (census === undefined) {
                        return 'unknown';
                    }
                    return census.files.some(({ path }) => referencesStoragePath(path, [temp])) ? 'alive' : 'dead';
                },
            });
            for (const name of ['no info.txt', 'no info.fifo', 'Permission denied', 'Operation not permitted']) {
                const path = `${storage.tempDirectory}/${name}`;
                const reasons: string[] = [];
                expect(parseLsofCensus(`p123\0\nf3\0t${type}\0n${path}\0\n`, (reason) => reasons.push(reason))).toEqual(
                    {
                        pids: new Set([123]),
                        files: [{ pid: 123, path }],
                    }
                );
                expect(reasons).toEqual([]);
            }
            expect(await storage.release(true)).toBe(false);
            expect(existsSync(storage.tempDirectory)).toBe(true);
        }
    );

    it.each(['FIFO', 'unix', 'vsock', 'CHR', 'BLK', 'PSXSHM', 'PIPE'])(
        'retains absolute storage paths for known non-file Darwin $type records',
        (type) => {
            const root = fixture();
            const temp = join(root, 'tmp');
            const path = `${temp}/held`;
            const reasons: string[] = [];
            expect(parseLsofCensus(`p123\0\nf3\0t${type}\0n${path}\0\n`, (reason) => reasons.push(reason))).toEqual({
                pids: new Set([123]),
                files: [{ pid: 123, path }],
            });
            expect(reasons).toEqual([]);
            expect(referencesStoragePath(path, [temp])).toBe(true);
            expect(referencesStoragePath(`${path} (deleted)`, [temp])).toBe(true);
            expect(referencesStoragePath('/outside/held', [temp])).toBe(false);
        }
    );

    it.each([
        'f3\0tFIFO',
        'f3\0tunix\0n->0x1234abcd',
        'f3\0tvsock\0n2:1234',
        'f3\0tIPv4\0n127.0.0.1:8080',
        'f3\0tPIPE\0n->0xdeadbeef',
    ])('keeps non-path Darwin record valid with no storage paths: %j', (record) => {
        const reasons: string[] = [];
        expect(parseLsofCensus(`p123\0\n${record}\0\n`, (reason) => reasons.push(reason))).toEqual({
            pids: new Set([123]),
            files: [],
        });
        expect(reasons).toEqual([]);
    });

    it('rejects unrecognized type and missing type records even when carrying an absolute storage path', async () => {
        const root = fixture();
        const storage = ownedStorage(root, {
            identityState: () => 'dead',
            sessionState: (_owner, temp) => {
                const census = parseLsofCensus(`p123\0\nf3\0tFUTURE\0n${temp}/held\0\n`);
                if (census === undefined) {
                    return 'unknown';
                }
                return census.files.some(({ path }) => referencesStoragePath(path, [temp])) ? 'alive' : 'dead';
            },
        });
        const futureReasons: string[] = [];
        expect(
            parseLsofCensus(`p123\0\nf3\0tFUTURE\0n${storage.tempDirectory}/held\0\n`, (reason) =>
                futureReasons.push(reason)
            )
        ).toBeUndefined();
        expect(futureReasons).toEqual(['unknown-file-type']);
        expect(await storage.release(true)).toBe(false);
        expect(existsSync(storage.tempDirectory)).toBe(true);

        const missingTypeReasons: string[] = [];
        expect(
            parseLsofCensus(`p123\0\nf3\0n${storage.tempDirectory}/held\0\n`, (reason) =>
                missingTypeReasons.push(reason)
            )
        ).toBeUndefined();
        expect(missingTypeReasons).toEqual(['descriptor-type-missing']);

        for (const type of ['REG', 'DIR', 'LINK']) {
            for (const record of [`f3\0t${type}`, `f3\0t${type}\0nrelative/held`]) {
                const reasons: string[] = [];
                expect(parseLsofCensus(`p123\0\n${record}\0\n`, (reason) => reasons.push(reason))).toBeUndefined();
                expect(reasons).toEqual(['missing-file-path']);
            }
        }
    });

    it.skipIf(process.platform !== 'darwin')(
        'retains a live FIFO with diagnostic words and a bound unix socket in Darwin lsof output',
        async () => {
            const temp = realpathSync(mkdtempSync(join('/tmp', 'sd-lsof-')));
            roots.push(temp);
            const fifoPath = join(temp, 'no info.fifo');
            const socketPath = join(temp, 'held.sock');
            const readyPath = join(temp, 'ready');
            execFileSync('/usr/bin/mkfifo', [fifoPath]);
            const program = [
                "import { openSync, writeFileSync } from 'node:fs';",
                "import { createServer } from 'node:net';",
                `const fd = openSync(${JSON.stringify(fifoPath)}, 'r+');`,
                'const server = createServer();',
                `await new Promise((resolve, reject) => { server.once('error', reject); server.listen(${JSON.stringify(socketPath)}, resolve); });`,
                `writeFileSync(${JSON.stringify(readyPath)}, String(fd));`,
                'setInterval(() => {}, 1000);',
            ].join('\n');
            const child = spawn(process.execPath, ['--input-type=module', '-e', program], {
                stdio: 'ignore',
            });
            if (child.pid === undefined) {
                throw new Error('live FIFO/socket fixture did not start');
            }
            childPids.add(child.pid);
            await waitUntil(() => existsSync(readyPath));
            const output = execFileSync('/usr/sbin/lsof', ['-nP', '-F0pfnt', '-a', '-p', String(child.pid)], {
                encoding: 'utf8',
            });
            const reasons: string[] = [];
            const census = parseLsofCensus(output, (reason) => reasons.push(reason));
            expect(reasons).toEqual([]);
            expect(census).toBeDefined();
            const matchingPaths = (census?.files ?? [])
                .map(({ path }) => path)
                .filter((path) => referencesStoragePath(path, [temp]));
            expect(matchingPaths).toContain(fifoPath);
            expect(matchingPaths).toContain(socketPath);
        },
        15_000
    );

    it.each([
        { type: 'REG', name: 'vnode: Permission denied', match: 'permission-denied', kind: 'text' },
        { type: 'REG', name: 'vnode: Operation not permitted', match: 'operation-not-permitted', kind: 'text' },
        { type: 'unix', name: 'no info', match: 'no-info', kind: 'text' },
        { type: 'LINK', name: 'vnode: Permission denied', match: 'permission-denied', kind: 'text' },
        { type: 'LINK', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
        { type: undefined, name: 'vnode: Permission denied', match: 'permission-denied', kind: 'text' },
        { type: 'REG', name: '/private/held (stat: Permission denied)', match: 'stat', kind: 'absolute-path' },
        { type: 'REG', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
        { type: 'FIFO', name: '/private/held (stat: Permission denied)', match: 'stat', kind: 'absolute-path' },
        { type: 'FIFO', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
        { type: 'unix', name: '/private/held (stat: Permission denied)', match: 'stat', kind: 'absolute-path' },
        { type: 'unix', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
        { type: 'CHR', name: '/private/held (stat: Permission denied)', match: 'stat', kind: 'absolute-path' },
        { type: 'CHR', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
        { type: 'BLK', name: '/private/held (stat: Permission denied)', match: 'stat', kind: 'absolute-path' },
        { type: 'BLK', name: '/private/held (readlink: Permission denied)', match: 'readlink', kind: 'absolute-path' },
    ])('reports bounded Darwin inspection context for $type $match $kind', ({ type, name, match, kind }) => {
        const fields = `f3\0${type === undefined ? '' : `t${type}\0`}n${name}${' unrelated-name-text'.repeat(1000)}`;
        const reports: { reason: string; detail: string | undefined }[] = [];
        expect(
            parseLsofCensus(`p123\0\n${fields}\0\n`, (reason, detail) => reports.push({ reason, detail }))
        ).toBeUndefined();
        expect(reports).toEqual([
            {
                reason: 'file-inspection-diagnostic',
                detail: `pid=123:fd=3:type=${type ?? 'missing'}:name=${kind}:match=${match}`,
            },
        ]);
        expect(JSON.stringify(reports).length).toBeLessThan(180);
        expect(JSON.stringify(reports)).not.toContain('unrelated-name-text');
        expect(JSON.stringify(reports)).not.toContain('/private/held');
    });

    it('reports every refused Darwin PID once while keeping the catalog unusable', () => {
        const reports: { reason: string; detail: string | undefined; pid: number | undefined }[] = [];
        const catalog =
            'p123\0\nftxt\0nregion info error: Operation not permitted\0\nferr\0nFD info error: Operation not permitted\0\n' +
            'p456\0\nf3\0tREG\0nPermission denied\0\nf4\0tunix\0nno info\0\nfcwd\0tDIR\0n/outside\0\n' +
            'p789\0\nfcwd\0tDIR\0n/outside\0\n';
        expect(
            parseLsofCensus(catalog, (reason, detail, pid) => reports.push({ reason, detail, pid }))
        ).toBeUndefined();
        expect(reports).toEqual([
            {
                reason: 'file-inspection-diagnostic',
                detail: 'pid=123:fd=txt:type=missing:name=text:match=operation-not-permitted',
                pid: 123,
            },
            {
                reason: 'file-inspection-diagnostic',
                detail: 'pid=456:fd=3:type=REG:name=text:match=permission-denied',
                pid: 456,
            },
        ]);
    });

    it.each([
        { descriptor: 'fp.', reported: 'fp.' },
        { descriptor: '3'.repeat(1000), reported: 'oversized' },
    ])('bounds Darwin diagnostic descriptor identity to $reported', ({ descriptor, reported }) => {
        const reports: string[] = [];
        expect(
            parseLsofCensus(`p123\0\nf${descriptor}\0tREG\0nvnode: Permission denied\0\n`, (_reason, detail) => {
                if (detail !== undefined) {
                    reports.push(detail);
                }
            })
        ).toBeUndefined();
        expect(reports).toEqual([`pid=123:fd=${reported}:type=REG:name=text:match=permission-denied`]);
    });

    it('retains absolute symbolic-link paths in a complete census', () => {
        const link = `/outside/held link ${'long '.repeat(30)} (deleted)`;
        const catalog = `p10\0\nf5\0tLINK\0n${link}\0\nf6\0tREG\0n/outside/file\0\nf7\0tDIR\0n/outside/directory\0\n`;
        expect(parseLsofCensus(catalog)).toEqual({
            pids: new Set([10]),
            files: [link, '/outside/file', '/outside/directory'].map((path) => ({ pid: 10, path })),
        });
    });

    it.each([
        { fields: 'f5\0tLINK', reason: 'missing-file-path' },
        { fields: 'f5\0tLINK\0n', reason: 'missing-file-path' },
        { fields: 'f5\0tLINK\0nrelative/link', reason: 'missing-file-path' },
        { fields: 'f5\0tLINK\0n/denied (readlink: Permission denied)', reason: 'file-inspection-diagnostic' },
        { fields: 'f5\0tLINK\0n/held\0n/other', reason: 'invalid-file-fields' },
        { fields: 'f5\0tLINK\0n/held\0xopaque', reason: 'invalid-file-fields' },
        { fields: 'f5\0n/held', reason: 'descriptor-type-missing' },
        { fields: 'f5\0tunknown\0n/held', reason: 'unknown-file-type' },
    ])('rejects uncertain symbolic-link evidence: $reason', ({ fields, reason }) => {
        const reasons: string[] = [];
        expect(parseLsofCensus(`p10\0\n${fields}\0\n`, (value) => reasons.push(value))).toBeUndefined();
        expect(reasons).toEqual([reason]);
    });

    it('parses complete NUL file records and rejects malformed, truncated or opaque file evidence', () => {
        const valid = 'p10\0\nfcwd\0tDIR\0n/owned/tmp\0\nf3\0tREG\0n/owned/tmp/held\0\n';
        expect(parseLsofCensus(valid)).toEqual({
            pids: new Set([10]),
            files: ['/owned/tmp', '/owned/tmp/held'].map((path) => ({ pid: 10, path })),
        });
        expect(parseLsofCensus('p10\0\nftwd\0tDIR\0n/owned/tmp\0\n')).toEqual({
            pids: new Set([10]),
            files: [{ pid: 10, path: '/owned/tmp' }],
        });
        const missingType = 'p10\0\nf3\0n/owned/tmp/held\0\n';
        const reasons: string[] = [];
        expect(parseLsofCensus(missingType, (reason) => reasons.push(reason))).toBeUndefined();
        expect(reasons).toEqual(['descriptor-type-missing']);
        const diagnosticReasons: string[] = [];
        expect(
            parseLsofCensus(`${valid}f4\0tREG\0nPermission denied\0\n`, (reason) => diagnosticReasons.push(reason))
        ).toBeUndefined();
        expect(diagnosticReasons).toEqual(['file-inspection-diagnostic']);
        for (const invalid of [
            `${missingType}f4\0tunknown\0n/owned/tmp\0\n`,
            `${missingType}f4\0tREG\0\n`,
            'p10\0\nf3\0\n',
            'p10\0\nf3\0nPermission denied\0\n',
        ]) {
            let reason: string | undefined;
            expect(
                parseLsofCensus(invalid, (value) => {
                    reason = value;
                })
            ).toBeUndefined();
            expect(reason).not.toBe('descriptor-type-missing');
        }
        for (const invalid of [
            '',
            'p10\0\n',
            valid.slice(0, -1),
            'p10\0\nfNOFD\0tDIR\0n/denied\0\n',
            'p10\0\nf3\0tREG\0\n',
            'p10\0\nf3\0tunknown\0n/owned/tmp\0\n',
        ]) {
            expect(parseLsofCensus(invalid)).toBeUndefined();
        }
        expect(referencesStoragePath('/owned/tmp/held', ['/owned/tmp'])).toBe(true);
        expect(referencesStoragePath('/claim/run/tmp/held (deleted)', ['/owned/tmp', '/claim/run/tmp'])).toBe(true);
        expect(referencesStoragePath('/owned/tmp-sibling/held', ['/owned/tmp'])).toBe(false);
    });

    it('accepts only the three-digit truncated form of descriptors numbered 10000 and above', () => {
        expect(parseLsofCensus('p10\0\nf*042\0tREG\0n/owned/tmp/held\0\n')).toEqual({
            pids: new Set([10]),
            files: [{ pid: 10, path: '/owned/tmp/held' }],
        });
        for (const descriptor of ['f*', 'f*12', 'f*1234', 'f*abc', 'f**12']) {
            const reasons: string[] = [];
            expect(
                parseLsofCensus(`p10\0\n${descriptor}\0tREG\0n/owned/tmp/held\0\n`, (reason) => reasons.push(reason))
            ).toBeUndefined();
            expect(reasons).toEqual(['invalid-descriptor']);
        }
    });

    it.each([
        {
            records:
                'ftxt\0nregion info error: Operation not permitted\0\nferr\0nFD info error: Operation not permitted',
            reason: 'file-inspection-diagnostic',
            detail: 'pid=123:fd=txt:type=missing:name=text:match=operation-not-permitted',
        },
        {
            records: 'fcwd\0tDIR\0n/outside\0\nferr\0nFD info error: Operation not permitted',
            reason: 'file-inspection-diagnostic',
            detail: 'pid=123:fd=err:type=missing:name=text:match=operation-not-permitted',
        },
        { records: 'fcwd\0tDIR\0n/outside\0\nferr\0nFD info error: unexpected', reason: 'invalid-descriptor' },
        { records: 'ferr\0tREG\0n/outside/held', reason: 'invalid-descriptor' },
    ])('reports a refused Darwin process as $reason', ({ records, reason, detail }) => {
        const reports: { reason: string; detail: string | undefined; pid: number | undefined }[] = [];
        expect(
            parseLsofCensus(`p123\0\n${records}\0\n`, (value, valueDetail, pid) =>
                reports.push({ reason: value, detail: valueDetail, pid })
            )
        ).toBeUndefined();
        expect(reports).toEqual([
            detail === undefined ? { reason, detail: undefined, pid: undefined } : { reason, detail, pid: 123 },
        ]);
    });

    it('lets only an inspected process that left the account warn instead of failing', () => {
        const detail = 'pid=123:fd=txt:type=missing:name=text:match=operation-not-permitted';
        expect(areTransientProofReasons([`lsof-inspected-pid-left:${detail}`])).toBe(true);
        expect(
            areTransientProofReasons([
                `lsof-inspected-pid-left:${detail}`,
                `lsof-fields-unusable:file-inspection-diagnostic:${detail}`,
            ])
        ).toBe(false);
    });

    it('keeps whole and scoped inspection diagnostics outside warning-success proof reasons', () => {
        for (const reason of [
            'lsof-fields-unusable:file-inspection-diagnostic',
            'lsof-scoped-fields-unusable:file-inspection-diagnostic',
            'lsof-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied',
            'lsof-scoped-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied',
        ]) {
            expect(areTransientProofReasons([reason])).toBe(false);
            expect(areTransientProofReasons(['file-census-time-bound', reason])).toBe(false);
        }
    });

    it.skipIf(process.platform !== 'darwin').each([
        { scenario: 'unavailable utility', script: 'exit 127' },
        { scenario: 'malformed output', script: "printf 'malformed'" },
        { scenario: 'permission diagnostic', script: "printf 'permission denied' >&2; exit 0" },
    ])(
        'retains owned payload for incomplete file census: $scenario',
        async ({ script }) => {
            const root = fixture();
            const bin = join(root, 'bin');
            mkdirSync(bin);
            const utility = join(bin, 'lsof');
            writeFileSync(utility, `#!/bin/sh\n${script}\n`);
            chmodSync(utility, 0o700);
            const marker = join(root, 'utility.json');
            const resultPath = join(root, 'result.json');
            const options = {
                command: process.execPath,
                args: [
                    '-e',
                    `require('node:fs').writeFileSync(${JSON.stringify(marker)},JSON.stringify({tmp:require('node:os').tmpdir()}))`,
                ],
                profile: 'focused',
                availableMemoryBytes: abundantMemoryBytes,
                maxRssBytes: 512 * 1024 ** 2,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                diskReserveBytes: 1,
            };
            const supervisor = spawn(
                process.execPath,
                [
                    '--input-type=module',
                    '-e',
                    `const {writeFileSync}=await import('node:fs');const {runGuardedCommand}=await import(${JSON.stringify(guardPath)});const result=await runGuardedCommand(${JSON.stringify(options)});writeFileSync(${JSON.stringify(resultPath)},JSON.stringify(result));`,
                ],
                { stdio: 'ignore', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }
            );
            if (supervisor.pid === undefined) {
                throw new Error('file census supervisor did not start');
            }
            childPids.add(supervisor.pid);
            // Partial coverage can spend each cleanup proof's whole five-second deadline.
            await waitUntil(() => existsSync(resultPath) && !isAlive(supervisor.pid ?? -1), 25_000);
            const started: { tmp: string } = JSON.parse(readFileSync(marker, 'utf8'));
            const result = JSON.parse(readFileSync(resultPath, 'utf8'));
            expect(result.reason).toBe('leak');
            expect(result.retainedStorage).toBeUndefined();
            expect(result.code).toBe(0);
            expect(
                await main(['--profile', 'focused', '--', process.execPath], {
                    cwd: root,
                    detectLane: () => undefined,
                    assertModulesPreflight: () => {},
                    runCommand: async () => result,
                    log: () => {},
                    error: () => {},
                })
            ).not.toBe(0);
            expect(existsSync(started.tmp)).toBe(true);
            // Only the retained payload's ownership is the subject here. A real file census cannot
            // converge while other work keeps starting short-lived processes, and recovery would
            // silently keep the payload.
            const recovery = await guarded(root, { storageHost: { fileState: () => 'dead' } });
            expect(recovery.code, proofDiagnostic(recovery)).toBe(0);
            expect(existsSync(started.tmp), proofDiagnostic(recovery)).toBe(false);
        },
        30_000
    );

    it('vetoes local deletion and crash recovery for temp references on raw census continuation lines', async () => {
        const root = fixture();
        let processOutput: string | undefined;
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (_owner, tempDirectory) => storageReferenceState(processOutput, tempDirectory),
        };
        const storage = ownedStorage(root, ports);
        processOutput = `123 1 123 4096 node -e firstLine\nsecondLine TMPDIR=${storage.tempDirectory}`;
        expect(processOutput.split('\n')[0]).not.toContain(storage.tempDirectory);
        expect(await storage.release(true)).toBe(false);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);

        processOutput = undefined;
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        processOutput = '';
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        processOutput = '123 1 123 4096 node -e completed';
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(false);
    });

    it('keeps crash recovery unknown while allowing local tracked-tree cleanup under explicit platform policy', async () => {
        const root = fixture();
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
            localReleaseAllowed: () => true,
        };
        const storage = ownedStorage(root, ports);
        storage.recordProcesses(fakeReclaimer, new Map());
        const record = readOwner(storage.tempDirectory);

        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(await storage.release(false)).toBe(false);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(await storage.release(true)).toBe(true);
        expect(existsSync(storage.tempDirectory)).toBe(false);
        expect(ports.sessionState(record, storage.tempDirectory)).toBe('unknown');
    });

    it('preserves live owners, live descendants and unavailable census, then reclaims a proven dead run', () => {
        const root = fixture();
        const storage = ownedStorage(root);
        let ownerState: ReturnType<StorageRecoveryPorts['identityState']> = 'alive';
        let sessionState: ReturnType<StorageRecoveryPorts['sessionState']> = 'dead';
        const ports: StorageRecoveryPorts = { identityState: () => ownerState, sessionState: () => sessionState };
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        ownerState = 'dead';
        sessionState = 'alive';
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        sessionState = 'unknown';
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        sessionState = 'dead';
        recoverGuardStorage(root, ports, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(false);
    });

    it('preserves unowned, malformed, rebound and symlinked storage plus uncertain PID identity', () => {
        const root = fixture();
        const foreign = join(root, 'foreign');
        mkdirSync(foreign);
        writeFileSync(join(foreign, 'keep'), 'foreign');
        const storage = ownedStorage(root);
        const ownerPath = join(dirname(storage.tempDirectory), 'owner.json');
        const original = readFileSync(ownerPath, 'utf8');
        for (const corrupt of [
            '{',
            JSON.stringify({ ...readOwner(storage.tempDirectory), token: randomUUID() }),
            JSON.stringify({ ...readOwner(storage.tempDirectory), directoryIdentity: '1:1' }),
        ]) {
            writeFileSync(ownerPath, corrupt);
            recoverGuardStorage(root, deadPorts, fakeReclaimer);
            expect(existsSync(storage.tempDirectory)).toBe(true);
            writeFileSync(ownerPath, original);
        }
        recoverGuardStorage(root, { ...deadPorts, identityState: () => 'unknown' }, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        rmSync(ownerPath);
        symlinkSync(join(foreign, 'keep'), ownerPath);
        symlinkSync(foreign, join(root, randomUUID()));
        mkdirSync(join(root, randomUUID()));
        recoverGuardStorage(root, deadPorts, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(readFileSync(join(foreign, 'keep'), 'utf8')).toBe('foreign');
        const rootLink = join(fixture(), 'root-link');
        symlinkSync(foreign, rootLink);
        expect(() => recoverGuardStorage(rootLink, deadPorts, fakeReclaimer)).toThrow(/real directory/);
    });

    it('preserves a live reclaimer and safely recovers the same payload after two reclaimer crashes', () => {
        const root = fixture();
        const storage = ownedStorage(root);
        const owner = readOwner(storage.tempDirectory);
        writeFileSync(join(storage.tempDirectory, 'payload'), 'owned');
        let checks = 0;
        expect(reclaimGuardStorage({ root, owner, reclaimer: fakeReclaimer, canRemove: () => checks++ === 0 })).toBe(
            false
        );
        expect(existsSync(storage.tempDirectory)).toBe(false);
        expect(claimPayloads(root)).toHaveLength(1);
        recoverGuardStorage(
            root,
            { ...deadPorts, identityState: (identity) => (identity.pid === fakeReclaimer.pid ? 'alive' : 'dead') },
            fakeOwner
        );
        expect(claimPayloads(root)).toHaveLength(1);
        let secondChecks = 0;
        recoverGuardStorage(
            root,
            { ...deadPorts, sessionState: () => (secondChecks++ < 2 ? 'dead' : 'unknown') },
            fakeOwner
        );
        expect(claimPayloads(root)).toHaveLength(1);
        recoverGuardStorage(root, deadPorts, fakeReclaimer);
        expect(claimPayloads(root)).toEqual([]);
        expect(readdirSync(join(root, '.claims'))).toEqual([]);
    });

    it('rechecks supervisor liveness immediately before claiming a run', () => {
        const root = fixture();
        const storage = ownedStorage(root);
        let checks = 0;
        recoverGuardStorage(
            root,
            { ...deadPorts, identityState: () => (checks++ === 0 ? 'dead' : 'alive') },
            fakeReclaimer
        );
        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(claimPayloads(root)).toEqual([]);
    });

    it('serializes competing real scavengers with atomic payload claims and preserves an unowned sibling', async () => {
        const root = fixture();
        const storage = ownedStorage(root);
        const foreign = join(root, 'foreign');
        mkdirSync(foreign);
        writeFileSync(join(foreign, 'keep'), 'foreign');
        const code = `const { recoverGuardStorage } = await import(${JSON.stringify(storagePath)}); recoverGuardStorage(${JSON.stringify(root)}, { identityState: (identity) => { if (identity.pid === ${fakeOwner.pid}) return 'dead'; try { process.kill(identity.pid, 0); return 'alive'; } catch { return 'dead'; } }, sessionState: () => 'dead' }, { pid: process.pid, startedAt: 'test-reclaimer' });`;
        const children: ChildProcess[] = [
            spawn(process.execPath, ['--input-type=module', '-e', code]),
            spawn(process.execPath, ['--input-type=module', '-e', code]),
        ];
        const exits = await Promise.all(
            children.map(
                (child) =>
                    new Promise<number | null>((resolve, reject) => {
                        child.once('error', reject);
                        child.once('close', resolve);
                    })
            )
        );
        expect(exits).toEqual([0, 0]);
        expect(existsSync(storage.tempDirectory)).toBe(false);
        expect(readFileSync(join(foreign, 'keep'), 'utf8')).toBe('foreign');
        expect(claimPayloads(root)).toEqual([]);
    });

    it('bounds startup recovery proof work across many retained directories', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens: string[] = [];
        for (let index = 0; index < 12; index += 1) {
            tokens.push(basename(dirname(ownedStorage(root, retainedPorts).tempDirectory)));
        }
        let clock = 0;
        const proved: string[] = [];
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (owner) => {
                clock += 400;
                proved.push(owner.token);
                return 'unknown';
            },
        };
        recoverGuardStorage(root, ports, fakeReclaimer, { now: () => clock, budgetMs: 1_000 });
        expect(proved.length).toBeGreaterThan(0);
        // Three 400 ms proofs fit the one second budget; the proof in flight may overrun it.
        expect(proved.length).toBeLessThanOrEqual(3);
        expect(proved.length).toBeLessThan(tokens.length);
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
    });

    it('bounds startup recovery proof work in the claimed-payload pass', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        for (let index = 0; index < 12; index += 1) {
            const storage = ownedStorage(root, retainedPorts);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner: readOwner(storage.tempDirectory),
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
        }
        const payloads = claimPayloads(root);
        expect(payloads).toHaveLength(12);
        let clock = 0;
        const proved: string[] = [];
        const ports: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (owner) => {
                clock += 400;
                proved.push(owner.token);
                return 'unknown';
            },
        };
        recoverGuardStorage(root, ports, fakeReclaimer, { now: () => clock, budgetMs: 1_000 });
        expect(proved.length).toBeGreaterThan(0);
        expect(proved.length).toBeLessThanOrEqual(3);
        expect(proved.length).toBeLessThan(payloads.length);
        expect(payloads.every((payload) => existsSync(join(payload, 'tmp')))).toBe(true);
    });

    it('gives the claimed-payload pass its own bounded window after the direct pass', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        for (let index = 0; index < 4; index += 1) {
            ownedStorage(root, retainedPorts);
        }
        const claimed = ownedStorage(root, retainedPorts);
        let checks = 0;
        expect(
            reclaimGuardStorage({
                root,
                owner: readOwner(claimed.tempDirectory),
                reclaimer: fakeReclaimer,
                canRemove: () => checks++ === 0,
            })
        ).toBe(false);
        const claimPayload = claimPayloads(root)[0];
        expect(claimPayload).toBeDefined();
        const claimToken = readOwner(join(claimPayload ?? '', 'tmp')).token;
        let clock = 0;
        const proved = new Set<string>();
        recoverGuardStorage(
            root,
            {
                identityState: () => 'dead',
                sessionState: (owner) => {
                    clock += 400;
                    proved.add(owner.token);
                    return 'unknown';
                },
            },
            fakeReclaimer,
            { now: () => clock, budgetMs: 1_000 }
        );
        expect(proved.has(claimToken)).toBe(true);
    });

    it('rotates the bounded recovery window across repeated starts', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 7 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const fallback = 2;
        const rotated = [...sorted.slice(fallback), ...sorted.slice(0, fallback)];
        const visited: string[] = [];
        for (let attempt = 0; attempt < tokens.length; attempt += 1) {
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        visited.push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => 0, budgetMs: 0, random: randomAtOffset(tokens.length, fallback) }
            );
        }
        // The fresh root starts at its injected random fallback; the persisted cursor then carries the
        // same reclaimer identity through every candidate in the rotated sorted order.
        expect(visited).toEqual(rotated);
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
    });

    it('advances the durable recovery cursor across distinct reclaimers sharing a PID remainder', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 5 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const visited: string[] = [];
        const remainder = 1;
        const rotated = [...sorted.slice(remainder), ...sorted.slice(0, remainder)];
        const firstPid = 100_000 - (100_000 % tokens.length) + remainder;
        for (let attempt = 0; attempt < tokens.length; attempt += 1) {
            const pid = firstPid + attempt * tokens.length;
            expect(pid % tokens.length).toBe(remainder);
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        visited.push(owner.token);
                        return 'unknown';
                    },
                },
                { pid, startedAt: fakeReclaimer.startedAt },
                { now: () => 0, budgetMs: 0, random: randomAtOffset(tokens.length, remainder) }
            );
        }
        // The shared injected random fallback chooses the first candidate; the durable token cursor then
        // advances through the rest of the rotation regardless of the shared PID remainder.
        expect(visited).toEqual(rotated);
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
    });

    it('continues a partial recovery cursor window and wraps the token-keyed cursor', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 5 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const fallback = 2;
        const rotated = [...sorted.slice(fallback), ...sorted.slice(0, fallback)];
        let clock = 0;
        const visited: string[] = [];
        const passes: string[][] = [];
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const pass: string[] = [];
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        clock += 600;
                        pass.push(owner.token);
                        visited.push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => clock, budgetMs: 1_000, random: randomAtOffset(tokens.length, fallback) }
            );
            expect(pass.length).toBeGreaterThan(0);
            expect(pass.length).toBeLessThan(tokens.length);
            expect(readFileSync(join(root, recoveryCursorFiles.direct), 'utf8')).toBe(pass.at(-1));
            passes.push(pass);
        }
        // Two 600 ms proofs fit the 1000 ms window; the fresh root starts at the injected random fallback,
        // then the cursor continues after the last attempted token, covers the rotated sorted set,
        // wraps to its start and continues.
        expect(visited).toEqual([...rotated, ...rotated.slice(0, 3)]);
        expect(passes.at(-1)).toEqual(rotated.slice(1, 3));
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
    });

    it.each([
        { input: 'malformed text' },
        { input: 'symlinked UUID content' },
        { input: 'oversized content' },
    ] as const)('ignores $input recovery cursor input and starts at its random fallback token', ({ input }) => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 4 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const nextToken = sorted[1] ?? '';
        const fallbackIndex = 1;
        const fallbackToken = sorted[fallbackIndex] ?? '';
        expect(nextToken).not.toBe('');
        expect(fallbackToken).not.toBe('');
        const cursorPath = join(root, recoveryCursorFiles.direct);
        const targetPath = join(root, 'uuid-cursor-target');
        if (input === 'malformed text') {
            writeFileSync(cursorPath, 'not-a-recovery-token\n');
        } else if (input === 'symlinked UUID content') {
            symlinkSync(targetPath, cursorPath);
        } else {
            writeFileSync(cursorPath, nextToken.repeat(256));
        }
        writeFileSync(targetPath, nextToken);
        const visited: string[] = [];
        expect(() =>
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        visited.push(owner.token);
                        return owner.token === fallbackToken ? 'alive' : 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => 0, budgetMs: 0, random: randomAtOffset(tokens.length, fallbackIndex) }
            )
        ).not.toThrow();
        expect(visited).toEqual([fallbackToken]);
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
        expect(readFileSync(cursorPath, 'utf8')).toBe(fallbackToken);
        expect(lstatSync(cursorPath).isSymbolicLink()).toBe(false);
        expect(readFileSync(targetPath, 'utf8')).toBe(nextToken);
    });

    it('reclaims a dead candidate within three session censuses and does not start the next candidate', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 2 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const deadToken = sorted[0] ?? '';
        const nextToken = sorted[1] ?? '';
        expect(deadToken).not.toBe('');
        expect(nextToken).not.toBe('');
        // The injected random fallback chooses the first sorted candidate.
        let clock = 0;
        const proved: string[] = [];
        recoverGuardStorage(
            root,
            {
                identityState: () => 'dead',
                sessionState: (owner) => {
                    clock += 400;
                    proved.push(owner.token);
                    return owner.token === deadToken ? 'dead' : 'unknown';
                },
            },
            fakeReclaimer,
            { now: () => clock, budgetMs: 1_000, random: randomAtOffset(tokens.length, 0) }
        );
        expect(proved).toHaveLength(3);
        expect(proved).toEqual([deadToken, deadToken, deadToken]);
        expect(proved.length).toBeLessThanOrEqual(3);
        expect(proved).not.toContain(nextToken);
        expect(existsSync(join(root, deadToken))).toBe(false);
        expect(existsSync(join(root, nextToken, 'tmp'))).toBe(true);
        expect(claimPayloads(root)).toEqual([]);
    });

    it('continues a partial claimed recovery cursor window and wraps the token-keyed claims cursor', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 5 }, () => {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
            return owner.token;
        });
        removeRecoveryCursors(root);
        const pairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        expect(pairs).toHaveLength(tokens.length);
        const claimTokenByPayload = new Map(pairs.map((pair) => [pair.payloadToken, pair.claimToken]));
        const payloadByClaimToken = new Map(pairs.map((pair) => [pair.claimToken, pair.payloadToken]));
        const orderedClaimTokens = pairs.map((pair) => pair.claimToken);
        const fallback = 2;
        const rotatedClaimTokens = [...orderedClaimTokens.slice(fallback), ...orderedClaimTokens.slice(0, fallback)];
        const rotatedPayloadTokens = rotatedClaimTokens.map((token) => payloadByClaimToken.get(token) ?? '');
        let clock = 0;
        const visited: string[] = [];
        const passes: string[][] = [];
        for (let attempt = 0; attempt < 4; attempt += 1) {
            const pass: string[] = [];
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        clock += 600;
                        const claimToken = claimTokenByPayload.get(owner.token);
                        expect(claimToken).toBeDefined();
                        pass.push(claimToken ?? '');
                        visited.push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => clock, budgetMs: 1_000, random: randomAtOffset(pairs.length, fallback) }
            );
            expect(pass.length).toBeGreaterThan(0);
            expect(pass.length).toBeLessThan(tokens.length);
            expect(readFileSync(join(root, recoveryCursorFiles.claims), 'utf8')).toBe(pass.at(-1));
            passes.push(pass);
        }
        expect(visited).toEqual([...rotatedPayloadTokens, ...rotatedPayloadTokens.slice(0, 3)]);
        expect(passes.at(-1)).toEqual(rotatedClaimTokens.slice(1, 3));
        expect(claimPayloads(root)).toHaveLength(tokens.length);
    });

    it('rotates claimed recovery past a precreated claims cursor directory', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 5 }, () => {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
            return owner.token;
        });
        removeRecoveryCursors(root);
        const cursorPath = join(root, recoveryCursorFiles.claims);
        mkdirSync(cursorPath);
        const pairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        expect(pairs).toHaveLength(tokens.length);
        const fallback = 2;
        const rotatedClaimTokens = [
            ...pairs.slice(fallback).map((pair) => pair.claimToken),
            ...pairs.slice(0, fallback).map((pair) => pair.claimToken),
        ];
        const rotatedPayloadTokens = [
            ...pairs.slice(fallback).map((pair) => pair.payloadToken),
            ...pairs.slice(0, fallback).map((pair) => pair.payloadToken),
        ];
        const visited: string[] = [];
        for (let attempt = 0; attempt < tokens.length; attempt += 1) {
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        visited.push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => 0, budgetMs: 0, random: randomAtOffset(pairs.length, fallback) }
            );
        }
        expect(visited).toEqual(rotatedPayloadTokens);
        expect(readFileSync(cursorPath, 'utf8')).toBe(rotatedClaimTokens.at(-1));
        expect(lstatSync(cursorPath).isFile()).toBe(true);
        expect(claimPayloads(root)).toHaveLength(tokens.length);
    });

    it('rotates both recovery passes past precreated direct and claims cursor directories', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const directTokens = Array.from({ length: 3 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        const claimTokens = Array.from({ length: 3 }, () => {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
            return owner.token;
        });
        removeRecoveryCursors(root);
        mkdirSync(join(root, recoveryCursorFiles.direct));
        mkdirSync(join(root, recoveryCursorFiles.claims));
        const claims = new Set(claimTokens);
        const visitedDirect: string[] = [];
        const visitedClaims: string[] = [];
        const fallback = 1;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        (claims.has(owner.token) ? visitedClaims : visitedDirect).push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => 0, budgetMs: 0, random: randomAtOffset(directTokens.length, fallback) }
            );
        }
        const sortedDirect = [...directTokens].sort();
        const rotatedDirect = [...sortedDirect.slice(fallback), ...sortedDirect.slice(0, fallback)];
        const orderedClaimPairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        const orderedClaimPayloads = orderedClaimPairs.map((pair) => pair.payloadToken);
        expect(orderedClaimPayloads).toHaveLength(claimTokens.length);
        const rotatedClaims = [...orderedClaimPayloads.slice(fallback), ...orderedClaimPayloads.slice(0, fallback)];
        expect(visitedDirect).toEqual(rotatedDirect);
        expect(visitedClaims).toEqual(rotatedClaims);
        expect(lstatSync(join(root, recoveryCursorFiles.direct)).isFile()).toBe(true);
        expect(lstatSync(join(root, recoveryCursorFiles.claims)).isFile()).toBe(true);
    });

    it.each([
        { clock: 'frozen', stride: 0 },
        { clock: 'periodic', stride: 4 },
    ] as const)('rotates both recovery passes past non-empty cursor directories under a $clock clock', ({ stride }) => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const directTokens = Array.from({ length: 4 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        const claimTokens = new Set<string>();
        for (let index = 0; index < 4; index += 1) {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            claimTokens.add(owner.token);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
        }
        removeRecoveryCursors(root);
        for (const name of Object.values(recoveryCursorFiles)) {
            const path = join(root, name);
            mkdirSync(path);
            writeFileSync(join(path, 'keep'), 'foreign content');
        }
        const orderedClaimPairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        const orderedClaimPayloads = orderedClaimPairs.map((pair) => pair.payloadToken);
        expect(orderedClaimPayloads).toHaveLength(4);
        let clock = 0;
        const visitedDirect: string[] = [];
        const visitedClaims: string[] = [];
        for (let attempt = 0; attempt < directTokens.length; attempt += 1) {
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        (claimTokens.has(owner.token) ? visitedClaims : visitedDirect).push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => clock, budgetMs: 0, random: randomAtOffset(directTokens.length, attempt) }
            );
            clock += stride;
        }
        // A frozen clock, or a stride that is a multiple of the candidate count, pins the old
        // clock-and-PID offset to one candidate. Random starts cover every candidate in both
        // passes instead.
        expect(visitedDirect).toEqual([...directTokens].sort());
        expect(visitedClaims).toEqual(orderedClaimPayloads);
        for (const name of Object.values(recoveryCursorFiles)) {
            const path = join(root, name);
            expect(lstatSync(path).isDirectory()).toBe(true);
            expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('foreign content');
        }
    });

    it('varies the recovery start from the injected random value when the cursor path cannot be persisted', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const directTokens = Array.from({ length: 4 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        const claimTokens = Array.from({ length: 4 }, () => {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
            return owner.token;
        });
        removeRecoveryCursors(root);
        for (const name of Object.values(recoveryCursorFiles)) {
            const path = join(root, name);
            mkdirSync(path);
            writeFileSync(join(path, 'keep'), 'foreign content');
        }
        const claims = new Set(claimTokens);
        const visitedDirect: string[] = [];
        const visitedClaims: string[] = [];
        let clock = 0;
        for (let attempt = 0; attempt < 4; attempt += 1) {
            clock += 1;
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        (claims.has(owner.token) ? visitedClaims : visitedDirect).push(owner.token);
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                { now: () => clock, budgetMs: 0, random: randomAtOffset(directTokens.length, attempt) }
            );
        }
        // Four starts with distinct injected random offsets cover every candidate in both passes.
        expect(new Set(visitedDirect)).toEqual(new Set(directTokens));
        expect(new Set(visitedClaims)).toEqual(new Set(claimTokens));
        expect(visitedDirect).toHaveLength(4);
        expect(visitedClaims).toHaveLength(4);
        for (const name of Object.values(recoveryCursorFiles)) {
            const path = join(root, name);
            expect(lstatSync(path).isDirectory()).toBe(true);
            expect(readFileSync(join(path, 'keep'), 'utf8')).toBe('foreign content');
        }
    });

    it('rotates partial recovery windows under a periodic clock until every candidate is attempted', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const directTokens = Array.from({ length: 6 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        const claimTokens = new Set<string>();
        for (let index = 0; index < 6; index += 1) {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            claimTokens.add(owner.token);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
        }
        removeRecoveryCursors(root);
        for (const name of Object.values(recoveryCursorFiles)) {
            const path = join(root, name);
            mkdirSync(path);
            writeFileSync(join(path, 'keep'), 'foreign content');
        }
        const orderedClaimPairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        const orderedClaimPayloads = orderedClaimPairs.map((pair) => pair.payloadToken);
        expect(orderedClaimPayloads).toHaveLength(6);
        let clock = 0;
        const visitedDirect: string[] = [];
        const visitedClaims: string[] = [];
        const windows: { direct: number; claims: number }[] = [];
        for (let attempt = 0; attempt < 3; attempt += 1) {
            let directAttempts = 0;
            let claimAttempts = 0;
            recoverGuardStorage(
                root,
                {
                    identityState: () => 'dead',
                    sessionState: (owner) => {
                        clock += 600;
                        if (claimTokens.has(owner.token)) {
                            claimAttempts += 1;
                            visitedClaims.push(owner.token);
                        } else {
                            directAttempts += 1;
                            visitedDirect.push(owner.token);
                        }
                        return 'unknown';
                    },
                },
                fakeReclaimer,
                {
                    now: () => clock,
                    budgetMs: 1_000,
                    random: randomAtOffset(directTokens.length, attempt * 2),
                }
            );
            windows.push({ direct: directAttempts, claims: claimAttempts });
        }
        // Pass starts advance by 1200 ms, a multiple of the six-candidate count, so the old
        // clock-and-PID offset retries the same two candidates each time. Rotating random starts
        // move the two-candidate window across all six candidates in both passes.
        expect(windows).toEqual([
            { direct: 2, claims: 2 },
            { direct: 2, claims: 2 },
            { direct: 2, claims: 2 },
        ]);
        expect(visitedDirect).toEqual([...directTokens].sort());
        expect(visitedClaims).toEqual(orderedClaimPayloads);
        expect(claimPayloads(root)).toHaveLength(6);
    });

    it('trusts a stored recovery cursor only while its destination can be rewritten', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 4 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const cursorToken = sorted[0] ?? '';
        expect(cursorToken).not.toBe('');
        const cursorPath = join(root, recoveryCursorFiles.direct);
        writeFileSync(cursorPath, cursorToken);
        const visited: string[] = [];
        let clock = 0;
        try {
            chmodSync(root, 0o500);
            for (let attempt = 0; attempt < 4; attempt += 1) {
                clock += 1;
                recoverGuardStorage(
                    root,
                    {
                        identityState: () => 'dead',
                        sessionState: (owner) => {
                            visited.push(owner.token);
                            return 'unknown';
                        },
                    },
                    fakeReclaimer,
                    { now: () => clock, budgetMs: 0, random: randomAtOffset(tokens.length, attempt) }
                );
            }
        } finally {
            chmodSync(root, 0o700);
        }
        // The stored token is readable but cannot be atomically replaced while the root is
        // read-only; the injected random fallback must still cover every candidate.
        expect(visited).toEqual(sorted);
        expect(readFileSync(cursorPath, 'utf8')).toBe(sorted[0]);
    });

    it('persists the recovery cursor before a candidate proof can be interrupted', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const tokens = Array.from({ length: 3 }, () =>
            basename(dirname(ownedStorage(root, retainedPorts).tempDirectory))
        );
        removeRecoveryCursors(root);
        const sorted = [...tokens].sort();
        const chosenIndex = fakeReclaimer.pid % tokens.length;
        const chosen = sorted[chosenIndex] ?? '';
        expect(chosen).not.toBe('');
        const cursorPath = join(root, recoveryCursorFiles.direct);
        const persistedDuringProof: (string | undefined)[] = [];
        recoverGuardStorage(
            root,
            {
                identityState: () => 'dead',
                sessionState: (owner) => {
                    persistedDuringProof.push(
                        owner.token === chosen && existsSync(cursorPath) ? readFileSync(cursorPath, 'utf8') : undefined
                    );
                    return 'unknown';
                },
            },
            fakeReclaimer,
            { now: () => 0, budgetMs: 0, random: randomAtOffset(tokens.length, chosenIndex) }
        );
        expect(persistedDuringProof).toEqual([chosen]);
        expect(readFileSync(cursorPath, 'utf8')).toBe(chosen);
        expect(tokens.every((token) => existsSync(join(root, token, 'tmp')))).toBe(true);
    });

    it('covers every claim by random fallback when a stored claims cursor cannot be rewritten', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        for (let index = 0; index < 4; index += 1) {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
        }
        removeRecoveryCursors(root);
        const pairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        expect(pairs).toHaveLength(4);
        const claimTokens = pairs.map((pair) => pair.claimToken);
        const claimTokenByPayload = new Map(pairs.map((pair) => [pair.payloadToken, pair.claimToken]));
        const cursorPath = join(root, recoveryCursorFiles.claims);
        writeFileSync(cursorPath, claimTokens[0] ?? '');
        const visitedClaims: string[] = [];
        try {
            chmodSync(root, 0o500);
            for (let attempt = 0; attempt < claimTokens.length; attempt += 1) {
                recoverGuardStorage(
                    root,
                    {
                        identityState: () => 'dead',
                        sessionState: (owner) => {
                            const claimToken = claimTokenByPayload.get(owner.token);
                            expect(claimToken).toBeDefined();
                            visitedClaims.push(claimToken ?? '');
                            return 'unknown';
                        },
                    },
                    fakeReclaimer,
                    { now: () => 0, budgetMs: 0, random: randomAtOffset(claimTokens.length, attempt) }
                );
            }
        } finally {
            chmodSync(root, 0o700);
        }
        // The valid stored cursor is readable but cannot be atomically replaced while the root
        // is read-only, so each start uses the injected random fallback instead.
        expect(visitedClaims).toEqual(claimTokens);
        expect(readFileSync(cursorPath, 'utf8')).toBe(claimTokens[0]);
        expect(lstatSync(cursorPath).isFile()).toBe(true);
        expect(claimPayloads(root)).toHaveLength(4);
    });

    it('persists the claims recovery cursor before a claim proof can be interrupted', () => {
        const root = fixture();
        const retainedPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        for (let index = 0; index < 3; index += 1) {
            const storage = ownedStorage(root, retainedPorts);
            const owner = readOwner(storage.tempDirectory);
            let checks = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner,
                    reclaimer: fakeReclaimer,
                    canRemove: () => checks++ === 0,
                })
            ).toBe(false);
        }
        removeRecoveryCursors(root);
        const pairs = claimPayloads(root)
            .map((payload) => ({
                claimToken: basename(dirname(payload)),
                payloadToken: basename(payload),
            }))
            .sort((left, right) => left.claimToken.localeCompare(right.claimToken));
        expect(pairs).toHaveLength(3);
        const chosenIndex = 1;
        const chosen = pairs[chosenIndex];
        expect(chosen).toBeDefined();
        if (chosen === undefined) {
            throw new Error('chosen claim missing');
        }
        const claimTokenByPayload = new Map(pairs.map((pair) => [pair.payloadToken, pair.claimToken]));
        const cursorPath = join(root, recoveryCursorFiles.claims);
        const persistedDuringProof: (string | undefined)[] = [];
        recoverGuardStorage(
            root,
            {
                identityState: () => 'dead',
                sessionState: (owner) => {
                    if (claimTokenByPayload.get(owner.token) === chosen.claimToken) {
                        persistedDuringProof.push(
                            existsSync(cursorPath) ? readFileSync(cursorPath, 'utf8') : undefined
                        );
                    }
                    return 'unknown';
                },
            },
            fakeReclaimer,
            { now: () => 0, budgetMs: 0, random: randomAtOffset(pairs.length, chosenIndex) }
        );
        expect(persistedDuringProof).toEqual([chosen.claimToken]);
        expect(readFileSync(cursorPath, 'utf8')).toBe(chosen.claimToken);
        expect(claimPayloads(root)).toHaveLength(3);
    });
});

describe('disk reserve contract', () => {
    it('uses a 5 GiB default and refuses unavailable, invalid and throwing disk samples', () => {
        expect(DEFAULT_DISK_RESERVE_BYTES).toBe(5 * 1024 ** 3);
        for (const sample of [undefined, Number.NaN, -1, Number.POSITIVE_INFINITY]) {
            expect(diskStorageFailure(['/'], 1, () => sample)?.reason).toBe('monitor');
        }
        expect(
            diskStorageFailure(['/'], 1, () => {
                throw new Error('statfs failed');
            })?.reason
        ).toBe('monitor');
        expect(diskStorageFailure(['/'], 100, () => 100)).toBeUndefined();
    });

    it('accepts a bounded CLI reserve and forwards it through normal invocation', async () => {
        expect(parseCliArgs(['--disk-reserve-mib', '123', '--', 'node']).diskReserveBytes).toBe(123 * 1024 ** 2);
        for (const value of ['0', '-1', 'NaN', '1.5', '9007199254740991']) {
            expect(() => parseCliArgs(['--disk-reserve-mib', value, '--', 'node'])).toThrow(/disk-reserve-mib/);
        }
        let observed: number | undefined;
        const code = await main(['--disk-reserve-mib', '123', '--', 'node'], {
            cwd: fixture(),
            detectLane: () => undefined,
            assertModulesPreflight: () => undefined,
            runCommand: async (input) => {
                observed = input.diskReserveBytes;
                return {
                    code: 0,
                    signal: null,
                    output: '',
                    omittedBytes: 0,
                    peakRssBytes: 0,
                    maxRssBytes: 512 * 1024 ** 2,
                    durationMs: 0,
                };
            },
        });
        expect(code).toBe(0);
        expect(observed).toBe(123 * 1024 ** 2);
    });

    it('rejects an inherited reserve that is not a whole positive MiB count, as the CLI does', async () => {
        for (const value of ['1.5', '0.5', '0', '-1', 'NaN', '9007199254740991']) {
            await expect(
                guarded(fixture(), { diskReserveBytes: undefined, env: { ...process.env, [DISK_RESERVE_ENV]: value } }),
                value
            ).rejects.toThrow(/disk reserve/);
        }
    });
});

describe('unproved guard storage', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it.each([
        { status: 'reused', current: '2026-11-10T10:00:00.000Z', errno: undefined, verdict: 'replaced', reads: 1 },
        { status: 'start-unavailable', current: undefined, errno: undefined, verdict: 'unknown', reads: 1 },
        {
            status: 'probe-unavailable',
            current: '2026-11-09T10:00:00.000Z',
            errno: 'EPERM',
            verdict: 'unknown',
            reads: 1,
        },
        {
            status: 'probe-unavailable',
            current: '2026-11-09T10:00:00.000Z',
            errno: 'EACCES',
            verdict: 'unknown',
            reads: 1,
        },
        { status: 'matching', current: '2026-11-09T10:00:00.000Z', errno: undefined, verdict: 'alive', reads: 1 },
        { status: 'absent', current: '2026-11-09T10:00:00.000Z', errno: 'ESRCH', verdict: 'dead', reads: 0 },
    ] as const)('captures the original storage identity observation for $status $errno', (item) => {
        const reports: string[] = [];
        let reads = 0;
        const verdict = storageIdentityState(
            { pid: 200, startedAt: '2026-11-09T10:00:00.000Z' },
            (reason) => reports.push(reason),
            {
                kill: (_pid, signal) => {
                    expect(signal).toBe(0);
                    if (item.errno !== undefined) {
                        throw Object.assign(new Error('private syscall message'), { code: item.errno });
                    }
                    return true;
                },
                processStartedAt: () => {
                    reads += 1;
                    return item.current;
                },
            }
        );
        expect(verdict).toBe(item.verdict);
        expect(reads).toBe(item.reads);
        const expectedReports: string[] = [];
        if (item.verdict === 'unknown') {
            expectedReports.push(
                `session-identity-unknown:pid=200:status=${item.status}${item.errno === undefined ? '' : `:errno=${item.errno}`}`
            );
        }
        expect(reports).toEqual(expectedReports);
    });
    type CensusHost = NonNullable<Parameters<typeof runGuardedCommand>[0]['storageHost']>;
    const censusReporting = (verdict: 'alive' | 'dead' | 'unknown', ...reasons: string[]): CensusHost => ({
        fileState: (_tempDirectories, _ownedPids, report) => {
            for (const reason of reasons) {
                report(reason);
            }
            return verdict;
        },
    });
    const transientReason = 'lsof-live-pid-missing:count=1:pid/uid/state=77/501/R';
    // Each census call takes the next step; the last step repeats.
    const censusSequence = (...steps: [verdict: 'alive' | 'dead' | 'unknown', ...reasons: string[]][]): CensusHost => {
        let call = 0;
        return {
            fileState: (_tempDirectories, _ownedPids, report) => {
                const [verdict, ...reasons] = steps[Math.min(call, steps.length - 1)] ?? ['unknown'];
                call += 1;
                for (const reason of reasons) {
                    report(reason);
                }
                return verdict;
            },
        };
    };
    type StorageFactory = NonNullable<Parameters<typeof runGuardedCommand>[0]['storageFactory']>;
    // Rewrites the owner record so the reclaim declines even after a census that said dead.
    const tamperedRecord: StorageFactory = (input) => {
        const storage = createGuardStorage(input);
        const ownerPath = join(dirname(storage.tempDirectory), 'owner.json');
        return {
            ...storage,
            release: async (treeStopped) => {
                const record = JSON.parse(readFileSync(ownerPath, 'utf8'));
                writeFileSync(ownerPath, `${JSON.stringify({ ...record, phase: 'spawning' })}\n`);
                return storage.release(treeStopped);
            },
        };
    };
    // The release itself finishes on a transient census and then reports an error.
    const throwingRelease: StorageFactory = (input) => {
        const storage = createGuardStorage(input);
        return {
            ...storage,
            release: async (treeStopped) => {
                await storage.release(treeStopped);
                throw new Error('release failed after the census');
            },
        };
    };

    function laneFor(root: string) {
        const worktreePath = join(root, '.agents', 'worktrees', 'agent-1-lane');
        mkdirSync(worktreePath, { recursive: true });
        return {
            primaryRoot: root,
            laneName: 'agent-1-lane',
            branch: 'agent/1/lane',
            headSha: '5555555555555555555555555555555555555555',
            worktreePath,
        };
    }

    async function runCli(
        root: string,
        options: Partial<Parameters<typeof runGuardedCommand>[0]>
    ): Promise<{ code: number; lines: string[]; result: Awaited<ReturnType<typeof runGuardedCommand>> | undefined }> {
        const lane = laneFor(root);
        const lines: string[] = [];
        const capture = (...parts: unknown[]) => void lines.push(parts.join(' '));
        const spies = [
            vi.spyOn(console, 'log').mockImplementation(capture),
            vi.spyOn(console, 'warn').mockImplementation(capture),
            vi.spyOn(console, 'error').mockImplementation(capture),
        ];
        let result: Awaited<ReturnType<typeof runGuardedCommand>> | undefined;
        try {
            const code = await main(['--', process.execPath], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                assertModulesPreflight: () => {},
                runCommand: async (input) => {
                    result = await guarded(root, { ...input, ...options });
                    return result;
                },
                log: (line) => lines.push(line),
                error: (line) => lines.push(line),
            });
            return { code, lines, result };
        } finally {
            for (const spy of spies) {
                spy.mockRestore();
            }
        }
    }

    it('retains the actual storage owner linkage in a new stop receipt', async () => {
        const root = fixture();
        let observedOwner: { token: string; directoryIdentity: string; owner: unknown; phase: string } | undefined;
        const { code, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusReporting('alive'),
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: (stopped) => {
                        observedOwner = JSON.parse(readFileSync(join(storage.payloadPath(), 'owner.json'), 'utf8'));
                        return storage.release(stopped);
                    },
                };
            },
        });
        expect(code).toBe(1);
        expect(result?.reason).toBe('leak');
        expect(observedOwner).toBeDefined();
        const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
        expect(receipt.original).toMatchObject({
            reason: 'leak',
            phase: observedOwner?.phase,
            run: {
                token: observedOwner?.token,
                supervisor: observedOwner?.owner,
                directoryIdentity: observedOwner?.directoryIdentity,
            },
            process: 'exited',
            storage: 'held',
        });
    });

    it('records actual removal and original identity on a timed-out guarded run', async () => {
        const root = fixture();
        let written: { token: string; directoryIdentity: string; owner: unknown } | undefined;
        const { code, result } = await runCli(root, {
            args: ['-e', 'setInterval(() => {}, 1000)'],
            timeoutMs: 200,
            storageHost: censusReporting('dead'),
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: (stopped) => {
                        written ??= JSON.parse(readFileSync(join(storage.payloadPath(), 'owner.json'), 'utf8'));
                        return storage.release(stopped);
                    },
                };
            },
        });
        expect(code).toBe(1);
        expect(result?.reason).toBe('timeout');
        const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
        expect(receipt.original).toMatchObject({
            reason: 'timeout',
            process: 'exited',
            storage: 'removed',
            run: { token: written?.token, supervisor: written?.owner, directoryIdentity: written?.directoryIdentity },
        });
    });

    it('retains original writer identity without adopting a replaced owner on a stopped run', async () => {
        const root = fixture();
        let written: { token: string; directoryIdentity: string; owner: unknown } | undefined;
        const { code } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusReporting('dead'),
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: (stopped) => {
                        const path = join(storage.payloadPath(), 'owner.json');
                        const current = JSON.parse(readFileSync(path, 'utf8'));
                        written ??= current;
                        writeFileSync(path, JSON.stringify({ ...current, token: randomUUID() }));
                        return storage.release(stopped);
                    },
                };
            },
        });
        expect(code).toBe(1);
        const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
        expect(receipt.original.run).toEqual({
            token: written?.token,
            supervisor: written?.owner,
            directoryIdentity: written?.directoryIdentity,
        });
        expect(receipt.original.storage).toBe('unknown');
    });

    it('does not report removal when a claimed payload disappears before a later release', async () => {
        const root = fixture();
        let calls = 0;
        const storage = ownedStorage(join(root, 'storage'), {
            identityState: () => 'dead',
            sessionState: () => (++calls === 2 ? 'unknown' : 'dead'),
        });
        expect(await storage.release(true)).toBe(false);
        const captured = storage.evidence();
        expect(captured.owner).toBeDefined();
        rmSync(storage.payloadPath(), { recursive: true });
        expect(await storage.release(true)).toBe(true);
        expect(storage.evidence()).toEqual({ owner: captured.owner, removed: false });
    });

    it('records observed disposal for this run and preserves its original owner evidence', async () => {
        const root = fixture();
        const storage = ownedStorage(join(root, 'storage'));
        const before = storage.evidence().owner;
        expect(await storage.release(true)).toBe(true);
        expect(storage.evidence()).toEqual({ owner: before, removed: true });
        expect(existsSync(storage.payloadPath())).toBe(false);
    });

    function proofOutput(result: Awaited<ReturnType<typeof runGuardedCommand>> | undefined): string {
        if (result === undefined) {
            throw new Error('guarded command did not return a result');
        }
        return result.output;
    }

    function proofObservation(output: string) {
        const line = output.split('\n').find((value) => value.startsWith('guard storage diagnostic: '));
        expect(line, output).toBeDefined();
        if (line === undefined) {
            throw new Error(output);
        }
        return JSON.parse(line.slice('guard storage diagnostic: '.length));
    }

    it.each([
        { route: 'process census', predicate: 'session-process-census-unavailable' },
        { route: 'reference evidence', predicate: 'session-reference-unavailable' },
        { route: 'identity', predicate: 'session-identity-unknown:pid=200:status=unclassified' },
    ])('reports the original storage proof predicate for unavailable $route', async ({ route, predicate }) => {
        const root = fixture();
        let fileCensuses = 0;
        const { code, result } = await runCli(root, {
            args: ['-e', 'process.stdout.write("child-output")'],
            storageHost: {
                processCensus: () => {
                    if (route === 'process census') {
                        return undefined;
                    }
                    if (route === 'reference evidence') {
                        return { rows: [] };
                    }
                    return { rows: [], rawOutput: 'unrelated' };
                },
                identityState: (identity) => (identity.pid === 200 ? 'unknown' : 'dead'),
                fileState: () => {
                    fileCensuses += 1;
                    return 'dead';
                },
            },
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: (stopped) => {
                        storage.recordProcesses(undefined, new Map([[200, 'private-start-must-not-appear']]));
                        return storage.release(stopped);
                    },
                };
            },
        });
        expect(code).toBe(1);
        expect(result?.reason).toBe('leak');
        expect(fileCensuses).toBe(0);
        expect(proofObservation(proofOutput(result))).toEqual({
            firstObstruction: { verdict: 'unknown', predicate },
            finalObservation: { verdict: 'unknown', predicate },
        });
        expect(proofOutput(result)).not.toContain('private-start-must-not-appear');
    });

    it.each([
        { status: 'start-unavailable', current: undefined, errno: undefined },
        { status: 'probe-unavailable', current: 'private-start', errno: 'EPERM' },
    ] as const)('reports the original storage identity status $status in final guard output', async (item) => {
        const root = fixture();
        const predicate = `session-identity-unknown:pid=200:status=${item.status}${item.errno === undefined ? '' : `:errno=${item.errno}`}`;
        const { result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: {
                processCensus: () => ({ rows: [], rawOutput: 'unrelated' }),
                identityState: (identity, report) => {
                    if (identity.pid !== 200) {
                        return 'dead';
                    }
                    return storageIdentityState(identity, report, {
                        kill: () => {
                            if (item.errno !== undefined) {
                                throw Object.assign(new Error('private syscall message'), { code: item.errno });
                            }
                            return true;
                        },
                        processStartedAt: () => item.current,
                    });
                },
                fileState: () => {
                    throw new Error('uncertain identity must not reach file census');
                },
            },
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: (stopped) => {
                        storage.recordProcesses(undefined, new Map([[200, 'private-start']]));
                        return storage.release(stopped);
                    },
                };
            },
        });
        expect(result?.reason).toBe('leak');
        expect(proofObservation(proofOutput(result))).toEqual({
            firstObstruction: { verdict: 'unknown', predicate },
            finalObservation: { verdict: 'unknown', predicate },
        });
        expect(proofOutput(result)).not.toContain('private-start');
        expect(proofOutput(result)).not.toContain('private syscall');
    });

    it('keeps nonblocking supervisor identity uncertainty out of transient storage proof', async () => {
        const root = fixture();
        const { result } = await runCli(root, {
            args: ['-e', 'process.stdout.write("child-output")'],
            storageHost: {
                platform: () => 'linux',
                currentPid: process.pid,
                processCensus: () => ({ rows: [], rawOutput: 'unrelated' }),
                identityState: (identity, report) => {
                    if (identity.pid !== process.pid) {
                        return 'dead';
                    }
                    return storageIdentityState(identity, report, {
                        kill: () => {
                            throw Object.assign(new Error('private supervisor read'), { code: 'EPERM' });
                        },
                        processStartedAt: () => {
                            return identity.startedAt;
                        },
                    });
                },
                fileState: (_paths, _pids, report) => {
                    report('file-census-time-bound');
                    return 'unknown';
                },
            },
        });
        expect(result?.reason).toBeUndefined();
        expect(result?.retainedStorage?.reason).toBe('file-census-time-bound');
        expect(proofOutput(result)).toBe('child-output');
    });

    it('reports unsupported Windows recovery census without inspecting processes', () => {
        const root = fixture();
        const reports: string[] = [];
        const ports = storageRecoveryPorts((reason) => reports.push(reason), {
            platform: () => 'win32',
            currentPid: process.pid,
            identityState: () => 'dead',
            processCensus: () => {
                throw new Error('unsupported proof cannot inspect processes');
            },
            fileState: () => {
                throw new Error('unsupported proof cannot inspect files');
            },
        });
        const storage = createGuardStorage({ root, token: randomUUID(), owner: fakeOwner, ports });
        storage.markSpawning();
        expect(ports.sessionState(readOwner(storage.tempDirectory), storage.tempDirectory)).toBe('unknown');
        expect(reports).toEqual(['session-platform-unsupported']);
    });

    it('redacts non-errno release fields in final guard diagnostics', async () => {
        const root = fixture();
        const { result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: async () => {
                        throw Object.assign(new Error('private message'), {
                            code: 'EACCES /private/path',
                            syscall: 'rename /private/path',
                        });
                    },
                };
            },
        });
        expect(result?.reason).toBe('leak');
        expect(proofObservation(proofOutput(result))).toEqual({
            firstObstruction: null,
            finalObservation: { verdict: 'unobserved' },
            releaseFailure: { errno: 'unknown', syscall: 'unknown', census: 'unobserved' },
        });
        expect(proofOutput(result)).not.toContain('private');
    });

    it.each(['before', 'after'] as const)('reports a safe storage release exception %s the census', async (when) => {
        const root = fixture();
        const error = Object.assign(new Error('private message /private/path must not appear'), {
            code: 'EACCES',
            syscall: 'rename',
            path: '/private/path',
        });
        const { code, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusReporting('dead'),
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: async () => {
                        if (when === 'after') {
                            const owner = readOwner(storage.tempDirectory);
                            input.ports.sessionState(owner, storage.tempDirectory);
                        }
                        throw error;
                    },
                };
            },
        });
        expect(code).toBe(1);
        expect(result?.reason).toBe('leak');
        const verdict = when === 'before' ? 'unobserved' : 'dead';
        expect(result?.census).toBe(verdict);
        expect(
            proofOutput(result)
                .split('\n')
                .filter((line) => line.startsWith('guard storage final census: '))
        ).toEqual([`guard storage final census: ${verdict}`]);
        expect(proofObservation(proofOutput(result))).toEqual({
            firstObstruction: null,
            finalObservation: { verdict },
            releaseFailure: { errno: 'EACCES', syscall: 'rename', census: verdict },
        });
        expect(proofOutput(result)).not.toContain('private message');
        expect(proofOutput(result)).not.toContain('/private/path');
    });

    it.each(['reference-unknown', 'throw-before-census'] as const)(
        'keeps the first storage obstruction when the final attempt is %s',
        async (when) => {
            const root = fixture();
            let attempts = 0;
            const { result } = await runCli(root, {
                args: ['-e', 'process.exitCode=0'],
                storageHost: {
                    processCensus: () => (attempts === 1 ? undefined : { rows: [] }),
                    identityState: () => 'dead',
                    fileState: () => 'dead',
                },
                storageFactory: (input) => {
                    const storage = createGuardStorage(input);
                    return {
                        ...storage,
                        release: async () => {
                            attempts += 1;
                            if (attempts > 1 && when === 'throw-before-census') {
                                throw Object.assign(new Error('private release detail'), {
                                    code: 'EIO',
                                    syscall: 'lstat',
                                });
                            }
                            input.ports.sessionState(readOwner(storage.tempDirectory), storage.tempDirectory);
                            return false;
                        },
                    };
                },
            });
            expect(result?.reason).toBe('leak');
            expect(attempts).toBe(2);
            expect(result?.census).toBe('unknown session-process-census-unavailable');
            const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
            expect(receipt.census).toBe('unknown session-process-census-unavailable');
            const observation = proofObservation(proofOutput(result));
            expect(observation.firstObstruction).toEqual({
                verdict: 'unknown',
                predicate: 'session-process-census-unavailable',
            });
            if (when === 'reference-unknown') {
                expect(
                    proofOutput(result)
                        .split('\n')
                        .filter((line) => line.startsWith('guard storage final census: '))
                ).toEqual(['guard storage final census: unknown session-reference-unavailable']);
                expect(observation.finalObservation).toEqual({
                    verdict: 'unknown',
                    predicate: 'session-reference-unavailable',
                });
                expect(observation.releaseFailure).toBeUndefined();
            } else {
                expect(
                    proofOutput(result)
                        .split('\n')
                        .filter((line) => line.startsWith('guard storage final census: '))
                ).toEqual(['guard storage final census: unobserved']);
                expect(observation.finalObservation).toEqual({ verdict: 'unobserved' });
                expect(observation.releaseFailure).toEqual({ errno: 'EIO', syscall: 'lstat', census: 'unobserved' });
            }
        }
    );

    it('keeps the first storage obstruction distinct from the final census and release exception', async () => {
        const root = fixture();
        let attempts = 0;
        const { result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: {
                processCensus: () => (attempts === 1 ? undefined : { rows: [], rawOutput: 'unrelated' }),
                identityState: () => 'dead',
                fileState: () => 'dead',
            },
            storageFactory: (input) => {
                const storage = createGuardStorage(input);
                return {
                    ...storage,
                    release: async () => {
                        attempts += 1;
                        const owner = readOwner(storage.tempDirectory);
                        input.ports.sessionState(owner, storage.tempDirectory);
                        if (attempts > 1) {
                            throw Object.assign(new Error('private release detail'), {
                                code: 'ENOENT',
                                syscall: 'lstat',
                            });
                        }
                        return false;
                    },
                };
            },
        });
        expect(result?.reason).toBe('leak');
        expect(attempts).toBe(2);
        expect(result?.census).toBe('unknown session-process-census-unavailable');
        const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
        expect(receipt.census).toBe('unknown session-process-census-unavailable');
        expect(
            proofOutput(result)
                .split('\n')
                .filter((line) => line.startsWith('guard storage final census: '))
        ).toEqual(['guard storage final census: dead']);
        expect(proofObservation(proofOutput(result))).toEqual({
            firstObstruction: { verdict: 'unknown', predicate: 'session-process-census-unavailable' },
            finalObservation: { verdict: 'dead' },
            releaseFailure: { errno: 'ENOENT', syscall: 'lstat', census: 'dead' },
        });
    });

    it.each([
        { status: 0, expectedCode: 0 },
        { status: 7, expectedCode: 1 },
    ])(
        'keeps storage, warns with the census reason, and records no receipt for a transient lost proof (status $status)',
        async ({ status, expectedCode }) => {
            const root = fixture();
            let tempDirectory: string | undefined;
            const { code, lines, result } = await runCli(root, {
                args: ['-e', `process.exitCode=${status}`],
                storageHost: censusReporting('unknown', transientReason),
                storageFactory: (input) => {
                    const storage = createGuardStorage(input);
                    tempDirectory = storage.tempDirectory;
                    return storage;
                },
            });
            if (tempDirectory === undefined) {
                throw new Error('guard storage was not created');
            }
            const storagePath = dirname(tempDirectory);
            expect(result?.code).toBe(status);
            expect(result?.reason).toBeUndefined();
            expect(result?.cleanupUnproved).toBe(true);
            expect(code).toBe(expectedCode);
            expect(existsSync(tempDirectory)).toBe(true);
            expect(existsSync(guardFailureReceiptPath(root, 'agent-1-lane'))).toBe(false);
            expect(lines.filter((line) => line.includes('guard storage retained'))).toEqual([
                `${process.execPath}: warning: guard storage retained, not proved free (${transientReason}): ${storagePath}`,
            ]);
            expect(lines.some((line) => line.includes('(leak'))).toBe(false);
            if (status === 0) {
                expect(lines.some((line) => line.includes('FAILED'))).toBe(false);
                expect(lines.some((line) => line.startsWith(`${process.execPath}: OK (`))).toBe(true);
            } else {
                expect(lines.some((line) => line.includes(`FAILED (exit ${status},`))).toBe(true);
            }
        }
    );

    it.each([
        {
            prior: 'external holders',
            status: 0,
            first: ['alive', 'darwin-external-file-holders:pid=42'],
            retained: true,
        },
        {
            prior: 'external holders and nonzero exit',
            status: 7,
            first: ['alive', 'darwin-external-file-holders:pid=42'],
            retained: false,
        },
        { prior: 'an unclassified live holder', status: 0, first: ['alive'], retained: false },
        { prior: 'a refused census', status: 0, first: ['unknown', 'session-reference-unavailable'], retained: false },
    ] as const)(
        'keeps foreign-held storage without hiding a failed run after $prior',
        async ({ first, status, retained }) => {
            const root = fixture();
            const borrowers = 'darwin-external-file-holders:pid=42';
            const { code, lines, result } = await runCli(root, {
                args: ['-e', `process.exitCode=${status}`],
                storageHost: censusSequence([...first], ['alive', borrowers]),
            });
            expect(result?.code).toBe(status);
            expect(code).toBe(retained ? 0 : 1);
            expect(result?.reason).toBe(retained ? undefined : 'leak');
            expect(existsSync(guardFailureReceiptPath(root, 'agent-1-lane'))).toBe(!retained);
            const paths = readdirSync(join(root, 'storage')).filter(
                (name) => name !== '.claims' && !name.startsWith('.recovery-cursor.')
            );
            expect(paths).toHaveLength(1);
            const payload = join(root, 'storage', paths[0] ?? 'missing');
            expect(existsSync(join(payload, 'tmp', 'package.json'))).toBe(true);
            expect(result?.retainedStorage).toEqual(retained ? { path: payload, reason: borrowers } : undefined);
            expect(lines.some((line) => line.includes(`warning: guard storage retained`))).toBe(retained);
        }
    );

    const externalBorrower = 'darwin-external-file-holders:pid=42';

    async function runForeignHeldStorage(storageFactory?: StorageFactory) {
        const root = fixture();
        const fileCensus = vi.fn<NonNullable<CensusHost['fileState']>>((_paths, _pids, report) => {
            report(externalBorrower);
            return 'alive';
        });
        const { code, lines, result } = await runCli(root, {
            args: [
                '-e',
                "require('node:fs').writeFileSync(require('node:path').join(require('node:os').tmpdir(), 'kept'), 'child payload')",
            ],
            // The real tree-exit proof runs before this controlled storage census.
            storageHost: {
                processCensus: () => ({ rows: [], rawOutput: 'unrelated' }),
                identityState: ({ pid }) => (pid === process.pid ? 'alive' : 'dead'),
                fileState: fileCensus,
            },
            storageFactory,
        });
        const tempDirectory = fileCensus.mock.lastCall?.[0][0];
        if (tempDirectory === undefined) {
            throw new Error('guard did not reach the external-holder file census');
        }
        const payload = dirname(tempDirectory);
        expect(result?.code).toBe(0);
        expect(result?.output).not.toContain('guard cleanup diagnostic:');
        expect(readFileSync(join(tempDirectory, 'kept'), 'utf8')).toBe('child payload');

        return {
            code,
            lines,
            result,
            payload,
            owner: readStorageOwner(payload, basename(payload)),
            receiptPath: guardFailureReceiptPath(root, 'agent-1-lane'),
        };
    }

    it('foreign-held storage owner record matches and the payload is retained', async () => {
        const { code, lines, result, payload, owner, receiptPath } = await runForeignHeldStorage();
        expect(owner?.phase).toMatch(/^(spawning|running)$/);
        expect(code).toBe(0);
        expect(result?.reason).toBeUndefined();
        expect(result?.retainedStorage).toEqual({ path: payload, reason: externalBorrower });
        expect(lines).toContain(
            `${process.execPath}: warning: guard storage retained, not proved free (${externalBorrower}): ${payload}`
        );
        expect(existsSync(receiptPath)).toBe(false);
    });

    it('foreign-held storage owner record differs and fails closed', async () => {
        const { code, lines, result, owner, receiptPath } = await runForeignHeldStorage((input) => {
            const storage = createGuardStorage(input);
            const ownerPath = join(dirname(storage.tempDirectory), 'owner.json');
            return {
                ...storage,
                release: (treeStopped) => {
                    const owner = readOwner(storage.tempDirectory);
                    // A spawned run can be recorded as spawning or running. Both differ from ready.
                    writeFileSync(ownerPath, `${JSON.stringify({ ...owner, phase: 'ready' })}\n`);
                    return storage.release(treeStopped);
                },
            };
        });
        const census = `alive ${externalBorrower}`;
        expect(owner?.phase).toBe('ready');
        expect(code).toBe(1);
        expect(result?.reason).toBe('leak');
        expect(result?.retainedStorage).toBeUndefined();
        expect(result?.census).toBe(census);
        expect(lines.some((line) => line.includes('warning: guard storage retained'))).toBe(false);
        expect(JSON.parse(readFileSync(receiptPath, 'utf8'))).toMatchObject({ reason: 'leak', census });
    });

    it('leaves cleanupUnproved unset when the tree exit and storage release are proved', async () => {
        const root = fixture();
        const { code, result } = await runCli(root, { args: ['-e', 'process.exitCode=0'] });
        expect(code).toBe(0);
        expect(result?.reason).toBeUndefined();
        expect(result?.retainedStorage).toBeUndefined();
        expect(result?.cleanupUnproved).toBeUndefined();
    });

    // Deleted after the guard's first host sample, which would otherwise report the missing volume as a monitor failure.
    const deleteOwnTemp = "setTimeout(()=>require('node:fs').rmSync(require('node:os').tmpdir(),{recursive:true}),600)";
    const loosenOwnTemp = "require('node:fs').chmodSync(require('node:os').tmpdir(),0o755)";
    it.each([
        {
            name: 'a holder the census proves alive',
            script: 'process.exitCode=0',
            host: censusReporting('alive', transientReason),
            census: 'alive',
        },
        {
            name: 'a proved holder followed by a census that only hit the time bound',
            script: 'process.exitCode=0',
            host: censusSequence(['alive'], ['unknown', 'file-census-time-bound']),
            census: 'alive',
        },
        {
            name: 'a refused scoped read of the missed processes',
            script: 'process.exitCode=0',
            host: censusReporting('unknown', 'lsof-scoped-command-unavailable'),
            census: 'unknown lsof-scoped-command-unavailable',
        },
        { name: 'a command that loosens its storage mode', script: loosenOwnTemp, host: undefined, census: 'unknown' },
        {
            name: 'a command that deletes its own temp directory (release throws)',
            script: deleteOwnTemp,
            host: censusReporting('dead'),
            census: 'dead',
        },
        {
            name: 'a command that deletes its own temp directory under a transient reason (record unreadable)',
            script: deleteOwnTemp,
            host: censusReporting('unknown', transientReason),
            census: transientReason,
        },
        {
            name: 'a stable unusable-inspection reason',
            script: 'process.exitCode=0',
            host: censusReporting(
                'unknown',
                'lsof-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied'
            ),
            census: 'unknown lsof-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied',
        },
        {
            name: 'a stable unusable scoped-inspection reason',
            script: 'process.exitCode=0',
            host: censusReporting(
                'unknown',
                'lsof-scoped-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied'
            ),
            census: 'unknown lsof-scoped-fields-unusable:file-inspection-diagnostic:pid=123:fd=3:type=REG:name=text:match=permission-denied',
        },
        {
            name: 'a transient reason mixed with a stable one',
            script: 'process.exitCode=0',
            host: censusReporting('unknown', transientReason, 'storage-not-private-same-uid'),
            census: 'storage-not-private-same-uid',
        },
        {
            name: 'a dead census after which the release still declines',
            script: 'process.exitCode=0',
            host: censusReporting('dead', transientReason),
            factory: tamperedRecord,
            census: 'dead',
        },
        {
            name: 'a release that throws after an otherwise transient proof',
            script: 'process.exitCode=0',
            host: censusReporting('unknown', transientReason),
            factory: throwingRelease,
            census: transientReason,
        },
    ])('still fails as a leak with a receipt for $name', async ({ script, host, factory, census }) => {
        const root = fixture();
        const { code, lines, result } = await runCli(root, {
            args: ['-e', script],
            hostSampleIntervalMs: 60_000,
            storageHost: host,
            storageFactory: factory,
        });
        expect(result?.reason, JSON.stringify(result?.output)).toBe('leak');
        expect(result?.retainedStorage).toBeUndefined();
        expect(code).toBe(1);
        expect(lines.some((line) => line.includes('FAILED (leak'))).toBe(true);
        const receipt = JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8'));
        expect(receipt.reason).toBe('leak');
        expect(receipt.census).toContain(census);
    });

    it('warns instead of failing when a catalog keeps missing exited processes until the time bound', async () => {
        const root = fixture();
        const { code, lines, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusSequence(
                ['unknown', 'lsof-missed-pid-exited:count=2:pid=11,12'],
                ['unknown', 'file-census-time-bound']
            ),
        });
        expect(result?.reason).toBeUndefined();
        expect(code).toBe(0);
        expect(result?.retainedStorage?.reason).toBe('file-census-time-bound');
        expect(lines.some((line) => line.includes('warning: guard storage retained'))).toBe(true);
        expect(existsSync(guardFailureReceiptPath(root, 'agent-1-lane'))).toBe(false);
    });

    it('warns instead of failing when every catalog was refused by a process that left the account', async () => {
        const root = fixture();
        const left = 'lsof-inspected-pid-left:pid=11:fd=cwd:type=missing:name=text:match=operation-not-permitted';
        const { code, lines, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusSequence(['unknown', left], ['unknown', left]),
        });
        expect(result?.reason).toBeUndefined();
        expect(code).toBe(0);
        expect(result?.retainedStorage?.reason).toBe(left);
        expect(existsSync(result?.retainedStorage?.path ?? '')).toBe(true);
        expect(lines.some((line) => line.includes(`warning: guard storage retained, not proved free (${left})`))).toBe(
            true
        );
        expect(existsSync(guardFailureReceiptPath(root, 'agent-1-lane'))).toBe(false);
    });

    it('warns with the claimed path when the second census fails after the payload moved, and a later start reclaims it', async () => {
        const root = fixture();
        const storageRoot = join(root, 'storage');
        const { code, lines, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusSequence(['dead'], ['unknown', 'lsof-missed-pid-exited:count=1:pid=11']),
        });
        const retained = result?.retainedStorage;
        expect(result?.reason).toBeUndefined();
        expect(code).toBe(0);
        expect(retained?.path).toMatch(/\/storage\/\.claims\/[^/]+\/[^/]+$/);
        expect(retained?.reason).toBe('lsof-missed-pid-exited:count=1:pid=11');
        expect(existsSync(join(retained?.path ?? '', 'tmp'))).toBe(true);
        expect(
            lines.some(
                (line) => line.includes(`warning: guard storage retained`) && line.endsWith(retained?.path ?? '')
            )
        ).toBe(true);
        expect(existsSync(guardFailureReceiptPath(root, 'agent-1-lane'))).toBe(false);
        expect(claimPayloads(storageRoot)).toHaveLength(1);
        // The supervisor is gone by the next start; recovery owns the claim and removes it once provable.
        recoverGuardStorage(storageRoot, deadPorts, fakeReclaimer);
        expect(claimPayloads(storageRoot)).toEqual([]);
        expect(existsSync(retained?.path ?? '')).toBe(false);
    });

    it('accepts a run whose storage is retained in its claim after the payload moved', async () => {
        const root = fixture();
        const { result } = await runCli(root, {
            args: ['-e', "console.log(require('node:os').tmpdir())"],
            storageHost: censusSequence(['dead'], ['unknown', 'lsof-missed-pid-exited:count=1:pid=11']),
        });
        if (result === undefined) {
            throw new Error('the guarded run returned no result');
        }
        const tempDirectory = childReport(result);
        expect(result.retainedStorage?.path).toContain('/.claims/');
        expect(existsSync(tempDirectory)).toBe(false);
        expectReleasedUnlessTransientlyRetained(result, tempDirectory, join(root, 'storage'));
    });

    it('finishes the removal on the retry when the census recovers after the payload moved', async () => {
        const root = fixture();
        const { code, result } = await runCli(root, {
            args: ['-e', 'process.exitCode=0'],
            storageHost: censusSequence(['dead'], ['unknown', 'lsof-missed-pid-exited:count=1:pid=11'], ['dead']),
        });
        expect(result?.reason).toBeUndefined();
        expect(result?.retainedStorage).toBeUndefined();
        expect(code).toBe(0);
        expect(claimPayloads(join(root, 'storage'))).toEqual([]);
        expect(
            readdirSync(join(root, 'storage')).filter(
                (name) => name !== '.claims' && !name.startsWith('.recovery-cursor.')
            )
        ).toEqual([]);
    });

    it.each(['available', 'unavailable'] as const)(
        'still reports leak and records a receipt when a process survives forced cleanup with %s snapshot metadata',
        async (snapshotStatus) => {
            const root = fixture();
            const pidPath = join(root, 'survivor.pid');
            const realKill = process.kill.bind(process);
            const killSpy = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
                if (signal === 'SIGTERM' || signal === 'SIGKILL') {
                    throw Object.assign(new Error('fixture signal denial message'), { code: 'EPERM' });
                }
                return realKill(pid, signal);
            });
            let survivor: number | undefined;
            const metadataSnapshot = {
                status: 'available' as const,
                rows: [{ pid: 501, parentPid: 502, processGroupId: 503, uid: 504, state: 'S', start: 'fixture start' }],
                truncated: false,
            };
            try {
                const { code, lines, result } = await runCli(root, {
                    args: [
                        '-e',
                        `const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});c.unref();require('node:fs').writeFileSync(process.argv[1],String(c.pid))`,
                        pidPath,
                    ],
                    processSnapshot: () =>
                        snapshotStatus === 'available' ? metadataSnapshot : { status: 'unavailable' },
                });
                survivor = Number(readFileSync(pidPath, 'utf8'));
                expect(isAlive(survivor)).toBe(true);
                expect(result?.reason).toBe('leak');
                expect(result?.retainedStorage).toBeUndefined();
                expect(code).toBe(1);
                expect(lines.some((line) => line.includes('FAILED (leak'))).toBe(true);
                expect(JSON.parse(readFileSync(guardFailureReceiptPath(root, 'agent-1-lane'), 'utf8')).reason).toBe(
                    'leak'
                );
                const diagnosticLine = result?.output
                    .split('\n')
                    .find((line) => line.startsWith('guard cleanup diagnostic: '));
                expect(diagnosticLine).toBeDefined();
                if (diagnosticLine === undefined) {
                    throw new Error('guard cleanup diagnostic missing');
                }
                const diagnostic = JSON.parse(diagnosticLine.slice('guard cleanup diagnostic: '.length));
                expect(diagnostic.treeExitProved).toBe(false);
                expect(diagnostic.lastObservation.census).toBe('available');
                expect(diagnostic.lastObservation.blockedBy).toBe('process-group');
                expect(diagnostic.lastObservation.processGroupProbe.state).toBe('present');
                expect(diagnostic.signalFailures).toContainEqual(
                    expect.objectContaining({ pid: survivor, signal: 'SIGTERM', errno: 'EPERM' })
                );
                expect(diagnostic.signalFailures.length).toBeLessThanOrEqual(16);
                expect(diagnostic.metadataAtReport.processGroup).toEqual(
                    snapshotStatus === 'available' ? metadataSnapshot : { status: 'unavailable' }
                );
                expect(diagnosticLine).not.toContain('SOURDAW_PROCESS_SESSION=');
                expect(diagnosticLine).not.toContain('fixture signal denial message');
            } finally {
                killSpy.mockRestore();
                if (survivor !== undefined) {
                    childPids.add(survivor);
                }
            }
        },
        30_000
    );

    it('reclaims retained storage on a later guarded run once provable and keeps what it cannot prove free', async () => {
        const root = fixture();
        const storageRoot = join(root, 'storage');
        const unprovedCensus: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: () => 'unknown',
        };
        const provable = ownedStorage(storageRoot, unprovedCensus);
        const unprovable = ownedStorage(storageRoot, unprovedCensus);
        expect(await provable.release(true)).toBe(false);
        expect(await unprovable.release(true)).toBe(false);
        const unprovableToken = basename(dirname(unprovable.tempDirectory));
        const laterPorts: StorageRecoveryPorts = {
            identityState: () => 'dead',
            sessionState: (owner) => (owner.token === unprovableToken ? 'unknown' : 'dead'),
        };
        const result = await guarded(root, {
            storageFactory: (input) => createGuardStorage({ ...input, ports: laterPorts }),
        });
        expect(result.code).toBe(0);
        expect(existsSync(provable.tempDirectory)).toBe(false);
        expect(existsSync(unprovable.tempDirectory)).toBe(true);
    });
});

describe('storage identity replacement', () => {
    const oldStart = '2026-11-09T10:00:00.000Z';
    const newStart = '2026-11-10T10:00:00.000Z';
    function proofFixture() {
        const state: {
            starts: Map<number, string | undefined>;
            errors: Map<number, string>;
            rows: ProcessRow[];
            fileVerdict: 'alive' | 'dead' | 'unknown';
            fileCalls: number[][];
            reports: string[];
        } = {
            starts: new Map(),
            errors: new Map(),
            rows: [],
            fileVerdict: 'dead',
            fileCalls: [],
            reports: [],
        };
        const host: Parameters<typeof storageRecoveryPorts>[1] = {
            platform: () => 'darwin',
            currentPid: process.pid,
            identityState: (identity, report) =>
                storageIdentityState(identity, report, {
                    kill: (pid, signal) => {
                        expect(signal).toBe(0);
                        const errno = state.errors.get(pid);
                        if (errno !== undefined) {
                            throw Object.assign(new Error('private probe detail'), { code: errno });
                        }
                        if (!state.starts.has(pid)) {
                            throw Object.assign(new Error('exited'), { code: 'ESRCH' });
                        }
                        return true;
                    },
                    processStartedAt: (pid) => state.starts.get(pid),
                }),
            processCensus: () => ({ rows: state.rows, rawOutput: 'unrelated process output' }),
            fileState: (_paths, owned) => {
                state.fileCalls.push(owned);
                return state.fileVerdict;
            },
        };
        return { state, host, ports: storageRecoveryPorts((reason) => state.reports.push(reason), host) };
    }
    function groupRow(pid: number, pgid: number, sessionOwned = false): ProcessRow {
        return { pid, parentPid: 1, processGroupId: pgid, rssBytes: 0, sessionOwned, command: 'unrelated' };
    }

    it('drops undefined-start tracked identities before writing the storage owner', () => {
        const storage = ownedStorage(fixture());
        storage.recordProcesses(
            undefined,
            new Map<number, string | undefined>([
                [200, oldStart],
                [201, undefined],
            ])
        );
        expect(readOwner(storage.tempDirectory).tracked).toEqual([{ pid: 200, startedAt: oldStart }]);
        expect(readOwner(storage.tempDirectory).tracked.some((identity) => identity.pid === 201)).toBe(false);
    });

    it.each([
        { member: 'tracked', matching: true },
        { member: 'tracked', matching: false },
        { member: 'child', matching: true },
        { member: 'child', matching: false },
    ])(
        'retains a current $member binding with matching=$matching and no numeric group row',
        async ({ member, matching }) => {
            const ctx = proofFixture();
            let start: string | undefined;
            if (matching) {
                start = oldStart;
            }
            ctx.state.starts.set(200, start);
            const storage = ownedStorage(fixture(), ctx.ports);
            if (member === 'child') {
                storage.recordProcesses({ pid: 200, startedAt: oldStart }, new Map());
            } else {
                storage.recordProcesses(undefined, new Map([[200, oldStart]]));
            }
            expect(await storage.release(true)).toBe(false);
            expect(existsSync(storage.payloadPath())).toBe(true);
            expect(ctx.state.fileCalls).toEqual([]);
        }
    );

    it.each(['dead', 'alive', 'unknown'] as const)(
        'requires complete file proof after a replaced tracked identity: %s',
        async (verdict) => {
            const ctx = proofFixture();
            ctx.state.starts.set(200, newStart);
            ctx.state.fileVerdict = verdict;
            const storage = ownedStorage(fixture(), ctx.ports);
            storage.recordProcesses(undefined, new Map([[200, oldStart]]));
            const removed = await storage.release(true);
            expect(ctx.state.fileCalls.length).toBeGreaterThan(0);
            expect(ctx.state.fileCalls.every((owned) => !owned.includes(200))).toBe(true);
            expect(removed).toBe(verdict === 'dead');
            expect(existsSync(storage.payloadPath())).toBe(verdict !== 'dead');
        }
    );

    it.each([
        { uid: 501, borrower: true, removed: false },
        { uid: 501, borrower: false, removed: true },
        { uid: 777, borrower: false, removed: true },
    ])(
        'uses fresh complete user/file proof for replacement UID $uid, borrower $borrower',
        async ({ uid, borrower, removed }) => {
            const ctx = proofFixture();
            ctx.state.starts.set(200, newStart);
            if (uid !== 501) {
                ctx.state.errors.set(200, 'EPERM');
            }
            const inspected: number[] = [];
            let userReads = 0;
            ctx.host.fileState = (paths, owned, report) => {
                ctx.state.fileCalls.push(owned);
                const users = () => {
                    userReads += 1;
                    return sameUserProcessIds(`${process.pid} 501\n200 ${uid}\n`, 501, process.pid, owned);
                };
                const pids = users();
                if (pids === undefined) {
                    return 'unknown';
                }
                return linuxStorageFileCensus(pids, 501, paths, 100, report, {
                    readProcessUsers: () => users() ?? 'process-users-unusable',
                    isGone: () => false,
                    now: () => 0,
                    files: {
                        inspectUid: () => 501,
                        readCwd: (pid) => {
                            inspected.push(pid);
                            if (pid === 200 && borrower) {
                                const currentPath = paths[1];
                                if (currentPath === undefined) {
                                    throw new Error('complete proof must include the current payload path');
                                }
                                return currentPath;
                            }
                            return '/unrelated';
                        },
                        listDescriptors: () => [],
                        readDescriptor: () => undefined,
                        readStatus: () => '',
                        isGone: () => false,
                        now: () => 0,
                    },
                });
            };
            const storage = ownedStorage(fixture(), ctx.ports);
            storage.recordProcesses(undefined, new Map([[200, oldStart]]));
            const actual = await storage.release(true);
            expect(ctx.state.fileCalls.length).toBeGreaterThan(0);
            expect(ctx.state.fileCalls.every((owned) => !owned.includes(200))).toBe(true);
            expect(userReads).toBeGreaterThan(0);
            expect(inspected.includes(200)).toBe(uid === 501);
            expect(actual).toBe(removed);
            expect(existsSync(storage.payloadPath())).toBe(!removed);
        }
    );

    it.each([
        { kind: 'replaced', start: newStart, present: true, removed: true },
        { kind: 'absent leader with live original group', start: undefined, present: false, removed: false },
        { kind: 'unreadable leader', start: undefined, present: true, removed: false },
        { kind: 'matching leader', start: oldStart, present: true, removed: false },
    ])('distinguishes root PGID authority for $kind', async ({ start, present, removed }) => {
        const ctx = proofFixture();
        if (present) {
            ctx.state.starts.set(200, start);
        }
        ctx.state.rows = [groupRow(201, 200)];
        const storage = ownedStorage(fixture(), ctx.ports);
        storage.recordProcesses({ pid: 200, startedAt: oldStart }, new Map());
        expect(await storage.release(true)).toBe(removed);
        expect(existsSync(storage.payloadPath())).toBe(!removed);
        expect(ctx.state.fileCalls.length > 0).toBe(removed);
    });

    it.each(['token', 'raw-reference'] as const)('retains a replaced identity borrower proved by %s', async (proof) => {
        const ctx = proofFixture();
        ctx.state.starts.set(200, newStart);
        const storage = ownedStorage(fixture(), ctx.ports);
        storage.recordProcesses({ pid: 200, startedAt: oldStart }, new Map());
        if (proof === 'token') {
            ctx.state.rows = [groupRow(201, 200, true)];
        } else {
            ctx.host.processCensus = () => ({ rows: [], rawOutput: storage.tempDirectory });
        }
        expect(await storage.release(true)).toBe(false);
        expect(existsSync(storage.payloadPath())).toBe(true);
        expect(ctx.state.fileCalls).toEqual([]);
    });

    it.each(['absent', 'replaced'] as const)(
        'recovers an original payload with %s owner and replaced tracked identity',
        (ownerState) => {
            const ctx = proofFixture();
            const root = fixture();
            const storage = ownedStorage(root, deadPorts);
            storage.recordProcesses(undefined, new Map([[200, oldStart]]));
            ctx.state.starts.set(200, newStart);
            if (ownerState === 'replaced') {
                ctx.state.starts.set(fakeOwner.pid, newStart);
            }
            recoverGuardStorage(root, ctx.ports, fakeReclaimer);
            expect(ctx.state.fileCalls.length).toBeGreaterThan(0);
            expect(existsSync(storage.tempDirectory)).toBe(false);
            expect(ctx.state.fileCalls.every((owned) => !owned.includes(200))).toBe(true);
            if (ownerState === 'replaced') {
                expect(ctx.state.fileCalls.every((owned) => !owned.includes(fakeOwner.pid))).toBe(true);
            }
        }
    );

    it.each(['replaced', 'unknown'] as const)(
        'recovers a moved claim only with independent proof and %s reclaimer',
        (reclaimer) => {
            const root = fixture();
            const storage = ownedStorage(root, deadPorts);
            storage.recordProcesses(undefined, new Map([[200, oldStart]]));
            let inspections = 0;
            expect(
                reclaimGuardStorage({
                    root,
                    owner: readOwner(storage.tempDirectory),
                    reclaimer: fakeReclaimer,
                    canRemove: () => {
                        inspections += 1;
                        return inspections === 1;
                    },
                })
            ).toBe(false);
            const payloads = claimPayloads(root);
            expect(payloads).toHaveLength(1);
            const payload = payloads[0];
            if (payload === undefined) {
                throw new Error('claim payload missing');
            }
            const ctx = proofFixture();
            ctx.state.starts.set(200, newStart);
            ctx.state.starts.set(fakeOwner.pid, newStart);
            ctx.state.starts.set(fakeReclaimer.pid, undefined);
            if (reclaimer === 'replaced') {
                ctx.state.starts.set(fakeReclaimer.pid, newStart);
            }
            recoverGuardStorage(root, ctx.ports, { pid: 999992, startedAt: 'current-reclaimer' });
            expect(existsSync(payload)).toBe(reclaimer !== 'replaced');
            expect(ctx.state.fileCalls.length > 0).toBe(reclaimer === 'replaced');
            expect(ctx.state.fileCalls.every((owned) => !owned.includes(fakeOwner.pid) && !owned.includes(200))).toBe(
                true
            );
        }
    );

    it('remembers only the exact replaced binding within one proof controller', async () => {
        const root = fixture();
        const ctx = proofFixture();
        ctx.state.starts.set(200, newStart);
        ctx.state.fileVerdict = 'unknown';
        const storage = ownedStorage(root, ctx.ports);
        storage.recordProcesses(undefined, new Map([[200, oldStart]]));
        expect(await storage.release(true)).toBe(false);
        expect(ctx.state.fileCalls.length).toBeGreaterThan(0);
        ctx.state.starts.set(200, undefined);
        ctx.state.fileVerdict = 'dead';
        const independent = storageRecoveryPorts((reason) => ctx.state.reports.push(reason), ctx.host);
        recoverGuardStorage(root, independent, fakeReclaimer);
        expect(existsSync(storage.tempDirectory)).toBe(true);
        expect(ctx.ports.identityState({ pid: 200, startedAt: newStart })).toBe('unknown');
        expect(await storage.release(true)).toBe(true);
        expect(existsSync(storage.payloadPath())).toBe(false);
    });

    it.each(['EPERM', 'EACCES'] as const)(
        'retires denied replacement %s while retaining matching and unreadable bindings',
        (errno) => {
            const ctx = proofFixture();
            ctx.state.errors.set(200, errno);
            ctx.state.starts.set(200, newStart);
            expect(ctx.ports.identityState({ pid: 200, startedAt: oldStart })).toBe('dead');
            expect(ctx.ports.identityState({ pid: 200, startedAt: newStart })).toBe('unknown');
            ctx.state.starts.set(200, undefined);
            expect(ctx.ports.identityState({ pid: 200, startedAt: 'another-binding' })).toBe('unknown');
            expect(ctx.ports.identityState({ pid: 200, startedAt: oldStart })).toBe('dead');
        }
    );
});

describe('storage payload references after claim', () => {
    function proofPorts(raw: () => string, fileState: Parameters<typeof storageRecoveryPorts>[1]['fileState']) {
        return storageRecoveryPorts(() => {}, {
            platform: () => 'darwin',
            currentPid: process.pid,
            identityState: () => 'dead',
            processCensus: () => ({ rows: [], rawOutput: raw() }),
            fileState,
        });
    }
    function currentAlias(storage: ReturnType<typeof createGuardStorage> | undefined): string {
        if (storage === undefined) {
            throw new Error('storage not created');
        }
        return join(storage.payloadPath(), 'tmp');
    }

    it('retains local release when only the real post-rename alias is a raw reference', async () => {
        const root = fixture();
        let storage: ReturnType<typeof createGuardStorage> | undefined;
        const censuses: { current: string; raw: string }[] = [];
        const fileAliases: string[] = [];
        const ports = proofPorts(
            () => {
                const current = currentAlias(storage);
                let raw = 'unrelated process output';
                if (storage !== undefined && current !== storage.tempDirectory) {
                    raw = current;
                }
                censuses.push({ current, raw });
                return raw;
            },
            (paths) => {
                const current = paths[1];
                if (current === undefined) {
                    throw new Error('current proof path missing');
                }
                fileAliases.push(current);
                return 'dead';
            }
        );
        storage = ownedStorage(root, ports);
        const original = storage.tempDirectory;
        const removed = await storage.release(true);
        const current = currentAlias(storage);
        const observed = {
            removed,
            payloadExists: existsSync(storage.payloadPath()),
            originalExists: existsSync(dirname(original)),
            distinctAlias: current !== original,
            censuses,
            fileAliases,
        };
        expect(observed).toEqual({
            removed: false,
            payloadExists: true,
            originalExists: false,
            distinctAlias: true,
            censuses: [
                { current: original, raw: 'unrelated process output' },
                { current, raw: current },
            ],
            fileAliases: [original],
        });
    });

    it('retains recovery of a moved claim referenced only by its actual current alias', async () => {
        const root = fixture();
        let setupProofs = 0;
        const storage = ownedStorage(
            root,
            proofPorts(
                () => 'unrelated process output',
                () => {
                    setupProofs += 1;
                    if (setupProofs === 1) {
                        return 'dead';
                    }
                    return 'unknown';
                }
            )
        );
        const setupRemoved = await storage.release(true);
        const payload = storage.payloadPath();
        const original = storage.tempDirectory;
        const current = currentAlias(storage);
        const censuses: string[] = [];
        let fileProofs = 0;
        const ports = proofPorts(
            () => {
                const payloads = claimPayloads(root);
                const actual = payloads[0];
                if (payloads.length !== 1 || actual === undefined) {
                    throw new Error('one current claimed payload required');
                }
                const raw = join(actual, 'tmp');
                censuses.push(raw);
                return raw;
            },
            () => {
                fileProofs += 1;
                return 'dead';
            }
        );
        recoverGuardStorage(root, ports, fakeReclaimer);
        const observed = {
            setupRemoved,
            setupProofs,
            distinctAlias: current !== original,
            payloadExists: existsSync(payload),
            remaining: claimPayloads(root),
            censuses,
            fileProofs,
        };
        expect(observed).toEqual({
            setupRemoved: false,
            setupProofs: 2,
            distinctAlias: true,
            payloadExists: true,
            remaining: [payload],
            censuses: [current],
            fileProofs: 0,
        });
    });

    it.each(['original', 'free'] as const)('preserves the %s raw-reference control', async (reference) => {
        const root = fixture();
        let storage: ReturnType<typeof createGuardStorage> | undefined;
        let scans = 0;
        let fileProofs = 0;
        const ports = proofPorts(
            () => {
                scans += 1;
                if (storage === undefined) {
                    throw new Error('storage not created');
                }
                if (reference === 'original') {
                    return storage.tempDirectory;
                }
                return 'unrelated process output';
            },
            () => {
                fileProofs += 1;
                return 'dead';
            }
        );
        storage = ownedStorage(root, ports);
        const removed = await storage.release(true);
        const observed = { removed, payloadExists: existsSync(storage.payloadPath()), scans, fileProofs };
        let expected = { removed: true, payloadExists: false, scans: 2, fileProofs: 2 };
        if (reference === 'original') {
            expected = { removed: false, payloadExists: true, scans: 1, fileProofs: 0 };
        }
        expect(observed).toEqual(expected);
    });

    it('retains a file borrower of the real current alias only after the atomic rename', async () => {
        const root = fixture();
        let storage: ReturnType<typeof createGuardStorage> | undefined;
        const fileProofs: { paths: string[]; verdict: string }[] = [];
        const borrowerAliases: string[] = [];
        const ports = proofPorts(
            () => 'unrelated process output',
            (paths, _owned, report) => {
                const actual = currentAlias(storage);
                if (storage === undefined) {
                    throw new Error('storage not created');
                }
                const moved = actual !== storage.tempDirectory;
                const pids = [process.pid, 200];
                const verdict = linuxStorageFileCensus(pids, 501, paths, 100, report, {
                    readProcessUsers: () => pids,
                    isGone: () => false,
                    now: () => 0,
                    files: {
                        inspectUid: () => 501,
                        readCwd: (pid) => {
                            if (pid === 200 && moved) {
                                borrowerAliases.push(actual);
                                return actual;
                            }
                            return '/unrelated';
                        },
                        listDescriptors: () => [],
                        readDescriptor: () => undefined,
                        readStatus: () => '',
                        isGone: () => false,
                        now: () => 0,
                    },
                });
                fileProofs.push({ paths: Array.from(paths), verdict });
                return verdict;
            }
        );
        storage = ownedStorage(root, ports);
        const original = storage.tempDirectory;
        const removed = await storage.release(true);
        const current = currentAlias(storage);
        const observed = {
            removed,
            payloadExists: existsSync(storage.payloadPath()),
            distinctAlias: current !== original,
            fileProofs,
            borrowerAliases,
        };
        expect(observed).toEqual({
            removed: false,
            payloadExists: true,
            distinctAlias: true,
            fileProofs: [
                { paths: [original, original], verdict: 'dead' },
                { paths: [original, current], verdict: 'alive' },
            ],
            borrowerAliases: [current],
        });
    });
});
