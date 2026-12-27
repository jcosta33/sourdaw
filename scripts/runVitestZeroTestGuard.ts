#!/usr/bin/env node
/**
 * `pnpm test:run` wrapper. Vitest's default reporter can print `(0 test)` among
 * passes when `passWithNoTests` is on or a collected file records a passed
 * suite with no assertions. The JSON report is the independent count (#2352).
 */

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { type Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createChildStopHost, stopVitestChild, type ChildStopHost } from './vitestChildStop.ts';
import {
    createVitestProgress,
    recordVitestProgressAt,
    removeVitestProgress,
    summarizeVitestProgress,
    VITEST_PROGRESS_ENV,
} from './vitestProgressDiagnostics.ts';
import { appendUnitShardExclusions } from './vitestUnitShardExclusions.ts';
import {
    createVitestTeardownTimeoutTracker,
    formatSilentZeroCollectionFailure,
    formatVitestTeardownTimeoutFailure,
    formatZeroExecutedAssertionsFailure,
    readVitestJsonReport,
    silentZeroCollectedFiles,
    silentZeroExecutedAssertions,
    type VitestJsonReport,
} from './vitestZeroTestReport.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const productionVitestBin = join(repoRoot, 'node_modules', '.bin', 'vitest');

/** Longest silence tolerated; the longest in four green shard runs was 157-226 s (#7666). */
export const VITEST_STALL_TIMEOUT_MS = 600_000;
const STALL_POLL_MS = 2_000;
const KILL_GRACE_MS = 5_000;
const STDERR_DRAIN_TIMEOUT_MS = 1_000;

type SpawnChild = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type ZeroTestGuardOptions = {
    vitestBin: string;
    args: readonly string[];
    cwd: string;
    stdio?: 'inherit' | 'pipe';
    env?: NodeJS.ProcessEnv;
    stallTimeoutMs?: number;
    stallPollMs?: number;
    killGraceMs?: number;
    /** Test seam: bound for draining child stderr and forwarded stderr writes after exit. */
    stderrDrainTimeoutMs?: number;
    /** Test seams: the child handle and the process listing used by the stall stop. */
    spawnChild?: SpawnChild;
    stopHost?: ChildStopHost;
};

type StallWatch = { progress: string; timeoutMs: number; pollMs: number };
type VitestOutcome = {
    status: number;
    code: number | null;
    signal: NodeJS.Signals | null;
    exitObserved: boolean;
    error?: string;
    stalled?: string;
    interrupted?: boolean;
    teardownTimeouts: readonly string[];
};

function formatSpawnError(error: unknown): string {
    let raw: string;
    if (error instanceof Error) {
        const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
        raw =
            code !== undefined && code.length > 0 && error.message !== code && !error.message.startsWith(`${code}:`)
                ? `${code}: ${error.message}`
                : error.message;
    } else {
        raw = String(error);
    }
    let scrubbed = '';
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        scrubbed += code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? ' ' : raw[i];
    }
    const summary = scrubbed.replaceAll(/ +/g, ' ').trim().slice(0, 256);
    return summary.length === 0 ? 'unavailable' : summary;
}

function formatVitestTermination(result: VitestOutcome): string {
    const error = result.error ?? 'none';
    if (!result.exitObserved) {
        return `code=unavailable signal=unavailable error=${error}`;
    }
    const code = result.code === null ? 'none' : String(result.code);
    const signal = result.signal ?? 'none';
    return `code=${code} signal=${signal} error=${error}`;
}

function stringField(record: object, name: string): string | undefined {
    const value: unknown = (record as Record<string, unknown>)[name];
    if (typeof value !== 'string') {
        return undefined;
    }
    return value;
}

function stringListField(record: object, name: string): string[] {
    const value: unknown = (record as Record<string, unknown>)[name];
    if (!Array.isArray(value)) {
        return [];
    }
    return value.filter((item): item is string => typeof item === 'string');
}

function readJournalRecord(progress: string, event: string): { detail?: string; modules: string[] } {
    try {
        const record: unknown = JSON.parse(readFileSync(join(progress, `${event}.json`), 'utf8'));
        if (typeof record !== 'object' || record === null) {
            return { modules: [] };
        }
        return { detail: stringField(record, 'detail'), modules: stringListField(record, 'modules') };
    } catch {
        return { modules: [] };
    }
}

type ProgressScan = { newestMs: number | undefined } | { unreadable: string };

function errorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code;
    }
    return 'unknown error';
}

/** A file renamed away mid-scan is skipped; any other read fault means the journal cannot be watched. */
function statMtimeMs(path: string): number | 'gone' | { unreadable: string } {
    try {
        return statSync(path).mtimeMs;
    } catch (error) {
        return errorCode(error) === 'ENOENT' ? 'gone' : { unreadable: errorCode(error) };
    }
}

/** An empty journal counts as fresh progress: the watchdog only judges silence it has seen. */
function scanProgress(progress: string): ProgressScan {
    let names: string[];
    try {
        names = readdirSync(progress);
    } catch (error) {
        return { unreadable: errorCode(error) };
    }
    const mtimes: number[] = [];
    for (const name of names) {
        const mtime = statMtimeMs(join(progress, name));
        if (mtime === 'gone') {
            continue;
        }
        if (typeof mtime !== 'number') {
            return mtime;
        }
        mtimes.push(mtime);
    }
    return { newestMs: mtimes.length === 0 ? undefined : Math.max(...mtimes) };
}

function stallMessage(watch: StallWatch): string {
    const modules = readJournalRecord(watch.progress, 'modules-in-flight').modules;
    const file = modules.length === 0 ? 'unknown' : modules.join(', ');
    const testCase = readJournalRecord(watch.progress, 'case-ready').detail || 'unknown';
    return `vitest stalled: no progress for ${Math.round(watch.timeoutMs / 1000)} s in ${file} > ${testCase}`;
}

function reportStall(watch: StallWatch, message: string): void {
    console.error(message);
    console.error(`vitest progress at ${watch.progress}:\n${summarizeVitestProgress(watch.progress)}`);
}

function startStallPoll(
    watch: StallWatch | undefined,
    onStall: (watch: StallWatch) => void
): NodeJS.Timeout | undefined {
    if (watch === undefined) {
        return undefined;
    }
    // Silence is measured on the monotonic clock from the moment the newest mtime last changed, so a
    // machine suspend (which moves the wall clock past every mtime) is not read as a stall.
    let newestSeen: number | undefined;
    let changedAt = performance.now();
    const timer = setInterval(() => {
        const scan = scanProgress(watch.progress);
        if ('unreadable' in scan) {
            clearInterval(timer);
            console.error(`vitest watchdog disabled: progress journal unreadable (${scan.unreadable})`);
            return;
        }
        const now = performance.now();
        if (scan.newestMs === undefined || scan.newestMs !== newestSeen) {
            newestSeen = scan.newestMs;
            changedAt = now;
        }
        if (now - changedAt >= watch.timeoutMs) {
            onStall(watch);
        }
    }, watch.pollMs);
    return timer;
}

type RunOptions = {
    cwd: string;
    stdio: 'inherit' | 'pipe';
    env: NodeJS.ProcessEnv;
    graceMs: number;
    stderrDrainTimeoutMs: number;
    spawnChild: SpawnChild;
    stopHost: ChildStopHost;
};

type StderrMonitor = {
    finish(): Promise<readonly string[]>;
};

function waitBounded(attach: (done: () => void) => () => void, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const done = (): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            detach();
            resolve();
        };
        const detach = attach(done);
        const timer = setTimeout(done, timeoutMs);
        timer.unref();
    });
}

function attachStderrMonitor(stderr: Readable | null, forward: boolean, drainTimeoutMs: number): StderrMonitor {
    const tracker = createVitestTeardownTimeoutTracker();
    let ended = stderr === null || stderr.readableEnded || stderr.destroyed;
    let pendingWrites = 0;
    let onWritesIdle: (() => void) | undefined;
    let finishPromise: Promise<readonly string[]> | undefined;

    const notifyWriteDone = (): void => {
        pendingWrites -= 1;
        if (pendingWrites === 0 && onWritesIdle !== undefined) {
            const wake = onWritesIdle;
            onWritesIdle = undefined;
            wake();
        }
    };

    const onData = (chunk: string | Uint8Array): void => {
        tracker.push(chunk);
        if (!forward || process.stderr.destroyed || !process.stderr.writable) {
            return;
        }
        pendingWrites += 1;
        try {
            process.stderr.write(chunk, () => {
                notifyWriteDone();
            });
        } catch (error) {
            void error;
            notifyWriteDone();
        }
    };

    const onEnd = (): void => {
        ended = true;
    };

    if (stderr !== null && !ended) {
        stderr.on('data', onData);
        stderr.once('end', onEnd);
        stderr.once('close', onEnd);
    }

    const drainStream = async (): Promise<void> => {
        if (stderr === null) {
            return;
        }
        if (!ended && !stderr.readableEnded && !stderr.destroyed) {
            await waitBounded((done) => {
                stderr.once('end', done);
                stderr.once('close', done);
                return () => {
                    stderr.off('end', done);
                    stderr.off('close', done);
                };
            }, drainTimeoutMs);
        }
        stderr.off('data', onData);
        stderr.off('end', onEnd);
        stderr.off('close', onEnd);
    };

    const drainWrites = async (): Promise<void> => {
        if (pendingWrites === 0) {
            return;
        }
        await waitBounded((done) => {
            onWritesIdle = done;
            return () => {
                if (onWritesIdle === done) {
                    onWritesIdle = undefined;
                }
            };
        }, drainTimeoutMs);
    };

    return {
        finish(): Promise<readonly string[]> {
            finishPromise ??= (async () => {
                await drainStream();
                await drainWrites();
                return tracker.finish();
            })();
            return finishPromise;
        },
    };
}

function spawnVitestProcess(command: string, args: readonly string[], options: RunOptions): ChildProcess {
    const {
        graceMs: _graceMs,
        stderrDrainTimeoutMs: _drainMs,
        spawnChild,
        stopHost: _stopHost,
        stdio,
        ...spawnOptions
    } = options;
    return spawnChild(command, args, {
        ...spawnOptions,
        stdio: stdio === 'pipe' ? 'pipe' : ['inherit', 'inherit', 'pipe'],
        shell: false,
    });
}

function buildMissingPidOutcome(error: unknown): VitestOutcome {
    return {
        status: 1,
        code: null,
        signal: null,
        exitObserved: false,
        error: formatSpawnError(error),
        teardownTimeouts: [],
    };
}

function runVitest(
    command: string,
    args: readonly string[],
    options: RunOptions,
    watch: StallWatch | undefined
): Promise<VitestOutcome> {
    return new Promise((resolve) => {
        const { graceMs, stderrDrainTimeoutMs, stopHost, stdio } = options;
        const child = spawnVitestProcess(command, args, options);
        if (child.pid === undefined) {
            child.once('error', (error) => resolve(buildMissingPidOutcome(error)));
            return;
        }
        child.stdout?.resume();
        const stderrMonitor = attachStderrMonitor(child.stderr ?? null, stdio !== 'pipe', stderrDrainTimeoutMs);
        let spawnError: string | undefined;
        let observedExit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        let stalled: string | undefined;
        let interrupted = false;
        let terminating: Promise<void> | undefined;
        let settled = false;
        const finish = (
            status: number,
            exit: { code: number | null; signal: NodeJS.Signals | null; exitObserved: boolean },
            teardownTimeouts: readonly string[]
        ): void => {
            if (settled) {
                return;
            }
            settled = true;
            clearInterval(poll);
            process.off('SIGINT', onInterrupt);
            process.off('SIGTERM', onTerminate);
            const outcome: VitestOutcome = { status, ...exit, stalled, interrupted, teardownTimeouts };
            if (spawnError !== undefined) {
                outcome.error = spawnError;
            }
            resolve(outcome);
        };
        const stop = (signal: NodeJS.Signals): void => {
            terminating ??= stopVitestChild(child, signal, graceMs, stopHost).then(async () => {
                // A child that never reports 'exit' must not hold the run past the stop's bounds.
                if (child.exitCode === null && child.signalCode === null) {
                    const teardownTimeouts = await stderrMonitor.finish();
                    finish(1, { code: null, signal: null, exitObserved: false }, teardownTimeouts);
                }
                return undefined;
            });
        };
        const onInterrupt = (): void => {
            interrupted = true;
            stop('SIGINT');
        };
        const onTerminate = (): void => {
            interrupted = true;
            stop('SIGTERM');
        };
        process.on('SIGINT', onInterrupt);
        process.on('SIGTERM', onTerminate);
        const poll = startStallPoll(watch, (stalledWatch) => {
            if (terminating !== undefined) {
                return;
            }
            stalled = stallMessage(stalledWatch);
            reportStall(stalledWatch, stalled);
            stop('SIGTERM');
        });
        const finishFromError = (exitCode: number | null, signalCode: NodeJS.Signals | null): void => {
            void stderrMonitor.finish().then((teardownTimeouts) => {
                const exitObserved = exitCode !== null || signalCode !== null;
                finish(1, { code: exitCode, signal: signalCode, exitObserved }, teardownTimeouts);
                return undefined;
            });
        };
        child.once('error', (error) => {
            spawnError = formatSpawnError(error);
            if (observedExit !== undefined) {
                return;
            }
            finishFromError(child.exitCode, child.signalCode);
        });
        child.once('exit', (code, signal) => {
            observedExit = { code, signal };
            clearInterval(poll);
            void Promise.all([Promise.resolve(terminating), stderrMonitor.finish()]).then(([, teardownTimeouts]) => {
                finish(code ?? 1, { code, signal, exitObserved: true }, teardownTimeouts);
                return undefined;
            });
        });
    });
}

function createStallWatch(progress: string, options: ZeroTestGuardOptions): StallWatch {
    return {
        progress,
        timeoutMs: options.stallTimeoutMs ?? VITEST_STALL_TIMEOUT_MS,
        pollMs: options.stallPollMs ?? STALL_POLL_MS,
    };
}

const MAX_FAILURE_IDENTITIES = 100;

function failurePath(cwd: string, name: string): string | undefined {
    const path = relative(resolve(cwd), resolve(cwd, name));
    if (path.length === 0 || path.length > 512 || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`)) {
        return undefined;
    }
    return path;
}

function retainFailures(progress: string, cwd: string, report: VitestJsonReport): void {
    const cases: { path: string; ordinal: number; location?: { line: number; column: number } }[] = [];
    const suites: string[] = [];
    let total = 0;
    let suiteTotal = 0;
    for (const file of report.testResults) {
        const path = failurePath(cwd, file.name);
        if (
            file.status === 'failed' &&
            (file.hasFileFailureMessage || !file.assertionResults.some((assertion) => assertion.status === 'failed'))
        ) {
            suiteTotal++;
            if (path !== undefined && suites.length < MAX_FAILURE_IDENTITIES) {
                suites.push(path);
            }
        }
        for (const [index, assertion] of file.assertionResults.entries()) {
            if (assertion.status !== 'failed') {
                continue;
            }
            total++;
            if (path === undefined || cases.length >= MAX_FAILURE_IDENTITIES) {
                continue;
            }
            const entry: { path: string; ordinal: number; location?: { line: number; column: number } } = {
                path,
                ordinal: index + 1,
            };
            if (assertion.location !== undefined) {
                entry.location = assertion.location;
            }
            cases.push(entry);
        }
    }
    const directory = join(progress, 'metadata');
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(
        join(directory, 'failures.json'),
        JSON.stringify({
            total,
            omitted: total - cases.length,
            cases,
            suiteTotal,
            suitesOmitted: suiteTotal - suites.length,
            suites,
        }),
        { mode: 0o600 }
    );
}

function isAbnormalTermination(result: VitestOutcome): boolean {
    return (
        !result.exitObserved ||
        result.code === null ||
        result.signal !== null ||
        result.error !== undefined ||
        result.code >= 128
    );
}

function retainFailureDiagnostics(progress: string | undefined, cwd: string, report: VitestJsonReport): void {
    if (progress === undefined) {
        return;
    }
    try {
        retainFailures(progress, cwd, report);
    } catch {
        console.error('vitest failure diagnostics could not be retained');
    }
}

function reportTeardownTimeouts(result: VitestOutcome, report: VitestJsonReport | undefined): void {
    if (result.teardownTimeouts.length > 0) {
        console.error(formatVitestTeardownTimeoutFailure(report, result.teardownTimeouts));
    }
}

function evaluateVitestOutcome(
    result: VitestOutcome,
    jsonPath: string,
    progress: string | undefined,
    cwd: string
): number {
    if (result.stalled !== undefined || result.interrupted === true) {
        reportTeardownTimeouts(result, undefined);
        console.error(`vitest zero-test guard: child exited (${formatVitestTermination(result)})`);
        return result.status === 0 ? 1 : result.status;
    }
    const vitestStatus = result.status;
    let report: VitestJsonReport;
    try {
        report = readVitestJsonReport(readFileSync(jsonPath, 'utf8'));
    } catch (error) {
        console.error(
            `vitest zero-test guard: could not read Vitest's JSON report at ${jsonPath}: ${String(error)} (${formatVitestTermination(result)})`
        );
        reportTeardownTimeouts(result, undefined);
        return vitestStatus === 0 ? 1 : vitestStatus;
    }
    if (isAbnormalTermination(result)) {
        console.error(`vitest zero-test guard: child terminated abnormally (${formatVitestTermination(result)})`);
    }
    if (vitestStatus !== 0) {
        retainFailureDiagnostics(progress, cwd, report);
    }
    const silent = silentZeroCollectedFiles(report);
    if (silent.length > 0) {
        console.error(formatSilentZeroCollectionFailure(silent));
        reportTeardownTimeouts(result, report);
        return 1;
    }
    if (silentZeroExecutedAssertions(report)) {
        console.error(formatZeroExecutedAssertionsFailure(report));
        reportTeardownTimeouts(result, report);
        return 1;
    }
    if (result.teardownTimeouts.length > 0) {
        reportTeardownTimeouts(result, report);
        return vitestStatus === 0 ? 1 : vitestStatus;
    }
    return vitestStatus;
}

export async function runZeroTestGuard(options: ZeroTestGuardOptions): Promise<number> {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-vitest-json-'));
    const jsonPath = join(directory, 'report.json');
    const args = appendUnitShardExclusions(options.args);
    const env = { ...process.env, ...options.env };
    delete env[VITEST_PROGRESS_ENV];
    const progress = createVitestProgress(env);
    if (progress !== undefined) {
        env[VITEST_PROGRESS_ENV] = progress;
        recordVitestProgressAt(progress, 'wrapper-entry');
        console.error(`vitest progress: ${progress}`);
    } else {
        console.error('vitest watchdog disabled: no progress directory could be created');
    }
    let succeeded = false;
    try {
        const watch = progress === undefined ? undefined : createStallWatch(progress, options);
        const result = await runVitest(
            options.vitestBin,
            [
                'run',
                ...args,
                '--reporter=default',
                '--reporter=json',
                `--reporter=${join(repoRoot, 'scripts/vitestProgressReporter.ts')}`,
                `--outputFile=${jsonPath}`,
            ],
            {
                cwd: options.cwd,
                stdio: options.stdio ?? 'inherit',
                env,
                graceMs: options.killGraceMs ?? KILL_GRACE_MS,
                stderrDrainTimeoutMs: options.stderrDrainTimeoutMs ?? STDERR_DRAIN_TIMEOUT_MS,
                spawnChild: options.spawnChild ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions)),
                stopHost: options.stopHost ?? createChildStopHost(),
            },
            watch
        );
        const status = evaluateVitestOutcome(result, jsonPath, progress, options.cwd);
        succeeded = status === 0;
        return status;
    } finally {
        if (progress !== undefined) {
            if (succeeded) {
                removeVitestProgress(progress);
            } else {
                console.error(`vitest progress retained at ${progress}:\n${summarizeVitestProgress(progress)}`);
            }
        }
        rmSync(directory, { recursive: true, force: true });
    }
}

function main(): Promise<number> {
    return runZeroTestGuard({
        vitestBin: productionVitestBin,
        args: process.argv.slice(2),
        cwd: repoRoot,
    });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    process.exit(await main());
}
