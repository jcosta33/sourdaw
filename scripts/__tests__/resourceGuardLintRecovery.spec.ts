import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { writeGuardFailureReceipt, type GuardFailureReceipt } from '../guardFailureReceipt';
import { readGuardFailureReceipt } from '../prContract';
import { main as runGuardCli, type DetectedLane, type GuardedCommandResult } from '../resourceGuard';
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
                args: [
                    '-c',
                    '.oxlint-quality.json',
                    '--threads',
                    '2',
                    '--disable-nested-config',
                    '--no-error-on-unmatched-pattern',
                    '--quiet',
                    '--silent',
                    '--type-aware',
                ],
                cwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toEqual({ targets: [] });

        // Rejects pnpm directory/filter shifts and all --config.* flags
        for (const badArgs of [
            ['-C', fixture.worktreePath, 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--dir=.', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['-F', 'app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--filter=app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--filter-prod', 'app', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--config.script-shell=/usr/bin/true', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            ['--config.scriptShell=/usr/bin/true', 'exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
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

        // Rejects missing config, wrong config, mixed configs, globs, traversal, and non-allowlisted oxlint flags
        for (const badArgs of [
            ['exec', 'oxlint', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-plugins.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config=.oxlintrc.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--config', '.oxlintrc.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--type-check', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '-D', 'all', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--react-plugin', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--no-ignore', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--tsconfig', 'other.json', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--print-config'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--rules'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--fix-dangerously', 'src/a.ts'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--debug', 'files'],
            ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--debug', 'files', 'src/a.ts'],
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
                maxRssBytes: 7168 * 1024 ** 2,
            },
        ]);
        expect(
            logs.some((line) =>
                line.includes("translating raw quality oxlint receipt to official baseline-aware 'pnpm lint src/a.ts'")
            )
        ).toBe(true);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('preserves receipt maxRssBytes when it already exceeds the translated pnpm lint default', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const higherBudget = 8192 * 1024 ** 2;
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
                maxRssBytes: higherBudget,
            })
        );

        let observedMaxRssBytes: number | undefined;
        const code = await runGuardCli(['--recover'], {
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
        expect(observedMaxRssBytes).toBe(higherBudget);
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
        ['mixed repo-root and file target', ['exec', 'oxlint', '--config=.oxlint-quality.json', '.', 'src/a.ts']],
    ])('translates raw quality-oxlint receipt (%s) to pnpm lint:full on --recover', async (_label, args) => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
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
                maxRssBytes: 6500 * 1024 ** 2,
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

        const invalidCalls: Array<{ command: string; args: string[] }> = [];
        const invalidErrors: string[] = [];
        const invalidCode = await runGuardCli(['--recover', '--replace-lint-target', 'src/missing.ts=src/new.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: (msg) => invalidErrors.push(msg),
            runCommand: async (input) => {
                invalidCalls.push({ command: input.command, args: input.args });
                return cleanResult();
            },
        });
        expect(invalidCode).toBe(1);
        expect(invalidCalls).toEqual([]);
        expect(invalidErrors[0]).toContain(
            '--replace-lint-target OLD must match exactly one recorded lint file target: src/missing.ts'
        );
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(receipt);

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
        const originalReceipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
        });
        writeGuardFailureReceipt(fixture.primaryRoot, originalReceipt);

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
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(originalReceipt);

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
                peakRssBytes: 2 * 1024 ** 3,
                maxRssBytes: 7168 * 1024 ** 2,
                durationMs: 250,
                output: '',
                omittedBytes: 0,
            }),
        });
        expect(guardFailCode).toBe(1);
        const updatedReceipt = readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName);
        expect(updatedReceipt).toMatchObject({
            command: originalReceipt.command,
            args: originalReceipt.args,
            cwd: originalReceipt.cwd,
            reason: 'timeout',
            peakRssBytes: 2 * 1024 ** 3,
            maxRssBytes: 7168 * 1024 ** 2,
            durationMs: 250,
        });
    });

    it.each([
        ['superset files', ['lint', 'src/a.ts', 'src/b.ts']],
        ['covering directory', ['lint', 'src']],
        ['lint:full', ['lint:full']],
        ['lint --full', ['lint', '--full']],
        ['filtered explicit lint', ['lint', '--', '--filter-eslint-targets', 'src/a.ts']],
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

    it('recognizes a filtered focused lint receipt for descendant discharge and target-replacement recovery', async () => {
        const fixture = createLaneFixture({
            'src/new.ts': 'export const n = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['lint', '--', '--filter-eslint-targets', 'src/a.ts'],
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const dischargeCode = await runGuardCli(['--', 'pnpm', 'lint', '--', '--filter-eslint-targets', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(dischargeCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();

        writeGuardFailureReceipt(fixture.primaryRoot, receipt);
        const calls: Array<{ command: string; args: string[] }> = [];
        const recoverCode = await runGuardCli(['--recover', '--replace-lint-target', 'src/a.ts=src/new.ts'], {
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
        expect(recoverCode).toBe(0);
        expect(calls).toEqual([{ command: 'pnpm', args: ['lint', '--', '--filter-eslint-targets', 'src/new.ts'] }]);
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

    it('rejects --config.script-shell bypass, non-allowlisted oxlint flags, and invalid lint shapes via runGuardCli', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            })
        );

        for (const args of [
            ['pnpm', '--config.script-shell=/usr/bin/true', 'lint:full'],
            ['pnpm', '--config.scriptShell=/usr/bin/true', 'lint:full'],
            ['pnpm', 'lint:fix', '--full'],
            ['pnpm', 'lint'],
            ['pnpm', 'lint', '--full', 'src/a.ts'],
            ['pnpm', 'lint', '--format', 'json', 'src/a.ts'],
            ['pnpm', 'lint', '--full', '--filter-eslint-targets'],
        ]) {
            const code = await runGuardCli(['--', ...args], {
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

        // Semantic oxlint flag receipt is not discharged by pnpm lint
        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', '--type-check', 'src/a.ts'],
            })
        );
        const semanticCode = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(semanticCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it('discharges via pnpm lint:fix, pnpm run lint, and node scripts/runLint.ts --full, and rejects subdir node ../scripts/runLint.ts --full', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const srcDir = join(fixture.worktreePath, 'src');
        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };

        for (const [cwd, cmd] of [
            [fixture.worktreePath, ['pnpm', 'lint:fix', 'src/a.ts']],
            [fixture.worktreePath, ['pnpm', 'run', 'lint', 'src/a.ts']],
            [fixture.worktreePath, ['node', 'scripts/runLint.ts', '--full']],
        ] as const) {
            writeGuardFailureReceipt(
                fixture.primaryRoot,
                makeReceipt(fixture, {
                    command: 'pnpm',
                    args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
                })
            );
            const code = await runGuardCli(['--', ...cmd], {
                cwd,
                detectLane: () => descendantLane,
                assertModulesPreflight: () => undefined,
                log: () => undefined,
                error: () => undefined,
                runCommand: async () => cleanResult(),
            });
            expect(code).toBe(0);
            expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
        }

        writeGuardFailureReceipt(
            fixture.primaryRoot,
            makeReceipt(fixture, {
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
            })
        );
        const subdirCode = await runGuardCli(['--', 'node', '../scripts/runLint.ts', '--full'], {
            cwd: srcDir,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(subdirCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeDefined();
    });

    it('requires pnpm lint:full when all recorded targets were deleted', async () => {
        const fixture = createLaneFixture({
            'src/unrelated.ts': 'export const u = 1;\n',
        });
        const receipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/renamed-away.ts'],
        });
        writeGuardFailureReceipt(fixture.primaryRoot, receipt);

        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const targetedCode = await runGuardCli(['--', 'pnpm', 'lint', 'src/unrelated.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(targetedCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toEqual(receipt);

        const fullCode = await runGuardCli(['--', 'pnpm', 'lint:full'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(fullCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });

    it('hardens escaping symlink ancestors, symlinked lint targets, non-canonical receipt cwd, and nested packages', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
            'server/package.json': JSON.stringify({ name: 'server' }),
            'server/index.ts': 'export const s = 1;\n',
        });
        const outsideDir = mkdtempSync(join(tmpdir(), 'sourdaw-outside-'));
        tempRoots.push(outsideDir);
        const outsideLink = join(fixture.worktreePath, 'outside-link');
        symlinkSync(outsideDir, outsideLink);
        const srcLink = join(fixture.worktreePath, 'src-link');
        symlinkSync(join(fixture.worktreePath, 'src'), srcLink);
        const cwdLink = join(fixture.worktreePath, 'cwd-link');
        symlinkSync(join(fixture.worktreePath, 'src'), cwdLink);

        // Nonexistent path under escaping symlink rejected
        expect(
            parseRawQualityOxlintCommand({
                command: 'pnpm',
                args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'outside-link/missing.ts'],
                cwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBeUndefined();

        // Symlinked lintTarget rejected
        const rootReceipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '.oxlint-quality.json', 'src/a.ts'],
        });
        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt: rootReceipt,
                command: 'pnpm',
                args: ['lint', 'src-link'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(false);

        // Non-canonical symlinked receipt.cwd rejected
        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt: makeReceipt(fixture, {
                    command: 'pnpm',
                    args: ['exec', 'oxlint', '--config', '../.oxlint-quality.json', 'a.ts'],
                    cwd: cwdLink,
                }),
                command: 'pnpm',
                args: ['lint', 'src/a.ts'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(false);

        // Nested package receipt rejected for discharge and not translated on recovery
        const nestedReceipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '../.oxlint-quality.json', 'index.ts'],
            cwd: join(fixture.worktreePath, 'server'),
        });
        expect(
            doesBaselineAwareLintDischargeReceipt({
                receipt: nestedReceipt,
                command: 'pnpm',
                args: ['lint', 'server/index.ts'],
                commandCwd: fixture.worktreePath,
                laneRoot: fixture.worktreePath,
            })
        ).toBe(false);
        expect(
            resolveRecoveryLintCommand({
                receipt: nestedReceipt,
                replacements: [],
                cwd: join(fixture.worktreePath, 'server'),
                laneRoot: fixture.worktreePath,
            })
        ).toEqual({
            command: 'pnpm',
            args: nestedReceipt.args,
            translatedFromRawQualityOxlint: false,
        });
    });

    it('recovers and discharges a subdirectory receipt via runGuardCli', async () => {
        const fixture = createLaneFixture({
            'src/a.ts': 'export const a = 1;\n',
        });
        const srcDir = join(fixture.worktreePath, 'src');
        const subReceipt = makeReceipt(fixture, {
            command: 'pnpm',
            args: ['exec', 'oxlint', '--config', '../.oxlint-quality.json', 'a.ts'],
            cwd: srcDir,
        });
        writeGuardFailureReceipt(fixture.primaryRoot, subReceipt);

        const recoverCalls: Array<{ command: string; args: string[] }> = [];
        const recoverCode = await runGuardCli(['--recover'], {
            cwd: fixture.worktreePath,
            detectLane: () => fixture.lane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async (input) => {
                recoverCalls.push({ command: input.command, args: input.args });
                return cleanResult();
            },
        });
        expect(recoverCode).toBe(0);
        expect(recoverCalls).toEqual([{ command: 'pnpm', args: ['lint', 'src/a.ts'] }]);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();

        writeGuardFailureReceipt(fixture.primaryRoot, subReceipt);
        const descendantLane: DetectedLane = {
            ...fixture.lane,
            headSha: '2222222222222222222222222222222222222222',
        };
        const dischargeCode = await runGuardCli(['--', 'pnpm', 'lint', 'src/a.ts'], {
            cwd: fixture.worktreePath,
            detectLane: () => descendantLane,
            assertModulesPreflight: () => undefined,
            log: () => undefined,
            error: () => undefined,
            runCommand: async () => cleanResult(),
        });
        expect(dischargeCode).toBe(0);
        expect(readGuardFailureReceipt(fixture.primaryRoot, fixture.laneName)).toBeUndefined();
    });
});
