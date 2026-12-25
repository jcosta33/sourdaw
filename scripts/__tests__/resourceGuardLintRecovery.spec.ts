import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { writeGuardFailureReceipt, type GuardFailureReceipt } from '../guardFailureReceipt';
import { readGuardFailureReceipt } from '../prContract';
import {
    main as runGuardCli,
    resolveDefaultMaxRssBytes,
    type DetectedLane,
    type GuardedCommandResult,
} from '../resourceGuard';
import {
    doesBaselineAwareLintDischargeReceipt,
    parseRawQualityOxlintCommand,
    resolveRecoveryLintCommand,
} from '../resourceGuardLintRecovery';

const tempRoots: string[] = [];

afterEach(() => {
    while (tempRoots.length > 0) {
        const root = tempRoots.pop();
        if (root !== undefined) {
            rmSync(root, { recursive: true, force: true });
        }
    }
});

type LaneFixture = {
    primaryRoot: string;
    worktreePath: string;
    laneName: string;
    branch: string;
    headSha: string;
    lane: DetectedLane;
};

function createLaneFixture(files: Record<string, string> = {}): LaneFixture {
    const rawRoot = mkdtempSync(join(tmpdir(), 'sourdaw-lint-recovery-'));
    tempRoots.push(rawRoot);
    const root = realpathSync(rawRoot);
    const primaryRoot = join(root, 'primary');
    const worktreePath = join(root, 'lane');
    mkdirSync(primaryRoot, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, 'package.json'), JSON.stringify({ name: 'fixture' }));
    writeFileSync(join(worktreePath, '.oxlint-quality.json'), JSON.stringify({}));
    writeFileSync(join(worktreePath, '.oxlint-plugins.json'), JSON.stringify({}));
    writeFileSync(join(worktreePath, '.oxlintrc.json'), JSON.stringify({}));
    mkdirSync(join(worktreePath, 'scripts'), { recursive: true });
    writeFileSync(join(worktreePath, 'scripts', 'runLint.ts'), '');

    for (const [relPath, contents] of Object.entries(files)) {
        const fullPath = join(worktreePath, relPath);
        mkdirSync(join(fullPath, '..'), { recursive: true });
        writeFileSync(fullPath, contents);
    }

    const laneName = 'fix-8923-fixture';
    const branch = 'fix/8923/fixture';
    const headSha = '1111111111111111111111111111111111111111';
    const lane: DetectedLane = {
        primaryRoot,
        worktreePath,
        laneName,
        branch,
        headSha,
    };

    return { primaryRoot, worktreePath, laneName, branch, headSha, lane };
}

function makeReceipt(
    fixture: LaneFixture,
    overrides: Partial<GuardFailureReceipt> & Pick<GuardFailureReceipt, 'command' | 'args'>
): GuardFailureReceipt {
    const receipt: GuardFailureReceipt = {
        version: 1,
        lane: fixture.laneName,
        branch: fixture.branch,
        headSha: fixture.headSha,
        failedAt: '2026-12-25T00:00:00.000Z',
        reason: 'timeout',
        profile: 'focused',
        peakRssBytes: 1024 ** 3,
        maxRssBytes: 4096 * 1024 ** 2,
        durationMs: 1200,
        cwd: fixture.worktreePath,
        ...overrides,
    };
    return receipt;
}

function cleanResult(maxRssBytes = 7168 * 1024 ** 2): GuardedCommandResult {
    return {
        code: 0,
        signal: null,
        peakRssBytes: 1024 ** 3,
        maxRssBytes,
        durationMs: 500,
        output: '',
        omittedBytes: 0,
    };
}

describe('resourceGuardLintRecovery unit helpers', () => {
    it('recognizes raw quality-oxlint forms and rejects non-quality, shifting-dir, glob, traversal, and escaping targets', () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
            'src/b.ts': 'export const b = 2;\n',
        });

        expect(
            parseRawQualityOxlintCommand({
                command: 'pnpm',
                args: ['exec', '--', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
                cwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toEqual({ targets: ['src/a.ts'] });

        expect(
            parseRawQualityOxlintCommand({
                command: 'pnpm',
                args: [
                    '--silent',
                    'oxlint',
                    '-c=.oxlint-quality.json',
                    '--format',
                    'json',
                    'src/a.ts',
                    '--',
                    'src/b.ts',
                ],
                cwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toEqual({ targets: ['src/a.ts', 'src/b.ts'] });

        expect(
            parseRawQualityOxlintCommand({
                command: 'oxlint',
                args: ['-c', '.oxlint-quality.json', '--threads', '2'],
                cwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toEqual({ targets: [] });

        // Rejects pnpm directory/filter shifts
        for (const badArgs of [
            ['-C', fixture.worktreePath, 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--dir=.', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['-F', 'app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--filter=app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--filter-prod', 'app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
        ]) {
            expect(
                parseRawQualityOxlintCommand({
                    command: 'pnpm',
                    args: badArgs,
                    cwd: fixture.worktreePath,
                    laneRoot: fixture.worktreePath,
                })
            ).toBeUndefined();
        }

        // Rejects missing config, wrong config, mixed configs, globs, traversal
        for (const badArgs of [
            ['exec', 'oxlint', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-plugins.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config=.oxlintrc.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--config', '.oxlintrc.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/**/*.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '../outside.ts'],
        ]) {
            expect(
                parseRawQualityOxlintCommand({
                    command: 'pnpm',
                    args: badArgs,
                    cwd: fixture.worktreePath,
                    laneRoot: fixture.worktreePath,
                })
            ).toBeUndefined();
        }
    });

    it('normalizes subdirectory targets relative to the lane-root pnpm package dir', () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const srcDir = join(fixture.worktreePath, 'src');
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '../.oxlint-quality.json', 'a.ts'],
            cwd: srcDir,
        });

        const resolved = resolveRecoveryLintCommand({
            receipt,
            replacements: [],
            cwd: srcDir,
            laneRoot: fixture.worktreePath,
        });

        expect(resolved).toEqual({
            command: 'pnpm',
            args: ['lint', 'src/a.ts'],
            translatedFromRawQualityOxlint: true,
        });
    });

    it('discharges raw quality-oxlint receipts only for full or covering baseline-aware lint commands', () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
            'src/b.ts': 'export const b = 2;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts', 'src/b.ts'],
        });

        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt,
                command: 'pnpm',
                args: ['lint', 'src'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(true);

        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt,
                command: 'node',
                args: ['scripts/runLint.ts', '--full'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(true);

        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt,
                command: 'pnpm',
                args: ['lint', 'src/a.ts'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(false);
    });
});

describe('resourceGuard CLI integration for raw quality-oxlint recovery and discharge', () => {
    it('translates raw quality-oxlint receipt to pnpm lint on --recover, elevates default RSS budget, and clears on exit 0', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            maxRssBytes: 4608 * 1024 ** 2,
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const calls: Array<{ command: string; args: string[]; maxRssBytes?: number }> = [];
        const logs: string[] = [];
        const errors: string[] = [];

        const code = await runGuardCli(['--recover'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: (msg) => logs.push(msg),
            error: (msg) => errors.push(msg),
            runCommand: async (input) => {
                calls.push({ command: input.command, args: input.args, maxRssBytes: input.maxRssBytes });
                return cleanResult(input.maxRssBytes);
            },
        });

        expect(code).toBe(0);
        expect(errors).toEqual([]);
        expect(calls).toEqual([
            {
                command: 'pnpm',
                args: ['lint', 'src/a.ts'],
                maxRssBytes: Math.max(
                    receipt.maxRssBytes,
                    resolveDefaultMaxRssBytes({ profile: 'focused', command: 'pnpm', args: ['lint', 'src/a.ts'] })
                ),
            },
        ]);
        expect(
            logs.some((line) =>
                line.includes("translating raw quality oxlint receipt to official baseline-aware 'pnpm lint src/a.ts'")
            )
        ).toBe(true);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('honors explicit --max-rss-mib when recovering a translated raw quality-oxlint receipt', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            maxRssBytes: 4608 * 1024 ** 2,
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        let observedMaxRssBytes: number | undefined;
        const code = await runGuardCli(['--recover', '--max-rss-mib', '2048'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async (input) => {
                observedMaxRssBytes = input.maxRssBytes;
                return cleanResult(input.maxRssBytes);
            },
        });

        expect(code).toBe(0);
        expect(observedMaxRssBytes).toBe(2048 * 1024 ** 2);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it.each([
        ['no targets', ['exec', 'oxlint', '--config=.oxlint-quality.json']],
        ['single repo-root target', ['exec', 'oxlint', '--config=.oxlint-quality.json', '.']],
        ['single repo-root trailing slash', ['exec', 'oxlint', '--config=.oxlint-quality.json', './']],
    ])('translates raw quality-oxlint receipt (%s) to pnpm lint:full on --recover', async (_label, args) => {
        const fixture = createLaneFixture();
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args,
            maxRssBytes: 4608 * 1024 ** 2,
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const calls: Array<{ command: string; args: string[]; maxRssBytes?: number }> = [];
        const code = await runGuardCli(['--recover'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async (input) => {
                calls.push({ command: input.command, args: input.args, maxRssBytes: input.maxRssBytes });
                return cleanResult(input.maxRssBytes);
            },
        });

        expect(code).toBe(0);
        expect(calls).toEqual([
            {
                command: 'pnpm',
                args: ['lint:full'],
                maxRssBytes: Math.max(
                    receipt.maxRssBytes,
                    resolveDefaultMaxRssBytes({ profile: 'focused', command: 'pnpm', args: ['lint:full'] })
                ),
            },
        ]);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('supports --replace-lint-target on raw quality-oxlint receipts and rejects invalid replacements', async () => {
        const fixture = createLaneFixture({
            'src/new.ts': 'export const n = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/old.ts'],
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const invalidErrors: string[] = [];
        const invalidCode = await runGuardCli(['--recover', '--replace-lint-target', 'src/missing.ts=src/new.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: (msg) => invalidErrors.push(msg),
            runCommand: async () => cleanResult(),
        });
        expect(invalidCode).toBe(1);
        expect(invalidErrors[0]).toContain(
            '--replace-lint-target OLD must match exactly one recorded lint file target: src/missing.ts'
        );

        const calls: Array<{ command: string; args: string[] }> = [];
        const okCode = await runGuardCli(['--recover', '--replace-lint-target', 'src/old.ts=src/new.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async (input) => {
                calls.push({ command: input.command, args: input.args });
                return cleanResult();
            },
        });
        expect(okCode).toBe(0);
        expect(calls).toEqual([{ command: 'pnpm', args: ['lint', 'src/new.ts'] }]);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('rejects --replace-lint-target on repo-wide raw quality-oxlint receipts', async () => {
        const fixture = createLaneFixture({
            'src/new.ts': 'export const n = 1;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', '.'],
            })
        );

        const errors: string[] = [];
        const code = await runGuardCli(['--recover', '--replace-lint-target', 'src/old.ts=src/new.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: (msg) => errors.push(msg),
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(1);
        expect(errors).toEqual([
            '--replace-lint-target OLD must match exactly one recorded lint file target: src/old.ts',
        ]);
    });

    it('keeps the receipt when translated recovery fails with exit 1 or a guard failure', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            })
        );

        const exitCode = await runGuardCli(['--recover'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => ({
                code: 1,
                signal: null,
                peakRssBytes: 1024 ** 3,
                maxRssBytes: 7168 * 1024 ** 2,
                durationMs: 200,
                output: 'lint failed',
                omittedBytes: 0,
            }),
        });
        expect(exitCode).toBe(1);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();

        const guardFailCode = await runGuardCli(['--recover'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => ({
                code: 1,
                signal: 'SIGKILL',
                reason: 'timeout',
                peakRssBytes: 1024 ** 3,
                maxRssBytes: 7168 * 1024 ** 2,
                durationMs: 200,
                output: '',
                omittedBytes: 0,
            }),
        });
        expect(guardFailCode).toBe(1);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it.each([
        ['superset files', ['lint', 'src/a.ts', 'src/b.ts']],
        ['covering directory', ['lint', 'src']],
        ['lint:full', ['lint:full']],
        ['lint --full', ['lint', '--full']],
    ])('discharges a raw quality-oxlint receipt at a descendant commit via pnpm %s', async (_label, commandArgs) => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
            'src/b.ts': 'export const b = 2;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            })
        );

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const logs: string[] = [];
        const code = await runGuardCli(['--', 'pnpm', ...commandArgs], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: (msg) => logs.push(msg),
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(0);
        expect(
            logs.some((line) => line.includes(`guard: failure resolved by committed change 222222222; receipt cleared`))
        ).toBe(true);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('discharges a raw quality-oxlint receipt when a deleted recorded file is omitted from pnpm lint', async () => {
        const fixture = createLaneFixture({
            'src/keep.ts': 'export const keep = 1;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/deleted.ts', 'src/keep.ts'],
            })
        );

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/keep.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('does not clear receipt when pnpm lint covers only a subset of existing recorded files', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
            'src/b.ts': 'export const b = 2;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts', 'src/b.ts'],
            })
        );

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it('refuses normal guarded pnpm lint at the same headSha without --recover', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            })
        );

        let ran = false;
        const errors: string[] = [];
        const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: (msg) => errors.push(msg),
            runCommand: async () => {
                ran = true;
                return cleanResult();
            },
        });

        expect(code).toBe(1);
        expect(ran).toBe(false);
        expect(errors[0]).toContain('refusing verification: active guard-failure receipt exists');
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it.each([
        ['default oxlint', 'pnpm', ['exec', 'oxlint', 'src/a.ts']],
        ['plugins oxlint', 'pnpm', ['exec', 'oxlint', '--config', '.oxlint-plugins.json', 'src/a.ts']],
        [
            'mixed configs',
            'pnpm',
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--config', '.oxlintrc.json', 'src/a.ts'],
        ],
        ['test:run', 'pnpm', ['test:run', 'src/a.spec.ts']],
        ['typecheck', 'pnpm', ['typecheck']],
        ['e2eDevServer', 'node', ['scripts/e2eDevServer.ts', '4173']],
    ])('does not discharge %s receipt via normal guarded pnpm lint', async (_label, command, args) => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        writeGuardFailureReceipt(fixture.primaryRoot, makeReceipt(fixture, { command, args }));

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it('does not discharge a legacy raw quality-oxlint receipt missing cwd', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
        });
        delete receipt.cwd;
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });

        expect(code).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it.each([
        ['no targets', ['exec', 'oxlint', '--config', '.oxlint-quality.json']],
        ['dot target', ['exec', 'oxlint', '--config', '.oxlint-quality.json', '.']],
    ])(
        'does not discharge a repo-wide raw quality-oxlint receipt (%s) via targeted pnpm lint',
        async (_label, args) => {
            const fixture = createLaneFixture({
                'src/a.ts': 'export const a = 1;\n',
            });
            writeGuardFailureReceipt(fixture.primaryRoot, makeReceipt(fixture, { command: 'pnpm', args }));

            const descendantLane: DetectedLane = {
                ...fixture.lane,
                headSha: '2222222222222222222222222222222222222222',
            };
            const code = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
                cwd: fixture.worktreePath,
                detectLane: () => descendantLane,
                assertModulesPreflight: () => undefined,
                log: () => undefined,
                error: () => undefined,
                runCommand: async () => cleanResult(),
            });

            expect(code).toBe(0);
            expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
        }
    );
});
