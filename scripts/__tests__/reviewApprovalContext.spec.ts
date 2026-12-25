import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import * as githubAppIdentity from '../githubAppIdentity.ts';
import {
    AUTHOR_BOT_NODE_ID,
    GITHUB_HTTPS_REMOTE,
    gitCredentialHelperPath,
    gitCredentialHelperValue,
    spawnCapture,
} from '../githubAppIdentity.ts';
import { shellPort } from '../publishReview.ts';
import { GENERAL_REVIEW_POLICY_MARKER, readGeneralReviewPolicy } from '../reviewPolicyMarker.ts';
import { writeLaneStack, type LaneStack } from '../stackedLanes.ts';

const FIXTURE_TOKEN = ['ghs', 'fixture'].join('_');

/**
 * A host git wrapper can keep writing under .git after `git commit` returns (git-ai records
 * attribution notes in refs/notes/ai from a background process), so a single removal pass races it
 * and throws ENOTEMPTY; Node's removal retries let the writer finish.
 */
function removeFixture(root: string): void {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

function fixture(parentMergedAt: string | null = '2026-09-13', env: NodeJS.ProcessEnv = { GH_TOKEN: FIXTURE_TOKEN }) {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-approval-context-'));
    const git = (args: string[]) => spawnCapture('git', args, { cwd: root });
    git(['init', '-b', 'main']);
    git(['config', 'user.name', 'Fixture']);
    git(['config', 'user.email', 'fixture@example.test']);
    const commit = (path: string) => {
        writeFileSync(join(root, path), path);
        git(['add', path]);
        git(['commit', '-m', path]);
        return git(['rev-parse', 'HEAD']);
    };
    const base = commit('base');
    git(['checkout', '-b', 'agent/child']);
    const head = commit('child');
    git(['checkout', 'main']);
    const advancedMain = commit('unrelated');
    const bundle = join(root, '.agents', 'review-bundles', `42-${head}`);
    mkdirSync(bundle, { recursive: true });
    const context = { pr: 42, headSha: head, baseRefName: 'main', baseSha: base };
    writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(context));
    const live = {
        number: 42,
        state: 'OPEN',
        headRefOid: head,
        headRefName: 'agent/child',
        baseRefName: 'main',
        baseRefOid: base,
    };
    const parent = {
        number: 40,
        state: 'closed',
        merged_at: parentMergedAt,
        merge_commit_sha: base,
        head: { ref: 'agent/parent', sha: base, repo: { full_name: 'jcosta33/sourdaw' } },
        user: { node_id: AUTHOR_BOT_NODE_ID },
    };
    const calls: string[][] = [];
    const fetchEnvironments: (NodeJS.ProcessEnv | undefined)[] = [];
    const capture: typeof spawnCapture = (command, args, options) => {
        calls.push([command, ...args]);
        if (command === 'gh') {
            if (args[0] === 'pr') {
                return JSON.stringify(live);
            }
            if (args.includes('--paginate')) {
                return JSON.stringify([[parent]]);
            }
            throw new Error('unexpected GitHub mutation');
        }
        if (args.includes('fetch')) {
            fetchEnvironments.push(options?.env);
            return '';
        }
        return spawnCapture(command, args, options);
    };
    const port = shellPort({ configDir: root, env, dispose: () => undefined }, root, capture);
    const read = () => {
        if (port.assertApprovalContext === undefined) {
            throw new Error('missing real-shell context reader');
        }
        return port.assertApprovalContext(42, head, bundle);
    };
    const register = (pinned = true) => {
        git(['config', 'branch.agent/child.sourdaw-stack-fork', base]);
        const descriptor: LaneStack = {
            version: 1,
            childBranch: 'agent/child',
            parentBranch: 'agent/parent',
            forkHead: base,
            parentHead: base,
        };
        if (pinned) {
            descriptor.parentPullRequest = 40;
        }
        writeLaneStack(root, descriptor);
    };
    return {
        root,
        git,
        context,
        live,
        parent,
        calls,
        fetchEnvironments,
        read,
        register,
        base,
        head,
        advancedMain,
        bundle,
    };
}

describe('real shell approval context', () => {
    it('fetches with the role helper from an isolated git directory', () => {
        const token = ['ghs', 'synthetic', 'bot'].join('_');
        const f = fixture(undefined, { GH_TOKEN: token });
        try {
            expect(f.read()).toEqual(f.context);
            const fetch = f.calls.find((args) => args.includes('fetch')) ?? [];
            const gitDir = fetch[1]?.replace(/^--git-dir=/, '') ?? '';
            expect(fetch[1]).toMatch(/^--git-dir=/);
            expect(realpathSync(dirname(gitDir))).not.toBe(realpathSync(f.root));
            expect(existsSync(gitDir)).toBe(false);
            expect(fetch.slice(2)).toEqual([
                '-c',
                'credential.helper=',
                '-c',
                `credential.helper=${gitCredentialHelperValue(gitCredentialHelperPath(f.root))}`,
                'fetch',
                '--no-tags',
                '--no-write-fetch-head',
                GITHUB_HTTPS_REMOTE,
                f.base,
                f.head,
            ]);
            expect(JSON.stringify(f.calls)).not.toContain(token);
        } finally {
            removeFixture(f.root);
        }
    });
    it('uses the actual merge-base and allows unrelated main movement', () => {
        const f = fixture();
        try {
            expect(f.read()).toEqual(f.context);
            f.live.baseRefOid = f.advancedMain;
            expect(f.read()).toEqual(f.context);
            expect(f.calls.some((args) => args.includes('fetch') && args.includes(f.advancedMain))).toBe(true);
        } finally {
            removeFixture(f.root);
        }
    });

    it('fetches context SHAs via isolated transport without auto-following an annotated tag into the shared object store', () => {
        const f = fixture();
        const remote = join(f.root, 'remote.git');
        const writer = join(f.root, 'writer');
        const local = join(f.root, 'local');
        try {
            spawnCapture('git', ['init', '--bare', remote], { cwd: f.root });
            spawnCapture('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: remote });
            spawnCapture('git', ['clone', remote, writer], { cwd: f.root });
            spawnCapture('git', ['config', 'user.name', 'Fixture'], { cwd: writer });
            spawnCapture('git', ['config', 'user.email', 'fixture@example.test'], { cwd: writer });
            spawnCapture('git', ['checkout', '-b', 'main'], { cwd: writer });
            writeFileSync(join(writer, 'base'), 'base\n');
            spawnCapture('git', ['add', 'base'], { cwd: writer });
            spawnCapture('git', ['commit', '-m', 'base'], { cwd: writer });
            const base = spawnCapture('git', ['rev-parse', 'HEAD'], { cwd: writer });
            spawnCapture('git', ['push', '-u', 'origin', 'main'], { cwd: writer });
            spawnCapture('git', ['clone', remote, local], { cwd: f.root });

            writeFileSync(join(writer, 'child'), 'child\n');
            spawnCapture('git', ['add', 'child'], { cwd: writer });
            spawnCapture('git', ['commit', '-m', 'child'], { cwd: writer });
            const head = spawnCapture('git', ['rev-parse', 'HEAD'], { cwd: writer });
            spawnCapture('git', ['tag', '-a', 'v-child', '-m', 'annotated child'], { cwd: writer });
            const tagSha = spawnCapture('git', ['rev-parse', 'refs/tags/v-child'], { cwd: writer });
            spawnCapture('git', ['push', 'origin', 'main', 'refs/tags/v-child'], { cwd: writer });
            expect(spawnSync('git', ['cat-file', '-e', head], { cwd: local }).status).not.toBe(0);
            expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: local }).status).not.toBe(0);

            const bundle = join(local, '.agents', 'review-bundles', `42-${head}`);
            mkdirSync(bundle, { recursive: true });
            const context = { pr: 42, headSha: head, baseRefName: 'main', baseSha: base };
            writeFileSync(join(bundle, 'manifest.json'), JSON.stringify(context));
            const live = {
                number: 42,
                state: 'OPEN',
                headRefOid: head,
                headRefName: 'agent/child',
                baseRefName: 'main',
                baseRefOid: base,
            };
            const port = shellPort(
                { configDir: local, env: { GH_TOKEN: FIXTURE_TOKEN }, dispose: () => undefined },
                local,
                (command, args, options) => {
                    if (command === 'gh') {
                        return JSON.stringify(live);
                    }
                    const rewritten = args.map((arg) => (arg === GITHUB_HTTPS_REMOTE ? remote : arg));
                    if (args.includes('fetch')) {
                        const result = spawnSync(command, rewritten, {
                            cwd: options?.cwd ?? local,
                            encoding: 'utf8',
                        });
                        if (result.status !== 0) {
                            throw new Error(result.stderr || `${command} exited ${String(result.status ?? 'signal')}`);
                        }
                        return result.stdout.trim();
                    }
                    return spawnCapture(command, rewritten, options);
                }
            );
            expect(port.assertApprovalContext?.(42, head, bundle)).toEqual(context);
            expect(spawnCapture('git', ['for-each-ref', 'refs/tags'], { cwd: local })).toBe('');
            expect(spawnSync('git', ['cat-file', '-e', tagSha], { cwd: local }).status).not.toBe(0);
        } finally {
            removeFixture(f.root);
        }
    });

    it.each(['base', 'manifest', 'head', 'merge-base', 'missing-manifest'])('refuses %s context drift', (kind) => {
        const f = fixture();
        try {
            if (kind === 'base') {
                f.live.baseRefName = 'agent/parent';
            }
            if (kind === 'head') {
                f.live.headRefOid = f.base;
            }
            if (kind === 'merge-base') {
                f.live.baseRefOid = f.head;
            }
            if (kind === 'manifest') {
                writeFileSync(join(f.bundle, 'manifest.json'), JSON.stringify({ ...f.context, baseSha: f.head }));
            }
            if (kind === 'missing-manifest') {
                rmSync(join(f.bundle, 'manifest.json'));
            }
            expect(f.read).toThrow();
        } finally {
            removeFixture(f.root);
        }
    });

    it('admits a pinned landed parent present in both main and child', () => {
        const f = fixture();
        try {
            f.register();
            expect(f.read()).toEqual(f.context);
            expect(f.calls.some((args) => args.includes('--paginate') && args.includes('--slurp'))).toBe(true);
        } finally {
            removeFixture(f.root);
        }
    });

    it.each(['open', 'unpinned', 'unrecorded-parent', 'unreconciled', 'missing-descriptor'])(
        'refuses %s stack state',
        (kind) => {
            const f = fixture();
            try {
                f.register(kind !== 'unrecorded-parent');
                if (kind === 'open') {
                    f.parent.state = 'open';
                    f.parent.merged_at = null;
                }
                if (kind === 'unpinned') {
                    f.parent.number = 41;
                }
                if (kind === 'unreconciled') {
                    f.live.baseRefOid = f.advancedMain;
                    f.parent.merge_commit_sha = f.advancedMain;
                }
                if (kind === 'missing-descriptor') {
                    rmSync(join(f.root, '.agents', 'lane-stacks'), { recursive: true });
                }
                expect(f.read).toThrow();
            } finally {
                removeFixture(f.root);
            }
        }
    );
});

describe('real shell live review comparison', () => {
    it('threads an explicit raw capture through shellPort without decoding or falling back', () => {
        const f = fixture();
        const patch = Buffer.from([0xff, 0xfe, 0x0a]);
        const captureBytes = vi.fn<typeof githubAppIdentity.spawnCaptureBytes>().mockReturnValue(patch);
        const session = { configDir: f.root, env: { GH_TOKEN: FIXTURE_TOKEN }, dispose: () => undefined };
        try {
            const port = shellPort(
                session,
                f.root,
                (command, args, options) => {
                    if (command === 'gh') {
                        return JSON.stringify(f.live);
                    }
                    if (args.includes('fetch')) {
                        return '';
                    }
                    return spawnCapture(command, args, options);
                },
                undefined,
                undefined,
                captureBytes
            );
            expect(port.liveReviewComparison?.(42, f.head).patch).toBe(patch);
            expect(captureBytes).toHaveBeenCalledExactlyOnceWith('git', ['diff', `${f.base}...${f.head}`], {
                cwd: f.root,
                env: session.env,
                maxBufferBytes: 512 * 1024 * 1024,
            });
            captureBytes.mockImplementationOnce(() => {
                throw new Error('raw capture refused');
            });
            expect(() => port.liveReviewComparison?.(42, f.head)).toThrow('raw capture refused');
        } finally {
            removeFixture(f.root);
        }
    });

    function compare(f: ReturnType<typeof fixture>) {
        const port = shellPort(
            { configDir: f.root, env: { GH_TOKEN: FIXTURE_TOKEN }, dispose: () => undefined },
            f.root,
            (command, args, options) => {
                if (command === 'gh' && args[0] === 'pr') {
                    return JSON.stringify(f.live);
                }
                if (args.includes('fetch')) {
                    return '';
                }
                return spawnCapture(command, args, options);
            }
        );
        if (port.liveReviewComparison === undefined) {
            throw new Error('missing real-shell live comparison reader');
        }
        return port.liveReviewComparison(42, f.head);
    }

    it('reads the merge base, patch and numstat from git objects, against a stack parent base too', () => {
        const f = fixture();
        const captureBytes = vi.spyOn(githubAppIdentity, 'spawnCaptureBytes');
        try {
            f.live.baseRefName = 'agent/parent';
            f.live.baseRefOid = f.advancedMain;
            const live = compare(f);
            expect(live.mergeBase).toBe(f.base);
            expect(live.patch).toEqual(
                Buffer.from(spawnCapture('git', ['diff', `${f.base}...${f.head}`], { cwd: f.root, trim: false }))
            );
            expect(live.patch.toString()).toContain('+++ b/child');
            expect(live.numstat.toString('utf8')).toBe('1\t0\tchild\0');
            expect(captureBytes).toHaveBeenCalledExactlyOnceWith('git', ['diff', `${f.base}...${f.head}`], {
                cwd: f.root,
                env: { GH_TOKEN: FIXTURE_TOKEN },
                maxBufferBytes: 512 * 1024 * 1024,
            });
        } finally {
            captureBytes.mockRestore();
            removeFixture(f.root);
        }
    });

    it('refuses when the pull request no longer stands at the publication head', () => {
        const f = fixture();
        try {
            f.live.headRefOid = f.advancedMain;
            expect(() => compare(f)).toThrow(
                `fresh review publication requires pull request #42 to stand at head ${f.head}`
            );
        } finally {
            removeFixture(f.root);
        }
    });
});

describe('general review policy trust', () => {
    it('requires the marker on the governing base and its trusted ancestor, and fails closed on unreadable objects', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-general-policy-'));
        const git = (args: string[]) => spawnCapture('git', args, { cwd: root });
        const commit = (message: string) => {
            git(['add', 'AGENTS.md']);
            git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', message]);
            return git(['rev-parse', 'HEAD']);
        };
        try {
            git(['init', '-b', 'main']);
            writeFileSync(join(root, 'AGENTS.md'), '# Review\n');
            const old = commit('old');
            git(['checkout', '-b', 'untrusted']);
            writeFileSync(join(root, 'AGENTS.md'), `${GENERAL_REVIEW_POLICY_MARKER}\n`);
            const marked = commit('marked');
            expect(readGeneralReviewPolicy(root, marked, old, spawnCapture)).toBe(false);
            expect(readGeneralReviewPolicy(root, marked, marked, spawnCapture)).toBe(true);
            expect(readGeneralReviewPolicy(root, old, marked, spawnCapture)).toBe(false);
            expect(() => readGeneralReviewPolicy(root, marked, '', spawnCapture)).toThrow(/valid verified base/);
            expect(() => readGeneralReviewPolicy(root, marked, 'f'.repeat(40), spawnCapture)).toThrow();
        } finally {
            removeFixture(root);
        }
    });
});
