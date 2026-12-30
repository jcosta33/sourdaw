import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { NativeCommandOwnershipError, runCommand, type NativeTestResult } from './nativeCommand.ts';

export { NativeCommandOwnershipError, runCommand, type NativeTestResult } from './nativeCommand.ts';

const SOURCE = 'crates/sourdaw-native/src/commands/engine_transport/maps.rs';
const TEST_SOURCE = 'crates/sourdaw-native/src/commands/engine_transport/tests/projection.rs';
const PREFIX = 'commands::engine_transport::tests::projection::';
const BUILD_TIMEOUT_MS = 600_000;
type TransportMutation = {
    name: string;
    replacements: ReadonlyArray<readonly [string, string]>;
    cases: ReadonlyArray<readonly [string, string]>;
};
const MUTATIONS: readonly TransportMutation[] = [
    {
        name: 'adjacent-keep-first',
        replacements: [['=> *previous = segment,', '=> {},']],
        cases: [
            ['tempo_segments_under_one_frame_apart_install_as_the_later_one', 'assertion `left == right` failed'],
            ['meter_segments_under_one_frame_apart_install_as_the_later_one', 'assertion `left == right` failed'],
            ['every_projected_map_installs_with_the_last_change_governing_each_frame', 'tempo at frame'],
        ],
    },
    {
        name: 'malformed-hidden-by-collapse',
        replacements: [
            ['if beats_per_minute <= 0.0 {', 'if false {'],
            ['if segment.numerator == 0 || segment.denominator == 0 {', 'if false {'],
        ],
        cases: [
            ['a_malformed_tempo_sharing_a_frame_is_still_refused', 'a tempo of 0 is refused'],
            ['a_malformed_meter_sharing_a_frame_is_still_refused', 'a 0/4 meter is refused'],
        ],
    },
    {
        name: 'nonadjacent-frame-fold',
        replacements: [
            ['kept.last_mut()', 'kept.iter_mut().find(|previous| start_frame(previous) == start_frame(&segment))'],
        ],
        cases: [
            ['a_tempo_frame_repeated_after_a_later_one_is_still_refused', 'a repeat is refused'],
            ['a_meter_frame_repeated_after_a_later_one_is_still_refused', 'a repeat is refused'],
        ],
    },
];

type CaseRecord = {
    phase: string;
    spec: string;
    code: number | null;
    signal: string | null;
    log: string;
    failure?: string;
    ownershipDiagnostic?: NativeTestResult['ownershipDiagnostic'];
    processDiagnostic?: NativeTestResult['processDiagnostic'];
};
type BuildRecord = {
    phase: string;
    sourceDigest: string;
    deadlineMs: number;
    durationMs: number;
    status: 'running' | 'passed' | 'failed' | 'ownership-unconfirmed';
    code: number | null;
    signal: string | null;
    failure?: string;
    ownershipDiagnostic?: NativeTestResult['ownershipDiagnostic'];
    processDiagnostic?: NativeTestResult['processDiagnostic'];
    log: string;
};

function digest(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

export function assertNativeSourceBinding(input: {
    head: string | undefined;
    base: string | undefined;
    integration: string | undefined;
    checkout: string;
    status: string;
}): { head: string; base: string } {
    if (
        input.head === undefined ||
        input.base === undefined ||
        input.integration === undefined ||
        !/^[a-f0-9]{40}$/u.test(input.head) ||
        !/^[a-f0-9]{40}$/u.test(input.base) ||
        !/^[a-f0-9]{40}$/u.test(input.integration) ||
        input.checkout !== input.integration ||
        input.status !== ''
    ) {
        throw new Error('Expected clean native integration checkout and immutable event SHAs');
    }
    return { head: input.head, base: input.base };
}

export function assertNightlyNativeSourceBinding(input: {
    commit: string | undefined;
    checkout: string;
    status: string;
}): { commit: string } {
    if (
        input.commit === undefined ||
        !/^[a-f0-9]{40}$/u.test(input.commit) ||
        input.checkout !== input.commit ||
        input.status !== ''
    ) {
        throw new Error('Expected clean native-macos nightly checkout and immutable commit SHA');
    }
    return { commit: input.commit };
}

export function assertNativeWarmGraph(candidate: string, warm: string): void {
    if (candidate !== warm) {
        throw new Error('Candidate graph differs from the already-warm native integration graph');
    }
}

export function mutateTransportSource(source: string, mutation: string): string {
    const selected = MUTATIONS.find((entry) => entry.name === mutation);
    if (selected === undefined) {
        throw new Error('Unknown mutation');
    }
    const boundary = source.indexOf('#[cfg(test)]');
    let production = boundary >= 0 ? source.slice(0, boundary) : source;
    for (const [from, to] of selected.replacements) {
        if (production.split(from).length !== 2) {
            throw new Error(`Mutation ${mutation}: source anchor must occur exactly once`);
        }
        production = production.replace(from, to);
    }
    return boundary >= 0 ? production + source.slice(boundary) : production;
}

export function assertNativeTestResult(result: NativeTestResult, spec: string, panic?: string): void {
    const output = result.output.replaceAll('\r', '');
    if (result.failure !== undefined || result.signal !== null || !/^running 1 test$/mu.test(output)) {
        const details = {
            code: result.code,
            signal: result.signal,
            failure: result.failure,
            ownershipDiagnostic: result.ownershipDiagnostic,
            processDiagnostic: result.processDiagnostic,
        };
        throw new Error(`Incomplete owning test execution: ${spec}; ${JSON.stringify(details)}`);
    }
    if (panic === undefined) {
        if (
            result.code !== 0 ||
            !output.includes(`test ${PREFIX}${spec} ... ok`) ||
            !/^test result: ok\. 1 passed; 0 failed;/mu.test(output)
        ) {
            throw new Error(`Original owning case did not pass: ${spec}`);
        }
        return;
    }
    if (
        result.code !== 101 ||
        !output.includes(`test ${PREFIX}${spec} ... FAILED`) ||
        !/^test result: FAILED\. 0 passed; 1 failed;/mu.test(output) ||
        !output.includes(`---- ${PREFIX}${spec} stdout ----`) ||
        !output.includes('panicked at ') ||
        !output.includes(panic) ||
        /^error(?:\[E\d+\])?: (?:could not compile|linking|failed to|cannot)/mu.test(output)
    ) {
        throw new Error(`Mutation did not produce its owning assertion failure: ${spec}`);
    }
}

async function prepareNativeBuild(input: {
    phase: string;
    sourcePath: string;
    evidencePath: string;
    builds: BuildRecord[];
    build: (timeoutMs: number) => Promise<NativeTestResult>;
}): Promise<void> {
    const record: BuildRecord = {
        phase: input.phase,
        sourceDigest: digest(readFileSync(input.sourcePath, 'utf8')),
        deadlineMs: BUILD_TIMEOUT_MS,
        durationMs: 0,
        status: 'running',
        code: null,
        signal: null,
        log: `${input.phase}-build.log`,
    };
    const save = () =>
        writeFileSync(join(input.evidencePath, 'builds.json'), `${JSON.stringify(input.builds, null, 2)}\n`);
    input.builds.push(record);
    writeFileSync(join(input.evidencePath, record.log), '');
    save();
    const started = performance.now();
    let result: NativeTestResult;
    try {
        result = await input.build(record.deadlineMs);
    } catch (error) {
        record.durationMs = performance.now() - started;
        record.failure = error instanceof NativeCommandOwnershipError ? error.reason : 'child-command-rejected';
        record.status = error instanceof NativeCommandOwnershipError ? 'ownership-unconfirmed' : 'failed';
        if (error instanceof NativeCommandOwnershipError) {
            record.ownershipDiagnostic = error.ownershipDiagnostic;
            record.processDiagnostic = error.processDiagnostic;
            writeFileSync(join(input.evidencePath, record.log), error.output);
        }
        save();
        throw error;
    }
    record.durationMs = performance.now() - started;
    record.code = result.code;
    record.signal = result.signal;
    record.failure = result.failure;
    record.ownershipDiagnostic = result.ownershipDiagnostic;
    record.processDiagnostic = result.processDiagnostic;
    const passed = result.code === 0 && result.signal === null && result.failure === undefined;
    record.status = passed ? 'passed' : 'failed';
    writeFileSync(join(input.evidencePath, record.log), result.output);
    save();
    if (!passed) {
        throw new Error(`Native compilation failed: ${input.phase}; ${JSON.stringify(record)}`);
    }
}

/** This runner owns only the fixed transport contract; the host supplies isolated exact-head source. */
export async function verifyTransportMutations(options: {
    sourcePath: string;
    testSourcePath: string;
    evidencePath: string;
    build: (timeoutMs: number) => Promise<NativeTestResult>;
    runCase: (spec: string) => Promise<NativeTestResult>;
}): Promise<{ sourceDigest: string; restoredDigest: string; builds: BuildRecord[]; cases: CaseRecord[] }> {
    const original = readFileSync(options.sourcePath, 'utf8');
    const testSource = readFileSync(options.testSourcePath, 'utf8');
    const cases: CaseRecord[] = [];
    const builds: BuildRecord[] = [];
    let ownershipFailure: NativeCommandOwnershipError | undefined;
    const restoreSource = () => {
        if (ownershipFailure !== undefined) {
            throw ownershipFailure;
        }
        writeFileSync(options.sourcePath, original);
        if (readFileSync(options.sourcePath, 'utf8') !== original) {
            throw new Error('Owning source restoration failed');
        }
    };
    const allCases = MUTATIONS.flatMap((entry) => entry.cases);
    mkdirSync(options.evidencePath, { recursive: true });
    for (const [spec] of allCases) {
        if (!testSource.includes(`fn ${spec}()`)) {
            throw new Error(`Missing owning case: ${spec}`);
        }
    }
    for (const mutation of MUTATIONS) {
        mutateTransportSource(original, mutation.name);
    }
    const runOwned = async (command: () => Promise<NativeTestResult>) => {
        try {
            return await command();
        } catch (error) {
            if (error instanceof NativeCommandOwnershipError) {
                ownershipFailure = error;
            }
            throw error;
        }
    };
    const prepare = (phase: string) =>
        prepareNativeBuild({
            phase,
            sourcePath: options.sourcePath,
            evidencePath: options.evidencePath,
            builds,
            build: (timeoutMs) => runOwned(() => options.build(timeoutMs)),
        });
    const run = async (phase: string, spec: string, panic?: string) => {
        const result = await runOwned(() => options.runCase(spec));
        const log = `${phase}-${spec}.log`;
        writeFileSync(join(options.evidencePath, log), result.output);
        cases.push({
            phase,
            spec: `${PREFIX}${spec}`,
            code: result.code,
            signal: result.signal,
            log,
            failure: result.failure,
            ownershipDiagnostic: result.ownershipDiagnostic,
            processDiagnostic: result.processDiagnostic,
        });
        writeFileSync(join(options.evidencePath, 'cases.json'), `${JSON.stringify(cases, null, 2)}\n`);
        assertNativeTestResult(result, spec, panic);
    };
    try {
        await prepare('baseline');
        for (const [spec] of allCases) {
            await run('baseline', spec);
        }
        for (const mutation of MUTATIONS) {
            const mutated = mutateTransportSource(original, mutation.name);
            writeFileSync(join(options.evidencePath, `${mutation.name}.source.sha256`), `${digest(mutated)}\n`);
            writeFileSync(options.sourcePath, mutated);
            try {
                await prepare(mutation.name);
                for (const [spec, panic] of mutation.cases) {
                    await run(mutation.name, spec, panic);
                }
            } finally {
                restoreSource();
            }
            console.log(`native-transport-mutation ${mutation.name}: mutation-detected`);
        }
        await prepare('restored');
        for (const [spec] of allCases) {
            await run('restored', spec);
        }
        if (readFileSync(options.sourcePath, 'utf8') !== original) {
            throw new Error('Final owning source differs from the reviewed source');
        }
        return {
            sourceDigest: digest(original),
            restoredDigest: digest(readFileSync(options.sourcePath, 'utf8')),
            builds,
            cases,
        };
    } finally {
        restoreSource();
    }
}

function childEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const name of [
        'PATH',
        'HOME',
        'TMPDIR',
        'SDKROOT',
        'DEVELOPER_DIR',
        'RUSTUP_HOME',
        'CARGO_HOME',
        'CARGO_INCREMENTAL',
    ]) {
        if (source[name] !== undefined) {
            environment[name] = source[name];
        }
    }
    return environment;
}

type GitCommand = (...args: string[]) => Promise<string>;

async function hasFeatureTransportChanges(git: GitCommand, base: string, head: string): Promise<boolean> {
    // An advanced event base can contain main-only changes absent from the feature.
    const featureBase = await git('merge-base', '--all', base, head);
    if (!/^[a-f0-9]{40}$/u.test(featureBase)) {
        throw new Error('Expected one immutable merge base for native source scope');
    }
    return (await git('diff', '--name-only', featureBase, head, '--', SOURCE.replace('/maps.rs', '*'))) !== '';
}

async function nativeGraphDigest(git: GitCommand, sha: string): Promise<string> {
    const files = (await git('ls-tree', '-r', '--name-only', sha))
        .split('\n')
        .filter(
            (path) =>
                path === 'Cargo.lock' ||
                path === '.cargo/config.toml' ||
                path === 'rust-toolchain.toml' ||
                path === 'Cargo.toml' ||
                path.endsWith('/Cargo.toml')
        );
    const blobs: string[] = [];
    for (const path of files) {
        blobs.push(`${path}:${await git('rev-parse', `${sha}:${path}`)}`);
    }
    return digest(blobs.join('\n'));
}

async function proveIsolatedTransport(context: {
    root: string;
    head: string;
    target: string;
    evidencePath: string;
    env: NodeJS.ProcessEnv;
    git: GitCommand;
    record: Record<string, unknown>;
}): ReturnType<typeof verifyTransportMutations> {
    const { root, head, target, evidencePath, env, git, record } = context;
    const candidate = join(root, '.agents/review-worktrees', `native-transport-${head}`);
    if (existsSync(candidate)) {
        throw new Error('Candidate worktree already exists');
    }
    await git('worktree', 'add', '--detach', candidate, head);
    await git('worktree', 'lock', '--reason', 'hosted native transport mutation probe', candidate);
    const sourcePath = join(candidate, SOURCE);
    record.sourceBlob = await git('rev-parse', `${head}:${SOURCE}`);
    const original = readFileSync(sourcePath, 'utf8');
    record.sourceDigest = digest(original);
    record.testDigest = digest(readFileSync(join(candidate, TEST_SOURCE), 'utf8'));
    const toolchain = await runCommand('rustc', ['-vV'], candidate, env);
    if (toolchain.code !== 0 || toolchain.failure !== undefined || toolchain.signal !== null) {
        throw new Error('Pinned native toolchain unavailable');
    }
    record.toolchain = toolchain.output.trim();
    for (const mutation of MUTATIONS) {
        let restorationAdmitted = true;
        try {
            writeFileSync(sourcePath, mutateTransportSource(original, mutation.name));
            writeFileSync(
                join(evidencePath, `${mutation.name}.patch`),
                await git('-C', candidate, 'diff', '--', SOURCE)
            );
        } catch (error) {
            restorationAdmitted = !(error instanceof NativeCommandOwnershipError);
            throw error;
        } finally {
            if (restorationAdmitted) {
                writeFileSync(sourcePath, original);
            }
        }
    }
    const proof = await verifyTransportMutations({
        sourcePath,
        testSourcePath: join(candidate, TEST_SOURCE),
        evidencePath,
        build: (timeoutMs) =>
            runCommand(
                'cargo',
                ['test', '--locked', '--offline', '--package', 'sourdaw-native', '--lib', '--no-run'],
                candidate,
                { ...env, CARGO_TARGET_DIR: target, CARGO_NET_OFFLINE: 'true' },
                undefined,
                { timeoutMs }
            ),
        runCase: (spec) =>
            runCommand(
                'cargo',
                [
                    'test',
                    '--locked',
                    '--offline',
                    '--package',
                    'sourdaw-native',
                    '--lib',
                    `${PREFIX}${spec}`,
                    '--',
                    '--exact',
                    '--test-threads=1',
                ],
                candidate,
                { ...env, CARGO_TARGET_DIR: target, CARGO_NET_OFFLINE: 'true' }
            ),
    });
    if ((await git('-C', candidate, 'status', '--porcelain')) !== '') {
        throw new Error('Candidate tree differs after restoration');
    }
    return proof;
}

type HostedProbeContext = {
    root: string;
    environment: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
};

async function admitHostedSource(context: {
    environment: NodeJS.ProcessEnv;
    checkout: string;
    status: string;
    nightly: boolean;
    git: GitCommand;
}): Promise<string | undefined> {
    const { environment, checkout, status, nightly, git } = context;
    if (nightly) {
        return assertNightlyNativeSourceBinding({
            commit: environment.GITHUB_SHA,
            checkout,
            status,
        }).commit;
    }
    const binding = assertNativeSourceBinding({
        head: environment.HEAD_SHA,
        base: environment.BASE_SHA,
        integration: environment.GITHUB_SHA,
        checkout,
        status,
    });
    if (
        (await git('rev-parse', `${binding.head}^{commit}`)) !== binding.head ||
        (await git('rev-parse', `${binding.base}^{commit}`)) !== binding.base
    ) {
        throw new Error('Event commits were not fetched by the isolated checkout');
    }
    if (!(await hasFeatureTransportChanges(git, binding.base, binding.head))) {
        return undefined;
    }
    return binding.head;
}

export async function hostedProbe(
    context: HostedProbeContext = {
        root: resolvePath(import.meta.dirname, '..'),
        environment: process.env,
        platform: process.platform,
    }
): Promise<void> {
    const { root, environment, platform } = context;
    const evidencePath = join(root, '.agents/artifacts/native-transport-mutations');
    mkdirSync(evidencePath, { recursive: true });
    const nightly = environment.SOURDAW_NATIVE_TRANSPORT_NIGHTLY === '1';
    const record: Record<string, unknown> = {
        format: 'native-transport-mutations-v1',
        mode: nightly ? 'nightly' : 'pull-request',
        headSha: nightly ? environment.GITHUB_SHA : environment.HEAD_SHA,
        integrationSha: environment.GITHUB_SHA,
        runId: environment.GITHUB_RUN_ID,
        runAttempt: environment.GITHUB_RUN_ATTEMPT,
        result: 'incomplete',
        restored: false,
    };
    const save = () => writeFileSync(join(evidencePath, 'summary.json'), `${JSON.stringify(record, null, 2)}\n`);
    const output = (value: string) => {
        if (environment.GITHUB_OUTPUT === undefined) {
            throw new Error('Missing GitHub output file');
        }
        appendFileSync(environment.GITHUB_OUTPUT, `${value}\n`);
    };
    const env = childEnvironment(environment);
    const git = async (...args: string[]) => {
        const result = await runCommand('git', args, root, env);
        if (result.code !== 0 || result.signal !== null || result.failure !== undefined) {
            const diagnostic = {
                operation: args[0],
                commit: args.find((argument) => /^[a-f0-9]{40}(?:\^\{commit\})?$/u.test(argument)),
                code: result.code,
                signal: result.signal,
                failure: result.failure,
                ownershipDiagnostic: result.ownershipDiagnostic,
                processDiagnostic: result.processDiagnostic,
            };
            throw new Error(`Git source admission failed: ${JSON.stringify(diagnostic)}`);
        }
        return result.output.trim();
    };
    save();
    try {
        if (
            environment.GITHUB_ACTIONS !== 'true' ||
            platform !== 'darwin' ||
            environment.GITHUB_JOB !== 'native-macos' ||
            environment.GITHUB_WORKSPACE === undefined ||
            realpathSync(environment.GITHUB_WORKSPACE) !== realpathSync(root)
        ) {
            throw new Error(
                nightly
                    ? 'Expected clean native-macos nightly checkout and immutable commit SHA'
                    : 'Expected clean native-macos integration checkout and immutable event SHAs'
            );
        }
        const checkout = await git('rev-parse', 'HEAD');
        const status = await git('status', '--porcelain');
        const head = await admitHostedSource({ environment, checkout, status, nightly, git });
        if (head === undefined) {
            record.result = 'not-scheduled';
            record.reason = 'owning source unchanged';
            record.restored = true;
            save();
            output('restored=true');
            console.log('native-transport-mutations: not-scheduled; owning source unchanged');
            return;
        }
        const graphDigest = await nativeGraphDigest(git, head);
        record.graphDigest = graphDigest;
        assertNativeWarmGraph(graphDigest, await nativeGraphDigest(git, 'HEAD'));
        const target = join(root, 'target');
        if (!existsSync(join(target, 'debug/deps')) || realpathSync(target) !== target) {
            throw new Error('Missing job-private already-warm native target');
        }
        record.target = target;
        const proof = await proveIsolatedTransport({ root, head, target, evidencePath, env, git, record });
        record.proof = proof;
        record.result = 'mutation-detected';
        record.restored = true;
        save();
        output('restored=true');
        console.log(`native-transport-mutations: mutation-detected; source-restored ${proof.restoredDigest}`);
    } catch (error) {
        record.error = error instanceof Error ? error.message : 'Native transport probe failed';
        save();
        throw error;
    }
}

if (process.argv[1] !== undefined && resolvePath(process.argv[1]) === fileURLToPath(import.meta.url)) {
    hostedProbe().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : 'Native transport probe failed');
        process.exitCode = 1;
    });
}
