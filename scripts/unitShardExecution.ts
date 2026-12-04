import { dirname, isAbsolute, join } from 'node:path';

import { maxUnitCoverageShardBytes, unitCoverageJson, unitCoverageShardDirectory } from './unitCoveragePaths.ts';
import { unitAccessBootstrap } from './unitExecutionCopy.ts';

import type { UnitIsolationContext, UnitIsolationPorts } from './runIsolatedUnitShard.ts';

export const systemPath = '/usr/local/bin:/usr/bin:/bin';

export function safeEnvironment(context: UnitIsolationContext): Record<string, string> {
    return {
        HOME: context.home,
        PATH: `${dirname(context.node)}:${dirname(context.pnpm)}:${systemPath}`,
        PNPM_CONFIG_STORE_DIR: context.store,
        CI: 'true',
        GITHUB_ACTIONS: 'true',
        GITHUB_WORKSPACE: context.workspace,
        VITEST_MAX_WORKERS: '2',
        TMPDIR: context.temp,
        TMP: context.temp,
        TEMP: context.temp,
    };
}

function envArguments(env: Record<string, string>): string[] {
    return Object.entries(env).map(([key, value]) => `${key}=${value}`);
}

/** The range `chooseUid` allocates a job's isolated account from: [min, max). */
export const unitUidMin = 20_000;
export const unitUidMax = 60_000;
const SWEEP_SETTLE_MS = 5_000;
const SWEEP_POLL_MS = 250;
const CENSUS_ARGUMENTS = ['-axo', 'pid=,uid=,etime=,comm='];
const CENSUS_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*?)\s*$/;

type Leftover = { pid: number; elapsed: string; command: string };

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

export function droppedCommand(
    ports: UnitIsolationPorts,
    context: UnitIsolationContext,
    phase: string,
    shard?: string
): ReturnType<UnitIsolationPorts['run']> {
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
    return ports.run('/usr/bin/sudo', args, { cwd: '/', inheritOutput: true });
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
        !/^[1-4]\/4$/.test(shard) ||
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
    const index = Number(shard[0]);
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
