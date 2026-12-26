import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    type linkSync,
    lstatSync,
    mkdtempSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    symlinkSync,
    statSync,
    utimesSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it, type TestContext, vi } from 'vitest';

import {
    SOURDAW_E2E_PORT_ENV,
    SOURDAW_E2E_ROOT_HEADER,
    SOURDAW_E2E_RUN_TOKEN_ENV,
    SOURDAW_E2E_RUN_TOKEN_HEADER,
} from '../e2eServerIdentity';
import { GUARD_FAILURES_DIR, guardFailureReceiptPath, type GuardFailureReceipt } from '../prContract';
import {
    acquireResourceLock,
    clearGuardFailureReceipt,
    defaultAdmissionRoot,
    detectAuthorLane,
    enterResourceSession,
    hasExplicitTarget,
    main as runGuardCli,
    parseCgroupAvailableBytes,
    parseCgroupLimitBytes,
    parseCliArgs,
    parseMemAvailableBytes,
    parsePsProcessCensus,
    pnpmScriptName,
    psSamplingArgs,
    psStartTimeEnvironment,
    readGuardFailureReceipt,
    reservationRssBytes,
    reservationIsLive,
    reservationProcessTree,
    resolveDefaultMaxRssBytes,
    resolveVitestBudgetBytes,
    writeGuardFailureReceipt,
    RESOURCE_ROOT_ENV,
    RESOURCE_SESSION_ENV,
    runGuardedCommand,
    staleUnreadableReservationMs,
    type DetectedLane,
    type GuardedCommandResult,
    type ResourceProfile,
    type WriteGuardFailureReceiptPorts,
} from '../resourceGuard';
import {
    createProcessTreeState,
    isSameProcess,
    observeProcessIdentity,
    processTreeAlive,
    sampleProcessTree,
    terminateProcessTree,
    waitForProcessTreeExit,
    type ProcessTreeHost,
    type ProcessTreeObservation,
} from '../resourceGuardProcessTree';
import { storageIdentityState } from '../resourceGuardStorageProcessProof';
import { parseWaiter, type WaiterRecord } from '../resourceGuardWaiterQueue';
import { parseArgs as parseLintArgs } from '../runLint';

import { collectRelativeImportClosure, inspectModuleSpecifiers } from './fixtures/resourceGuardImportClosure';
import { readSignalAcknowledgement, startSignalFixture } from './fixtures/resourceGuardSignalHarness';

function fixtureRoot(label: string): string {
    return mkdtempSync(join(tmpdir(), `sourdaw-resource-${label}-`));
}

type QueuedRun = {
    promise: ReturnType<typeof enterResourceSession>;
    waits: string[];
    samples: () => number;
};

// Starts a 2 GiB-reserve run that records its admission in admissionOrder.
function startQueuedRun(
    root: string,
    label: string,
    admissionOrder: string[],
    input: { requiredRssBytes: number; available: () => number; activeRssSampler?: () => number }
): QueuedRun {
    const GiB = 1024 ** 3;
    const waits: string[] = [];
    let samples = 0;
    const promise = enterResourceSession({
        root,
        requiredRssBytes: input.requiredRssBytes,
        memoryReserveBytes: 2 * GiB,
        totalMemoryBytes: 24 * GiB,
        memorySampler: () => {
            samples += 1;
            return input.available();
        },
        activeRssSampler: input.activeRssSampler,
        waitIntervalMs: 10,
        onWait: (message) => waits.push(message),
    }).then((session) => {
        admissionOrder.push(label);
        return session;
    });
    return { promise, waits, samples: () => samples };
}

// The guard's pass window: a waiter older than this holds the line whatever memory is free.
const passWindowMs = 10 * 60_000;

const abundantMemoryBytes = 128 * 1024 ** 3;
const enforcementAdmissionRoot = fixtureRoot('enforcement');

afterAll(() => rmSync(enforcementAdmissionRoot, { recursive: true, force: true }));

function runIsolatedGuardedCommand(
    input: Parameters<typeof runGuardedCommand>[0]
): ReturnType<typeof runGuardedCommand> {
    return runGuardedCommand({
        storageRoot: join(enforcementAdmissionRoot, 'storage'),
        ...input,
        admissionRoot: enforcementAdmissionRoot,
    });
}

function startMarkerServer(
    root: string,
    port = 0,
    runToken?: string,
    onRequest?: () => void
): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((_request, response) => {
        onRequest?.();
        response.setHeader(SOURDAW_E2E_ROOT_HEADER, encodeURIComponent(root));
        if (runToken !== undefined) {
            response.setHeader(SOURDAW_E2E_RUN_TOKEN_HEADER, runToken);
        }
        response.end('ok');
    });
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
            const address = server.address();
            if (address === null || typeof address === 'string') {
                reject(new Error('marker server did not bind a port'));
                return;
            }
            resolve({
                port: address.port,
                close: () =>
                    new Promise<void>((resolve, reject) =>
                        server.close((closeError) => (closeError === undefined ? resolve() : reject(closeError)))
                    ),
            });
        });
    });
}

// The bound is only a fail-safe against a hung condition; each caller waits on an event.
async function waitUntil(predicate: () => boolean, timeoutMs = 60_000): Promise<void> {
    await vi.waitFor(
        () => {
            if (!predicate()) {
                throw new Error('condition timed out');
            }
        },
        { interval: 20, timeout: timeoutMs }
    );
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

async function killAndWait(pid: number | undefined): Promise<void> {
    if (pid === undefined || !isAlive(pid)) {
        return;
    }
    try {
        process.kill(pid, 'SIGKILL');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
            throw error;
        }
        return;
    }
    await waitUntil(() => !isAlive(pid));
}

function lockOwnerToken(lockPath: string): string {
    const owner: unknown = JSON.parse(readFileSync(join(lockPath, 'owner.json'), 'utf8'));
    if (typeof owner !== 'object' || owner === null || !('token' in owner) || typeof owner.token !== 'string') {
        throw new Error('lock owner token is missing');
    }
    return owner.token;
}

// Each real guarded command ends in a storage file proof that can spend its whole
// five-second deadline retaking catalogs on a busy host.
const GUARDED_CASE_TIMEOUT_MS = 20_000;

function captureGuardedFailure(onTestFailed: TestContext['onTestFailed'], name: string) {
    const fixtureFinished = Promise.withResolvers<void>();
    let result: GuardedCommandResult | undefined;
    onTestFailed(async () => {
        if (result === undefined) {
            console.error(`guard fixture failure (${name}): awaiting terminal cleanup`);
        }
        await fixtureFinished.promise;
        console.error(`guard fixture failure (${name}): ${JSON.stringify(result)}`);
    }, GUARDED_CASE_TIMEOUT_MS);
    return {
        recordResult: (completed: GuardedCommandResult) => {
            result = completed;
        },
        finish: () => fixtureFinished.resolve(),
    };
}

// A record that parses but makes the liveness check throw behaves like an unreadable one.
const malformedTrackedProcessesRecord = JSON.stringify({
    token: 'malformed',
    pid: 2 ** 22 + 12_345,
    cwd: 'fixture',
    command: 'fixture',
    startedAt: 'Mon Nov  9 10:00:00 2026',
    processStartedAt: 'Mon Nov  9 10:00:00 2026',
    reservedRssBytes: 1024,
    trackedProcesses: 5,
});

const damagedReservationShapes: Array<[string, string]> = [
    ['invalid JSON', '{ not json'],
    ['malformed trackedProcesses', malformedTrackedProcessesRecord],
];

describe('resource admission', () => {
    it('serializes admission updates', () => {
        const root = fixtureRoot('collision');
        try {
            const first = acquireResourceLock({ root, command: 'first' });
            expect(() => acquireResourceLock({ root, command: 'second' })).toThrow(/validation is busy/);
            first.release();

            acquireResourceLock({ root }).release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('admits concurrent validations when memory covers both reservations', async () => {
        const root = fixtureRoot('parallel');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
            });
            const second = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
            });

            expect(first.token).not.toBe(second.token);
            expect(readFileSync(first.reservationPath, 'utf8')).toContain(first.token);
            expect(readFileSync(second.reservationPath, 'utf8')).toContain(second.token);
            first.release();
            second.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('waits until memory can cover another reservation', async () => {
        const root = fixtureRoot('wait');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 3 * 1024 ** 3,
            });
            let admitted = false;
            let memorySamples = 0;
            const waits: string[] = [];
            const secondPromise = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memorySampler: () => {
                    memorySamples += 1;
                    return 3 * 1024 ** 3;
                },
                waitIntervalMs: 10,
                onWait: (message) => waits.push(message),
            }).then((session) => {
                admitted = true;
                return session;
            });

            await vi.waitFor(() => expect(memorySamples).toBeGreaterThanOrEqual(3));
            expect(admitted).toBe(false);
            expect(waits).toHaveLength(1);
            expect(waits[0]).toMatch(/need 4096 MiB, 3072 MiB available/);
            first.release();

            const second = await secondPromise;
            expect(admitted).toBe(true);
            second.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it(
        'past the pass window the older, bigger run still goes first',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('pass-window-queue');
            const GiB = 1024 ** 3;
            const queueRoot = join(root, 'sourdaw-validation.queue');
            const queuedAt = Date.parse('2026-12-26T10:00:00Z');
            const admissionOrder: string[] = [];
            let availableBytes = 6 * GiB;
            const runs: QueuedRun[] = [];
            try {
                vi.useFakeTimers({ toFake: ['Date'] });
                vi.setSystemTime(queuedAt);
                const runA = startQueuedRun(root, 'A', admissionOrder, {
                    requiredRssBytes: 8 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runA);
                await vi.waitFor(() => expect(runA.waits).toHaveLength(1), { timeout: 10_000 });
                expect(runA.waits[0]).toBe('waiting for validation capacity: need 10240 MiB, 6144 MiB available');

                // vi.waitFor advances the frozen clock, so the clock is set again right before B starts.
                vi.setSystemTime(queuedAt + passWindowMs);
                const runB = startQueuedRun(root, 'B', admissionOrder, {
                    requiredRssBytes: 2 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runB);
                await vi.waitFor(() => expect(runB.samples()).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
                expect(admissionOrder).toEqual([]);
                expect(runB.waits).toEqual([
                    'waiting for validation queue: 1 older waiter(s) ahead (oldest needs 10240 MiB, 6144 MiB available)',
                ]);

                availableBytes = 12 * GiB;
                const sessions = await Promise.all(runs.map((run) => run.promise));
                expect(admissionOrder).toEqual(['A', 'B']);
                expect(readdirSync(queueRoot)).toEqual([]);
                for (const session of sessions) {
                    session.release();
                }
            } finally {
                vi.useRealTimers();
                availableBytes = 24 * GiB;
                await Promise.allSettled(runs.map((run) => run.promise.then((session) => session.release())));
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it(
        'within the pass window a younger run that fits starts while the older one cannot',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('within-window-queue');
            const GiB = 1024 ** 3;
            const queueRoot = join(root, 'sourdaw-validation.queue');
            const admissionOrder: string[] = [];
            let availableBytes = 6 * GiB;
            const runs: QueuedRun[] = [];
            try {
                const runA = startQueuedRun(root, 'A', admissionOrder, {
                    requiredRssBytes: 8 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runA);
                await vi.waitFor(() => expect(runA.waits).toHaveLength(1), { timeout: 10_000 });

                const runB = startQueuedRun(root, 'B', admissionOrder, {
                    requiredRssBytes: 2 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runB);
                await vi.waitFor(() => expect(admissionOrder).toEqual(['B']), { timeout: 10_000 });

                availableBytes = 12 * GiB;
                const sessions = await Promise.all(runs.map((run) => run.promise));
                expect(admissionOrder).toEqual(['B', 'A']);
                expect(readdirSync(queueRoot)).toEqual([]);
                for (const session of sessions) {
                    session.release();
                }
            } finally {
                availableBytes = 24 * GiB;
                await Promise.allSettled(runs.map((run) => run.promise.then((session) => session.release())));
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it.each([
        ['one millisecond inside the window', passWindowMs - 1, ['B'], ['B', 'A']],
        ['exactly at the window', passWindowMs, [], ['A', 'B']],
        // Twice the window, so vi.waitFor's clock drift (about 50 ms a check) cannot carry it back inside.
        ['with the clock stepped back two windows', -2 * passWindowMs, [], ['A', 'B']],
    ])(
        'a fitting younger run passes an older waiter queued %s',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async (_label, offsetFromQueuedMs, orderBeforeRise, orderAtEnd) => {
            const root = fixtureRoot('pass-window-boundary');
            const GiB = 1024 ** 3;
            const queueRoot = join(root, 'sourdaw-validation.queue');
            const queuedAt = Date.parse('2026-12-26T10:00:00Z');
            const admissionOrder: string[] = [];
            let availableBytes = 6 * GiB;
            const runs: QueuedRun[] = [];
            try {
                vi.useFakeTimers({ toFake: ['Date'] });
                vi.setSystemTime(queuedAt);
                const runA = startQueuedRun(root, 'A', admissionOrder, {
                    requiredRssBytes: 8 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runA);
                await vi.waitFor(() => expect(runA.waits).toHaveLength(1), { timeout: 10_000 });

                vi.setSystemTime(queuedAt + offsetFromQueuedMs);
                const runB = startQueuedRun(root, 'B', admissionOrder, {
                    requiredRssBytes: 2 * GiB,
                    available: () => availableBytes,
                });
                runs.push(runB);
                await vi.waitFor(() => expect(admissionOrder.includes('B') || runB.samples() >= 3).toBe(true), {
                    timeout: 10_000,
                });
                expect(admissionOrder).toEqual(orderBeforeRise);

                availableBytes = 12 * GiB;
                const sessions = await Promise.all(runs.map((run) => run.promise));
                expect(admissionOrder).toEqual(orderAtEnd);
                expect(readdirSync(queueRoot)).toEqual([]);
                for (const session of sessions) {
                    session.release();
                }
            } finally {
                vi.useRealTimers();
                availableBytes = 24 * GiB;
                await Promise.allSettled(runs.map((run) => run.promise.then((session) => session.release())));
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it(
        'inside the pass window an older waiter that could start now keeps its place',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('could-start-queue');
            const GiB = 1024 ** 3;
            const queueRoot = join(root, 'sourdaw-validation.queue');
            const admissionOrder: string[] = [];
            // A sees 6 GiB and stays queued; B's own view of 12 GiB is what makes A able to start.
            let aAvailableBytes = 6 * GiB;
            const bAvailableBytes = 12 * GiB;
            const runs: QueuedRun[] = [];
            try {
                const runA = startQueuedRun(root, 'A', admissionOrder, {
                    requiredRssBytes: 8 * GiB,
                    available: () => aAvailableBytes,
                });
                runs.push(runA);
                await vi.waitFor(() => expect(runA.waits).toHaveLength(1), { timeout: 10_000 });

                const runB = startQueuedRun(root, 'B', admissionOrder, {
                    requiredRssBytes: 2 * GiB,
                    available: () => bAvailableBytes,
                });
                runs.push(runB);
                await vi.waitFor(() => expect(runB.samples()).toBeGreaterThanOrEqual(3), { timeout: 10_000 });
                expect(admissionOrder).toEqual([]);
                expect(runB.waits[0]).toMatch(/^waiting for validation queue: 1 older waiter\(s\) ahead/);

                aAvailableBytes = 12 * GiB;
                const sessionA = await runA.promise;
                expect(admissionOrder).toEqual(['A']);
                sessionA.release();
                const sessionB = await runB.promise;
                sessionB.release();
                expect(readdirSync(queueRoot)).toEqual([]);
            } finally {
                aAvailableBytes = 24 * GiB;
                await Promise.allSettled(runs.map((run) => run.promise.then((session) => session.release())));
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it(
        'counts running commands headroom when deciding whether an older waiter could start',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('could-start-headroom');
            const GiB = 1024 ** 3;
            const admissionOrder: string[] = [];
            const availableBytes = 11 * GiB;
            const noActiveRss = () => 0;
            let held: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
            const runs: QueuedRun[] = [];
            try {
                // Holds 2 GiB with zero measured RSS, so 2 GiB of headroom counts against the waiter.
                held = await enterResourceSession({
                    root,
                    requiredRssBytes: 2 * GiB,
                    memoryReserveBytes: 2 * GiB,
                    availableMemoryBytes: 24 * GiB,
                    totalMemoryBytes: 24 * GiB,
                    activeRssSampler: noActiveRss,
                });

                // A needs 8 + 2 + 2 headroom = 12 GiB, more than the 11 GiB available, so it cannot start.
                const runA = startQueuedRun(root, 'A', admissionOrder, {
                    requiredRssBytes: 8 * GiB,
                    available: () => availableBytes,
                    activeRssSampler: noActiveRss,
                });
                runs.push(runA);
                await vi.waitFor(() => expect(runA.waits).toHaveLength(1), { timeout: 10_000 });

                // B needs 2 + 2 + 2 = 6 GiB, so it fits and passes A.
                const runB = startQueuedRun(root, 'B', admissionOrder, {
                    requiredRssBytes: 2 * GiB,
                    available: () => availableBytes,
                    activeRssSampler: noActiveRss,
                });
                runs.push(runB);
                await vi.waitFor(() => expect(admissionOrder).toEqual(['B']), { timeout: 10_000 });

                const sessionB = await runB.promise;
                sessionB.release();
                held.release();
                held = undefined;
                const sessionA = await runA.promise;
                expect(admissionOrder).toEqual(['B', 'A']);
                sessionA.release();
            } finally {
                held?.release();
                await Promise.allSettled(runs.map((run) => run.promise.then((session) => session.release())));
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it(
        'a run whose recheck fails keeps its queue place while a fitting run waits behind it',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('recheck-keeps-queue-place');
            const queueRoot = join(root, 'sourdaw-validation.queue');
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            const queuedAt = Date.parse('2026-12-26T10:00:00Z');
            const aCommand = [process.execPath, '-e', 'process.exit(0)'].join(' ');
            const bCommand = 'competing-run';
            const waiterRecords = (): WaiterRecord[] => {
                if (!existsSync(queueRoot)) {
                    return [];
                }
                return readdirSync(queueRoot)
                    .filter((name) => name.endsWith('.json'))
                    .map((name) => {
                        const parsed = parseWaiter(readFileSync(join(queueRoot, name), 'utf8'));
                        if (parsed.status !== 'valid') {
                            throw new Error(`invalid waiter record ${name}: ${parsed.reason}`);
                        }
                        return parsed.waiter;
                    });
            };
            const waiterFor = (command: string): WaiterRecord => {
                const record = waiterRecords().find((entry) => entry.command === command);
                if (record === undefined) {
                    throw new Error(`no waiter record for ${command}`);
                }
                return record;
            };
            const admissionOrder: string[] = [];
            // The orphan grace A's reservation carries when it is finally admitted, read at the recheck after it.
            const commandTimeoutMs = 60_000;
            let admittedOrphanUntil = 0;
            const reservationOrphanUntil = (): number => {
                const content = readdirSync(reservationsRoot)
                    .map((name) => readFileSync(join(reservationsRoot, name), 'utf8'))
                    .find((text) => text.includes(`"command": ${JSON.stringify(aCommand)}`));
                const orphanUntil = /"orphanUntil": (\d+)/.exec(content ?? '')?.[1];
                if (orphanUntil === undefined) {
                    throw new Error('the admitted reservation has no orphanUntil');
                }
                return Number(orphanUntil);
            };
            // A's memory plan: 'queued' reports no memory, 'admit-then-fail' admits A once, 'fail-recheck' fails
            // its recheck and returns to 'queued', and 'admit' lets A through.
            let aPlan: 'queued' | 'admit-then-fail' | 'fail-recheck' | 'admit' = 'queued';
            let aSamplesAfterFlip = 0;
            let bMemoryBytes = 0;
            let bSamples = 0;
            let commandRun: ReturnType<typeof runGuardedCommand> | undefined;
            let promiseB: ReturnType<typeof enterResourceSession> | undefined;
            try {
                vi.useFakeTimers({ toFake: ['Date'] });
                vi.setSystemTime(queuedAt);
                commandRun = runGuardedCommand({
                    storageRoot: join(root, 'storage'),
                    admissionRoot: root,
                    command: process.execPath,
                    args: ['-e', 'process.exit(0)'],
                    profile: 'focused',
                    admissionWaitIntervalMs: 10,
                    timeoutMs: commandTimeoutMs,
                    memorySampler: () => {
                        if (aPlan === 'admit-then-fail') {
                            aPlan = 'fail-recheck';
                            return abundantMemoryBytes;
                        }
                        if (aPlan === 'fail-recheck') {
                            // Ten minutes pass between the failed recheck and the next attempt.
                            aPlan = 'queued';
                            vi.setSystemTime(queuedAt + passWindowMs);
                            return 0;
                        }
                        if (aPlan === 'admit') {
                            // The admission sample is followed by the recheck, which marks A as admitted.
                            aSamplesAfterFlip += 1;
                            if (aSamplesAfterFlip === 2) {
                                admissionOrder.push('A');
                                admittedOrphanUntil = reservationOrphanUntil();
                            }
                            return abundantMemoryBytes;
                        }
                        return 0;
                    },
                });
                const firstA = await vi.waitFor(() => waiterFor(aCommand), { timeout: 10_000 });

                promiseB = enterResourceSession({
                    root,
                    command: bCommand,
                    requiredRssBytes: 2 * 1024 ** 3,
                    memoryReserveBytes: 2 * 1024 ** 3,
                    totalMemoryBytes: 24 * 1024 ** 3,
                    memorySampler: () => {
                        bSamples += 1;
                        return bMemoryBytes;
                    },
                    waitIntervalMs: 10,
                }).then((session) => {
                    admissionOrder.push('B');
                    return session;
                });
                const firstB = await vi.waitFor(() => waiterFor(bCommand), { timeout: 10_000 });
                expect(firstB.sequence).toBeGreaterThan(firstA.sequence);

                // B has ample memory from here on, while A is admitted once and its recheck fails.
                bMemoryBytes = abundantMemoryBytes;
                aPlan = 'admit-then-fail';
                await vi.waitFor(
                    () => {
                        expect(aPlan).toBe('queued');
                    },
                    { timeout: 10_000 }
                );

                // A has no memory now and holds its queue place, so B must stay held behind it.
                const samplesAtFailure = bSamples;
                await vi.waitFor(
                    () => expect(admissionOrder.includes('B') || bSamples >= samplesAtFailure + 3).toBe(true),
                    { timeout: 10_000 }
                );
                expect(admissionOrder).toEqual([]);
                expect(existsSync(reservationsRoot) ? readdirSync(reservationsRoot) : []).toEqual([]);
                const heldA = waiterFor(aCommand);
                expect(heldA.sequence).toBe(firstA.sequence);
                expect(heldA.enqueuedAt).toBe(queuedAt);

                aPlan = 'admit';
                const [resultA, sessionB] = await Promise.all([commandRun, promiseB]);
                expect(resultA.code).toBe(0);
                expect(admissionOrder).toEqual(['A', 'B']);
                expect(admittedOrphanUntil).toBeGreaterThanOrEqual(queuedAt + passWindowMs + commandTimeoutMs);
                sessionB.release();
                expect(waiterRecords()).toEqual([]);
            } finally {
                vi.useRealTimers();
                aPlan = 'admit';
                bMemoryBytes = abundantMemoryBytes;
                await Promise.allSettled([commandRun, promiseB?.then((session) => session.release())]);
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it(
        'an inherited session still rechecks capacity before its command runs',
        { timeout: GUARDED_CASE_TIMEOUT_MS },
        async () => {
            const root = fixtureRoot('inherited-recheck');
            const previous = process.env[RESOURCE_SESSION_ENV];
            let held: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
            let samples = 0;
            const errorLog = vi.spyOn(console, 'error');
            try {
                delete process.env[RESOURCE_SESSION_ENV];
                held = await enterResourceSession({ root, availableMemoryBytes: abundantMemoryBytes });
                process.env[RESOURCE_SESSION_ENV] = held.token;
                const result = await runGuardedCommand({
                    storageRoot: join(root, 'storage'),
                    admissionRoot: root,
                    command: process.execPath,
                    args: ['-e', 'process.exit(0)'],
                    profile: 'focused',
                    admissionWaitIntervalMs: 1,
                    memorySampler: () => {
                        samples += 1;
                        // Two low samples: the inherited recheck fails and waits, so a recheck that is skipped
                        // would instead run the command on the low sample and report a pressure stop.
                        if (samples <= 2) {
                            return 0;
                        }
                        return abundantMemoryBytes;
                    },
                });
                expect(result.code).toBe(0);
                // Only the inherited recheck prints this: a fresh admission waits in the admission loop instead.
                expect(errorLog).toHaveBeenCalledWith(
                    'waiting for validation capacity: memory changed during admission'
                );
            } finally {
                errorLog.mockRestore();
                held?.release();
                if (previous === undefined) {
                    delete process.env[RESOURCE_SESSION_ENV];
                } else {
                    process.env[RESOURCE_SESSION_ENV] = previous;
                }
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it('reaps a dead waiter so it does not block subsequent admissions', async () => {
        const root = fixtureRoot('dead-waiter');
        const GiB = 1024 ** 3;
        const queueRoot = join(root, 'sourdaw-validation.queue');
        mkdirSync(queueRoot, { recursive: true });
        const deadPath = join(queueRoot, 'dead.json');
        writeFileSync(
            deadPath,
            JSON.stringify({
                token: 'dead',
                pid: 2 ** 22 + 12_345,
                cwd: 'fixture',
                command: 'fixture',
                startedAt: 'Mon Nov  9 10:00:00 2026',
                processStartedAt: 'Mon Nov  9 10:00:00 2026',
                sequence: 1,
                enqueuedAt: Date.now() - 10_000,
                requiredRssBytes: 8 * GiB,
                memoryReserveBytes: 2 * GiB,
            })
        );
        try {
            const session = await enterResourceSession({
                root,
                requiredRssBytes: 2 * GiB,
                memoryReserveBytes: 2 * GiB,
                availableMemoryBytes: 4 * GiB,
                totalMemoryBytes: 24 * GiB,
            });

            expect(existsSync(deadPath)).toBe(false);
            expect(readdirSync(queueRoot)).toEqual([]);
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('does not let an infeasible older waiter deadlock smaller runnable jobs and cleans up on error', async () => {
        const root = fixtureRoot('infeasible-waiter');
        const GiB = 1024 ** 3;
        const queueRoot = join(root, 'sourdaw-validation.queue');
        let aAvailableBytes: number | undefined = 6 * GiB;
        const aWaits: string[] = [];
        let promiseA: ReturnType<typeof enterResourceSession> | undefined;
        try {
            promiseA = enterResourceSession({
                root,
                requiredRssBytes: 20 * GiB,
                memoryReserveBytes: 2 * GiB,
                totalMemoryBytes: 16 * GiB,
                memorySampler: () => aAvailableBytes,
                waitIntervalMs: 10,
                onWait: (message) => aWaits.push(message),
            });

            await vi.waitFor(() => expect(aWaits).toHaveLength(1));
            expect(existsSync(queueRoot)).toBe(true);
            expect(readdirSync(queueRoot).filter((name) => name.endsWith('.json'))).toHaveLength(1);

            const sessionB = await enterResourceSession({
                root,
                requiredRssBytes: 2 * GiB,
                memoryReserveBytes: 2 * GiB,
                availableMemoryBytes: 6 * GiB,
                totalMemoryBytes: 16 * GiB,
                waitIntervalMs: 10,
            });
            sessionB.release();

            expect(readdirSync(queueRoot).filter((name) => name.endsWith('.json'))).toHaveLength(1);

            aAvailableBytes = undefined;
            await expect(promiseA).rejects.toThrow('available memory could not be measured');
            expect(readdirSync(queueRoot)).toEqual([]);
        } finally {
            aAvailableBytes = undefined;
            await Promise.allSettled([promiseA]);
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('does not let an older waiter needing exact totalMemoryBytes deadlock smaller runnable jobs', async () => {
        const root = fixtureRoot('exact-capacity-waiter');
        const GiB = 1024 ** 3;
        const queueRoot = join(root, 'sourdaw-validation.queue');
        let aAvailableBytes: number | undefined = 6 * GiB;
        const aWaits: string[] = [];
        let promiseA: ReturnType<typeof enterResourceSession> | undefined;
        try {
            promiseA = enterResourceSession({
                root,
                requiredRssBytes: 14 * GiB,
                memoryReserveBytes: 2 * GiB,
                totalMemoryBytes: 16 * GiB,
                memorySampler: () => aAvailableBytes,
                waitIntervalMs: 10,
                onWait: (message) => aWaits.push(message),
            });

            await vi.waitFor(() => expect(aWaits).toHaveLength(1));
            expect(readdirSync(queueRoot).filter((name) => name.endsWith('.json'))).toHaveLength(1);

            const sessionB = await enterResourceSession({
                root,
                requiredRssBytes: 2 * GiB,
                memoryReserveBytes: 2 * GiB,
                availableMemoryBytes: 6 * GiB,
                totalMemoryBytes: 16 * GiB,
                waitIntervalMs: 10,
            });
            sessionB.release();

            aAvailableBytes = undefined;
            await expect(promiseA).rejects.toThrow('available memory could not be measured');
            expect(readdirSync(queueRoot)).toEqual([]);
        } finally {
            aAvailableBytes = undefined;
            await Promise.allSettled([promiseA]);
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each([
        ['invalid JSON', '{ not json'],
        [
            'invalid schema',
            JSON.stringify({
                token: 'bad-schema',
                pid: process.pid,
                processStartedAt: 'Mon Nov  9 10:00:00 2026',
                sequence: 0,
                enqueuedAt: Date.now(),
                requiredRssBytes: 8 * 1024 ** 3,
                memoryReserveBytes: 2 * 1024 ** 3,
            }),
        ],
    ])('reaps a corrupt waiter file (%s) and ignores directories named like a waiter', async (_label, content) => {
        const root = fixtureRoot('corrupt-waiter');
        const GiB = 1024 ** 3;
        const queueRoot = join(root, 'sourdaw-validation.queue');
        const directoryPath = join(queueRoot, 'dir.json');
        mkdirSync(directoryPath, { recursive: true });
        const keptPath = join(directoryPath, 'kept.txt');
        writeFileSync(keptPath, 'not ours');
        const corruptPath = join(queueRoot, 'corrupt.json');
        writeFileSync(corruptPath, content);
        const liveWaiterHost: ProcessTreeHost = {
            platform: () => 'linux',
            processTable: () => [],
            processStartedAt: (pid) => (pid === process.pid ? 'Mon Nov  9 10:00:00 2026' : undefined),
            terminateWindowsTree: () => undefined,
            kill: () => true,
        };
        try {
            expect(isSameProcess(process.pid, 'Mon Nov  9 10:00:00 2026', liveWaiterHost)).toBe(true);
            const session = await enterResourceSession({
                root,
                requiredRssBytes: 2 * GiB,
                memoryReserveBytes: 2 * GiB,
                availableMemoryBytes: 4 * GiB,
                totalMemoryBytes: 24 * GiB,
                processHost: liveWaiterHost,
            });

            expect(existsSync(corruptPath)).toBe(false);
            expect(existsSync(keptPath)).toBe(true);
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('skips a reservation its owner released while admission samples it', async () => {
        const root = fixtureRoot('released-during-sample');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
            });
            const second = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
                activeRssSampler: () => {
                    first.release();
                    return undefined;
                },
            });

            expect(readFileSync(second.reservationPath, 'utf8')).toContain(second.token);
            second.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('waits on the full reservation while a registered reservation cannot be sampled', async () => {
        const root = fixtureRoot('unsampled-registered');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
            });
            let availableBytes = 2 * 1024 ** 3 + 1024 ** 3 + 512 * 1024 ** 2;
            let samples = 0;
            const waits: string[] = [];
            let admitted = false;
            const secondPromise = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memorySampler: () => {
                    samples += 1;
                    return availableBytes;
                },
                activeRssSampler: () => undefined,
                waitIntervalMs: 10,
                onWait: (message) => waits.push(message),
            }).then((session) => {
                admitted = true;
                return session;
            });

            await vi.waitFor(() => expect(samples).toBeGreaterThanOrEqual(3));
            expect(admitted).toBe(false);
            expect(waits).toEqual(['waiting for validation capacity: need 4096 MiB, 3584 MiB available']);

            availableBytes = 4 * 1024 ** 3;
            const second = await secondPromise;
            expect(admitted).toBe(true);
            second.release();
            first.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('reaps a dead owner reservation before sampling it', async () => {
        const root = fixtureRoot('dead-owner-unsampled');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            mkdirSync(reservationsRoot, { recursive: true });
            const deadPath = join(reservationsRoot, 'dead.json');
            writeFileSync(
                deadPath,
                JSON.stringify({
                    token: 'dead',
                    pid: 2 ** 22 + 12_345,
                    cwd: 'fixture',
                    command: 'fixture',
                    startedAt: 'Mon Nov  9 10:00:00 2026',
                    processStartedAt: 'Mon Nov  9 10:00:00 2026',
                    reservedRssBytes: 1024,
                })
            );
            const sampledTokens: string[] = [];
            const session = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 4 * 1024 ** 3,
                activeRssSampler: (owner) => {
                    sampledTokens.push(owner.token);
                    return undefined;
                },
            });

            expect(sampledTokens).toEqual([]);
            expect(existsSync(deadPath)).toBe(false);
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each(damagedReservationShapes)(
        'keeps a damaged reservation inside the stale horizon and counts it at the largest budget: %s',
        async (_shape, content) => {
            const root = fixtureRoot('unreadable-record-held');
            try {
                const reservationsRoot = join(root, 'sourdaw-validation.reservations');
                mkdirSync(reservationsRoot, { recursive: true });
                const damagedPath = join(reservationsRoot, 'damaged.json');
                writeFileSync(damagedPath, content);
                const justInside = new Date(Date.now() - staleUnreadableReservationMs + 60_000);
                utimesSync(damagedPath, justInside, justInside);
                let availableBytes = 3 * 1024 ** 3;
                let samples = 0;
                let settled = false;
                const waits: string[] = [];
                const admission = enterResourceSession({
                    root,
                    requiredRssBytes: 1024 ** 3,
                    memoryReserveBytes: 0,
                    memorySampler: () => {
                        samples += 1;
                        return availableBytes;
                    },
                    waitIntervalMs: 10,
                    onWait: (message) => waits.push(message),
                }).then((session) => {
                    settled = true;
                    return session;
                });

                await vi.waitFor(() => expect(samples).toBeGreaterThanOrEqual(3));
                expect(settled).toBe(false);
                expect(existsSync(damagedPath)).toBe(true);
                expect(waits).toHaveLength(1);
                expect(waits[0]).toMatch(/^waiting for validation capacity: need \d+ MiB, 3072 MiB available$/);

                availableBytes = 16 * 1024 ** 3;
                const session = await admission;
                expect(existsSync(damagedPath)).toBe(true);
                session.release();
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it.each(damagedReservationShapes)(
        'reaps a damaged reservation older than the stale horizon and admits: %s',
        async (_shape, content) => {
            const root = fixtureRoot('unreadable-record-stale');
            try {
                const reservationsRoot = join(root, 'sourdaw-validation.reservations');
                mkdirSync(reservationsRoot, { recursive: true });
                const damagedPath = join(reservationsRoot, 'damaged.json');
                writeFileSync(damagedPath, content);
                const beyond = new Date(Date.now() - staleUnreadableReservationMs - 60_000);
                utimesSync(damagedPath, beyond, beyond);

                const session = await enterResourceSession({
                    root,
                    requiredRssBytes: 1024 ** 3,
                    memoryReserveBytes: 0,
                    availableMemoryBytes: 3 * 1024 ** 3,
                });

                expect(existsSync(damagedPath)).toBe(false);
                session.release();
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        }
    );

    it('admits past a directory named like a reservation, even one older than the stale horizon', async () => {
        const root = fixtureRoot('directory-named-json');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            const directoryPath = join(reservationsRoot, 'dir.json');
            mkdirSync(directoryPath, { recursive: true });
            const keptPath = join(directoryPath, 'kept.txt');
            writeFileSync(keptPath, 'not ours');
            const beyond = new Date(Date.now() - staleUnreadableReservationMs - 60_000);
            utimesSync(directoryPath, beyond, beyond);

            const session = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memoryReserveBytes: 0,
                availableMemoryBytes: 3 * 1024 ** 3,
            });

            expect(existsSync(keptPath)).toBe(true);
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('reaps a damaged reservation whose mtime is further in the future than the stale horizon', async () => {
        const root = fixtureRoot('future-mtime-record');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            mkdirSync(reservationsRoot, { recursive: true });
            const damagedPath = join(reservationsRoot, 'damaged.json');
            writeFileSync(damagedPath, '{ not json');
            const dayAhead = new Date(Date.now() + 24 * 60 * 60_000);
            utimesSync(damagedPath, dayAhead, dayAhead);

            const session = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memoryReserveBytes: 0,
                availableMemoryBytes: 3 * 1024 ** 3,
            });

            expect(existsSync(damagedPath)).toBe(false);
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('counts a live-owner record with malformed trackedProcesses at the largest budget without throwing', async () => {
        const root = fixtureRoot('live-owner-malformed-tracked');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            mkdirSync(reservationsRoot, { recursive: true });
            const damagedPath = join(reservationsRoot, 'live-damaged.json');
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 8 * 1024 ** 3,
            });
            const ownRecord: object = JSON.parse(readFileSync(first.reservationPath, 'utf8'));
            first.release();
            writeFileSync(damagedPath, JSON.stringify({ ...ownRecord, token: 'live-damaged', trackedProcesses: 5 }));
            const waits: string[] = [];
            let settled = false;
            const admission = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memoryReserveBytes: 0,
                memorySampler: () => 3 * 1024 ** 3,
                waitIntervalMs: 10,
                onWait: (message) => waits.push(message),
            }).then((session) => {
                settled = true;
                return session;
            });

            await vi.waitFor(() => expect(waits).toHaveLength(1));
            expect(settled).toBe(false);
            expect(waits[0]).toMatch(/^waiting for validation capacity: need \d+ MiB, 3072 MiB available$/);
            expect(existsSync(damagedPath)).toBe(true);
            rmSync(damagedPath);
            (await admission).release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('stops admission on an unreadable reservation whose owner is dead and past its orphan grace', async () => {
        const root = fixtureRoot('dead-owner-unreadable-table');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            mkdirSync(reservationsRoot, { recursive: true });
            writeFileSync(
                join(reservationsRoot, 'dead.json'),
                JSON.stringify({
                    token: 'dead',
                    pid: 2 ** 22 + 12_345,
                    cwd: 'fixture',
                    command: 'fixture',
                    startedAt: 'Mon Nov  9 10:00:00 2026',
                    processStartedAt: 'Mon Nov  9 10:00:00 2026',
                    reservedRssBytes: 1024 ** 3,
                    processToken: 'session',
                    orphanUntil: 0,
                })
            );
            const unreadableTableHost: ProcessTreeHost = {
                platform: () => 'linux',
                processTable: () => undefined,
                processStartedAt: () => undefined,
                terminateWindowsTree: () => undefined,
                kill: () => {
                    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
                },
            };

            await expect(
                enterResourceSession({
                    root,
                    requiredRssBytes: 1024 ** 3,
                    availableMemoryBytes: 1024 ** 3,
                    memoryReserveBytes: 0,
                    processHost: unreadableTableHost,
                    waitIntervalMs: 10,
                })
            ).rejects.toThrow('active validation memory could not be measured');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps waiting on an unreadable reservation whose dead owner is still inside its orphan grace', async () => {
        const root = fixtureRoot('dead-owner-orphan-grace-unreadable-table');
        try {
            const reservationsRoot = join(root, 'sourdaw-validation.reservations');
            mkdirSync(reservationsRoot, { recursive: true });
            writeFileSync(
                join(reservationsRoot, 'grace.json'),
                JSON.stringify({
                    token: 'grace',
                    pid: 2 ** 22 + 12_345,
                    cwd: 'fixture',
                    command: 'fixture',
                    startedAt: 'Mon Nov  9 10:00:00 2026',
                    processStartedAt: 'Mon Nov  9 10:00:00 2026',
                    reservedRssBytes: 1024 ** 3,
                    processToken: 'session',
                    orphanUntil: Date.now() + 60_000,
                })
            );
            const unreadableTableHost: ProcessTreeHost = {
                platform: () => 'linux',
                processTable: () => undefined,
                processStartedAt: () => undefined,
                terminateWindowsTree: () => undefined,
                kill: () => {
                    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
                },
            };
            let availableBytes = 1024 ** 3 + 512 * 1024 ** 2;
            let samples = 0;
            let settled: 'pending' | 'admitted' | 'rejected' = 'pending';
            const admission = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memoryReserveBytes: 0,
                memorySampler: () => {
                    samples += 1;
                    return availableBytes;
                },
                processHost: unreadableTableHost,
                waitIntervalMs: 10,
            }).then(
                (session) => {
                    settled = 'admitted';
                    return session;
                },
                (error: unknown) => {
                    settled = 'rejected';
                    throw error;
                }
            );

            await vi.waitFor(() => expect(samples).toBeGreaterThanOrEqual(3));
            expect(settled).toBe('pending');

            availableBytes = 2 * 1024 ** 3;
            const session = await admission;
            expect(settled).toBe('admitted');
            session.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('stops admission when available memory cannot be measured', async () => {
        const root = fixtureRoot('unmeasured-available');
        try {
            await expect(
                enterResourceSession({ root, requiredRssBytes: 1024 ** 3, memorySampler: () => undefined })
            ).rejects.toThrow('available memory could not be measured');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('retains a crashed owner reservation while its child is alive', async () => {
        const root = fixtureRoot('orphan');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 3 * 1024 ** 3,
            });
            const owner = JSON.parse(readFileSync(first.reservationPath, 'utf8')) as Record<string, unknown>;
            writeFileSync(
                first.reservationPath,
                JSON.stringify({
                    ...owner,
                    pid: 2_147_483_647,
                    childPid: process.pid,
                    childStartedAt: owner.processStartedAt,
                })
            );
            let admitted = false;
            const waiting = Promise.withResolvers<void>();
            const secondPromise = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 3 * 1024 ** 3,
                waitIntervalMs: 10,
                onWait: () => waiting.resolve(),
            }).then((session) => {
                admitted = true;
                return session;
            });

            const observed = await Promise.race([
                waiting.promise.then(() => 'waiting'),
                secondPromise.then(() => 'admitted'),
            ]);
            expect(observed).toBe('waiting');
            expect(admitted).toBe(false);
            first.release();

            const second = await secondPromise;
            second.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('retains an admitted crash window through the command deadline', async () => {
        const root = fixtureRoot('spawn-crash');
        try {
            const first = await enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                availableMemoryBytes: 3 * 1024 ** 3,
                processToken: 'admitted-process',
                orphanTimeoutMs: 5_000,
            });
            const owner = JSON.parse(readFileSync(first.reservationPath, 'utf8')) as Record<string, unknown>;
            writeFileSync(first.reservationPath, JSON.stringify({ ...owner, pid: 2_147_483_647 }));
            let admitted = false;
            let memorySamples = 0;
            const secondPromise = enterResourceSession({
                root,
                requiredRssBytes: 1024 ** 3,
                memorySampler: () => {
                    memorySamples += 1;
                    return 3 * 1024 ** 3;
                },
                waitIntervalMs: 10,
            }).then((session) => {
                admitted = true;
                return session;
            });

            await vi.waitFor(() => expect(memorySamples).toBeGreaterThanOrEqual(3));
            expect(admitted).toBe(false);
            first.release();

            const second = await secondPromise;
            second.release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each([
        ['missing process', 2_147_483_647, 'gone'],
        ['reused pid', process.pid, 'different process'],
    ])('reclaims stale ownership: %s', (_label, pid, processStartedAt) => {
        const root = fixtureRoot('stale');
        try {
            const first = acquireResourceLock({ root });
            writeFileSync(
                join(first.path, 'owner.json'),
                JSON.stringify({
                    token: 'stale',
                    pid,
                    cwd: '/gone',
                    command: 'gone',
                    startedAt: '2020-01-01',
                    processStartedAt,
                })
            );

            acquireResourceLock({ root }).release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each(['missing', 'truncated'])('reclaims an unreadable lock owner: %s', (shape) => {
        const root = fixtureRoot('corrupt');
        const lockPath = join(root, 'sourdaw-validation.lock');
        try {
            mkdirSync(lockPath);
            if (shape === 'truncated') {
                writeFileSync(join(lockPath, 'owner.json'), '{');
            }

            acquireResourceLock({ root }).release();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps a live validation lock held by an old localized identity', () => {
        const root = fixtureRoot('legacy-lock');
        const previous = {
            LANG: process.env.LANG,
            LC_ALL: process.env.LC_ALL,
            LC_TIME: process.env.LC_TIME,
            LC_CTYPE: process.env.LC_CTYPE,
        };
        const restore = (name: keyof typeof previous) => {
            const value = previous[name];
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        };
        try {
            process.env.LANG = 'de_DE.UTF-8';
            delete process.env.LC_ALL;
            delete process.env.LC_TIME;
            delete process.env.LC_CTYPE;
            const oldStart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
                encoding: 'utf8',
            }).stdout.trim();
            expect(oldStart).not.toBe('');
            const lockPath = join(root, 'sourdaw-validation.lock');
            mkdirSync(lockPath);
            writeFileSync(
                join(lockPath, 'owner.json'),
                JSON.stringify({
                    token: 'old-localized-owner',
                    pid: process.pid,
                    cwd: '/tmp',
                    command: 'old guard',
                    startedAt: '2020-01-01',
                    processStartedAt: oldStart,
                })
            );

            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);

            const currentStart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
                encoding: 'utf8',
                env: psStartTimeEnvironment(),
            }).stdout.trim();
            writeFileSync(
                join(lockPath, 'owner.json'),
                JSON.stringify({
                    token: 'current-owner',
                    pid: process.pid,
                    cwd: '/tmp',
                    command: 'current guard',
                    startedAt: '2020-01-01',
                    processStartedAt: currentStart,
                })
            );
            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
        } finally {
            restore('LANG');
            restore('LC_ALL');
            restore('LC_TIME');
            restore('LC_CTYPE');
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps an old localized lock busy when its inherited start probe is unavailable', () => {
        const root = fixtureRoot('legacy-lock-unavailable');
        const bin = join(root, 'bin');
        const lockPath = join(root, 'sourdaw-validation.lock');
        const previous = {
            PATH: process.env.PATH,
            LANG: process.env.LANG,
            LC_ALL: process.env.LC_ALL,
            LC_TIME: process.env.LC_TIME,
            LC_CTYPE: process.env.LC_CTYPE,
        };
        const restore = (name: keyof typeof previous) => {
            const value = previous[name];
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        };
        try {
            process.env.LANG = 'de_DE.UTF-8';
            delete process.env.LC_ALL;
            delete process.env.LC_TIME;
            delete process.env.LC_CTYPE;
            const oldStart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], {
                encoding: 'utf8',
            }).stdout.trim();
            expect(oldStart).not.toBe('');
            mkdirSync(bin);
            const fakePs = join(bin, 'ps');
            writeFileSync(
                fakePs,
                `#!${process.execPath}
const cp = require('node:child_process');
if (process.env.LC_TIME !== 'C') process.exit(1);
process.stdout.write(cp.execFileSync('/bin/ps', process.argv.slice(2), { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
`,
                { mode: 0o700 }
            );
            chmodSync(fakePs, 0o700);
            process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
            mkdirSync(lockPath);
            writeFileSync(
                join(lockPath, 'owner.json'),
                JSON.stringify({
                    token: 'old-localized-owner',
                    pid: process.pid,
                    cwd: '/tmp',
                    command: 'old guard',
                    startedAt: '2020-01-01',
                    processStartedAt: oldStart,
                })
            );

            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
            expect(lockOwnerToken(lockPath)).toBe('old-localized-owner');

            restore('PATH');
            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
            expect(lockOwnerToken(lockPath)).toBe('old-localized-owner');
        } finally {
            restore('PATH');
            restore('LANG');
            restore('LC_ALL');
            restore('LC_TIME');
            restore('LC_CTYPE');
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps a C-format validation lock busy when its pinned start probe is unreadable', async () => {
        const root = fixtureRoot('c-lock-unavailable');
        const bin = join(root, 'bin');
        const lockPath = join(root, 'sourdaw-validation.lock');
        const previous = {
            PATH: process.env.PATH,
            LANG: process.env.LANG,
            LC_ALL: process.env.LC_ALL,
            LC_TIME: process.env.LC_TIME,
            LC_CTYPE: process.env.LC_CTYPE,
        };
        const restore = (name: keyof typeof previous) => {
            const value = previous[name];
            if (value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        };
        let childPid: number | undefined;
        try {
            process.env.LANG = 'de_DE.UTF-8';
            delete process.env.LC_ALL;
            delete process.env.LC_TIME;
            delete process.env.LC_CTYPE;
            const child = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
            const pid = child.pid;
            if (pid === undefined) {
                throw new Error('localized owner process did not start');
            }
            childPid = pid;
            const psArgs = ['-o', 'lstart=', '-p', String(pid)];
            const perPidStart = (env?: NodeJS.ProcessEnv) => {
                if (env === undefined) {
                    return spawnSync('ps', psArgs, { encoding: 'utf8' }).stdout.trim();
                }
                return spawnSync('ps', psArgs, { encoding: 'utf8', env }).stdout.trim();
            };
            await waitUntil(() => perPidStart(psStartTimeEnvironment()) !== '', 5_000);
            const storedStart = perPidStart(psStartTimeEnvironment());
            expect(storedStart).not.toBe('');

            mkdirSync(bin);
            const fakePs = join(bin, 'ps');
            writeFileSync(
                fakePs,
                `#!${process.execPath}
const cp = require('node:child_process');
const args = process.argv.slice(2);
if (process.env.LC_TIME === 'C' && args.includes('-p') && args[args.length - 1] === '${pid}') process.exit(1);
const result = cp.spawnSync('/bin/ps', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
process.stdout.write(result.stdout);
process.exit(result.status ?? 1);
`,
                { mode: 0o700 }
            );
            chmodSync(fakePs, 0o700);
            process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ''}`;
            mkdirSync(lockPath);
            writeFileSync(
                join(lockPath, 'owner.json'),
                JSON.stringify({
                    token: 'c-format-owner',
                    pid,
                    cwd: '/tmp',
                    command: 'new guard',
                    startedAt: '2020-01-01',
                    processStartedAt: storedStart,
                })
            );

            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
            expect(lockOwnerToken(lockPath)).toBe('c-format-owner');

            restore('PATH');
            expect(() => acquireResourceLock({ root })).toThrow(/validation is busy/);
        } finally {
            await killAndWait(childPid);
            restore('PATH');
            restore('LANG');
            restore('LC_ALL');
            restore('LC_TIME');
            restore('LC_CTYPE');
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('never reclaims while another process owns recovery', () => {
        const root = fixtureRoot('reaper');
        try {
            const first = acquireResourceLock({ root });
            writeFileSync(
                join(first.path, 'owner.json'),
                JSON.stringify({
                    token: 'stale',
                    pid: 2_147_483_647,
                    cwd: '/gone',
                    command: 'gone',
                    startedAt: '2020-01-01',
                    processStartedAt: 'gone',
                })
            );
            mkdirSync(`${first.path}.reaper`);

            expect(() => acquireResourceLock({ root })).toThrow(/recovery is busy/);
            expect(readFileSync(join(first.path, 'owner.json'), 'utf8')).toContain('stale');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it.each(['stale', 'corrupt'])(
        'waits for %s lock recovery and rechecks capacity and reservations',
        async (shape) => {
            const root = fixtureRoot('recovery-wait');
            const path = join(root, 'sourdaw-validation.lock');
            const reservations = join(root, 'sourdaw-validation.reservations');
            const waits: string[] = [];
            let available = 0;
            let admission:
                Promise<{ session: Awaited<ReturnType<typeof enterResourceSession>> } | { error: unknown }> | undefined;
            let firstPath: string | undefined;
            try {
                const first = await enterResourceSession({
                    root,
                    requiredRssBytes: 1024 ** 3,
                    availableMemoryBytes: abundantMemoryBytes,
                });
                firstPath = first.reservationPath;
                const savedReservation = readFileSync(first.reservationPath, 'utf8');
                first.release();
                admission = enterResourceSession({
                    root,
                    requiredRssBytes: 1024 ** 3,
                    memorySampler: () => available,
                    activeRssSampler: () => 0,
                    waitIntervalMs: 10,
                    onWait: (message) => waits.push(message),
                }).then(
                    (session) => ({ session }),
                    (error: unknown) => ({ error })
                );
                expect(waits[0]).toContain('waiting for validation capacity');
                mkdirSync(path);
                let owner = '{';
                if (shape !== 'corrupt') {
                    owner = JSON.stringify({
                        token: 'stale',
                        pid: 2_147_483_647,
                        cwd: '/gone',
                        command: 'gone',
                        startedAt: '2020-01-01',
                        processStartedAt: 'gone',
                    });
                }
                writeFileSync(join(path, 'owner.json'), owner);
                mkdirSync(`${path}.reaper`);
                await vi.waitFor(() => expect(waits.some((message) => message.includes('lock recovery'))).toBe(true));
                expect(readFileSync(join(path, 'owner.json'), 'utf8')).toBe(owner);
                expect(existsSync(`${path}.reaper`)).toBe(true);
                expect(readdirSync(root).some((name) => name.includes('.candidate-'))).toBe(false);
                expect(readdirSync(reservations)).toEqual([]);
                const fixtureRecordPath = join(reservations, basename(first.reservationPath));
                writeFileSync(fixtureRecordPath, savedReservation, { flag: 'wx', mode: 0o600 });
                available = 3 * 1024 ** 3;
                rmSync(`${path}.reaper`, { recursive: true });
                await vi.waitFor(() => expect(existsSync(path)).toBe(false));
                expect(readdirSync(reservations)).toEqual([basename(first.reservationPath)]);
                rmSync(first.reservationPath);
                const outcome = await admission;
                if ('error' in outcome) {
                    throw outcome.error;
                }
                expect(existsSync(outcome.session.reservationPath)).toBe(true);
                outcome.session.release();
            } finally {
                rmSync(`${path}.reaper`, { recursive: true, force: true });
                available = abundantMemoryBytes;
                if (firstPath !== undefined) {
                    rmSync(firstPath, { force: true });
                }
                try {
                    if (admission !== undefined) {
                        const outcome = await admission;
                        if ('session' in outcome) {
                            outcome.session.release();
                        }
                    }
                } finally {
                    rmSync(root, { recursive: true, force: true });
                }
            }
        }
    );

    it('starts the guarded child once after recovery clears', async () => {
        const root = fixtureRoot('recovery-child');
        const path = join(root, 'sourdaw-validation.lock');
        const marker = join(root, 'child-marker');
        let result: Promise<{ value: GuardedCommandResult } | { error: unknown }> | undefined;
        const errorLog = vi.spyOn(console, 'error');
        try {
            mkdirSync(path);
            writeFileSync(join(path, 'owner.json'), '{');
            mkdirSync(`${path}.reaper`);
            result = runGuardedCommand({
                command: process.execPath,
                args: ['-e', "require('node:fs').appendFileSync(process.argv[1], 'started\\n')", marker],
                profile: 'focused',
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                availableMemoryBytes: abundantMemoryBytes,
                admissionWaitIntervalMs: 10,
            }).then(
                (value) => ({ value }),
                (error: unknown) => ({ error })
            );
            await vi.waitFor(() =>
                expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('waiting for validation lock recovery'))
            );
            expect(existsSync(marker)).toBe(false);
            expect(existsSync(`${path}.reaper`)).toBe(true);
            rmSync(`${path}.reaper`, { recursive: true });
            const outcome = await result;
            if ('error' in outcome) {
                throw outcome.error;
            }
            expect(outcome.value.code).toBe(0);
            expect(readFileSync(marker, 'utf8')).toBe('started\n');
        } finally {
            rmSync(`${path}.reaper`, { recursive: true, force: true });
            try {
                if (result !== undefined) {
                    await result;
                }
            } finally {
                errorLog.mockRestore();
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('bounds persistent recovery contention without disturbing its owner', async () => {
        const root = fixtureRoot('recovery-timeout');
        const path = join(root, 'sourdaw-validation.lock');
        const rejected = vi.fn();
        let settled: Promise<void> | undefined;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
            mkdirSync(path);
            writeFileSync(join(path, 'owner.json'), '{');
            mkdirSync(`${path}.reaper`);
            settled = enterResourceSession({
                root,
                waitIntervalMs: 1_000,
                availableMemoryBytes: abundantMemoryBytes,
            }).then((session) => session.release(), rejected);
            await vi.advanceTimersByTimeAsync(30_000);
            expect(rejected).toHaveBeenCalledOnce();
            expect(rejected).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: expect.stringContaining('timed out after 30 seconds'),
                    cause: expect.objectContaining({ message: expect.stringContaining(`${path}.reaper`) }),
                })
            );
            expect(readFileSync(join(path, 'owner.json'), 'utf8')).toBe('{');
            expect(existsSync(`${path}.reaper`)).toBe(true);
            expect(readdirSync(root).some((name) => name.includes('.candidate-'))).toBe(false);
            expect(existsSync(join(root, 'sourdaw-validation.reservations'))).toBe(false);
        } finally {
            try {
                rmSync(`${path}.reaper`, { recursive: true, force: true });
                await vi.advanceTimersByTimeAsync(1_000);
                await settled;
            } finally {
                vi.useRealTimers();
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('restarts the recovery deadline after a live owner', async () => {
        const root = fixtureRoot('recovery-episodes');
        const path = join(root, 'sourdaw-validation.lock');
        const owner = acquireResourceLock({ root });
        const liveOwner = readFileSync(join(path, 'owner.json'), 'utf8');
        owner.release();
        const rejected = vi.fn();
        const waits: string[] = [];
        let settled: Promise<void> | undefined;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
            mkdirSync(path);
            writeFileSync(join(path, 'owner.json'), '{');
            mkdirSync(`${path}.reaper`);
            settled = enterResourceSession({
                root,
                waitIntervalMs: 1_000,
                availableMemoryBytes: abundantMemoryBytes,
                onWait: (message) => waits.push(message),
            }).then((session) => session.release(), rejected);
            await vi.advanceTimersByTimeAsync(20_000);
            rmSync(`${path}.reaper`, { recursive: true });
            writeFileSync(join(path, 'owner.json'), liveOwner);
            await vi.advanceTimersByTimeAsync(20_000);
            expect(rejected).not.toHaveBeenCalled();
            writeFileSync(join(path, 'owner.json'), '{');
            mkdirSync(`${path}.reaper`);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(rejected).not.toHaveBeenCalled();
            expect(waits.filter((message) => message.includes('lock recovery'))).toHaveLength(2);
            await vi.advanceTimersByTimeAsync(29_000);
            expect(rejected).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(1_000);
            expect(rejected).toHaveBeenCalledOnce();
            expect(readFileSync(join(path, 'owner.json'), 'utf8')).toBe('{');
            expect(existsSync(`${path}.reaper`)).toBe(true);
            expect(readdirSync(root).some((name) => name.includes('.candidate-'))).toBe(false);
            expect(existsSync(join(root, 'sourdaw-validation.reservations'))).toBe(false);
        } finally {
            try {
                rmSync(`${path}.reaper`, { recursive: true, force: true });
                rmSync(path, { recursive: true, force: true });
                await vi.advanceTimersByTimeAsync(1_000);
                await settled;
            } finally {
                vi.useRealTimers();
                rmSync(root, { recursive: true, force: true });
            }
        }
    });

    it('propagates unrelated acquisition and post-acquisition errors', async () => {
        const root = fixtureRoot('recovery-unrelated');
        const error = new Error('validation is busy: unrelated sampler failure');
        try {
            const file = join(root, 'file');
            writeFileSync(file, 'fixture');
            await expect(enterResourceSession({ root: file })).rejects.toMatchObject({ code: 'ENOTDIR' });
            await expect(
                enterResourceSession({
                    root,
                    memorySampler: () => {
                        throw error;
                    },
                })
            ).rejects.toBe(error);
            expect(existsSync(join(root, 'sourdaw-validation.lock'))).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('inherits the admitted session', async () => {
        const root = fixtureRoot('inherit');
        const previous = process.env[RESOURCE_SESSION_ENV];
        const previousRoot = process.env[RESOURCE_ROOT_ENV];
        try {
            const first = await enterResourceSession({ root, availableMemoryBytes: abundantMemoryBytes });
            process.env[RESOURCE_SESSION_ENV] = first.token;
            process.env[RESOURCE_ROOT_ENV] = root;
            const inherited = await enterResourceSession({ availableMemoryBytes: abundantMemoryBytes });

            expect(inherited.token).toBe(first.token);
            inherited.release();
            expect(readFileSync(first.reservationPath, 'utf8')).toContain(first.token);
            first.release();
        } finally {
            if (previous === undefined) {
                delete process.env[RESOURCE_SESSION_ENV];
            } else {
                process.env[RESOURCE_SESSION_ENV] = previous;
            }
            if (previousRoot === undefined) {
                delete process.env[RESOURCE_ROOT_ENV];
            } else {
                process.env[RESOURCE_ROOT_ENV] = previousRoot;
            }
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('linux memory sampling', () => {
    it('reads MemAvailable, not MemFree, from meminfo', () => {
        const meminfo = [
            'MemTotal:        8039352 kB',
            'MemFree:          161184 kB',
            'MemAvailable:    5872400 kB',
            'Buffers:          312244 kB',
        ].join('\n');
        expect(parseMemAvailableBytes(meminfo)).toBe(5872400 * 1024);
    });

    it('returns undefined when MemAvailable is absent', () => {
        expect(parseMemAvailableBytes('MemTotal: 8039352 kB\nMemFree: 161184 kB\n')).toBeUndefined();
    });

    it('caps host availability at the cgroup remainder', () => {
        expect(parseCgroupAvailableBytes('8589934592', '2147483648')).toBe(6 * 1024 ** 3);
        expect(parseCgroupAvailableBytes('max', '2147483648')).toBeUndefined();
    });

    it('parses finite positive cgroup memory limits with parseCgroupLimitBytes', () => {
        expect(parseCgroupLimitBytes('8589934592\n')).toBe(8 * 1024 ** 3);
        expect(parseCgroupLimitBytes('max')).toBeUndefined();
        expect(parseCgroupLimitBytes(String(2 ** 60))).toBeUndefined();
        expect(parseCgroupLimitBytes('0')).toBeUndefined();
        expect(parseCgroupLimitBytes('-1024')).toBeUndefined();
        expect(parseCgroupLimitBytes('not-a-number')).toBeUndefined();
    });
});

describe('process table sampling', () => {
    const psColumns = 'pid=,ppid=,pgid=,rss=,lstart=,command=';

    it.each([
        ['darwin session', 'darwin', 'session-token', ['eww', '-axo', psColumns]],
        ['non-darwin session', 'linux', 'session-token', ['eww', 'axo', psColumns]],
        ['sessionless', 'linux', undefined, ['-axo', psColumns]],
    ] as const)('pins the %s ps args', (_label, hostPlatform, sessionToken, expected) => {
        expect(psSamplingArgs(hostPlatform, sessionToken)).toEqual(expected);
    });

    it('separates darwin sessions from other platforms by only the second dash', () => {
        // Unifying the two session forms either way breaks one platform's `ps`, so they
        // must stay distinct in exactly that argument.
        const darwin = psSamplingArgs('darwin', 'session-token');
        const linux = psSamplingArgs('linux', 'session-token');
        expect(darwin).toEqual([linux[0], `-${linux[1]}`, ...linux.slice(2)]);
    });

    it('pins only the ps time locale while preserving timezone and character set', () => {
        expect(
            psStartTimeEnvironment({
                PATH: '/usr/bin:/bin',
                LANG: 'de_DE.UTF-8',
                LC_TIME: 'de_DE.UTF-8',
                TZ: 'Europe/Zurich',
            })
        ).toEqual({
            PATH: '/usr/bin:/bin',
            LANG: 'de_DE.UTF-8',
            LC_TIME: 'C',
            TZ: 'Europe/Zurich',
        });

        expect(
            psStartTimeEnvironment({
                PATH: '/usr/bin:/bin',
                LANG: 'fr_FR.UTF-8',
                LC_ALL: 'de_DE.UTF-8',
                LC_CTYPE: 'ja_JP.UTF-8',
                LC_TIME: 'ru_RU.UTF-8',
                TZ: 'America/Los_Angeles',
            })
        ).toEqual({
            PATH: '/usr/bin:/bin',
            LANG: 'fr_FR.UTF-8',
            LC_CTYPE: 'de_DE.UTF-8',
            LC_TIME: 'C',
            TZ: 'America/Los_Angeles',
        });
    });

    it('parses the fixed-width C-locale start from each ps census row', () => {
        const output = [
            '    1     0     1  22080 Thu Dec 17 23:34:00 2026     /sbin/launchd',
            '  400   100   400     64 Mon Nov  9 10:00:00 2026     SOURDAW_PROCESS_SESSION=session-token node child.mjs --flag 42',
            '  401   100   400     32 Fri Dec 18 00:01:02 2026     node 世界.mjs --flag 42',
        ].join('\n');

        expect(parsePsProcessCensus(output, 'session-token')).toEqual([
            {
                pid: 1,
                parentPid: 0,
                processGroupId: 1,
                rssBytes: 22080 * 1024,
                startedAt: 'Thu Dec 17 23:34:00 2026',
                sessionOwned: false,
                command: '/sbin/launchd',
            },
            {
                pid: 400,
                parentPid: 100,
                processGroupId: 400,
                rssBytes: 64 * 1024,
                startedAt: 'Mon Nov  9 10:00:00 2026',
                sessionOwned: true,
                command: 'SOURDAW_PROCESS_SESSION=session-token node child.mjs --flag 42',
            },
            {
                pid: 401,
                parentPid: 100,
                processGroupId: 400,
                rssBytes: 32 * 1024,
                startedAt: 'Fri Dec 18 00:01:02 2026',
                sessionOwned: false,
                command: 'node 世界.mjs --flag 42',
            },
        ]);
    });

    it.skipIf(process.platform === 'win32')(
        'reads the same C-locale start from the census and per-PID ps under the ps environment',
        () => {
            const env = psStartTimeEnvironment();
            const census = spawnSync('ps', psSamplingArgs(process.platform, undefined), { encoding: 'utf8', env });
            const ownRow = parsePsProcessCensus(census.stdout).find((candidate) => candidate.pid === process.pid);
            const perPid = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env });

            expect(census.status).toBe(0);
            expect(ownRow?.startedAt).toMatch(/^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/);
            expect(ownRow?.startedAt).toBe(perPid.stdout.trim());
        }
    );
});

describe('process identity ownership', () => {
    type ProcessRows = NonNullable<ReturnType<ProcessTreeHost['processTable']>>;

    function fixture(
        rows: ProcessRows,
        starts: Array<[number, string]>,
        probeErrors = new Map<number, string>(),
        inheritedStarts?: Array<[number, string]>
    ) {
        const identities = new Map(starts);
        const inheritedIdentities = new Map(inheritedStarts ?? []);
        const signals: Array<[number, Parameters<typeof process.kill>[1]]> = [];
        const windowsTrees: number[] = [];
        const identityQueries: number[] = [];
        const inheritedQueries: number[] = [];
        const host: ProcessTreeHost = {
            platform: () => 'linux',
            processTable: () => rows,
            processStartedAt: (pid) => {
                identityQueries.push(pid);
                return identities.get(pid);
            },
            terminateWindowsTree: (pid) => {
                windowsTrees.push(pid);
            },
            kill: (pid, signal) => {
                if (signal !== 0) {
                    signals.push([pid, signal]);
                    return true;
                }
                const code = probeErrors.get(pid);
                if (code !== undefined) {
                    throw Object.assign(new Error(code), { code });
                }
                const present = rows.some((row) => (pid < 0 ? row.processGroupId === -pid : row.pid === pid));
                if (!present) {
                    throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
                }
                return true;
            },
        };
        if (inheritedStarts !== undefined) {
            host.processStartedAtInherited = (pid) => {
                inheritedQueries.push(pid);
                return inheritedIdentities.get(pid);
            };
        }
        return { host, signals, windowsTrees, identityQueries, inheritedQueries };
    }

    function row(
        pid: number,
        parentPid: number,
        processGroupId: number,
        rssBytes: number,
        sessionOwned = false,
        startedAt?: string
    ): ProcessRows[number] {
        const processRow: ProcessRows[number] = {
            pid,
            parentPid,
            processGroupId,
            rssBytes,
            sessionOwned,
            command: 'fixture',
        };
        if (startedAt !== undefined) {
            processRow.startedAt = startedAt;
        }
        return processRow;
    }

    const originalStart = 'Mon Nov  9 10:00:00 2026';
    const replacementStart = 'Tue Nov 10 10:00:00 2026';
    const legacyLocalizedStart = 'So. 20 Dez. 13:47:40 2026';

    function reusedDescendant() {
        const rows = [
            row(100, 1, 100, 1),
            row(101, 100, 100, 2),
            row(200, 1, 200, 16),
            row(201, 200, 200, 32),
            row(202, 201, 200, 64),
            row(300, 1, 300, 4, true),
            row(301, 300, 300, 8),
            row(400, 1, 400, 128),
        ];
        const starts: Array<[number, string]> = rows.map((entry) => [entry.pid, replacementStart]);
        starts.push([100, originalStart]);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        return {
            ...fixture(rows, starts),
            tracked,
            tree: createProcessTreeState(tracked),
        };
    }

    it('does not enlist foreign descendants through a positively reused historical PID', () => {
        const { host, tracked, tree } = reusedDescendant();

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(15);
        expect([...tracked.keys()].sort((left, right) => left - right)).toEqual([100, 101, 200, 300, 301]);
        expect(tracked.get(200)).toBe(originalStart);
    });

    it('does not authorize foreign descendant signals through a positively reused historical PID', () => {
        const { host, tree, signals } = reusedDescendant();

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);

        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 101, 300, 301]);
    });

    it('rejects descendants of an omitted historical parent with a positively replaced identity', () => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(201, 200, 200, 32), row(202, 201, 200, 64)],
            [
                [100, originalStart],
                [200, replacementStart],
                [201, replacementStart],
                [202, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100, 200]);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100]);
    });

    it('rejects descendants of an omitted root with a positively replaced identity', () => {
        const { host, signals } = fixture(
            [row(101, 100, 100, 2), row(102, 101, 100, 4)],
            [
                [100, replacementStart],
                [101, replacementStart],
                [102, replacementStart],
            ]
        );
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(0);
        expect([...tracked.keys()]).toEqual([100]);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(false);
    });

    it('retains descendants of an omitted parent whose identity remains unreadable', () => {
        const { host } = fixture(
            [row(100, 1, 100, 1), row(201, 200, 200, 32)],
            [
                [100, originalStart],
                [201, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(33);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tracked.get(201)).toBe(replacementStart);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
    });

    it('does not query historical identities absent from current rows and parent edges', () => {
        const { host, identityQueries } = fixture([row(100, 1, 100, 1)], [[100, originalStart]]);
        const tracked = new Map<number, string>([
            [100, originalStart],
            ...Array.from({ length: 500 }, (_, index): [number, string] => [1_000 + index, originalStart]),
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect(identityQueries).toEqual([100]);
    });

    it('recognizes a legacy localized stored start through the inherited ps read', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, originalStart]], undefined, [
            [200, legacyLocalizedStart],
        ]);

        expect(observeProcessIdentity(200, legacyLocalizedStart, host)).toMatchObject({
            storedStartedAt: legacyLocalizedStart,
            currentStartedAt: originalStart,
            state: 'matching',
        });
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
        expect(storageIdentityState({ pid: 200, startedAt: legacyLocalizedStart }, undefined, host)).toBe('alive');
        expect(observeProcessIdentity(200, originalStart, host).state).toBe('matching');
        expect(isSameProcess(200, originalStart, host)).toBe(true);
        expect(storageIdentityState({ pid: 200, startedAt: originalStart }, undefined, host)).toBe('alive');

        const withoutInherited = fixture([row(200, 1, 200, 30)], [[200, originalStart]]);
        expect(observeProcessIdentity(200, legacyLocalizedStart, withoutInherited.host).state).toBe('reused');
        expect(isSameProcess(200, legacyLocalizedStart, withoutInherited.host)).toBe(false);
    });

    it('keeps legacy localized tracked identities live without replacements or uncertainty', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 100, 30, false, originalStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [200, originalStart],
            ],
            undefined,
            [
                [100, legacyLocalizedStart],
                [200, legacyLocalizedStart],
            ]
        );
        const tracked = new Map([
            [100, legacyLocalizedStart],
            [200, legacyLocalizedStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(31);
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tracked.get(200)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);

        const owner = {
            token: 'fixture',
            pid: 100,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: legacyLocalizedStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 100,
            childStartedAt: legacyLocalizedStart,
            trackedProcesses: [{ pid: 100, startedAt: legacyLocalizedStart }],
            invalidatedProcesses: [],
            pendingProcesses: [],
            orphanUntil: 0,
        };
        expect(reservationRssBytes(owner, host)).toBe(31);
        expect(reservationIsLive(owner, host)).toBe(true);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 200]);
    });

    it('treats an unavailable inherited start probe as unknown rather than replacement', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 100, 30, false, originalStart)];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [200, originalStart],
            ],
            undefined,
            [
                [100, legacyLocalizedStart],
                [200, legacyLocalizedStart],
            ]
        );
        const inheritedReader = host.processStartedAtInherited;
        host.processStartedAtInherited = () => undefined;

        expect(observeProcessIdentity(200, legacyLocalizedStart, host)).toMatchObject({
            storedStartedAt: legacyLocalizedStart,
            currentStartedAt: originalStart,
            state: 'unknown',
        });
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
        expect(storageIdentityState({ pid: 200, startedAt: legacyLocalizedStart }, undefined, host)).toBe('unknown');

        const tracked = new Map([
            [100, legacyLocalizedStart],
            [200, legacyLocalizedStart],
        ]);
        const tree = createProcessTreeState(tracked);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(31);
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tracked.get(200)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);

        host.processStartedAtInherited = inheritedReader;
        expect(observeProcessIdentity(200, legacyLocalizedStart, host).state).toBe('matching');
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
        expect(storageIdentityState({ pid: 200, startedAt: legacyLocalizedStart }, undefined, host)).toBe('alive');
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(31);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 200]);
    });

    it('treats a C-format stored start with a differing inherited read as unknown', () => {
        const { host, signals } = fixture([row(200, 1, 200, 30)], [], undefined, [[200, legacyLocalizedStart]]);

        expect(observeProcessIdentity(200, originalStart, host)).toMatchObject({
            storedStartedAt: originalStart,
            currentStartedAt: undefined,
            state: 'unknown',
        });
        expect(isSameProcess(200, originalStart, host)).toBe(true);
        expect(storageIdentityState({ pid: 200, startedAt: originalStart }, undefined, host)).toBe('unknown');

        const tracked = new Map([[200, originalStart]]);
        const tree = createProcessTreeState(tracked);
        expect(sampleProcessTree(200, tree, 'session', host)).toBe(30);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(processTreeAlive(200, tree, 'session', host)).toBe(true);
        terminateProcessTree(200, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('treats a readable C-format start mismatch as reused when the inherited reader is unavailable', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]], undefined, []);

        expect(observeProcessIdentity(200, originalStart, host)).toMatchObject({
            storedStartedAt: originalStart,
            currentStartedAt: replacementStart,
            state: 'reused',
        });
        expect(isSameProcess(200, originalStart, host)).toBe(false);
        expect(storageIdentityState({ pid: 200, startedAt: originalStart }, undefined, host)).toBe('replaced');
        expect(observeProcessIdentity(200, legacyLocalizedStart, host).state).toBe('unknown');
        expect(isSameProcess(200, legacyLocalizedStart, host)).toBe(true);
    });

    it('records a C-format tracked root replacement from the census snapshot without fresh probe evidence', () => {
        const snapshotMismatchStart = 'Mon Nov  9 10:05:00 2026';
        const { host, signals } = fixture([row(100, 1, 100, 1, false, snapshotMismatchStart)], [], undefined, []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.invalidated.get(100)?.has(originalStart)).toBe(true);
        expect(tree.pending.has(100)).toBe(true);
        expect(tracked.get(100)).toBe(originalStart);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it('withholds the root group signal for a legacy stored start with mismatching snapshot evidence', () => {
        const snapshotMismatchStart = 'Mon Nov  9 10:05:00 2026';
        const { host, signals } = fixture([row(100, 1, 100, 1, false, snapshotMismatchStart)], [], undefined, []);
        const tracked = new Map([[100, legacyLocalizedStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect(tracked.get(100)).toBe(legacyLocalizedStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([]);
    });

    it.each(['RSS sampling', 'termination', 'liveness'] as const)(
        'rejects replacement readmission from a parent edge observed before its identity change: %s',
        (route) => {
            let rows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
            const { host, signals } = fixture(rows, []);
            let replacementObserved = false;
            host.processTable = () => rows;
            host.processStartedAt = (pid) => {
                if (pid === 100) {
                    return originalStart;
                }
                if (pid === 200) {
                    if (!replacementObserved) {
                        replacementObserved = true;
                        rows = [row(100, 1, 100, 1), row(200, 1, 200, 2)];
                    }
                    return replacementStart;
                }
                return undefined;
            };
            const tracked = new Map([
                [100, originalStart],
                [200, originalStart],
            ]);
            const tree = createProcessTreeState(tracked);

            if (route === 'RSS sampling') {
                expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
            } else if (route === 'termination') {
                terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
                expect(signals.some(([pid]) => pid === 200)).toBe(false);
            } else {
                expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
            }
            expect(rows.find((entry) => entry.pid === 200)?.parentPid).toBe(1);
            expect(tracked.get(200)).toBe(originalStart);
        }
    );

    it('does not bind or signal a PID reused after a census through its stale parent edge', () => {
        const oldChildStart = 'Mon Nov  9 10:00:05 2026';
        const rows = [
            row(100, 1, 100, 1, false, originalStart),
            row(300, 100, 100, 2, false, originalStart),
            row(400, 300, 100, 64, false, oldChildStart),
        ];
        const { host, signals } = fixture(
            rows,
            [
                [100, originalStart],
                [400, replacementStart],
            ],
            new Map([[300, 'ESRCH']])
        );
        const tracked = new Map([
            [100, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(67);
        expect(tracked.get(400)).toBe(oldChildStart);
        expect(tracked.get(400)).not.toBe(replacementStart);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100]);
    });

    it('does not treat a later start read as a replacement when the snapshot row matches the tracked identity', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, originalStart)];
        const { host, signals, identityQueries } = fixture(rows, [
            [100, originalStart],
            [200, replacementStart],
        ]);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
        expect(identityQueries).toEqual([]);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(tracked.get(200)).toBe(originalStart);
        expect(signals.some(([pid]) => pid === 200)).toBe(false);
    });

    it('tracks and signals a legitimate new row from its snapshot start', () => {
        const newStart = 'Mon Nov  9 10:00:05 2026';
        const rows = [row(100, 1, 100, 1, false, originalStart), row(101, 100, 100, 4, false, newStart)];
        const { host, signals, identityQueries } = fixture(rows, [
            [100, originalStart],
            [101, newStart],
        ]);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(5);
        expect(identityQueries).toEqual([]);
        expect(tracked.get(101)).toBe(newStart);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([-100, 100, 101]);
    });

    it.each(['census', 'identity'] as const)(
        'retains replacement uncertainty across unreadable probes after failed %s revalidation',
        (failure) => {
            let phase: 'failed refresh' | 'unreadable' | 'owned' = 'failed refresh';
            let censusCalls = 0;
            const originalRows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
            const { host, signals } = fixture(originalRows, []);
            host.processTable = () => {
                censusCalls += 1;
                if (phase === 'failed refresh' && censusCalls === 2 && failure === 'census') {
                    return undefined;
                }
                if (phase === 'unreadable') {
                    return [row(100, 1, 100, 1), row(200, 1, 200, 2), row(201, 200, 200, 4)];
                }
                return originalRows;
            };
            host.processStartedAt = (pid) => {
                if (pid === 100) {
                    return originalStart;
                }
                if (pid === 200) {
                    return phase === 'unreadable' ||
                        (phase === 'failed refresh' && failure === 'identity' && censusCalls >= 2)
                        ? undefined
                        : replacementStart;
                }
                return pid === 201 ? replacementStart : undefined;
            };
            const tracked = new Map([
                [100, originalStart],
                [200, originalStart],
            ]);
            const tree = createProcessTreeState(tracked);

            expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
            expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
            expect(tree.pending.get(200)).toEqual({ startedAt: originalStart, replacementStartedAt: replacementStart });

            phase = 'unreadable';
            expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
            terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
            expect(signals.some(([pid]) => pid === 200 || pid === 201)).toBe(false);
            expect(tracked.has(201)).toBe(false);
            expect(processTreeAlive(100, tree, 'session', host)).toBe(true);

            phase = 'owned';
            expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
            expect(tracked.get(200)).toBe(replacementStart);
            expect(tree.pending.size).toBe(0);
            terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
            expect(signals).toContainEqual([200, 'SIGTERM']);
        }
    );

    it('rejects readmission when its known parent changes identity during revalidation', () => {
        let rows = [row(100, 1, 100, 1), row(200, 100, 200, 2)];
        const { host, signals } = fixture(rows, []);
        let parentChanged = false;
        let childReads = 0;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return rows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return parentChanged ? replacementStart : originalStart;
            }
            if (pid === 200) {
                childReads += 1;
                if (childReads === 3) {
                    parentChanged = true;
                    rows = [row(100, 1, 100, 1), row(200, 1, 200, 2)];
                }
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);

        expect(parentChanged).toBe(true);
        expect(censusCalls).toBe(2);
        expect(signals).toEqual([]);
        expect(tracked.get(200)).toBe(originalStart);
        expect(tree.invalidated.get(100)?.has(originalStart)).toBe(true);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(false);
    });

    it('revalidates multiple replacement candidates with one fresh census', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 100, 300, 4)];
        const { host } = fixture(rows, [
            [100, originalStart],
            [200, replacementStart],
            [300, replacementStart],
        ]);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return rows;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(replacementStart);
    });

    it('does not admit a stale parent edge learned before a fresh-census identity change', () => {
        const thirdStart = 'Wed Nov 11 10:00:00 2026';
        const firstRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, originalStart),
        ];
        const freshRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, thirdStart),
        ];
        const unrelatedRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 1, 300, 64, false, thirdStart),
        ];
        const { host, signals } = fixture(unrelatedRows, []);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            if (censusCalls === 1) {
                return firstRows;
            }
            if (censusCalls === 2) {
                return freshRows;
            }
            return unrelatedRows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(originalStart);
        expect(tree.invalidated.get(300)?.has(originalStart)).toBe(true);
        expect(tree.pending.get(300)).toEqual({
            startedAt: originalStart,
            replacementStartedAt: thirdStart,
        });

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 200, 100]);
        expect(tracked.get(300)).toBe(originalStart);
    });

    it('retires absent tracked processes on snapshot-start censuses without tombstones', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart)];
        const { host } = fixture(rows, []);
        const tracked = new Map([
            [100, originalStart],
            [200, replacementStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.invalidated.set(300, new Set([originalStart]));
        tree.pending.set(200, { startedAt: replacementStart, replacementStartedAt: originalStart });
        tree.pending.set(300, { startedAt: replacementStart, replacementStartedAt: originalStart });

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
    });

    it('does not retire tracked processes when the census has no snapshot starts', () => {
        const rows = [row(100, 1, 100, 1)];
        const { host } = fixture(rows, []);
        const tracked = new Map([
            [100, originalStart],
            [200, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100, 200]);
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
    });

    it('retains tracked processes that are the root, present, referenced, or probe-unknown', () => {
        const rows = [row(200, 1, 200, 2, false, originalStart), row(501, 500, 500, 8, false, originalStart)];
        const { host } = fixture(rows, [], new Map([[300, 'EPERM']]));
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
            [400, originalStart],
            [500, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(10);
        expect([...tracked.keys()].sort((left, right) => left - right)).toEqual([100, 200, 300, 500, 501]);
    });

    it('verifies a replacement candidate from the fresh census snapshot without a per-PID read', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, replacementStart)];
        const { host } = fixture(rows, []);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tree.pending.size).toBe(0);
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
    });

    it('anchors replacement authority from the fresh census snapshot without a per-PID read', () => {
        const rows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, originalStart),
            row(300, 200, 300, 4, false, replacementStart),
        ];
        const { host } = fixture(rows, []);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(tracked.get(300)).toBe(replacementStart);
        expect(tree.pending.size).toBe(0);
    });

    it('keeps pending uncertainty from the current census snapshot when the per-PID read is unavailable', () => {
        const rows = [row(100, 1, 100, 1, false, originalStart), row(200, 1, 200, 2, false, originalStart)];
        const probeErrors = new Map<number, string>([[200, 'ESRCH']]);
        const { host } = fixture(rows, [], probeErrors);
        host.processTable = () => rows;
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.pending.set(200, { startedAt: originalStart, replacementStartedAt: replacementStart });

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.pending.has(200)).toBe(true);
    });

    it('does not enlist an unrelated PID recycled after retirement', () => {
        const thirdStart = 'Thu Nov 12 10:00:00 2026';
        const absentRows = [row(100, 1, 100, 1, false, originalStart)];
        const unrelatedRows = [row(100, 1, 100, 1, false, originalStart), row(300, 1, 300, 4, false, thirdStart)];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host, signals } = fixture(unrelatedRows, [], probeErrors);
        let retired = false;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return retired ? unrelatedRows : absentRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);

        retired = true;
        probeErrors.delete(300);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect(censusCalls).toBe(2);
        expect(tracked.has(300)).toBe(false);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 100]);
    });

    it('binds a legitimately reappearing child to its new snapshot start after retirement', () => {
        const thirdStart = 'Thu Nov 12 10:00:00 2026';
        const absentRows = [row(100, 1, 100, 1, false, originalStart)];
        const reappearedRows = [row(100, 1, 100, 1, false, originalStart), row(300, 100, 300, 4, false, thirdStart)];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host } = fixture(reappearedRows, [], probeErrors);
        let retired = false;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return retired ? reappearedRows : absentRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(1);
        expect([...tracked.keys()]).toEqual([100]);
        expect(tree.invalidated.size).toBe(0);

        retired = true;
        probeErrors.delete(300);
        expect(sampleProcessTree(100, tree, 'session', host)).toBe(5);
        expect(censusCalls).toBe(2);
        expect(tracked.get(300)).toBe(thirdStart);
        expect(tree.invalidated.size).toBe(0);
    });

    it('binds a retired PID first observed in the fresh census to its snapshot start', () => {
        const thirdStart = 'Wed Nov 11 10:00:00 2026';
        const firstRows = [row(100, 1, 100, 1, false, originalStart), row(200, 100, 200, 2, false, replacementStart)];
        const freshRows = [
            row(100, 1, 100, 1, false, originalStart),
            row(200, 100, 200, 2, false, replacementStart),
            row(300, 100, 300, 4, false, thirdStart),
        ];
        const probeErrors = new Map<number, string>([[300, 'ESRCH']]);
        const { host } = fixture(freshRows, [], probeErrors);
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            return censusCalls === 1 ? firstRows : freshRows;
        };
        host.processStartedAt = (pid) => (pid === 100 ? originalStart : undefined);
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, replacementStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(7);
        expect(censusCalls).toBe(2);
        expect(tracked.get(200)).toBe(replacementStart);
        expect(tracked.get(300)).toBe(thirdStart);
        expect(tree.invalidated.has(300)).toBe(false);
        expect(tree.pending.size).toBe(0);
    });

    it('keeps absent invalidated parent uncertainty while a linked child is possible', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const probeErrors = new Map<number, string>();
        const { host } = fixture(rows, [], probeErrors);
        let phase: 1 | 2 = 1;
        let censusCalls = 0;
        host.processTable = () => {
            censusCalls += 1;
            if (phase === 1 && censusCalls === 2) {
                return undefined;
            }
            return rows;
        };
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                return phase === 1 ? replacementStart : undefined;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.invalidated.get(200)?.has(originalStart)).toBe(true);
        expect(tree.pending.has(200)).toBe(true);

        phase = 2;
        probeErrors.set(200, 'ESRCH');
        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tree.pending.has(200)).toBe(true);
        expect(tracked.has(300)).toBe(false);
    });

    it('keeps the tree live while an absent invalidated parent has a possible child', () => {
        const rows = [row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const { host } = fixture(rows, [], new Map([[200, 'ESRCH']]));
        host.processStartedAt = () => undefined;
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);
        tree.invalidated.set(200, new Set([originalStart]));
        tree.pending.set(200, { startedAt: originalStart, replacementStartedAt: replacementStart });

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        expect(tree.pending.has(200)).toBe(true);
    });

    it('retains uncertainty for a present ownership anchor with an unreadable identity', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 100, 300, 4)];
        const { host } = fixture(rows, []);
        let anchorReads = 0;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                anchorReads += 1;
                return anchorReads <= 2 ? originalStart : undefined;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(anchorReads).toBeGreaterThanOrEqual(3);
    });

    it('rejects an unauthorised potential descendant when its ownership anchor exits', () => {
        const rows = [row(100, 1, 100, 1), row(200, 100, 200, 2), row(300, 200, 300, 4)];
        const { host, signals } = fixture(rows, [], new Map([[200, 'ESRCH']]));
        let anchorReads = 0;
        host.processStartedAt = (pid) => {
            if (pid === 100) {
                return originalStart;
            }
            if (pid === 200) {
                anchorReads += 1;
                return anchorReads <= 2 ? originalStart : undefined;
            }
            if (pid === 300) {
                return replacementStart;
            }
            return undefined;
        };
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
            [300, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBeUndefined();
        expect(tracked.get(300)).toBe(originalStart);
        expect(tree.invalidated.get(300)?.has(originalStart)).toBe(true);
        expect(tree.pending.get(300)).toEqual({ startedAt: originalStart, replacementStartedAt: replacementStart });
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.map(([pid]) => pid)).toEqual([-100, 100]);
    });

    it('restores only identity-matching owner facts and isolates command lifecycles', () => {
        const facts = {
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        const restored = createProcessTreeState(new Map([[200, originalStart]]), facts);
        expect(restored.invalidated.get(200)?.has(originalStart)).toBe(true);
        expect(restored.pending.has(200)).toBe(true);

        const anotherIdentity = createProcessTreeState(new Map([[200, replacementStart]]), facts);
        expect(anotherIdentity.invalidated.size).toBe(0);
        expect(anotherIdentity.pending.size).toBe(0);

        const legacy = createProcessTreeState(new Map([[200, originalStart]]));
        expect(legacy.invalidated.size).toBe(0);
        expect(legacy.pending.size).toBe(0);
    });

    it('rejects retirement facts without a start identity in a partial snapshot', () => {
        const tree = createProcessTreeState(new Map([[200, originalStart]]), {
            childPid: 200,
            invalidatedProcesses: [{ pid: 200 }],
        });

        expect(tree.identities.get(200)).toBe(originalStart);
        expect(tree.invalidated.size).toBe(0);
        expect(tree.pending.size).toBe(0);
    });

    it('preserves identity-scoped retirement and fresh bindings across reservation RSS reconstruction', () => {
        const { host } = fixture([row(200, 1, 200, 2), row(201, 200, 200, 4)], [[201, replacementStart]]);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        expect(reservationRssBytes(owner, host)).toBeUndefined();
        expect(reservationRssBytes(owner, host)).toBeUndefined();

        const reboundOwner = {
            ...owner,
            trackedProcesses: [{ pid: 200, startedAt: replacementStart }],
            pendingProcesses: [],
        };
        expect(reservationRssBytes(reboundOwner, host)).toBe(6);
        const legacyOwner = { ...owner, invalidatedProcesses: undefined, pendingProcesses: undefined };
        expect(reservationRssBytes(legacyOwner, host)).toBe(6);
    });

    function partialLeaseOwner() {
        return {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            orphanUntil: 0,
        };
    }

    it.each([
        { name: 'missing', trackedProcesses: undefined },
        { name: 'empty', trackedProcesses: [] },
        { name: 'unrelated', trackedProcesses: [{ pid: 300, startedAt: originalStart }] },
    ])('rejects a reused recorded child from a $name lease identity list', ({ trackedProcesses }) => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = { ...partialLeaseOwner(), trackedProcesses };
        const observed = { rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) };

        expect(observed).toEqual({ rss: 0, live: false });
    });

    it.each([
        { name: 'matching', startedAt: originalStart },
        { name: 'unreadable', startedAt: undefined },
    ])('retains a recorded child that remains $name in a partial lease', ({ startedAt }) => {
        const { host } = fixture([row(200, 1, 200, 30)], startedAt === undefined ? [] : [[200, startedAt]]);
        const owner = { ...partialLeaseOwner(), trackedProcesses: [] };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 30,
            live: true,
        });
    });

    it('uses the known tracked child identity when the legacy child start is missing', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = {
            ...partialLeaseOwner(),
            childStartedAt: undefined,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 0,
            live: false,
        });
    });

    it('does not revive a retired tracked child identity through a missing legacy start', () => {
        const { host } = fixture([row(200, 1, 200, 30)], []);
        const owner = {
            ...partialLeaseOwner(),
            childStartedAt: undefined,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 0,
            live: false,
        });
    });

    it('keeps a fresh tracked child binding ahead of the immutable legacy tuple', () => {
        const { host } = fixture([row(200, 1, 200, 30)], [[200, replacementStart]]);
        const owner = {
            ...partialLeaseOwner(),
            trackedProcesses: [{ pid: 200, startedAt: replacementStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
        };

        expect({ rss: reservationRssBytes(owner, host), live: reservationIsLive(owner, host) }).toEqual({
            rss: 30,
            live: true,
        });
        expect(reservationProcessTree(owner).identities.get(200)).toBe(replacementStart);
    });

    it('retains an owner-dead reservation with unreadable pending ownership and releases a proved empty one', () => {
        const { host } = fixture([row(200, 1, 200, 2)], []);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 100,
            childStartedAt: originalStart,
            orphanUntil: 0,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [{ pid: 200, startedAt: originalStart, replacementStartedAt: replacementStart }],
        };
        expect(reservationIsLive(owner, host)).toBe(true);
        const exited = fixture([], []).host;
        expect(reservationIsLive(owner, exited)).toBe(false);
    });

    it('does not revive a retired legacy child identity when its later start read is unavailable', () => {
        const { host } = fixture([row(200, 1, 200, 2)], []);
        const owner = {
            token: 'fixture',
            pid: 900,
            cwd: 'fixture',
            command: 'fixture',
            startedAt: originalStart,
            processStartedAt: originalStart,
            reservedRssBytes: 1024,
            processToken: 'session',
            childPid: 200,
            childStartedAt: originalStart,
            orphanUntil: 0,
            trackedProcesses: [{ pid: 200, startedAt: originalStart }],
            invalidatedProcesses: [{ pid: 200, startedAt: originalStart }],
            pendingProcesses: [],
        };
        expect(reservationIsLive(owner, host)).toBe(false);
        expect(reservationIsLive({ ...owner, invalidatedProcesses: [] }, host)).toBe(true);
        expect(
            reservationIsLive({ ...owner, invalidatedProcesses: [{ pid: 200, startedAt: replacementStart }] }, host)
        ).toBe(true);
    });

    it.each(['linux', 'win32'] as const)(
        'samples a legacy child without a recorded start without fabricating retirement on %s',
        (hostPlatform) => {
            const { host } = fixture(
                [row(200, 1, 200, 2), row(201, 200, 200, 4)],
                [
                    [200, replacementStart],
                    [201, replacementStart],
                ]
            );
            host.platform = () => hostPlatform;
            const owner = {
                token: 'fixture',
                pid: 900,
                cwd: 'fixture',
                command: 'fixture',
                startedAt: originalStart,
                processStartedAt: originalStart,
                reservedRssBytes: 1024,
                processToken: 'session',
                childPid: 200,
                trackedProcesses: [],
                orphanUntil: 0,
            };
            const tree = reservationProcessTree(owner);
            expect(tree.identities.has(200)).toBe(false);
            expect(sampleProcessTree(200, tree, 'session', host)).toBe(6);
            expect(tree.invalidated.size).toBe(0);
            expect(tree.pending.size).toBe(0);
            expect(reservationRssBytes(owner, host)).toBe(6);
            expect(reservationIsLive(owner, host)).toBe(true);
        }
    );

    it.each([
        { authority: 'session token', parentPid: 1, sessionOwned: true },
        { authority: 'owned parent', parentPid: 100, sessionOwned: false },
    ])('refreshes a reused PID only after current $authority admission', ({ parentPid, sessionOwned }) => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(200, parentPid, 200, 2, sessionOwned)],
            [
                [100, originalStart],
                [200, replacementStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [200, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        expect(sampleProcessTree(100, tree, 'session', host)).toBe(3);
        expect(tracked.get(200)).toBe(replacementStart);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toContainEqual([200, 'SIGTERM']);
    });

    it('retains token-owned processes whose start identity is unreadable without signaling them individually', () => {
        const { host, signals } = fixture([row(200, 1, 200, 1, true)], []);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.some(([pid]) => pid === 200)).toBe(false);
    });

    it('retains an owned descendant whose start identity is unreadable without a Unix group probe', () => {
        const { host } = fixture([row(200, 100, 200, 1)], []);
        host.platform = () => 'win32';

        expect(processTreeAlive(100, createProcessTreeState(new Map([[100, originalStart]])), 'session', host)).toBe(
            true
        );
    });

    it('does not signal a replacement root group while retaining token and exact-identity descendants', () => {
        const { host, signals } = fixture(
            [row(100, 1, 100, 1), row(101, 100, 100, 2), row(300, 1, 300, 4, true), row(400, 1, 400, 8)],
            [
                [100, replacementStart],
                [101, replacementStart],
                [300, replacementStart],
                [400, originalStart],
            ]
        );
        const tracked = new Map([
            [100, originalStart],
            [400, originalStart],
        ]);
        const tree = createProcessTreeState(tracked);

        terminateProcessTree(100, 'SIGKILL', tree, 'session', host);

        expect(signals.map(([pid]) => pid).sort((left, right) => left - right)).toEqual([300, 400]);
    });

    it('does not keep a replacement root group alive as the original owned group', () => {
        const { host } = fixture(
            [row(100, 1, 100, 1), row(101, 100, 100, 2)],
            [
                [100, replacementStart],
                [101, replacementStart],
            ]
        );

        expect(processTreeAlive(100, createProcessTreeState(new Map([[100, originalStart]])), 'session', host)).toBe(
            false
        );
    });

    it('does not authorize Windows tree termination from a positively reused root', () => {
        const { host, signals, windowsTrees } = fixture(
            [row(100, 1, 100, 1), row(400, 1, 400, 8)],
            [
                [100, replacementStart],
                [400, originalStart],
            ]
        );
        host.platform = () => 'win32';

        terminateProcessTree(
            100,
            'SIGKILL',
            createProcessTreeState(
                new Map([
                    [100, originalStart],
                    [400, originalStart],
                ])
            ),
            'session',
            host
        );

        expect(windowsTrees).toEqual([]);
        expect(signals).toEqual([[400, 'SIGKILL']]);
    });

    it('keeps Windows tree termination for a matching root', () => {
        const { host, signals, windowsTrees } = fixture([row(100, 1, 100, 1)], [[100, originalStart]]);
        host.platform = () => 'win32';

        terminateProcessTree(100, 'SIGTERM', createProcessTreeState(new Map([[100, originalStart]])), 'session', host);

        expect(windowsTrees).toEqual([100]);
        expect(signals).toEqual([]);
    });

    it('keeps the original group authoritative after its leader exits', () => {
        const { host, signals } = fixture([row(101, 1, 100, 2)], [[101, originalStart]]);
        const tracked = new Map([[100, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals).toEqual([[-100, 'SIGTERM']]);
    });

    it.each(['EPERM', 'EACCES'])('rejects a positively different start even when the PID probe returns %s', (code) => {
        const { host } = fixture([row(200, 1, 200, 1)], [[200, replacementStart]], new Map([[200, code]]));

        expect(isSameProcess(200, originalStart, host)).toBe(false);
    });

    it.each(
        ['EPERM', 'EACCES'].flatMap((code) => [
            { label: 'matching', startedAt: originalStart, code },
            { label: 'unreadable', startedAt: undefined, code },
        ])
    )('keeps a $code $label identity live without authorizing an unknown signal', ({ startedAt, code }) => {
        const { host, signals } = fixture(
            [row(200, 1, 200, 1)],
            startedAt === undefined ? [] : [[200, startedAt]],
            new Map([
                [200, code],
                [-100, 'ESRCH'],
            ])
        );
        const tracked = new Map([[200, originalStart]]);
        const tree = createProcessTreeState(tracked);

        expect(isSameProcess(200, originalStart, host)).toBe(true);
        expect(processTreeAlive(100, tree, 'session', host)).toBe(true);
        terminateProcessTree(100, 'SIGTERM', tree, 'session', host);
        expect(signals.some(([pid]) => pid === 200)).toBe(startedAt !== undefined);
    });

    it('accepts one conclusive exit census without rescanning', async () => {
        const { host } = fixture([], []);
        const processTable = vi
            .fn<ProcessTreeHost['processTable']>()
            .mockReturnValueOnce([])
            .mockReturnValue(undefined);
        host.processTable = processTable;
        const observations: ProcessTreeObservation[] = [];

        expect(
            await waitForProcessTreeExit(100, createProcessTreeState(), 'session', 0, host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(processTable).toHaveBeenCalledTimes(1);
        expect(observations).toEqual([
            { census: 'available', processGroupProbe: { state: 'absent', errno: 'ESRCH' }, blockedBy: 'none' },
        ]);
    });

    it.each([
        { first: 'owned process', final: 'clean' },
        { first: 'unavailable', final: 'clean' },
        { first: 'owned process', final: 'unavailable' },
        { first: 'unavailable', final: 'unavailable' },
    ])('uses the final deadline exit census after $first proof becomes $final', async ({ first, final }) => {
        const { host } = fixture([], []);
        const processTable = vi
            .fn<ProcessTreeHost['processTable']>()
            .mockReturnValueOnce(first === 'owned process' ? [row(100, 1, 100, 1)] : undefined)
            .mockReturnValueOnce(final === 'clean' ? [] : undefined);
        host.processTable = processTable;
        const observations: ProcessTreeObservation[] = [];

        expect(
            await waitForProcessTreeExit(100, createProcessTreeState(), 'session', 0, host, (observation) =>
                observations.push(observation)
            )
        ).toBe(final === 'clean');
        expect(processTable).toHaveBeenCalledTimes(2);
        let expectedObservation: ProcessTreeObservation;
        if (final === 'clean') {
            expectedObservation = {
                census: 'available',
                processGroupProbe: { state: 'absent', errno: 'ESRCH' },
                blockedBy: 'none',
            };
        } else {
            expectedObservation = {
                census: 'unavailable',
                processGroupProbe: { state: 'unobserved' },
                blockedBy: 'census',
            };
        }
        expect(observations).toEqual([expectedObservation]);
    });

    it('keeps an unavailable census fail-closed', () => {
        const { host } = fixture([], []);
        host.processTable = () => undefined;
        const observations: unknown[] = [];

        expect(
            processTreeAlive(100, createProcessTreeState(), 'session', host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            { census: 'unavailable', processGroupProbe: { state: 'unobserved' }, blockedBy: 'census' },
        ]);
    });

    it('records the group permission error that blocks exit proof', () => {
        const { host } = fixture([], [], new Map([[-100, 'EPERM']]));
        const observations: unknown[] = [];

        expect(
            processTreeAlive(100, createProcessTreeState(), 'session', host, (observation) =>
                observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            {
                census: 'available',
                processGroupProbe: { state: 'unknown', errno: 'EPERM' },
                blockedBy: 'process-group',
            },
        ]);
    });

    it('records the stored and current identity and errno of the tracked process blocking exit proof', () => {
        const { host } = fixture([row(200, 1, 200, 1)], [[200, originalStart]], new Map([[200, 'EPERM']]));
        const observations: unknown[] = [];

        expect(
            processTreeAlive(
                100,
                createProcessTreeState(new Map([[200, originalStart]])),
                'session',
                host,
                (observation) => observations.push(observation)
            )
        ).toBe(true);
        expect(observations).toEqual([
            {
                census: 'available',
                processGroupProbe: { state: 'absent', errno: 'ESRCH' },
                blockedBy: 'tracked-process',
                blockingTracked: {
                    pid: 200,
                    storedStartedAt: originalStart,
                    currentStartedAt: originalStart,
                    state: 'matching',
                    signalZero: { state: 'unknown', errno: 'EPERM' },
                },
            },
        ]);
    });
});

describe('resource enforcement', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it('rechecks capacity before spawning', async () => {
        let samples = 0;
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
            profile: 'focused',
            memorySampler: () => (samples++ === 1 ? 0 : abundantMemoryBytes),
            admissionWaitIntervalMs: 1,
        });

        expect(result.code).toBe(0);
        expect(samples).toBeGreaterThan(2);
    });

    it('refuses work below the memory floor', async () => {
        let samples = 0;
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            profile: 'focused',
            memorySampler: () => (samples++ < 3 ? abundantMemoryBytes : 0),
            hostSampleIntervalMs: 10,
            sampleIntervalMs: 10,
        });

        expect(result.reason).toBe('pressure');
    });

    it('kills commands that exceed their deadline', async () => {
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            profile: 'focused',
            timeoutMs: 50,
            maxRssBytes: 2 * 1024 ** 3,
            availableMemoryBytes: abundantMemoryBytes,
            sampleIntervalMs: 20,
        });

        expect(result.reason).toBe('timeout');
        expect(result.output).toContain('guard stop diagnostic:');
        expect(result.output).toContain('"reason":"timeout"');
        expect(result.output).toContain('"processGroup"');
    });

    it('reports an unavailable snapshot and still stops the command', async () => {
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            profile: 'focused',
            timeoutMs: 50,
            maxRssBytes: 2 * 1024 ** 3,
            availableMemoryBytes: abundantMemoryBytes,
            processSnapshot: () => ({ status: 'unavailable' }),
        });
        expect(result.reason).toBe('timeout');
        expect(result.output).toContain('"processGroup":{"status":"unavailable"}');
    });

    it('kills detached descendants after a deadline', async ({ onTestFailed }) => {
        const root = fixtureRoot('descendant');
        const readyPath = join(root, 'descendant-ready.json');
        const readinessWriter = resolve('scripts/__tests__/fixtures/guardReadinessMarkers.cjs');
        const heldDeadlineMs = 45_000;
        const readinessTimeoutMs = 15_000;
        const originalSetTimeout = globalThis.setTimeout;
        const originalClearTimeout = globalThis.clearTimeout;
        let timeoutCallback: (() => void) | undefined;
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        let timersRestored = false;
        let descendantPid: number | undefined;
        const runState = { settled: false, outcome: '' };
        let observedRun: Promise<void> | undefined;
        const diagnostics = captureGuardedFailure(onTestFailed, 'detached deadline');

        const restoreTimers = (): void => {
            if (timersRestored) {
                return;
            }
            timersRestored = true;
            globalThis.setTimeout = originalSetTimeout;
            globalThis.clearTimeout = originalClearTimeout;
        };
        const cancelHeldTimer = (): void => {
            if (timeoutHandle !== undefined) {
                originalClearTimeout(timeoutHandle);
                timeoutHandle = undefined;
            }
        };
        const controlledSetTimeout = (...parameters: Parameters<typeof setTimeout>): ReturnType<typeof setTimeout> => {
            const [callback, delay, ...args] = parameters;
            if (delay === heldDeadlineMs) {
                if (timeoutCallback !== undefined || timeoutHandle !== undefined) {
                    throw new Error('ambiguous deadline timer for detached-descendant test');
                }
                timeoutCallback = () => {
                    callback(...args);
                };
                timeoutHandle = originalSetTimeout(() => {}, heldDeadlineMs);
                return timeoutHandle;
            }
            return originalSetTimeout(callback, delay, ...args);
        };
        const controlledClearTimeout: typeof globalThis.clearTimeout = (handle) => {
            if (timeoutHandle !== undefined && handle === timeoutHandle) {
                timeoutCallback = undefined;
                timeoutHandle = undefined;
            }
            originalClearTimeout(handle);
        };

        const descendantScript = [
            "process.on('SIGTERM', () => {});",
            'require(process.argv[2]).publishDescendantReady(process.argv[1], { pid: process.pid });',
            'setInterval(() => {}, 1000);',
        ].join(' ');
        const launcherScript = [
            "const { spawn } = require('node:child_process');",
            "spawn(process.execPath, ['-e', process.argv[1], process.argv[2], process.argv[3]], { detached: true, stdio: 'ignore' });",
            'setInterval(() => {}, 1000);',
        ].join(' ');

        try {
            globalThis.setTimeout = Object.assign(controlledSetTimeout, originalSetTimeout);
            globalThis.clearTimeout = controlledClearTimeout;

            const runPromise = runIsolatedGuardedCommand({
                command: process.execPath,
                args: ['-e', launcherScript, descendantScript, readyPath, readinessWriter],
                profile: 'focused',
                timeoutMs: heldDeadlineMs,
                maxRssBytes: 2 * 1024 ** 3,
                availableMemoryBytes: abundantMemoryBytes,
                sampleIntervalMs: 20,
            });
            observedRun = runPromise.then(
                (res) => {
                    runState.settled = true;
                    runState.outcome = `resolved:${JSON.stringify({ code: res.code, signal: res.signal, reason: res.reason })}`;
                    return undefined;
                },
                (error: unknown) => {
                    runState.settled = true;
                    runState.outcome = `rejected:${error instanceof Error ? error.message : String(error)}`;
                    return undefined;
                }
            );

            await waitUntil(
                () => runState.settled || (existsSync(readyPath) && timeoutCallback !== undefined),
                readinessTimeoutMs
            );

            if (!existsSync(readyPath)) {
                throw new Error(`descendant readiness marker missing (${runState.outcome || 'run still pending'})`);
            }
            if (timeoutCallback === undefined) {
                throw new Error(`deadline timer was not scheduled (${runState.outcome || 'run still pending'})`);
            }

            const parsedReady: unknown = JSON.parse(readFileSync(readyPath, 'utf8'));
            if (
                typeof parsedReady !== 'object' ||
                parsedReady === null ||
                !('pid' in parsedReady) ||
                typeof parsedReady.pid !== 'number' ||
                !Number.isSafeInteger(parsedReady.pid) ||
                parsedReady.pid <= 0
            ) {
                throw new Error(`invalid descendant readiness record: ${JSON.stringify(parsedReady)}`);
            }
            const recordedPid = parsedReady.pid;
            descendantPid = recordedPid;

            expect(isAlive(recordedPid)).toBe(true);

            restoreTimers();
            cancelHeldTimer();
            const triggerTimeout = timeoutCallback;
            timeoutCallback = undefined;
            triggerTimeout();

            const result = await runPromise;
            diagnostics.recordResult(result);

            expect(result.reason, result.output).toBe('timeout');
            expect(() => process.kill(recordedPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        } finally {
            try {
                restoreTimers();
                cancelHeldTimer();
                if (!runState.settled && timeoutCallback !== undefined) {
                    const triggerTimeout = timeoutCallback;
                    timeoutCallback = undefined;
                    triggerTimeout();
                    await observedRun;
                }
                await killAndWait(descendantPid);
                rmSync(root, { recursive: true, force: true });
            } finally {
                diagnostics.finish();
            }
        }
    }, 45_000);

    it(
        'cleans a detached child that outlives its launcher',
        async ({ onTestFailed }) => {
            const root = fixtureRoot('leak');
            const pidPath = join(root, 'pid');
            let childPid: number | undefined;
            const diagnostics = captureGuardedFailure(onTestFailed, 'detached launcher');
            try {
                const result = await runIsolatedGuardedCommand({
                    command: process.execPath,
                    args: [
                        '-e',
                        `const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); child.unref(); writeFileSync(process.argv[1], String(child.pid));`,
                        pidPath,
                    ],
                    profile: 'focused',
                    availableMemoryBytes: abundantMemoryBytes,
                });
                diagnostics.recordResult(result);
                const recordedPid = Number(readFileSync(pidPath, 'utf8'));
                childPid = recordedPid;

                expect(result.reason, result.output).toBeUndefined();
                expect(isAlive(childPid)).toBe(false);
            } finally {
                try {
                    await killAndWait(childPid);
                    rmSync(root, { recursive: true, force: true });
                } finally {
                    diagnostics.finish();
                }
            }
        },
        GUARDED_CASE_TIMEOUT_MS
    );

    for (const acknowledgement of ['ready', 'first-term'] as const) {
        it(`does not admit a partial ${acknowledgement} acknowledgement`, async () => {
            const fixture = startSignalFixture({
                root: fixtureRoot('staged-signal'),
                stagedAcknowledgement: acknowledgement,
            });
            try {
                if (acknowledgement === 'first-term') {
                    await fixture.barrier(() => existsSync(fixture.readyPath) && fixture.child() !== undefined);
                    fixture.guard.kill('SIGTERM');
                }
                await fixture.barrier(() => existsSync(join(fixture.root, 'publication-staged')));
                const pending = readdirSync(fixture.root).find(
                    (name) => name.startsWith(`${acknowledgement}.json.`) && name.endsWith('.pending')
                );
                expect(pending).toBeDefined();
                expect(readFileSync(join(fixture.root, pending!), 'utf8')).toBe('{');
                const recordPath = join(fixture.root, `${acknowledgement}.json`);
                expect(readSignalAcknowledgement(recordPath)).toBeUndefined();
                writeFileSync(join(fixture.root, 'admit-publication'), 'admit');
                await fixture.barrier(() => existsSync(recordPath) && fixture.child() !== undefined);
                const child = fixture.child()!;
                let expected: object = { pid: child.pid, tempExists: true };
                if (acknowledgement === 'ready') {
                    expected = { pid: child.pid, tmp: child.tempDirectory };
                }
                expect(readSignalAcknowledgement(recordPath)).toEqual(expected);
            } finally {
                const cleanup = await fixture.cleanup();
                expect(cleanup, cleanup.diagnostic).toMatchObject({ removedRoot: true, childExitProved: true });
            }
        });
    }

    for (const holdIdentity of [false, true]) {
        it(`retains failed-ready storage while child exit is unproved with ${holdIdentity ? 'unknown' : 'known'} identity`, async () => {
            const fixture = startSignalFixture({
                root: fixtureRoot('failed-ready-signal'),
                stagedAcknowledgement: 'ready',
                holdAbort: true,
                holdIdentity,
            });
            try {
                await fixture.barrier(
                    () =>
                        existsSync(join(fixture.root, 'publication-staged')) &&
                        (holdIdentity || fixture.child() !== undefined)
                );
                await expect(
                    fixture.barrier(() => {
                        throw new Error('controlled failed-ready admission');
                    })
                ).rejects.toThrow('controlled failed-ready admission');
                expect(readSignalAcknowledgement(fixture.readyPath)).toBeUndefined();
                expect(fixture.child() === undefined).toBe(holdIdentity);
                const child = fixture.child();
                const cleanup = await fixture.cleanup();
                expect(cleanup).toMatchObject({ removedRoot: false, childExitProved: false });
                expect(cleanup.diagnostic).toContain(`signal fixture retained at ${fixture.root}`);
                expect(existsSync(fixture.root)).toBe(true);
                expect(fixture.hasEvent('storage-released')).toBe(false);
                expect(isAlive(fixture.unrelated.pid!)).toBe(false);
                if (child !== undefined) {
                    expect(isAlive(child.pid)).toBe(true);
                    expect(existsSync(child.tempDirectory)).toBe(true);
                } else {
                    expect(fixture.messages.find((message) => message.event === 'abort-held')).toMatchObject({
                        childKnown: true,
                        tempExists: true,
                    });
                }
                fixture.send('publish-identity');
                await fixture.barrier(() => fixture.child() !== undefined);
                fixture.send('admit-abort');
                expect(await fixture.completion).toBe(143);
            } finally {
                const cleanup = await fixture.cleanup();
                expect(cleanup, cleanup.diagnostic).toMatchObject({ removedRoot: true, childExitProved: true });
            }
        });
    }

    it('cleans a resistant child through fallback when repeated-signal handling is suppressed', async () => {
        const fixture = startSignalFixture({ root: fixtureRoot('suppressed-repeat-signal') });
        try {
            await fixture.barrier(() => existsSync(fixture.readyPath) && fixture.child() !== undefined);
            const child = fixture.child()!;
            expect(fixture.guard.kill('SIGTERM')).toBe(true);
            await fixture.barrier(() => existsSync(fixture.termPath) && fixture.hasEvent('fallback-scheduled'));
            expect(readSignalAcknowledgement(fixture.termPath)).toEqual({ pid: child.pid, tempExists: true });
            fixture.send('suppress-repeat');
            await fixture.barrier(() => fixture.hasEvent('repeat-suppression-installed'));
            expect(fixture.guard.kill('SIGTERM')).toBe(true);
            await fixture.barrier(() => fixture.hasEvent('repeated-signal-suppressed'));
            expect(isAlive(child.pid)).toBe(true);
            expect(fixture.hasEvent('fallback-invoked')).toBe(false);
            expect(fixture.hasEvent('storage-release-entered')).toBe(false);
            const cleanup = await fixture.cleanup();
            expect(cleanup, cleanup.diagnostic).toMatchObject({ removedRoot: true, childExitProved: true });
            expect(fixture.messages.filter((message) => message.event === 'fallback-invoked')).toHaveLength(1);
            expect(await fixture.completion).toBe(143);
            expect(() => process.kill(child.pid, 0)).toThrow();
            expect(isAlive(fixture.unrelated.pid!)).toBe(false);
        } finally {
            if (!fixture.isClosed()) {
                fixture.send('admit-fallback');
                fixture.send('release-storage');
                await fixture.completion;
            }
            const cleanup = await fixture.cleanup();
            expect(cleanup, cleanup.diagnostic).toMatchObject({ removedRoot: true, childExitProved: true });
        }
    });

    for (const repeatedSignal of [true, false]) {
        const name = repeatedSignal
            ? 'escalates a repeated signal and waits for child cleanup'
            : 'keeps a resistant child alive until the held fallback is admitted without a repeated signal';
        it(name, async () => {
            const fixture = startSignalFixture({ root: fixtureRoot('signal') });
            try {
                await fixture.barrier(
                    () =>
                        existsSync(fixture.readyPath) &&
                        existsSync(fixture.unrelatedPath) &&
                        fixture.child() !== undefined
                );
                const child = fixture.child()!;
                expect(readSignalAcknowledgement(fixture.readyPath)).toEqual({
                    pid: child.pid,
                    tmp: child.tempDirectory,
                });
                expect(isAlive(child.pid)).toBe(true);
                expect(existsSync(child.tempDirectory)).toBe(true);
                expect(fixture.guard.kill('SIGTERM')).toBe(true);
                await fixture.barrier(() => existsSync(fixture.termPath) && fixture.hasEvent('fallback-scheduled'));
                expect(readSignalAcknowledgement(fixture.termPath)).toEqual({ pid: child.pid, tempExists: true });
                expect(fixture.messages.filter((message) => message.event === 'fallback-scheduled')).toEqual([
                    { event: 'fallback-scheduled', capturedTimers: 1 },
                ]);
                if (repeatedSignal) {
                    expect(fixture.guard.kill('SIGTERM')).toBe(true);
                } else {
                    fixture.send('inspect');
                    await fixture.barrier(() => fixture.hasEvent('inspection'));
                    expect(isAlive(child.pid)).toBe(true);
                    expect(fixture.hasEvent('storage-release-entered')).toBe(false);
                    expect(fixture.hasEvent('fallback-invoked')).toBe(false);
                    fixture.send('admit-fallback');
                }
                await fixture.barrier(() => fixture.hasEvent('storage-release-entered'));
                expect(fixture.messages.find((message) => message.event === 'storage-release-entered')).toEqual({
                    event: 'storage-release-entered',
                    pid: child.pid,
                    startedAt: child.startedAt,
                    treeStopped: true,
                    tempExists: true,
                    fallbackAdmitted: !repeatedSignal,
                });
                expect(fixture.hasEvent('fallback-invoked')).toBe(!repeatedSignal);
                expect(() => process.kill(child.pid, 0)).toThrow();
                expect(isAlive(fixture.unrelated.pid!)).toBe(true);
                expect(existsSync(child.tempDirectory)).toBe(true);
                expect(fixture.isClosed()).toBe(false);
                expect(fixture.hasEvent('storage-released')).toBe(false);
                fixture.send('release-storage');
                expect(await fixture.completion).toBe(143);
                expect(fixture.messages).toContainEqual({
                    event: 'storage-released',
                    removed: true,
                    treeStopped: true,
                    pid: child.pid,
                    startedAt: child.startedAt,
                });
                expect(fixture.hasEvent('fallback-cleared')).toBe(true);
                expect(existsSync(child.tempDirectory)).toBe(false);
                expect(() => process.kill(child.pid, 0)).toThrow();
                expect(isAlive(fixture.unrelated.pid!)).toBe(true);
            } finally {
                const cleanup = await fixture.cleanup();
                expect(cleanup, cleanup.diagnostic).toMatchObject({ removedRoot: true, childExitProved: true });
            }
        });
    }

    it('kills commands that exceed the RSS cap', async () => {
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            profile: 'focused',
            timeoutMs: 5_000,
            maxRssBytes: 1,
            availableMemoryBytes: abundantMemoryBytes,
            sampleIntervalMs: 20,
        });

        expect(result.reason).toBe('memory');
        expect(result.peakRssBytes).toBeGreaterThan(1);
    });

    it('stops after repeated host-memory sampler failures', async () => {
        let samples = 0;
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', 'setTimeout(() => {}, 5000)'],
            profile: 'focused',
            memorySampler: () => (samples++ < 3 ? abundantMemoryBytes : undefined),
            hostSampleIntervalMs: 10,
            sampleIntervalMs: 10,
            timeoutMs: 5_000,
        });

        expect(result.reason).toBe('monitor');
    });

    it('terminates the child and releases when an injected sampler throws mid-run', async () => {
        const root = fixtureRoot('sampler-throw');
        // The throw must land in the wrapped pre-timer sample(), so the gate has to be ordered
        // by the guard's own code, not by child timing: setSessionProcessIdentity publishes
        // childPid to a '<token>.state.*.json' file beside the reservation synchronously,
        // before that sample runs. The recorded pid comes from that guard-published
        // reservation state, parent-ordered by code; the guard's catch may SIGKILL the child
        // before any child-written pid file would appear.
        const reservationsRoot = join(enforcementAdmissionRoot, 'sourdaw-validation.reservations');
        let recordedChildPid = 0;
        const childIdentityPublished = () =>
            existsSync(reservationsRoot) &&
            readdirSync(reservationsRoot).some((name) => {
                if (!name.includes('.state.') || !name.endsWith('.json')) {
                    return false;
                }
                const stateMatch = /"childPid":\s*(\d+)/.exec(readFileSync(join(reservationsRoot, name), 'utf8'));
                if (!stateMatch) {
                    return false;
                }
                recordedChildPid = Number(stateMatch[1]);
                return true;
            });
        let childPid: number | undefined;
        try {
            await expect(
                runIsolatedGuardedCommand({
                    command: process.execPath,
                    args: ['-e', 'setInterval(() => {}, 1000)'],
                    profile: 'focused',
                    memorySampler: () => {
                        if (childIdentityPublished()) {
                            throw new Error('injected sampler failure');
                        }
                        return abundantMemoryBytes;
                    },
                    hostSampleIntervalMs: 10,
                    sampleIntervalMs: 10,
                    timeoutMs: 5_000,
                })
            ).rejects.toThrow('injected sampler failure');
            const recordedPid = recordedChildPid;
            expect(recordedPid).toBeGreaterThan(0);
            childPid = recordedPid;

            await waitUntil(() => !isAlive(recordedPid));
            expect(() => process.kill(recordedPid, 0)).toThrow();
            // The pre-rejection run held exactly one reservation and one state file, so an empty
            // reservations root proves the catch released the session.
            expect(readdirSync(reservationsRoot)).toEqual([]);
        } finally {
            await killAndWait(childPid);
            rmSync(root, { recursive: true, force: true });
        }
    }, 10_000);

    it('stops under reason monitor when an injected sampler throws on a sample tick', async () => {
        const root = fixtureRoot('sampler-tick-throw');
        // Mirrors the mid-run throw test, but only the first gated sampler call succeeds: every
        // later call throws on a timer tick, which must stop the run under 'monitor' instead of
        // escaping into setInterval and killing the guard host.
        const reservationsRoot = join(enforcementAdmissionRoot, 'sourdaw-validation.reservations');
        let recordedChildPid = 0;
        const childIdentityPublished = () =>
            existsSync(reservationsRoot) &&
            readdirSync(reservationsRoot).some((name) => {
                if (!name.includes('.state.') || !name.endsWith('.json')) {
                    return false;
                }
                const stateMatch = /"childPid":\s*(\d+)/.exec(readFileSync(join(reservationsRoot, name), 'utf8'));
                if (!stateMatch) {
                    return false;
                }
                recordedChildPid = Number(stateMatch[1]);
                return true;
            });
        let throwing = false;
        let childPid: number | undefined;
        try {
            const result = await runIsolatedGuardedCommand({
                command: process.execPath,
                args: ['-e', 'setInterval(() => {}, 1000)'],
                profile: 'focused',
                memorySampler: () => {
                    if (!childIdentityPublished()) {
                        return abundantMemoryBytes;
                    }
                    if (throwing) {
                        throw new Error('injected sampler tick failure');
                    }
                    throwing = true;
                    return abundantMemoryBytes;
                },
                hostSampleIntervalMs: 10,
                sampleIntervalMs: 10,
                timeoutMs: 5_000,
            });

            expect(result.reason).toBe('monitor');
            const recordedPid = recordedChildPid;
            expect(recordedPid).toBeGreaterThan(0);
            childPid = recordedPid;

            await waitUntil(() => !isAlive(recordedPid));
            expect(() => process.kill(recordedPid, 0)).toThrow();
        } finally {
            await killAndWait(childPid);
            rmSync(root, { recursive: true, force: true });
        }
    }, 10_000);

    it.each([
        ['admission recheck', 1],
        ['post-admission read', 2],
    ])('releases the admitted reservation when an injected sampler throws: %s', async (_label, throwOnSample) => {
        // The sampler runs in a fixed order before any spawn: enterResourceSession's
        // admission check, the loop recheck, then the post-loop pressure read. Counting
        // from zero, the second call lands in the wrapped recheck and the third in the
        // post-loop read; the first admission pass has already created the reservations
        // root, so both throws must leave it empty.
        const reservationsRoot = join(enforcementAdmissionRoot, 'sourdaw-validation.reservations');
        let samples = 0;
        await expect(
            runIsolatedGuardedCommand({
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                profile: 'focused',
                memorySampler: () => {
                    if (samples++ === throwOnSample) {
                        throw new Error('injected admission sampler failure');
                    }
                    return abundantMemoryBytes;
                },
            })
        ).rejects.toThrow('injected admission sampler failure');

        expect(existsSync(reservationsRoot) ? readdirSync(reservationsRoot) : []).toEqual([]);
    });

    it('keeps only the output tail', async () => {
        const result = await runIsolatedGuardedCommand({
            command: process.execPath,
            args: ['-e', "process.stderr.write('x'.repeat(100000)); process.exit(2)"],
            profile: 'focused',
            outputLimitBytes: 1_024,
            availableMemoryBytes: abundantMemoryBytes,
        });

        expect(result.code).toBe(2);
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1_024);
        expect(result.omittedBytes).toBeGreaterThan(0);
    });

    it.each([
        ['stricter', '1024', '1', '1', 1_024, '1', '1'],
        // The heap ceiling is the run's RSS budget — the focused profile's
        // 4 GiB here — not a constant below it. The RSS monitor is what makes a
        // run safe; a lower heap ceiling only aborts commands whose legitimate
        // peak sits between the two.
        ['at the budget', '8192', '8', '8', 4_096, '2', '2'],
    ])(
        'preserves or tightens caller limits: %s',
        async (_label, heap, cargo, rust, expectedHeap, expectedCargo, expectedRust) => {
            const result = await runIsolatedGuardedCommand({
                command: process.execPath,
                args: [
                    '-e',
                    'console.log(JSON.stringify({ node: process.execArgv, options: process.env.NODE_OPTIONS, cargo: process.env.CARGO_BUILD_JOBS, rust: process.env.RUST_TEST_THREADS }))',
                ],
                profile: 'focused',
                availableMemoryBytes: abundantMemoryBytes,
                env: {
                    ...process.env,
                    NODE_OPTIONS: `--max-old-space-size=${heap}`,
                    CARGO_BUILD_JOBS: cargo,
                    RUST_TEST_THREADS: rust,
                },
            });
            // The guard appends its own storage evidence after the child's one-line report.
            const reported = JSON.parse(result.output.split('\n')[0] ?? '') as {
                options: string;
                cargo: string;
                rust: string;
            };

            expect(reported.options).toContain(`--max-old-space-size=${expectedHeap}`);
            expect(reported.cargo).toBe(expectedCargo);
            expect(reported.rust).toBe(expectedRust);
        }
    );
});

describe('resource CLI', () => {
    it('parses guard options and the child command', () => {
        expect(parseCliArgs(['--profile', 'broad', '--require-target', '--show-output', '--', 'pnpm', 'test'])).toEqual(
            {
                profile: 'broad',
                explicitProfile: true,
                maxRssBytes: undefined,
                requireTarget: true,
                showOutput: true,
                command: 'pnpm',
                args: ['test'],
                recover: false,
                lintTargetReplacements: [],
                originalCwd: undefined,
            }
        );
    });

    it('parses an explicit memory estimate', () => {
        expect(parseCliArgs(['--max-rss-mib', '6144', '--', 'pnpm', 'test']).maxRssBytes).toBe(6144 * 1024 ** 2);
        expect(() => parseCliArgs(['--max-rss-mib', '511', '--', 'pnpm', 'test'])).toThrow(/at least 512/);
    });

    it('parses repeated recovery lint-target replacements only with --recover', () => {
        expect(
            parseCliArgs([
                '--recover',
                '--replace-lint-target',
                'src/old.ts=src/new.ts',
                '--replace-lint-target',
                'src/other.ts=src/moved.ts',
            ]).lintTargetReplacements
        ).toEqual([
            { oldTarget: 'src/old.ts', newTarget: 'src/new.ts' },
            { oldTarget: 'src/other.ts', newTarget: 'src/moved.ts' },
        ]);
        expect(() =>
            parseCliArgs(['--replace-lint-target', 'src/old.ts=src/new.ts', '--', 'pnpm', 'lint', 'src/old.ts'])
        ).toThrow(/requires --recover/);
        expect(() => parseCliArgs(['--recover', '--replace-lint-target'])).toThrow(/requires OLD=NEW/);
    });

    it('parses an explicit original cwd only with --recover', () => {
        expect(parseCliArgs(['--recover', '--original-cwd', '/repo/lane']).originalCwd).toBe('/repo/lane');
        expect(() => parseCliArgs(['--original-cwd', '/repo/lane', '--', 'pnpm', 'lint', 'src/x.ts'])).toThrow(
            /requires --recover/
        );
        expect(() => parseCliArgs(['--recover', '--original-cwd'])).toThrow(/requires a directory/);
    });

    it('stays available as the opt-in guard script', () => {
        const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(packageJson.scripts.guard).toBe('node scripts/resourceGuard.ts');
        expect(() => parseCliArgs(['--profile', 'focused', '--require-target', '--', 'vitest', 'run'])).not.toThrow();
    });

    it('never wraps the web build', () => {
        // Guard admission refuses on low memory, which is the resting state
        // of cloud build containers — a guarded build breaks every deploy.
        const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(packageJson.scripts.build).not.toMatch(/resourceGuard\.ts/);
    });

    it('keeps the format target separator', () => {
        const packageJson = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
            scripts: Record<string, string>;
        };
        expect(packageJson.scripts.format).toMatch(/prettier --write --$/);
    });

    it('pins validation worker limits', () => {
        expect(readFileSync(join(process.cwd(), 'vite.config.ts'), 'utf8')).toMatch(
            /maxWorkers:\s*Number\(env\.VITEST_MAX_WORKERS \?\? 2\)/
        );
        expect(readFileSync(join(process.cwd(), 'playwright.config.ts'), 'utf8')).toMatch(/workers:\s*1/);
    });

    it('requires narrow lint targets unless full lint is explicit', () => {
        expect(parseLintArgs(['src/app/bootstrap.ts'])).toEqual({
            files: ['src/app/bootstrap.ts'],
            fix: false,
            full: false,
        });
        expect(parseLintArgs(['--full'])).toEqual({ files: [], fix: false, full: true });
        expect(() => parseLintArgs([])).toThrow(/file target required/);
        expect(() => parseLintArgs(['--full', 'src'])).toThrow(/does not accept file targets/);
        expect(() => parseLintArgs(['--full', '--fix'])).toThrow(/forbidden/);
    });

    it('requires a real narrow target', () => {
        const root = fixtureRoot('target');
        const file = join(root, 'target.spec.ts');
        const directory = join(root, 'tests');
        try {
            writeFileSync(file, '');
            mkdirSync(directory);

            expect(hasExplicitTarget([file])).toBe(true);
            expect(hasExplicitTarget([directory])).toBe(true);
            expect(hasExplicitTarget(['run', '--', 'adjustmentLayerHandlers'])).toBe(true);
            expect(hasExplicitTarget(['test'])).toBe(false);
            expect(hasExplicitTarget(['check', '-p', 'daw-dsp'])).toBe(true);
            expect(hasExplicitTarget(['-p', 'daw-dsp', 'grinder::'])).toBe(true);
            expect(hasExplicitTarget(['--bail', '1'])).toBe(false);
            expect(hasExplicitTarget(['--maxWorkers', '2'])).toBe(false);
            expect(hasExplicitTarget(['src'])).toBe(false);
            expect(hasExplicitTarget(['--dir', directory])).toBe(false);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('default budgets', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it.each([
        { profile: 'broad' as const, command: 'pnpm', args: ['typecheck:test'], expected: 10240 * 1024 ** 2 },
        {
            profile: 'broad' as const,
            command: 'pnpm',
            args: ['run', 'typecheck:test'],
            expected: 10240 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['typecheck:test'], expected: 10240 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['install'], expected: 2304 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['install', '--offline', '--frozen-lockfile'],
            expected: 2304 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['add', 'foo'], expected: 3072 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:command-schema'],
            expected: 2048 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', '--', 'eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'prettier', '--check', 'scripts/resourceGuard.ts'],
            expected: 4096 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['exec'], expected: 4096 * 1024 ** 2 },
        { profile: 'focused' as const, command: 'pnpm', args: ['exec', '--filter'], expected: 4096 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', 'run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', '--', 'run', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', 'run', '--', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', '--', 'vitest', 'run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', '-w', 'vitest', 'run'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', '--silent', 'vitest', 'run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', './node_modules/.bin/vitest', 'run'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', './node_modules/.bin/eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'Vitest', 'run'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'ESLint.cmd', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', 'bench', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'vitest', 'run'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/x.spec.ts', '-t', 'name'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--reporter=line', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/x.spec.ts', '--', 'ignored'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'run', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src\\x.spec.tsx'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--bail', '1', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--coverage=false', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--watch=false', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--run=true', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--coverage.enabled=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--browser.enabled=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--typecheck.enabled=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--typecheck.only=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--sinceLastRun=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--unknown-flag=1', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--run=src/a.spec.ts', 'src/b.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--watch=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--browser=chromium', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--changed=HEAD~1', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--related=src/a.ts', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--ui=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--open=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--benchmark=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '-u', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--update', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/x.spec.ts', '-u'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--silent', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--silent=true', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--inspect', '--coverage', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--api', '--typecheck', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '-t', '--coverage', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '-p', 'unit', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['test:run', '.spec.ts'], expected: 7680 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'Acceptance.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'integration.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'helpers.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '__tests__/helpers.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', './x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', './src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', './Acceptance.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/../Acceptance.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '../src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/../helpers.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--exclude=', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--update=', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--testNamePattern=', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--inspect=', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--pass-with-no-tests', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--file-parallelism', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--hide-skipped-tests', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--allow-only', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--passWithNoTests', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'scripts/__tests__/resourceGuard.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'electron/__tests__/commands.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'C:\\repo\\src\\x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/?.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/[a].spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/{a,b}.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['test:run'], expected: 7680 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'a.spec.ts', 'b.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/modules/AiRuntime'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/**/*.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--coverage', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--coverage=true', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--related', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--changed', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '--unknown-flag', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', '-x', 'src/x.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/x.spec.ts', '-t'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/agentSystemAcceptance.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/AGENTSystemAcceptance.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/agentCampaignHarness.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/mixRecipeRenderLaw.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/exportStreamingMemory.spec.tsx'],
            expected: 7680 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:run', 'src/oxlintPluginMigration.spec.ts'],
            expected: 7680 * 1024 ** 2,
        },
        { profile: 'extended' as const, command: 'node', args: ['typecheck:test'], expected: 4 * 1024 ** 3 },
        { profile: 'focused' as const, command: 'pnpm', args: ['constructor'], expected: 4 * 1024 ** 3 },
        { profile: 'focused' as const, command: 'pnpm', args: ['lint', 'src/x.ts'], expected: 7168 * 1024 ** 2 },
        { profile: 'focused' as const, command: 'pnpm', args: ['lint:fix', 'src/x.ts'], expected: 7168 * 1024 ** 2 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['exec', 'eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--config.verify-deps-before-run=false', 'exec', 'eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--filter-prod', 'sourdaw', 'exec', 'eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--filter-prod=sourdaw', 'exec', 'eslint', 'scripts/resourceGuard.ts'],
            expected: 4608 * 1024 ** 2,
        },
        { profile: 'focused' as const, command: 'pnpm', args: ['deps:validate'], expected: 9472 * 1024 ** 2 },
        { profile: 'broad' as const, command: 'pnpm', args: ['run', 'deps:validate'], expected: 9472 * 1024 ** 2 },
        { profile: 'focused' as const, command: 'pnpm', args: ['test:e2e'], expected: 8 * 1024 ** 3 },
        { profile: 'broad' as const, command: 'pnpm', args: ['run', 'test:e2e'], expected: 8 * 1024 ** 3 },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:e2e', 'tests/e2e/exportAudioEvidence.spec.ts'],
            expected: 8 * 1024 ** 3,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['test:e2e:browser-ai-webgpu-admission'],
            expected: 5.5 * 1024 ** 3,
        },
        {
            profile: 'broad' as const,
            command: 'pnpm',
            args: ['--config.verify-deps-before-run=false', 'typecheck:test'],
            expected: 10240 * 1024 ** 2,
        },
        {
            profile: 'broad' as const,
            command: 'pnpm',
            args: ['--config.verify-deps-before-run=false', 'run', 'typecheck:test'],
            expected: 10240 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--filter', 'sourdaw', 'deps:validate'],
            expected: 9472 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--filter=sourdaw', 'deps:validate'],
            expected: 9472 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['-C', 'packages/app', 'test:e2e'],
            expected: 8 * 1024 ** 3,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['--dir', 'packages/app', 'test:e2e'],
            expected: 8 * 1024 ** 3,
        },
        {
            profile: 'broad' as const,
            command: 'pnpm',
            args: ['--silent', 'run', 'typecheck:test'],
            expected: 10240 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'pnpm',
            args: ['cargo:test', '--package', 'daw-dsp', 'some_filter'],
            expected: 5632 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: '/opt/homebrew/bin/pnpm',
            args: ['test:e2e'],
            expected: 8 * 1024 ** 3,
        },
        {
            profile: 'focused' as const,
            command: '/usr/local/bin/pnpm',
            args: ['--config.verify-deps-before-run=false', 'run', 'typecheck:test'],
            expected: 10240 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.cmd',
            args: ['--filter', 'sourdaw', 'cargo:test', '--package', 'daw-dsp'],
            expected: 5632 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: '/tmp/not-pnpm',
            args: ['test:e2e'],
            expected: 4 * 1024 ** 3,
        },
        {
            profile: 'focused' as const,
            command: './pnpm',
            args: ['test:e2e'],
            expected: 4 * 1024 ** 3,
        },
        {
            profile: 'focused' as const,
            command: '/opt/homebrew/bin/pnpm',
            args: ['install', '--offline', '--frozen-lockfile'],
            expected: 2304 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: '/opt/homebrew/bin/pnpm',
            args: ['test:run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
        {
            profile: 'focused' as const,
            command: '/opt/homebrew/bin/pnpm',
            args: ['exec', 'vitest', 'run', 'src/x.spec.ts'],
            expected: 3072 * 1024 ** 2,
        },
    ])('resolves $profile/$command/$args to $expected bytes', ({ profile, command, args, expected }) => {
        expect(resolveDefaultMaxRssBytes({ profile, command, args })).toBe(expected);
    });

    it('wires the resolved default budget through runGuardedCommand', async () => {
        const root = fixtureRoot('default-budget');
        try {
            // A real pnpm cold start costs over a second on a loaded CI runner; this shim
            // stands in for the binary so the test observes the resolver's budget wiring,
            // not pnpm's startup time.
            writeFileSync(join(root, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            const shimEnv = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}` };

            const typecheckResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['typecheck:test'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(typecheckResult.code).toBe(0);
            expect(typecheckResult.maxRssBytes).toBe(10240 * 1024 ** 2);

            const prefixedResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['--config.verify-deps-before-run=false', 'typecheck:test'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(prefixedResult.code).toBe(0);
            expect(prefixedResult.maxRssBytes).toBe(10240 * 1024 ** 2);

            const e2eResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['test:e2e', 'tests/e2e/exportAudioEvidence.spec.ts'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(e2eResult.code).toBe(0);
            expect(e2eResult.maxRssBytes).toBe(8 * 1024 ** 3);

            const execResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['exec', 'eslint', 'scripts/resourceGuard.ts'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(execResult.code).toBe(0);
            expect(execResult.maxRssBytes).toBe(4608 * 1024 ** 2);

            const otherResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['other'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(otherResult.code).toBe(0);
            expect(otherResult.maxRssBytes).toBe(4 * 1024 ** 3);

            const explicitResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['typecheck:test'],
                profile: 'focused',
                cwd: root,
                maxRssBytes: 5 * 1024 ** 3,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(explicitResult.code).toBe(0);
            expect(explicitResult.maxRssBytes).toBe(5 * 1024 ** 3);

            const explicitExecResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['exec', 'eslint', 'scripts/resourceGuard.ts'],
                profile: 'focused',
                cwd: root,
                maxRssBytes: 2048 * 1024 ** 2,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(explicitExecResult.code).toBe(0);
            expect(explicitExecResult.maxRssBytes).toBe(2048 * 1024 ** 2);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('wires measured low and focused Vitest budgets through runGuardedCommand', async () => {
        const root = fixtureRoot('low-and-vitest-budget');
        try {
            writeFileSync(join(root, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            const shimEnv = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}` };

            const installResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['install', '--offline', '--frozen-lockfile'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(installResult.code).toBe(0);
            expect(installResult.maxRssBytes).toBe(2304 * 1024 ** 2);

            const focusedSpecResult = await runIsolatedGuardedCommand({
                command: 'pnpm',
                args: ['test:run', 'src/x.spec.ts'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                availableMemoryBytes: abundantMemoryBytes,
            });
            expect(focusedSpecResult.code).toBe(0);
            expect(focusedSpecResult.maxRssBytes).toBe(3072 * 1024 ** 2);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('preserves and reserves measured script budgets for absolute pnpm launchers only', async () => {
        const root = fixtureRoot('absolute-pnpm-budget');
        try {
            const pnpmShim = join(root, 'pnpm');
            const notPnpmShim = join(root, 'not-pnpm');
            writeFileSync(pnpmShim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            writeFileSync(notPnpmShim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

            const observeReservation = (admissionRoot: string) => {
                let memorySamples = 0;
                let reservedRssBytes: number | undefined;
                const memorySampler = () => {
                    memorySamples += 1;
                    if (memorySamples === 2) {
                        const reservationsRoot = join(admissionRoot, 'sourdaw-validation.reservations');
                        const reservation = readdirSync(reservationsRoot).find((name) => name.endsWith('.json'));
                        if (reservation !== undefined) {
                            const owner: unknown = JSON.parse(
                                readFileSync(join(reservationsRoot, reservation), 'utf8')
                            );
                            if (
                                typeof owner === 'object' &&
                                owner !== null &&
                                'reservedRssBytes' in owner &&
                                typeof owner.reservedRssBytes === 'number'
                            ) {
                                reservedRssBytes = owner.reservedRssBytes;
                            }
                        }
                    }
                    return abundantMemoryBytes;
                };
                return { memorySampler, getReservedRssBytes: () => reservedRssBytes };
            };

            const pnpmAdmissionRoot = join(root, 'pnpm-admission');
            mkdirSync(pnpmAdmissionRoot, { recursive: true });
            const pnpmObservation = observeReservation(pnpmAdmissionRoot);
            const pnpmResult = await runGuardedCommand({
                command: pnpmShim,
                args: ['typecheck'],
                profile: 'focused',
                cwd: root,
                admissionRoot: pnpmAdmissionRoot,
                storageRoot: join(pnpmAdmissionRoot, 'storage'),
                memorySampler: pnpmObservation.memorySampler,
            });
            expect(pnpmResult.code).toBe(0);
            expect(pnpmResult.maxRssBytes).toBe(4864 * 1024 ** 2);
            expect(pnpmObservation.getReservedRssBytes()).toBe(4864 * 1024 ** 2);

            const notPnpmAdmissionRoot = join(root, 'not-pnpm-admission');
            mkdirSync(notPnpmAdmissionRoot, { recursive: true });
            const notPnpmObservation = observeReservation(notPnpmAdmissionRoot);
            const notPnpmResult = await runGuardedCommand({
                command: notPnpmShim,
                args: ['typecheck'],
                profile: 'focused',
                cwd: root,
                admissionRoot: notPnpmAdmissionRoot,
                storageRoot: join(notPnpmAdmissionRoot, 'storage'),
                memorySampler: notPnpmObservation.memorySampler,
            });
            expect(notPnpmResult.code).toBe(0);
            expect(notPnpmResult.maxRssBytes).toBe(4 * 1024 ** 3);
            expect(notPnpmObservation.getReservedRssBytes()).toBe(4 * 1024 ** 3);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('resolves Vitest budget directly with and without subcommand handling', () => {
        expect(resolveVitestBudgetBytes(['src/x.spec.ts'])).toBe(3072 * 1024 ** 2);
        expect(resolveVitestBudgetBytes(['run', 'src/x.spec.ts'], { allowSubcommand: true })).toBe(3072 * 1024 ** 2);
        expect(resolveVitestBudgetBytes(['watch', 'src/x.spec.ts'], { allowSubcommand: true })).toBe(7680 * 1024 ** 2);
    });
    it('reserves the resolved exec budget during memory admission', async () => {
        const root = fixtureRoot('exec-budget-reservation');
        try {
            writeFileSync(join(root, 'pnpm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
            const shimEnv = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH ?? ''}` };
            let memorySamples = 0;
            let reservedRssBytes: number | undefined;

            const result = await runGuardedCommand({
                command: 'pnpm',
                args: ['exec', 'eslint', 'scripts/resourceGuard.ts'],
                profile: 'focused',
                cwd: root,
                env: shimEnv,
                admissionRoot: root,
                storageRoot: join(root, 'storage'),
                memorySampler: () => {
                    memorySamples += 1;
                    if (memorySamples === 2) {
                        const reservationsRoot = join(root, 'sourdaw-validation.reservations');
                        const reservation = readdirSync(reservationsRoot).find((name) => name.endsWith('.json'));
                        if (reservation !== undefined) {
                            const owner = JSON.parse(readFileSync(join(reservationsRoot, reservation), 'utf8')) as {
                                reservedRssBytes?: number;
                            };
                            reservedRssBytes = owner.reservedRssBytes;
                        }
                    }
                    return abundantMemoryBytes;
                },
            });

            expect(result.code).toBe(0);
            expect(result.maxRssBytes).toBe(4608 * 1024 ** 2);
            expect(reservedRssBytes).toBe(4608 * 1024 ** 2);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('pnpmScriptName', () => {
    it.each([
        { command: 'pnpm', args: ['typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['run', 'typecheck:test'], expected: 'typecheck:test' },
        {
            command: 'pnpm',
            args: ['--config.verify-deps-before-run=false', 'typecheck:test'],
            expected: 'typecheck:test',
        },
        {
            command: 'pnpm',
            args: ['--config.verify-deps-before-run=false', 'run', 'typecheck:test'],
            expected: 'typecheck:test',
        },
        { command: 'pnpm', args: ['--filter', 'sourdaw', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['-F', 'sourdaw', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['--filter=sourdaw', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['-C', '/tmp', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['--dir', '/tmp', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['--dir=/tmp', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['--silent', 'typecheck:test'], expected: 'typecheck:test' },
        { command: 'pnpm', args: ['-s', 'typecheck:test'], expected: 'typecheck:test' },
        {
            command: 'pnpm',
            args: ['--config.foo=bar', '--dir', '/tmp', '--silent', 'run', 'typecheck:test'],
            expected: 'typecheck:test',
        },
        { command: 'pnpm', args: ['--filter-prod', 'sourdaw', 'exec', 'eslint'], expected: 'exec' },
        { command: 'pnpm', args: ['--filter-prod=sourdaw', 'exec', 'eslint'], expected: 'exec' },
        { command: 'pnpm', args: ['--silent'], expected: undefined },
        { command: 'pnpm', args: ['--filter', 'sourdaw'], expected: undefined },
        { command: 'pnpm', args: ['--'], expected: undefined },
        { command: 'node', args: ['--config.foo=bar', 'typecheck:test'], expected: undefined },
        // POSIX absolute launchers
        { command: '/opt/homebrew/bin/pnpm', args: ['test:e2e'], expected: 'test:e2e' },
        { command: '/usr/local/bin/pnpm', args: ['run', 'typecheck:test'], expected: 'typecheck:test' },
        {
            command: '/usr/local/bin/pnpm',
            args: ['--config.verify-deps-before-run=false', 'run', 'typecheck:test'],
            expected: 'typecheck:test',
        },
        { command: '/opt/homebrew/bin/pnpm', args: ['--filter', 'sourdaw', 'test:e2e'], expected: 'test:e2e' },
        {
            command: '/Volumes/Development/sourdaw/node_modules/.bin/pnpm',
            args: ['-F', 'sourdaw', '--silent', 'cargo:test'],
            expected: 'cargo:test',
        },
        { command: '/opt/homebrew/bin/pnpm', args: ['--dir', '/tmp', 'exec', 'eslint'], expected: 'exec' },
        { command: '/opt/homebrew/bin/pnpm', args: ['--filter-prod=sourdaw', 'lint'], expected: 'lint' },
        { command: '/opt/homebrew/bin/pnpm', args: ['--silent'], expected: undefined },
        { command: '/opt/homebrew/bin/pnpm', args: ['--'], expected: undefined },
        // Windows absolute launchers
        { command: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\pnpm.cmd', args: ['test:e2e'], expected: 'test:e2e' },
        {
            command: 'C:\\Program Files\\nodejs\\PNPM.CMD',
            args: ['--config.verify-deps-before-run=false', 'run', 'typecheck:test'],
            expected: 'typecheck:test',
        },
        { command: 'C:/tools/pnpm.exe', args: ['--filter', 'sourdaw', 'cargo:test'], expected: 'cargo:test' },
        {
            command: 'C:\\Users\\dev\\AppData\\Local\\pnpm\\pnpm',
            args: ['run', 'deps:validate'],
            expected: 'deps:validate',
        },
        { command: '\\\\server\\share\\tools\\pnpm.exe', args: ['test:e2e'], expected: 'test:e2e' },
        { command: '\\\\server\\share\\pnpm.cmd', args: ['lint'], expected: 'lint' },
        // Negative controls
        { command: './pnpm', args: ['test:e2e'], expected: undefined },
        { command: '../bin/pnpm', args: ['test:e2e'], expected: undefined },
        { command: 'bin/pnpm', args: ['test:e2e'], expected: undefined },
        { command: 'node_modules/.bin/pnpm', args: ['test:e2e'], expected: undefined },
        { command: 'C:pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: 'pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: 'pnpm.exe', args: ['test:e2e'], expected: undefined },
        { command: '/opt/homebrew/bin/pnpm/', args: ['test:e2e'], expected: undefined },
        { command: 'C:\\tools\\pnpm.cmd\\', args: ['test:e2e'], expected: undefined },
        { command: '\\\\server\\share', args: ['test:e2e'], expected: undefined },
        { command: '\\\\server\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '/tmp/not-pnpm', args: ['test:e2e'], expected: undefined },
        { command: '/tmp/my-pnpm', args: ['test:e2e'], expected: undefined },
        { command: '/tmp/pnpm-wrapper', args: ['test:e2e'], expected: undefined },
        { command: '/tmp/pnpm.cjs', args: ['test:e2e'], expected: undefined },
        { command: '/tmp/pnpm.sh', args: ['test:e2e'], expected: undefined },
        { command: '/opt/homebrew/bin/PNPM', args: ['test:e2e'], expected: undefined },
        { command: 'C:\\tools\\pnpm.sh', args: ['test:e2e'], expected: undefined },
        { command: 'C:\\tools\\pnpm.bat', args: ['test:e2e'], expected: undefined },
        { command: 'C:\\tools\\pnpm.cjs', args: ['test:e2e'], expected: undefined },
        // Windows forward-slash UNC and extended-length paths
        { command: '//server/share/pnpm.cmd', args: ['test:e2e'], expected: 'test:e2e' },
        { command: '//server/share/pnpm.exe', args: ['lint'], expected: 'lint' },
        { command: '//server/share/pnpm', args: ['deps:validate'], expected: 'deps:validate' },
        { command: '//?/C:/tools/pnpm.exe', args: ['test:e2e'], expected: 'test:e2e' },
        { command: '\\\\?\\C:\\tools\\pnpm.exe', args: ['test:e2e'], expected: 'test:e2e' },
        { command: '\\\\?\\UNC\\server\\share\\pnpm.cmd', args: ['lint'], expected: 'lint' },
        { command: '//?/UNC/server/share/pnpm.exe', args: ['cargo:test'], expected: 'cargo:test' },
        // Windows device, malformed UNC, and traversal negative controls
        { command: '\\\\.\\pipe\\pnpm', args: ['test:e2e'], expected: undefined },
        { command: '\\\\.\\pipe\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '//./pipe/pnpm', args: ['test:e2e'], expected: undefined },
        { command: '\\\\?\\pipe\\pnpm.exe', args: ['test:e2e'], expected: undefined },
        { command: '//?/pipe/pnpm', args: ['test:e2e'], expected: undefined },
        { command: '\\\\.\\C:\\tools\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '//./C:/tools/pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\\\?\\UNC\\server\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '//?/UNC/server/pnpm', args: ['test:e2e'], expected: undefined },
        { command: '\\\\?\\UNC\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\\\..\\share\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\\\.\\..\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\\\server\\..\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\\\server\\.\\pnpm.cmd', args: ['test:e2e'], expected: undefined },
        { command: '\\/server/share/pnpm.cmd', args: ['test:e2e'], expected: undefined },
    ])('resolves script name for $command with $args to $expected', ({ command, args, expected }) => {
        expect(pnpmScriptName(command, args)).toBe(expected);
    });
});

/**
 * Issue #4118: a lane whose node_modules symlinks into another checkout rewrites that checkout's
 * install metadata on every pnpm run, and the next pnpm run in the real owner aborts every
 * trusted delivery script with ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY. The guard is the
 * shared entry every local verification flows through, so the preflight runs there, before
 * anything it wraps can write through the link.
 */
describe('pnpm modules preflight', () => {
    function okResult(): GuardedCommandResult {
        return {
            code: 0,
            signal: null,
            output: '',
            omittedBytes: 0,
            peakRssBytes: 1024 ** 2,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 10,
        };
    }

    it("refuses before any command runs when the checkout holds another project's install", async () => {
        const errors: string[] = [];
        let commandRan = false;
        let laneProbed = false;

        const code = await runGuardCli(['--', 'pnpm', 'test:run', 'x.spec.ts'], {
            detectLane: () => {
                laneProbed = true;
                return undefined;
            },
            runCommand: async () => {
                commandRan = true;
                return okResult();
            },
            assertModulesPreflight: () => {
                throw new Error('refusing: foreign pnpm install record');
            },
            error: (message) => errors.push(message),
        });

        expect(code).toBe(1);
        expect(errors).toEqual(['refusing: foreign pnpm install record']);
        expect(commandRan).toBe(false);
        expect(laneProbed).toBe(false);
    });

    it('preflights the recorded cwd before a --recover re-execution', async () => {
        const repoRoot = fixtureRoot('recover-preflight');
        const laneName = 'agent-recover-preflight';
        const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
        const originalCwd = join(worktreePath, 'src', 'nested');
        mkdirSync(originalCwd, { recursive: true });
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/recover-preflight',
            headSha: '1212121212121212121212121212121212121212',
            worktreePath,
        };
        writeGuardFailureReceipt(repoRoot, {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha: lane.headSha,
            failedAt: '2026-09-20T12:00:00.000Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['lint', 'src/x.ts'],
            cwd: realpathSync(originalCwd),
            profile: 'focused',
            peakRssBytes: 5 * 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 100,
        });
        const errors: string[] = [];

        try {
            const code = await runGuardCli(['--recover'], {
                cwd: worktreePath,
                detectLane: () => lane,
                assertModulesPreflight: (cwd) => {
                    expect(cwd).toBe(realpathSync(originalCwd));
                    throw new Error('refusing: foreign pnpm install record');
                },
                error: (message) => errors.push(message),
            });

            expect(code).toBe(1);
            expect(errors).toEqual(['refusing: foreign pnpm install record']);
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('wires the real preflight by default and stands down outside a git checkout', async () => {
        const root = fixtureRoot('preflight-default');
        try {
            let commandRan = false;
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'x.spec.ts'], {
                cwd: root,
                detectLane: () => undefined,
                runCommand: async () => {
                    commandRan = true;
                    return okResult();
                },
            });
            expect(code).toBe(0);
            expect(commandRan).toBe(true);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe('guard failure stop enforcement', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    function fakeResult(overrides: Partial<GuardedCommandResult> = {}): GuardedCommandResult {
        return {
            code: 0,
            signal: null,
            output: '',
            omittedBytes: 0,
            peakRssBytes: 1024 ** 2,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 100,
            ...overrides,
        };
    }

    it('parses --recover flag in parseCliArgs', () => {
        expect(parseCliArgs(['--recover'])).toEqual({
            profile: 'focused',
            explicitProfile: false,
            maxRssBytes: undefined,
            requireTarget: false,
            showOutput: false,
            command: '',
            args: [],
            recover: true,
            lintTargetReplacements: [],
            originalCwd: undefined,
        });

        expect(parseCliArgs(['--recover', '--max-rss-mib', '2048', '--show-output'])).toEqual({
            profile: 'focused',
            explicitProfile: false,
            maxRssBytes: 2048 * 1024 ** 2,
            requireTarget: false,
            showOutput: true,
            command: '',
            args: [],
            recover: true,
            lintTargetReplacements: [],
            originalCwd: undefined,
        });

        expect(parseCliArgs(['--profile', 'broad', '--recover'])).toEqual({
            profile: 'broad',
            explicitProfile: true,
            maxRssBytes: undefined,
            requireTarget: false,
            showOutput: false,
            command: '',
            args: [],
            recover: true,
            lintTargetReplacements: [],
            originalCwd: undefined,
        });
    });

    it('detects author lane from inside worktree and returns undefined outside', () => {
        const repoRoot = realpathSync(fixtureRoot('detect-repo'));
        const worktreeDir = join(repoRoot, '.agents', 'worktrees', 'agent-42-feature');
        mkdirSync(worktreeDir, { recursive: true });
        mkdirSync(join(repoRoot, '.git'), { recursive: true });

        try {
            const mockCapture = (_command: string, args: string[]): string => {
                if (args.includes('--git-common-dir')) {
                    return join(repoRoot, '.git');
                }
                if (args.includes('--show-toplevel')) {
                    return worktreeDir;
                }
                if (args.includes('--abbrev-ref')) {
                    return 'agent/42/feature';
                }
                if (args.includes('HEAD')) {
                    return '1111111111111111111111111111111111111111';
                }
                return '';
            };

            const detected = detectAuthorLane(worktreeDir, mockCapture);
            expect(detected).toEqual({
                primaryRoot: repoRoot,
                laneName: 'agent-42-feature',
                branch: 'agent/42/feature',
                headSha: '1111111111111111111111111111111111111111',
                worktreePath: worktreeDir,
            });

            // Outside worktree: inside repoRoot itself
            const outside = detectAuthorLane(repoRoot, mockCapture);
            expect(outside).toBeUndefined();
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('writes, reads, and clears guard failure receipts', () => {
        const repoRoot = fixtureRoot('receipts');
        const laneName = 'agent-99-fix';
        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: 'agent/99/fix',
            headSha: '2222222222222222222222222222222222222222',
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            profile: 'focused',
            peakRssBytes: 5 * 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 500,
        };

        try {
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
            expect(clearGuardFailureReceipt(repoRoot, laneName)).toBe(false);

            writeGuardFailureReceipt(repoRoot, receipt);
            expect(existsSync(guardFailureReceiptPath(repoRoot, laneName))).toBe(true);

            const read = readGuardFailureReceipt(repoRoot, laneName);
            expect(read).toEqual(receipt);

            expect(clearGuardFailureReceipt(repoRoot, laneName)).toBe(true);
            expect(existsSync(guardFailureReceiptPath(repoRoot, laneName))).toBe(false);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('verifies writeGuardFailureReceipt performs an atomic write using candidate renaming', () => {
        const repoRoot = fixtureRoot('receipts-atomic');
        const laneName = 'agent-99-atomic';
        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: 'agent/99/atomic',
            headSha: '2222222222222222222222222222222222222222',
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            profile: 'focused',
            peakRssBytes: 5 * 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 500,
        };

        const targetPath = guardFailureReceiptPath(repoRoot, laneName);
        const writtenPaths: string[] = [];
        const renameCalls: Array<{
            source: string;
            target: string;
            candidateExistedBeforeRename: boolean;
            candidateContentBeforeRename: string;
            targetExistedBeforeRename: boolean;
        }> = [];

        try {
            const ports: WriteGuardFailureReceiptPorts = {
                writeFileSync: (path, data, options) => {
                    writtenPaths.push(String(path));
                    writeFileSync(path, data, options);
                },
                renameSync: (source, target) => {
                    const sourcePath = String(source);
                    const targetPathStr = String(target);
                    const candidateExistedBeforeRename = existsSync(source);
                    let candidateContentBeforeRename = '';
                    if (candidateExistedBeforeRename) {
                        candidateContentBeforeRename = readFileSync(source, 'utf8');
                    }
                    const targetExistedBeforeRename = existsSync(target);
                    renameCalls.push({
                        source: sourcePath,
                        target: targetPathStr,
                        candidateExistedBeforeRename,
                        candidateContentBeforeRename,
                        targetExistedBeforeRename,
                    });
                    renameSync(source, target);
                },
            };

            writeGuardFailureReceipt(repoRoot, receipt, ports);

            expect(writtenPaths).toHaveLength(1);
            expect(renameCalls).toHaveLength(1);
            const renameCall = renameCalls[0];
            expect(renameCall).toBeDefined();
            if (renameCall === undefined) {
                throw new Error('expected renameCall to be defined');
            }
            expect(writtenPaths[0]).toBe(renameCall.source);
            expect(writtenPaths[0]).not.toBe(targetPath);
            expect(renameCall.target).toBe(targetPath);
            expect(renameCall.source).toMatch(
                new RegExp(`^${targetPath.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.candidate-[0-9a-f-]+$`)
            );
            expect(renameCall.candidateExistedBeforeRename).toBe(true);
            expect(renameCall.targetExistedBeforeRename).toBe(false);
            expect(JSON.parse(renameCall.candidateContentBeforeRename)).toEqual(receipt);
            expect(existsSync(renameCall.source)).toBe(false);
            expect(existsSync(targetPath)).toBe(true);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toEqual(receipt);
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('writes guard-failure receipt on memory/timeout/monitor/leak/pressure failure in an author lane', async () => {
        const repoRoot = fixtureRoot('lane-fail');
        const laneName = 'agent-101-work';
        const headSha = '3333333333333333333333333333333333333333';
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/101/work',
            headSha,
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(lane.worktreePath, { recursive: true });

        const logs: string[] = [];
        const errors: string[] = [];

        try {
            for (const reason of ['memory', 'timeout', 'monitor', 'leak', 'pressure'] as const) {
                const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () =>
                        fakeResult({
                            code: 1,
                            reason,
                            peakRssBytes: 6 * 1024 ** 3,
                            maxRssBytes: 4 * 1024 ** 3,
                            durationMs: 300,
                        }),
                    log: (msg) => logs.push(msg),
                    error: (msg) => errors.push(msg),
                });

                expect(code).toBe(1);
                const receipt = readGuardFailureReceipt(repoRoot, laneName);
                expect(receipt).toBeDefined();
                expect(receipt?.reason).toBe(reason);
                expect(receipt?.headSha).toBe(headSha);
                expect(receipt?.command).toBe('pnpm');
                expect(receipt?.args).toEqual(['test:run', 'test.spec.ts']);
                expect(receipt?.cwd).toBe(realpathSync(lane.worktreePath));
                expect(errors).toContain(
                    `guard: recorded guard-failure receipt in ${GUARD_FAILURES_DIR}/${laneName}.json; lane is stopped`
                );
                clearGuardFailureReceipt(repoRoot, laneName);
            }
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('refuses a pressure result raised before the command started without stopping the lane', async () => {
        const repoRoot = fixtureRoot('lane-admission-pressure');
        const laneName = 'agent-103-admission';
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/103/admission',
            headSha: '5555555555555555555555555555555555555555',
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(lane.worktreePath, { recursive: true });
        const errors: string[] = [];

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () =>
                    fakeResult({ code: null, reason: 'pressure', refusedBeforeStart: true, durationMs: 0 }),
                log: () => undefined,
                error: (msg) => errors.push(msg),
            });

            expect(code).toBe(1);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
            expect(errors.join('\n')).not.toContain('lane is stopped');
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('marks pre-spawn memory pressure as refusedBeforeStart, releases its reservation, and skips lane receipt', async () => {
        const repoRoot = fixtureRoot('pre-spawn-memory-pressure');
        const admissionRoot = join(repoRoot, 'admission');
        const storageRoot = join(repoRoot, 'storage');
        const laneName = 'agent-104-mem-pressure';
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/104/mem-pressure',
            headSha: '6666666666666666666666666666666666666666',
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(admissionRoot, { recursive: true });
        mkdirSync(storageRoot, { recursive: true });
        mkdirSync(lane.worktreePath, { recursive: true });

        try {
            let directSamples = 0;
            const directResult = await runGuardedCommand({
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                profile: 'focused',
                maxRssBytes: 3072 * 1024 ** 2,
                memoryReserveBytes: 2048 * 1024 ** 2,
                admissionRoot,
                storageRoot,
                memorySampler: () => (directSamples++ === 2 ? 4096 * 1024 ** 2 : abundantMemoryBytes),
            });
            expect(directResult.reason).toBe('pressure');
            expect(directResult.refusedBeforeStart).toBe(true);
            expect(readdirSync(join(admissionRoot, 'sourdaw-validation.reservations'))).toEqual([]);

            let cliSamples = 0;
            const errors: string[] = [];
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'src/test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                assertModulesPreflight: () => undefined,
                runCommand: (commandInput) =>
                    runGuardedCommand({
                        ...commandInput,
                        admissionRoot,
                        storageRoot,
                        memoryReserveBytes: 2048 * 1024 ** 2,
                        memorySampler: () => (cliSamples++ === 2 ? 4096 * 1024 ** 2 : abundantMemoryBytes),
                    }),
                log: () => undefined,
                error: (msg) => errors.push(msg),
            });
            expect(code).toBe(1);
            expect(readdirSync(join(admissionRoot, 'sourdaw-validation.reservations'))).toEqual([]);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
            expect(errors.join('\n')).not.toContain('lane is stopped');
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('omits refusedBeforeStart and writes a lane receipt when pre-spawn memory sampling returns undefined', async () => {
        const repoRoot = fixtureRoot('pre-spawn-memory-undefined');
        const admissionRoot = join(repoRoot, 'admission');
        const storageRoot = join(repoRoot, 'storage');
        const laneName = 'agent-105-mem-undefined';
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/105/mem-undefined',
            headSha: '7777777777777777777777777777777777777777',
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(admissionRoot, { recursive: true });
        mkdirSync(storageRoot, { recursive: true });
        mkdirSync(lane.worktreePath, { recursive: true });

        try {
            let directSamples = 0;
            const directResult = await runGuardedCommand({
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
                profile: 'focused',
                maxRssBytes: 3072 * 1024 ** 2,
                memoryReserveBytes: 2048 * 1024 ** 2,
                admissionRoot,
                storageRoot,
                memorySampler: () => (directSamples++ === 2 ? undefined : abundantMemoryBytes),
            });
            expect(directResult.reason).toBe('pressure');
            expect(directResult.refusedBeforeStart).toBeUndefined();
            expect(readdirSync(join(admissionRoot, 'sourdaw-validation.reservations'))).toEqual([]);

            let cliSamples = 0;
            const errors: string[] = [];
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'src/test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                assertModulesPreflight: () => undefined,
                runCommand: (commandInput) =>
                    runGuardedCommand({
                        ...commandInput,
                        admissionRoot,
                        storageRoot,
                        memoryReserveBytes: 2048 * 1024 ** 2,
                        memorySampler: () => (cliSamples++ === 2 ? undefined : abundantMemoryBytes),
                    }),
                log: () => undefined,
                error: (msg) => errors.push(msg),
            });
            expect(code).toBe(1);
            expect(readdirSync(join(admissionRoot, 'sourdaw-validation.reservations'))).toEqual([]);
            const receipt = readGuardFailureReceipt(repoRoot, laneName);
            expect(receipt?.reason).toBe('pressure');
            expect(errors.join('\n')).toContain('lane is stopped');
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('refuses verification when active receipt matches current headSha', async () => {
        const repoRoot = fixtureRoot('lane-refuse');
        const laneName = 'agent-102-stopped';
        const headSha = '4444444444444444444444444444444444444444';
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/102/stopped',
            headSha,
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(lane.worktreePath, { recursive: true });

        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha,
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            cwd: realpathSync(lane.worktreePath),
            profile: 'focused',
            peakRssBytes: 5 * 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 500,
        };
        writeGuardFailureReceipt(repoRoot, receipt);

        let commandRan = false;
        const errors: string[] = [];

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => {
                    commandRan = true;
                    return fakeResult();
                },
                error: (msg) => errors.push(msg),
            });

            expect(code).toBe(1);
            expect(commandRan).toBe(false);
            expect(errors[0]).toMatch(
                /guard: refusing verification: active guard-failure receipt exists for lane agent-102-stopped/
            );
            expect(errors[0]).toMatch(/A timeout, RSS kill, or memory-monitor failure is a stop/);
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('admits verification and clears receipt when headSha changes and verification succeeds', async () => {
        const repoRoot = fixtureRoot('lane-admit');
        const laneName = 'agent-103-advance';
        const oldHeadSha = '5555555555555555555555555555555555555555';
        const newHeadSha = '6666666666666666666666666666666666666666';

        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/103/advance',
            headSha: newHeadSha,
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        mkdirSync(lane.worktreePath, { recursive: true });

        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha: oldHeadSha,
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'timeout',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            cwd: realpathSync(lane.worktreePath),
            profile: 'focused',
            peakRssBytes: 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 600_000,
        };
        writeGuardFailureReceipt(repoRoot, receipt);

        let commandRan = false;
        const logs: string[] = [];

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => {
                    commandRan = true;
                    return fakeResult({ code: 0 });
                },
                log: (msg) => logs.push(msg),
            });

            expect(code).toBe(0);
            expect(commandRan).toBe(true);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
            expect(logs).toContain(
                `guard: failure resolved by committed change ${newHeadSha.slice(0, 9)}; receipt cleared`
            );
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    function staleReceiptLane(
        label: string,
        args: string[]
    ): {
        repoRoot: string;
        lane: DetectedLane;
        laneName: string;
        receipt: GuardFailureReceipt;
    } {
        const repoRoot = fixtureRoot(label);
        const laneName = `agent-${label}`;
        const oldHeadSha = '5555555555555555555555555555555555555555';
        const newHeadSha = '6666666666666666666666666666666666666666';
        const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
        mkdirSync(worktreePath, { recursive: true });
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: `agent/${label}`,
            headSha: newHeadSha,
            worktreePath,
        };
        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha: oldHeadSha,
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'timeout',
            command: 'pnpm',
            args,
            cwd: realpathSync(worktreePath),
            profile: 'focused',
            peakRssBytes: 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 600_000,
        };
        writeGuardFailureReceipt(repoRoot, receipt);
        return { repoRoot, lane, laneName, receipt };
    }

    it('reports failure when the resolved receipt cannot be cleared during verification', async () => {
        const { repoRoot, lane, laneName, receipt } = staleReceiptLane('clear-error', ['test:run', 'test.spec.ts']);
        const errors: string[] = [];
        const failingRm: typeof rmSync = () => {
            throw Object.assign(new Error('EACCES: permission denied, unlink'), { code: 'EACCES' });
        };
        const failingLink: typeof linkSync = () => {
            throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
        };

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => fakeResult({ code: 0 }),
                clearReceiptPorts: { rmSync: failingRm, linkSync: failingLink },
                error: (message) => errors.push(message),
            });

            expect(code).toBe(1);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();

            const claimEntries = readdirSync(join(repoRoot, GUARD_FAILURES_DIR)).filter((name) =>
                name.startsWith(`${laneName}.json.claim-`)
            );
            expect(claimEntries).toHaveLength(1);
            const claimName = claimEntries[0];
            if (claimName === undefined) {
                throw new Error(`restore left no claim file for lane ${laneName}`);
            }
            const claimPath = join(repoRoot, GUARD_FAILURES_DIR, claimName);
            expect(readFileSync(claimPath, 'utf8')).toBe(`${JSON.stringify(receipt, null, 2)}\n`);

            const errorLine = errors.find((message) =>
                message.includes('guard: failed to clear the guard-failure receipt')
            );
            expect(errorLine).toBeDefined();
            expect(errorLine).toContain(laneName);
            expect(errorLine).toContain(claimPath);
            expect(errorLine).toContain('EACCES');
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('reports failure and preserves a newer receipt that won during verification', async () => {
        const { repoRoot, lane, laneName, receipt } = staleReceiptLane('clear-mismatch', ['test:run', 'test.spec.ts']);
        const replacementReceipt: GuardFailureReceipt = {
            ...receipt,
            headSha: 'abababababababababababababababababababab',
            args: ['test:run', 'different.spec.ts'],
            failedAt: '2026-09-07T13:00:00.000Z',
        };
        const errors: string[] = [];

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => {
                    writeGuardFailureReceipt(repoRoot, replacementReceipt);
                    return fakeResult({ code: 0 });
                },
                error: (message) => errors.push(message),
            });

            expect(code).toBe(1);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toEqual(replacementReceipt);
            expect(errors).toContain(
                `guard: failure resolved by committed change but the guard-failure receipt changed for lane ${laneName}; preserving the current receipt`
            );
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('reports clean when the resolved receipt is already absent during verification', async () => {
        const { repoRoot, lane, laneName } = staleReceiptLane('clear-absent', ['test:run', 'test.spec.ts']);
        const logs: string[] = [];

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => {
                    clearGuardFailureReceipt(repoRoot, laneName);
                    return fakeResult({ code: 0 });
                },
                log: (message) => logs.push(message),
            });

            expect(code).toBe(0);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
            expect(logs).toContain(
                `guard: failure resolved by committed change ${lane.headSha.slice(0, 9)}; no guard-failure receipt to clear`
            );
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('clears a changed-head receipt only when both the command and original cwd match', async () => {
        const repoRoot = fixtureRoot('lane-mismatched-command');
        const laneName = 'agent-108-mismatch';
        const oldHeadSha = '5555555555555555555555555555555555555555';
        const newHeadSha = '6666666666666666666666666666666666666666';

        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/108/mismatch',
            headSha: newHeadSha,
            worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
        };
        const nestedCwd = join(lane.worktreePath, 'src', 'nested');
        mkdirSync(nestedCwd, { recursive: true });

        const receipt: GuardFailureReceipt = {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha: oldHeadSha,
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'timeout',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            cwd: realpathSync(lane.worktreePath),
            profile: 'focused',
            peakRssBytes: 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 600_000,
        };
        writeGuardFailureReceipt(repoRoot, receipt);

        try {
            // Unrelated command succeeds under new headSha: receipt should NOT be cleared
            const code1 = await runGuardCli(['--', 'pnpm', 'lint', 'src/x.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => fakeResult({ code: 0 }),
            });
            expect(code1).toBe(0);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeDefined();

            // Matching command from another directory succeeds but does not prove the failed invocation.
            const code2 = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: nestedCwd,
                detectLane: () => lane,
                runCommand: async () => fakeResult({ code: 0 }),
            });
            expect(code2).toBe(0);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeDefined();

            // Matching command from the original directory discharges the stopped receipt.
            const code3 = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: lane.worktreePath,
                detectLane: () => lane,
                runCommand: async () => fakeResult({ code: 0 }),
            });
            expect(code3).toBe(0);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('does not implicitly clear a changed-head legacy receipt with ambiguous cwd identity', async () => {
        const repoRoot = fixtureRoot('legacy-implicit-clear');
        const laneName = 'agent-legacy-implicit-clear';
        const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
        mkdirSync(worktreePath, { recursive: true });
        const lane: DetectedLane = {
            primaryRoot: repoRoot,
            laneName,
            branch: 'agent/legacy-implicit-clear',
            headSha: '6666666666666666666666666666666666666666',
            worktreePath,
        };
        writeGuardFailureReceipt(repoRoot, {
            version: 1,
            lane: laneName,
            branch: lane.branch,
            headSha: '5555555555555555555555555555555555555555',
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'timeout',
            command: 'pnpm',
            args: ['test:run', 'test.spec.ts'],
            profile: 'focused',
            peakRssBytes: 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 600_000,
        });

        try {
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'test.spec.ts'], {
                cwd: worktreePath,
                detectLane: () => lane,
                runCommand: async () => fakeResult({ code: 0 }),
            });

            expect(code).toBe(0);
            expect(readGuardFailureReceipt(repoRoot, laneName)).toBeDefined();
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    describe('--recover workflow', () => {
        type LintRecoveryFixture = {
            repoRoot: string;
            worktreePath: string;
            lane: DetectedLane;
            receipt: GuardFailureReceipt;
            oldTarget: string;
            newTarget: string;
            retainedTarget: string;
        };

        function createLintRecoveryFixture(label: string): LintRecoveryFixture {
            const repoRoot = fixtureRoot(label);
            const laneName = `agent-${label}`;
            const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
            const oldTarget = 'src/models/oldInput.ts';
            const newTarget = 'src/useCases/oldInput.ts';
            const retainedTarget = 'src/useCases/retainedInput.ts';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: `agent/${label}`,
                headSha: '8787878787878787878787878787878787878787',
                worktreePath,
            };
            mkdirSync(join(worktreePath, 'src', 'models'), { recursive: true });
            mkdirSync(join(worktreePath, 'src', 'useCases'), { recursive: true });
            writeFileSync(
                join(worktreePath, 'package.json'),
                JSON.stringify({ name: `guard-${label}`, private: true })
            );
            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha: lane.headSha,
                failedAt: '2026-09-20T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['lint', oldTarget, retainedTarget],
                cwd: realpathSync(worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeFileSync(join(worktreePath, newTarget), 'export {}');
            writeFileSync(join(worktreePath, retainedTarget), 'export {}');
            return { repoRoot, worktreePath, lane, receipt, oldTarget, newTarget, retainedTarget };
        }

        function writeLintProbePackage(packageDirectory: string, name: string): void {
            writeFileSync(
                join(packageDirectory, 'package.json'),
                JSON.stringify({ name, private: true, scripts: { lint: 'node lint-probe.cjs' } })
            );
            writeFileSync(
                join(packageDirectory, 'lint-probe.cjs'),
                [
                    "const { existsSync, writeFileSync } = require('node:fs');",
                    'const args = process.argv.slice(2);',
                    'const allTargetsExist = args.every((target) => existsSync(target));',
                    "writeFileSync('observed.json', JSON.stringify({ cwd: process.cwd(), args, allTargetsExist }));",
                    'if (!allTargetsExist) process.exitCode = 2;',
                ].join('\n')
            );
        }

        function createStoppedLaneFixture(label: string): {
            repoRoot: string;
            receiptsDir: string;
            laneName: string;
            lane: DetectedLane;
            receipt: GuardFailureReceipt;
            receiptPath: string;
        } {
            const repoRoot = fixtureRoot(label);
            const laneName = `agent-${label}`;
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: `agent/${label}`,
                headSha: '9696969696969696969696969696969696969696',
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });
            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha: lane.headSha,
                failedAt: '2026-10-01T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            return {
                repoRoot,
                receiptsDir: join(repoRoot, GUARD_FAILURES_DIR),
                laneName,
                lane,
                receipt,
                receiptPath: guardFailureReceiptPath(repoRoot, laneName),
            };
        }

        function createStoppedDevServerFixture(label: string, port = 5387) {
            const fixture = createStoppedLaneFixture(label);
            const receipt: GuardFailureReceipt = {
                ...fixture.receipt,
                args: ['dev', '--host', '127.0.0.1', '--port', String(port)],
            };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            return { ...fixture, receipt };
        }

        async function reserveFreePort(): Promise<number> {
            const probe = createServer();
            await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
            const address = probe.address();
            if (address === null || typeof address === 'string') {
                throw new Error('port probe did not bind');
            }
            await new Promise<void>((resolve, reject) =>
                probe.close((closeError) => (closeError === undefined ? resolve() : reject(closeError)))
            );
            return address.port;
        }

        // The receipt's port is reserved but deliberately left unserved: the
        // guard refuses a proof whose recorded origin already answers, so the
        // proof command itself must bring the marker server up. The run token
        // the guard issued for the proof comes back through the command's
        // environment, the same route vite.config.ts reads it on.
        async function createProofServedDevServerFixture(label: string) {
            const port = await reserveFreePort();
            const fixture = createStoppedDevServerFixture(label, port);
            return {
                ...fixture,
                port,
                startProofServer: (runToken?: string) =>
                    startMarkerServer(realpathSync(fixture.lane.worktreePath), port, runToken),
            };
        }

        async function createStoppedE2eServerFixture(label: string) {
            const fixture = await createProofServedDevServerFixture(label);
            mkdirSync(join(fixture.lane.worktreePath, 'scripts'));
            writeFileSync(join(fixture.lane.worktreePath, 'scripts', 'e2eDevServer.ts'), 'export {};');
            const receipt: GuardFailureReceipt = {
                ...fixture.receipt,
                command: 'node',
                args: ['scripts/e2eDevServer.ts', String(fixture.port)],
                reason: 'timeout',
            };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            return { ...fixture, receipt };
        }

        it('runs an explicit finite dev-server recovery proof instead of replaying the server', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-proof');
            const calls: Parameters<typeof runGuardedCommand>[0][] = [];
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(
                    ['--recover', '--', 'pnpm', 'test:e2e', 'tests/e2e/launchFlows.spec.ts'],
                    {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => {
                            calls.push(input);
                            marker = await fixture.startProofServer(input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV]);
                            return fakeResult({ code: 0 });
                        },
                    }
                );

                expect(code).toBe(0);
                // Exactly one execution, and it is the proof — never the server replay.
                expect(calls).toHaveLength(1);
                expect(calls[0]?.command).toBe('pnpm');
                expect(calls[0]?.args).toEqual(['test:e2e', 'tests/e2e/launchFlows.spec.ts']);
                expect(calls[0]?.cwd).toBe(realpathSync(fixture.lane.worktreePath));
                expect(calls[0]?.env?.[SOURDAW_E2E_PORT_ENV]).toBe(String(fixture.port));
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('budgets an explicit proof against its own command instead of the dev receipt', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-proof-limits');
            const receipt: GuardFailureReceipt = {
                ...fixture.receipt,
                profile: 'broad',
                maxRssBytes: 7 * 1024 ** 3,
            };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            let replayInput: Parameters<typeof runGuardedCommand>[0] | undefined;
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        replayInput = input;
                        marker = await fixture.startProofServer(input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV]);
                        return fakeResult({ code: 0 });
                    },
                });

                expect(code).toBe(0);
                expect(replayInput?.profile).toBe('broad');
                // The measured test:e2e budget, not the stopped dev receipt's 7 GiB cap.
                expect(replayInput?.maxRssBytes).toBe(8 * 1024 ** 3);
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses an explicit proof while the recorded origin already answers', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-origin-occupied');
            const marker = await fixture.startProofServer();
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain('already answers');
            } finally {
                await marker.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a stopped dev receipt when an arbitrary command exits zero without server proof', async () => {
            const fixture = createStoppedDevServerFixture('recover-dev-unrelated-proof');
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--', 'true'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => fakeResult({ code: 0 }),
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain('did not verify the recorded dev server');
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a stopped dev receipt when an unmarked server answers at the recorded origin', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-unmarked-server');
            const errors: string[] = [];
            let unmarked: ReturnType<typeof createServer> | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        // The proof itself brings up a server without the e2e
                        // checkout marker (a plain dev server), which the guard
                        // must not accept as the recorded browser server.
                        unmarked = createServer((_request, response) => {
                            response.end('ok');
                        });
                        await new Promise<void>((resolve) => unmarked?.listen(fixture.port, '127.0.0.1', resolve));
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain('did not verify the recorded dev server');
            } finally {
                if (unmarked !== undefined) {
                    const server = unmarked;
                    await new Promise<void>((resolve, reject) =>
                        server.close((closeError) => (closeError === undefined ? resolve() : reject(closeError)))
                    );
                }
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a stopped dev receipt when the recorded origin serves another checkout', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-foreign-server');
            const errors: string[] = [];
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        // The proof brings up a server stamped with a foreign
                        // checkout root on the recorded port, holding this run's
                        // token so only the root comparison can refuse it.
                        marker = await startMarkerServer(
                            fixture.repoRoot,
                            fixture.port,
                            input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV]
                        );
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                const output = errors.join('\n');
                expect(output).toContain('did not verify the recorded dev server');
                expect(output).toContain(`serves ${fixture.repoRoot}, not`);
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a stopped dev receipt when a leftover lane server binds during the proof', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-leftover-server');
            const errors: string[] = [];
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        // A leftover e2e server for this same lane finishes
                        // booting after the unserved-origin check: it stamps
                        // the lane root, but the guarded tree never started it,
                        // so it carries no run token and must not satisfy the
                        // observation.
                        marker = await startMarkerServer(realpathSync(fixture.lane.worktreePath), fixture.port);
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain('did not verify the recorded dev server');
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('verifies the marker against the lane root for a receipt recorded in a subdirectory', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-subdir-receipt');
            const nestedCwd = join(fixture.lane.worktreePath, 'nested');
            mkdirSync(nestedCwd, { recursive: true });
            const receipt: GuardFailureReceipt = { ...fixture.receipt, cwd: realpathSync(nestedCwd) };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        // The real e2e server stamps the checkout root, which a
                        // receipt recorded from an in-lane subdirectory is not.
                        marker = await fixture.startProofServer(input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV]);
                        return fakeResult({ code: 0 });
                    },
                });

                expect(code).toBe(0);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses lint-target replacement combined with an explicit dev-server proof', async () => {
            const fixture = createStoppedDevServerFixture('recover-dev-proof-lint-replacement');
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(
                    [
                        '--recover',
                        '--replace-lint-target',
                        'src/old.ts=src/new.ts',
                        '--',
                        'pnpm',
                        'test:e2e',
                        'launch.spec.ts',
                    ],
                    {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult({ code: 0 });
                        },
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors).toEqual(['--replace-lint-target cannot be combined with an explicit recovery proof']);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('rejects an explicit recovery proof for a finite command receipt', async () => {
            const fixture = createStoppedLaneFixture('recover-finite-proof-refused');
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const originalBytes = readFileSync(fixture.receiptPath, 'utf8');
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:run', 'light.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('explicit recovery proof is only valid for a recorded pnpm dev command');
                expect(readFileSync(fixture.receiptPath, 'utf8')).toBe(originalBytes);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('rejects a recorded dev command whose port argument is missing', async () => {
            const fixture = createStoppedDevServerFixture('recover-dev-missing-port');
            const receipt: GuardFailureReceipt = { ...fixture.receipt, args: ['dev', '--port'] };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors).toEqual(['recorded pnpm dev command has a missing port']);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(receipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('keeps the original dev-server stop when its explicit recovery proof fails', async () => {
            const fixture = createStoppedDevServerFixture('recover-dev-proof-failed');
            let replayInput: Parameters<typeof runGuardedCommand>[0] | undefined;
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'failing.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        replayInput = input;
                        return fakeResult({ code: 1 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(replayInput?.args).toEqual(['test:e2e', 'failing.spec.ts']);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors).toContain(`guard: recovery failed; lane ${fixture.laneName} remains stopped`);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('stops watching the recorded origin when the proof command cannot start', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-proof-unspawnable');
            const errors: string[] = [];
            // Node's _getActiveHandles() no longer reports timers, so observe
            // the observer directly: track every interval the run creates and
            // require each one cleared. A left-over repeating timer here keeps
            // the process alive — the CLI would print the spawn error and hang.
            const realSetInterval = globalThis.setInterval;
            const realClearInterval = globalThis.clearInterval;
            const created: ReturnType<typeof realSetInterval>[] = [];
            const cleared = new Set<ReturnType<typeof realSetInterval>>();
            globalThis.setInterval = ((callback: () => void, ms?: number) => {
                const timer = realSetInterval(callback, ms);
                created.push(timer);
                return timer;
            }) as typeof globalThis.setInterval;
            globalThis.clearInterval = ((timer?: ReturnType<typeof realSetInterval>) => {
                if (timer !== undefined) {
                    cleared.add(timer);
                }
                realClearInterval(timer);
            }) as typeof globalThis.clearInterval;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'missing.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        throw new Error('spawn pnpm ENOENT');
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(errors.join('\n')).toContain('spawn pnpm ENOENT');
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                const leaked = created.filter((timer) => !cleared.has(timer));
                expect(leaked).toEqual([]);
            } finally {
                globalThis.setInterval = realSetInterval;
                globalThis.clearInterval = realClearInterval;
                for (const timer of created) {
                    realClearInterval(timer);
                }
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        // The guard's observer polls serially, so the second request the proof answers
        // proves the first already verified the server under this run's token. The proof
        // ends on that request count, never on a wall-clock delay a loaded host can
        // outrun before the first poll lands.
        const requestsBeforeEnd = 2;

        // The generated proof child imports the real marker middleware; under
        // Vitest import.meta.url is an HTTP module URL, so anchor at the
        // checkout root the test run executes from instead.
        const identityModuleSpecifier = pathToFileURL(join(process.cwd(), 'scripts', 'e2eServerIdentity.ts')).href;

        const writeMarkerProof = (
            fixture: { lane: { worktreePath: string } },
            tokenExpression: string,
            endStatement = 'process.exit(0)',
            proofFile = 'proof.mts'
        ): void => {
            writeFileSync(
                join(fixture.lane.worktreePath, 'package.json'),
                JSON.stringify({
                    name: 'guard-dev-real-proof',
                    private: true,
                    scripts: { 'test:e2e': 'node proof.mts' },
                })
            );
            writeFileSync(
                join(fixture.lane.worktreePath, proofFile),
                [
                    "import { createServer } from 'node:http';",
                    "import { appendFileSync, writeFileSync } from 'node:fs';",
                    `import { createSourdawRootHeaderMiddleware } from '${identityModuleSpecifier}';`,
                    '// The proof serves the recorded port through the same marker middleware',
                    '// a Playwright-run e2e server mounts, fed the run token the guard',
                    '// handed this proof through the environment.',
                    `const marker = createSourdawRootHeaderMiddleware(process.cwd(), ${tokenExpression});`,
                    'let served = 0;',
                    'const server = createServer((request, response) => {',
                    "    appendFileSync('requests.log', 'x');",
                    '    marker(request, response, () => {',
                    "        response.end('ok', () => {",
                    '            served += 1;',
                    `            if (served === ${requestsBeforeEnd}) ${endStatement};`,
                    '        });',
                    '    });',
                    '});',
                    "server.listen(Number(process.env.SOURDAW_E2E_PORT), '127.0.0.1', () => {",
                    "    writeFileSync('observed.json', JSON.stringify({",
                    '        cwd: process.cwd(),',
                    '        args: process.argv.slice(2),',
                    '        port: process.env.SOURDAW_E2E_PORT,',
                    '    }));',
                    '});',
                ].join('\n')
            );
        };

        it(
            'discharges a stopped node E2E server through a real finite guarded proof',
            async () => {
                const fixture = await createStoppedE2eServerFixture('recover-node-e2e-real-proof');
                writeMarkerProof(fixture, 'process.env.SOURDAW_E2E_RUN_TOKEN');

                try {
                    const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(0);
                    expect(JSON.parse(readFileSync(join(fixture.lane.worktreePath, 'observed.json'), 'utf8'))).toEqual({
                        cwd: realpathSync(fixture.lane.worktreePath),
                        args: ['launch.spec.ts'],
                        port: String(fixture.port),
                    });
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it.each([
            { label: 'another script', args: ['scripts/otherServer.ts', '5387'] },
            { label: 'inline node code', args: ['-e', 'process.exit(0)'] },
            { label: 'missing port', args: ['scripts/e2eDevServer.ts'] },
            { label: 'empty port', args: ['scripts/e2eDevServer.ts', ''] },
            { label: 'zero port', args: ['scripts/e2eDevServer.ts', '0'] },
            { label: 'out-of-range port', args: ['scripts/e2eDevServer.ts', '65536'] },
            { label: 'malformed port', args: ['scripts/e2eDevServer.ts', '5387suffix'] },
            { label: 'exponential port', args: ['scripts/e2eDevServer.ts', '5e3'] },
            { label: 'whitespace port', args: ['scripts/e2eDevServer.ts', ' 5387'] },
            { label: 'extra argument', args: ['scripts/e2eDevServer.ts', '5387', '5388'] },
        ])('refuses a node E2E receipt with $label before starting a proof', async ({ label, args }) => {
            const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-${label.replaceAll(' ', '-')}`);
            const receipt = { ...fixture.receipt, args };
            writeGuardFailureReceipt(fixture.repoRoot, receipt);
            const originalBytes = readFileSync(fixture.receiptPath, 'utf8');
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'true'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    assertModulesPreflight: () => undefined,
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(readFileSync(fixture.receiptPath, 'utf8')).toBe(originalBytes);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each(['foreign script', 'symlinked script', 'symlinked scripts directory', 'nested cwd'])(
            'refuses a node E2E receipt with a %s before starting a proof',
            async (label) => {
                const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-${label.replaceAll(' ', '-')}`);
                const foreignDirectory = join(fixture.repoRoot, 'foreign');
                mkdirSync(foreignDirectory);
                const foreignScript = join(foreignDirectory, 'e2eDevServer.ts');
                writeFileSync(foreignScript, 'export {};');
                const script = join(fixture.lane.worktreePath, 'scripts', 'e2eDevServer.ts');
                let receipt = fixture.receipt;
                if (label === 'foreign script') {
                    receipt = { ...receipt, args: [foreignScript, String(fixture.port)] };
                } else if (label === 'symlinked script') {
                    rmSync(script);
                    symlinkSync(foreignScript, script);
                } else if (label === 'symlinked scripts directory') {
                    rmSync(script);
                    rmSync(join(fixture.lane.worktreePath, 'scripts'), { recursive: true });
                    symlinkSync(foreignDirectory, join(fixture.lane.worktreePath, 'scripts'));
                } else {
                    const nestedCwd = join(fixture.lane.worktreePath, 'nested');
                    mkdirSync(nestedCwd);
                    receipt = { ...receipt, cwd: realpathSync(nestedCwd) };
                }
                writeGuardFailureReceipt(fixture.repoRoot, receipt);
                const originalBytes = readFileSync(fixture.receiptPath, 'utf8');
                let commandRan = false;

                try {
                    const code = await runGuardCli(['--recover', '--', 'true'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(1);
                    expect(commandRan).toBe(false);
                    expect(readFileSync(fixture.receiptPath, 'utf8')).toBe(originalBytes);
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            }
        );

        it('refuses a node E2E proof when the recorded origin already answers', async () => {
            const fixture = await createStoppedE2eServerFixture('recover-node-e2e-occupied');
            const marker = await fixture.startProofServer();
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'true'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    assertModulesPreflight: () => undefined,
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors.join('\n')).toContain('already answers');
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
            } finally {
                await marker.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each(['SIGINT', 'SIGTERM'] as const)(
            'clears a node E2E receipt once the verified server is stopped by %s',
            async (stopSignal) => {
                const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-stop-${stopSignal}`);
                writeMarkerProof(
                    fixture,
                    'process.env.SOURDAW_E2E_RUN_TOKEN',
                    `process.kill(process.pid, '${stopSignal}')`
                );

                try {
                    const code = await runGuardCli(['--recover', '--', 'node', 'proof.mts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(0);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it.each([130, 143] as const)(
            'clears a node E2E receipt once the verified server exits by itself with code %s and no signal',
            async (exitCode) => {
                const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-self-exit-${exitCode}`);
                writeMarkerProof(fixture, 'process.env.SOURDAW_E2E_RUN_TOKEN', `process.exit(${exitCode})`);

                try {
                    const code = await runGuardCli(['--recover', '--', 'node', 'proof.mts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(0);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it.each(['SIGINT', 'SIGTERM'] as const)(
            'clears a node E2E receipt when %s reaches the guard after the server was verified',
            async (interrupt) => {
                const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-interrupt-${interrupt}`);
                writeMarkerProof(fixture, 'process.env.SOURDAW_E2E_RUN_TOKEN', 'void 0');
                const requestLog = join(fixture.lane.worktreePath, 'requests.log');

                try {
                    const code = await runGuardCli(['--recover', '--', 'node', 'proof.mts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => {
                            const running = runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            });
                            // Polls are serialized, so a second request means the first
                            // response already verified the server under this run's token.
                            await waitUntil(
                                () =>
                                    existsSync(requestLog) &&
                                    readFileSync(requestLog, 'utf8').length >= requestsBeforeEnd
                            );
                            process.emit(interrupt);
                            return running;
                        },
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(0);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it(
            'clears a node E2E receipt when a bare recovery re-runs the recorded server and it is stopped',
            async () => {
                const fixture = await createStoppedE2eServerFixture('recover-node-e2e-bare-stop');
                writeMarkerProof(
                    fixture,
                    'process.env.SOURDAW_E2E_RUN_TOKEN',
                    "process.kill(process.pid, 'SIGINT')",
                    join('scripts', 'e2eDevServer.ts')
                );

                try {
                    const code = await runGuardCli(['--recover'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                    });

                    expect(code).toBe(0);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it('refuses a bare node E2E recovery when the recorded origin already answers', async () => {
            const fixture = await createStoppedE2eServerFixture('recover-node-e2e-bare-occupied');
            const marker = await fixture.startProofServer();
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    assertModulesPreflight: () => undefined,
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors.join('\n')).toContain('already answers');
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
            } finally {
                await marker.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it(
            'keeps a node E2E receipt when a stop signal ends a proof that no marker server answered for',
            async () => {
                const fixture = await createStoppedE2eServerFixture('recover-node-e2e-stop-no-server');
                writeFileSync(join(fixture.lane.worktreePath, 'proof.mts'), "process.kill(process.pid, 'SIGINT');\n");
                const errors: string[] = [];

                try {
                    const code = await runGuardCli(['--recover', '--', 'node', 'proof.mts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    });

                    expect(code).toBe(1);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                    expect(errors.join('\n')).toContain('recovery failed');
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it(
            'keeps a node E2E receipt when a stop signal ends a proof that never verified the server',
            async () => {
                const fixture = await createStoppedE2eServerFixture('recover-node-e2e-stop-unverified');
                writeMarkerProof(fixture, "'stale-token-from-another-run'", "process.kill(process.pid, 'SIGINT')");
                const errors: string[] = [];

                try {
                    const code = await runGuardCli(['--recover', '--', 'node', 'proof.mts'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) =>
                            runIsolatedGuardedCommand({
                                ...input,
                                availableMemoryBytes: abundantMemoryBytes,
                            }),
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    });

                    expect(code).toBe(1);
                    expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                    expect(errors.join('\n')).toContain('recovery failed');
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            },
            GUARDED_CASE_TIMEOUT_MS
        );

        it.each([
            { label: 'guard timeout', result: { code: 143, signal: null, reason: 'timeout' } },
            { label: 'guard memory stop', result: { code: null, signal: 'SIGTERM', reason: 'memory' } },
            { label: 'non-signal failure', result: { code: 2, signal: null } },
            { label: 'kill signal', result: { code: null, signal: 'SIGKILL' } },
            {
                label: 'interrupt whose process-tree exit is unproved',
                result: { code: null, signal: 'SIGINT', reason: 'signal', cleanupUnproved: true },
            },
            {
                label: 'interrupt that left guard storage retained',
                result: {
                    code: null,
                    signal: 'SIGTERM',
                    reason: 'signal',
                    cleanupUnproved: true,
                    retainedStorage: { path: '/tmp/retained-guard-storage', reason: 'census unknown' },
                },
            },
        ] as const)('keeps a node E2E receipt after a verified server ends with $label', async ({ label, result }) => {
            const fixture = await createStoppedE2eServerFixture(
                `recover-node-e2e-verified-${label.replaceAll(' ', '-')}`
            );
            const errors: string[] = [];
            let marker: { close: () => Promise<void> } | undefined;
            let probed = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'true'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        marker = await startMarkerServer(
                            fixture.lane.worktreePath,
                            fixture.port,
                            input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV],
                            () => {
                                probed = true;
                            }
                        );
                        await waitUntil(() => probed);
                        return fakeResult(result);
                    },
                    assertModulesPreflight: () => undefined,
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toMatchObject({
                    command: 'node',
                    args: fixture.receipt.args,
                });
                expect(errors.join('\n')).toContain('recovery failed');
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('keeps a node E2E receipt when a later answer to the proof is not this run, even after a stop signal', async () => {
            const fixture = await createStoppedE2eServerFixture('recover-node-e2e-later-foreign');
            const errors: string[] = [];
            let marker: { close: () => Promise<void> } | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'true'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        let probed = false;
                        marker = await startMarkerServer(
                            fixture.lane.worktreePath,
                            fixture.port,
                            input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV],
                            () => {
                                probed = true;
                            }
                        );
                        await waitUntil(() => probed);
                        await marker.close();
                        probed = false;
                        marker = await startMarkerServer(
                            fixture.lane.worktreePath,
                            fixture.port,
                            'stale-token-from-another-run',
                            () => {
                                probed = true;
                            }
                        );
                        await waitUntil(() => probed);
                        return fakeResult({ code: null, signal: 'SIGINT' });
                    },
                    assertModulesPreflight: () => undefined,
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain('recovery failed');
            } finally {
                await marker?.close();
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each(['another checkout', 'stale token', 'missing token', 'failed command', 'failed cleanup'])(
            'keeps a node E2E stop when its proof has %s',
            async (label) => {
                const fixture = await createStoppedE2eServerFixture(`recover-node-e2e-${label.replaceAll(' ', '-')}`);
                const errors: string[] = [];
                let marker: { close: () => Promise<void> } | undefined;

                try {
                    const code = await runGuardCli(['--recover', '--', 'true'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => {
                            let token = input.env?.[SOURDAW_E2E_RUN_TOKEN_ENV];
                            if (label === 'missing token') {
                                token = undefined;
                            }
                            if (label === 'stale token') {
                                token = 'stale-token-from-another-run';
                            }
                            marker = await startMarkerServer(
                                label === 'another checkout' ? fixture.repoRoot : fixture.lane.worktreePath,
                                fixture.port,
                                token
                            );
                            if (label === 'failed cleanup') {
                                return fakeResult({ code: 0, reason: 'leak' });
                            }
                            return fakeResult({ code: label === 'failed command' ? 1 : 0 });
                        },
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    });

                    expect(code).toBe(1);
                    const retained = readGuardFailureReceipt(fixture.repoRoot, fixture.laneName);
                    expect(retained).toMatchObject({ command: 'node', args: fixture.receipt.args });
                    if (label === 'failed cleanup') {
                        expect(retained?.reason).toBe('leak');
                    } else {
                        expect(retained).toEqual(fixture.receipt);
                    }
                    expect(errors.join('\n')).toContain(
                        label === 'failed command' || label === 'failed cleanup'
                            ? 'recovery failed'
                            : 'did not verify the recorded dev server'
                    );
                } finally {
                    await marker?.close();
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            }
        );

        it('discharges a stopped dev server through a real finite guarded proof', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-real-proof');
            writeMarkerProof(fixture, 'process.env.SOURDAW_E2E_RUN_TOKEN');

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) =>
                        runIsolatedGuardedCommand({
                            ...input,
                            availableMemoryBytes: abundantMemoryBytes,
                        }),
                    assertModulesPreflight: () => undefined,
                });

                expect(code).toBe(0);
                expect(JSON.parse(readFileSync(join(fixture.lane.worktreePath, 'observed.json'), 'utf8'))).toEqual({
                    cwd: realpathSync(fixture.lane.worktreePath),
                    args: ['launch.spec.ts'],
                    port: String(fixture.port),
                });
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a stopped dev receipt when the proof serves a stale run token', async () => {
            const fixture = await createProofServedDevServerFixture('recover-dev-stale-token');
            writeMarkerProof(fixture, "'stale-token-from-another-run'");
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) =>
                        runIsolatedGuardedCommand({
                            ...input,
                            availableMemoryBytes: abundantMemoryBytes,
                        }),
                    assertModulesPreflight: () => undefined,
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(fixture.receipt);
                expect(errors.join('\n')).toContain("without this run's marker");
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('requires an active receipt before running an explicit recovery proof', async () => {
            const fixture = createStoppedLaneFixture('recover-dev-proof-no-receipt');
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'launch.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors).toEqual(['explicit recovery proof requires an active guard-failure receipt']);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('records an explicit proof resource stop against the original dev-server command', async () => {
            const fixture = createStoppedDevServerFixture('recover-dev-proof-resource-stop');
            let replayInput: Parameters<typeof runGuardedCommand>[0] | undefined;

            try {
                const code = await runGuardCli(['--recover', '--', 'pnpm', 'test:e2e', 'heavy.spec.ts'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        replayInput = input;
                        return fakeResult({
                            code: null,
                            reason: 'memory',
                            peakRssBytes: 5 * 1024 ** 3,
                        });
                    },
                });

                expect(code).toBe(1);
                expect(replayInput?.args).toEqual(['test:e2e', 'heavy.spec.ts']);
                const updated = readGuardFailureReceipt(fixture.repoRoot, fixture.laneName);
                expect(updated?.command).toBe('pnpm');
                expect(updated?.args).toEqual(fixture.receipt.args);
                expect(updated?.reason).toBe('memory');
                expect(updated?.peakRssBytes).toBe(5 * 1024 ** 3);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a mapping that leaves the package-root lint target present', async () => {
            const fixture = createLintRecoveryFixture('package-root-target-present');
            const nestedCwd = join(fixture.worktreePath, 'nested');
            mkdirSync(join(nestedCwd, 'src', 'useCases'), { recursive: true });
            writeFileSync(join(nestedCwd, fixture.newTarget), 'export {}');
            writeFileSync(join(nestedCwd, fixture.retainedTarget), 'export {}');
            writeFileSync(join(fixture.worktreePath, fixture.oldTarget), 'export {}');
            writeLintProbePackage(fixture.worktreePath, 'guard-package-root-target-probe');
            writeGuardFailureReceipt(fixture.repoRoot, { ...fixture.receipt, cwd: realpathSync(nestedCwd) });
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: nestedCwd,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => runIsolatedGuardedCommand(input),
                        assertModulesPreflight: () => undefined,
                    }
                );

                expect(code).toBe(1);
                expect(existsSync(join(fixture.worktreePath, 'observed.json'))).toBe(false);
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a pnpm package.yaml prefix before the child can clear the receipt', async () => {
            const fixture = createLintRecoveryFixture('package-yaml-prefix');
            const nestedCwd = join(fixture.worktreePath, 'child');
            mkdirSync(join(nestedCwd, 'src', 'models'), { recursive: true });
            mkdirSync(join(nestedCwd, 'src', 'useCases'), { recursive: true });
            writeFileSync(join(nestedCwd, fixture.oldTarget), 'export {}');
            writeFileSync(join(nestedCwd, fixture.newTarget), 'export {}');
            writeFileSync(join(nestedCwd, fixture.retainedTarget), 'export {}');
            writeLintProbePackage(nestedCwd, 'guard-package-yaml-prefix');
            renameSync(join(nestedCwd, 'package.json'), join(nestedCwd, 'package.yaml'));
            writeGuardFailureReceipt(fixture.repoRoot, { ...fixture.receipt, cwd: realpathSync(nestedCwd) });
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            const errors: string[] = [];

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: nestedCwd,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => runIsolatedGuardedCommand(input),
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(errors[0]).toContain('package.yaml');
                expect(existsSync(join(nestedCwd, 'observed.json'))).toBe(false);
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each([
            {
                marker: 'package.json5',
                arrange: (directory: string) => writeFileSync(join(directory, 'package.json5'), '{}'),
            },
            {
                marker: 'node_modules',
                arrange: (directory: string) => mkdirSync(join(directory, 'node_modules')),
            },
            {
                marker: 'pnpm-workspace.yaml',
                arrange: (directory: string) => writeFileSync(join(directory, 'pnpm-workspace.yaml'), 'packages: []\n'),
            },
        ])('refuses unsupported pnpm prefix marker $marker before spawning', async ({ marker, arrange }) => {
            const fixture = createLintRecoveryFixture(`unsupported-prefix-${marker}`);
            const nestedCwd = join(fixture.worktreePath, 'child');
            mkdirSync(nestedCwd, { recursive: true });
            arrange(nestedCwd);
            writeGuardFailureReceipt(fixture.repoRoot, { ...fixture.receipt, cwd: realpathSync(nestedCwd) });
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: nestedCwd,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain(marker);
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each([
            { label: 'lane-root package', packageDirectory: 'root' },
            { label: 'nested workspace package', packageDirectory: 'nested' },
        ] as const)('runs remapped lint targets from the $label owner', async ({ label, packageDirectory }) => {
            const fixture = createLintRecoveryFixture(`package-owner-${packageDirectory}`);
            const packageRoot =
                packageDirectory === 'root' ? fixture.worktreePath : join(fixture.worktreePath, 'packages', 'child');
            const recordedCwd = join(packageRoot, 'nested');
            mkdirSync(join(recordedCwd, 'src'), { recursive: true });
            if (packageDirectory === 'nested') {
                writeFileSync(join(fixture.worktreePath, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
                mkdirSync(join(packageRoot, 'src', 'useCases'), { recursive: true });
                writeFileSync(join(packageRoot, fixture.newTarget), 'export {}');
                writeFileSync(join(packageRoot, fixture.retainedTarget), 'export {}');
                writeFileSync(join(fixture.worktreePath, fixture.oldTarget), 'export {}');
            }
            writeFileSync(
                join(packageRoot, 'package.json'),
                JSON.stringify({ name: `guard-package-owner-${packageDirectory}`, private: true })
            );
            writeGuardFailureReceipt(fixture.repoRoot, { ...fixture.receipt, cwd: realpathSync(recordedCwd) });
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const observed: { command: string; args: string[]; cwd: string | undefined }[] = [];

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: recordedCwd,
                        detectLane: () => fixture.lane,
                        runCommand: async (input) => {
                            observed.push({ command: input.command, args: input.args, cwd: input.cwd });
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                    }
                );

                expect(code, label).toBe(0);
                expect(observed).toEqual([
                    {
                        command: 'pnpm',
                        args: ['lint', fixture.newTarget, fixture.retainedTarget],
                        cwd: realpathSync(recordedCwd),
                    },
                ]);
                expect(existsSync(receiptPath)).toBe(false);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a lint-target replacement when the recorded cwd has no package owner', async () => {
            const fixture = createLintRecoveryFixture('missing-package-owner');
            rmSync(join(fixture.worktreePath, 'package.json'));
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            let commandRan = false;
            const errors: string[] = [];

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: fixture.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('cannot resolve the pnpm package directory');
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses --recover outside an author worktree', async () => {
            const errors: string[] = [];
            const code = await runGuardCli(['--recover'], {
                detectLane: () => undefined,
                error: (msg) => errors.push(msg),
            });
            expect(code).toBe(1);
            expect(errors[0]).toContain('--recover must be run inside an author worktree');
        });

        it('reports clean when no receipt exists for the lane', async () => {
            const repoRoot = fixtureRoot('recover-none');
            const laneName = 'agent-104-clean';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/104/clean',
                headSha: '7777777777777777777777777777777777777777',
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };

            const logs: string[] = [];
            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    log: (msg) => logs.push(msg),
                });
                expect(code).toBe(0);
                expect(logs).toContain(`guard: no active guard-failure receipt for lane ${laneName}`);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a lint-target replacement when no recovery receipt exists', async () => {
            const fixture = createLintRecoveryFixture('recover-replacement-none');
            let commandRan = false;
            const errors: string[] = [];
            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: fixture.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult();
                        },
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors).toEqual(['--replace-lint-target requires an active pnpm lint guard-failure receipt']);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each([
            { label: 'root-to-nested', original: 'root', recovery: 'nested' },
            { label: 'nested-to-root', original: 'nested', recovery: 'root' },
        ] as const)(
            'preserves the producer cwd and every recorded lint argument during $label recovery',
            async ({ label, original, recovery }) => {
                const repoRoot = fixtureRoot(`recover-cwd-${label}`);
                const laneName = `agent-recover-cwd-${label}`;
                const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
                const nestedCwd = join(worktreePath, 'src', 'nested');
                mkdirSync(nestedCwd, { recursive: true });
                const originalCwd = original === 'root' ? worktreePath : nestedCwd;
                const recoveryCwd = recovery === 'root' ? worktreePath : nestedCwd;
                const oldTarget = original === 'root' ? 'src/models/oldInput.ts' : 'oldInput.ts';
                const newTarget = original === 'root' ? 'src/useCases/oldInput.ts' : 'movedInput.ts';
                const retainedTarget = original === 'root' ? 'src/useCases/retainedInput.ts' : 'retainedInput.ts';
                mkdirSync(join(worktreePath, 'src', 'models'), { recursive: true });
                mkdirSync(join(worktreePath, 'src', 'useCases'), { recursive: true });
                writeFileSync(
                    join(originalCwd, 'package.json'),
                    JSON.stringify({ name: `guard-${label}`, private: true })
                );
                writeFileSync(join(originalCwd, oldTarget), 'export {}');
                writeFileSync(join(originalCwd, retainedTarget), 'export {}');
                let headSha = '1111111111111111111111111111111111111111';
                const detectLane = (): DetectedLane => ({
                    primaryRoot: repoRoot,
                    laneName,
                    branch: `agent/${label}`,
                    headSha,
                    worktreePath,
                });

                try {
                    const stopped = await runGuardCli(['--', 'pnpm', 'lint', oldTarget, retainedTarget, '--fix'], {
                        cwd: originalCwd,
                        detectLane,
                        runCommand: async () => fakeResult({ code: 0, reason: 'memory' }),
                        assertModulesPreflight: () => undefined,
                    });
                    expect(stopped).toBe(1);
                    const produced = readGuardFailureReceipt(repoRoot, laneName) as
                        (GuardFailureReceipt & { cwd: string }) | undefined;
                    expect(produced?.cwd).toBe(realpathSync(originalCwd));
                    expect(produced?.args).toEqual(['lint', oldTarget, retainedTarget, '--fix']);

                    rmSync(join(originalCwd, oldTarget));
                    writeFileSync(join(originalCwd, newTarget), 'export {}');
                    headSha = '2222222222222222222222222222222222222222';
                    const preflightCwds: string[] = [];
                    let replayInput: Parameters<typeof runGuardedCommand>[0] | undefined;
                    const recovered = await runGuardCli(
                        ['--recover', '--replace-lint-target', `${oldTarget}=${newTarget}`],
                        {
                            cwd: recoveryCwd,
                            detectLane,
                            assertModulesPreflight: (cwd) => preflightCwds.push(cwd),
                            runCommand: async (input) => {
                                replayInput = input;
                                return fakeResult({ code: 0 });
                            },
                        }
                    );

                    expect(recovered).toBe(0);
                    expect(preflightCwds).toEqual([realpathSync(originalCwd)]);
                    expect(replayInput?.cwd).toBe(realpathSync(originalCwd));
                    expect(replayInput?.args).toEqual(['lint', newTarget, retainedTarget, '--fix']);
                    expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
                } finally {
                    rmSync(repoRoot, { recursive: true, force: true });
                }
            }
        );

        it('refuses an ambiguous legacy receipt until its original cwd is explicitly attested', async () => {
            const fixture = createLintRecoveryFixture('legacy-no-cwd');
            delete fixture.receipt.cwd;
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            let commandRan = false;
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('legacy guard-failure receipt requires --original-cwd');
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a conflicting original-cwd attestation without changing the receipt', async () => {
            const fixture = createLintRecoveryFixture('conflicting-cwd');
            const nestedCwd = join(fixture.worktreePath, 'src');
            writeGuardFailureReceipt(fixture.repoRoot, {
                ...fixture.receipt,
                cwd: realpathSync(fixture.worktreePath),
            });
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            let commandRan = false;
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--original-cwd', nestedCwd], {
                    cwd: fixture.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('--original-cwd conflicts with recorded cwd');
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('recovers a legacy receipt from an explicitly attested in-lane original cwd', async () => {
            const fixture = createLintRecoveryFixture('legacy-attested-cwd');
            delete fixture.receipt.cwd;
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const preflightCwds: string[] = [];
            let childCwd: string | undefined;

            try {
                const code = await runGuardCli(['--recover', '--original-cwd', fixture.worktreePath], {
                    cwd: join(fixture.worktreePath, 'src'),
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: (cwd) => preflightCwds.push(cwd),
                    runCommand: async (input) => {
                        childCwd = input.cwd;
                        return fakeResult({ code: 0 });
                    },
                });

                expect(code).toBe(0);
                expect(preflightCwds).toEqual([realpathSync(fixture.worktreePath)]);
                expect(childCwd).toBe(realpathSync(fixture.worktreePath));
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.lane.laneName)).toBeUndefined();
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses a legacy original-cwd attestation outside the exact author lane', async () => {
            const fixture = createLintRecoveryFixture('legacy-outside-cwd');
            delete fixture.receipt.cwd;
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--original-cwd', fixture.repoRoot], {
                    cwd: fixture.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => fakeResult({ code: 0 }),
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(errors[0]).toContain('--original-cwd is outside the author lane');
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('re-executes receipt command on --recover and clears receipt on success', async () => {
            const repoRoot = fixtureRoot('recover-success');
            const laneName = 'agent-105-recover';
            const headSha = '8888888888888888888888888888888888888888';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/105/recover',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            let capturedCommand: string | undefined;
            let capturedArgs: string[] | undefined;
            let capturedMaxRss: number | undefined;
            let capturedDiskReserve: number | undefined;
            let capturedCwd: string | undefined;
            const logs: string[] = [];

            try {
                const code = await runGuardCli(['--recover', '--max-rss-mib', '6144', '--disk-reserve-mib', '123'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async (input) => {
                        capturedCommand = input.command;
                        capturedArgs = input.args;
                        capturedMaxRss = input.maxRssBytes;
                        capturedDiskReserve = input.diskReserveBytes;
                        capturedCwd = input.cwd;
                        return fakeResult({ code: 0, peakRssBytes: 5.5 * 1024 ** 3 });
                    },
                    log: (msg) => logs.push(msg),
                });

                expect(code).toBe(0);
                expect(capturedCommand).toBe('pnpm');
                expect(capturedArgs).toEqual(['test:run', 'heavy.spec.ts']);
                expect(capturedMaxRss).toBe(6144 * 1024 ** 2);
                expect(capturedDiskReserve).toBe(123 * 1024 ** 2);
                expect(capturedCwd).toBe(realpathSync(lane.worktreePath));
                expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
                expect(logs).toContain(`guard: recovery succeeded; guard-failure receipt cleared for lane ${laneName}`);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a replacement receipt written during recovery instead of clearing it', async () => {
            const repoRoot = fixtureRoot('recover-replacement');
            const laneName = 'agent-110-recover-replacement';
            const headSha = '9090909090909090909090909090909090909090';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/110/recover-replacement',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const replacementReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'abababababababababababababababababababab',
                args: ['test:run', 'different.spec.ts'],
                failedAt: '2026-09-07T13:00:00.000Z',
            };
            const logs: string[] = [];

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () => {
                        writeGuardFailureReceipt(repoRoot, replacementReceipt);
                        return fakeResult({ code: 0 });
                    },
                    log: (message) => logs.push(message),
                });

                expect(code).toBe(1);
                expect(readGuardFailureReceipt(repoRoot, laneName)).toEqual(replacementReceipt);
                expect(logs).not.toContain(
                    `guard: recovery succeeded; guard-failure receipt cleared for lane ${laneName}`
                );
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a census-only replacement at the recovery claim boundary', async () => {
            const fixture = staleReceiptLane('recover-census-replacement', ['test:run', 'test.spec.ts']);
            const replacement = { ...fixture.receipt, census: 'replacement census' };
            let replacementBytes = '';
            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => fakeResult({ code: 0 }),
                    clearReceiptPorts: {
                        renameSync: (source, target) => {
                            writeGuardFailureReceipt(fixture.repoRoot, replacement);
                            replacementBytes = readFileSync(source, 'utf8');
                            renameSync(source, target);
                        },
                    },
                    log: () => undefined,
                    error: () => undefined,
                });
                expect(code).toBe(1);
                expect(readFileSync(guardFailureReceiptPath(fixture.repoRoot, fixture.laneName), 'utf8')).toBe(
                    replacementBytes
                );
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each(['identical bytes', 'invalid bytes', 'new evidence'] as const)(
            'preserves a replacement with %s at the recovery claim boundary',
            async (kind) => {
                const fixture = staleReceiptLane(`recover-replaced-${kind.replaceAll(' ', '-')}`, [
                    'test:run',
                    'test.spec.ts',
                ]);
                const path = guardFailureReceiptPath(fixture.repoRoot, fixture.laneName);
                let replacementBytes = '';
                try {
                    const code = await runGuardCli(['--recover'], {
                        cwd: fixture.lane.worktreePath,
                        detectLane: () => fixture.lane,
                        assertModulesPreflight: () => undefined,
                        runCommand: async () => fakeResult({ code: 0 }),
                        clearReceiptPorts: {
                            renameSync: (source, target) => {
                                if (kind === 'invalid bytes') {
                                    const candidate = `${path}.fixture`;
                                    writeFileSync(candidate, '{broken');
                                    renameSync(candidate, path);
                                } else if (kind === 'identical bytes') {
                                    writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
                                } else {
                                    writeGuardFailureReceipt(fixture.repoRoot, {
                                        ...fixture.receipt,
                                        original: {
                                            reason: 'timeout',
                                            phase: 'unavailable',
                                            run: null,
                                            process: 'unknown',
                                            storage: 'unavailable',
                                        },
                                    });
                                }
                                replacementBytes = readFileSync(path, 'utf8');
                                renameSync(source, target);
                            },
                        },
                        log: () => undefined,
                        error: () => undefined,
                    });
                    expect(code).toBe(1);
                    expect(readFileSync(path, 'utf8')).toBe(replacementBytes);
                } finally {
                    rmSync(fixture.repoRoot, { recursive: true, force: true });
                }
            }
        );

        it('preserves a claimed symlink replacement and its target during recovery', async () => {
            const fixture = staleReceiptLane('recover-symlink-replacement', ['test:run', 'test.spec.ts']);
            const path = guardFailureReceiptPath(fixture.repoRoot, fixture.laneName);
            const target = join(fixture.repoRoot, 'target.txt');
            const candidate = join(fixture.repoRoot, 'replacement-link');
            const targetBytes = 'disposable target content';
            writeFileSync(target, targetBytes);
            symlinkSync(target, candidate);
            const targetLinks = statSync(target).nlink;
            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => fakeResult({ code: 0 }),
                    clearReceiptPorts: {
                        renameSync: (source, destination) => {
                            renameSync(candidate, path);
                            renameSync(source, destination);
                        },
                    },
                    log: () => undefined,
                    error: () => undefined,
                });
                expect(code).toBe(1);
                expect(lstatSync(path).isSymbolicLink()).toBe(true);
                expect(readlinkSync(path)).toBe(target);
                expect(readFileSync(target, 'utf8')).toBe(targetBytes);
                expect(statSync(target).nlink).toBe(targetLinks);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it.each([
            { route: 'recovery', kind: 'legacy' },
            { route: 'recovery', kind: 'original' },
            { route: 'ordinary', kind: 'legacy' },
            { route: 'ordinary', kind: 'original' },
        ] as const)('keeps $kind evidence after a failed $route run', async ({ route, kind }) => {
            const fixture = staleReceiptLane(`${route}-evidence-${kind}`, ['test:run', 'test.spec.ts']);
            const original = {
                reason: 'timeout' as const,
                phase: 'running' as const,
                run: {
                    token: '11111111-1111-4111-8111-111111111111',
                    supervisor: { pid: 111, startedAt: 'original-start' },
                    directoryIdentity: '1:11',
                },
                process: 'unknown' as const,
                storage: 'held' as const,
            };
            const laterEvidence = {
                phase: 'running' as const,
                run: {
                    token: '22222222-2222-4222-8222-222222222222',
                    supervisor: { pid: 222, startedAt: 'later-start' },
                    directoryIdentity: '2:22',
                },
                process: 'exited' as const,
                storage: 'removed' as const,
            };
            writeGuardFailureReceipt(
                fixture.repoRoot,
                kind === 'original' ? { ...fixture.receipt, original } : fixture.receipt
            );
            try {
                const argv = route === 'recovery' ? ['--recover'] : ['--', 'pnpm', 'test:run', 'test.spec.ts'];
                const code = await runGuardCli(argv, {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () => fakeResult({ code: 1, reason: 'memory', cleanupEvidence: laterEvidence }),
                    log: () => undefined,
                    error: () => undefined,
                });
                expect(code).toBe(1);
                const updated = readGuardFailureReceipt(fixture.repoRoot, fixture.laneName);
                expect(updated?.headSha).toBe(fixture.lane.headSha);
                expect(updated?.reason).toBe('memory');
                expect(updated?.original).toEqual(kind === 'original' ? original : undefined);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('keeps a refused receipt byte-identical during recovery', async () => {
            const repoRoot = fixtureRoot('recover-refused-bytes');
            const laneName = 'agent-111-recover-refused-bytes';
            const headSha = '9292929292929292929292929292929292929292';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/111/recover-refused-bytes',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const replacementReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
                args: ['test:run', 'different.spec.ts'],
                failedAt: '2026-09-07T13:00:00.000Z',
            };
            const receiptPath = guardFailureReceiptPath(repoRoot, laneName);
            // A non-canonical byte layout: the refusal must restore these exact bytes, not a
            // re-serialized copy, so the assertion is byte-level rather than structural.
            const replacementBytes = JSON.stringify(replacementReceipt);

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () => {
                        writeFileSync(receiptPath, replacementBytes);
                        return fakeResult({ code: 0 });
                    },
                });

                expect(code).toBe(1);
                expect(readFileSync(receiptPath, 'utf8')).toBe(replacementBytes);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('reports failure when clearing the receipt fails during recovery', async () => {
            const repoRoot = fixtureRoot('recover-unlink-fails');
            const laneName = 'agent-112-recover-unlink-fails';
            const headSha = '9393939393939393939393939393939393939393';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/112/recover-unlink-fails',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const errors: string[] = [];
            const failingRm: typeof rmSync = () => {
                throw Object.assign(new Error('EACCES: permission denied, unlink'), { code: 'EACCES' });
            };

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () => fakeResult({ code: 0 }),
                    clearReceiptPorts: { rmSync: failingRm },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(errors).toContain(
                    `guard: recovery failed to clear the guard-failure receipt for lane ${laneName}: EACCES: permission denied, unlink`
                );
                expect(readGuardFailureReceipt(repoRoot, laneName)).toEqual(receipt);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('leaves a concurrently installed receipt byte-identical when the restore link meets it', async () => {
            const repoRoot = fixtureRoot('recover-restore-eexist');
            const laneName = 'agent-113-recover-restore-eexist';
            const headSha = '9494949494949494949494949494949494949494';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/113/recover-restore-eexist',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const replacementReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'abababababababababababababababababababab',
                args: ['test:run', 'different.spec.ts'],
                failedAt: '2026-09-07T13:00:00.000Z',
            };
            const newerReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
                args: ['test:run', 'newer.spec.ts'],
                failedAt: '2026-09-07T14:00:00.000Z',
            };
            const receiptPath = guardFailureReceiptPath(repoRoot, laneName);
            // A non-canonical byte layout: the assertion is byte-level, so an overwrite by the
            // restore (which would reinstate the claim's canonical bytes) is observed.
            const newerBytes = JSON.stringify(newerReceipt);
            const errors: string[] = [];
            const existingLink: typeof linkSync = () => {
                writeFileSync(receiptPath, newerBytes);
                throw Object.assign(new Error('EEXIST: file already exists, link'), { code: 'EEXIST' });
            };

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () => {
                        writeGuardFailureReceipt(repoRoot, replacementReceipt);
                        return fakeResult({ code: 0 });
                    },
                    clearReceiptPorts: { linkSync: existingLink },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(readFileSync(receiptPath, 'utf8')).toBe(newerBytes);
                expect(errors).toContain(
                    `guard: recovery succeeded but the guard-failure receipt changed for lane ${laneName}; preserving the current receipt`
                );
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('reports an error and preserves the claim when the restore link fails for another reason', async () => {
            const repoRoot = fixtureRoot('recover-restore-link-fails');
            const laneName = 'agent-114-recover-restore-link-fails';
            const headSha = '9595959595959595959595959595959595959595';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/114/recover-restore-link-fails',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const replacementReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'abababababababababababababababababababab',
                args: ['test:run', 'different.spec.ts'],
                failedAt: '2026-09-07T13:00:00.000Z',
            };
            const newerReceipt: GuardFailureReceipt = {
                ...receipt,
                headSha: 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd',
                args: ['test:run', 'newer.spec.ts'],
                failedAt: '2026-09-07T14:00:00.000Z',
            };
            const receiptPath = guardFailureReceiptPath(repoRoot, laneName);
            const newerBytes = JSON.stringify(newerReceipt);
            const errors: string[] = [];
            const failingLink: typeof linkSync = () => {
                // A concurrent writer installs a newer receipt at the lane path, then link fails.
                writeFileSync(receiptPath, newerBytes);
                throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
            };

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async () => {
                        writeGuardFailureReceipt(repoRoot, replacementReceipt);
                        return fakeResult({ code: 0 });
                    },
                    clearReceiptPorts: { linkSync: failingLink },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                // The concurrently installed receipt is untouched: byte-identical, not overwritten.
                expect(readFileSync(receiptPath, 'utf8')).toBe(newerBytes);

                // The claimed (replacement) bytes stay recoverable at a claim path, and the operator
                // is told the claim remains and why.
                const claimEntries = readdirSync(join(repoRoot, GUARD_FAILURES_DIR)).filter((name) =>
                    name.startsWith(`${laneName}.json.claim-`)
                );
                expect(claimEntries).toHaveLength(1);
                const claimName = claimEntries[0];
                if (claimName === undefined) {
                    throw new Error(`restore left no claim file for lane ${laneName}`);
                }
                const claimPath = join(repoRoot, GUARD_FAILURES_DIR, claimName);
                expect(readFileSync(claimPath, 'utf8')).toBe(`${JSON.stringify(replacementReceipt, null, 2)}\n`);

                const errorLine = errors.find((message) =>
                    message.includes('could not restore the guard-failure receipt claim')
                );
                expect(errorLine).toBeDefined();
                expect(errorLine).toContain('EPERM: operation not permitted, link');
                expect(errorLine).toContain(claimPath);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('adopts a receipt orphaned under a claim name by an interrupted clear and honors the stop', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-adopted');
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const claimPath = `${fixture.receiptPath}.claim-5e6f7081-9293-4c4d-be5f-6a7b8c9d0e1f`;
            renameSync(fixture.receiptPath, claimPath);
            const logs: string[] = [];
            let replayedArgs: string[] | undefined;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        replayedArgs = input.args;
                        return fakeResult({ code: 0 });
                    },
                    log: (message) => logs.push(message),
                });

                expect(code).toBe(0);
                expect(replayedArgs).toEqual(fixture.receipt.args);
                expect(logs).toContain(
                    `guard: restored an orphaned guard-failure receipt for lane ${fixture.laneName} from ${claimPath}`
                );
                expect(logs).toContain(
                    `guard: recovery succeeded; guard-failure receipt cleared for lane ${fixture.laneName}`
                );
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toBeUndefined();
                expect(readdirSync(fixture.receiptsDir)).toEqual([]);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses to drop or adopt an orphaned claim whose bytes are not a guard-failure receipt', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-not-receipt');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            const claimPath = `${fixture.receiptPath}.claim-6f708192-a3b4-4d5e-8f6a-7b8c9d0e1f2a`;
            writeFileSync(claimPath, '{ not a guard-failure receipt');
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain(claimPath);
                expect(errors[0]).toContain('refusing to drop or adopt it');
                expect(readFileSync(claimPath, 'utf8')).toBe('{ not a guard-failure receipt');
                expect(existsSync(fixture.receiptPath)).toBe(false);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses to drop or adopt an orphaned claim recording another lane receipt', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-foreign-lane');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            const claimPath = `${fixture.receiptPath}.claim-7f8092a3-b4c5-4e6f-9b7b-8c9d0e1f2a3b`;
            writeFileSync(
                claimPath,
                `${JSON.stringify({ ...fixture.receipt, lane: 'agent-other-lane', branch: 'agent/other-lane' }, null, 2)}\n`
            );
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain(claimPath);
                expect(errors[0]).toContain('records lane agent-other-lane');
                expect(readFileSync(claimPath, 'utf8')).toContain('agent-other-lane');
                expect(existsSync(fixture.receiptPath)).toBe(false);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('still reports no active receipt when the lane holds no canonical receipt and no claims', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-absent');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            // Other lanes' receipts and claims share the receipts directory; neither is this
            // lane's obligation, so both must be left untouched by this lane's recovery.
            const otherReceipt: GuardFailureReceipt = {
                ...fixture.receipt,
                lane: 'agent-other-lane',
                branch: 'agent/other-lane',
            };
            const otherClaimPath = join(
                fixture.receiptsDir,
                'agent-other-lane.json.claim-8092a3b4-c5d6-4f70-8c80-9d0e1f2a3b4c'
            );
            writeGuardFailureReceipt(fixture.repoRoot, otherReceipt);
            writeFileSync(otherClaimPath, '{}');
            const logs: string[] = [];

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    log: (message) => logs.push(message),
                });

                expect(code).toBe(0);
                expect(logs).toContain(`guard: no active guard-failure receipt for lane ${fixture.laneName}`);
                expect(readGuardFailureReceipt(fixture.repoRoot, 'agent-other-lane')).toEqual(otherReceipt);
                expect(readFileSync(otherClaimPath, 'utf8')).toBe('{}');
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('refuses to pick between multiple orphaned claims and names them all', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-ambiguous');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            const claimBytes = `${JSON.stringify(fixture.receipt, null, 2)}\n`;
            const claimPathA = `${fixture.receiptPath}.claim-9092a3b4-c5d6-4f70-8192-a3b4c5d6e7f8`;
            const claimPathB = `${fixture.receiptPath}.claim-a0a3b4c5-d6e7-4f80-92a3-b4c5d6e7f8a9`;
            writeFileSync(claimPathA, claimBytes);
            writeFileSync(claimPathB, claimBytes);
            const errors: string[] = [];
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain(claimPathA);
                expect(errors[0]).toContain(claimPathB);
                expect(existsSync(fixture.receiptPath)).toBe(false);
                expect(readFileSync(claimPathA, 'utf8')).toBe(claimBytes);
                expect(readFileSync(claimPathB, 'utf8')).toBe(claimBytes);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('leaves a receipt installed concurrently at the canonical path in charge over an orphaned claim', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-eexist');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            const claimPath = `${fixture.receiptPath}.claim-b1b4c5d6-e7f8-4a90-a3b4-c5d6e7f8a9b0`;
            writeFileSync(claimPath, `${JSON.stringify(fixture.receipt, null, 2)}\n`);
            const concurrentReceipt: GuardFailureReceipt = {
                ...fixture.receipt,
                args: ['test:run', 'newer.spec.ts'],
                failedAt: '2026-10-01T13:00:00.000Z',
            };
            const receiptPath = fixture.receiptPath;
            const concurrentLink: typeof linkSync = () => {
                writeFileSync(receiptPath, JSON.stringify(concurrentReceipt));
                throw Object.assign(new Error('EEXIST: file already exists, link'), { code: 'EEXIST' });
            };
            const logs: string[] = [];
            let replayedArgs: string[] | undefined;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async (input) => {
                        replayedArgs = input.args;
                        return fakeResult({ code: 0 });
                    },
                    recoverReadPorts: { linkSync: concurrentLink },
                    log: (message) => logs.push(message),
                });

                expect(code).toBe(0);
                // The concurrently installed receipt drove the recovery, not the orphan's bytes.
                expect(replayedArgs).toEqual(concurrentReceipt.args);
                expect(logs).not.toContain(
                    `guard: restored an orphaned guard-failure receipt for lane ${fixture.laneName} from ${claimPath}`
                );
                // The superseded claim is cleaned up only once the canonical receipt is in charge.
                expect(existsSync(claimPath)).toBe(false);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves a newer receipt recorded during an adopted recovery replay instead of clearing it', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-adopt-newer');
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const claimPath = `${fixture.receiptPath}.claim-c2d3e4f5-a6b7-4c8d-9e0f-1a2b3c4d5e6f`;
            renameSync(fixture.receiptPath, claimPath);
            const newerReceipt: GuardFailureReceipt = {
                ...fixture.receipt,
                args: ['test:run', 'newer.spec.ts'],
                failedAt: '2026-10-01T14:00:00.000Z',
            };
            const errors: string[] = [];

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        // A concurrent writer records a newer receipt at the canonical path during
                        // the replay window; the adopted receipt is no longer what is on disk.
                        writeGuardFailureReceipt(fixture.repoRoot, newerReceipt);
                        return fakeResult({ code: 0 });
                    },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(errors).toContain(
                    `guard: recovery succeeded but the guard-failure receipt changed for lane ${fixture.laneName}; preserving the current receipt`
                );
                expect(readGuardFailureReceipt(fixture.repoRoot, fixture.laneName)).toEqual(newerReceipt);
                // Only the preserved canonical receipt remains; no claim files are left behind.
                expect(readdirSync(fixture.receiptsDir)).toEqual([`${fixture.laneName}.json`]);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('leaves an orphaned claim recoverable when the adoption restore link fails', async () => {
            const fixture = createStoppedLaneFixture('recover-orphan-link-fails');
            mkdirSync(fixture.receiptsDir, { recursive: true });
            const claimPath = `${fixture.receiptPath}.claim-d3e4f5a6-b7c8-4d9e-8f0a-1b2c3d4e5f6a`;
            const claimBytes = `${JSON.stringify(fixture.receipt, null, 2)}\n`;
            writeFileSync(claimPath, claimBytes);
            const errors: string[] = [];
            const failingLink: typeof linkSync = () => {
                throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
            };
            let commandRan = false;

            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    runCommand: async () => {
                        commandRan = true;
                        return fakeResult({ code: 0 });
                    },
                    recoverReadPorts: { linkSync: failingLink },
                    error: (message) => errors.push(message),
                });

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('could not restore the orphaned guard-failure receipt claim');
                expect(errors[0]).toContain(claimPath);
                expect(errors[0]).toContain('EPERM: operation not permitted, link');
                // The claim's bytes survive so a later recovery can adopt the stranded obligation.
                expect(readFileSync(claimPath, 'utf8')).toBe(claimBytes);
                expect(existsSync(fixture.receiptPath)).toBe(false);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('replays every recorded lint target after an explicit missing-file replacement', async () => {
            const repoRoot = fixtureRoot('recover-renamed-lint-target');
            const laneName = 'agent-105-renamed-lint-target';
            const worktreePath = join(repoRoot, '.agents', 'worktrees', laneName);
            const oldTarget = 'src/models/oldInput.ts';
            const newTarget = 'src/useCases/oldInput.ts';
            const otherOldTarget = 'src/models/otherInput.ts';
            const otherNewTarget = 'src/useCases/otherInput.ts';
            const retainedTarget = 'scripts/resourceGuard.ts';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/105/renamed-lint-target',
                headSha: '8989898989898989898989898989898989898989',
                worktreePath,
            };
            mkdirSync(join(worktreePath, 'src', 'useCases'), { recursive: true });
            mkdirSync(join(worktreePath, 'scripts'), { recursive: true });
            writeFileSync(
                join(worktreePath, 'package.json'),
                JSON.stringify({ name: 'guard-recover-renamed-lint-target', private: true })
            );
            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha: lane.headSha,
                failedAt: '2026-09-20T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['lint', oldTarget, retainedTarget, otherOldTarget, '--fix'],
                cwd: realpathSync(worktreePath),
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeFileSync(join(worktreePath, newTarget), 'export {}');
            writeFileSync(join(worktreePath, otherNewTarget), 'export {}');
            writeFileSync(join(worktreePath, retainedTarget), 'export {}');
            writeGuardFailureReceipt(repoRoot, receipt);

            let capturedArgs: string[] | undefined;
            const logs: string[] = [];
            try {
                const code = await runGuardCli(
                    [
                        '--recover',
                        '--replace-lint-target',
                        `${oldTarget}=${newTarget}`,
                        '--replace-lint-target',
                        `${otherOldTarget}=${otherNewTarget}`,
                    ],
                    {
                        cwd: worktreePath,
                        detectLane: () => lane,
                        runCommand: async (input) => {
                            capturedArgs = input.args;
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                        log: (message) => logs.push(message),
                    }
                );

                expect(code).toBe(0);
                expect(capturedArgs).toEqual(['lint', newTarget, retainedTarget, otherNewTarget, '--fix']);
                expect(readGuardFailureReceipt(repoRoot, laneName)).toBeUndefined();
                expect(logs).toContain(`guard: recovery lint target '${oldTarget}' -> '${newTarget}'`);
                expect(logs).toContain(`guard: recovery lint target '${otherOldTarget}' -> '${otherNewTarget}'`);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it.each<{
            label: string;
            arrange: (fixture: LintRecoveryFixture) => string[];
        }>([
            {
                label: 'still-existing-old',
                arrange: (fixture) => {
                    writeFileSync(join(fixture.worktreePath, fixture.oldTarget), 'export {}');
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'package-manifest-directory',
                arrange: (fixture) => {
                    rmSync(join(fixture.worktreePath, 'package.json'));
                    mkdirSync(join(fixture.worktreePath, 'package.json'));
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'missing-new',
                arrange: (fixture) => {
                    rmSync(join(fixture.worktreePath, fixture.newTarget));
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'directory-new',
                arrange: (fixture) => {
                    rmSync(join(fixture.worktreePath, fixture.newTarget));
                    mkdirSync(join(fixture.worktreePath, fixture.newTarget));
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'traversal-old',
                arrange: (fixture) => {
                    fixture.receipt.args = ['lint', '../oldInput.ts', fixture.retainedTarget];
                    return [`../oldInput.ts=${fixture.newTarget}`];
                },
            },
            {
                label: 'absolute-new-outside-lane',
                arrange: (fixture) => {
                    const outside = join(fixture.repoRoot, 'outside.ts');
                    writeFileSync(outside, 'export {}');
                    return [`${fixture.oldTarget}=${outside}`];
                },
            },
            {
                label: 'symlink-new-escape',
                arrange: (fixture) => {
                    const outside = join(fixture.repoRoot, 'outside.ts');
                    writeFileSync(outside, 'export {}');
                    rmSync(join(fixture.worktreePath, fixture.newTarget));
                    symlinkSync(outside, join(fixture.worktreePath, fixture.newTarget));
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'glob-old',
                arrange: (fixture) => {
                    fixture.receipt.args = ['lint', 'src/models/*.ts', fixture.retainedTarget];
                    return [`src/models/*.ts=${fixture.newTarget}`];
                },
            },
            {
                label: 'flag-old',
                arrange: (fixture) => {
                    fixture.receipt.args = ['lint', '-old.ts', fixture.retainedTarget];
                    return [`-old.ts=${fixture.newTarget}`];
                },
            },
            {
                label: 'unrecorded-old',
                arrange: (fixture) => [`src/models/unrelated.ts=${fixture.newTarget}`],
            },
            {
                label: 'non-lint-receipt',
                arrange: (fixture) => {
                    fixture.receipt.args = ['test:run', fixture.oldTarget];
                    return [`${fixture.oldTarget}=${fixture.newTarget}`];
                },
            },
            {
                label: 'duplicate-old-mapping',
                arrange: (fixture) => [
                    `${fixture.oldTarget}=${fixture.newTarget}`,
                    `${fixture.oldTarget}=${fixture.newTarget}`,
                ],
            },
            {
                label: 'new-aliases-retained-target',
                arrange: (fixture) => [`${fixture.oldTarget}=${fixture.retainedTarget}`],
            },
            {
                label: 'different-extension',
                arrange: (fixture) => {
                    const differentExtension = 'src/useCases/oldInput.tsx';
                    writeFileSync(join(fixture.worktreePath, differentExtension), 'export {}');
                    return [`${fixture.oldTarget}=${differentExtension}`];
                },
            },
        ])('rejects invalid lint-target recovery mapping: $label', async ({ label, arrange }) => {
            const fixture = createLintRecoveryFixture(`invalid-${label}`);
            const mappings = arrange(fixture);
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');
            let commandRan = false;
            const errors: string[] = [];

            try {
                const code = await runGuardCli(
                    ['--recover', ...mappings.flatMap((mapping) => ['--replace-lint-target', mapping])],
                    {
                        cwd: fixture.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => {
                            commandRan = true;
                            return fakeResult({ code: 0 });
                        },
                        assertModulesPreflight: () => undefined,
                        error: (message) => errors.push(message),
                    }
                );

                expect(code).toBe(1);
                expect(commandRan).toBe(false);
                expect(errors[0]).toContain('--replace-lint-target');
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('keeps the original receipt byte-identical when remapped lint recovery fails', async () => {
            const fixture = createLintRecoveryFixture('mapped-failure');
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: fixture.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () =>
                            fakeResult({
                                code: 1,
                                reason: 'memory',
                                peakRssBytes: 6 * 1024 ** 3,
                                durationMs: 1500,
                            }),
                        assertModulesPreflight: () => undefined,
                    }
                );

                expect(code).toBe(1);
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('keeps the original receipt byte-identical when remapped lint recovery stops with code zero', async () => {
            const fixture = createLintRecoveryFixture('mapped-stop-code-zero');
            writeGuardFailureReceipt(fixture.repoRoot, fixture.receipt);
            const receiptPath = guardFailureReceiptPath(fixture.repoRoot, fixture.lane.laneName);
            const originalReceipt = readFileSync(receiptPath, 'utf8');

            try {
                const code = await runGuardCli(
                    ['--recover', '--replace-lint-target', `${fixture.oldTarget}=${fixture.newTarget}`],
                    {
                        cwd: fixture.worktreePath,
                        detectLane: () => fixture.lane,
                        runCommand: async () => fakeResult({ code: 0, reason: 'memory' }),
                        assertModulesPreflight: () => undefined,
                    }
                );

                expect(code).toBe(1);
                expect(readFileSync(receiptPath, 'utf8')).toBe(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('migrates attested legacy cwd identity when an ordinary recovery resource-stops', async () => {
            const repoRoot = fixtureRoot('recover-fail');
            const laneName = 'agent-106-recover-fail';
            const headSha = '9999999999999999999999999999999999999999';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/106/recover-fail',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                profile: 'focused',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            const errors: string[] = [];
            let childCwd: string | undefined;

            try {
                const code = await runGuardCli(['--recover', '--original-cwd', lane.worktreePath], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async (input) => {
                        childCwd = input.cwd;
                        return fakeResult({
                            code: 1,
                            reason: 'memory',
                            peakRssBytes: 5.8 * 1024 ** 3,
                            maxRssBytes: 4 * 1024 ** 3,
                            durationMs: 1500,
                        });
                    },
                    error: (msg) => errors.push(msg),
                });

                expect(code).toBe(1);
                const updated = readGuardFailureReceipt(repoRoot, laneName);
                expect(updated).toBeDefined();
                expect(updated?.peakRssBytes).toBe(5.8 * 1024 ** 3);
                expect(updated?.cwd).toBe(realpathSync(lane.worktreePath));
                expect(updated?.command).toBe(receipt.command);
                expect(updated?.args).toEqual(receipt.args);
                expect(childCwd).toBe(realpathSync(lane.worktreePath));
                expect(errors).toContain(`guard: recovery failed; lane ${laneName} remains stopped`);
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('uses receipt profile by default and respects explicit --profile on --recover', async () => {
            const repoRoot = fixtureRoot('recover-profile');
            const laneName = 'agent-107-recover-profile';
            const headSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
            const lane: DetectedLane = {
                primaryRoot: repoRoot,
                laneName,
                branch: 'agent/107/recover-profile',
                headSha,
                worktreePath: join(repoRoot, '.agents', 'worktrees', laneName),
            };
            mkdirSync(lane.worktreePath, { recursive: true });

            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: laneName,
                branch: lane.branch,
                headSha,
                failedAt: '2026-09-07T12:00:00.000Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run', 'heavy.spec.ts'],
                cwd: realpathSync(lane.worktreePath),
                profile: 'broad',
                peakRssBytes: 5 * 1024 ** 3,
                maxRssBytes: 4 * 1024 ** 3,
                durationMs: 1200,
            };
            writeGuardFailureReceipt(repoRoot, receipt);

            let capturedProfile: ResourceProfile | undefined;
            try {
                await runGuardCli(['--recover'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async (input) => {
                        capturedProfile = input.profile;
                        return fakeResult({ code: 0 });
                    },
                });
                expect(capturedProfile).toBe('broad');

                writeGuardFailureReceipt(repoRoot, { ...receipt, profile: 'focused' });

                await runGuardCli(['--recover', '--profile', 'extended'], {
                    cwd: lane.worktreePath,
                    detectLane: () => lane,
                    runCommand: async (input) => {
                        capturedProfile = input.profile;
                        return fakeResult({ code: 0 });
                    },
                });
                expect(capturedProfile).toBe('extended');
            } finally {
                rmSync(repoRoot, { recursive: true, force: true });
            }
        });

        it('preserves the stored receipt when --recover is refused before start for disk pressure', async () => {
            const fixture = staleReceiptLane('recover-admission-pressure', ['test:run', 'test.spec.ts']);
            const originalReceipt: GuardFailureReceipt = {
                ...fixture.receipt,
                census: 'original census',
            };
            writeGuardFailureReceipt(fixture.repoRoot, originalReceipt);
            try {
                const code = await runGuardCli(['--recover'], {
                    cwd: fixture.lane.worktreePath,
                    detectLane: () => fixture.lane,
                    assertModulesPreflight: () => undefined,
                    runCommand: async () =>
                        fakeResult({
                            code: null,
                            reason: 'pressure',
                            refusedBeforeStart: true,
                            durationMs: 0,
                        }),
                    log: () => undefined,
                    error: () => undefined,
                });

                expect(code).toBe(1);
                const stored = readGuardFailureReceipt(fixture.repoRoot, fixture.laneName);
                expect(stored).toEqual(originalReceipt);
            } finally {
                rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        });

        it('rejects a fractional inherited SOURDAW_GUARD_DISK_RESERVE_MIB before starting the command', async () => {
            await expect(
                runGuardedCommand({
                    command: process.execPath,
                    args: ['-e', ''],
                    profile: 'focused',
                    env: { ...process.env, SOURDAW_GUARD_DISK_RESERVE_MIB: '1.5' },
                })
            ).rejects.toThrow('disk reserve SOURDAW_GUARD_DISK_RESERVE_MIB must be a positive safe integer MiB count');
        });
    });
});

describe('guard before node_modules exists', { timeout: GUARDED_CASE_TIMEOUT_MS }, () => {
    it('imports only node builtins or relative paths in resourceGuard closure', () => {
        const repositoryRoot = join(import.meta.dirname, '..', '..');
        const closure = collectRelativeImportClosure(repositoryRoot, 'scripts/resourceGuard.ts');
        expect(closure.length).toBeGreaterThan(1);
        for (const file of closure) {
            const content = readFileSync(join(repositoryRoot, file), 'utf8');
            const { specifiers, computedDynamic } = inspectModuleSpecifiers(file, content);
            expect(computedDynamic, file).toEqual([]);
            for (const spec of specifiers) {
                expect(spec.startsWith('node:') || spec.startsWith('.')).toBe(true);
            }
        }
    });

    it('resolves pnpm script name and max RSS bytes for pnpm install --offline --frozen-lockfile', () => {
        expect(pnpmScriptName('pnpm', ['install', '--offline', '--frozen-lockfile'])).toBe('install');
        expect(
            resolveDefaultMaxRssBytes({
                profile: 'focused',
                command: 'pnpm',
                args: ['install', '--offline', '--frozen-lockfile'],
            })
        ).toBe(2304 * 1024 ** 2);
    });

    it('runs guard CLI and --recover via real Node without node_modules existing in temp fixture', () => {
        const sandbox = realpathSync(
            mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'sourdaw-guard-no-modules-'))
        );
        try {
            const primary = join(sandbox, 'repo');
            const home = join(sandbox, 'home');
            const resourceRoot = join(sandbox, 'resource-root');
            const tempDir = join(sandbox, 'tmp');
            mkdirSync(primary, { recursive: true });
            mkdirSync(home, { recursive: true });
            mkdirSync(resourceRoot, { recursive: true });
            mkdirSync(tempDir, { recursive: true });

            const repositoryRoot = join(import.meta.dirname, '..', '..');
            const closure = collectRelativeImportClosure(repositoryRoot, 'scripts/resourceGuard.ts');
            for (const file of closure) {
                const destination = join(primary, file);
                mkdirSync(dirname(destination), { recursive: true });
                writeFileSync(destination, readFileSync(join(repositoryRoot, file), 'utf8'));
            }
            writeFileSync(
                join(primary, 'package.json'),
                JSON.stringify({ name: 'no-modules-fixture', private: true, type: 'module' })
            );
            writeFileSync(join(primary, 'pnpm-workspace.yaml'), 'packages:\n  - .\nverifyDepsBeforeRun: error\n');

            const gitEnv: NodeJS.ProcessEnv = {
                ...process.env,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
            };
            execFileSync('git', ['init', '-b', 'main'], { cwd: primary, env: gitEnv });
            execFileSync('git', ['config', 'user.name', 'Fixture'], { cwd: primary, env: gitEnv });
            execFileSync('git', ['config', 'user.email', 'fixture@example.test'], { cwd: primary, env: gitEnv });
            execFileSync('git', ['add', '.'], { cwd: primary, env: gitEnv });
            execFileSync('git', ['commit', '-m', 'chore: base'], { cwd: primary, env: gitEnv });

            execFileSync('git', ['worktree', 'add', '-b', 'fix/no-modules', '.agents/worktrees/fix--no-modules'], {
                cwd: primary,
                env: gitEnv,
            });
            execFileSync(
                'git',
                ['worktree', 'lock', '--reason', 'active:sourdaw-author', '.agents/worktrees/fix--no-modules'],
                { cwd: primary, env: gitEnv }
            );

            const lane = join(primary, '.agents', 'worktrees', 'fix--no-modules');
            expect(existsSync(join(lane, 'node_modules'))).toBe(false);
            expect(existsSync(join(primary, 'node_modules'))).toBe(false);

            const isolatedEnv: NodeJS.ProcessEnv = {
                ...process.env,
                SOURDAW_RESOURCE_ROOT: resourceRoot,
                HOME: home,
                TMPDIR: tempDir,
                TMP: tempDir,
                TEMP: tempDir,
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1',
            };
            delete isolatedEnv.SOURDAW_RESOURCE_SESSION;
            delete isolatedEnv.SOURDAW_PROCESS_SESSION;

            execFileSync(
                process.execPath,
                [
                    'scripts/resourceGuard.ts',
                    '--profile',
                    'focused',
                    '--max-rss-mib',
                    '512',
                    '--',
                    process.execPath,
                    '-e',
                    "process.getBuiltinModule('node:fs').writeFileSync('ran.txt', 'ok')",
                ],
                { cwd: lane, env: isolatedEnv, encoding: 'utf8' }
            );
            expect(readFileSync(join(lane, 'ran.txt'), 'utf8')).toBe('ok');

            const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
                cwd: lane,
                env: isolatedEnv,
                encoding: 'utf8',
            }).trim();
            writeGuardFailureReceipt(primary, {
                version: 1,
                lane: 'fix--no-modules',
                branch: 'fix/no-modules',
                headSha,
                failedAt: '2026-12-14T00:00:00.000Z',
                reason: 'memory',
                command: process.execPath,
                args: ['-e', "process.getBuiltinModule('node:fs').writeFileSync('recovered.txt', 'ok')"],
                cwd: lane,
                profile: 'focused',
                peakRssBytes: 600 * 1024 ** 2,
                maxRssBytes: 512 * 1024 ** 2,
                durationMs: 100,
            });

            execFileSync(process.execPath, ['scripts/resourceGuard.ts', '--recover'], {
                cwd: lane,
                env: isolatedEnv,
                encoding: 'utf8',
            });
            expect(readFileSync(join(lane, 'recovered.txt'), 'utf8')).toBe('ok');
            expect(readGuardFailureReceipt(primary, 'fix--no-modules')).toBeUndefined();
        } finally {
            rmSync(sandbox, { recursive: true, force: true });
        }
    });
});

function restoreEnvVar(name: string, value: string | undefined): void {
    if (value === undefined) {
        delete process.env[name];
        return;
    }
    process.env[name] = value;
}

describe('shared admission root', () => {
    it('strips trailing slashes and preserves root for darwin', () => {
        expect(
            defaultAdmissionRoot({
                platform: 'darwin',
                readDarwinUserTempDir: () => ({ status: 0, stdout: '/var/folders/ab/cd/T///\n' }),
            })
        ).toBe('/var/folders/ab/cd/T');
        expect(
            defaultAdmissionRoot({
                platform: 'darwin',
                readDarwinUserTempDir: () => ({ status: 0, stdout: '///\n' }),
            })
        ).toBe('/');
        expect(
            defaultAdmissionRoot({
                platform: 'darwin',
                readDarwinUserTempDir: () => ({ status: 0, stdout: '/' }),
            })
        ).toBe('/');
    });

    it.each([
        ['non-zero status', { status: 1, stdout: '/var/folders/ab/cd/T\n' }],
        ['error present', { status: 0, stdout: '/var/folders/ab/cd/T\n', error: new Error('ENOENT') }],
        ['non-string stdout', { status: 0, stdout: null }],
        ['empty output', { status: 0, stdout: '   \n' }],
        ['non-absolute path', { status: 0, stdout: 'relative/path\n' }],
        ['embedded NUL', { status: 0, stdout: '/tmp/a\0b' }],
        ['embedded CR', { status: 0, stdout: '/tmp/a\rb' }],
        ['embedded LF', { status: 0, stdout: '/tmp/a\nb' }],
    ])('throws on invalid darwin DARWIN_USER_TEMP_DIR (%s)', (_label, result) => {
        expect(() =>
            defaultAdmissionRoot({
                platform: 'darwin',
                readDarwinUserTempDir: () => result,
            })
        ).toThrow(/cannot determine shared macOS admission root/);
    });

    it('returns /tmp on linux regardless of TMPDIR, TMP, and TEMP', () => {
        expect(
            defaultAdmissionRoot({
                platform: 'linux',
                env: {
                    TMPDIR: '/custom/tmpdir',
                    TMP: '/custom/tmp',
                    TEMP: '/custom/temp',
                },
            })
        ).toBe('/tmp');
    });

    it('prefers LOCALAPPDATA, then SystemRoot, then windir on win32 and throws when unset', () => {
        expect(
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
                    SystemRoot: 'C:\\Windows',
                    windir: 'C:\\WinAlt',
                    TMPDIR: 'D:\\override',
                    TMP: 'D:\\override',
                    TEMP: 'D:\\override',
                },
            })
        ).toBe(win32.join('C:\\Users\\Alice\\AppData\\Local', 'Temp'));

        expect(
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: '',
                    SystemRoot: 'C:\\Windows',
                    windir: 'C:\\WinAlt',
                    TMPDIR: 'D:\\override',
                },
            })
        ).toBe(win32.join('C:\\Windows', 'Temp'));

        expect(
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    windir: 'C:\\WinAlt',
                    TMP: 'D:\\override',
                },
            })
        ).toBe(win32.join('C:\\WinAlt', 'Temp'));

        expect(() =>
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    TMPDIR: 'D:\\override',
                    TMP: 'D:\\override',
                    TEMP: 'D:\\override',
                },
            })
        ).toThrow(/LOCALAPPDATA, SystemRoot, and windir/);

        expect(
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: '   ',
                    SystemRoot: 'rel\\dir',
                    windir: 'C:\\Windows',
                },
            })
        ).toBe(win32.join('C:\\Windows', 'Temp'));

        expect(
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: 'C:\\a\nb',
                    SystemRoot: '',
                    windir: 'C:\\WinAlt',
                },
            })
        ).toBe(win32.join('C:\\WinAlt', 'Temp'));

        expect(() =>
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: '   ',
                    SystemRoot: 'rel\\dir',
                    windir: 'C:\\a\nb',
                },
            })
        ).toThrow(/LOCALAPPDATA, SystemRoot, and windir/);

        expect(() =>
            defaultAdmissionRoot({
                platform: 'win32',
                env: {
                    LOCALAPPDATA: '\\temp',
                    SystemRoot: '/temp',
                    windir: 'C:\\a\tb',
                },
            })
        ).toThrow(/LOCALAPPDATA, SystemRoot, and windir/);
    });

    it('ignores TMPDIR, TMP, and TEMP on the current host', () => {
        const dirA = fixtureRoot('host-root-a');
        const dirB = fixtureRoot('host-root-b');
        const saved = {
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;
            const rootA = defaultAdmissionRoot();

            process.env.TMPDIR = dirB;
            process.env.TMP = dirB;
            process.env.TEMP = dirB;
            const rootB = defaultAdmissionRoot();

            expect(rootA).toBe(rootB);
            expect(rootA).not.toBe(dirA);
            expect(rootA).not.toBe(dirB);
            expect(rootA.startsWith(`${dirA}${sep}`)).toBe(false);
            expect(rootA.startsWith(`${dirB}${sep}`)).toBe(false);
        } finally {
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    });

    it('uses SOURDAW_RESOURCE_ROOT for lock and session when root is omitted', async () => {
        const explicitRoot = fixtureRoot('explicit-admission');
        const dirA = fixtureRoot('override-a');
        const dirB = fixtureRoot('override-b');
        const saved = {
            [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
            [RESOURCE_SESSION_ENV]: process.env[RESOURCE_SESSION_ENV],
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            process.env[RESOURCE_ROOT_ENV] = explicitRoot;
            delete process.env[RESOURCE_SESSION_ENV];

            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;
            const lock = acquireResourceLock({ command: 'shared admission test' });
            try {
                expect(lock.path.startsWith(`${explicitRoot}${sep}`)).toBe(true);
            } finally {
                lock.release();
            }

            process.env.TMPDIR = dirB;
            process.env.TMP = dirB;
            process.env.TEMP = dirB;
            const session = await enterResourceSession({
                availableMemoryBytes: abundantMemoryBytes,
                requiredRssBytes: 256 * 1024 ** 2,
                command: 'shared admission test',
            });
            try {
                expect(session.root).toBe(explicitRoot);
                expect(session.reservationPath.startsWith(`${explicitRoot}${sep}`)).toBe(true);
                expect(existsSync(session.reservationPath)).toBe(true);
            } finally {
                session.release();
            }

            expect(readdirSync(dirA)).toEqual([]);
            expect(readdirSync(dirB)).toEqual([]);
        } finally {
            restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
            restoreEnvVar(RESOURCE_SESSION_ENV, saved[RESOURCE_SESSION_ENV]);
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(explicitRoot, { recursive: true, force: true });
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    });

    it('shares acquireResourceLock across TMPDIR overrides when SOURDAW_RESOURCE_ROOT is unset', () => {
        const sharedDir = fixtureRoot('shared-lock');
        const dirA = fixtureRoot('lock-tmpdir-a');
        const dirB = fixtureRoot('lock-tmpdir-b');
        const admissionRootPorts = {
            platform: 'darwin' as const,
            readDarwinUserTempDir: () => ({ status: 0, stdout: `${sharedDir}/\n` }),
        };
        const saved = {
            [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            delete process.env[RESOURCE_ROOT_ENV];

            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;
            const first = acquireResourceLock({ command: 'shared lock a', admissionRootPorts });
            try {
                expect(first.path).toBe(join(sharedDir, 'sourdaw-validation.lock'));

                process.env.TMPDIR = dirB;
                process.env.TMP = dirB;
                process.env.TEMP = dirB;
                expect(() => acquireResourceLock({ command: 'shared lock b', admissionRootPorts })).toThrow(
                    /validation is busy/
                );
            } finally {
                first.release();
            }

            expect(readdirSync(dirA)).toEqual([]);
            expect(readdirSync(dirB)).toEqual([]);
        } finally {
            restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(sharedDir, { recursive: true, force: true });
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    });

    it('shares enterResourceSession waiter coordination across TMPDIR overrides when SOURDAW_RESOURCE_ROOT is unset', async () => {
        const sharedDir = fixtureRoot('shared-session');
        const dirA = fixtureRoot('session-tmpdir-a');
        const dirB = fixtureRoot('session-tmpdir-b');
        const admissionRootPorts = {
            platform: 'darwin' as const,
            readDarwinUserTempDir: () => ({ status: 0, stdout: `${sharedDir}/\n` }),
        };
        const requiredRssBytes = 512 * 1024 ** 2;
        const saved = {
            [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
            [RESOURCE_SESSION_ENV]: process.env[RESOURCE_SESSION_ENV],
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            delete process.env[RESOURCE_ROOT_ENV];
            delete process.env[RESOURCE_SESSION_ENV];

            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;
            const first = await enterResourceSession({
                admissionRootPorts,
                requiredRssBytes,
                availableMemoryBytes: requiredRssBytes + 64 * 1024 ** 2,
                memoryReserveBytes: 0,
                activeRssSampler: () => 0,
                waitIntervalMs: 10,
                command: 'shared session a',
            });
            let secondWaited = false;
            let second: Awaited<ReturnType<typeof enterResourceSession>> | undefined;
            try {
                expect(first.root).toBe(sharedDir);
                expect(existsSync(first.reservationPath)).toBe(true);

                process.env.TMPDIR = dirB;
                process.env.TMP = dirB;
                process.env.TEMP = dirB;
                second = await enterResourceSession({
                    admissionRootPorts,
                    requiredRssBytes,
                    availableMemoryBytes: requiredRssBytes + 64 * 1024 ** 2,
                    memoryReserveBytes: 0,
                    activeRssSampler: () => 0,
                    waitIntervalMs: 10,
                    command: 'shared session b',
                    onWait: () => {
                        secondWaited = true;
                        first.release();
                    },
                });
                expect(secondWaited).toBe(true);
                expect(second.root).toBe(sharedDir);
                expect(second.reservationPath.startsWith(`${sharedDir}${sep}`)).toBe(true);
            } finally {
                second?.release();
                first.release();
            }

            expect(readdirSync(dirA)).toEqual([]);
            expect(readdirSync(dirB)).toEqual([]);
        } finally {
            restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
            restoreEnvVar(RESOURCE_SESSION_ENV, saved[RESOURCE_SESSION_ENV]);
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(sharedDir, { recursive: true, force: true });
            rmSync(dirA, { recursive: true, force: true });
            rmSync(dirB, { recursive: true, force: true });
        }
    });

    it('leaves admissionRoot undefined in runGuardCli when SOURDAW_RESOURCE_ROOT is unset', async () => {
        const dirA = fixtureRoot('cli-no-root');
        const saved = {
            [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            delete process.env[RESOURCE_ROOT_ENV];
            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;

            let seenAdmissionRoot: string | undefined = 'sentinel';
            const errors: string[] = [];
            const code = await runGuardCli(['--', 'pnpm', 'test:run', 'x.spec.ts'], {
                detectLane: () => undefined,
                assertModulesPreflight: () => undefined,
                runCommand: async (input) => {
                    seenAdmissionRoot = input.admissionRoot;
                    return {
                        code: 0,
                        signal: null,
                        durationMs: 1,
                        peakRssBytes: 0,
                        maxRssBytes: input.maxRssBytes ?? 0,
                        output: '',
                        omittedBytes: 0,
                    };
                },
                log: () => undefined,
                error: (line) => errors.push(line),
            });
            expect(code, errors.join('\n')).toBe(0);
            expect(seenAdmissionRoot).toBeUndefined();
            expect(readdirSync(dirA)).toEqual([]);
        } finally {
            restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(dirA, { recursive: true, force: true });
        }
    });

    it(
        'isolates child temp dirs while using SOURDAW_RESOURCE_ROOT across TMPDIR overrides',
        { timeout: 30_000 },
        async () => {
            const sharedDir = fixtureRoot('guarded-shared');
            const dirA = fixtureRoot('guarded-tmpdir-a');
            const dirB = fixtureRoot('guarded-tmpdir-b');
            const probe = [
                "const fs = process.getBuiltinModule('node:fs');",
                "const os = process.getBuiltinModule('node:os');",
                "const path = process.getBuiltinModule('node:path');",
                'const resourceRoot = process.env.SOURDAW_RESOURCE_ROOT;',
                'const sessionToken = process.env.SOURDAW_RESOURCE_SESSION;',
                "const reservationExists = resourceRoot && sessionToken ? fs.existsSync(path.join(resourceRoot, 'sourdaw-validation.reservations', `${sessionToken}.json`)) : false;",
                'console.log(JSON.stringify({',
                '  resourceRoot,',
                '  reservationExists,',
                '  tmpdir: process.env.TMPDIR,',
                '  tmp: process.env.TMP,',
                '  temp: process.env.TEMP,',
                '  osTmpdir: os.tmpdir(),',
                '}));',
            ].join(' ');
            const saved = {
                [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
                [RESOURCE_SESSION_ENV]: process.env[RESOURCE_SESSION_ENV],
                SOURDAW_PROCESS_SESSION: process.env.SOURDAW_PROCESS_SESSION,
                TMPDIR: process.env.TMPDIR,
                TMP: process.env.TMP,
                TEMP: process.env.TEMP,
            };

            const runWithTempDir = async (tempDir: string) => {
                process.env[RESOURCE_ROOT_ENV] = sharedDir;
                delete process.env[RESOURCE_SESSION_ENV];
                delete process.env.SOURDAW_PROCESS_SESSION;
                process.env.TMPDIR = tempDir;
                process.env.TMP = tempDir;
                process.env.TEMP = tempDir;

                const result = await runGuardedCommand({
                    command: process.execPath,
                    args: ['-e', probe],
                    profile: 'focused',
                    storageRoot: join(sharedDir, 'storage'),
                    availableMemoryBytes: abundantMemoryBytes,
                    maxRssBytes: 512 * 1024 ** 2,
                    showOutput: false,
                });
                expect(result.code, `output: ${result.output}`).toBe(0);
                const lines = result.output
                    .split('\n')
                    .map((line) => line.trim())
                    .filter((line) => line.startsWith('{'));
                const lastLine = lines.at(-1);
                if (lastLine === undefined) {
                    throw new Error('missing probe JSON output');
                }
                const parsed: unknown = JSON.parse(lastLine);
                if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
                    throw new Error('probe JSON output must be an object');
                }
                const record = parsed as Record<string, unknown>;
                if (typeof record.reservationExists !== 'boolean' || typeof record.osTmpdir !== 'string') {
                    throw new TypeError('probe JSON output missing required fields');
                }
                return {
                    resourceRoot: typeof record.resourceRoot === 'string' ? record.resourceRoot : undefined,
                    reservationExists: record.reservationExists,
                    tmpdir: typeof record.tmpdir === 'string' ? record.tmpdir : undefined,
                    tmp: typeof record.tmp === 'string' ? record.tmp : undefined,
                    temp: typeof record.temp === 'string' ? record.temp : undefined,
                    osTmpdir: record.osTmpdir,
                };
            };

            try {
                const first = await runWithTempDir(dirA);
                const second = await runWithTempDir(dirB);

                expect(first.resourceRoot).toBe(sharedDir);
                expect(second.resourceRoot).toBe(sharedDir);
                expect(first.reservationExists).toBe(true);
                expect(second.reservationExists).toBe(true);

                expect(readdirSync(dirA)).toEqual([]);
                expect(readdirSync(dirB)).toEqual([]);

                for (const run of [first, second]) {
                    expect(run.tmpdir).toBe(run.osTmpdir);
                    expect(run.tmp).toBe(run.osTmpdir);
                    expect(run.temp).toBe(run.osTmpdir);
                    expect(run.osTmpdir).not.toBe(dirA);
                    expect(run.osTmpdir).not.toBe(dirB);
                    expect(run.osTmpdir).not.toBe(sharedDir);
                }
                expect(first.osTmpdir).not.toBe(second.osTmpdir);
            } finally {
                restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
                restoreEnvVar(RESOURCE_SESSION_ENV, saved[RESOURCE_SESSION_ENV]);
                restoreEnvVar('SOURDAW_PROCESS_SESSION', saved.SOURDAW_PROCESS_SESSION);
                restoreEnvVar('TMPDIR', saved.TMPDIR);
                restoreEnvVar('TMP', saved.TMP);
                restoreEnvVar('TEMP', saved.TEMP);
                rmSync(sharedDir, { recursive: true, force: true });
                rmSync(dirA, { recursive: true, force: true });
                rmSync(dirB, { recursive: true, force: true });
            }
        }
    );

    it('validates explicit empty or whitespace admission roots and falls through on empty env', () => {
        const sharedDir = fixtureRoot('empty-env-shared');
        const portsRoot = fixtureRoot('ports-env-root');
        const dirA = fixtureRoot('empty-env-a');
        const admissionRootPorts = {
            platform: 'darwin' as const,
            readDarwinUserTempDir: () => ({ status: 0, stdout: `${sharedDir}/\n` }),
        };
        const saved = {
            [RESOURCE_ROOT_ENV]: process.env[RESOURCE_ROOT_ENV],
            TMPDIR: process.env.TMPDIR,
            TMP: process.env.TMP,
            TEMP: process.env.TEMP,
        };
        try {
            process.env.TMPDIR = dirA;
            process.env.TMP = dirA;
            process.env.TEMP = dirA;

            process.env[RESOURCE_ROOT_ENV] = '';
            const lock = acquireResourceLock({ command: 'empty env root', admissionRootPorts });
            try {
                expect(lock.path).toBe(join(sharedDir, 'sourdaw-validation.lock'));
            } finally {
                lock.release();
            }
            expect(readdirSync(dirA)).toEqual([]);

            process.env[RESOURCE_ROOT_ENV] = '   ';
            expect(() => acquireResourceLock({ command: 'whitespace env root', admissionRootPorts })).toThrow(
                /whitespace-only/
            );

            delete process.env[RESOURCE_ROOT_ENV];
            expect(() => acquireResourceLock({ root: '', command: 'empty explicit root' })).toThrow(
                /must not be empty/
            );
            expect(() => acquireResourceLock({ root: '   ', command: 'whitespace explicit root' })).toThrow(
                /whitespace-only/
            );

            process.env[RESOURCE_ROOT_ENV] = sharedDir;
            const portsLock = acquireResourceLock({
                command: 'ports env override',
                admissionRootPorts: {
                    ...admissionRootPorts,
                    env: { [RESOURCE_ROOT_ENV]: portsRoot },
                },
            });
            try {
                expect(portsLock.path).toBe(join(portsRoot, 'sourdaw-validation.lock'));
            } finally {
                portsLock.release();
            }
        } finally {
            restoreEnvVar(RESOURCE_ROOT_ENV, saved[RESOURCE_ROOT_ENV]);
            restoreEnvVar('TMPDIR', saved.TMPDIR);
            restoreEnvVar('TMP', saved.TMP);
            restoreEnvVar('TEMP', saved.TEMP);
            rmSync(sharedDir, { recursive: true, force: true });
            rmSync(portsRoot, { recursive: true, force: true });
            rmSync(dirA, { recursive: true, force: true });
        }
    });
});
