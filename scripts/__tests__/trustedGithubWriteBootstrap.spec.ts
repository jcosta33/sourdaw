import { spawnSync } from 'node:child_process';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV,
} from '../prContract.ts';
import {
    BOOTSTRAP_PATH,
    commandEntries,
    parseTrustedCommandClosures,
    trustedDependencyGraphs,
    trustedLauncherRuntimeFiles,
} from '../trusted-github/command-closures.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';
import {
    executeTrustedSnapshot,
    forwardTrustedSnapshotSignal,
    trustedSnapshotEnv,
    trustedSnapshotRunsDetached,
    TRUSTED_COMMON_DIR_ENV as BOOTSTRAP_TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV as BOOTSTRAP_TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV as BOOTSTRAP_TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV as BOOTSTRAP_TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV as BOOTSTRAP_TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV as BOOTSTRAP_TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV as BOOTSTRAP_TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV as BOOTSTRAP_TRUSTED_PS_PATH_ENV,
} from '../trusted-github/snapshot-runner.ts';
import { assertTrustedSourceGraph } from '../trusted-github/source-graph.ts';
import {
    resolveTrustedExecutable,
    resolveTrustedLauncherBinding,
    resolveTrustedPowerShellExecutable,
} from '../trustedGithubWriteBootstrap.ts';
import { trustedLocalImportClosure } from '../trustedLocalImportClosure.ts';

import { repositoryRoot } from './helpers/trustedGithubWriteFixtures.ts';

const trustedEnvNames = {
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV,
};
const bootstrapTrustedEnv: Record<keyof typeof trustedEnvNames, string> = {
    TRUSTED_COMMON_DIR_ENV: BOOTSTRAP_TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GATE_WORKFLOW_ENV: BOOTSTRAP_TRUSTED_GATE_WORKFLOW_ENV,
    TRUSTED_GH_PATH_ENV: BOOTSTRAP_TRUSTED_GH_PATH_ENV,
    TRUSTED_GIT_PATH_ENV: BOOTSTRAP_TRUSTED_GIT_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV: BOOTSTRAP_TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_POWERSHELL_PATH_ENV: BOOTSTRAP_TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_PRIMARY_ROOT_ENV: BOOTSTRAP_TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_PS_PATH_ENV: BOOTSTRAP_TRUSTED_PS_PATH_ENV,
};

describe('trusted GitHub write snapshot launcher', () => {
    it.each([
        ['deliver', true],
        ['issue:reconcile', false],
        ['lane:publish', false],
        ['review:publish', true],
        ['review:publish:recover', true],
        ['review:repair', true],
        ['review:confirm', true],
        ['review:resolve', false],
        ['review:shadow-status', false],
        ['ruleset:harden', false],
    ] as const)('uses a detached POSIX process group only for %s: %s', (command, expected) => {
        expect(trustedSnapshotRunsDetached(command, 'linux')).toBe(expected);
        expect(trustedSnapshotRunsDetached(command, 'darwin')).toBe(expected);
        expect(trustedSnapshotRunsDetached(command, 'win32')).toBe(false);
    });

    it('forwards cancellation to the exact detached POSIX child group', () => {
        const forwarded: Array<{ target: number; signal: NodeJS.Signals }> = [];

        forwardTrustedSnapshotSignal(42, true, 'linux', 'SIGTERM', (target, signal) => {
            forwarded.push({ target, signal });
        });

        expect(forwarded).toEqual([{ target: -42, signal: 'SIGTERM' }]);
    });

    it('forwards non-detached and Windows cancellation to the child PID', () => {
        const forwarded: Array<{ target: number; signal: NodeJS.Signals }> = [];
        const send = (target: number, signal: NodeJS.Signals) => forwarded.push({ target, signal });

        forwardTrustedSnapshotSignal(42, false, 'linux', 'SIGINT', send);
        forwardTrustedSnapshotSignal(42, true, 'win32', 'SIGHUP', send);

        expect(forwarded).toEqual([
            { target: 42, signal: 'SIGINT' },
            { target: 42, signal: 'SIGHUP' },
        ]);
    });

    it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
        'forwards %s cancellation to the detached snapshot child group and waits for it to terminate',
        async (signal) => {
            await expect(
                executeTrustedSnapshot('review:publish', [], {
                    commit: 'test-snapshot',
                    sources: new Map([
                        [
                            'scripts/publishReview.ts',
                            [
                                'export async function runPublishReviewCli() {',
                                '  const keepAlive = setInterval(() => undefined, 10000);',
                                `  setTimeout(() => process.kill(process.ppid, '${signal}'), 100);`,
                                '  await new Promise(() => undefined);',
                                '  clearInterval(keepAlive);',
                                '  return 0;',
                                '}',
                            ].join('\n'),
                        ],
                    ]),
                })
            ).rejects.toThrow(`trusted snapshot terminated by ${signal}`);
        }
    );

    it('leaves the reason a failing command gave as the last line of the launch', { timeout: 30_000 }, () => {
        const moduleUrl = (path: string) => pathToFileURL(join(repositoryRoot, path)).href;
        const source = [
            'export async function runPublishReviewCli() {',
            "  throw new Error('review bundle is missing\\nrun review:prepare first');",
            '}',
        ].join('\n');
        const launch = [
            `import { executeTrustedSnapshot } from ${JSON.stringify(moduleUrl('scripts/trusted-github/snapshot-runner.ts'))};`,
            `import { reportLauncherFailure } from ${JSON.stringify(moduleUrl('scripts/trustedGithubWriteBootstrap.ts'))};`,
            `const sources = new Map([['scripts/publishReview.ts', ${JSON.stringify(source)}]]);`,
            'try {',
            "  await executeTrustedSnapshot('review:publish', [], { commit: 'test-snapshot', sources });",
            '} catch (error) {',
            '  reportLauncherFailure(error);',
            '  process.exitCode = 1;',
            '}',
        ].join('\n');

        const result = spawnSync(process.execPath, ['--input-type=module', '--eval', launch], { encoding: 'utf8' });

        const lines = result.stderr.trimEnd().split('\n');
        expect(result.status).toBe(1);
        expect(lines.at(-1)).toBe('review:publish stopped: review bundle is missing');
        expect(lines).toContain('run review:prepare first');
    });
});

/**
 * The launcher compares only its own file with the pinned blob, so any working-tree module it loads
 * before that comparison runs unchecked beside the operator's credentials. Every module it names
 * must therefore be a Node builtin, except the one `yaml` parser it loads lazily for `deliver` after
 * the pin check.
 */
describe('launcher self-containment before the pin check', () => {
    const bootstrapSource = readFileSync(join(repositoryRoot, 'scripts/trustedGithubWriteBootstrap.ts'), 'utf8');

    it('names no module other than a node builtin, its lazy yaml parser, and the verified runtime entry', () => {
        const named = snapshotImportSpecifiers(bootstrapSource).filter((specifier) => !specifier.startsWith('node:'));
        expect(named.sort()).toEqual(['./trusted-github/runtime.ts', 'yaml']);
        expect(bootstrapSource).not.toMatch(/^import .*from ['"]\./m);
        const selfCheck = bootstrapSource.indexOf('protected primary launcher does not match');
        const runtimeLoad = bootstrapSource.indexOf("'./trusted-github/runtime.ts'");
        expect(selfCheck).toBeGreaterThan(-1);
        expect(runtimeLoad).toBeGreaterThan(selfCheck);
    });

    it.each(Object.keys(trustedEnvNames) as (keyof typeof trustedEnvNames)[])(
        'spells %s exactly as the runners read it',
        (name) => {
            expect(bootstrapTrustedEnv[name]).toBe(trustedEnvNames[name]);
        }
    );
});

describe('trusted command closures manifest validation', () => {
    type ManifestCommand = { entry: string; runner: string; files: string[] };
    type ManifestFixture = {
        launcher: { runtimeFiles: string[] };
        groups: Record<string, string[]>;
        commands: Record<string, ManifestCommand> & { deliver: ManifestCommand };
    };
    const manifest = (): ManifestFixture =>
        JSON.parse(readFileSync(join(repositoryRoot, 'scripts/trusted-github/command-closures.json'), 'utf8'));

    it('refuses a missing required runtime file', () => {
        const value = manifest();
        value.launcher.runtimeFiles = value.launcher.runtimeFiles.filter(
            (path) => path !== 'scripts/trusted-github/runtime.ts'
        );
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            'command closures launcher runtimeFiles must include scripts/trusted-github/runtime.ts'
        );
    });

    it('refuses a command that references an unknown group', () => {
        const value = manifest();
        value.commands.deliver.files.push('@missingGroup');
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            'command closures command deliver files references unknown group missingGroup'
        );
    });

    it('refuses an unnormalized script path', () => {
        const value = manifest();
        value.commands.deliver.entry = 'scripts/../scripts/deliverPullRequest.ts';
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            'command closures command deliver entry must be a normalized scripts/ source path'
        );
    });

    it('refuses a runtime file listed more than once', () => {
        const value = manifest();
        value.launcher.runtimeFiles.push(value.launcher.runtimeFiles[0] ?? '');
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            'command closures launcher runtimeFiles lists scripts/trusted-github/command-closures.ts more than once'
        );
    });

    it('refuses a command whose files omit its entry', () => {
        const value = manifest();
        const entry = value.commands.deliver.entry;
        value.commands.deliver.files = value.commands.deliver.files.filter((path) => path !== entry);
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            `command closures command deliver files must list its entry ${entry}`
        );
    });

    it('refuses an unknown command key', () => {
        const value = manifest();
        value.commands.unknown = {
            entry: 'scripts/unknown.ts',
            runner: 'runUnknown',
            files: ['scripts/unknown.ts'],
        };
        expect(() => parseTrustedCommandClosures(value)).toThrow(
            'command closures commands has unexpected key unknown'
        );
    });
});

describe('trusted executable resolution', () => {
    function executable(path: string): void {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '#!/bin/sh\nexit 0\n');
        chmodSync(path, 0o700);
    }

    function withPlantedWorkingDirectory(run: (root: string, absoluteBin: string) => void): void {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-trusted-path-')));
        const originalCwd = process.cwd();
        try {
            const cwd = join(root, 'cwd');
            const absoluteBin = join(root, 'operator-bin');
            for (const name of ['git', 'gh', 'powershell']) {
                executable(join(cwd, name));
                executable(join(cwd, 'rel', name));
                executable(join(absoluteBin, name));
            }
            process.chdir(cwd);
            run(root, absoluteBin);
        } finally {
            process.chdir(originalCwd);
            rmSync(root, { recursive: true, force: true });
        }
    }

    it.each(['git', 'gh'] as const)('resolves %s past empty and relative PATH entries', (name) => {
        withPlantedWorkingDirectory((_root, absoluteBin) => {
            const env = { PATH: ['', 'rel', absoluteBin].join(delimiter) };
            expect(resolveTrustedExecutable(name, env, 'darwin')).toBe(join(absoluteBin, name));
        });
    });

    it.each(['git', 'gh'] as const)('refuses %s when PATH holds only empty and relative entries', (name) => {
        withPlantedWorkingDirectory(() => {
            const env = { PATH: ['', 'rel', '.'].join(delimiter) };
            expect(() => resolveTrustedExecutable(name, env, 'darwin')).toThrow(
                `cannot resolve trusted ${name} executable`
            );
        });
    });

    it('resolves powershell past empty and relative PATH entries, and refuses when none is absolute', () => {
        withPlantedWorkingDirectory((_root, absoluteBin) => {
            const env = { PATH: ['', 'rel', absoluteBin].join(delimiter) };
            expect(resolveTrustedPowerShellExecutable(env, 'linux')).toBe(join(absoluteBin, 'powershell'));
            expect(() => resolveTrustedPowerShellExecutable({ PATH: ['', 'rel'].join(delimiter) }, 'linux')).toThrow(
                'cannot resolve trusted powershell executable'
            );
        });
    });
});

/**
 * Both commands mint the author App's token. Run from the package script directly, each compared only
 * its entry file with origin/main while its imports loaded from whatever checkout launched it, so they
 * route through the launcher, which executes the whole pinned closure.
 */
describe.each([
    { command: 'branch:prune' as const, entry: 'scripts/pruneRemoteBranches.ts', runner: 'runPruneRemoteBranchesCli' },
    { command: 'release:cut' as const, entry: 'scripts/cutRelease.ts', runner: 'runCutReleaseCli' },
])('author-token command $command', ({ command, entry, runner }) => {
    const readSource = (path: string): string | undefined => {
        try {
            return readFileSync(join(repositoryRoot, path), 'utf8');
        } catch {
            return undefined;
        }
    };

    it('routes its package script through the launcher', () => {
        const manifest = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
        expect(manifest.scripts[command]).toBe(`node scripts/trustedGithubWriteBootstrap.ts ${command}`);
        expect(commandEntries[command]).toEqual({ path: entry, runner });
    });

    it('declares exactly the closure its entry imports', () => {
        const declared = trustedDependencyGraphs[command];
        expect(declared.slice(0, 2)).toEqual([BOOTSTRAP_PATH, entry]);
        const expected = new Set([
            ...trustedLocalImportClosure(BOOTSTRAP_PATH, readSource),
            ...trustedLocalImportClosure(entry, readSource),
        ]);
        for (const runtimeFile of trustedLauncherRuntimeFiles) {
            for (const reached of trustedLocalImportClosure(runtimeFile, readSource)) {
                expected.add(reached);
            }
        }
        expect(new Set(declared)).toEqual(expected);
    });

    it('runs from the pinned snapshot alone', { timeout: 30_000 }, async () => {
        const sources = new Map(
            trustedDependencyGraphs[command].map((path) => [path, readSource(path) ?? `missing ${path}`])
        );
        expect(() => assertTrustedSourceGraph(command, sources)).not.toThrow();
        await expect(executeTrustedSnapshot(command, ['--help'], { commit: 'pinned-sha', sources })).resolves.toBe(0);
    });
});

describe('trustedSnapshotEnv', () => {
    const baseSnapshot = {
        commit: 'a'.repeat(40),
        sources: new Map<string, string>(),
        launcher: {
            primaryRoot: '/repo',
            commonDir: '/repo/.git',
            gitPath: '/usr/bin/git',
            ghPath: '/usr/local/bin/gh',
        },
    };

    it('includes dirname(pnpmPath) in PATH when pnpmPath is bound', () => {
        const pnpmDir = join(tmpdir(), 'homebrew-pnpm-bin');
        const env = trustedSnapshotEnv(
            {
                ...baseSnapshot,
                launcher: {
                    ...baseSnapshot.launcher,
                    pnpmPath: join(pnpmDir, 'pnpm'),
                },
            },
            { PATH: '/ignored/dir' }
        );
        const pathEntries = (env.PATH ?? '').split(delimiter);
        expect(pathEntries).toContain(pnpmDir);
        expect(pathEntries).not.toContain('/ignored/dir');
    });

    it('omits pnpm directory cleanly when pnpmPath is not bound', () => {
        const env = trustedSnapshotEnv(baseSnapshot, { PATH: '/ignored/dir' });
        expect(env.PATH).toBe(
            [
                ...new Set([
                    dirname(baseSnapshot.launcher.gitPath),
                    dirname(baseSnapshot.launcher.ghPath),
                    dirname(process.execPath),
                ]),
            ].join(delimiter)
        );
    });
});

describe('resolveTrustedLauncherBinding pnpmPath', () => {
    function makeLauncherFixture(includePnpm: boolean): { root: string; bin: string; pnpmPath?: string } {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-launcher-pnpm-')));
        const bin = join(root, 'bin');
        mkdirSync(bin);
        const realGit = resolveTrustedExecutable('git');
        spawnSync(realGit, ['init', '--quiet'], { cwd: root, encoding: 'utf8' });
        symlinkSync(realGit, join(bin, 'git'));
        for (const name of ['gh', 'ps']) {
            const executable = join(bin, name);
            writeFileSync(executable, '#!/bin/sh\nexit 0\n');
            chmodSync(executable, 0o755);
        }
        if (!includePnpm) {
            return { root, bin };
        }
        const pnpmDir = join(root, 'pnpm-cellar');
        mkdirSync(pnpmDir);
        const pnpmPath = join(pnpmDir, 'pnpm');
        writeFileSync(pnpmPath, '#!/bin/sh\nexit 0\n');
        chmodSync(pnpmPath, 0o755);
        symlinkSync(pnpmPath, join(bin, 'pnpm'));
        return { root, bin, pnpmPath: realpathSync(pnpmPath) };
    }

    it('resolves pnpmPath to realpath when pnpm is executable on PATH', () => {
        const fixture = makeLauncherFixture(true);
        try {
            const binding = resolveTrustedLauncherBinding(fixture.root, { PATH: fixture.bin }, 'deliver', 'darwin');
            expect(binding.pnpmPath).toBe(fixture.pnpmPath);
        } finally {
            rmSync(fixture.root, { recursive: true, force: true });
        }
    });

    it('leaves pnpmPath undefined when pnpm is absent from PATH', () => {
        const fixture = makeLauncherFixture(false);
        try {
            const binding = resolveTrustedLauncherBinding(fixture.root, { PATH: fixture.bin }, 'deliver', 'darwin');
            expect(binding.pnpmPath).toBeUndefined();
        } finally {
            rmSync(fixture.root, { recursive: true, force: true });
        }
    });
});
