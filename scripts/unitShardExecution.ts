import { isAbsolute, join } from 'node:path';

import {
    MAX_UNIT_FAILURE_ARTIFACT_BYTES,
    parseWorkerUnitFailureReport,
    UNIT_FAILURE_SHARD_DIRECTORY,
    UNIT_FAILURE_WORKER_JSON,
    type WorkerUnitFailureReport,
} from './nightlyUnitFailures.ts';
import {
    maxUnitCoverageShardBytes,
    unitCoverageJson,
    unitCoverageShardCount,
    unitCoverageShardDirectory,
} from './unitCoveragePaths.ts';
import { unitAccessBootstrap } from './unitExecutionCopy.ts';
import {
    safeEnvironment,
    systemPath,
    unitUidMax,
    unitUidMin,
    type UnitIsolationContext,
    type UnitIsolationPorts,
} from './unitShardContext.ts';

export { safeEnvironment, systemPath, unitUidMax, unitUidMin };

function envArguments(env: Record<string, string>): string[] {
    return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

const SWEEP_SETTLE_MS = 5_000;
const SWEEP_POLL_MS = 250;
const CENSUS_ARGUMENTS = ['-axo', 'pid=,uid=,etime=,comm='];
const CENSUS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/;
const PROCESS_LIST_ARGUMENTS = ['-axo', 'pid=,ppid=,uid=,etime=,stat=,comm='];
const PROCESS_LIST_ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S.*?)\s*$/;
const READ_PROGRESS_MAX_BYTES = 64 * 1024;

type Leftover = { pid: number; elapsed: string; command: string };
export type IsolatedAccountProcess = { pid: number; ppid: number; elapsed: string; state: string; command: string };
export type IsolatedVitestProgress = {
    progressDir: string;
    newestMtimeMs: number;
    inFlightModules: string[];
    lastCompletedFile?: string;
    lastCompletedAt?: string;
    activeCase?: string;
    activeCaseAt?: string;
    runEndDetail?: string;
    runEndAt?: string;
};

const READ_PROGRESS_SCRIPT = `
const { readdirSync, readFileSync, statSync } = require('node:fs');
const { join } = require('node:path');
const home = process.argv[1];
if (!home) process.exit(0);
const root = join(home, '.cache', 'sourdaw', 'vitest-progress');
let entries;
try {
    entries = readdirSync(root);
} catch {
    process.exit(0);
}
let newest;
for (const entry of entries) {
    if (!entry.startsWith('vitest-progress-')) continue;
    const dir = join(root, entry);
    let dirStat;
    try {
        dirStat = statSync(dir);
    } catch {
        continue;
    }
    if (!dirStat.isDirectory()) continue;
    let newestMtimeMs = dirStat.mtimeMs;
    try {
        for (const name of readdirSync(dir)) {
            if (!name.endsWith('.json')) continue;
            try {
                const fileMtime = statSync(join(dir, name)).mtimeMs;
                if (fileMtime > newestMtimeMs) newestMtimeMs = fileMtime;
            } catch {}
        }
    } catch {}
    if (!newest || newestMtimeMs > newest.newestMtimeMs) {
        newest = { progressDir: dir, newestMtimeMs };
    }
}
if (!newest) process.exit(0);
const readEvent = (name) => {
    try {
        const raw = readFileSync(join(newest.progressDir, name), 'utf8');
        if (raw.length > 16384) return undefined;
        const parsed = JSON.parse(raw);
        return typeof parsed === 'object' && parsed !== null ? parsed : undefined;
    } catch {
        return undefined;
    }
};
const inFlight = readEvent('modules-in-flight.json');
const ended = readEvent('module-ended.json');
const caseReady = readEvent('case-ready.json');
const runEnd = readEvent('run-end.json');
const payload = {
    progressDir: newest.progressDir,
    newestMtimeMs: newest.newestMtimeMs,
    inFlightModules: Array.isArray(inFlight?.modules)
        ? inFlight.modules.filter((m) => typeof m === 'string').slice(0, 16).map((m) => m.slice(0, 512))
        : [],
    lastCompletedFile: typeof ended?.detail === 'string' ? ended.detail.slice(0, 512) : undefined,
    lastCompletedAt: typeof ended?.recordedAt === 'string' ? ended.recordedAt.slice(0, 64) : undefined,
    activeCase: typeof caseReady?.detail === 'string' ? caseReady.detail.slice(0, 512) : undefined,
    activeCaseAt: typeof caseReady?.recordedAt === 'string' ? caseReady.recordedAt.slice(0, 64) : undefined,
    runEndDetail: typeof runEnd?.detail === 'string' ? runEnd.detail.slice(0, 512) : undefined,
    runEndAt: typeof runEnd?.recordedAt === 'string' ? runEnd.recordedAt.slice(0, 64) : undefined,
};
process.stdout.write(JSON.stringify(payload));
`;

export function isValidUnitShard(shard: string | undefined, expectedCount: number): shard is string {
    if (shard === undefined) {
        return false;
    }
    const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard);
    if (match === null) {
        return false;
    }
    const index = Number(match[1]);
    const count = Number(match[2]);
    return count === expectedCount && index >= 1 && index <= expectedCount;
}

export function droppedIdentity(context: UnitIsolationContext): string[] {
    return [
        '-n',
        '--',
        '/usr/bin/setpriv',
        `--reuid=${context.uid}`,
        `--regid=${context.gid}`,
        '--clear-groups',
        '--inh-caps=-all',
        '--bounding-set=-all',
        '--ambient-caps=-all',
        '--no-new-privs',
    ];
}

export function droppedCommandArgs(context: UnitIsolationContext, phase: string, shard?: string): string[] {
    const args = [
        ...droppedIdentity(context),
        '/usr/bin/env',
        '-i',
        ...envArguments(safeEnvironment(context)),
        context.node,
        '-e',
        unitAccessBootstrap,
        JSON.stringify(context),
        phase,
    ];
    if (shard !== undefined) {
        args.push(shard);
    }
    return args;
}

export function droppedCommand(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    phase: string,
    shard?: string
): ReturnType<UnitIsolationPorts['run']> {
    return ports.run('/usr/bin/sudo', droppedCommandArgs(context, phase, shard), { cwd: '/', inheritOutput: true });
}

function printable(text: string): string {
    return text.replaceAll(/[^\x20-\x7E]/g, '?');
}

/** The account's processes, or undefined when the census cannot be trusted. */
function readLeftovers(ports: UnitIsolationPorts, context: UnitIsolationContext): Leftover[] | undefined {
    const result = ports.run('/usr/bin/ps', CENSUS_ARGUMENTS);
    if (result.status !== 0 || result.stderr !== '') {
        return undefined;
    }
    const lines = result.stdout.split('\n').filter((line) => line.trim() !== '');
    const rows = lines.map((line) => CENSUS_ROW.exec(line));
    let sawSelf = false;
    const leftovers: Leftover[] = [];
    for (const row of rows) {
        if (row === null) {
            return undefined;
        }
        const pid = Number(row[1]);
        const uid = Number(row[2]);
        sawSelf ||= pid === ports.pid && uid === ports.uid;
        if (uid === context.uid) {
            leftovers.push({ pid, elapsed: row[3] ?? '', command: printable(row[4] ?? '') });
        }
    }
    return sawSelf ? leftovers : undefined;
}

function describeLeftover(leftover: Leftover): string {
    return `${leftover.pid} ${leftover.elapsed} ${leftover.command}`;
}

export function listIsolatedAccountProcesses(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext
): IsolatedAccountProcess[] | undefined {
    const result = ports.run('/usr/bin/ps', PROCESS_LIST_ARGUMENTS);
    if (result.status !== 0 || result.stderr !== '') {
        return undefined;
    }
    const lines = result.stdout.split('\n').filter((line) => line.trim() !== '');
    if (lines.length === 0) {
        return undefined;
    }
    let sawSelf = false;
    const entries: IsolatedAccountProcess[] = [];
    for (const line of lines) {
        const row = PROCESS_LIST_ROW.exec(line);
        if (row === null) {
            return undefined;
        }
        const pid = Number(row[1]);
        const ppid = Number(row[2]);
        const uid = Number(row[3]);
        if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(ppid) || !Number.isSafeInteger(uid)) {
            return undefined;
        }
        sawSelf ||= pid === ports.pid && uid === ports.uid;
        if (uid === context.uid) {
            entries.push({
                pid,
                ppid,
                elapsed: printable(row[4] ?? ''),
                state: printable(row[5] ?? ''),
                command: printable(row[6] ?? ''),
            });
        }
    }
    return sawSelf ? entries : undefined;
}

function sanitizedString(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string' || value.length === 0) {
        return undefined;
    }
    return printable(value.slice(0, maxLength));
}

/**
 * Inspects the newest Vitest progress journal inside `context.home` under the dropped isolated
 * identity so the runner never reads worker-owned storage with wider privileges.
 */
export function readIsolatedVitestProgress(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext
): IsolatedVitestProgress | undefined {
    const result = ports.run(
        '/usr/bin/sudo',
        [...droppedIdentity(context), '/usr/bin/env', '-i', context.node, '-e', READ_PROGRESS_SCRIPT, context.home],
        { cwd: '/', maxBuffer: READ_PROGRESS_MAX_BYTES }
    );
    if (result.status !== 0 || result.stderr !== '') {
        return undefined;
    }
    const raw = result.stdout.trim();
    if (raw === '' || Buffer.byteLength(raw) > READ_PROGRESS_MAX_BYTES) {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        console.error(
            `vitest progress output could not be parsed: ${printable(error instanceof Error ? error.message : String(error))}`
        );
        return undefined;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return undefined;
    }
    const record = parsed as Record<string, unknown>;
    const progressDir = sanitizedString(record.progressDir, 512);
    const newestMtimeMs = record.newestMtimeMs;
    if (progressDir === undefined || typeof newestMtimeMs !== 'number' || !Number.isFinite(newestMtimeMs)) {
        return undefined;
    }
    const inFlightModules: string[] = [];
    if (Array.isArray(record.inFlightModules)) {
        for (const entry of record.inFlightModules) {
            if (typeof entry === 'string') {
                inFlightModules.push(printable(entry.slice(0, 512)));
                if (inFlightModules.length >= 16) {
                    break;
                }
            }
        }
    }
    return {
        progressDir,
        newestMtimeMs,
        inFlightModules,
        lastCompletedFile: sanitizedString(record.lastCompletedFile, 512),
        lastCompletedAt: sanitizedString(record.lastCompletedAt, 64),
        activeCase: sanitizedString(record.activeCase, 512),
        activeCaseAt: sanitizedString(record.activeCaseAt, 64),
        runEndDetail: sanitizedString(record.runEndDetail, 512),
        runEndAt: sanitizedString(record.runEndAt, 64),
    };
}

function assertSweepable(context: UnitIsolationContext): void {
    if (
        !Number.isSafeInteger(context.uid) ||
        context.uid === context.runnerUid ||
        context.uid <= 0 ||
        context.uid < unitUidMin ||
        context.uid >= unitUidMax
    ) {
        throw new Error('unit sweep refused: the account is not a job-allocated isolated uid');
    }
}

/**
 * Reaps what the isolated account left running after a phase. Returns 0 when it owns nothing or
 * everything was reaped, else 1. The kill runs as the account itself: kill(2) with pid -1 signals
 * every process the caller may signal (here: the account's own uid) and, on Linux, never the
 * caller (man7 kill.2); procps kill(1) takes `-1` after `--` as that pid (man7 kill.1). No pid read
 * from the table is signalled, and the runner sends no signal.
 */
export function sweepIsolatedAccount(ports: UnitIsolationPorts, context: UnitIsolationContext): number {
    assertSweepable(context);
    const found = readLeftovers(ports, context);
    if (found === undefined) {
        console.error('unit sweep failed: the process census is unreadable or malformed');
        return 1;
    }
    if (found.length === 0) {
        return 0;
    }
    for (const leftover of found) {
        console.error(`left running: ${describeLeftover(leftover)}`);
    }
    ports.run('/usr/bin/sudo', [
        ...droppedIdentity(context),
        '/usr/bin/env',
        '-i',
        '/usr/bin/kill',
        '-s',
        'KILL',
        '--',
        '-1',
    ]);
    let remaining: Leftover[] | undefined = [];
    for (let waited = 0; waited <= SWEEP_SETTLE_MS; waited += SWEEP_POLL_MS) {
        remaining = readLeftovers(ports, context);
        if (remaining === undefined) {
            console.error('unit sweep failed: the process census is unreadable or malformed');
            return 1;
        }
        if (remaining.length === 0) {
            return 0;
        }
        ports.pause(SWEEP_POLL_MS);
    }
    console.error(`still running after sweep: ${remaining.map(describeLeftover).join('; ')}`);
    return 1;
}

export function exportUnitCoverage(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    shard: string,
    elapsedMs: number
): void {
    const temp = ports.env.RUNNER_TEMP;
    const runId = ports.env.GITHUB_RUN_ID ?? '';
    const attempt = ports.env.GITHUB_RUN_ATTEMPT ?? '';
    if (
        !isValidUnitShard(shard, unitCoverageShardCount) ||
        temp === undefined ||
        !isAbsolute(temp) ||
        ports.canonical(temp) !== temp ||
        !ports.metadata(temp).directory ||
        ports.metadata(temp).uid !== ports.uid ||
        !/^[1-9]\d*$/.test(runId) ||
        !/^[1-9]\d*$/.test(attempt)
    ) {
        throw new Error('unit coverage export identity is invalid');
    }
    // Read using the worker's own permissions. The runner never follows a pathname
    // in worker-owned storage with its wider filesystem privileges.
    const result = ports.run(
        '/usr/bin/sudo',
        [
            ...droppedIdentity(context),
            '/usr/bin/env',
            '-i',
            '/usr/bin/head',
            '--bytes',
            String(maxUnitCoverageShardBytes + 1),
            '--',
            join(context.temp, unitCoverageShardDirectory, unitCoverageJson),
        ],
        { cwd: '/', maxBuffer: maxUnitCoverageShardBytes + 1 }
    );
    if (result.status !== 0 || result.stderr !== '') {
        throw new Error('unit coverage export failed under the isolated identity');
    }
    const raw = result.stdout.trim();
    if (raw === '' || Buffer.byteLength(raw) > maxUnitCoverageShardBytes) {
        throw new Error('unit coverage export is missing or exceeds its byte limit');
    }
    const destination = join(temp, unitCoverageShardDirectory);
    const index = Number(shard.split('/')[0]);
    const coverage: unknown = JSON.parse(raw);
    ports.mkdir(destination, 0o700);
    ports.write(
        join(destination, `shard-${index}.json`),
        JSON.stringify({
            version: 1,
            revision: context.sourceHead,
            runId,
            attempt,
            shard: index,
            sourceRoot: context.workspace,
            elapsedMs,
            coverage,
        }),
        0o600
    );
}

function readWorkerFailureReport(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext
): WorkerUnitFailureReport | undefined {
    // Read using the worker's own permissions. The runner never follows a pathname
    // in worker-owned storage with its wider filesystem privileges.
    const result = ports.run(
        '/usr/bin/sudo',
        [
            ...droppedIdentity(context),
            '/usr/bin/env',
            '-i',
            '/usr/bin/head',
            '--bytes',
            String(MAX_UNIT_FAILURE_ARTIFACT_BYTES + 1),
            '--',
            join(context.temp, UNIT_FAILURE_SHARD_DIRECTORY, UNIT_FAILURE_WORKER_JSON),
        ],
        { cwd: '/', maxBuffer: MAX_UNIT_FAILURE_ARTIFACT_BYTES + 1 }
    );
    if (
        result.status !== 0 ||
        result.stderr !== '' ||
        Buffer.byteLength(result.stdout) > MAX_UNIT_FAILURE_ARTIFACT_BYTES
    ) {
        return undefined;
    }
    return parseWorkerUnitFailureReport(result.stdout);
}

function isConsistentShardOutcome(shardOutcome: string | undefined, failureCount: number): boolean {
    if (shardOutcome === 'success') {
        return failureCount === 0;
    }
    if (shardOutcome === 'failure') {
        return failureCount > 0;
    }
    return false;
}

export function exportUnitFailureShard(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    shard: string,
    shardOutcome: string | undefined
): void {
    const temp = ports.env.RUNNER_TEMP;
    const runId = ports.env.GITHUB_RUN_ID ?? '';
    const attempt = ports.env.GITHUB_RUN_ATTEMPT ?? '';
    if (
        !isValidUnitShard(shard, unitCoverageShardCount) ||
        temp === undefined ||
        !isAbsolute(temp) ||
        ports.canonical(temp) !== temp ||
        !ports.metadata(temp).directory ||
        ports.metadata(temp).uid !== ports.uid ||
        !/^[1-9]\d*$/.test(runId) ||
        !/^[1-9]\d*$/.test(attempt)
    ) {
        throw new Error('unit failure export identity is invalid');
    }
    const workerReport = readWorkerFailureReport(ports, context);
    const failures = workerReport?.failures ?? [];
    const completed = workerReport?.completed === true && isConsistentShardOutcome(shardOutcome, failures.length);
    const destination = join(temp, UNIT_FAILURE_SHARD_DIRECTORY);
    const index = Number(shard.split('/')[0]);
    ports.mkdir(destination, 0o700);
    ports.write(
        join(destination, `shard-${index}.json`),
        JSON.stringify({
            version: 1,
            revision: context.sourceHead,
            runId,
            attempt,
            shard: index,
            shardCount: unitCoverageShardCount,
            completed,
            failures,
        }),
        0o600
    );
}

export function finalizeUnitPhase(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    phase: string,
    shard: string | undefined,
    phaseStatus: number,
    start: number,
    end: number
): number {
    const sweepStatus = sweepIsolatedAccount(ports, context);
    const status = phaseStatus === 0 ? sweepStatus : phaseStatus;
    if (status === 0 && phase === 'coverage-shard') {
        exportUnitCoverage(ports, context, shard ?? '', Math.max(1, Math.ceil(end - start)));
    }
    return status;
}
