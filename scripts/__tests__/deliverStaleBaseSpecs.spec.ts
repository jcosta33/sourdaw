import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    buildGuardedSpecsEnv,
    buildGuardedVitestArgs,
    isProductUnitSpec,
    isRunnableVitestUnitSpec,
    planStaleBaseSpecCheck,
    runGuardedSpecs,
    validateStaleBaseSpecs,
    verifyStaleBaseSpecsInWorktree as verifyWithStorage,
    type VerifyStaleBaseSpecsOptions,
    type StaleBaseSpecRunContext,
    type StaleBaseSpecRunResult,
    type StaleBaseSpecVerification,
} from '../deliverStaleBaseSpecs.ts';
import { parseWorktrees } from '../removeLane.ts';
import { resolveDefaultMaxRssBytes } from '../resourceGuardBudgets.ts';
import { artifactStorageRootFor } from '../resourceGuardDisk.ts';

const HERMETIC_GIT_ENV = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
};

const tempDirs: string[] = [];

afterEach(() => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop();
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    }
});

function makeTempRepo(): string {
    const fixture = mkdtempSync(join(tmpdir(), 'sourdaw-stale-base-spec-test-'));
    tempDirs.push(fixture);
    const root = join(realpathSync(fixture), 'repo');
    mkdirSync(root);
    runGit(root, ['init', '--initial-branch=main', '--quiet']);
    runGit(root, ['config', 'user.name', 'Test Fixture']);
    runGit(root, ['config', 'user.email', 'fixture@sourdaw.invalid']);
    return root;
}

function verifyStaleBaseSpecsInWorktree(options: VerifyStaleBaseSpecsOptions) {
    const home = dirname(options.primaryRoot);
    return verifyWithStorage({
        ...options,
        storageFilesystem: {
            home: () => home,
            realpath: realpathSync,
            device: (path) => statSync(path, { bigint: true }).dev,
            entry: (path) => {
                const metadata = lstatSync(path, { bigint: true, throwIfNoEntry: false });
                return metadata === undefined ? undefined : { device: metadata.dev, directory: metadata.isDirectory() };
            },
        },
    });
}

function runGit(cwd: string, args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        env: HERMETIC_GIT_ENV,
        encoding: 'utf8',
    }).trim();
}

function writeRepoFile(root: string, relativePath: string, content: string): void {
    const fullPath = join(root, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, 'utf8');
}

function commitAll(root: string, message: string): string {
    runGit(root, ['add', '-A']);
    runGit(root, ['commit', '--no-gpg-sign', '--quiet', '-m', message]);
    return runGit(root, ['rev-parse', 'HEAD']);
}

function evaluateMergedSpecsWithNode(context: StaleBaseSpecRunContext): StaleBaseSpecRunResult {
    for (const spec of context.specs) {
        const specPath = join(context.worktreeDir, spec);
        const result = spawnSync(process.execPath, [specPath], {
            cwd: context.worktreeDir,
            encoding: 'utf8',
            shell: false,
        });
        if (result.error !== undefined) {
            return { status: 'specs-failed', detail: result.error.message };
        }
        if (result.status !== 0) {
            const detail = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n');
            return { status: 'specs-failed', detail };
        }
    }
    return { status: 'passed' };
}

function snapshotRepoState(root: string): { head: string; status: string; worktrees: string } {
    return {
        head: runGit(root, ['rev-parse', 'HEAD']),
        status: runGit(root, ['status', '--porcelain']),
        worktrees: runGit(root, ['worktree', 'list', '--porcelain']),
    };
}

describe('buildGuardedVitestArgs', () => {
    it('omits -- after run so resourceGuard applies the focused 3072 MiB single-spec budget', () => {
        const argv = buildGuardedVitestArgs('/repo/scripts/resourceGuard.ts', ['src/modules/Audio/foo.spec.ts']);
        expect(argv).toEqual([
            '/repo/scripts/resourceGuard.ts',
            '--profile',
            'focused',
            '--',
            'pnpm',
            'exec',
            'vitest',
            'run',
            'src/modules/Audio/foo.spec.ts',
        ]);

        const separatorIndex = argv.indexOf('--');
        const command = argv[separatorIndex + 1] ?? '';
        const args = argv.slice(separatorIndex + 2);
        expect(resolveDefaultMaxRssBytes({ profile: 'focused', command, args })).toBe(3072 * 1024 ** 2);
    });

    it('prefixes leading-dash spec paths with ./ without inserting -- after run', () => {
        const argv = buildGuardedVitestArgs('/repo/scripts/resourceGuard.ts', ['-edge.spec.ts']);
        expect(argv.slice(-2)).toEqual(['run', './-edge.spec.ts']);
        const runIndex = argv.indexOf('run');
        expect(argv.slice(runIndex + 1)).not.toContain('--');
    });
});

describe('buildGuardedSpecsEnv', () => {
    it('preserves pinned PATH precedence, deduplicates entries, and appends missing POSIX system dirs', () => {
        const parentEnv: NodeJS.ProcessEnv = {
            PATH: ['/opt/homebrew/bin', '/bin', '/opt/homebrew/bin', '', '/usr/local/bin'].join(delimiter),
            CUSTOM_FLAG: '1',
        };
        const env = buildGuardedSpecsEnv(parentEnv, 'darwin');

        expect(env.CUSTOM_FLAG).toBe('1');
        expect(env.PATH).toBe(
            ['/opt/homebrew/bin', '/bin', '/usr/local/bin', '/usr/bin', '/usr/sbin', '/sbin'].join(delimiter)
        );
        expect(parentEnv.PATH).toBe(
            ['/opt/homebrew/bin', '/bin', '/opt/homebrew/bin', '', '/usr/local/bin'].join(delimiter)
        );
    });

    it('populates POSIX system dirs when PATH is empty or undefined', () => {
        const expected = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter);

        expect(buildGuardedSpecsEnv({ PATH: '' }, 'linux').PATH).toBe(expected);
        expect(buildGuardedSpecsEnv({}, 'darwin').PATH).toBe(expected);
    });

    it('returns parentEnv unchanged on win32', () => {
        const parentEnv: NodeJS.ProcessEnv = { PATH: 'C:\\Windows\\System32' };
        expect(buildGuardedSpecsEnv(parentEnv, 'win32')).toBe(parentEnv);
    });
});

describe('isRunnableVitestUnitSpec', () => {
    it.each([
        'src/modules/Audio/foo.spec.ts',
        'src/components/Button.spec.tsx',
        'scripts/__tests__/deliverStaleBaseSpecs.spec.ts',
        'electron/main.test.ts',
        'src/utils/bar.test.mjs',
        'src/utils/baz.spec.cts',
        'src/utils/qux.spec.js',
        'src/utils/quux.test.jsx',
        'src/app/smoke.e2e.test.tsx',
    ])('accepts runnable unit spec %s', (repoPath) => {
        expect(isRunnableVitestUnitSpec(repoPath)).toBe(true);
    });

    it.each([
        'tests/e2e/playback.spec.ts',
        'src/app/smoke.e2e.spec.ts',
        'server/room.spec.ts',
        'dist/assets/foo.spec.js',
        'electron/out/main.spec.js',
        '.agents/worktrees/lane/src/foo.spec.ts',
        '.agents/review-worktrees/r1/src/foo.spec.ts',
        'node_modules/pkg/index.spec.js',
        'src/node_modules/pkg/index.spec.js',
        '.git/hooks/foo.spec.ts',
        'src/.git/hooks/foo.spec.ts',
        'src/modules/Audio/foo.ts',
        'README.md',
        '',
    ])('rejects excluded or non-spec path %s', (repoPath) => {
        expect(isRunnableVitestUnitSpec(repoPath)).toBe(false);
    });
});

describe('isProductUnitSpec', () => {
    it.each([
        'src/modules/Audio/foo.spec.ts',
        'src/components/Button.spec.tsx',
        'electron/main.test.ts',
        'src/utils/bar.test.mjs',
        'src/app/smoke.e2e.test.tsx',
    ])('accepts changed product unit spec %s', (repoPath) => {
        expect(isProductUnitSpec(repoPath)).toBe(true);
    });

    it.each([
        'scripts/__tests__/deliverStaleBaseSpecs.spec.ts',
        'scripts/runCheck.spec.ts',
        'scripts/oxlintCraft/__tests__/craftBaseline.spec.ts',
        'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts',
        'tests/e2e/playback.spec.ts',
        'server/room.spec.ts',
        'tools/helper.spec.ts',
        'root.spec.ts',
        'src/feature.ts',
        'src/modules/Audio/foo.ts',
    ])('rejects script-tooling, CI-run, excluded or non-spec path %s', (repoPath) => {
        expect(isProductUnitSpec(repoPath)).toBe(false);
    });
});

describe('planStaleBaseSpecCheck', () => {
    it('returns current-base without diffing when merge-base equals main', () => {
        const mainOid = 'a'.repeat(40);
        const headOid = 'b'.repeat(40);
        const calls: string[][] = [];
        const plan = planStaleBaseSpecCheck(
            (args) => {
                calls.push(args);
                if (args[0] === 'rev-parse') {
                    return `${mainOid}\n`;
                }
                if (args[0] === 'merge-base') {
                    return `${mainOid}\n`;
                }
                throw new Error(`unexpected git call: ${args.join(' ')}`);
            },
            'refs/remotes/origin/main',
            headOid
        );

        expect(plan).toEqual({
            status: 'current-base',
            mainOid,
            mergeBase: mainOid,
            specs: [],
        });
        expect(calls).toHaveLength(2);
    });

    it('filters, deduplicates, and sorts changed product unit spec paths', () => {
        const mainOid = 'a'.repeat(40);
        const mergeBase = 'c'.repeat(40);
        const headOid = 'b'.repeat(40);
        const plan = planStaleBaseSpecCheck(
            (args) => {
                if (args[0] === 'rev-parse') {
                    return `${mainOid}\n`;
                }
                if (args[0] === 'merge-base') {
                    return `${mergeBase}\n`;
                }
                return [
                    'src/modules/Audio/__tests__/play.spec.ts',
                    'src/modules/Audio/useCases/play.ts',
                    'scripts/runCheck.ts',
                    'scripts/tool.mjs',
                    'scripts/__tests__/tooling.spec.ts',
                    'tools/helper.spec.ts',
                    'root.spec.ts',
                    'tests/e2e/fixtures/hmrDisconnect/App.js',
                    'src/z.spec.ts',
                    'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts',
                    'electron/__tests__/bridge.spec.ts',
                    'tests/e2e/ignore.spec.ts',
                    'src/a.test.tsx',
                    'src/z.spec.ts',
                    'server/ignore.spec.ts',
                    'src/plain.ts',
                    '',
                ].join('\0');
            },
            'refs/remotes/origin/main',
            headOid
        );

        expect(plan).toEqual({
            status: 'run',
            mainOid,
            mergeBase,
            specs: [
                'electron/__tests__/bridge.spec.ts',
                'src/a.test.tsx',
                'src/modules/Audio/__tests__/play.spec.ts',
                'src/z.spec.ts',
            ],
        });
    });
});

describe('runGuardedSpecs', () => {
    const pinnedGuardScript = join(import.meta.dirname, '../resourceGuard.ts');
    const context: StaleBaseSpecRunContext = {
        worktreeDir: '/tmp/detached-worktree',
        primaryRoot: '/other/primary-root',
        specs: ['src/modules/Audio/foo.spec.ts'],
    };

    it('runs offline install then vitest using the pinned snapshot resourceGuard.ts', () => {
        const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
        const result = runGuardedSpecs(context, (command, args, options) => {
            calls.push({ command, args, cwd: options.cwd });
            return { status: 0, stdout: '', stderr: '' };
        });

        expect(result).toEqual({ status: 'passed' });
        expect(calls).toEqual([
            {
                command: process.execPath,
                args: [
                    pinnedGuardScript,
                    '--profile',
                    'focused',
                    '--',
                    'pnpm',
                    'install',
                    '--offline',
                    '--frozen-lockfile',
                ],
                cwd: context.worktreeDir,
            },
            {
                command: process.execPath,
                args: buildGuardedVitestArgs(pinnedGuardScript, context.specs),
                cwd: context.worktreeDir,
            },
        ]);
    });

    it('returns install-failed without spawning vitest on non-zero install exit', () => {
        let count = 0;
        const result = runGuardedSpecs(context, () => {
            count += 1;
            return { status: 1, stdout: '', stderr: 'ERR_PNPM_OFFLINE_FAILURE' };
        });

        expect(count).toBe(1);
        expect(result).toEqual({ status: 'install-failed', detail: 'ERR_PNPM_OFFLINE_FAILURE' });
    });

    it('returns install-failed without spawning vitest on install spawn error', () => {
        let count = 0;
        const result = runGuardedSpecs(context, () => {
            count += 1;
            return { error: new Error('spawn ENOENT'), status: null, stdout: '', stderr: '' };
        });

        expect(count).toBe(1);
        expect(result).toEqual({ status: 'install-failed', detail: 'spawn ENOENT' });
    });

    it('returns specs-failed on non-zero vitest exit', () => {
        let count = 0;
        const result = runGuardedSpecs(context, () => {
            count += 1;
            if (count === 1) {
                return { status: 0, stdout: '', stderr: '' };
            }
            return { status: 1, stdout: 'FAIL src/modules/Audio/foo.spec.ts', stderr: '' };
        });

        expect(count).toBe(2);
        expect(result).toEqual({ status: 'specs-failed', detail: 'FAIL src/modules/Audio/foo.spec.ts' });
    });

    it('returns specs-failed on vitest spawn error', () => {
        let count = 0;
        const result = runGuardedSpecs(context, () => {
            count += 1;
            if (count === 1) {
                return { status: 0, stdout: '', stderr: '' };
            }
            return { error: new Error('vitest ENOENT'), status: null, stdout: '', stderr: '' };
        });

        expect(count).toBe(2);
        expect(result).toEqual({ status: 'specs-failed', detail: 'vitest ENOENT' });
    });

    it('passes POSIX system PATH dirs to the vitest spawn while preserving pinned precedence', () => {
        const originalPath = process.env.PATH;
        const pinnedPath = ['/opt/homebrew/bin', '/bin', '/opt/homebrew/bin'].join(delimiter);
        const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];

        try {
            process.env.PATH = pinnedPath;
            const result = runGuardedSpecs(context, (_command, _args, options) => {
                capturedEnvs.push(options.env);
                return { status: 0, stdout: '', stderr: '' };
            });

            expect(result).toEqual({ status: 'passed' });
            expect(capturedEnvs).toHaveLength(2);
            expect(capturedEnvs[0]).toBeUndefined();
            const posixExpectedPath = ['/opt/homebrew/bin', '/bin', '/usr/bin', '/usr/sbin', '/sbin'].join(delimiter);
            const expectedPath = process.platform === 'win32' ? pinnedPath : posixExpectedPath;
            expect(capturedEnvs[1]?.PATH).toBe(expectedPath);
        } finally {
            if (originalPath === undefined) {
                delete process.env.PATH;
            } else {
                process.env.PATH = originalPath;
            }
        }
    });
});

describe('verifyStaleBaseSpecsInWorktree', () => {
    it('allocates no scratch when the base is current', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'base.txt', 'base');
        const headOid = commitAll(root, 'base');
        const result = verifyStaleBaseSpecsInWorktree({ primaryRoot: root, mainRef: headOid, headRefOid: headOid });
        expect(result.status).toBe('skipped-current-base');
        expect(existsSync(join(dirname(root), '.agents'))).toBe(false);
    });

    it('selects the primary mount when home is on another device', () => {
        const root = makeTempRepo();
        const mount = dirname(root);
        const home = join(mount, 'other-home');
        mkdirSync(home);
        const device = (path: string) => (path === home || path === dirname(mount) ? 2n : 1n);
        const storage = artifactStorageRootFor(root, 'stale-base-checks', {
            home: () => home,
            realpath: realpathSync,
            device,
            entry: (path) => {
                const metadata = lstatSync(path, { bigint: true, throwIfNoEntry: false });
                return metadata === undefined ? undefined : { device: device(path), directory: metadata.isDirectory() };
            },
        });
        expect(storage).toBe(join(mount, '.agents', 'artifacts', 'sourdaw', 'stale-base-checks'));
    });

    it('places a detached check on the primary volume and removes only its own scratch', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'base.txt', 'base');
        commitAll(root, 'base');
        runGit(root, ['checkout', '-b', 'feature', '--quiet']);
        writeRepoFile(root, 'src/owned.spec.mjs', 'export {};\n');
        const headOid = commitAll(root, 'spec');
        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'main.txt', 'main');
        const mainOid = commitAll(root, 'main');
        const storage = join(dirname(root), '.agents', 'artifacts', 'sourdaw', 'stale-base-checks');
        mkdirSync(join(storage, 'sibling'), { recursive: true });
        const before = snapshotRepoState(root);
        let scratch = '';
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: mainOid,
            headRefOid: headOid,
            runChecks: ({ worktreeDir, specs }) => {
                scratch = dirname(worktreeDir);
                expect(dirname(scratch)).toBe(storage);
                expect(statSync(worktreeDir).dev).toBe(statSync(root).dev);
                expect(specs).toEqual(['src/owned.spec.mjs']);
                expect(
                    parseWorktrees(runGit(root, ['worktree', 'list', '--porcelain', '-z'])).some(
                        (entry) => realpathSync(entry.path) === realpathSync(worktreeDir)
                    )
                ).toBe(true);
                expect(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: worktreeDir }).status).toBe(1);
                return { status: 'passed' };
            },
        });
        expect(result.status).toBe('passed');
        expect(existsSync(scratch)).toBe(false);
        expect(existsSync(join(storage, 'sibling'))).toBe(true);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('retains a locked scratch registration and its directory', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'base.txt', 'base');
        commitAll(root, 'base');
        runGit(root, ['checkout', '-b', 'feature', '--quiet']);
        writeRepoFile(root, 'src/owned.spec.mjs', 'export {};\n');
        const headOid = commitAll(root, 'spec');
        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'main.txt', 'main');
        const mainOid = commitAll(root, 'main');
        const before = snapshotRepoState(root);
        let worktreeDir = '';
        try {
            const result = verifyStaleBaseSpecsInWorktree({
                primaryRoot: root,
                mainRef: mainOid,
                headRefOid: headOid,
                runChecks: (context) => {
                    worktreeDir = context.worktreeDir;
                    runGit(root, ['worktree', 'lock', worktreeDir]);
                    return { status: 'passed' };
                },
            });
            expect(result.status).toBe('passed');
            expect(existsSync(worktreeDir)).toBe(true);
            expect(existsSync(dirname(worktreeDir))).toBe(true);
            expect(
                parseWorktrees(runGit(root, ['worktree', 'list', '--porcelain', '-z'])).some(
                    (entry) => realpathSync(entry.path) === realpathSync(worktreeDir)
                )
            ).toBe(true);
            expect(runGit(root, ['rev-parse', 'HEAD'])).toBe(before.head);
            expect(runGit(root, ['status', '--porcelain'])).toBe(before.status);
        } finally {
            if (worktreeDir !== '' && existsSync(worktreeDir)) {
                runGit(root, ['worktree', 'unlock', worktreeDir]);
                runGit(root, ['worktree', 'remove', '--force', worktreeDir]);
            }
        }
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('rejects a symlink at the scratch root', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'base.txt', 'base');
        commitAll(root, 'base');
        runGit(root, ['checkout', '-b', 'feature', '--quiet']);
        writeRepoFile(root, 'src/owned.spec.mjs', 'export {};\n');
        const headOid = commitAll(root, 'spec');
        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'main.txt', 'main');
        const mainOid = commitAll(root, 'main');
        const workspace = join(dirname(root), '.agents', 'artifacts', 'sourdaw');
        mkdirSync(workspace, { recursive: true });
        symlinkSync(dirname(root), join(workspace, 'stale-base-checks'), 'junction');
        const before = snapshotRepoState(root);
        expect(() =>
            verifyStaleBaseSpecsInWorktree({ primaryRoot: root, mainRef: mainOid, headRefOid: headOid })
        ).toThrow('real directory');
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('fails when main changes a contract after PR base and the new spec fails on the merged tree', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/contract.mjs', 'export function greet(name) { return `hi ${name}`; }\n');
        const baseOid = commitAll(root, 'chore: initial contract');

        // PR branch based on old contract adds a new spec that passes on old base.
        runGit(root, ['checkout', '-b', 'pr/new-spec', '--quiet']);
        writeRepoFile(
            root,
            'src/newContract.spec.mjs',
            [
                "import assert from 'node:assert/strict';",
                "import { greet } from './contract.mjs';",
                "assert.equal(greet('world'), 'hi world');",
                '',
            ].join('\n')
        );
        const headOid = commitAll(root, 'test: assert old greet contract');

        // Main advances with a breaking contract change.
        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'src/contract.mjs', 'export function greet(name) { return `hello ${name}!`; }\n');
        const mainOid = commitAll(root, 'feat: change greet format');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let observedWorktreeDir = '';
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: (context) => {
                observedWorktreeDir = context.worktreeDir;
                expect(readFileSync(join(context.worktreeDir, 'src/contract.mjs'), 'utf8')).toContain('hello ${name}!');
                return evaluateMergedSpecsWithNode(context);
            },
        });

        expect(result).toMatchObject({
            status: 'specs-failed',
            mainOid,
            mergeBase: baseOid,
            specs: ['src/newContract.spec.mjs'],
            detail: expect.stringContaining('AssertionError'),
        });
        expect(observedWorktreeDir).not.toBe('');
        expect(existsSync(observedWorktreeDir)).toBe(false);
        expect(existsSync(dirname(observedWorktreeDir))).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('fails when main changes a contract and a modified existing spec breaks on the merged tree', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/contract.mjs', 'export function count() { return 1; }\n');
        writeRepoFile(
            root,
            'src/contract.spec.mjs',
            [
                "import assert from 'node:assert/strict';",
                "import { count } from './contract.mjs';",
                'assert.equal(count(), 1);',
                '',
            ].join('\n')
        );
        commitAll(root, 'chore: base contract and spec');

        runGit(root, ['checkout', '-b', 'pr/edit-spec', '--quiet']);
        writeRepoFile(
            root,
            'src/contract.spec.mjs',
            [
                "import assert from 'node:assert/strict';",
                "import { count } from './contract.mjs';",
                'assert.equal(count(), 1);',
                'assert.equal(typeof count(), "number");',
                '',
            ].join('\n')
        );
        const headOid = commitAll(root, 'test: expand contract assertion');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'src/contract.mjs', 'export function count() { return 2; }\n');
        const mainOid = commitAll(root, 'feat: bump count to 2');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let observedWorktreeDir = '';
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: (context) => {
                observedWorktreeDir = context.worktreeDir;
                expect(readFileSync(join(context.worktreeDir, 'src/contract.spec.mjs'), 'utf8')).toContain(
                    'typeof count()'
                );
                return evaluateMergedSpecsWithNode(context);
            },
        });

        expect(result.status).toBe('specs-failed');
        expect(result.specs).toEqual(['src/contract.spec.mjs']);
        expect(existsSync(observedWorktreeDir)).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('returns merge-conflict without running specs and cleans up the temporary worktree', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/shared.mjs', 'export const value = "base";\n');
        commitAll(root, 'chore: base');

        runGit(root, ['checkout', '-b', 'pr/conflict', '--quiet']);
        writeRepoFile(root, 'src/shared.mjs', 'export const value = "pr";\n');
        writeRepoFile(root, 'src/shared.spec.mjs', 'export {};\n');
        const headOid = commitAll(root, 'feat: pr change');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'src/shared.mjs', 'export const value = "main";\n');
        const mainOid = commitAll(root, 'feat: main change');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let ranSpecs = false;
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: () => {
                ranSpecs = true;
                return { status: 'passed' };
            },
        });

        expect(result).toMatchObject({
            status: 'merge-conflict',
            detail: expect.stringContaining('CONFLICT'),
        });
        expect(ranSpecs).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('passes when a new spec remains compatible with moved main and cleans up the worktree', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/math.mjs', 'export function add(a, b) { return a + b; }\n');
        commitAll(root, 'chore: base');

        runGit(root, ['checkout', '-b', 'pr/compatible', '--quiet']);
        writeRepoFile(
            root,
            'src/math.spec.mjs',
            [
                "import assert from 'node:assert/strict';",
                "import { add } from './math.mjs';",
                'assert.equal(add(2, 3), 5);',
                '',
            ].join('\n')
        );
        const headOid = commitAll(root, 'test: add test');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'other.txt', 'unrelated update\n');
        const mainOid = commitAll(root, 'chore: unrelated main commit');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let observedWorktreeDir = '';
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: (context) => {
                observedWorktreeDir = context.worktreeDir;
                return evaluateMergedSpecsWithNode(context);
            },
        });

        expect(result).toEqual({
            status: 'passed',
            mainOid,
            mergeBase: expect.any(String),
            specs: ['src/math.spec.mjs'],
        });
        expect(existsSync(observedWorktreeDir)).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('skips without running specs when origin/main has not moved past the PR base', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'base.txt', 'base\n');
        const baseOid = commitAll(root, 'chore: base');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', baseOid]);

        runGit(root, ['checkout', '-b', 'pr/current', '--quiet']);
        writeRepoFile(root, 'src/a.spec.ts', 'export {};\n');
        const headOid = commitAll(root, 'test: spec on current base');
        runGit(root, ['checkout', 'main', '--quiet']);

        const before = snapshotRepoState(root);
        let ranSpecs = false;
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: () => {
                ranSpecs = true;
                return { status: 'passed' };
            },
        });

        expect(result).toEqual({
            status: 'skipped-current-base',
            mainOid: baseOid,
            mergeBase: baseOid,
            specs: [],
        });
        expect(ranSpecs).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('skips without allocating scratch when a stale PR changes no product unit spec', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/deleted.spec.ts', 'export {};\n');
        commitAll(root, 'chore: base');

        runGit(root, ['checkout', '-b', 'pr/non-runnable', '--quiet']);
        writeRepoFile(root, 'tests/e2e/flow.spec.ts', 'export {};\n');
        writeRepoFile(root, 'server/api.spec.ts', 'export {};\n');
        writeRepoFile(root, 'scripts/__tests__/tooling.spec.ts', 'export {};\n');
        writeRepoFile(
            root,
            'src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts',
            'export {};\n'
        );
        writeRepoFile(root, 'src/feature.ts', 'export const x = 1;\n');
        rmSync(join(root, 'src/deleted.spec.ts'));
        const headOid = commitAll(root, 'chore: non-unit changes');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'main.txt', 'advanced\n');
        const mainOid = commitAll(root, 'chore: advance main');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let ranChecks = false;
        const result = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            runChecks: () => {
                ranChecks = true;
                return { status: 'passed' };
            },
        });

        expect(result).toEqual({
            status: 'skipped-no-product-specs',
            mainOid,
            mergeBase: expect.any(String),
            specs: [],
        });
        expect(ranChecks).toBe(false);
        expect(existsSync(join(dirname(root), '.agents'))).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });

    it('skips cached (mainOid, headRefOid) pairs and re-runs when mainOid advances', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/lib.mjs', 'export const ok = true;\n');
        commitAll(root, 'chore: base');

        runGit(root, ['checkout', '-b', 'pr/cached', '--quiet']);
        writeRepoFile(
            root,
            'src/lib.spec.mjs',
            [
                "import assert from 'node:assert/strict';",
                "import { ok } from './lib.mjs';",
                'assert.equal(ok, true);',
                '',
            ].join('\n')
        );
        const headOid = commitAll(root, 'test: ok spec');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'tick1.txt', '1\n');
        const firstMainOid = commitAll(root, 'chore: main 1');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', firstMainOid]);

        const verified = new Set<string>();
        let runs = 0;
        const runChecks = (context: StaleBaseSpecRunContext) => {
            runs += 1;
            return evaluateMergedSpecsWithNode(context);
        };

        const first = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            alreadyVerified: verified,
            runChecks,
        });
        expect(first.status).toBe('passed');
        verified.add(`${firstMainOid}:${headOid}`);

        const second = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            alreadyVerified: verified,
            runChecks,
        });
        expect(second.status).toBe('skipped-already-verified');
        expect(runs).toBe(1);

        writeRepoFile(root, 'tick2.txt', '2\n');
        const secondMainOid = commitAll(root, 'chore: main 2');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', secondMainOid]);

        const third = verifyStaleBaseSpecsInWorktree({
            primaryRoot: root,
            mainRef: 'refs/remotes/origin/main',
            headRefOid: headOid,
            alreadyVerified: verified,
            runChecks,
        });
        expect(third.status).toBe('passed');
        expect(third.mainOid).toBe(secondMainOid);
        expect(runs).toBe(2);
    });

    it('removes the temporary worktree and directory even when runChecks throws', () => {
        const root = makeTempRepo();
        writeRepoFile(root, 'src/lib.mjs', 'export const ok = true;\n');
        commitAll(root, 'chore: base');

        runGit(root, ['checkout', '-b', 'pr/throw', '--quiet']);
        writeRepoFile(root, 'src/lib.spec.mjs', 'export {};\n');
        const headOid = commitAll(root, 'test: spec');

        runGit(root, ['checkout', 'main', '--quiet']);
        writeRepoFile(root, 'main.txt', 'moved\n');
        const mainOid = commitAll(root, 'chore: advance main');
        runGit(root, ['update-ref', 'refs/remotes/origin/main', mainOid]);

        const before = snapshotRepoState(root);
        let observedWorktreeDir = '';
        expect(() =>
            verifyStaleBaseSpecsInWorktree({
                primaryRoot: root,
                mainRef: 'refs/remotes/origin/main',
                headRefOid: headOid,
                runChecks: (context) => {
                    observedWorktreeDir = context.worktreeDir;
                    throw new Error('runner crashed');
                },
            })
        ).toThrow('runner crashed');

        expect(observedWorktreeDir).not.toBe('');
        expect(existsSync(observedWorktreeDir)).toBe(false);
        expect(existsSync(dirname(observedWorktreeDir))).toBe(false);
        expect(snapshotRepoState(root)).toEqual(before);
    });
});

describe('validateStaleBaseSpecs', () => {
    it('records verified pairs on pass and logs a concise summary', () => {
        const logs: string[] = [];
        const verified = new Set<string>();
        const mainOid = 'a'.repeat(40);
        const headOid = 'b'.repeat(40);

        validateStaleBaseSpecs(
            { number: 6182, headRefOid: headOid },
            {
                verifyStaleBaseSpecs: () => ({
                    status: 'passed',
                    mainOid,
                    mergeBase: 'c'.repeat(40),
                    specs: ['src/a.spec.ts', 'src/b.spec.ts'],
                }),
                log: (message) => logs.push(message),
            },
            verified
        );

        expect(verified.has(`${mainOid}:${headOid}`)).toBe(true);
        expect(logs).toEqual([
            `stale-base product unit spec guard passed (2 changed product spec(s) against origin/main ${mainOid.slice(0, 10)})`,
        ]);
    });

    it('skips without logging or recording when no product unit spec changed', () => {
        const logs: string[] = [];
        const verified = new Set<string>();

        validateStaleBaseSpecs(
            { number: 6182, headRefOid: 'b'.repeat(40) },
            {
                verifyStaleBaseSpecs: () => ({
                    status: 'skipped-no-product-specs',
                    mainOid: 'a'.repeat(40),
                    mergeBase: 'c'.repeat(40),
                    specs: [],
                }),
                log: (message) => logs.push(message),
            },
            verified
        );

        expect(logs).toEqual([]);
        expect(verified.size).toBe(0);
    });

    it('bounds listed specs in failure messages and names the repair step', () => {
        const specs = Array.from({ length: 12 }, (_, index) => `src/spec${index}.spec.ts`);
        const verification: StaleBaseSpecVerification = {
            status: 'specs-failed',
            mainOid: 'a'.repeat(40),
            mergeBase: 'c'.repeat(40),
            specs,
            detail: 'boom',
        };

        expect(() =>
            validateStaleBaseSpecs(
                { number: 6182, headRefOid: 'b'.repeat(40) },
                {
                    verifyStaleBaseSpecs: () => verification,
                    log: () => undefined,
                }
            )
        ).toThrow(/\(\+2 more\).*Merge current origin\/main into the lane/s);
    });

    it('reports install-failed with actionable detail', () => {
        const verification: StaleBaseSpecVerification = {
            status: 'install-failed',
            mainOid: 'a'.repeat(40),
            mergeBase: 'c'.repeat(40),
            specs: ['src/a.spec.ts'],
            detail: 'ERR_PNPM_OFFLINE_FAILURE',
        };

        expect(() =>
            validateStaleBaseSpecs(
                { number: 6182, headRefOid: 'b'.repeat(40) },
                {
                    verifyStaleBaseSpecs: () => verification,
                    log: () => undefined,
                }
            )
        ).toThrow(
            /failed offline dependency install on merged origin\/main.*ERR_PNPM_OFFLINE_FAILURE.*Merge current origin\/main into the lane/s
        );
    });

    it('reports a merge conflict with actionable detail', () => {
        const verification: StaleBaseSpecVerification = {
            status: 'merge-conflict',
            mainOid: 'a'.repeat(40),
            mergeBase: 'c'.repeat(40),
            specs: ['src/a.spec.ts'],
            detail: 'CONFLICT (content): Merge conflict in src/a.ts',
        };

        expect(() =>
            validateStaleBaseSpecs(
                { number: 6182, headRefOid: 'b'.repeat(40) },
                {
                    verifyStaleBaseSpecs: () => verification,
                    log: () => undefined,
                }
            )
        ).toThrow(
            /conflicted while merging onto current origin\/main.*CONFLICT.*Merge current origin\/main into the lane/s
        );
    });
});
