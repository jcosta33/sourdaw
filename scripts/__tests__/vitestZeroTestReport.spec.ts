import { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { runZeroTestGuard } from '../runVitestZeroTestGuard.ts';
import { UNIT_SHARD_EXCLUDED_SPECS, unitShardExcludeGlob } from '../vitestUnitShardExclusions.ts';
import {
    executedAssertionCount,
    formatSilentZeroCollectionFailure,
    formatZeroExecutedAssertionsFailure,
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
});
