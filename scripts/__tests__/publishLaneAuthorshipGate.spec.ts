import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_COMMIT_EMAIL, AUTHOR_LOCK_REASON } from '../githubAppIdentity.ts';
import { parseCommitIdentities, publishLane } from '../publishLane.ts';

import {
    BRANCH,
    FOREIGN_EMAIL,
    HUMAN_EMAIL,
    authorshipFixture,
    commitForeignMainAdvance,
    commitInLane,
    commitWithIdentity,
    dispose,
    mergeMainAsBot,
} from './helpers/publishLaneAuthorshipFixtures.ts';
import {
    DEFAULT_SUMMARY,
    TEST_INSTRUCTIONS,
    fixtureGit,
    fixtureGitEnv,
    refusalMessage,
} from './helpers/publishLaneFixtures.ts';

// Each publication runs three isolated transports against real Git; the default 5s is too tight under load.
describe('push delta authorship gate', { timeout: 20_000 }, () => {
    it('publishes a delta whose every commit is authored as the author App', () => {
        const f = authorshipFixture();
        try {
            commitInLane(f.lane, 'one.txt', 'feat(gate): first bot commit', 'bot');
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): second bot commit', 'bot');

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });

    it('refuses a delta carrying a human-authored commit before anything reaches the remote', () => {
        const f = authorshipFixture();
        try {
            commitInLane(f.lane, 'one.txt', 'feat(gate): bot commit', 'bot');
            commitInLane(f.lane, 'two.txt', 'feat(gate): human commit', 'human');

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`committer email ${HUMAN_EMAIL}`);
            expect(message).toContain('pnpm lane:identity');
            expect(message).toContain(
                `git rebase --rebase-merges --exec 'git commit --amend --reset-author --no-edit' ${f.baseSha}`
            );
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it.each([
        ['committer email', { GIT_COMMITTER_EMAIL: HUMAN_EMAIL }, `committer email ${HUMAN_EMAIL}`],
        ['author name', { GIT_AUTHOR_NAME: 'Fixture Person' }, 'author name Fixture Person'],
    ])('refuses a commit whose %s alone differs from the stamped identity', (_field, overrides, detail) => {
        const f = authorshipFixture();
        try {
            commitInLane(f.lane, 'one.txt', 'feat(gate): bot commit', 'bot');
            const offending = commitWithIdentity(f.lane, 'two.txt', overrides);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`offending commits: ${offending} (${String(detail)}).`);
            expect(message).toContain('as both author and committer');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('reads every identity field of each commit and fails closed on a malformed record', () => {
        const record = ['abc1234', 'Name', 'a@example.com', 'Committer', 'c@example.com'].join('\0');
        expect(parseCommitIdentities(`${record}\n`)).toEqual([
            {
                sha: 'abc1234',
                authorName: 'Name',
                authorEmail: 'a@example.com',
                committerName: 'Committer',
                committerEmail: 'c@example.com',
            },
        ]);
        expect(parseCommitIdentities(`${['abc1234', 'Name', '', 'Committer', ''].join('\0')}\n`)[0]).toMatchObject({
            authorEmail: '',
            committerEmail: '',
        });
        expect(parseCommitIdentities('')).toEqual([]);
        for (const malformed of [
            'abc1234 a@example.com\n',
            `${record}\n\n`,
            `${['abc1234', 'Name', 'a@example.com', 'Committer'].join('\0')}\n`,
            `${record}\0extra\n`,
            `${['', 'Name', 'a@example.com', 'Committer', 'c@example.com'].join('\0')}\n`,
            record,
        ]) {
            expect(() => parseCommitIdentities(malformed)).toThrow(/malformed commit identity record/);
        }
    });

    it('publishes when only the new delta is bot-authored and the remote tip holds human commits', () => {
        const f = authorshipFixture();
        try {
            const humanTip = commitInLane(f.lane, 'one.txt', 'feat(gate): human commit', 'human');
            fixtureGit(f.primary, ['push', f.remote, `${humanTip}:refs/heads/${BRANCH}`]);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): bot commit on top', 'bot');
            // The full range above origin/main is deliberately not all-bot, so success below can
            // only come from gating the remote tip..head delta rather than the whole branch.
            expect(fixtureGit(f.lane, ['log', '--format=%ae', `${f.baseSha}..${head}`])).toContain(HUMAN_EMAIL);

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });

    it('publishes a lane that merged a foreign-authored main while a remote tip exists', () => {
        const f = authorshipFixture();
        try {
            const remoteTip = commitInLane(f.lane, 'one.txt', 'feat(gate): first bot commit', 'bot');
            fixtureGit(f.primary, ['push', f.remote, `${remoteTip}:refs/heads/${BRANCH}`]);
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): bot commit on merged main', 'bot');
            // The remote-tip..head delta holds the merged foreign commit, so success below can
            // only come from excluding the resolved base's side, never from gating that raw range.
            expect(fixtureGit(f.lane, ['log', '--format=%ae', `${remoteTip}..${head}`])).toContain(FOREIGN_EMAIL);

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });

    it('refuses a lane that merged a foreign-authored main while naming only the lane-owned human commit', () => {
        const f = authorshipFixture();
        try {
            const remoteTip = commitInLane(f.lane, 'one.txt', 'feat(gate): first bot commit', 'bot');
            fixtureGit(f.primary, ['push', f.remote, `${remoteTip}:refs/heads/${BRANCH}`]);
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): human commit on merged main', 'human');
            // The foreign commit sits inside the raw remote-tip..head range, so a refusal naming
            // only the lane's own commit proves the base side was excluded, not rewritten.
            expect(fixtureGit(f.lane, ['log', '--format=%ae', `${remoteTip}..${head}`])).toContain(FOREIGN_EMAIL);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`committer email ${HUMAN_EMAIL}`);
            expect(message).not.toContain(FOREIGN_EMAIL);
            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(remoteTip);
        } finally {
            dispose(f);
        }
    });

    it('publishes a stack child whose merged main-side commit only the main exclusion clears', () => {
        const f = authorshipFixture();
        try {
            const parentBranch = 'agent/11/parent';
            // The parent head sits at the main tip the parent branched from; the foreign advance
            // below moves origin/main past it, so only the main exclusion — never the parent head —
            // reaches the main-side commit the child merged.
            f.port.stackBase = () => ({
                branch: parentBranch,
                head: f.baseSha,
                parentNumber: 11,
                parentState: 'OPEN',
                parentHead: f.baseSha,
            });
            f.port.pinStackParent = () => undefined;
            let created = false;
            f.port.createPullRequest = () => {
                created = true;
                return 88;
            };
            const remoteTip = commitInLane(f.lane, 'one.txt', 'feat(gate): first bot commit', 'bot');
            fixtureGit(f.primary, ['push', f.remote, `${remoteTip}:refs/heads/${BRANCH}`]);
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): bot commit on merged main', 'bot');
            const mainSha = fixtureGit(f.primary, ['rev-parse', 'main']);
            f.port.existingOpenPullRequest = () => {
                if (!created) {
                    return undefined;
                }
                return {
                    number: 88,
                    title: 'feat(gate): bot commit on merged main',
                    body: '',
                    baseRefName: parentBranch,
                    headRefOid: head,
                };
            };
            // With only the parent head excluded, the gated range still condemns the merged
            // main-side commit; both resolved bases together are what clear it.
            const emails = (excluded: string[]) =>
                f.port.commitIdentities(f.lane, remoteTip, excluded, head).map((commit) => commit.authorEmail);
            expect(emails([f.baseSha])).toContain(FOREIGN_EMAIL);
            expect(emails([f.baseSha, mainSha])).not.toContain(FOREIGN_EMAIL);

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });

    it('publishes a stack child of an open parent whose parent-head git-range pin aliases comparisonHead', () => {
        const f = authorshipFixture();
        try {
            const parentBranch = 'agent/11/parent';
            const parentLane = join(f.fixtureRoot, 'parent-lane');
            fixtureGit(f.primary, ['worktree', 'add', '-b', parentBranch, parentLane]);
            fixtureGit(f.primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, parentLane]);
            commitInLane(parentLane, 'parent-one.txt', 'chore: parent first advance', 'human');
            const remoteTip = commitInLane(f.lane, 'one.txt', 'feat(gate): child bot commit', 'bot');
            fixtureGit(f.primary, ['push', f.remote, `${remoteTip}:refs/heads/${BRANCH}`]);
            // The parent head advances after the child's in-flight publish began, and the child
            // merges that advanced head as a bot-authored merge commit. origin/main never reaches
            // the parent's human commits. This OPEN fixture sets stackBase.head and parentHead to
            // the same SHA, so production comparisonHead aliases parentHead and the third
            // excluded-base slot is a duplicate of comparisonHead.
            const parentHead = commitInLane(parentLane, 'parent-two.txt', 'chore: parent second advance', 'human');
            execFileSync('git', ['merge', '--no-edit', parentHead], {
                cwd: f.lane,
                env: fixtureGitEnv({
                    GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
                    GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                    GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
                    GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                }),
                encoding: 'utf8',
            });
            const head = fixtureGit(f.lane, ['rev-parse', 'HEAD']);
            f.port.stackBase = () => ({
                branch: parentBranch,
                head: parentHead,
                parentNumber: 11,
                parentState: 'OPEN',
                parentHead,
            });
            f.port.pinStackParent = () => undefined;
            let created = false;
            f.port.createPullRequest = () => {
                created = true;
                return 88;
            };
            f.port.existingOpenPullRequest = () => {
                if (!created) {
                    return undefined;
                }
                return {
                    number: 88,
                    title: 'feat(gate): child bot commit',
                    body: '',
                    baseRefName: parentBranch,
                    headRefOid: head,
                };
            };
            // emails([baseSha]) still sees the parent's human commits and emails([parentHead])
            // clears them — a git-range fact, not a proof that dropping production stackParentHead
            // would refuse. Production assembly of a distinct third slot is observed by the sibling
            // `publishes a stack child of a merged parent whose retained commits only the parent-head
            // exclusion clears`.
            const emails = (excluded: string[]) =>
                f.port.commitIdentities(f.lane, remoteTip, excluded, head).map((commit) => commit.authorEmail);
            expect(emails([f.baseSha])).toContain(HUMAN_EMAIL);
            expect(emails([parentHead])).not.toContain(HUMAN_EMAIL);

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });
});
