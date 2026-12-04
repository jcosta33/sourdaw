#!/usr/bin/env node
/**
 * `pnpm test:run` wrapper. Vitest's default reporter can print `(0 test)` among
 * passes when `passWithNoTests` is on or a collected file records a passed
 * suite with no assertions. The JSON report is the independent count (#2352).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { captureProcessTreeSnapshot, listProcessTreePids } from './processSnapshot.ts';
import {
    createVitestProgress,
    recordVitestProgressAt,
    removeVitestProgress,
    summarizeVitestProgress,
    VITEST_PROGRESS_ENV,
} from './vitestProgressDiagnostics.ts';
import { appendUnitShardExclusions } from './vitestUnitShardExclusions.ts';
import {
    formatSilentZeroCollectionFailure,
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
const TREE_EXIT_POLL_MS = 50;

export type ZeroTestGuardOptions = {
    vitestBin: string;
    args: readonly string[];
    cwd: string;
    stdio?: 'inherit' | 'pipe';
    env?: NodeJS.ProcessEnv;
    stallTimeoutMs?: number;
    stallPollMs?: number;
    killGraceMs?: number;
};

type StallWatch = { progress: string; timeoutMs: number; pollMs: number };
type VitestOutcome = { status: number; stalled?: string; interrupted?: boolean };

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

/** An unreadable journal counts as fresh progress, so a diagnostics fault never kills a run. */
function newestProgressWriteMs(progress: string): number {
    try {
        const times = readdirSync(progress).map((name) => statSync(join(progress, name)).mtimeMs);
        if (times.length === 0) {
            return Date.now();
        }
        return Math.max(...times);
    } catch {
        return Date.now();
    }
}

function stallMessage(watch: StallWatch): string {
    const modules = readJournalRecord(watch.progress, 'modules-in-flight').modules;
    const file = modules.length === 0 ? 'unknown' : modules.join(', ');
    const testCase = readJournalRecord(watch.progress, 'case-ready').detail || 'unknown';
    return `vitest stalled: no progress for ${Math.round(watch.timeoutMs / 1000)} s in ${file} > ${testCase}`;
}

function signalPid(pid: number, signal: NodeJS.Signals | 0): boolean {
    try {
        process.kill(pid, signal);
        return true;
    } catch {
        return false;
    }
}

/** Signals each pid on its own: Vitest shares this wrapper's process group, which must never be signalled. */
function signalTree(rootPid: number, signal: NodeJS.Signals): number[] {
    const pids = listProcessTreePids(rootPid);
    for (const pid of pids.toReversed()) {
        signalPid(pid, signal);
    }
    return pids;
}

async function terminateTree(rootPid: number, signal: NodeJS.Signals, graceMs: number): Promise<void> {
    const seen = new Set(signalTree(rootPid, signal));
    const deadline = Date.now() + graceMs;
    const anyAlive = (): boolean => [...seen].some((pid) => signalPid(pid, 0));
    while (anyAlive() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, TREE_EXIT_POLL_MS));
    }
    for (const pid of signalTree(rootPid, 'SIGKILL')) {
        seen.add(pid);
    }
    for (const pid of seen) {
        if (pid !== process.pid) {
            signalPid(pid, 'SIGKILL');
        }
    }
}

function reportStall(rootPid: number, watch: StallWatch, message: string): void {
    console.error(message);
    console.error(`vitest process tree:\n${JSON.stringify(captureProcessTreeSnapshot(rootPid))}`);
    console.error(`vitest progress at ${watch.progress}:\n${summarizeVitestProgress(watch.progress)}`);
}

function startStallPoll(
    watch: StallWatch | undefined,
    onStall: (watch: StallWatch) => void
): NodeJS.Timeout | undefined {
    if (watch === undefined) {
        return undefined;
    }
    return setInterval(() => {
        if (Date.now() - newestProgressWriteMs(watch.progress) >= watch.timeoutMs) {
            onStall(watch);
        }
    }, watch.pollMs);
}

type RunOptions = { cwd: string; stdio: 'inherit' | 'pipe'; env: NodeJS.ProcessEnv; graceMs: number };

function runVitest(
    command: string,
    args: readonly string[],
    options: RunOptions,
    watch: StallWatch | undefined
): Promise<VitestOutcome> {
    return new Promise((resolve) => {
        const { graceMs, ...spawnOptions } = options;
        const child: ChildProcess = spawn(command, args, { ...spawnOptions, shell: false });
        const pid = child.pid;
        if (pid === undefined) {
            child.once('error', () => resolve({ status: 1 }));
            return;
        }
        child.stdout?.resume();
        child.stderr?.resume();
        let stalled: string | undefined;
        let interrupted = false;
        let terminating: Promise<void> | undefined;
        const onSignal = (signal: NodeJS.Signals): void => {
            interrupted = true;
            terminating ??= terminateTree(pid, signal, graceMs);
        };
        const onInterrupt = (): void => onSignal('SIGINT');
        const onTerminate = (): void => onSignal('SIGTERM');
        process.on('SIGINT', onInterrupt);
        process.on('SIGTERM', onTerminate);
        const poll = startStallPoll(watch, (stalledWatch) => {
            if (terminating !== undefined) {
                return;
            }
            stalled = stallMessage(stalledWatch);
            reportStall(pid, stalledWatch, stalled);
            terminating = terminateTree(pid, 'SIGTERM', graceMs);
        });
        child.once('error', () => resolve({ status: 1, stalled, interrupted }));
        child.once('exit', (code) => {
            clearInterval(poll);
            void Promise.resolve(terminating).then(() => {
                process.off('SIGINT', onInterrupt);
                process.off('SIGTERM', onTerminate);
                resolve({ status: code ?? 1, stalled, interrupted });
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
            },
            watch
        );
        if (result.stalled !== undefined || result.interrupted === true) {
            return result.status === 0 ? 1 : result.status;
        }
        const vitestStatus = result.status;
        let report: VitestJsonReport;
        try {
            report = readVitestJsonReport(readFileSync(jsonPath, 'utf8'));
        } catch (error) {
            console.error(
                `vitest zero-test guard: could not read Vitest's JSON report at ${jsonPath}: ${String(error)}`
            );
            return vitestStatus === 0 ? 1 : vitestStatus;
        }
        const silent = silentZeroCollectedFiles(report);
        if (silent.length > 0) {
            console.error(formatSilentZeroCollectionFailure(silent));
            return 1;
        }
        if (silentZeroExecutedAssertions(report)) {
            console.error(formatZeroExecutedAssertionsFailure(report));
            return 1;
        }
        succeeded = vitestStatus === 0;
        return vitestStatus;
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
