const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

test('delivered lane cleanup preserves custody on unsafe or incomplete removal', async () => {
    const { captureDeliveredLane, removeDeliveredLane } = await import(
        pathToFileURL(resolve('scripts/lane-removal/removal.ts')).href
    );
    const originalDirectory = process.cwd();
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw cleanup ')));
    const env = {
        ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: join(root, 'no-global-config'),
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_AUTHOR_NAME: 'Cleanup Test',
        GIT_AUTHOR_EMAIL: 'cleanup-test@example.invalid',
        GIT_COMMITTER_NAME: 'Cleanup Test',
        GIT_COMMITTER_EMAIL: 'cleanup-test@example.invalid',
    };

    function git(args, preserveStdout = false) {
        const result = spawnSync('git', args, { cwd: process.cwd(), env, encoding: 'utf8', timeout: 15000 });
        assert.ifError(result.error);
        if (result.status !== 0) {
            throw new Error(result.stderr || `git exited ${result.status}`);
        }
        return preserveStdout ? result.stdout : result.stdout.trim();
    }

    try {
        for (const scenario of [
            'clean',
            'dirty',
            'assume-unchanged',
            'untracked',
            'ignored',
            'changed-tip',
            'cas-race',
            'moved',
            'failed',
            'partial',
        ]) {
            const repo = join(root, scenario);
            const lane = join(repo, '.agents', 'worktrees', 'owned lane');
            mkdirSync(repo);
            process.chdir(repo);
            git(['init', '--initial-branch=main']);
            writeFileSync(join(repo, '.gitignore'), 'private.txt\n');
            writeFileSync(join(repo, 'tracked.txt'), 'original');
            git(['add', '.gitignore', 'tracked.txt']);
            git(['commit', '-m', 'fixture']);
            const head = git(['rev-parse', 'HEAD']);
            mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true });
            git(['worktree', 'add', '--lock', '--reason', 'active:sourdaw-author', '-b', 'feature', lane, head]);
            const moved = join(repo, '.agents', 'worktrees', 'moved lane');
            let replacementHead;
            if (scenario === 'cas-race') {
                replacementHead = git(['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'new work']);
            }

            let identityReads = 0;
            const shell = {
                capture: (command, args, options) => {
                    assert.equal(command, 'git');
                    if (args.includes('--show-toplevel')) {
                        identityReads += 1;
                        assert.deepEqual(args.slice(2), [
                            'rev-parse',
                            '--show-toplevel',
                            '--absolute-git-dir',
                            '--path-format=absolute',
                            '--git-common-dir',
                            '--verify',
                            'HEAD',
                        ]);
                    }
                    return git(args, options?.preserveStdout === true);
                },
                run: (command, args) => {
                    assert.equal(command, 'git');
                    if (scenario === 'cas-race' && args[0] === 'update-ref' && args[1] === '--no-deref') {
                        git(['update-ref', 'refs/heads/feature', replacementHead, head]);
                    }
                    if (args[0] === 'worktree' && args[1] === 'remove') {
                        if (scenario === 'failed') {
                            throw new Error('synthetic removal failure');
                        }
                        if (scenario === 'partial') {
                            git(args);
                            mkdirSync(lane);
                            writeFileSync(join(lane, 'remaining.txt'), 'preserve');
                            throw new Error('synthetic partial removal');
                        }
                    }
                    git(args);
                },
            };
            const snapshot = { headRefName: 'feature', headRefOid: head, isCrossRepository: false };
            assert.throws(() => captureDeliveredLane(repo, { ...snapshot, isCrossRepository: true }, shell));
            assert.throws(() => captureDeliveredLane(repo, { ...snapshot, isCrossRepository: undefined }, shell));
            const binding = captureDeliveredLane(repo, snapshot, shell);
            assert.equal(identityReads, 1);
            if (scenario === 'dirty') {
                writeFileSync(join(lane, 'tracked.txt'), 'preserve');
            }
            if (scenario === 'assume-unchanged') {
                git(['-C', lane, 'update-index', '--assume-unchanged', 'tracked.txt']);
                writeFileSync(join(lane, 'tracked.txt'), 'preserve');
            }
            if (scenario === 'untracked' || scenario === 'ignored') {
                writeFileSync(join(lane, scenario === 'ignored' ? 'private.txt' : 'untracked.txt'), 'preserve');
            }
            if (scenario === 'changed-tip') {
                git(['-C', lane, 'commit', '--allow-empty', '-m', 'new work']);
            }
            if (scenario === 'moved') {
                git(['worktree', 'unlock', lane]);
                git(['worktree', 'move', lane, moved]);
                git(['worktree', 'lock', '--reason', 'active:sourdaw-author', moved]);
                mkdirSync(lane);
                writeFileSync(join(lane, 'replacement.txt'), 'preserve replacement');
            }
            if (scenario === 'clean') {
                removeDeliveredLane(repo, binding, shell);
                assert.equal(identityReads, 5);
                assert.equal(existsSync(lane), false);
                assert.equal(git(['for-each-ref', '--format=%(refname)', 'refs/heads/feature']), '');
            } else if (scenario === 'cas-race') {
                assert.throws(() => removeDeliveredLane(repo, binding, shell));
                assert.equal(existsSync(lane), false);
                assert.equal(git(['rev-parse', 'refs/heads/feature']), replacementHead);
            } else {
                if (scenario === 'assume-unchanged') {
                    assert.throws(() => removeDeliveredLane(repo, binding, shell), /protected index entries/);
                } else {
                    assert.throws(() => removeDeliveredLane(repo, binding, shell));
                }
                const expectedHead = scenario === 'changed-tip' ? git(['-C', lane, 'rev-parse', 'HEAD']) : head;
                assert.equal(git(['rev-parse', 'refs/heads/feature']), expectedHead);
                assert.equal(existsSync(lane), true);
                if (scenario === 'dirty' || scenario === 'assume-unchanged') {
                    assert.equal(readFileSync(join(lane, 'tracked.txt'), 'utf8'), 'preserve');
                }
                if (scenario === 'untracked' || scenario === 'ignored') {
                    const file = scenario === 'ignored' ? 'private.txt' : 'untracked.txt';
                    assert.equal(readFileSync(join(lane, file), 'utf8'), 'preserve');
                }
                if (scenario === 'partial') {
                    assert.equal(readFileSync(join(lane, 'remaining.txt'), 'utf8'), 'preserve');
                }
                if (scenario === 'moved') {
                    assert.equal(readFileSync(join(lane, 'replacement.txt'), 'utf8'), 'preserve replacement');
                    assert.equal(existsSync(moved), true);
                }
                if (scenario !== 'partial') {
                    assert.match(git(['worktree', 'list', '--porcelain']), /locked active:sourdaw-author/);
                }
            }
        }
    } finally {
        process.chdir(originalDirectory);
        rmSync(root, { recursive: true, force: true });
    }
});
