import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { types } from 'node:util';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';

import {
    assertNativeSourceBinding,
    assertNativeTestResult,
    assertNativeWarmGraph,
    assertNightlyNativeSourceBinding,
    hostedProbe,
    mutateTransportSource,
    NativeCommandOwnershipError,
    runCommand,
    verifyTransportMutations,
} from '../verifyNativeTransportMutations';

import type { NativeTestResult } from '../verifyNativeTransportMutations';

const source = readFileSync(
    join(import.meta.dirname, '../../crates/sourdaw-native/src/commands/engine_transport/maps.rs'),
    'utf8'
);
const testSource = readFileSync(
    join(import.meta.dirname, '../../crates/sourdaw-native/src/commands/engine_transport/tests/projection.rs'),
    'utf8'
);
const roots: string[] = [];
afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

function passing(spec: string): NativeTestResult {
    return {
        code: 0,
        signal: null,
        output: `running 1 test\ntest commands::engine_transport::tests::projection::${spec} ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 900 filtered out\n`,
    };
}

function failing(spec: string, panic: string): NativeTestResult {
    return {
        code: 101,
        signal: null,
        output: `running 1 test\ntest commands::engine_transport::tests::projection::${spec} ... FAILED\n---- commands::engine_transport::tests::projection::${spec} stdout ----\nthread '${spec}' panicked at crates/sourdaw-native/src/commands/engine_transport/maps.rs:1:1:\n${panic}\ntest result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 900 filtered out\n`,
    };
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-native-probe-control-'));
    roots.push(root);
    const sourcePath = join(root, 'source.rs');
    const testSourcePath = join(root, 'tests.rs');
    const evidencePath = join(root, 'evidence');
    writeFileSync(sourcePath, source);
    writeFileSync(testSourcePath, testSource);
    return {
        sourcePath,
        testSourcePath,
        evidencePath,
        build: async (): Promise<NativeTestResult> => ({ code: 0, signal: null, output: 'Finished test profile\n' }),
    };
}

describe('native transport source mutations', () => {
    it('changes the production equal-frame arm and preserves an inline test suffix', () => {
        const inline = `${source}\n#[cfg(test)]\nmod tests {\n    const INLINE_SUFFIX: &str = "=> *previous = segment,";\n}\n`;
        const mutated = mutateTransportSource(inline, 'adjacent-keep-first');
        expect(mutated).not.toBe(inline);
        expect(mutated.split('#[cfg(test)]')[0]).not.toContain('=> *previous = segment,');
        expect(mutated.split('#[cfg(test)]')[1]).toBe(inline.split('#[cfg(test)]')[1]);
    });

    it('disables both raw-value guards before collapse', () => {
        const mutated = mutateTransportSource(source, 'malformed-hidden-by-collapse');
        expect(mutated).not.toContain('if beats_per_minute <= 0.0 {');
        expect(mutated).not.toContain('if segment.numerator == 0 || segment.denominator == 0 {');
        expect(mutated.match(/if false \{/gu)).toHaveLength(2);
    });

    it('searches earlier kept frames without changing an inline test suffix or engine constructors', () => {
        const inline = `${source}\n#[cfg(test)]\nmod tests {\n    const INLINE_SUFFIX: &str = "kept.last_mut()";\n}\n`;
        const mutated = mutateTransportSource(inline, 'nonadjacent-frame-fold');
        expect(mutated).toContain('kept.iter_mut().find(');
        expect(mutated).toContain('TempoMap::new(&tempo_segments');
        expect(mutated.split('#[cfg(test)]')[1]).toBe(inline.split('#[cfg(test)]')[1]);
    });

    it('refuses absent or ambiguous source anchors and unknown mutations', () => {
        expect(() => mutateTransportSource('', 'adjacent-keep-first')).toThrow();
        expect(() =>
            mutateTransportSource(source.replace('=> *previous = segment,', '=> {}'), 'adjacent-keep-first')
        ).toThrow();
        expect(() =>
            mutateTransportSource(
                source.replace('=> *previous = segment,', '=> *previous = segment, => *previous = segment,'),
                'adjacent-keep-first'
            )
        ).toThrow();
        expect(() => mutateTransportSource(source, 'arbitrary')).toThrow();
    });
});

describe('source and warm-graph admission', () => {
    it('loads the hosted runner through Node native TypeScript without starting a probe', () => {
        const result = spawnSync(
            process.execPath,
            ['--input-type=module', '-e', "await import('./scripts/verifyNativeTransportMutations.ts')"],
            {
                cwd: join(import.meta.dirname, '../..'),
                encoding: 'utf8',
                env: { PATH: process.env.PATH },
            }
        );
        expect(result.stderr).toBe('');
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('');
    });
    it('fetches the immutable event base when the integration parent has advanced', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-native-checkout-'));
        roots.push(root);
        const origin = join(root, 'origin');
        mkdirSync(origin);
        const git = (cwd: string, args: string[]) => {
            const result = spawnSync('git', args, {
                cwd,
                encoding: 'utf8',
                env: {
                    PATH: process.env.PATH,
                    HOME: root,
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'fixture',
                    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
                    GIT_COMMITTER_NAME: 'fixture',
                    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
                },
            });
            if (result.status !== 0) {
                throw new Error(`Fixture Git ${args[0]} failed: ${result.stderr}`);
            }
            return result.stdout.trim();
        };
        git(origin, ['init', '--initial-branch=main']);
        git(origin, ['commit', '--allow-empty', '-m', 'event base']);
        const base = git(origin, ['rev-parse', 'HEAD']);
        git(origin, ['checkout', '-b', 'candidate']);
        git(origin, ['commit', '--allow-empty', '-m', 'candidate']);
        const head = git(origin, ['rev-parse', 'HEAD']);
        git(origin, ['checkout', 'main']);
        git(origin, ['commit', '--allow-empty', '-m', 'main advanced']);
        git(origin, ['merge', '--no-ff', 'candidate', '-m', 'integration']);
        const integration = git(origin, ['rev-parse', 'HEAD']);
        const fullHistoryFetchDepth = 0;
        const fetch = (name: string, fetchDepth: number) => {
            const checkout = join(root, name);
            mkdirSync(checkout);
            git(checkout, ['init']);
            git(checkout, ['remote', 'add', 'origin', origin]);
            const args = ['-c', 'protocol.version=2', 'fetch', '--no-tags', '--no-recurse-submodules'];
            if (fetchDepth > 0) {
                args.push(`--depth=${fetchDepth}`);
            }
            args.push('origin', `+${integration}:refs/remotes/pull/fixture/merge`);
            git(checkout, args);
            return checkout;
        };
        const shallow = fetch('shallow', 2);
        expect(() => git(shallow, ['rev-parse', '--verify', `${base}^{commit}`])).toThrow();
        const checkout = fetch('configured', fullHistoryFetchDepth);
        expect(git(checkout, ['rev-parse', '--verify', `${base}^{commit}`])).toBe(base);
        expect(git(checkout, ['rev-parse', '--verify', `${head}^{commit}`])).toBe(head);
        expect(git(checkout, ['rev-parse', '--verify', `${integration}^{commit}`])).toBe(integration);
    });
    const input = {
        head: 'a'.repeat(40),
        base: 'b'.repeat(40),
        integration: 'c'.repeat(40),
        checkout: 'c'.repeat(40),
        status: '',
    };
    it('binds immutable event commits to the clean integration checkout', () => {
        expect(assertNativeSourceBinding(input)).toEqual({ head: input.head, base: input.base });
    });
    it.each([
        { head: undefined },
        { base: undefined },
        { integration: undefined },
        { head: 'main' },
        { base: '--help' },
        { integration: 'HEAD' },
        { checkout: 'd'.repeat(40) },
        { status: ' M source.rs' },
    ])('refuses incomplete, redirected or dirty source %j', (change) => {
        expect(() => assertNativeSourceBinding({ ...input, ...change })).toThrow();
    });
    it('rejects a candidate whose graph differs from the warm owning graph', () => {
        expect(() => assertNativeWarmGraph('same', 'same')).not.toThrow();
        expect(() => assertNativeWarmGraph('candidate-graph', 'integration-graph')).toThrow('already-warm');
    });
    const nightlyInput = {
        commit: 'd'.repeat(40),
        checkout: 'd'.repeat(40),
        status: '',
    };
    it('binds a clean Nightly checkout to the exact commit it tests', () => {
        expect(assertNightlyNativeSourceBinding(nightlyInput)).toEqual({ commit: nightlyInput.commit });
    });
    it.each([
        { commit: undefined },
        { commit: 'main' },
        { commit: '--help' },
        { checkout: 'e'.repeat(40) },
        { status: ' M source.rs' },
    ])('refuses incomplete, redirected or dirty nightly source %j', (change) => {
        expect(() => assertNightlyNativeSourceBinding({ ...nightlyInput, ...change })).toThrow();
    });
});

const transportFacade = 'crates/sourdaw-native/src/commands/engine_transport.rs';
const transportOwner = 'crates/sourdaw-native/src/commands/engine_transport/maps.rs';
const transportTests = 'crates/sourdaw-native/src/commands/engine_transport/tests/projection.rs';
const transportSourcePaths = [transportFacade, transportOwner, transportTests] as const;

function hostedSourceFixture(
    options: {
        mainTransport?: boolean;
        mainGraph?: boolean;
        featureTransport?: (typeof transportSourcePaths)[number];
        unrelatedBase?: boolean;
        nightly?: boolean;
    } = {}
) {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-native-feature-scope-'));
    roots.push(directory);
    const root = join(directory, 'checkout');
    const home = join(directory, 'home');
    const output = join(directory, 'github-output');
    mkdirSync(join(root, 'crates/sourdaw-native/src/commands/engine_transport/tests'), { recursive: true });
    mkdirSync(home);
    const environment = {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TRACE2_EVENT: '0',
        GIT_AUTHOR_NAME: 'fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    };
    const git = (...args: string[]) => {
        const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env: environment });
        if (result.status !== 0) {
            throw new Error(`Fixture Git ${args[0]} failed: ${result.stderr}`);
        }
        return result.stdout.trim();
    };
    git('init', '--initial-branch=main');
    writeFileSync(join(root, '.gitignore'), '.agents/\n');
    writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = []\n');
    for (const sourcePath of transportSourcePaths) {
        writeFileSync(join(root, sourcePath), 'pub fn original_transport() {}\n');
    }
    git('add', '.');
    git('commit', '-q', '-m', 'common ancestor');
    const original = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', 'feature');
    if (options.featureTransport !== undefined) {
        writeFileSync(join(root, options.featureTransport), 'pub fn feature_transport() {}\n');
    } else {
        writeFileSync(join(root, 'tooling.md'), 'Feature tooling only.\n');
    }
    git('add', '.');
    git('commit', '-q', '-m', 'feature change');
    const head = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    if (options.mainTransport) {
        writeFileSync(join(root, transportOwner), 'pub fn main_transport() {}\n');
    }
    if (options.mainGraph) {
        writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = []\nresolver = "3"\n');
    }
    if (options.mainTransport || options.mainGraph) {
        git('add', '.');
        git('commit', '-q', '-m', 'main advanced');
    }
    let base = git('rev-parse', 'HEAD');
    git('merge', '-q', '--no-ff', 'feature', '-m', 'integration');
    const integration = git('rev-parse', 'HEAD');
    if (options.unrelatedBase) {
        base = git('commit-tree', `${original}^{tree}`, '-m', 'unrelated event base');
    }
    const hostedEnvironment: NodeJS.ProcessEnv = {
        ...environment,
        GITHUB_ACTIONS: 'true',
        GITHUB_JOB: 'native-macos',
        GITHUB_WORKSPACE: root,
        GITHUB_SHA: integration,
        GITHUB_OUTPUT: output,
    };
    if (options.nightly) {
        hostedEnvironment.SOURDAW_NATIVE_TRANSPORT_NIGHTLY = '1';
    } else {
        hostedEnvironment.HEAD_SHA = head;
        hostedEnvironment.BASE_SHA = base;
    }
    return {
        root,
        output,
        summary: join(root, '.agents/artifacts/native-transport-mutations/summary.json'),
        environment: hostedEnvironment,
        platform: 'darwin' as const,
    };
}

describe('hosted feature scope', () => {
    it('does not schedule main-only transport and graph changes for an older tooling feature', async () => {
        const fixture = hostedSourceFixture({ mainTransport: true, mainGraph: true });
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        await hostedProbe(fixture);
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            result: 'not-scheduled',
            restored: true,
            reason: 'owning source unchanged',
        });
        expect(readFileSync(fixture.output, 'utf8')).toBe('restored=true\n');
        expect(log).toHaveBeenCalledWith('native-transport-mutations: not-scheduled; owning source unchanged');
    });

    it('does not schedule an unchanged owning source against the same event base', async () => {
        const fixture = hostedSourceFixture();
        await hostedProbe(fixture);
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            result: 'not-scheduled',
            restored: true,
        });
        expect(readFileSync(fixture.output, 'utf8')).toBe('restored=true\n');
    });

    it.each(transportSourcePaths)(
        'still requires native proof for a genuine feature transport edit to %s',
        async (featureSource) => {
            const fixture = hostedSourceFixture({ featureTransport: featureSource });
            await expect(hostedProbe(fixture)).rejects.toThrow('Missing job-private already-warm native target');
            expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
                result: 'incomplete',
                restored: false,
                error: 'Missing job-private already-warm native target',
            });
            expect(existsSync(fixture.output)).toBe(false);
        }
    );

    it('retains candidate-to-integration graph binding after a genuine feature transport edit', async () => {
        const fixture = hostedSourceFixture({ featureTransport: transportOwner, mainGraph: true });
        await expect(hostedProbe(fixture)).rejects.toThrow('Candidate graph differs from the already-warm');
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            result: 'incomplete',
            restored: false,
        });
        expect(existsSync(fixture.output)).toBe(false);
    });

    it('fails closed when the immutable event commits have no merge base', async () => {
        const fixture = hostedSourceFixture({ unrelatedBase: true });
        await expect(hostedProbe(fixture)).rejects.toThrow('Git source admission failed');
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            result: 'incomplete',
            restored: false,
        });
        expect(existsSync(fixture.output)).toBe(false);
    });

    it('fails closed when an immutable event commit is missing', async () => {
        const fixture = hostedSourceFixture();
        fixture.environment.BASE_SHA = 'f'.repeat(40);
        await expect(hostedProbe(fixture)).rejects.toThrow('Git source admission failed');
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            result: 'incomplete',
            restored: false,
        });
        expect(existsSync(fixture.output)).toBe(false);
    });
});

describe('nightly hosted source scope', () => {
    it('runs the proof for an unchanged main checkout instead of scoping it away', async () => {
        const fixture = hostedSourceFixture({ nightly: true });
        await expect(hostedProbe(fixture)).rejects.toThrow('Missing job-private already-warm native target');
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            mode: 'nightly',
            headSha: fixture.environment.GITHUB_SHA,
            integrationSha: fixture.environment.GITHUB_SHA,
            result: 'incomplete',
            restored: false,
            error: 'Missing job-private already-warm native target',
        });
        expect(existsSync(fixture.output)).toBe(false);
    });
    it('refuses a nightly checkout that is not the revision under test', async () => {
        const fixture = hostedSourceFixture({ nightly: true });
        fixture.environment.GITHUB_SHA = 'f'.repeat(40);
        await expect(hostedProbe(fixture)).rejects.toThrow(
            'Expected clean native-macos nightly checkout and immutable commit SHA'
        );
        expect(JSON.parse(readFileSync(fixture.summary, 'utf8'))).toMatchObject({
            mode: 'nightly',
            result: 'incomplete',
            restored: false,
        });
        expect(existsSync(fixture.output)).toBe(false);
    });
    it('refuses a dirty nightly checkout', async () => {
        const fixture = hostedSourceFixture({ nightly: true });
        writeFileSync(join(fixture.root, 'uncommitted.txt'), 'dirty\n');
        await expect(hostedProbe(fixture)).rejects.toThrow(
            'Expected clean native-macos nightly checkout and immutable commit SHA'
        );
        expect(existsSync(fixture.output)).toBe(false);
    });
});

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRecordList(value: unknown): value is Array<Record<string, unknown>> {
    return Array.isArray(value) && value.every(isRecord);
}

function readNightlyNativeMacosSteps(): Array<Record<string, unknown>> {
    const parsed: unknown = parseDocument(
        readFileSync(join(import.meta.dirname, '../../.github/workflows/nightly.yml'), 'utf8')
    ).toJS();
    if (!isRecord(parsed) || !isRecord(parsed.jobs)) {
        throw new Error('nightly.yml must define the native-macos job');
    }
    const job = parsed.jobs['native-macos'];
    if (!isRecord(job) || !isRecordList(job.steps)) {
        throw new Error('nightly.yml must define the native-macos steps');
    }
    return job.steps;
}

describe('nightly native transport workflow wiring', () => {
    it('runs the proof on every native-macos run and uploads its evidence', () => {
        const steps = readNightlyNativeMacosSteps();
        const names = steps.map((step) => (typeof step.name === 'string' ? step.name : ''));
        const warmIndex = names.indexOf('Test the native crate');
        const setupIndex = names.indexOf('Set up Node for native mutation proof');
        const proofIndex = names.indexOf('Verify native transport mutation sensitivity');
        const uploadIndex = names.indexOf('Upload native transport mutation evidence');
        expect(warmIndex).toBeGreaterThanOrEqual(0);
        expect(setupIndex).toBeGreaterThan(warmIndex);
        expect(proofIndex).toBeGreaterThan(setupIndex);
        expect(uploadIndex).toBeGreaterThan(proofIndex);

        const setup = steps[setupIndex];
        expect(setup?.uses).toMatch(/^actions\/setup-node@[0-9a-f]{40}$/u);
        expect(setup?.with).toEqual({ 'node-version': '${{ env.NODE_VERSION }}' });

        const proof = steps[proofIndex];
        expect(proof?.id).toBe('native-mutations');
        expect(proof?.run).toBe('node scripts/verifyNativeTransportMutations.ts');
        expect(proof?.env).toEqual({ SOURDAW_NATIVE_TRANSPORT_NIGHTLY: '1' });
        expect(proof?.['timeout-minutes']).toBe(20);
        expect(proof?.if).toBeUndefined();

        const upload = steps[uploadIndex];
        expect(upload?.uses).toMatch(/^actions\/upload-artifact@[0-9a-f]{40}$/u);
        expect(upload?.if).toBe(
            "${{ !cancelled() && (steps.native-mutations.outcome == 'success' || steps.native-mutations.outcome == 'failure') }}"
        );
        expect(upload?.with).toEqual({
            name: 'native-transport-mutations-${{ github.sha }}-${{ github.run_attempt }}',
            path: '.agents/artifacts/native-transport-mutations/',
            'if-no-files-found': 'error',
            'retention-days': 7,
        });
    });
});

describe('owning Rust assertion admission', () => {
    const spec = 'a_malformed_tempo_sharing_a_frame_is_still_refused';
    const panic = 'a tempo of 0 is refused';

    it('accepts exactly one original pass and the named expected assertion failure', () => {
        expect(() => assertNativeTestResult(passing(spec), spec)).not.toThrow();
        expect(() => assertNativeTestResult(failing(spec, panic), spec, panic)).not.toThrow();
    });

    it.each([
        ['still green', passing(spec)],
        ['successful exit with expected panic', { ...failing(spec, panic), code: 0 }],
        ['no case', { ...passing(spec), output: 'running 0 tests\ntest result: ok. 0 passed; 0 failed;' }],
        [
            'compiler error 101',
            {
                code: 101,
                signal: null,
                output: 'error[E0308]: mismatched types\nerror: could not compile sourdaw-native',
            },
        ],
        ['linker error 101', { code: 101, signal: null, output: 'error: linking with cc failed' }],
        ['network error', { code: 101, signal: null, output: 'error: failed to get serde as a dependency' }],
        ['wrong case', failing('some_other_test', panic)],
        ['different panic', failing(spec, 'unrelated panic')],
        ['timeout', { ...failing(spec, panic), failure: 'timeout' }],
        ['truncated output', { ...failing(spec, panic), failure: 'output-limit' }],
        ['killed', { ...failing(spec, panic), signal: 'SIGKILL' }],
        ['unexecuted', { ...failing(spec, panic), code: null }],
    ] satisfies Array<[string, NativeTestResult]>)('refuses %s as mutation evidence', (_label, result) => {
        expect(() => assertNativeTestResult(result, spec, panic)).toThrow();
    });

    it('does not admit a mutated failure as an original pass', () => {
        expect(() => assertNativeTestResult(failing(spec, panic), spec)).toThrow();
    });
});

function processIsAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
            return false;
        }
        throw error;
    }
}

async function waitForProcessExit(pid: number): Promise<void> {
    while (processIsAlive(pid)) {
        await wait(10);
    }
}

function fileReceipt(root: string, name: string) {
    const path = join(root, name);
    const observer = watch(root);
    const completed = new Promise<void>((resolve) => {
        const inspect = () => {
            if (existsSync(path)) {
                observer.close();
                resolve();
            }
        };
        observer.on('change', inspect);
        inspect();
    });
    return { completed, close: () => observer.close() };
}

describe('owned command process-group completion', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2_147_483_648])(
        'refuses an invalid deadline before spawning: %s',
        (timeoutMs) => {
            const spawnPort = vi.fn(() => {
                throw new Error('Invalid deadline must not spawn');
            });
            expect(() =>
                runCommand(
                    process.execPath,
                    [],
                    tmpdir(),
                    process.env,
                    { spawn: spawnPort, setTimeout, clearTimeout, process },
                    { timeoutMs }
                )
            ).toThrow('positive timer-safe integer');
            expect(spawnPort).not.toHaveBeenCalled();
        }
    );

    it('settles a timed-out owned child only after provisional inspection EPERM becomes ESRCH', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let phase: 'alive' | 'eperm' | 'absent' = 'alive';
        const owned: { child?: ChildProcess; ready?: Promise<unknown>; closed?: Promise<unknown> } = {};
        const signal = vi.fn((pid: number, requested: string | number | undefined): true => {
            expect(pid).toBe(-owned.child!.pid!);
            if (requested === 0) {
                if (phase !== 'alive') {
                    throw Object.assign(new Error('group inspection'), {
                        code: phase === 'eperm' ? 'EPERM' : 'ESRCH',
                        errno: -1,
                    });
                }
                return true;
            }
            expect(requested).toBe('SIGTERM');
            owned.child!.kill('SIGTERM');
            return true;
        });
        let settled = false;
        const completed = runCommand(
            process.execPath,
            ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000)"],
            tmpdir(),
            process.env,
            {
                spawn: (command, args, configuration) => {
                    const child = spawn(command, args, configuration);
                    owned.child = child;
                    owned.ready = once(child.stdout, 'data');
                    owned.closed = once(child, 'close');
                    child.once('close', () => {
                        phase = 'eperm';
                    });
                    return child;
                },
                setTimeout,
                clearTimeout,
                process: {
                    kill: signal,
                    once: process.once.bind(process),
                    removeListener: process.removeListener.bind(process),
                },
            }
        ).then((result) => {
            settled = true;
            return result;
        });
        try {
            await owned.ready;
            vi.advanceTimersByTime(180_000);
            await owned.closed;
            expect(settled).toBe(false);
            expect(phase).toBe('eperm');
            expect(signal.mock.calls.filter(([, requested]) => requested !== 0)).toHaveLength(1);
            phase = 'absent';
            await vi.advanceTimersByTimeAsync(50);
            const result = await completed;
            expect(result.failure).toBe('timeout');
            expect(result.ownershipDiagnostic).toBeUndefined();
            expect(signal.mock.calls.filter(([, requested]) => requested !== 0)).toEqual([
                [-owned.child!.pid!, 'SIGTERM'],
            ]);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            phase = 'absent';
            owned.child?.kill('SIGKILL');
            await owned.closed;
            await vi.advanceTimersByTimeAsync(50);
            await completed;
        }
    });
    it.each(['EACCES', 'EPERM'])(
        'retains a bounded termination %s error after the group is later absent',
        async (code) => {
            let inspections = 0;
            const signal = vi.fn((_pid: number, requested: string | number | undefined): true => {
                if (requested !== 0) {
                    throw Object.assign(new Error('private termination message'), {
                        code,
                        errno: code === 'EACCES' ? -13 : -1,
                    });
                }
                inspections += 1;
                if (inspections > 2) {
                    throw Object.assign(new Error('absent'), { code: 'ESRCH' });
                }
                return true;
            });
            const result = await runCommand(process.execPath, ['-e', 'process.exit(0)'], tmpdir(), process.env, {
                spawn,
                setTimeout,
                clearTimeout,
                process: {
                    kill: signal,
                    once: process.once.bind(process),
                    removeListener: process.removeListener.bind(process),
                },
            });
            expect(result.failure).toBe('child-descendants-survived: child-termination-failed');
            expect(result.ownershipDiagnostic).toEqual({
                operation: 'terminate',
                signal: 'SIGTERM',
                code,
                errno: code === 'EACCES' ? -13 : -1,
            });
            expect(() => assertNativeTestResult(result, 'unexecuted')).toThrow(code);
            expect(JSON.stringify(result)).not.toContain('private termination message');
        }
    );
    it.each([
        ['EIO', -5, { code: 'EIO', errno: -5 }],
        ['unsafe diagnostic text', Number.POSITIVE_INFINITY, {}],
    ] satisfies Array<[string, number, { code?: string; errno?: number }]>)(
        'retains only bounded inspection diagnostics after later absence: %s',
        async (code, errno, details) => {
            let inspections = 0;
            const snapshot = vi.fn(() => {
                expect(inspections).toBe(1);
                return { status: 'available' as const, rows: [], truncated: false };
            });
            const signal = vi.fn((_pid: number, requested: string | number | undefined): true => {
                expect(requested).toBe(0);
                inspections += 1;
                throw Object.assign(new Error('private diagnostic message'), {
                    code: inspections === 1 ? code : 'ESRCH',
                    errno,
                });
            });
            const result = await runCommand(process.execPath, ['-e', 'process.exit(0)'], tmpdir(), process.env, {
                spawn,
                setTimeout,
                clearTimeout,
                snapshot,
                now: () => 42,
                process: {
                    kill: signal,
                    once: process.once.bind(process),
                    removeListener: process.removeListener.bind(process),
                },
            });
            expect(result.failure).toBe('child-descendants-survived: child-group-inspection-failed');
            expect(result.processDiagnostic?.firstUncertainty?.snapshot).toEqual({
                status: 'available',
                rows: [],
                truncated: false,
            });
            expect(result.processDiagnostic?.timeline).toEqual(
                expect.arrayContaining([expect.objectContaining({ event: 'inspect-error', elapsedMs: 0 })])
            );
            expect(result.processDiagnostic?.firstUncertainty).toMatchObject({
                diagnostic: { operation: 'inspect', signal: 0, ...details },
                elapsedMs: 0,
            });
            expect(snapshot).toHaveBeenCalledOnce();
            expect(() => assertNativeTestResult(result, 'unexecuted')).toThrow('firstUncertainty');
            expect(result.ownershipDiagnostic).toEqual({ operation: 'inspect', signal: 0, ...details });
            expect(JSON.stringify(result)).not.toContain('private diagnostic message');
            expect(signal.mock.calls).toHaveLength(2);
            expect(() => assertNativeTestResult(result, 'unexecuted')).toThrow('Incomplete owning test execution');
        }
    );
    it.each(['interrupted', 'timeout', 'output-limit'])(
        'waits past direct-child close for a TERM-resistant descendant after %s',
        async (reason) => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-native-command-'));
            roots.push(root);
            const ready = fileReceipt(root, 'ready');
            const term = fileReceipt(root, 'descendant-term');
            const unrelated = spawn(
                process.execPath,
                [
                    '-e',
                    "process.on('SIGTERM', () => process.exit(55)); process.send('ready'); setInterval(() => {}, 1000)",
                ],
                { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] }
            );
            const unrelatedClosed = once(unrelated, 'close');
            let descendantPid: number | undefined;
            const owned: { child?: ChildProcess; closed?: Promise<unknown> } = {};
            const signals = vi.spyOn(process, 'kill');
            try {
                await once(unrelated, 'message');
                console.info(`native-command-fixture ${reason}: unrelated ready; runtime ${process.execPath}`);
                vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
                const descendant = `
                    const fs = require('node:fs');
                    fs.closeSync(1);
                    fs.closeSync(2);
                    process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(join(root, 'descendant-term'))}, 'TERM resisted'));
                    process.send('ready', () => process.disconnect());
                    setInterval(() => {}, 1000);
                `;
                const parent = `
                    const fs = require('node:fs');
                    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {
                        stdio: ['ignore', 'inherit', 'inherit', 'ipc']
                    });
                    process.on('SIGTERM', () => process.exit(0));
                    process.on('SIGUSR1', () => process.stdout.write(Buffer.alloc(17 * 1024 * 1024, 'x')));
                    child.once('message', () => {
                        fs.writeFileSync(${JSON.stringify(join(root, 'ready.tmp'))}, String(process.pid) + ',' + String(child.pid));
                        fs.renameSync(${JSON.stringify(join(root, 'ready.tmp'))}, ${JSON.stringify(join(root, 'ready'))});
                    });
                `;
                const completed = runCommand(process.execPath, ['-e', parent], root, process.env, {
                    spawn: (command, args, options) => {
                        const child = spawn(command, args, options);
                        owned.child = child;
                        owned.closed = once(child, 'close');
                        return child;
                    },
                    setTimeout,
                    clearTimeout,
                    process,
                });
                const directChild = owned.child;
                const directClosed = owned.closed;
                if (
                    directChild === undefined ||
                    directChild.pid === undefined ||
                    directClosed === undefined ||
                    unrelated.pid === undefined
                ) {
                    throw new Error('Owned fixture did not start');
                }
                const directPid = directChild.pid;
                let settled = false;
                void completed.then(() => {
                    settled = true;
                });
                await ready.completed;
                const [parentPid, recordedDescendantPid] = readFileSync(join(root, 'ready'), 'utf8')
                    .split(',')
                    .map(Number);
                if (
                    recordedDescendantPid === undefined ||
                    !Number.isSafeInteger(recordedDescendantPid) ||
                    recordedDescendantPid <= 1
                ) {
                    throw new Error('Missing owned descendant PID');
                }
                descendantPid = recordedDescendantPid;
                expect(directChild.pid).toBe(parentPid);
                console.info(
                    `native-command-fixture ${reason}: descendant ready ${descendantPid}; parent ${directChild.pid}`
                );
                expect(Number.isSafeInteger(descendantPid) && descendantPid > 1).toBe(true);
                if (reason === 'interrupted') {
                    process.emit('SIGINT');
                } else if (reason === 'timeout') {
                    vi.advanceTimersByTime(180_000);
                } else {
                    process.kill(directChild.pid, 'SIGUSR1');
                }
                await Promise.all([directClosed, term.completed]);
                console.info(`native-command-fixture ${reason}: parent closed; descendant TERM received`);
                expect(processIsAlive(directChild.pid)).toBe(false);
                expect(processIsAlive(descendantPid)).toBe(true);
                expect(settled).toBe(false);
                vi.advanceTimersByTime(5_000);
                await waitForProcessExit(descendantPid);
                vi.advanceTimersByTime(50);
                const result = await completed;
                console.info(
                    `native-command-fixture ${reason}: result ${JSON.stringify({ failure: result.failure, ownershipDiagnostic: result.ownershipDiagnostic, processDiagnostic: result.processDiagnostic })}`
                );
                expect(result.failure).toBe(reason);
                expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024 * 1024);
                expect(() => process.kill(-directPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
                expect(processIsAlive(unrelated.pid)).toBe(true);
                expect(signals.mock.calls.filter(([pid, signal]) => pid < 0 && signal !== 0)).toEqual([
                    [-directChild.pid, 'SIGTERM'],
                    [-directChild.pid, 'SIGKILL'],
                ]);
                const calls = signals.mock.calls.length;
                vi.advanceTimersByTime(180_000);
                expect(signals.mock.calls).toHaveLength(calls);
            } finally {
                console.info(`native-command-fixture ${reason}: cleanup`);
                ready.close();
                term.close();
                vi.useRealTimers();
                if (descendantPid !== undefined && processIsAlive(descendantPid)) {
                    process.kill(descendantPid, 'SIGKILL');
                    await waitForProcessExit(descendantPid);
                }
                if (owned.child?.pid !== undefined && processIsAlive(owned.child.pid)) {
                    owned.child.kill('SIGKILL');
                    await owned.closed;
                }
                unrelated.kill('SIGKILL');
                await unrelatedClosed;
            }
        }
    );

    it('completes a normal exit without signaling an absent group', async () => {
        const signals = vi.spyOn(process, 'kill');
        const result = await runCommand(
            process.execPath,
            ['-e', "process.stdout.write('complete')"],
            tmpdir(),
            process.env
        );
        expect(result).toEqual({ code: 0, signal: null, output: 'complete' });
        expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    });

    it('refuses a start failure without signaling any process group', async () => {
        const signals = vi.spyOn(process, 'kill');
        const result = await runCommand(join(tmpdir(), 'absent-native-command'), [], tmpdir(), process.env);
        expect(result.failure).toBe('child-start-failed');
        expect(signals).not.toHaveBeenCalled();
    });

    it('recognizes an ESRCH code across error prototypes and retires the group without signaling it', async () => {
        const observed: { pid?: number } = {};
        const signal = vi.fn((_pid: number, _signal: number | NodeJS.Signals | undefined) => {
            const error: unknown = runInNewContext("new Error('absent group')");
            if (!types.isNativeError(error)) {
                throw new Error('Cross-realm fixture did not create an Error');
            }
            expect(error instanceof Error).toBe(false);
            throw Object.assign(error, { code: 'ESRCH' });
        });
        const result = await runCommand(
            process.execPath,
            ['-e', "process.stdout.write('complete')"],
            tmpdir(),
            process.env,
            {
                spawn: (command, args, options) => {
                    const child = spawn(command, args, options);
                    observed.pid = child.pid;
                    return child;
                },
                setTimeout,
                clearTimeout,
                process: {
                    kill: signal,
                    once: process.once.bind(process),
                    removeListener: process.removeListener.bind(process),
                },
            }
        );
        if (observed.pid === undefined) {
            throw new Error('Owned command did not start');
        }
        expect(result).toEqual({ code: 0, signal: null, output: 'complete' });
        expect(signal.mock.calls).toEqual([[-observed.pid, 0]]);
    });
});

describe('source restoration and completed observable', () => {
    it('compiles a cold candidate beyond the execution deadline before running its named cases', async () => {
        const options = fixture();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        const signals = vi.spyOn(process, 'kill');
        const owned: { child?: ChildProcess; closed?: Promise<unknown> } = {};
        let ready: (() => void) | undefined;
        const started = new Promise<void>((resolve) => {
            ready = resolve;
        });
        let compiled: string | undefined;
        const builds: string[] = [];
        let calls = 0;
        const boundedCommand: (
            command: string,
            args: string[],
            cwd: string,
            env: NodeJS.ProcessEnv,
            ports: Parameters<typeof runCommand>[4],
            settings: { timeoutMs: number }
        ) => ReturnType<typeof runCommand> = runCommand;
        const compile = (timeoutMs: number) =>
            boundedCommand(
                process.execPath,
                [
                    '-e',
                    "process.on('SIGUSR1', () => { process.stdout.write('compiled'); process.exit(0); }); process.stdout.write('compiling-ready'); setInterval(() => {}, 1000);",
                ],
                tmpdir(),
                process.env,
                {
                    spawn: (command, args, configuration) => {
                        const child = spawn(command, args, configuration);
                        owned.child = child;
                        owned.closed = once(child, 'close');
                        child.stdout.once('data', () => ready?.());
                        return child;
                    },
                    setTimeout,
                    clearTimeout,
                    process,
                },
                { timeoutMs }
            );
        const controls = {
            ...options,
            build: async () => {
                const current = readFileSync(options.sourcePath, 'utf8');
                builds.push(current);
                let result: NativeTestResult;
                if (builds.length === 1) {
                    result = await compile(600_000);
                } else {
                    result = { code: 0, signal: null, output: 'Finished test profile\n' };
                }
                if (result.code === 0 && result.failure === undefined) {
                    compiled = current;
                }
                return result;
            },
            runCase: async (spec: string) => {
                calls += 1;
                const current = readFileSync(options.sourcePath, 'utf8');
                if (compiled !== current) {
                    return compile(180_000);
                }
                if (current === source) {
                    return passing(spec);
                }
                if (current.includes('if false {')) {
                    return failing(spec, spec.includes('tempo') ? 'a tempo of 0 is refused' : 'a 0/4 meter is refused');
                }
                if (current.includes('kept.iter_mut().find(')) {
                    return failing(spec, 'a repeat is refused');
                }
                return failing(spec, spec.startsWith('every_') ? 'tempo at frame' : 'assertion `left == right` failed');
            },
        };
        const completed = verifyTransportMutations(controls).then(
            (proof) => ({ proof, error: undefined }),
            (error: unknown) => ({ proof: undefined, error })
        );
        try {
            await started;
            vi.advanceTimersByTime(180_000);
            expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
            vi.advanceTimersByTime(1_000);
            if (owned.child?.pid === undefined) {
                throw new Error('Compiler fixture did not start');
            }
            process.kill(owned.child.pid, 'SIGUSR1');
            const result = await completed;
            expect(result.error).toBeUndefined();
            expect(result.proof?.cases).toHaveLength(21);
            expect(result.proof?.builds).toHaveLength(5);
            for (const build of result.proof?.builds ?? []) {
                expect(build).toMatchObject({ deadlineMs: 600_000, status: 'passed', code: 0, signal: null });
                expect(build.durationMs).toBeGreaterThanOrEqual(0);
                expect(Number.isFinite(build.durationMs)).toBe(true);
                expect(existsSync(join(options.evidencePath, build.log))).toBe(true);
            }
            expect(result.proof?.builds.map((build) => build.sourceDigest)).toEqual(
                builds.map((current) => createHash('sha256').update(current).digest('hex'))
            );
            expect(calls).toBe(21);
            expect(builds).toEqual([
                source,
                mutateTransportSource(source, 'adjacent-keep-first'),
                mutateTransportSource(source, 'malformed-hidden-by-collapse'),
                mutateTransportSource(source, 'nonadjacent-frame-fold'),
                source,
            ]);
            expect(readFileSync(options.sourcePath, 'utf8')).toBe(source);
        } finally {
            owned.child?.kill('SIGKILL');
            await owned.closed;
            await vi.advanceTimersByTimeAsync(50);
            await completed;
        }
    });

    it.each(['compile-error', 'timeout', 'output-limit', 'interrupted', 'child-start-failed'])(
        'records and refuses mutant compilation after %s without counting a killed mutation',
        async (failure) => {
            const options = fixture();
            let buildCalls = 0;
            let caseCalls = 0;
            const output = failing(
                'tempo_segments_under_one_frame_apart_install_as_the_later_one',
                'assertion `left == right` failed'
            ).output;
            await expect(
                verifyTransportMutations({
                    ...options,
                    build: async (timeoutMs) => {
                        expect(timeoutMs).toBe(600_000);
                        buildCalls += 1;
                        if (buildCalls === 1) {
                            return options.build();
                        }
                        expect(readFileSync(options.sourcePath, 'utf8')).toBe(
                            mutateTransportSource(source, 'adjacent-keep-first')
                        );
                        const result: NativeTestResult = {
                            code: 101,
                            signal: null,
                            output,
                        };
                        if (failure !== 'compile-error') {
                            result.failure = failure;
                        }
                        return result;
                    },
                    runCase: async (spec) => {
                        caseCalls += 1;
                        return passing(spec);
                    },
                })
            ).rejects.toThrow('Native compilation failed: adjacent-keep-first');
            expect(buildCalls).toBe(2);
            expect(caseCalls).toBe(7);
            expect(readFileSync(options.sourcePath, 'utf8')).toBe(source);
            expect(JSON.parse(readFileSync(join(options.evidencePath, 'cases.json'), 'utf8'))).toHaveLength(7);
            const builds = JSON.parse(readFileSync(join(options.evidencePath, 'builds.json'), 'utf8'));
            expect(builds).toMatchObject([
                { phase: 'baseline', status: 'passed' },
                { phase: 'adjacent-keep-first', status: 'failed', code: 101, signal: null, deadlineMs: 600_000 },
            ]);
            expect(readFileSync(join(options.evidencePath, 'adjacent-keep-first-build.log'), 'utf8')).toBe(output);
        }
    );

    it.each(['compilation', 'execution'])(
        'bounds hung %s independently and restores only after the owned command ends',
        async (phase) => {
            const options = fixture();
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            const signals = vi.spyOn(process, 'kill');
            const owned: { child?: ChildProcess; closed?: Promise<unknown> } = {};
            let ready: (() => void) | undefined;
            const started = new Promise<void>((resolve) => {
                ready = resolve;
            });
            const hang = (timeoutMs?: number) =>
                runCommand(
                    process.execPath,
                    ['-e', "process.stdout.write('compiler-or-test-started'); setInterval(() => {}, 1000);"],
                    tmpdir(),
                    process.env,
                    {
                        spawn: (command, args, configuration) => {
                            const child = spawn(command, args, configuration);
                            owned.child = child;
                            owned.closed = once(child, 'close');
                            child.stdout.once('data', () => ready?.());
                            return child;
                        },
                        setTimeout,
                        clearTimeout,
                        process,
                    },
                    { timeoutMs }
                );
            let buildCalls = 0;
            let caseCalls = 0;
            const completed = verifyTransportMutations({
                ...options,
                build: async (timeoutMs) => {
                    buildCalls += 1;
                    return phase === 'compilation' && buildCalls === 2 ? hang(timeoutMs) : options.build();
                },
                runCase: async (spec) => {
                    caseCalls += 1;
                    return phase === 'execution' ? hang() : passing(spec);
                },
            }).then(
                () => undefined,
                (error: unknown) => error
            );
            try {
                await started;
                const current = readFileSync(options.sourcePath, 'utf8');
                expect(current).toBe(
                    phase === 'compilation' ? mutateTransportSource(source, 'adjacent-keep-first') : source
                );
                const deadlineMs = phase === 'compilation' ? 600_000 : 180_000;
                vi.advanceTimersByTime(deadlineMs - 1);
                expect(signals.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
                vi.advanceTimersByTime(1);
                expect(readFileSync(options.sourcePath, 'utf8')).toBe(current);
                await owned.closed;
                await vi.advanceTimersByTimeAsync(50);
                const error = await completed;
                expect(error).toBeInstanceOf(Error);
                expect(error).toMatchObject({
                    message: expect.stringContaining(
                        phase === 'compilation' ? 'Native compilation failed:' : 'Incomplete owning test execution:'
                    ),
                });
                expect(readFileSync(options.sourcePath, 'utf8')).toBe(source);
                expect(buildCalls).toBe(phase === 'compilation' ? 2 : 1);
                expect(caseCalls).toBe(phase === 'compilation' ? 7 : 1);
                expect(signals.mock.calls.filter(([pid, signal]) => pid < 0 && signal !== 0)).toEqual([
                    [-owned.child!.pid!, 'SIGTERM'],
                ]);
                if (phase === 'compilation') {
                    expect(JSON.parse(readFileSync(join(options.evidencePath, 'builds.json'), 'utf8'))).toMatchObject([
                        { phase: 'baseline', status: 'passed' },
                        { phase: 'adjacent-keep-first', status: 'failed', failure: 'timeout', signal: 'SIGTERM' },
                    ]);
                    expect(readFileSync(join(options.evidencePath, 'adjacent-keep-first-build.log'), 'utf8')).toBe(
                        'compiler-or-test-started'
                    );
                }
                expect(vi.getTimerCount()).toBe(0);
            } finally {
                owned.child?.kill('SIGKILL');
                await owned.closed;
                await vi.advanceTimersByTimeAsync(50);
                await completed;
            }
        }
    );

    it('retains mutant source and raw compiler output when build ownership cannot be confirmed', async () => {
        const options = fixture();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        let groupPresent = true;
        const signal = vi.fn((_pid: number, requested: string | number | undefined): true => {
            if (requested === 0) {
                throw Object.assign(new Error('group observation'), {
                    code: groupPresent ? 'EIO' : 'ESRCH',
                    errno: -5,
                });
            }
            return true;
        });
        let closed: (() => void) | undefined;
        const commandClosed = new Promise<void>((resolve) => {
            closed = resolve;
        });
        let buildCalls = 0;
        let caseCalls = 0;
        const completed = verifyTransportMutations({
            ...options,
            build: async (timeoutMs) => {
                buildCalls += 1;
                if (buildCalls === 1) {
                    return options.build();
                }
                return runCommand(
                    process.execPath,
                    ['-e', "process.stdout.write('partial compiler output')"],
                    tmpdir(),
                    process.env,
                    {
                        spawn: (command, args, configuration) => {
                            const child = spawn(command, args, configuration);
                            child.once('close', () => closed?.());
                            return child;
                        },
                        setTimeout,
                        clearTimeout,
                        process: {
                            kill: signal,
                            once: process.once.bind(process),
                            removeListener: process.removeListener.bind(process),
                        },
                    },
                    { timeoutMs }
                );
            },
            runCase: async (spec) => {
                caseCalls += 1;
                return passing(spec);
            },
        }).then(
            () => undefined,
            (error: unknown) => error
        );
        try {
            await commandClosed;
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await completed).toBeInstanceOf(NativeCommandOwnershipError);
            expect(buildCalls).toBe(2);
            expect(caseCalls).toBe(7);
            expect(readFileSync(options.sourcePath, 'utf8')).toBe(mutateTransportSource(source, 'adjacent-keep-first'));
            expect(JSON.parse(readFileSync(join(options.evidencePath, 'builds.json'), 'utf8'))).toMatchObject([
                { phase: 'baseline', status: 'passed' },
                {
                    phase: 'adjacent-keep-first',
                    status: 'ownership-unconfirmed',
                    ownershipDiagnostic: { code: 'EIO' },
                    processDiagnostic: { firstUncertainty: expect.anything(), finalUncertainty: expect.anything() },
                },
            ]);
            expect(readFileSync(join(options.evidencePath, 'adjacent-keep-first-build.log'), 'utf8')).toBe(
                'partial compiler output'
            );
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            groupPresent = false;
            await vi.advanceTimersByTimeAsync(50);
            await completed;
        }
    });

    it.each(['EIO', 'EPERM'])(
        'retains the mutated source and refuses proof when bounded %s ownership confirmation is exhausted',
        async (code) => {
            const options = fixture();
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            let groupPresent = true;
            const signal = vi.fn((_pid: number, requested: string | number | undefined): true => {
                if (requested === 0 && !groupPresent) {
                    throw Object.assign(new Error('absent group'), { code: 'ESRCH' });
                }
                if (requested === 0) {
                    throw Object.assign(new Error('private diagnostic message'), {
                        code,
                        errno: code === 'EIO' ? -5 : -1,
                    });
                }
                return true;
            });
            let commandClosed: (() => void) | undefined;
            const closed = new Promise<void>((resolve) => {
                commandClosed = resolve;
            });
            let calls = 0;
            let settled = false;
            const completed = verifyTransportMutations({
                ...options,
                runCase: async (spec) => {
                    calls += 1;
                    if (calls <= 7) {
                        return passing(spec);
                    }
                    return runCommand(process.execPath, ['-e', 'process.exit(0)'], tmpdir(), process.env, {
                        spawn: (command, args, configuration) => {
                            const child = spawn(command, args, configuration);
                            child.once('close', () => commandClosed?.());
                            return child;
                        },
                        setTimeout,
                        clearTimeout,
                        snapshot: () => {
                            throw new Error('private snapshot error');
                        },
                        process: {
                            kill: signal,
                            once: process.once.bind(process),
                            removeListener: process.removeListener.bind(process),
                        },
                    });
                },
            }).then(
                () => {
                    settled = true;
                    return undefined;
                },
                (error: unknown) => {
                    settled = true;
                    return error;
                }
            );
            try {
                await closed;
                const mutated = readFileSync(options.sourcePath, 'utf8');
                expect(mutated).toBe(mutateTransportSource(source, 'adjacent-keep-first'));
                await vi.advanceTimersByTimeAsync(10_000);
                expect(settled).toBe(true);
                const error = await completed;
                expect(error).toBeInstanceOf(NativeCommandOwnershipError);
                if (!(error instanceof NativeCommandOwnershipError)) {
                    throw new TypeError('Expected ownership error');
                }
                expect(error).toMatchObject({ reason: 'child-descendants-survived' });
                expect(error).toHaveProperty('processDiagnostic.firstUncertainty');
                expect(error).toHaveProperty('processDiagnostic.finalUncertainty');
                expect(String(error)).toContain('firstUncertainty');
                expect(error.processDiagnostic?.firstUncertainty?.snapshot).toEqual({ status: 'unavailable' });
                expect(error.processDiagnostic?.finalUncertainty?.snapshot).toEqual({ status: 'unavailable' });
                expect(error.processDiagnostic?.timeline.length).toBeLessThanOrEqual(64);
                expect(error.processDiagnostic?.omittedEvents).toBeGreaterThan(0);
                const timestamps = error.processDiagnostic?.timeline.map((entry) => entry.elapsedMs) ?? [];
                expect(timestamps).toEqual([...timestamps].sort((a, b) => a - b));
                expect(error.processDiagnostic?.finalUncertainty?.elapsedMs).toBeGreaterThanOrEqual(
                    error.processDiagnostic?.firstUncertainty?.elapsedMs ?? Infinity
                );
                expect(String(error)).not.toContain('private snapshot error');
                expect(error).toMatchObject({
                    ownershipDiagnostic: { operation: 'inspect', signal: 0, code, errno: code === 'EIO' ? -5 : -1 },
                });
                expect(readFileSync(options.sourcePath, 'utf8')).toBe(mutated);
                expect(existsSync(join(options.evidencePath, 'adjacent-keep-first.source.sha256'))).toBe(true);
                const cases = readFileSync(join(options.evidencePath, 'cases.json'), 'utf8');
                expect(cases.match(/"phase": "baseline"/gu)).toHaveLength(7);
                expect(cases).not.toContain('restored');
                expect(calls).toBe(8);
                expect(vi.getTimerCount()).toBe(0);
                const observed = signal.mock.calls.length;
                vi.advanceTimersByTime(180_000);
                expect(signal.mock.calls).toHaveLength(observed);
            } finally {
                groupPresent = false;
                await vi.advanceTimersByTimeAsync(50);
                await completed;
            }
        }
    );

    it('runs seven original cases, seven mutant failures and seven restored cases before completing', async () => {
        const options = fixture();
        let calls = 0;
        const proof = await verifyTransportMutations({
            ...options,
            runCase: async (spec) => {
                calls += 1;
                const current = readFileSync(options.sourcePath, 'utf8');
                if (current === source) {
                    return passing(spec);
                }
                if (current.includes('if false {')) {
                    return failing(spec, spec.includes('tempo') ? 'a tempo of 0 is refused' : 'a 0/4 meter is refused');
                }
                if (current.includes('kept.iter_mut().find(')) {
                    return failing(spec, 'a repeat is refused');
                }
                return failing(spec, spec.startsWith('every_') ? 'tempo at frame' : 'assertion `left == right` failed');
            },
        });
        expect(calls).toBe(21);
        expect(proof.cases.map((entry) => entry.phase)).toEqual([
            ...Array<string>(7).fill('baseline'),
            ...Array<string>(3).fill('adjacent-keep-first'),
            ...Array<string>(2).fill('malformed-hidden-by-collapse'),
            ...Array<string>(2).fill('nonadjacent-frame-fold'),
            ...Array<string>(7).fill('restored'),
        ]);
        expect(proof.sourceDigest).toBe(proof.restoredDigest);
        expect(readFileSync(options.sourcePath, 'utf8')).toBe(source);
        for (const entry of proof.cases) {
            expect(readFileSync(join(options.evidencePath, entry.log), 'utf8')).toContain(entry.spec);
        }
    });

    it.each(['green-mutant', 'timeout', 'child-reject', 'restored-failure', 'altered-source'])(
        'restores and refuses completion after %s',
        async (failure) => {
            const options = fixture();
            let calls = 0;
            await expect(
                verifyTransportMutations({
                    ...options,
                    runCase: async (spec) => {
                        calls += 1;
                        if (calls <= 7) {
                            return passing(spec);
                        }
                        if (failure === 'child-reject') {
                            throw new Error('child-start-failed');
                        }
                        if (failure === 'timeout') {
                            return { ...failing(spec, ''), failure: 'timeout' };
                        }
                        if (failure === 'green-mutant') {
                            return passing(spec);
                        }
                        if (calls <= 14) {
                            const current = readFileSync(options.sourcePath, 'utf8');
                            if (current.includes('if false {')) {
                                return failing(
                                    spec,
                                    spec.includes('tempo') ? 'a tempo of 0 is refused' : 'a 0/4 meter is refused'
                                );
                            }
                            if (current.includes('kept.iter_mut().find(')) {
                                return failing(spec, 'a repeat is refused');
                            }
                            return failing(
                                spec,
                                spec.startsWith('every_') ? 'tempo at frame' : 'assertion `left == right` failed'
                            );
                        }
                        if (failure === 'altered-source') {
                            writeFileSync(options.sourcePath, `${source}\n// unexpected test change\n`);
                            return passing(spec);
                        }
                        return failing(spec, 'original assertion failed');
                    },
                })
            ).rejects.toThrow();
            expect(readFileSync(options.sourcePath, 'utf8')).toBe(source);
        }
    );

    it('refuses missing owning cases before executing a child', async () => {
        const options = fixture();
        writeFileSync(
            options.testSourcePath,
            testSource.replace('fn a_malformed_meter_sharing_a_frame_is_still_refused()', 'fn renamed_case()')
        );
        let called = false;
        await expect(
            verifyTransportMutations({
                ...options,
                runCase: async (spec) => {
                    called = true;
                    return passing(spec);
                },
            })
        ).rejects.toThrow('Missing owning case');
        expect(called).toBe(false);
    });
});
