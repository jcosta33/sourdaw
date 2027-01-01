import { execFileSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    assertTrustedImportClosure,
    githubAuthorizationGitEnv,
    originMainBlob,
    spawnCapture,
} from '../githubAppIdentity.ts';
import { type GitRunner, withIsolatedGitTransport, withIsolatedReadGitTransport } from '../isolatedGitTransport.ts';
import { parseWorktrees } from '../lane-removal/targets.ts';
import { nativeGitWorktreePath } from '../pr-contract/shared.ts';
import { parsePublishWorktrees } from '../publish-lane/lane-selection.ts';
import { shellPort as relandShellPort } from '../relandDependabotPort.ts';
import { snapshotImportSpecifiers } from '../trusted-github/import-scan.ts';

const SENTINEL = ['ghs', 'sentinel', 'token'].join('_');

function withRepository(body: (root: string, head: string, git: (args: string[]) => string) => void): void {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-delivery-paths-')));
    const env = {
        ...githubAuthorizationGitEnv(),
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 'Fixture',
        GIT_AUTHOR_EMAIL: 'fixture@example.test',
        GIT_COMMITTER_NAME: 'Fixture',
        GIT_COMMITTER_EMAIL: 'fixture@example.test',
    };
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
    try {
        git(['init', '-q', '-b', 'main']);
        mkdirSync(join(root, 'scripts'));
        writeFileSync(join(root, 'scripts', 'entry.ts'), "import './b.ts';\n");
        writeFileSync(join(root, 'scripts', 'b.ts'), 'export const b = 1;\n');
        git(['add', 'scripts']);
        git(['commit', '-q', '-m', 'chore: fixture']);
        git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
        body(root, git(['rev-parse', 'HEAD']), git);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('delivery Git paths', () => {
    it('reads native paths as tree paths and refuses missing, changed and outside files', () => {
        withRepository((root) => {
            const path = join('scripts', 'b.ts');
            expect(originMainBlob(path, root)).toBe('export const b = 1;\n');
            expect(originMainBlob(join('scripts', 'missing.ts'), root)).toBeUndefined();
            expect(originMainBlob('./scripts/b.ts', root)).toBeUndefined();
            expect(originMainBlob(join('..', 'scripts', 'b.ts'), root)).toBeUndefined();
            expect(originMainBlob(join(root, 'scripts', 'b.ts'), root)).toBeUndefined();
            const entry = join(root, 'scripts', 'entry.ts');
            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).not.toThrow();
            writeFileSync(join(root, 'scripts', 'b.ts'), 'export const b = 2;\n');
            expect(() => assertTrustedImportClosure(entry, root, snapshotImportSpecifiers)).toThrow(
                /does not match origin\/main/
            );
        });
    });

    it.skipIf(process.platform === 'win32')('preserves a literal POSIX backslash in a Git filename', () => {
        withRepository((root, _head, git) => {
            const name = 'literal\\name.ts';
            writeFileSync(join(root, name), 'literal\n');
            git(['--literal-pathspecs', 'add', '--', name]);
            git(['commit', '-q', '-m', 'chore: literal path']);
            git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
            expect(originMainBlob(name, root)).toBe('literal\n');
            expect(originMainBlob('literal/name.ts', root)).toBeUndefined();
            expect(nativeGitWorktreePath(name)).toBe(name);
        });
    });

    it('reads the canonical native path from real Git worktree output', () => {
        withRepository((root, _head, git) => {
            const output = git(['worktree', 'list', '--porcelain', '-z']);
            expect(parseWorktrees(output)[0]?.path).toBe(realpathSync(root));
            expect(parsePublishWorktrees(output)[0]?.path).toBe(realpathSync(root));
        });
    });

    it('converts only worktree path fields while retaining lock and branch state', () => {
        const raw = 'C:/Users/example/../lane';
        const expected = process.platform === 'win32' ? 'C:\\Users\\example\\..\\lane' : raw;
        const record = `worktree ${raw}\0HEAD abc\0branch refs/heads/feat/work\0locked shared\0\0`;
        expect(parseWorktrees(record)[0]).toMatchObject({
            path: expected,
            head: 'abc',
            branch: 'feat/work',
            locked: true,
            lockReason: 'shared',
        });
        expect(parsePublishWorktrees(record)[0]).toMatchObject({
            path: expected,
            branch: 'feat/work',
            locked: true,
            lockReason: 'shared',
        });
        expect(() => parseWorktrees('HEAD abc\0\0')).toThrow(/malformed worktree state/);
        expect(() => parsePublishWorktrees('HEAD abc\0\0')).toThrow(/malformed worktree state/);
    });
});

describe('isolated object directory links', () => {
    it.each([
        { authenticated: false, fail: false },
        { authenticated: false, fail: true },
        { authenticated: true, fail: false },
        { authenticated: true, fail: true },
    ])('preserves the object store after transport cleanup $authenticated/$fail', ({ authenticated, fail }) => {
        withRepository((root, head) => {
            const objects = join(root, '.git', 'objects');
            const sentinel = join(objects, 'sentinel');
            writeFileSync(sentinel, 'preserve');
            const runner: GitRunner = {
                capture: (args) => spawnCapture('git', args, { cwd: root, env: githubAuthorizationGitEnv() }),
                run: (args) => {
                    spawnCapture('git', args, { cwd: root, env: githubAuthorizationGitEnv() });
                },
            };
            let isolated = '';
            const expectedFailure = fail ? new Error('fixture failure') : undefined;
            const inspect = (transport: GitRunner) => {
                isolated = transport.capture(['rev-parse', '--absolute-git-dir']);
                const link = join(isolated, 'objects');
                expect(lstatSync(link).isSymbolicLink()).toBe(true);
                expect(realpathSync(link)).toBe(realpathSync(objects));
                expect(transport.capture(['cat-file', '-t', head])).toBe('commit');
                if (expectedFailure !== undefined) {
                    throw expectedFailure;
                }
            };
            const invoke = () => {
                if (authenticated) {
                    return withIsolatedGitTransport(runner, { token: SENTINEL, helperDir: root }, inspect);
                }
                return withIsolatedReadGitTransport(runner, inspect);
            };
            let caught: unknown;
            let didThrow = false;
            try {
                invoke();
            } catch (error) {
                didThrow = true;
                caught = error;
            }
            expect(didThrow).toBe(fail);
            expect(caught).toBe(expectedFailure);
            expect(isolated).not.toBe('');
            expect(existsSync(isolated)).toBe(false);
            expect(readFileSync(sentinel, 'utf8')).toBe('preserve');
            expect(runner.capture(['cat-file', '-t', head])).toBe('commit');
        });
    });

    it('preserves the object store after successful and failed Dependabot fetch cleanup', () => {
        withRepository((root, head, git) => {
            const objects = join(root, '.git', 'objects');
            const sentinel = join(objects, 'sentinel');
            writeFileSync(sentinel, 'preserve');
            for (const fail of [false, true]) {
                let isolated = '';
                const expectedFailure = fail ? new Error('fixture failure') : undefined;
                const run = (_command: string, args: string[]) => {
                    const dir = args.find((arg) => arg.startsWith('--git-dir='))?.slice('--git-dir='.length);
                    if (!dir) {
                        throw new Error('missing isolated directory');
                    }
                    isolated = dir;
                    const link = join(dir, 'objects');
                    expect(lstatSync(link).isSymbolicLink()).toBe(true);
                    expect(realpathSync(link)).toBe(realpathSync(objects));
                    if (expectedFailure !== undefined) {
                        throw expectedFailure;
                    }
                    git([`--git-dir=${dir}`, 'update-ref', 'refs/heads/dependabot-pr', head]);
                };
                const port = relandShellPort(spawnCapture, run, root);
                const invoke = () => port.fetchPullRequestHead(root, 1, head);
                let caught: unknown;
                let didThrow = false;
                try {
                    invoke();
                } catch (error) {
                    didThrow = true;
                    caught = error;
                }
                expect(didThrow).toBe(fail);
                expect(caught).toBe(expectedFailure);
                expect(isolated).not.toBe('');
                expect(existsSync(isolated)).toBe(false);
                expect(readFileSync(sentinel, 'utf8')).toBe('preserve');
                expect(git(['cat-file', '-t', head])).toBe('commit');
            }
        });
    });
});
