import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ISOLATED_ACCOUNT_UNIT_SPECS, isIsolatedAccountUnitSpec } from './isolatedUnitSpecs.ts';
import {
    UNIT_FAILURE_PARTIAL_ENV,
    UNIT_FAILURE_REPORT_FILE_ENV,
    UNIT_FAILURE_SHARD_DIRECTORY,
    UNIT_FAILURE_WORKER_JSON,
} from './nightlyUnitFailures.ts';
import { resolveSelectedSpecPaths } from './prAffectedUnitExecutionPlan.ts';
import { PR_UNIT_COVERAGE_SHARD_ENV, PR_UNIT_COVERAGE_SOURCE_HEAD_ENV } from './prUnitCoverageSequencer.ts';
import { unitCoverageShardCount, unitCoverageShardDirectory } from './unitCoveragePaths.ts';
import { copyUnitCheckout } from './unitExecutionCopy.ts';
import { ownCheckoutDirectories } from './unitShardCheckoutOwnership.ts';
import {
    assertUnitRuntime,
    loadValidatedContext,
    nativePorts,
    parseContext,
    requireSuccess,
    safeEnvironment,
    systemPath,
    unitUidMax,
    unitUidMin,
    workspace,
    type UnitIsolationContext,
    type UnitIsolationPorts,
} from './unitShardContext.ts';
import { droppedCommand, exportUnitFailureShard, finalizeUnitPhase, isValidUnitShard } from './unitShardExecution.ts';
import { launchMonitoredUnitPhase, type MonitoredUnitIsolationPorts } from './unitShardMonitor.ts';

export {
    assertUnitRuntime,
    launchMonitoredUnitPhase,
    type MonitoredUnitIsolationPorts,
    type UnitIsolationContext,
    type UnitIsolationPorts,
};

const helperName = 'scripts/runIsolatedUnitShard.ts';

function unusedUid(ports: UnitIsolationPorts, uid: number): void {
    const output = requireSuccess(ports.run('/usr/bin/ps', ['-axo', 'pid=,uid=']), 'process census');
    const rows = output.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s*$/.exec(line));
    if (
        rows.length === 0 ||
        rows.includes(null) ||
        !rows.some((row) => Number(row?.[1]) === ports.pid && Number(row?.[2]) === ports.uid) ||
        rows.some(
            (row) =>
                !Number.isSafeInteger(Number(row?.[1])) ||
                Number(row?.[1]) <= 0 ||
                !Number.isSafeInteger(Number(row?.[2])) ||
                Number(row?.[2]) === uid
        )
    ) {
        throw new Error('unit isolation requires a usable census and an unused numeric UID');
    }
}

function setupCommand(ports: UnitIsolationPorts, file: string, args: string[], root: string) {
    return ports.run(
        '/usr/bin/sudo',
        [
            '-n',
            '--',
            '/usr/bin/env',
            '-i',
            `PATH=${systemPath}`,
            'CI=true',
            'GITHUB_ACTIONS=true',
            'RUNNER_OS=Linux',
            'RUNNER_ENVIRONMENT=github-hosted',
            `GITHUB_WORKSPACE=${root}`,
            file,
            ...args,
        ],
        { cwd: root }
    );
}

function prepareExecutionContext(
    ports: UnitIsolationPorts,
    root: string,
    uid: number,
    nonce: string
): UnitIsolationContext {
    const privateRoot = join('/var/tmp', `ci-unit-${nonce}`);
    const execution = join(privateRoot, 'checkout');
    const toolRoot = ports.env.SOURDAW_UNIT_TOOL_ROOT;
    if (
        toolRoot === undefined ||
        !/^\/var\/tmp\/sourdaw-unit-tools-[a-f0-9-]{36}$/.test(toolRoot) ||
        ports.canonical(toolRoot) !== toolRoot ||
        !ports.metadata(toolRoot).directory ||
        ports.metadata(toolRoot).uid !== ports.uid ||
        ports.metadata(toolRoot).mode !== 0o755
    ) {
        throw new Error('unit isolation requires its independent job tool directory');
    }
    const pnpm = ports.canonical(requireSuccess(ports.run('/usr/bin/which', ['pnpm']), 'pnpm lookup'));
    if (!pnpm.startsWith(`${toolRoot}/`)) {
        throw new Error('unit isolation pnpm must belong to the job tool directory');
    }
    ports.mkdir(privateRoot, 0o700);
    ports.mkdir(execution, 0o700);
    const sourceHead = copyUnitCheckout(root, execution, {
        run: (args) =>
            ports.run('/usr/bin/git', args, {
                cwd: root,
                env: {
                    PATH: systemPath,
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_SYSTEM: '/dev/null',
                    GIT_TERMINAL_PROMPT: '0',
                    GIT_TRACE2_EVENT: '0',
                },
            }),
        independentObjects: ports.independentObjects,
    });
    return {
        workspace: execution,
        sourceWorkspace: root,
        sourceHead,
        toolRoot,
        uid,
        gid: uid,
        runnerUid: ports.uid,
        account: `sdaw-unit-${uid}`,
        home: join(privateRoot, 'home'),
        store: join(privateRoot, 'store'),
        temp: join(privateRoot, 'tmp'),
        node: ports.canonical(ports.node),
        pnpm,
    };
}

export function prepareUnitIsolation(ports: UnitIsolationPorts = nativePorts()): string {
    const root = workspace(ports, false);
    const uid = ports.chooseUid();
    if (!Number.isSafeInteger(uid) || uid < unitUidMin || uid >= unitUidMax || uid === ports.uid) {
        throw new Error('unit isolation UID allocation is invalid');
    }
    unusedUid(ports, uid);
    for (const database of ['passwd', 'group']) {
        const result = ports.run('/usr/bin/getent', [database, String(uid)]);
        if (result.status !== 2 || result.stdout !== '' || result.stderr !== '') {
            throw new Error('unit isolation numeric UID/GID must be unallocated');
        }
    }
    const agentRoot = join(root, '.agents');
    if (!ports.metadata(agentRoot).directory || ports.canonical(agentRoot) !== agentRoot) {
        throw new Error('unit isolation operational parent must be a physical checkout directory');
    }
    const fixtures = join(agentRoot, 'guard-storage-fixtures');
    try {
        ports.metadata(fixtures);
    } catch {
        ports.mkdir(fixtures, 0o755);
    }
    if (
        !ports.metadata(fixtures).directory ||
        ports.canonical(fixtures) !== fixtures ||
        ports.metadata(fixtures).device !== ports.metadata(root).device
    ) {
        throw new Error('unit isolation storage must remain on the checkout device');
    }
    const nonce = ports.nonce();
    if (!/^[a-f0-9-]{36}$/.test(nonce)) {
        throw new Error('unit isolation nonce is invalid');
    }
    const context = prepareExecutionContext(ports, root, uid, nonce);
    for (const path of [context.home, context.store, context.temp]) {
        ports.mkdir(path, 0o700);
    }
    const contextPath = join(fixtures, `unit-account-${nonce}.json`);
    ports.write(contextPath, JSON.stringify(context), 0o600);
    requireSuccess(
        setupCommand(ports, '/usr/sbin/groupadd', ['--gid', String(uid), context.account], root),
        'group allocation'
    );
    requireSuccess(
        setupCommand(
            ports,
            '/usr/sbin/useradd',
            [
                '--system',
                '--uid',
                String(uid),
                '--gid',
                String(uid),
                '--no-create-home',
                '--no-log-init',
                '-K',
                `SYS_UID_MAX=${uid}`,
                '--password',
                '!',
                '--home-dir',
                context.home,
                '--shell',
                '/usr/sbin/nologin',
                context.account,
            ],
            root
        ),
        'account allocation'
    );
    requireSuccess(
        setupCommand(
            ports,
            context.node,
            [join(root, helperName), 'prepare-directories', '--context-json', JSON.stringify(context)],
            root
        ),
        'directory preparation'
    );
    requireSuccess(droppedCommand(ports, context, 'verify'), 'unprivileged executable admission');
    return contextPath;
}

function parseAffectedSpecs(shard: string | undefined): string[] {
    if (shard === undefined || shard === '') {
        throw new Error('unit affected-specs requires non-empty specs');
    }
    const specs = shard.split(',');
    if (specs.includes('')) {
        throw new Error('unit affected-specs requires valid comma-separated specs');
    }
    return specs;
}

function runAffectedSpecsPhase(
    context: UnitIsolationContext,
    shard: string | undefined,
    ports: UnitIsolationPorts
): number {
    const specs = parseAffectedSpecs(shard);
    const absoluteSpecs = resolveSelectedSpecPaths(context.workspace, specs);
    const guardSpecs: string[] = [];
    const regularSpecs: string[] = [];
    for (let index = 0; index < specs.length; index += 1) {
        const spec = specs[index];
        const absoluteSpec = absoluteSpecs[index];
        if (spec === undefined || absoluteSpec === undefined) {
            continue;
        }
        if (isIsolatedAccountUnitSpec(spec)) {
            guardSpecs.push(absoluteSpec);
        } else {
            regularSpecs.push(absoluteSpec);
        }
    }
    console.info(
        `unit isolation admitted: uid=${context.uid} gid=${context.gid} groups=empty caps=empty no-new-privs=1 phase=affected-specs specs=${specs.length}`
    );
    const baseEnv = safeEnvironment(context);
    for (const guardSpec of guardSpecs) {
        const guardStatus =
            ports.run(context.pnpm, ['run', 'test:run', guardSpec], {
                cwd: context.workspace,
                env: { ...baseEnv, VITEST_MAX_WORKERS: '1' },
                inheritOutput: true,
            }).status ?? 1;
        if (guardStatus !== 0) {
            return guardStatus;
        }
    }
    if (regularSpecs.length === 0) {
        return 0;
    }
    return (
        ports.run(context.pnpm, ['run', 'test:run', ...regularSpecs, '--maxWorkers=2'], {
            cwd: context.workspace,
            env: baseEnv,
            inheritOutput: true,
        }).status ?? 1
    );
}

export function runUnitPhase(
    context: UnitIsolationContext,
    phase: string,
    shard: string | undefined,
    ports: UnitIsolationPorts = nativePorts()
): number {
    assertUnitRuntime(context, ports.read('/proc/self/status'), ports);
    if (phase === 'verify') {
        return (
            ports.run(context.node, [join(context.workspace, 'scripts/verifyUnitStorageIsolation.ts')], {
                cwd: context.workspace,
                env: safeEnvironment(context),
                inheritOutput: true,
            }).status ?? 1
        );
    }
    if (phase === 'affected-specs') {
        return runAffectedSpecsPhase(context, shard, ports);
    }
    const reportsCoverage = phase === 'coverage-shard';
    if (phase !== 'install' && phase !== 'browsers' && !reportsCoverage) {
        throw new Error('unit isolation phase is invalid');
    }
    if (reportsCoverage && !isValidUnitShard(shard, unitCoverageShardCount)) {
        throw new Error(
            `unit ${phase} requires a shard index from 1 through ${unitCoverageShardCount} with count ${unitCoverageShardCount}`
        );
    }
    const options = { cwd: context.workspace, env: safeEnvironment(context), inheritOutput: true };
    const failureReportFile = join(context.temp, UNIT_FAILURE_SHARD_DIRECTORY, UNIT_FAILURE_WORKER_JSON);
    if (reportsCoverage) {
        console.info(
            `unit isolation admitted: uid=${context.uid} gid=${context.gid} groups=empty caps=empty no-new-privs=1 phase=storage`
        );
        const guardOptions = {
            ...options,
            env: {
                ...options.env,
                VITEST_MAX_WORKERS: '1',
                [UNIT_FAILURE_REPORT_FILE_ENV]: failureReportFile,
                [UNIT_FAILURE_PARTIAL_ENV]: '1',
            },
        };
        for (const spec of ISOLATED_ACCOUNT_UNIT_SPECS) {
            const guardStatus = ports.run(context.pnpm, ['run', 'test:run', spec], guardOptions).status ?? 1;
            if (guardStatus !== 0) {
                return guardStatus;
            }
        }
    }
    console.info(
        `unit isolation admitted: uid=${context.uid} gid=${context.gid} groups=empty caps=empty no-new-privs=1 phase=${phase}${shard === undefined ? '' : ` shard=${shard}`}`
    );
    let args = [
        'run',
        'test:run',
        `--shard=${shard}`,
        ...ISOLATED_ACCOUNT_UNIT_SPECS.map((spec) => `--exclude=${spec}`),
    ];
    if (reportsCoverage) {
        args.push(
            '--coverage',
            '--coverage.provider=istanbul',
            '--coverage.reporter=json',
            `--coverage.reportsDirectory=${join(context.temp, unitCoverageShardDirectory)}`
        );
        options.env[PR_UNIT_COVERAGE_SHARD_ENV] = '1';
        options.env[PR_UNIT_COVERAGE_SOURCE_HEAD_ENV] = context.sourceHead;
        options.env[UNIT_FAILURE_REPORT_FILE_ENV] = failureReportFile;
    }
    if (phase === 'install') {
        args = ['install', '--frozen-lockfile', '--store-dir', context.store];
    }
    // Default chromium.launch() uses the pinned headless shell under the account's
    // private HOME, so the shard needs no full Chromium or shared browser path.
    if (phase === 'browsers') {
        args = ['exec', 'playwright', 'install', 'chromium', '--only-shell'];
    }
    return ports.run(context.pnpm, args, options).status ?? 1;
}

export function exportUnitFailurePhase(
    path: string,
    shard: string | undefined,
    ports: UnitIsolationPorts = nativePorts()
): number {
    const context = loadValidatedContext(path, ports);
    exportUnitFailureShard(ports, context, shard ?? '', ports.env.SHARD_OUTCOME);
    return 0;
}

export function launchUnitPhase(
    path: string,
    phase: string,
    shard: string | undefined,
    ports: UnitIsolationPorts = nativePorts()
): number {
    const context = loadValidatedContext(path, ports);
    const start = performance.now();
    const phaseStatus = droppedCommand(ports, context, phase, shard).status ?? 1;
    return finalizeUnitPhase(ports, context, phase, shard, phaseStatus, start, performance.now());
}

function argument(args: string[], key: string): string {
    const value = args[args.indexOf(key) + 1];
    if (!args.includes(key) || value === undefined) {
        throw new Error(`unit isolation requires ${key}`);
    }
    return value;
}

function flagValue(args: string[], flag: string): string | undefined {
    const inline = args.find((value) => value.startsWith(`${flag}=`));
    if (inline !== undefined) {
        return inline.slice(flag.length + 1);
    }
    return args.includes(flag) ? argument(args, flag) : undefined;
}

async function main(args: string[], ports: MonitoredUnitIsolationPorts): Promise<number> {
    const mode = args[0];
    if (mode === 'prepare') {
        const output = ports.env.GITHUB_OUTPUT;
        if (output === undefined) {
            throw new Error('unit isolation requires the step output file');
        }
        const context = prepareUnitIsolation(ports);
        writeFileSync(output, `context=${context}\n`, { flag: 'a' });
        return 0;
    }
    if (mode === 'prepare-directories') {
        const root = workspace(ports, true);
        const context = parseContext(argument(args, '--context-json'));
        if (context.sourceWorkspace !== root) {
            throw new Error('unit setup checkout mismatch');
        }
        unusedUid(ports, context.uid);
        const privateRoot = dirname(context.home);
        if (ports.canonical(privateRoot) !== privateRoot || ports.metadata(privateRoot).uid !== context.runnerUid) {
            throw new Error('unit setup execution root ownership mismatch');
        }
        ownCheckoutDirectories({ workspace: privateRoot, uid: context.uid, gid: context.gid });
        return 0;
    }
    const shard = flagValue(args, '--shard');
    const specs = flagValue(args, '--specs');
    if (mode === 'execute') {
        const phase = argument(args, '--phase');
        return runUnitPhase(
            parseContext(argument(args, '--context-json')),
            phase,
            phase === 'affected-specs' ? specs : shard,
            ports
        );
    }
    if (mode === 'export-failures') {
        return exportUnitFailurePhase(argument(args, '--context'), shard, ports);
    }
    if (mode === 'affected-specs') {
        return await launchMonitoredUnitPhase(
            argument(args, '--context'),
            mode,
            specs ?? argument(args, '--specs'),
            ports
        );
    }
    if (mode === 'install' || mode === 'browsers' || mode === 'coverage-shard') {
        return await launchMonitoredUnitPhase(argument(args, '--context'), mode, shard, ports);
    }
    throw new Error('unit isolation command is invalid');
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        process.exitCode = await main(process.argv.slice(2), nativePorts());
    } catch (error) {
        console.error(error instanceof Error ? error.message : 'unit isolation failed');
        process.exitCode = 1;
    }
}
