import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { registerCustomLane } from '../customLanePath.ts';
import { AUTHOR_LOCK_REASON, githubAuthorizationGitEnv, parseJson } from '../githubAppIdentity.ts';
import { type GuardFailureReceipt } from '../prContract.ts';
import { parsePublishWorktrees, publishLane } from '../publishLane.ts';
import { detectAuthorLane, writeGuardFailureReceipt } from '../resourceGuard.ts';

import {
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fakePort,
    refusalMessage,
    worktree,
    type FakeInput,
} from './helpers/publishLaneFixtures.ts';

const REFUSED_PUBLISH_CASES: Array<[string, FakeInput, RegExp]> = [
    ['zero lanes', { trees: [] }, /expected exactly one locked author lane for issue #12/],
    [
        'two lanes',
        { trees: [worktree(), worktree({ path: '/repo/.agents/worktrees/other', branch: 'agent/12/other' })] },
        /expected exactly one locked author lane for issue #12/,
    ],
    ['zero ahead', { ahead: 0 }, /lane must be ahead of origin\/main/],
    ['free-text subject', { subject: 'WIP' }, /pull-request title is not conventional/],
    [
        'a lane whose only commits above origin/main are merges',
        { subject: null },
        /agent\/12\/work carries no non-merge commit above origin\/main/,
    ],
    [
        'diverged remote',
        { remoteRead: { kind: 'present', sha: 'other' }, ancestor: false },
        /refusing non-fast-forward push of agent\/12\/work/,
    ],
    [
        'a human-authored push delta',
        { commitIdentities: [{ authorEmail: 'fixture-author@example.com' }], remoteRead: { kind: 'absent' } },
        /carries commits above base whose recorded git identity is not the stamped author App identity; offending commits: sha0 \(author email fixture-author@example\.com\)\./,
    ],
    [
        'a push delta whose committer alone differs',
        { commitIdentities: [{ committerEmail: 'fixture-committer@example.com' }], remoteRead: { kind: 'absent' } },
        /offending commits: sha0 \(committer email fixture-committer@example\.com\)\./,
    ],
    [
        'a push delta whose author name alone differs',
        { commitIdentities: [{ authorName: 'Fixture Person' }], remoteRead: { kind: 'absent' } },
        /offending commits: sha0 \(author name Fixture Person\)\./,
    ],
    [
        'a push delta whose committer name alone differs',
        { commitIdentities: [{ committerName: 'Fixture Person' }], remoteRead: { kind: 'absent' } },
        /offending commits: sha0 \(committer name Fixture Person\)\./,
    ],
    [
        'a lane whose common dir carries a grafts file',
        { objectStoreRewrites: { graftsFile: '/repo/.git/info/grafts' } },
        /info\/grafts: \/repo\/\.git\/info\/grafts, refs\/replace\/\* refs: 0/,
    ],
    [
        'a lane whose repository carries replace refs',
        { objectStoreRewrites: { replaceRefs: 2 } },
        /info\/grafts: none, refs\/replace\/\* refs: 2/,
    ],
];

describe('lane publish', () => {
    it('refuses to publish when the remote listing is unreadable, instead of skipping the fast-forward check', () => {
        // The defect this pins: an empty ls-remote answer was read as "branch absent", so a
        // branch that actually exists slipped the non-fast-forward gate and the push proceeded
        // from a stale base. An unreadable remote must refuse, never widen the gate.
        const { port, calls } = fakePort({ remoteRead: { kind: 'unreadable' } });

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /cannot read the remote heads for agent\/12\/work: the remote listing was unreadable/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('publishes a branch absent from a non-empty listing when no open pull request expects it', () => {
        // A non-empty remote listing that lacks the target branch reads `absent`. With no open pull
        // request whose head is that branch, absent is a legitimate first publication: the
        // fast-forward check is skipped and the first publish proceeds.
        const { port, calls } = fakePort({ remoteRead: { kind: 'absent' } });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/12/work');
    });

    it('refuses publication when an absent branch already has an open pull request heading it', () => {
        // The regression this lane closes: a reachable remote still lists `main`, so a branch the
        // transport fails to show arrives as a non-empty listing that omits it — classified `absent`
        // even though an open pull request for it proves it was published. That must refuse, not
        // widen the non-fast-forward check from remote-tip..head to base..head.
        const { port, calls } = fakePort({ remoteRead: { kind: 'absent' }, existing: 41 });

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /refusing publication of agent\/12\/work: the remote heads listing did not carry the branch although an open pull request for it exists/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it.each(REFUSED_PUBLISH_CASES)('refuses %s', (_case, input, message) => {
        const { port, calls } = fakePort(input);

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(message);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('caps the refusal at eight named offending commits and counts the tail', () => {
        const { port } = fakePort({
            commitIdentities: Array.from({ length: 10 }, () => ({ authorEmail: 'fixture-author@example.com' })),
        });

        const message = refusalMessage(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY));

        expect(message).toContain('sha7 (author email fixture-author@example.com)');
        expect(message).toContain('+2 more');
        expect(message).not.toContain('sha8');
    });

    describe('historical guard-failure receipts', () => {
        const failureReceipt: GuardFailureReceipt = {
            version: 1,
            lane: 'agent-12-work',
            branch: 'agent/12/work',
            headSha: '1234567890abcdef1234567890abcdef12345678',
            failedAt: '2026-09-07T12:00:00.000Z',
            reason: 'memory',
            command: 'pnpm',
            args: ['test:run', 'src/app.spec.ts'],
            profile: 'focused',
            peakRssBytes: 5 * 1024 ** 3,
            maxRssBytes: 4 * 1024 ** 3,
            durationMs: 1500,
        };

        function externalLanes() {
            const systemTemporaryDirectory = process.platform === 'win32' ? tmpdir() : '/tmp';
            const workspace = realpathSync(mkdtempSync(join(systemTemporaryDirectory, 'sourdaw-publish-external-')));
            const root = join(workspace, 'primary');
            mkdirSync(root);
            const env = githubAuthorizationGitEnv();
            const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
            git('init', '-b', 'main');
            git('config', 'user.name', 'Fixture');
            git('config', 'user.email', 'fixture@example.test');
            git('commit', '--allow-empty', '-m', 'chore: primary');
            const first = join(workspace, 'first', 'sourdaw');
            const second = join(workspace, 'second', 'sourdaw');
            for (const [slug, path] of [
                ['first', first],
                ['second', second],
            ] as const) {
                git('worktree', 'add', '-b', `fix/${slug}`, path);
                git('worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, path);
                registerCustomLane(root, path);
            }
            const failed = detectAuthorLane(first);
            if (failed === undefined) {
                throw new Error('guard did not recognize the failed lane');
            }
            writeGuardFailureReceipt(root, {
                ...failureReceipt,
                lane: failed.laneName,
                branch: failed.branch,
                headSha: failed.headSha,
                cwd: failed.worktreePath,
            });
            return {
                workspace,
                root,
                first,
                second,
                firstGitDir: execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
                    cwd: first,
                    env,
                    encoding: 'utf8',
                }).trim(),
                trees: parsePublishWorktrees(git('worktree', 'list', '--porcelain', '-z')),
                firstLaneName: failed.laneName,
            };
        }

        it('publishes a lane whose historical guard-failure receipt is unresolved', () => {
            const fixture = externalLanes();
            try {
                const receiptPath = join(fixture.root, '.agents', 'guard-failures', `${fixture.firstLaneName}.json`);
                expect(existsSync(receiptPath)).toBe(true);
                const clean = fakePort({ trees: fixture.trees, cwd: fixture.first });

                expect(publishLane(undefined, clean.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
                expect(clean.calls.some((call) => call.startsWith('push:'))).toBe(true);
                expect(existsSync(receiptPath)).toBe(true);
            } finally {
                rmSync(fixture.workspace, { recursive: true, force: true });
            }
        });

        it('keeps the dirty-lane and explicit-lane-binding refusals for receipt-bearing lanes', () => {
            const fixture = externalLanes();
            try {
                const dirty = fakePort({ trees: fixture.trees, cwd: fixture.first, dirty: true });
                expect(() => publishLane(undefined, dirty.port)).toThrow(/fix\/first has uncommitted changes/);
                expect(dirty.calls.some((call) => call.startsWith('push:'))).toBe(false);

                const sibling = fakePort({ trees: fixture.trees, cwd: fixture.second, dirty: true });
                expect(() => publishLane(undefined, sibling.port)).toThrow(/fix\/second has uncommitted changes/);
                expect(sibling.calls.some((call) => call.startsWith('push:'))).toBe(false);

                const recordPath = join(fixture.firstGitDir, 'sourdaw-custom-lane.json');
                const record = parseJson<{ binding: Record<string, unknown> }>(
                    readFileSync(recordPath, 'utf8'),
                    'custom lane record'
                );
                writeFileSync(
                    recordPath,
                    `${JSON.stringify({ ...record, binding: { ...record.binding, path: fixture.second } })}\n`
                );
                const forged = fakePort({ trees: fixture.trees, cwd: fixture.first });
                expect(() => publishLane(undefined, forged.port)).toThrow(
                    /explicit lane registration does not match the live worktree/
                );
                expect(forged.calls.some((call) => call.startsWith('push:'))).toBe(false);
            } finally {
                rmSync(fixture.workspace, { recursive: true, force: true });
            }
        });
    });
});
