import { ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { runZeroTestGuard } from '../runVitestZeroTestGuard.ts';
import { POST_KILL_WAIT_MS } from '../vitestChildStop.ts';
import { UNIT_SHARD_EXCLUDED_SPECS, unitShardExcludeGlob } from '../vitestUnitShardExclusions.ts';
import {
    attachStderrMonitor,
    createVitestTeardownTimeoutTracker,
    executedAssertionCount,
    formatSilentZeroCollectionFailure,
    formatVitestTeardownTimeoutFailure,
    formatZeroExecutedAssertionsFailure,
    matchVitestTeardownTimeoutLine,
    readVitestJsonReport,
    silentZeroCollectedFiles,
    silentZeroExecutedAssertions,
    type VitestJsonReport,
} from '../vitestZeroTestReport.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function readProgress(path: string): string {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof value !== 'object' || value === null || !('progress' in value) || typeof value.progress !== 'string') {
        throw new Error('missing progress path');
    }
    return value.progress;
}

function readArgv(path: string): string[] {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(value) || !value.every((item: unknown) => typeof item === 'string')) {
        throw new Error('invalid argv');
    }
    return value;
}

function report(partial: Partial<VitestJsonReport> & Pick<VitestJsonReport, 'testResults'>): VitestJsonReport {
    return {
        success: true,
        numTotalTests: 0,
        ...partial,
    };
}

describe('silentZeroCollectedFiles', () => {
    it('flags a collected spec that passed with zero assertions', () => {
        const paths = silentZeroCollectedFiles(
            report({
                testResults: [
                    {
                        name: 'src/modules/Command/presentations/views/__tests__/ClipContextMenu.spec.tsx',
                        status: 'passed',
                        assertionResults: [],
                    },
                ],
            })
        );

        expect(paths).toEqual(['src/modules/Command/presentations/views/__tests__/ClipContextMenu.spec.tsx']);
        expect(formatSilentZeroCollectionFailure(paths)).toContain('ClipContextMenu.spec.tsx');
    });

    it('does not flag a failed empty suite that Vitest already redded', () => {
        const paths = silentZeroCollectedFiles(
            report({
                success: false,
                testResults: [
                    {
                        name: 'scripts/__tests__/zeroCollectProbe.spec.ts',
                        status: 'failed',
                        assertionResults: [],
                    },
                ],
            })
        );

        expect(paths).toEqual([]);
    });

    it('does not flag a spec that actually ran tests', () => {
        const paths = silentZeroCollectedFiles(
            report({
                numTotalTests: 1,
                testResults: [
                    {
                        name: 'scripts/__tests__/prContract.spec.ts',
                        status: 'passed',
                        assertionResults: [{ status: 'passed' }],
                    },
                ],
            })
        );

        expect(paths).toEqual([]);
    });
});

describe('silentZeroExecutedAssertions', () => {
    it('flags a run where every assertion across all collected files is skipped', () => {
        const zeroExecuted = report({
            numTotalTests: 13,
            testResults: [
                {
                    name: 'scripts/__tests__/prContract.spec.ts',
                    status: 'passed',
                    assertionResults: Array.from({ length: 13 }, () => ({ status: 'skipped' })),
                },
            ],
        });

        expect(silentZeroExecutedAssertions(zeroExecuted)).toBe(true);
        expect(executedAssertionCount(zeroExecuted)).toBe(0);
        expect(formatZeroExecutedAssertionsFailure(zeroExecuted)).toContain('prContract.spec.ts');
    });

    it('does not flag a run where one spec is deliberately skipped among passing specs', () => {
        const mixedRun = report({
            numTotalTests: 2,
            testResults: [
                {
                    name: 'scripts/__tests__/deliberatelySkipped.spec.ts',
                    status: 'skipped',
                    assertionResults: [{ status: 'skipped' }],
                },
                {
                    name: 'scripts/__tests__/prContract.spec.ts',
                    status: 'passed',
                    assertionResults: [{ status: 'passed' }],
                },
            ],
        });

        expect(silentZeroExecutedAssertions(mixedRun)).toBe(false);
        expect(executedAssertionCount(mixedRun)).toBe(1);
    });

    it('does not flag a run that collected no files at all', () => {
        expect(silentZeroExecutedAssertions(report({ testResults: [] }))).toBe(false);
    });
});

describe('readVitestJsonReport', () => {
    it('reads the Vitest JSON reporter shape', () => {
        const parsed = readVitestJsonReport(
            JSON.stringify({
                success: true,
                numTotalTests: 0,
                testResults: [
                    {
                        name: '/tmp/empty.spec.ts',
                        status: 'passed',
                        assertionResults: [],
                    },
                ],
            })
        );

        expect(silentZeroCollectedFiles(parsed)).toEqual(['/tmp/empty.spec.ts']);
    });
});

describe('pnpm test:run', () => {
    it('routes through the zero-test JSON guard', () => {
        const packageJson: unknown = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
        expect(packageJson).toMatchObject({ scripts: { 'test:run': 'node scripts/runVitestZeroTestGuard.ts' } });
    });
});

describe('runZeroTestGuard', () => {
    const silentZeroJson = JSON.stringify({
        success: true,
        numTotalTests: 0,
        testResults: [
            {
                name: 'scripts/__tests__/zeroCollectProbe.spec.ts',
                status: 'passed',
                assertionResults: [],
            },
        ],
    });
    const passingJson = JSON.stringify({
        success: true,
        numTotalTests: 1,
        testResults: [
            {
                name: 'scripts/__tests__/prContract.spec.ts',
                status: 'passed',
                assertionResults: [{ status: 'passed', title: 'keeps Closes' }],
            },
        ],
    });
    const failedSuiteJson = JSON.stringify({
        success: false,
        numTotalTests: 0,
        testResults: [
            {
                name: 'scripts/__tests__/zeroCollectProbe.spec.ts',
                status: 'failed',
                assertionResults: [],
            },
        ],
    });
    const nameFilterMatchedNothingJson = JSON.stringify({
        success: true,
        numTotalTests: 13,
        testResults: [
            {
                name: 'scripts/__tests__/prContract.spec.ts',
                status: 'passed',
                assertionResults: Array.from({ length: 13 }, (_unused, index) => ({
                    status: 'skipped',
                    title: `assertion ${index}`,
                })),
            },
        ],
    });

    function fakeVitest(label: string): { bin: string; argvPath: string; envPath: string; root: string } {
        const root = mkdtempSync(join(tmpdir(), `sourdaw-fake-vitest-${label}-`));
        const bin = join(root, 'vitest');
        const argvPath = join(root, 'argv.json');
        const envPath = join(root, 'env.json');
        writeFileSync(
            bin,
            [
                '#!/usr/bin/env node',
                "import { writeFileSync } from 'node:fs';",
                "import { join } from 'node:path';",
                "if (process.env.FAKE_BLOCK_METADATA) writeFileSync(join(process.env.SOURDAW_VITEST_PROGRESS, 'metadata'), 'blocked');",
                `writeFileSync(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));`,
                `writeFileSync(${JSON.stringify(envPath)}, JSON.stringify({ progress: process.env.SOURDAW_VITEST_PROGRESS }));`,
                "const output = process.argv.find((argument) => argument.startsWith('--outputFile='));",
                'if (output === undefined) { process.exit(2); }',
                "const jsonPath = output.slice('--outputFile='.length);",
                'const body = process.env.FAKE_VITEST_JSON;',
                "if (body !== undefined && body !== '') { writeFileSync(jsonPath, body); }",
                "process.exit(Number(process.env.FAKE_VITEST_EXIT ?? '0'));",
                '',
            ].join('\n'),
            { encoding: 'utf8', mode: 0o755 }
        );
        return { bin, argvPath, envPath, root };
    }

    it('exits 1 when Vitest reports a passed file with zero assertions', async () => {
        const fake = fakeVitest('silent');
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/zeroCollectProbe.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: silentZeroJson, FAKE_VITEST_EXIT: '0' },
            });
            const argv = readArgv(fake.argvPath);

            expect(status).toBe(1);
            expect(argv[0]).toBe('run');
            expect(argv).toContain('scripts/__tests__/zeroCollectProbe.spec.ts');
            expect(argv).toContain('--reporter=default');
            expect(argv).toContain('--reporter=json');
            expect(argv.some((argument) => argument.startsWith('--outputFile='))).toBe(true);
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('retains bounded failed case identities from a completed run', async () => {
        const fake = fakeVitest('identities');
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const body = JSON.stringify({
                success: false,
                numTotalTests: 105,
                testResults: [
                    {
                        name: join(repoRoot, 'a.spec.ts'),
                        status: 'failed',
                        message: 'private suite message',
                        assertionResults: [{ status: 'passed' }, { status: 'failed', fullName: 'secret' }],
                    },
                    {
                        name: join(repoRoot, 'b.spec.ts'),
                        status: 'failed',
                        assertionResults: [{ status: 'failed', fullName: 'secret', location: { line: 3, column: 2 } }],
                    },
                    { name: join(repoRoot, 'suite.spec.ts'), status: 'failed', assertionResults: [] },
                    {
                        name: join(repoRoot, 'many.spec.ts'),
                        status: 'failed',
                        assertionResults: Array.from({ length: 101 }, () => ({ status: 'failed' })),
                    },
                    { name: '/outside.spec.ts', status: 'failed', assertionResults: [{ status: 'failed' }] },
                ],
            });
            expect(
                await runZeroTestGuard({
                    vitestBin: fake.bin,
                    args: [],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { FAKE_VITEST_JSON: body, FAKE_VITEST_EXIT: '1', SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root },
                })
            ).toBe(1);
            const progress = readProgress(fake.envPath);
            const evidence: unknown = JSON.parse(readFileSync(join(progress, 'metadata', 'failures.json'), 'utf8'));
            expect(evidence).toMatchObject({
                total: 104,
                omitted: 4,
                suiteTotal: 2,
                suitesOmitted: 0,
                suites: ['a.spec.ts', 'suite.spec.ts'],
                cases: expect.arrayContaining([
                    { path: 'a.spec.ts', ordinal: 2 },
                    { path: 'b.spec.ts', ordinal: 1, location: { line: 3, column: 2 } },
                ]),
            });
            expect(evidence).toMatchObject({ cases: { length: 100 } });
            expect(JSON.stringify(evidence)).not.toContain('private suite message');
            expect(JSON.stringify(stderr.mock.calls)).not.toContain('private suite message');
            expect(JSON.stringify(evidence)).not.toContain('secret');
            expect(JSON.stringify(evidence)).not.toContain('/outside.spec.ts');
            expect(JSON.stringify(stderr.mock.calls)).not.toContain('secret');
            expect(JSON.stringify(stderr.mock.calls)).not.toContain('a.spec.ts');
        } finally {
            stderr.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('preserves the child status when diagnostic writing fails', async () => {
        const fake = fakeVitest('blocked-metadata');
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_JSON: passingJson,
                    FAKE_VITEST_EXIT: '7',
                    FAKE_BLOCK_METADATA: '1',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                },
            });
            expect(status).toBe(7);
            expect(stderr).toHaveBeenCalledWith('vitest failure diagnostics could not be retained');
        } finally {
            stderr.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('propagates a nonzero Vitest exit when the JSON suite already failed', async () => {
        const fake = fakeVitest('fail');
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/zeroCollectProbe.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: failedSuiteJson, FAKE_VITEST_EXIT: '1' },
            });

            expect(status).toBe(1);
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('exits 0 when Vitest passed and every collected file has assertions', async () => {
        const fake = fakeVitest('ok');
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_JSON: passingJson,
                    FAKE_VITEST_EXIT: '0',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                },
            });

            expect(status).toBe(0);
            const progress = readProgress(fake.envPath);
            expect(existsSync(progress)).toBe(false);
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('exits 1 when a -t filter matches nothing and every assertion is skipped', async () => {
        const fake = fakeVitest('name-filter');
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts', '-t', 'no-such-test-name-xyz'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: nameFilterMatchedNothingJson, FAKE_VITEST_EXIT: '0' },
            });

            expect(status).toBe(1);
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('exits 1 and prints the reason when the JSON report is missing or unparseable', async () => {
        const fake = fakeVitest('unreadable');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: '', FAKE_VITEST_EXIT: '0' },
            });

            expect(status).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('report.json');
            expect(message).toContain("could not read Vitest's JSON report");
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('exits 1 and prints the reason when a report entry parses as JSON but an assertion result is missing status', async () => {
        const missingStatusJson = JSON.stringify({
            success: true,
            numTotalTests: 1,
            testResults: [
                {
                    name: 'scripts/__tests__/prContract.spec.ts',
                    status: 'passed',
                    assertionResults: [{ title: 'no status field on this entry' }],
                },
            ],
        });
        const fake = fakeVitest('missing-status');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: missingStatusJson, FAKE_VITEST_EXIT: '0' },
            });

            expect(status).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain("could not read Vitest's JSON report");
            expect(message).toContain('assertionResults[0]');
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('exits 1 and prints the reason when an assertion result has a non-string status', async () => {
        const nonStringStatusJson = JSON.stringify({
            success: true,
            numTotalTests: 1,
            testResults: [
                {
                    name: 'scripts/__tests__/prContract.spec.ts',
                    status: 'passed',
                    assertionResults: [{ status: null }],
                },
            ],
        });
        const fake = fakeVitest('non-string-status');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: nonStringStatusJson, FAKE_VITEST_EXIT: '0' },
            });

            expect(status).toBe(1);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain("could not read Vitest's JSON report");
            expect(message).toContain('assertionResults[0]');
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('records wrapper entry when the child exits before reporters start', async () => {
        const fake = fakeVitest('early-exit');
        const outer = join(fake.root, 'outer');
        mkdirSync(outer);
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_EXIT: '1',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                    SOURDAW_VITEST_PROGRESS: outer,
                },
            });
            expect(status).toBe(1);
            const progress = readProgress(fake.envPath);
            expect(progress).not.toBe(outer);
            expect(readdirSync(outer)).toEqual([]);
            const entry: unknown = JSON.parse(readFileSync(join(progress, 'wrapper-entry.json'), 'utf8'));
            expect(entry).toMatchObject({
                event: 'wrapper-entry',
                pid: process.pid,
                parentPid: process.ppid,
                monotonicNs: expect.stringMatching(/^\d+$/),
            });
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });
    it('does not inherit a parent journal when its own diagnostic directory is unavailable', async () => {
        const fake = fakeVitest('no-progress-directory');
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_JSON: passingJson,
                    SOURDAW_VITEST_PROGRESS: '/parent-journal',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.bin,
                },
            });
            expect(status).toBe(0);
            expect(JSON.parse(readFileSync(fake.envPath, 'utf8'))).toEqual({});
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('excludes every isolated spec from unit shard invocations, in list order', async () => {
        const fake = fakeVitest('unit-shard-exclusion');
        try {
            await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['--shard=2/4'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: { FAKE_VITEST_JSON: passingJson, FAKE_VITEST_EXIT: '0' },
            });

            const argv = readArgv(fake.argvPath);
            const excluded = argv.flatMap((argument, index) => (argument === '--exclude' ? [argv[index + 1]] : []));
            expect(argv).toContain('--shard=2/4');
            expect(excluded).toEqual(UNIT_SHARD_EXCLUDED_SPECS.map(unitShardExcludeGlob));
        } finally {
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    class FakeChild extends ChildProcess {
        constructor(pid: number | undefined, emitOnStart: (child: FakeChild) => void) {
            super();
            Object.defineProperty(this, 'pid', { value: pid });
            queueMicrotask(() => emitOnStart(this));
        }

        override kill(): boolean {
            return true;
        }

        setSignalCode(signal: NodeJS.Signals): void {
            Object.defineProperty(this, 'signalCode', { value: signal });
        }
    }

    function withDiagnosticsDir<T>(label: string, run: (dir: string) => Promise<T>): Promise<T> {
        const dir = mkdtempSync(join(tmpdir(), `sourdaw-vitest-diag-${label}-`));
        return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
    }

    it('reports numeric exit 143 without inferring SIGTERM when the JSON report is missing', async () => {
        const fake = fakeVitest('exit-143');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_JSON: '',
                    FAKE_VITEST_EXIT: '143',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                },
            });

            expect(status).toBe(143);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('code=143 signal=none error=none');
            expect(message).not.toContain('SIGTERM');
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('reports signal SIGTERM when the child exits by signal and the JSON report is missing', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('sigterm-missing', async (dir) => {
                const status = await runZeroTestGuard({
                    vitestBin: 'fake-vitest',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(4242, (child) => {
                            child.setSignalCode('SIGTERM');
                            child.emit('exit', null, 'SIGTERM');
                        }),
                });

                expect(status).toBe(1);
                const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(message).toContain('code=none signal=SIGTERM error=none');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('reports unavailable exit details and spawn error when child.pid is undefined', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('pid-undefined', async (dir) => {
                const status = await runZeroTestGuard({
                    vitestBin: 'missing-vitest',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(undefined, (child) => {
                            const err = Object.assign(new Error('spawn missing-vitest ENOENT'), { code: 'ENOENT' });
                            child.emit('error', err);
                        }),
                });

                expect(status).toBe(1);
                const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(message).toContain('code=unavailable signal=unavailable error=');
                expect(message).toContain('ENOENT');
                expect(message).toContain('spawn missing-vitest ENOENT');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('reports unavailable exit details and spawn error when child.pid is defined and no exit is emitted', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('pid-defined-error', async (dir) => {
                const status = await runZeroTestGuard({
                    vitestBin: 'broken-vitest',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(4243, (child) => {
                            const err = Object.assign(new Error('permission denied'), { code: 'EACCES' });
                            child.emit('error', err);
                        }),
                });

                expect(status).toBe(1);
                const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(message).toContain('code=unavailable signal=unavailable error=');
                expect(message).toContain('EACCES');
                expect(message).toContain('permission denied');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('logs abnormal child termination even when the JSON report is readable', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('readable-sigterm', async (dir) => {
                const status = await runZeroTestGuard({
                    vitestBin: 'fake-vitest',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: (_command, args) =>
                        new FakeChild(4244, (child) => {
                            const outputArg = args.find((argument) => argument.startsWith('--outputFile='));
                            if (outputArg !== undefined) {
                                writeFileSync(outputArg.slice('--outputFile='.length), passingJson, 'utf8');
                            }
                            child.setSignalCode('SIGTERM');
                            child.emit('exit', null, 'SIGTERM');
                        }),
                });

                expect(status).toBe(1);
                const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(message).toContain('child terminated abnormally');
                expect(message).toContain('code=none signal=SIGTERM error=none');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('logs abnormal child termination for numeric exit 143 with a readable JSON report without inferring SIGTERM', async () => {
        const fake = fakeVitest('readable-143');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            const status = await runZeroTestGuard({
                vitestBin: fake.bin,
                args: ['scripts/__tests__/prContract.spec.ts'],
                cwd: repoRoot,
                stdio: 'pipe',
                env: {
                    FAKE_VITEST_JSON: passingJson,
                    FAKE_VITEST_EXIT: '143',
                    SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                },
            });

            expect(status).toBe(143);
            const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(message).toContain('child terminated abnormally');
            expect(message).toContain('code=143 signal=none error=none');
            expect(message).not.toContain('SIGTERM');
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('preserves observed exit details when an error event fires after exit', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('error-after-exit', async (dir) => {
                const status = await runZeroTestGuard({
                    vitestBin: 'fake-vitest',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(4245, (child) => {
                            child.emit('exit', null, 'SIGTERM');
                            child.emit('error', Object.assign(new Error('late failure'), { code: 'EIO' }));
                        }),
                });

                expect(status).toBe(1);
                const message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(message).toContain('code=none signal=SIGTERM error=EIO: late failure');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('normalizes empty, C1 control, and prefix-collision spawn errors', async () => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        try {
            await withDiagnosticsDir('error-normalize', async (dir) => {
                await runZeroTestGuard({
                    vitestBin: 'empty-error',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(undefined, (child) => {
                            child.emit('error', new Error('\n\t'));
                        }),
                });
                const emptyMessage = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(emptyMessage).toContain('code=unavailable signal=unavailable error=unavailable');

                errorSpy.mockClear();
                await runZeroTestGuard({
                    vitestBin: 'c1-error',
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    stdio: 'pipe',
                    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: dir },
                    spawnChild: () =>
                        new FakeChild(undefined, (child) => {
                            child.emit('error', Object.assign(new Error('ENOENTfoo\u009Bbar'), { code: 'ENOENT' }));
                        }),
                });
                const c1Message = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                expect(c1Message).toContain('error=ENOENT: ENOENTfoo bar');
                expect(c1Message).not.toContain('\u009B');
            });
        } finally {
            errorSpy.mockRestore();
        }
    });

    const failingJson = JSON.stringify({
        success: false,
        numTotalTests: 1,
        testResults: [
            {
                name: join(repoRoot, 'failing.spec.ts'),
                status: 'failed',
                assertionResults: [{ status: 'failed', location: { line: 4, column: 1 } }],
            },
        ],
    });

    function runWithStderrChunks(
        label: string,
        jsonBody: string | undefined,
        exitCode: number,
        chunks: readonly (string | Uint8Array)[],
        extra: { stdoutChunks?: readonly string[]; env?: NodeJS.ProcessEnv } = {}
    ): Promise<{ status: number; progress: string; stderr: string; root: string }> {
        const root = mkdtempSync(join(tmpdir(), `sourdaw-teardown-${label}-`));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        let progress = '';
        return runZeroTestGuard({
            vitestBin: 'fake-vitest',
            args: ['scripts/__tests__/prContract.spec.ts'],
            cwd: repoRoot,
            stdio: 'pipe',
            env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root, ...extra.env },
            spawnChild: (_command, args, spawnOptions) => {
                const env = spawnOptions.env as Record<string, string | undefined>;
                progress = env.SOURDAW_VITEST_PROGRESS ?? '';
                const outputArg = args.find((argument) => argument.startsWith('--outputFile='));
                if (jsonBody !== undefined && outputArg !== undefined) {
                    writeFileSync(outputArg.slice('--outputFile='.length), jsonBody, 'utf8');
                }
                const stdout = new PassThrough();
                const stderr = new PassThrough();
                const child = new FakeChild(4300, (self) => {
                    for (const chunk of extra.stdoutChunks ?? []) {
                        stdout.write(chunk);
                    }
                    stdout.end();
                    for (const chunk of chunks) {
                        stderr.write(chunk);
                    }
                    stderr.end();
                    Object.defineProperty(self, 'exitCode', { value: exitCode });
                    self.emit('exit', exitCode, null);
                });
                Object.defineProperty(child, 'stdout', { value: stdout });
                Object.defineProperty(child, 'stderr', { value: stderr });
                return child;
            },
        })
            .then((status) => {
                const stderr = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
                return { status, progress, stderr, root };
            })
            .catch((error: unknown) => {
                rmSync(root, { recursive: true, force: true });
                throw error;
            })
            .finally(() => {
                errorSpy.mockRestore();
            });
    }

    it.each([
        [
            'pool timeout terminating',
            ['[vitest-pool]: Timeout terminating forks worker for test files /tmp/a.spec.ts.\n'],
            '[vitest-pool]: Timeout terminating forks worker for test files /tmp/a.spec.ts.',
        ],
        [
            'pool failed to terminate with error',
            [
                '[vitest-pool]: Failed to terminate threads worker for test files /tmp/a.spec.ts. Error: [vitest-pool-runner]: Timeout waiting for worker to respond\n',
            ],
            '[vitest-pool]: Failed to terminate threads worker for test files /tmp/a.spec.ts. Error: [vitest-pool-runner]: Timeout waiting for worker to respond',
        ],
        [
            'close timed out with ANSI and chunk split',
            ['\u001B[33mclose timed out ', 'after 200ms\u001B[39m\r', '\n'],
            'close timed out after 200ms',
        ],
        [
            'singular Vite server',
            ['Tests closed successfully but something prevents Vite server from exiting\n'],
            'Tests closed successfully but something prevents Vite server from exiting',
        ],
        [
            'plural Vite servers',
            ['Tests closed successfully but something prevents 2 Vite servers from exiting\n'],
            'Tests closed successfully but something prevents 2 Vite servers from exiting',
        ],
        [
            'main process',
            ['Tests closed successfully but something prevents the main process from exiting'],
            'Tests closed successfully but something prevents the main process from exiting',
        ],
    ] as const)(
        'exits 1 and retains progress dir on passing run with %s',
        async (label, chunks, expectedDiagnostic) => {
            const result = await runWithStderrChunks(label.replaceAll(/\s+/g, '-'), passingJson, 0, chunks);
            try {
                expect(result.status).toBe(1);
                expect(existsSync(result.progress)).toBe(true);
                expect(result.stderr).toContain(
                    `vitest teardown timeout: assertions passed (1 executed), but Vitest process teardown was incomplete: ${expectedDiagnostic}`
                );
            } finally {
                rmSync(result.root, { recursive: true, force: true });
            }
        }
    );

    it('exits 0 when matching teardown line appears only on stdout', async () => {
        const result = await runWithStderrChunks('stdout-only', passingJson, 0, ['normal stderr line\n'], {
            stdoutChunks: [
                '[vitest-pool]: Timeout terminating forks worker for test files /tmp/a.spec.ts.\n',
                'close timed out after 200ms\n',
                'Tests closed successfully but something prevents Vite server from exiting\n',
            ],
        });
        try {
            expect(result.status).toBe(0);
            expect(existsSync(result.progress)).toBe(false);
            expect(result.stderr).not.toContain('vitest teardown timeout');
        } finally {
            rmSync(result.root, { recursive: true, force: true });
        }
    });

    it('exits 0 when stderr contains only prose mentioning similar phrases', async () => {
        const result = await runWithStderrChunks('prose-stderr', passingJson, 0, [
            'note: close timed out after 200ms was discussed in the test log\n',
            'Tests closed successfully but something prevents 0 Vite servers from exiting\n',
            '[AutomergeRepository] Failed to terminate crashed CRDT worker: Error: boom\n',
        ]);
        try {
            expect(result.status).toBe(0);
            expect(existsSync(result.progress)).toBe(false);
            expect(result.stderr).not.toContain('vitest teardown timeout');
        } finally {
            rmSync(result.root, { recursive: true, force: true });
        }
    });

    it('preserves exit 7, retains failure diagnostics, and reports incomplete teardown', async () => {
        const result = await runWithStderrChunks('nonzero-teardown', failingJson, 7, ['close timed out after 200ms\n']);
        try {
            expect(result.status).toBe(7);
            expect(existsSync(join(result.progress, 'metadata', 'failures.json'))).toBe(true);
            expect(result.stderr).toContain(
                'vitest teardown timeout: assertions reported failure (1 executed), and Vitest process teardown was incomplete: close timed out after 200ms'
            );
        } finally {
            rmSync(result.root, { recursive: true, force: true });
        }
    });

    it('exits 1 and reports both missing JSON report and teardown timeout', async () => {
        const result = await runWithStderrChunks('missing-json-teardown', undefined, 0, [
            'close timed out after 200ms\n',
        ]);
        try {
            expect(result.status).toBe(1);
            expect(result.stderr).toContain("could not read Vitest's JSON report");
            expect(result.stderr).toContain(
                'vitest teardown timeout: Vitest process teardown was incomplete: close timed out after 200ms'
            );
        } finally {
            rmSync(result.root, { recursive: true, force: true });
        }
    });

    it('forwards raw stderr bytes verbatim in default stdio mode and fails on teardown timeout', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-driver-'));
        const fakeBin = join(root, 'vitest');
        const driver = join(root, 'driver.mjs');
        const ansiLine = '\u001B[31mclose timed out after 200ms\u001B[39m\n';
        writeFileSync(
            fakeBin,
            [
                '#!/usr/bin/env node',
                "import { writeFileSync } from 'node:fs';",
                "const output = process.argv.find((argument) => argument.startsWith('--outputFile='));",
                "writeFileSync(output.slice('--outputFile='.length), process.env.FAKE_JSON);",
                'if (process.env.FAKE_STDERR) process.stderr.write(process.env.FAKE_STDERR);',
                'process.exit(0);',
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        writeFileSync(
            driver,
            [
                `import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};`,
                'process.exit(await runZeroTestGuard({',
                `    vitestBin: ${JSON.stringify(fakeBin)},`,
                '    args: [],',
                `    cwd: ${JSON.stringify(repoRoot)},`,
                '    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: process.env.DIAG_DIR, FAKE_JSON: process.env.FAKE_JSON, FAKE_STDERR: process.env.FAKE_STDERR },',
                '}));',
                '',
            ].join('\n')
        );

        const runDriver = (stderrText: string): Promise<{ code: number | null; stderr: string }> =>
            new Promise((resolve) => {
                const child = spawn(process.execPath, [driver], {
                    stdio: 'pipe',
                    env: { ...process.env, DIAG_DIR: root, FAKE_JSON: passingJson, FAKE_STDERR: stderrText },
                });
                let stderr = '';
                child.stderr.on('data', (chunk: Buffer) => {
                    stderr += chunk.toString('utf8');
                });
                child.once('close', (code) => resolve({ code, stderr }));
            });

        try {
            const timedOut = await runDriver(ansiLine);
            expect(timedOut.code).toBe(1);
            expect(timedOut.stderr).toContain(ansiLine);
            expect(timedOut.stderr).toContain(
                'vitest teardown timeout: assertions passed (1 executed), but Vitest process teardown was incomplete: close timed out after 200ms'
            );

            const clean = await runDriver('clean stderr line\n');
            expect(clean.code).toBe(0);
            expect(clean.stderr).toContain('clean stderr line\n');
            expect(clean.stderr).not.toContain('vitest teardown timeout');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('settles via the bounded drain when the child exits while stderr remains open', async () => {
        vi.useFakeTimers();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-open-stderr-'));
        const openStderr = new PassThrough();
        try {
            let settled = false;
            const running = runZeroTestGuard({
                vitestBin: 'fake-vitest',
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                stderrDrainTimeoutMs: 250,
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root },
                spawnChild: (_command, args) => {
                    const outputArg = args.find((argument) => argument.startsWith('--outputFile='));
                    if (outputArg !== undefined) {
                        writeFileSync(outputArg.slice('--outputFile='.length), passingJson, 'utf8');
                    }
                    const child = new FakeChild(4400, (self) => {
                        openStderr.write('close timed out after 250ms\n');
                        Object.defineProperty(self, 'exitCode', { value: 0 });
                        self.emit('exit', 0, null);
                    });
                    Object.defineProperty(child, 'stderr', { value: openStderr });
                    return child;
                },
            }).then((status) => {
                settled = true;
                return status;
            });

            await vi.advanceTimersByTimeAsync(249);
            expect(settled).toBe(false);

            await vi.advanceTimersByTimeAsync(1);
            expect(await running).toBe(1);
            const stderr = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(stderr).toContain('close timed out after 250ms');
        } finally {
            openStderr.destroy();
            vi.useRealTimers();
            errorSpy.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('handles parent stderr EPIPE without crashing and still exits 1 on teardown timeout', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-epipe-'));
        const fakeBin = join(root, 'vitest');
        const driver = join(root, 'driver.mjs');
        const readyPath = join(root, 'ready');
        const uncaughtPath = join(root, 'uncaught');
        const progressPath = join(root, 'progress');
        writeFileSync(
            fakeBin,
            [
                '#!/usr/bin/env node',
                "import { existsSync, writeFileSync } from 'node:fs';",
                "const output = process.argv.find((argument) => argument.startsWith('--outputFile='));",
                "writeFileSync(output.slice('--outputFile='.length), process.env.FAKE_JSON);",
                `writeFileSync(${JSON.stringify(progressPath)}, process.env.SOURDAW_VITEST_PROGRESS ?? '');`,
                "process.stderr.write('close timed out after 200ms\\n');",
                `const wait = setInterval(() => { if (!existsSync(${JSON.stringify(readyPath)})) return; clearInterval(wait); process.stderr.write('X'.repeat(131072) + '\\n', () => process.exit(0)); }, 10);`,
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        writeFileSync(
            driver,
            [
                "import { writeFileSync } from 'node:fs';",
                `import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};`,
                `process.on('uncaughtException', (error) => { writeFileSync(${JSON.stringify(uncaughtPath)}, String(error)); });`,
                'process.exitCode = await runZeroTestGuard({',
                `    vitestBin: ${JSON.stringify(fakeBin)},`,
                '    args: [],',
                `    cwd: ${JSON.stringify(repoRoot)},`,
                '    stderrDrainTimeoutMs: 200,',
                `    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: ${JSON.stringify(root)}, FAKE_JSON: ${JSON.stringify(passingJson)} },`,
                '});',
                '',
            ].join('\n')
        );
        const child = spawn(process.execPath, [driver], { stdio: 'pipe' });
        const killIfAlive = (): void => {
            if (child.exitCode !== null) {
                return;
            }
            try {
                child.kill('SIGKILL');
            } catch (error) {
                if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                    throw error;
                }
            }
        };
        try {
            child.stderr.once('data', () => {
                child.stderr.destroy();
                writeFileSync(readyPath, 'go');
            });
            const exitCode = await new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            expect(exitCode).toBe(1);
            expect(existsSync(uncaughtPath) ? readFileSync(uncaughtPath, 'utf8') : undefined).toBeUndefined();
            const retainedProgress = readFileSync(progressPath, 'utf8');
            expect(retainedProgress.length).toBeGreaterThan(0);
            expect(existsSync(retainedProgress)).toBe(true);
        } finally {
            killIfAlive();
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    it('flushes a full 2 MiB stderr burst and teardown summary through a slow parent stderr pipe', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-backpressure-'));
        const fakeBin = join(root, 'vitest');
        const driver = join(root, 'driver.mjs');
        const payloadBytes = 2 * 1024 * 1024;
        writeFileSync(
            fakeBin,
            [
                '#!/usr/bin/env node',
                "import { writeFileSync } from 'node:fs';",
                "const output = process.argv.find((argument) => argument.startsWith('--outputFile='));",
                "writeFileSync(output.slice('--outputFile='.length), process.env.FAKE_JSON);",
                `const payload = Buffer.alloc(${payloadBytes}, 0x41);`,
                'process.stderr.write(payload);',
                "process.stderr.write('\\nclose timed out after 200ms\\nEND_MARKER\\n');",
                'process.exitCode = 0;',
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        writeFileSync(
            driver,
            [
                `import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};`,
                'process.exitCode = await runZeroTestGuard({',
                `    vitestBin: ${JSON.stringify(fakeBin)},`,
                '    args: [],',
                `    cwd: ${JSON.stringify(repoRoot)},`,
                '    stderrDrainTimeoutMs: 100,',
                `    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: ${JSON.stringify(root)}, FAKE_JSON: ${JSON.stringify(passingJson)} },`,
                '});',
                '',
            ].join('\n')
        );
        try {
            const child = spawn(process.execPath, [driver], { stdio: 'pipe' });
            const chunks: Buffer[] = [];
            child.stderr.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
                child.stderr.pause();
                setImmediate(() => {
                    child.stderr.resume();
                });
            });
            const exitCode = await new Promise<number | null>((resolve) =>
                child.once('close', (code) => resolve(code))
            );
            const stderr = Buffer.concat(chunks).toString('utf8');
            expect(exitCode).toBe(1);
            expect(stderr.includes('A'.repeat(payloadBytes))).toBe(true);
            expect(stderr).toContain('END_MARKER');
            expect(stderr).toContain(
                'vitest teardown timeout: assertions passed (1 executed), but Vitest process teardown was incomplete: close timed out after 200ms'
            );
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    it('exits promptly with exit code 1 when a descendant holds child stderr open past the drain bound', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-descendant-'));
        const fakeBin = join(root, 'vitest');
        const driver = join(root, 'driver.mjs');
        const pidPath = join(root, 'descendant.pid');
        writeFileSync(
            fakeBin,
            [
                '#!/usr/bin/env node',
                "import { spawn } from 'node:child_process';",
                "import { writeFileSync } from 'node:fs';",
                "const output = process.argv.find((argument) => argument.startsWith('--outputFile='));",
                "writeFileSync(output.slice('--outputFile='.length), process.env.FAKE_JSON);",
                "const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'inherit'], detached: true });",
                `writeFileSync(${JSON.stringify(pidPath)}, String(holder.pid));`,
                'holder.unref();',
                "process.stderr.write('close timed out after 200ms\\n');",
                'process.exit(0);',
                '',
            ].join('\n'),
            { mode: 0o755 }
        );
        writeFileSync(
            driver,
            [
                `import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};`,
                'process.exitCode = await runZeroTestGuard({',
                `    vitestBin: ${JSON.stringify(fakeBin)},`,
                '    args: [],',
                `    cwd: ${JSON.stringify(repoRoot)},`,
                '    stderrDrainTimeoutMs: 150,',
                `    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: ${JSON.stringify(root)}, FAKE_JSON: ${JSON.stringify(passingJson)} },`,
                '});',
                '',
            ].join('\n')
        );
        try {
            const child = spawn(process.execPath, [driver], { stdio: 'pipe' });
            let stderr = '';
            child.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString('utf8');
            });
            const exitCode = await new Promise<number | null>((resolve) =>
                child.once('close', (code) => resolve(code))
            );
            expect(exitCode).toBe(1);
            expect(stderr).toContain(
                'vitest teardown timeout: assertions passed (1 executed), but Vitest process teardown was incomplete: close timed out after 200ms'
            );
        } finally {
            const killHolder = (): void => {
                if (!existsSync(pidPath)) {
                    return;
                }
                const holderPid = Number(readFileSync(pidPath, 'utf8'));
                if (!Number.isInteger(holderPid) || holderPid <= 0) {
                    return;
                }
                try {
                    process.kill(holderPid, 'SIGKILL');
                } catch (error) {
                    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) {
                        throw error;
                    }
                }
            };
            killHolder();
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    it('keeps the event loop alive through waitBounded instead of exiting early with code 13', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-code13-'));
        const driver = join(root, 'driver.mjs');
        writeFileSync(
            driver,
            [
                "import { ChildProcess } from 'node:child_process';",
                "import { writeFileSync } from 'node:fs';",
                "import { PassThrough } from 'node:stream';",
                `import { runZeroTestGuard } from ${JSON.stringify(join(repoRoot, 'scripts/runVitestZeroTestGuard.ts'))};`,
                'process.exitCode = await runZeroTestGuard({',
                "    vitestBin: 'fake-vitest',",
                '    args: [],',
                `    cwd: ${JSON.stringify(repoRoot)},`,
                "    stdio: 'pipe',",
                '    stderrDrainTimeoutMs: 100,',
                `    env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: ${JSON.stringify(root)} },`,
                '    spawnChild: (_command, args) => {',
                "        const output = args.find((argument) => argument.startsWith('--outputFile='));",
                `        writeFileSync(output.slice('--outputFile='.length), ${JSON.stringify(passingJson)}, 'utf8');`,
                '        const openStderr = new PassThrough();',
                '        const child = new ChildProcess();',
                "        Object.defineProperty(child, 'pid', { value: 4500 });",
                "        Object.defineProperty(child, 'stderr', { value: openStderr });",
                '        queueMicrotask(() => {',
                "            openStderr.write('close timed out after 100ms\\n');",
                "            Object.defineProperty(child, 'exitCode', { value: 0 });",
                "            child.emit('exit', 0, null);",
                '        });',
                '        return child;',
                '    },',
                '});',
                '',
            ].join('\n')
        );
        try {
            const child = spawn(process.execPath, [driver], { stdio: 'pipe' });
            let stderr = '';
            child.stderr.on('data', (chunk: Buffer) => {
                stderr += chunk.toString('utf8');
            });
            const exitCode = await new Promise<number | null>((resolve) =>
                child.once('close', (code) => resolve(code))
            );
            expect(exitCode).toBe(1);
            expect(stderr).toContain('close timed out after 100ms');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    }, 30_000);

    it('preserves observed exit code 7 and signal none when exit arrives during async stderr drain after error', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-error-race-'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const openStderr = new PassThrough();
        try {
            let capturedChild: FakeChild | undefined;
            const running = runZeroTestGuard({
                vitestBin: 'fake-vitest',
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                stderrDrainTimeoutMs: 5_000,
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root },
                spawnChild: () => {
                    capturedChild = new FakeChild(4501, (self) => {
                        self.emit('error', Object.assign(new Error('late error'), { code: 'EIO' }));
                        queueMicrotask(() => {
                            Object.defineProperty(self, 'exitCode', { value: 7 });
                            self.emit('exit', 7, null);
                            openStderr.end();
                        });
                    });
                    Object.defineProperty(capturedChild, 'stderr', { value: openStderr });
                    return capturedChild;
                },
            });
            expect(await running).toBe(7);
            const stderr = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(stderr).toContain('code=7 signal=none error=EIO: late error');
        } finally {
            openStderr.destroy();
            errorSpy.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('preserves observed exit code 7 and signal none when exit arrives during async stderr drain in stop()', async () => {
        vi.useFakeTimers();
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-stop-race-'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const openStderr = new PassThrough();
        try {
            let capturedChild: FakeChild | undefined;
            const running = runZeroTestGuard({
                vitestBin: 'fake-vitest',
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                stallTimeoutMs: 50,
                stallPollMs: 10,
                killGraceMs: 100,
                stderrDrainTimeoutMs: 5_000,
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root },
                stopHost: { listProcesses: () => undefined, report: () => undefined },
                spawnChild: () => {
                    capturedChild = new FakeChild(4502, () => undefined);
                    Object.defineProperty(capturedChild, 'stderr', { value: openStderr });
                    return capturedChild;
                },
            });
            await vi.advanceTimersByTimeAsync(50 + 100 + POST_KILL_WAIT_MS);
            expect(capturedChild).toBeDefined();
            Object.defineProperty(capturedChild, 'exitCode', { value: 7 });
            capturedChild!.emit('exit', 7, null);
            openStderr.end();
            await vi.advanceTimersByTimeAsync(10);
            expect(await running).toBe(7);
            const stderr = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(stderr).toContain('code=7 signal=none');
        } finally {
            openStderr.destroy();
            vi.useRealTimers();
            errorSpy.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('handles child stderr error events without crashing', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-stderr-err-'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const failingStderr = new PassThrough();
        try {
            const status = await runZeroTestGuard({
                vitestBin: 'fake-vitest',
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                stderrDrainTimeoutMs: 250,
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root },
                spawnChild: (_command, args) => {
                    const outputArg = args.find((argument) => argument.startsWith('--outputFile='));
                    if (outputArg !== undefined) {
                        writeFileSync(outputArg.slice('--outputFile='.length), passingJson, 'utf8');
                    }
                    const child = new FakeChild(4503, (self) => {
                        failingStderr.emit('error', new Error('broken child stderr'));
                        Object.defineProperty(self, 'exitCode', { value: 0 });
                        self.emit('exit', 0, null);
                    });
                    Object.defineProperty(child, 'stderr', { value: failingStderr });
                    return child;
                },
            });
            expect(status).toBe(0);
        } finally {
            failingStderr.destroy();
            errorSpy.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('exits 1 when child error precedes exit(0, null) during async stderr drain', async () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-teardown-error-exit0-'));
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const openStderr = new PassThrough();
        try {
            const status = await runZeroTestGuard({
                vitestBin: 'fake-vitest',
                args: [],
                cwd: repoRoot,
                stdio: 'pipe',
                stderrDrainTimeoutMs: 5_000,
                env: { SOURDAW_VITEST_DIAGNOSTICS_DIR: root },
                spawnChild: () => {
                    const child = new FakeChild(4510, (self) => {
                        self.emit('error', Object.assign(new Error('late error'), { code: 'EIO' }));
                        queueMicrotask(() => {
                            Object.defineProperty(self, 'exitCode', { value: 0 });
                            self.emit('exit', 0, null);
                            openStderr.end();
                        });
                    });
                    Object.defineProperty(child, 'stderr', { value: openStderr });
                    return child;
                },
            });
            expect(status).toBe(1);
            const stderr = errorSpy.mock.calls.map(([value]) => String(value)).join('\n');
            expect(stderr).toContain('code=0 signal=none error=EIO: late error');
        } finally {
            openStderr.destroy();
            errorSpy.mockRestore();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('restores process.stderr error listener count after repeated default-stdio runs', async () => {
        const fake = fakeVitest('listener-count');
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const baseline = process.stderr.listenerCount('error');
        try {
            for (let run = 0; run < 2; run += 1) {
                const status = await runZeroTestGuard({
                    vitestBin: fake.bin,
                    args: ['scripts/__tests__/prContract.spec.ts'],
                    cwd: repoRoot,
                    env: {
                        FAKE_VITEST_JSON: passingJson,
                        FAKE_VITEST_EXIT: '0',
                        SOURDAW_VITEST_DIAGNOSTICS_DIR: fake.root,
                    },
                });
                expect(status).toBe(0);
                expect(process.stderr.listenerCount('error')).toBe(baseline);
            }
        } finally {
            errorSpy.mockRestore();
            rmSync(fake.root, { recursive: true, force: true });
        }
    });

    it('keeps parent error listener across idle gaps and stops forwarding when parent stderr errors before chunk 2', async () => {
        const childStderr = new PassThrough();
        const errorListeners = new Set<(...args: unknown[]) => void>();
        const drainListeners = new Set<(...args: unknown[]) => void>();
        const writeCallbacks: Array<(error?: Error | null) => void> = [];
        const writtenChunks: string[] = [];

        const onSpy = vi.spyOn(process.stderr, 'on').mockImplementation(((
            event: string,
            listener: (...args: unknown[]) => void
        ) => {
            if (event === 'error') {
                errorListeners.add(listener);
            }
            return process.stderr;
        }) as typeof process.stderr.on);
        const onceSpy = vi.spyOn(process.stderr, 'once').mockImplementation(((
            event: string,
            listener: (...args: unknown[]) => void
        ) => {
            if (event === 'drain') {
                drainListeners.add(listener);
            }
            return process.stderr;
        }) as typeof process.stderr.once);
        const offSpy = vi.spyOn(process.stderr, 'off').mockImplementation(((
            event: string,
            listener: (...args: unknown[]) => void
        ) => {
            if (event === 'error') {
                errorListeners.delete(listener);
            } else if (event === 'drain') {
                drainListeners.delete(listener);
            }
            return process.stderr;
        }) as typeof process.stderr.off);
        const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
            chunk: string | Uint8Array,
            cb?: (error?: Error | null) => void
        ) => {
            writtenChunks.push(chunk.toString());
            if (cb !== undefined) {
                writeCallbacks.push(cb);
            }
            return false;
        }) as typeof process.stderr.write);

        try {
            const monitor = attachStderrMonitor(childStderr, true, 5_000);
            childStderr.write('chunk-1\n');
            expect(writtenChunks).toEqual(['chunk-1\n']);
            expect(childStderr.isPaused()).toBe(true);
            expect(errorListeners.size).toBe(1);

            writeCallbacks.shift()?.(null);
            expect(errorListeners.size).toBe(1);

            for (const listener of [...errorListeners]) {
                listener(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
            }
            expect(childStderr.isPaused()).toBe(false);
            expect(drainListeners.size).toBe(0);

            childStderr.write('chunk-2\n');
            expect(writtenChunks).toEqual(['chunk-1\n']);
            childStderr.end();
            await monitor.finish();
            expect(errorListeners.size).toBe(0);
        } finally {
            childStderr.destroy();
            onSpy.mockRestore();
            onceSpy.mockRestore();
            offSpy.mockRestore();
            writeSpy.mockRestore();
        }
    });

    it('detaches parent error listener when a pending write errors after finish() times out', async () => {
        vi.useFakeTimers();
        const childStderr = new PassThrough();
        const errorListeners = new Set<(...args: unknown[]) => void>();
        let pendingCallback: ((error?: Error | null) => void) | undefined;

        const onSpy = vi.spyOn(process.stderr, 'on').mockImplementation(((
            event: string,
            listener: (...args: unknown[]) => void
        ) => {
            if (event === 'error') {
                errorListeners.add(listener);
            }
            return process.stderr;
        }) as typeof process.stderr.on);
        const onceSpy = vi
            .spyOn(process.stderr, 'once')
            .mockImplementation((() => process.stderr) as typeof process.stderr.once);
        const offSpy = vi.spyOn(process.stderr, 'off').mockImplementation(((
            event: string,
            listener: (...args: unknown[]) => void
        ) => {
            if (event === 'error') {
                errorListeners.delete(listener);
            }
            return process.stderr;
        }) as typeof process.stderr.off);
        const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
            _chunk: string | Uint8Array,
            cb?: (error?: Error | null) => void
        ) => {
            pendingCallback = cb;
            return true;
        }) as typeof process.stderr.write);

        try {
            const monitor = attachStderrMonitor(childStderr, true, 50);
            childStderr.write('slow-chunk\n');
            childStderr.end();
            expect(errorListeners.size).toBe(1);

            const finished = monitor.finish();
            await vi.advanceTimersByTimeAsync(50);
            await finished;
            expect(errorListeners.size).toBe(1);

            pendingCallback?.(Object.assign(new Error('EPIPE'), { code: 'EPIPE' }));
            expect(errorListeners.size).toBe(0);
        } finally {
            childStderr.destroy();
            vi.useRealTimers();
            onSpy.mockRestore();
            onceSpy.mockRestore();
            offSpy.mockRestore();
            writeSpy.mockRestore();
        }
    });

    it('settles immediately when child stderr emits error without close', async () => {
        vi.useFakeTimers();
        const childStderr = new PassThrough();
        try {
            const monitor = attachStderrMonitor(childStderr, false, 60_000);
            let settled = false;
            const finished = monitor.finish().then((result) => {
                settled = true;
                return result;
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(false);

            childStderr.emit('error', new Error('stream fault'));
            await vi.advanceTimersByTimeAsync(0);
            expect(settled).toBe(true);
            expect(await finished).toEqual([]);
        } finally {
            childStderr.destroy();
            vi.useRealTimers();
        }
    });

    it('ignores late child stderr errors after drain timeout and detaches once closed', async () => {
        vi.useFakeTimers();
        const childStderr = new PassThrough();
        try {
            const monitor = attachStderrMonitor(childStderr, false, 50);
            const finished = monitor.finish();
            await vi.advanceTimersByTimeAsync(50);
            expect(await finished).toEqual([]);
            expect(childStderr.listenerCount('error')).toBe(1);

            expect(() => childStderr.emit('error', new Error('late fault'))).not.toThrow();
            childStderr.emit('close');
            expect(childStderr.listenerCount('error')).toBe(0);
        } finally {
            childStderr.destroy();
            vi.useRealTimers();
        }
    });
});

describe('vitest teardown timeout matching', () => {
    it('matches all Vitest 5.1.0 teardown timeout line families', () => {
        expect(
            matchVitestTeardownTimeoutLine('[vitest-pool]: Timeout terminating forks worker for test files /a.spec.ts.')
        ).toBe('[vitest-pool]: Timeout terminating forks worker for test files /a.spec.ts.');
        expect(
            matchVitestTeardownTimeoutLine(
                '[vitest-pool]: Timeout terminating vmThreads worker for test files /a.spec.ts, /b.spec.ts.'
            )
        ).toBe('[vitest-pool]: Timeout terminating vmThreads worker for test files /a.spec.ts, /b.spec.ts.');
        expect(
            matchVitestTeardownTimeoutLine('[vitest-pool]: Failed to terminate forks worker for test files /a.spec.ts.')
        ).toBe('[vitest-pool]: Failed to terminate forks worker for test files /a.spec.ts.');
        expect(
            matchVitestTeardownTimeoutLine(
                '[vitest-pool]: Failed to terminate threads worker for test files /a.spec.ts. Error: [vitest-pool-runner]: Timeout waiting for worker to respond'
            )
        ).toBe(
            '[vitest-pool]: Failed to terminate threads worker for test files /a.spec.ts. Error: [vitest-pool-runner]: Timeout waiting for worker to respond'
        );
        expect(matchVitestTeardownTimeoutLine('close timed out after 200ms')).toBe('close timed out after 200ms');
        expect(
            matchVitestTeardownTimeoutLine('Tests closed successfully but something prevents Vite server from exiting')
        ).toBe('Tests closed successfully but something prevents Vite server from exiting');
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents 2 Vite servers from exiting'
            )
        ).toBe('Tests closed successfully but something prevents 2 Vite servers from exiting');
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents 10 Vite servers from exiting'
            )
        ).toBe('Tests closed successfully but something prevents 10 Vite servers from exiting');
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents the main process from exiting'
            )
        ).toBe('Tests closed successfully but something prevents the main process from exiting');
    });

    it('strips ANSI CSI color and cursor sequences and trailing carriage return', () => {
        expect(
            matchVitestTeardownTimeoutLine('\u001B[2K\u001B[1A\u001B[31mclose timed out after 50ms\u001B[0m\r')
        ).toBe('close timed out after 50ms');
    });

    it('rejects non-matching prose and malformed counts', () => {
        expect(matchVitestTeardownTimeoutLine('info: close timed out after 200ms')).toBeUndefined();
        expect(matchVitestTeardownTimeoutLine('close timed out after 200ms later')).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents 0 Vite servers from exiting'
            )
        ).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents 1 Vite servers from exiting'
            )
        ).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine(
                'Tests closed successfully but something prevents 2 Vite server from exiting'
            )
        ).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine('Tests closed successfully but something prevents Vite servers from exiting')
        ).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine('[vitest-pool]: Timeout terminating forks worker for test files /a.spec.ts')
        ).toBeUndefined();
        expect(
            matchVitestTeardownTimeoutLine('[AutomergeRepository] Failed to terminate crashed CRDT worker:')
        ).toBeUndefined();
    });

    it('handles UTF-8 splits, CRLF/CR splits, and unterminated final lines idempotently', () => {
        const tracker = createVitestTeardownTimeoutTracker();
        const utf8Line = Buffer.from(
            '[vitest-pool]: Timeout terminating forks worker for test files /caf\u00E9.spec.ts.\r\n',
            'utf8'
        );
        const eAcuteFirstByte = utf8Line.indexOf(0xc3);
        tracker.push(utf8Line.subarray(0, eAcuteFirstByte + 1));
        tracker.push(utf8Line.subarray(eAcuteFirstByte + 1, utf8Line.length - 1));
        tracker.push(utf8Line.subarray(utf8Line.length - 1));
        tracker.push('close timed out after 10ms\r');
        tracker.push('\nTests closed successfully but something prevents the main process from exiting');

        const first = tracker.finish();
        const second = tracker.finish();
        expect(first).toEqual([
            '[vitest-pool]: Timeout terminating forks worker for test files /caf\u00E9.spec.ts.',
            'close timed out after 10ms',
            'Tests closed successfully but something prevents the main process from exiting',
        ]);
        expect(second).toEqual(first);
    });

    it('discards oversized lines, deduplicates, caps count, scrubs control chars, and truncates summaries', () => {
        const prefix = '[vitest-pool]: Timeout terminating forks worker for test files /tmp/';
        const suffix = '.spec.ts.';
        const exactMaxLine = `${prefix}${'a'.repeat(16_384 - prefix.length - suffix.length)}${suffix}`;
        expect(exactMaxLine).toHaveLength(16_384);
        const exactTracker = createVitestTeardownTimeoutTracker();
        exactTracker.push(`${exactMaxLine}\n`);
        expect(exactTracker.finish()).toEqual([exactMaxLine.slice(0, 256)]);

        const overMaxLine = `${prefix}${'a'.repeat(16_385 - prefix.length - suffix.length)}${suffix}`;
        expect(overMaxLine).toHaveLength(16_385);
        const overTracker = createVitestTeardownTimeoutTracker();
        overTracker.push(`${overMaxLine}\n`);
        expect(overTracker.finish()).toEqual([]);

        const tracker = createVitestTeardownTimeoutTracker();
        tracker.push(`${'x'.repeat(20_000)}close timed out after 99ms\n`);
        tracker.push('close timed out after 1ms\n');
        tracker.push('close timed out after 1ms\n');
        for (let index = 2; index <= 12; index += 1) {
            tracker.push(`close timed out after ${index}ms\n`);
        }
        const results = tracker.finish();
        tracker.push('close timed out after 999ms\n');
        expect(tracker.finish()).toEqual(results);
        expect(results).toHaveLength(8);
        expect(results[0]).toBe('close timed out after 1ms');
        expect(results[7]).toBe('close timed out after 8ms');

        const longLine = `[vitest-pool]: Failed to terminate forks worker for test files /tmp/${'a'.repeat(300)}.spec.ts. Error: bad\u009B\tline`;
        const summarized = matchVitestTeardownTimeoutLine(longLine);
        expect(summarized).toHaveLength(256);
        expect(summarized).not.toContain('\u009B');
        expect(summarized).not.toContain('\t');

        const controlLine = `[vitest-pool]: Failed to terminate forks worker for test files /tmp/a.spec.ts. Error:\u0007\u007F\u009B\tboom`;
        expect(matchVitestTeardownTimeoutLine(controlLine)).toBe(
            '[vitest-pool]: Failed to terminate forks worker for test files /tmp/a.spec.ts. Error: boom'
        );
    });

    it('formats teardown timeout failures distinctly for missing, passing, zero-executed, and failing reports', () => {
        const diagnostics = ['close timed out after 200ms'];
        expect(formatVitestTeardownTimeoutFailure(undefined, diagnostics)).toBe(
            'vitest teardown timeout: Vitest process teardown was incomplete: close timed out after 200ms'
        );
        expect(
            formatVitestTeardownTimeoutFailure(
                report({
                    success: true,
                    numTotalTests: 1,
                    testResults: [{ name: 'a.spec.ts', status: 'passed', assertionResults: [{ status: 'passed' }] }],
                }),
                diagnostics
            )
        ).toBe(
            'vitest teardown timeout: assertions passed (1 executed), but Vitest process teardown was incomplete: close timed out after 200ms'
        );
        expect(
            formatVitestTeardownTimeoutFailure(
                report({
                    success: true,
                    numTotalTests: 0,
                    testResults: [{ name: 'a.spec.ts', status: 'passed', assertionResults: [] }],
                }),
                diagnostics
            )
        ).toBe(
            'vitest teardown timeout: no assertions executed (0 executed), and Vitest process teardown was incomplete: close timed out after 200ms'
        );
        expect(
            formatVitestTeardownTimeoutFailure(
                report({
                    success: false,
                    numTotalTests: 1,
                    testResults: [{ name: 'a.spec.ts', status: 'failed', assertionResults: [{ status: 'failed' }] }],
                }),
                diagnostics
            )
        ).toBe(
            'vitest teardown timeout: assertions reported failure (1 executed), and Vitest process teardown was incomplete: close timed out after 200ms'
        );
    });
});
