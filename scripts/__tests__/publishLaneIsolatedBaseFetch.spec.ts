import { execFileSync, spawnSync } from 'node:child_process';
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_LOCK_REASON,
    GITHUB_HTTPS_REMOTE,
    createGhSession,
} from '../githubAppIdentity.ts';
import {
    fetchPublishBaseSha,
    publishLane,
    shellPort,
    trackerMetadataFromIssueRow,
    type PublishLanePort,
} from '../publishLane.ts';

import {
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fixtureGit,
    fixtureGitEnv,
} from './helpers/publishLaneFixtures.ts';

describe('isolated baseSha fetch under concurrent tracking-ref writers', { timeout: 20_000 }, () => {
    const BRANCH = 'agent/12/concurrent';

    function commitInLane(lane: string, filename: string, message: string): string {
        writeFileSync(join(lane, filename), `${filename}\n`);
        fixtureGit(lane, ['add', '--', filename]);
        execFileSync('git', ['commit', '--no-gpg-sign', '-m', message], {
            cwd: lane,
            env: fixtureGitEnv({
                GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
                GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
                GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            }),
            encoding: 'utf8',
        });
        return fixtureGit(lane, ['rev-parse', 'HEAD']);
    }

    function fetchHookGit(
        root: string,
        remote: string
    ): { wrapper: string; setHook: (action: string | { action: string; baseSha?: string }) => void } {
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const directory = join(root, 'fetch-hook-git');
        mkdirSync(directory, { recursive: true });
        const wrapper = join(directory, 'git');
        const hookPath = join(directory, 'hook.json');
        writeFileSync(
            wrapper,
            [
                '#!/usr/bin/env node',
                "import { spawnSync, execFileSync } from 'node:child_process';",
                "import { writeFileSync, existsSync, readFileSync, rmSync, mkdirSync } from 'node:fs';",
                "import { join } from 'node:path';",
                'const args = process.argv.slice(2);',
                'const cwd = process.cwd();',
                `const remoteUrl = ${JSON.stringify(remote)};`,
                `const targetRemote = ${JSON.stringify(GITHUB_HTTPS_REMOTE)};`,
                'const rewritten = args.map(arg => arg === targetRemote ? remoteUrl : arg);',
                "if (args.includes('fetch')) {",
                `    const hp = ${JSON.stringify(hookPath)};`,
                `    if (existsSync(hp)) {`,
                `        const data = JSON.parse(readFileSync(hp, 'utf8'));`,
                `        if (data.action === 'move-origin-main') {`,
                `            const current = execFileSync(${JSON.stringify(systemGit)}, ['rev-parse', 'refs/remotes/origin/main'], { cwd, encoding: 'utf8' }).trim();`,
                `            const tree = execFileSync(${JSON.stringify(systemGit)}, ['rev-parse', \`\${current}^{tree}\`], { cwd, encoding: 'utf8' }).trim();`,
                `            const moved = execFileSync(${JSON.stringify(systemGit)}, ['commit-tree', tree, '-p', current, '-m', 'concurrent writer commit'], { cwd, encoding: 'utf8' }).trim();`,
                `            execFileSync(${JSON.stringify(systemGit)}, ['update-ref', 'refs/remotes/origin/main', moved], { cwd });`,
                `        } else if (data.action === 'hold-lock') {`,
                `            mkdirSync(join(cwd, '.git', 'refs', 'remotes', 'origin'), { recursive: true });`,
                `            writeFileSync(join(cwd, '.git', 'refs', 'remotes', 'origin', 'main.lock'), '');`,
                `        } else if (data.action === 'concurrent-w-lock-and-fetchhead') {`,
                `            const current = execFileSync(${JSON.stringify(systemGit)}, ['rev-parse', 'refs/remotes/origin/main'], { cwd, encoding: 'utf8' }).trim();`,
                `            const tree = execFileSync(${JSON.stringify(systemGit)}, ['rev-parse', \`\${current}^{tree}\`], { cwd, encoding: 'utf8' }).trim();`,
                `            const w = execFileSync(${JSON.stringify(systemGit)}, ['commit-tree', tree, '-p', current, '-m', 'concurrent writer W'], { cwd, encoding: 'utf8' }).trim();`,
                `            execFileSync(${JSON.stringify(systemGit)}, ['update-ref', 'refs/remotes/origin/main', w], { cwd });`,
                `            mkdirSync(join(cwd, '.git', 'refs', 'remotes', 'origin'), { recursive: true });`,
                `            writeFileSync(join(cwd, '.git', 'refs', 'remotes', 'origin', 'main.lock'), '');`,
                `            writeFileSync(join(cwd, '.git', 'FETCH_HEAD'), data.baseSha + '\\t\\tbranch \\'main\\' of ' + ${JSON.stringify(remote)} + '\\n');`,
                `        }`,
                `        rmSync(hp);`,
                `    }`,
                '}',
                `const res = spawnSync(${JSON.stringify(systemGit)}, rewritten, { cwd, stdio: 'inherit' });`,
                'process.exit(res.status ?? 1);',
            ].join('\n')
        );
        chmodSync(wrapper, 0o700);
        return {
            wrapper,
            setHook: (action: string | { action: string; baseSha?: string }) =>
                writeFileSync(
                    hookPath,
                    typeof action === 'string' ? JSON.stringify({ action }) : JSON.stringify(action)
                ),
        };
    }

    it('stable success when a concurrent writer moves refs/remotes/origin/main during the fetch boundary', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-concurrent-1-'));
        const primary = join(fixtureRoot, 'primary');
        const lane = join(fixtureRoot, 'lane');
        const remote = join(fixtureRoot, 'remote.git');
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const session = createGhSession('ghs_marker', { PATH: process.env.PATH });

        try {
            mkdirSync(primary, { recursive: true });
            fixtureGit(primary, ['init', '-b', 'main']);
            fixtureGit(primary, ['config', 'user.name', 'Fixture']);
            fixtureGit(primary, ['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);
            fixtureGit(primary, ['worktree', 'add', '-b', BRANCH, lane]);
            fixtureGit(primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
            execFileSync(systemGit, ['init', '--bare', remote], {
                cwd: fixtureRoot,
                env: fixtureGitEnv(),
                encoding: 'utf8',
            });
            fixtureGit(primary, ['push', remote, 'main']);
            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            fixtureGit(primary, ['config', `branch.${BRANCH}.sourdaw-author-model`, 'glm-5.3']);

            const hook = fetchHookGit(fixtureRoot, remote);
            const port: PublishLanePort = {
                ...shellPort(session, lane, primary, { git: hook.wrapper, gh: 'gh' }),
                issueExists: () => true,
                existingOpenPullRequest: () => undefined,
                createPullRequest: () => 88,
                updatePullRequest: () => undefined,
                readPullRequestMergeability: () => 'mergeable',
                ensureModelLabel: () => undefined,
                readIssueTrackerMetadata: () => trackerMetadataFromIssueRow({}),
                openMilestoneTitles: () => [],
                knownLabels: () => [],
                readPullRequestMetadata: () => ({ labels: [], fencedAuthorLabels: [] }),
                applyPullRequestMetadata: () => undefined,
            };

            const head = commitInLane(lane, 'change.txt', 'feat(gate): bot commit');
            const authorization = {
                lanePath: lane,
                branch: BRANCH,
                legacy: false,
                permissionClass: 'ordinary' as const,
                baseSha,
                headSha: head,
            };

            hook.setHook('move-origin-main');
            const pr = publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization);
            expect(pr).toBe(88);
            expect(fixtureGit(remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
            expect(fixtureGit(primary, ['rev-parse', 'refs/remotes/origin/main'])).not.toBe(baseSha);
        } finally {
            session.dispose();
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('stable success when refs/remotes/origin/main.lock is held during the fetch boundary', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-concurrent-2-'));
        const primary = join(fixtureRoot, 'primary');
        const remote = join(fixtureRoot, 'remote.git');
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const session = createGhSession('ghs_marker', { PATH: process.env.PATH });

        try {
            mkdirSync(primary, { recursive: true });
            fixtureGit(primary, ['init', '-b', 'main']);
            fixtureGit(primary, ['config', 'user.name', 'Fixture']);
            fixtureGit(primary, ['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);
            execFileSync(systemGit, ['init', '--bare', remote], {
                cwd: fixtureRoot,
                env: fixtureGitEnv(),
                encoding: 'utf8',
            });
            fixtureGit(primary, ['push', remote, 'main']);

            // Advance remote main to M2
            writeFileSync(join(primary, 'm2.txt'), 'm2\n');
            fixtureGit(primary, ['add', 'm2.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: m2']);
            const m2 = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['push', remote, 'main']);
            // Reset primary back to baseSha M
            fixtureGit(primary, ['reset', '--hard', baseSha]);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);

            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            const hook = fetchHookGit(fixtureRoot, remote);
            const port = shellPort(session, primary, primary, { git: hook.wrapper, gh: 'gh' });

            hook.setHook('hold-lock');
            const resolved = port.baseSha();
            expect(resolved).toBe(m2);
            expect(fixtureGit(primary, ['rev-parse', 'refs/remotes/origin/main'])).toBe(baseSha);
        } finally {
            session.dispose();
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('fetches baseSha via fetchPublishBaseSha safely when concurrent writer moves refs/remotes/origin/main, holds lock, and writes primary FETCH_HEAD', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-concurrent-4-'));
        const primary = join(fixtureRoot, 'primary');
        const remote = join(fixtureRoot, 'remote.git');
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

        try {
            mkdirSync(primary, { recursive: true });
            fixtureGit(primary, ['init', '-b', 'main']);
            fixtureGit(primary, ['config', 'user.name', 'Fixture']);
            fixtureGit(primary, ['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);
            execFileSync(systemGit, ['init', '--bare', remote], {
                cwd: fixtureRoot,
                env: fixtureGitEnv(),
                encoding: 'utf8',
            });
            fixtureGit(primary, ['push', remote, 'main']);

            // Advance remote main to M2
            writeFileSync(join(primary, 'm2.txt'), 'm2\n');
            fixtureGit(primary, ['add', 'm2.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: m2']);
            const m2 = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['push', remote, 'main']);
            fixtureGit(primary, ['reset', '--hard', baseSha]);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);

            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            const hook = fetchHookGit(fixtureRoot, remote);

            hook.setHook({ action: 'concurrent-w-lock-and-fetchhead', baseSha });
            const resolved = fetchPublishBaseSha(hook.wrapper, primary, fixtureGitEnv());
            expect(resolved).toBe(m2);
            const wRef = fixtureGit(primary, ['rev-parse', 'refs/remotes/origin/main']);
            expect(wRef).not.toBe(baseSha);
            expect(readFileSync(join(primary, '.git', 'FETCH_HEAD'), 'utf8')).toContain(baseSha);
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('fetches baseSha via fetchPublishBaseSha without auto-following an annotated tag into the shared object store', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-base-no-tags-'));
        const primary = join(fixtureRoot, 'primary');
        const writer = join(fixtureRoot, 'writer');
        const remote = join(fixtureRoot, 'remote.git');
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

        try {
            execFileSync(systemGit, ['init', '--bare', remote], {
                cwd: fixtureRoot,
                env: fixtureGitEnv(),
                encoding: 'utf8',
            });
            fixtureGit(fixtureRoot, ['clone', remote, writer]);
            fixtureGit(writer, ['config', 'user.name', 'Fixture']);
            fixtureGit(writer, ['config', 'user.email', 'fixture@example.com']);
            fixtureGit(writer, ['checkout', '-b', 'main']);
            writeFileSync(join(writer, 'base.txt'), 'base\n');
            fixtureGit(writer, ['add', 'base.txt']);
            fixtureGit(writer, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            fixtureGit(writer, ['push', '-u', 'origin', 'main']);
            fixtureGit(fixtureRoot, ['clone', remote, primary]);

            writeFileSync(join(writer, 'm2.txt'), 'm2\n');
            fixtureGit(writer, ['add', 'm2.txt']);
            fixtureGit(writer, ['commit', '--no-gpg-sign', '-m', 'chore: m2']);
            const m2 = fixtureGit(writer, ['rev-parse', 'HEAD']);
            fixtureGit(writer, ['tag', '-a', 'v-m2', '-m', 'annotated m2']);
            const tagSha = fixtureGit(writer, ['rev-parse', 'refs/tags/v-m2']);
            fixtureGit(writer, ['push', 'origin', 'main', 'refs/tags/v-m2']);

            expect(
                spawnSync(systemGit, ['cat-file', '-e', m2], { cwd: primary, env: fixtureGitEnv() }).status
            ).not.toBe(0);
            expect(
                spawnSync(systemGit, ['cat-file', '-e', tagSha], { cwd: primary, env: fixtureGitEnv() }).status
            ).not.toBe(0);

            const hook = fetchHookGit(fixtureRoot, remote);
            expect(fetchPublishBaseSha(hook.wrapper, primary, fixtureGitEnv())).toBe(m2);
            expect(fixtureGit(primary, ['for-each-ref', 'refs/tags'])).toBe('');
            expect(
                spawnSync(systemGit, ['cat-file', '-e', tagSha], { cwd: primary, env: fixtureGitEnv() }).status
            ).not.toBe(0);
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('changed-ref refusal when remote refs/heads/main advances after mint while primary refs/remotes/origin/main stays pinned', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-concurrent-3-'));
        const primary = join(fixtureRoot, 'primary');
        const lane = join(fixtureRoot, 'lane');
        const remote = join(fixtureRoot, 'remote.git');
        const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        const session = createGhSession('ghs_marker', { PATH: process.env.PATH });

        try {
            mkdirSync(primary, { recursive: true });
            fixtureGit(primary, ['init', '-b', 'main']);
            fixtureGit(primary, ['config', 'user.name', 'Fixture']);
            fixtureGit(primary, ['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);
            fixtureGit(primary, ['worktree', 'add', '-b', BRANCH, lane]);
            fixtureGit(primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
            execFileSync(systemGit, ['init', '--bare', remote], {
                cwd: fixtureRoot,
                env: fixtureGitEnv(),
                encoding: 'utf8',
            });
            fixtureGit(primary, ['push', remote, 'main']);

            // Advance remote main to M2 while primary origin/main stays at baseSha
            writeFileSync(join(primary, 'm2.txt'), 'm2\n');
            fixtureGit(primary, ['add', 'm2.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: m2']);
            fixtureGit(primary, ['push', remote, 'main']);
            fixtureGit(primary, ['reset', '--hard', baseSha]);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', baseSha]);

            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            fixtureGit(primary, ['config', `branch.${BRANCH}.sourdaw-author-model`, 'glm-5.3']);

            const hook = fetchHookGit(fixtureRoot, remote);
            const port: PublishLanePort = {
                ...shellPort(session, lane, primary, { git: hook.wrapper, gh: 'gh' }),
                issueExists: () => true,
                existingOpenPullRequest: () => undefined,
                createPullRequest: () => 88,
                updatePullRequest: () => undefined,
                readPullRequestMergeability: () => 'mergeable',
                ensureModelLabel: () => undefined,
                readIssueTrackerMetadata: () => trackerMetadataFromIssueRow({}),
                openMilestoneTitles: () => [],
                knownLabels: () => [],
                readPullRequestMetadata: () => ({ labels: [], fencedAuthorLabels: [] }),
                applyPullRequestMetadata: () => undefined,
            };

            const head = commitInLane(lane, 'change.txt', 'feat(gate): bot commit');
            const authorization = {
                lanePath: lane,
                branch: BRANCH,
                legacy: false,
                permissionClass: 'ordinary' as const,
                baseSha,
                headSha: head,
            };

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization)).toThrow(
                /GitHub main moved during authorization/
            );
            expect(fixtureGit(remote, ['ls-remote', remote, `refs/heads/${BRANCH}`])).toBe('');
        } finally {
            session.dispose();
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });
});
