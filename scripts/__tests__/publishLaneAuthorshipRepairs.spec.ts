import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_COMMIT_EMAIL } from '../githubAppIdentity.ts';
import { publishLane } from '../publishLane.ts';

import {
    BRANCH,
    HUMAN_EMAIL,
    HUMAN_IDENTITY_MISMATCH,
    authorshipFixture,
    commitForeignMainAdvance,
    commitInLane,
    dispose,
    mergeMainAsBot,
    mergedParentFixture,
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
    it('refuses publication while a replace ref exists, and still reads the human original beneath it', () => {
        const f = authorshipFixture();
        try {
            commitInLane(f.lane, 'one.txt', 'feat(gate): bot commit', 'bot');
            const humanHead = commitInLane(f.lane, 'two.txt', 'feat(gate): human commit', 'human');
            // A same-tree, same-parent clone authored as the App, grafted over the human commit:
            // plain reads follow the replacement and see only the bot author, while `git push`
            // packs the original object — the split the gate's read must not fall into.
            const tree = fixtureGit(f.lane, ['rev-parse', `${humanHead}^{tree}`]);
            const parent = fixtureGit(f.lane, ['rev-parse', `${humanHead}^`]);
            const clone = execFileSync('git', ['commit-tree', tree, '-p', parent, '-m', 'feat(gate): human commit'], {
                cwd: f.lane,
                env: fixtureGitEnv({
                    GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
                    GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                    GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
                    GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                }),
                encoding: 'utf8',
            }).trim();
            fixtureGit(f.lane, ['replace', humanHead, clone]);
            expect(fixtureGit(f.lane, ['log', '--format=%ae', `${f.baseSha}..${humanHead}`])).not.toContain(
                HUMAN_EMAIL
            );
            // The gate's own read disables replacements, so it still names the human original —
            // which is exactly why the read alone cannot decide a push: the store is split.
            expect(
                f.port
                    .commitIdentities(f.lane, f.baseSha, [f.baseSha, f.baseSha], humanHead)
                    .map((commit) => commit.authorEmail)
            ).toContain(HUMAN_EMAIL);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain('info/grafts: none, refs/replace/* refs: 1');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('refuses a graft file the gate read itself follows, before anything reaches the remote', () => {
        const f = authorshipFixture();
        try {
            const humanCommit = commitInLane(f.lane, 'one.txt', 'feat(gate): human commit', 'human');
            const botHead = commitInLane(f.lane, 'two.txt', 'feat(gate): bot commit on top', 'bot');
            // Grafting the bot commit's parent to the base hides the human commit from the
            // `base..head` traversal, and `--no-replace-objects` does not stop it — grafts are
            // honored during traversal itself, so the gate's own read is fooled here, and only
            // refusing the file's existence keeps the read and the push on one history.
            expect(fixtureGit(f.lane, ['rev-parse', `${botHead}^`])).toBe(humanCommit);
            const graftsPath = join(f.primary, '.git', 'info', 'grafts');
            mkdirSync(dirname(graftsPath), { recursive: true });
            writeFileSync(graftsPath, `${botHead} ${f.baseSha}\n`);
            expect(
                f.port
                    .commitIdentities(f.lane, f.baseSha, [f.baseSha, f.baseSha], botHead)
                    .map((commit) => commit.authorEmail)
            ).not.toContain(HUMAN_EMAIL);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(graftsPath);
            expect(message).toContain('refs/replace/* refs: 0');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('refuses the merged-main repair push with a remedy never rooted at the remote tip', () => {
        const f = authorshipFixture();
        try {
            const remoteTip = commitInLane(f.lane, 'one.txt', 'feat(gate): first bot commit', 'bot');
            fixtureGit(f.primary, ['push', f.remote, `${remoteTip}:refs/heads/${BRANCH}`]);
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): human commit on merged main', 'human');
            const shortSha = fixtureGit(f.lane, ['rev-parse', '--short', head]);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`${shortSha} (${HUMAN_IDENTITY_MISMATCH})`);
            expect(message).toContain('pnpm lane:identity');
            // The remote branch already holds lane commits, so no rewrite command is offered at
            // all: the old remote-tip-rooted rebase replayed base-side commits as the App.
            expect(message).not.toContain('git rebase');
        } finally {
            dispose(f);
        }
    });

    it('offers a stack child no rebase when its parent head does not dominate the main it merged', () => {
        const f = authorshipFixture();
        try {
            const parentBranch = 'agent/11/parent';
            // The registered parent head stays at the main tip it branched from while origin/main
            // advances past it, so the comparison base dominates neither the main-side commits the
            // child merged nor any excluded base: rebasing onto it would re-author those commits
            // as the App, and re-creation is the only remedy that cannot.
            f.port.stackBase = () => ({
                branch: parentBranch,
                head: f.baseSha,
                parentNumber: 11,
                parentState: 'OPEN',
                parentHead: f.baseSha,
            });
            f.port.pinStackParent = () => undefined;
            f.port.createPullRequest = () => 88;
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const head = commitInLane(f.lane, 'two.txt', 'feat(gate): human commit on merged main', 'human');
            const shortSha = fixtureGit(f.lane, ['rev-parse', '--short', head]);

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`${shortSha} (${HUMAN_IDENTITY_MISMATCH})`);
            expect(message).toContain('re-create the listed offending commits');
            expect(message).not.toContain('git rebase');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('offers the comparison-base rebase to a stack child whose parent head contains current main', () => {
        const f = authorshipFixture();
        try {
            const parentBranch = 'agent/11/parent';
            f.port.pinStackParent = () => undefined;
            commitForeignMainAdvance(f.primary, f.remote);
            mergeMainAsBot(f.lane);
            const mainSha = fixtureGit(f.primary, ['rev-parse', 'main']);
            // The registered parent head is exactly current main: the comparison base dominates
            // every excluded base, so the rewritten range can carry no base-side commit and the
            // rebase stays offerable, rooted at that base.
            f.port.stackBase = () => ({
                branch: parentBranch,
                head: mainSha,
                parentNumber: 11,
                parentState: 'OPEN',
                parentHead: mainSha,
            });
            commitInLane(f.lane, 'two.txt', 'feat(gate): human commit on merged main', 'human');

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain(`committer email ${HUMAN_EMAIL}`);
            expect(message).toContain(
                `git rebase --rebase-merges --exec 'git commit --amend --reset-author --no-edit' ${mainSha}`
            );
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('publishes a stack child of a merged parent whose retained commits only the parent-head exclusion clears', () => {
        const f = authorshipFixture();
        try {
            const landed = mergedParentFixture(f);
            const mainSha = fixtureGit(f.primary, ['rev-parse', 'main']);
            const head = commitInLane(f.lane, 'child.txt', 'feat(gate): child bot commit', 'bot');
            f.port.stackBase = () => ({
                branch: 'main',
                head: mainSha,
                parentNumber: 11,
                parentState: 'MERGED',
                parentHead: landed.parentHead,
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
                    baseRefName: 'main',
                    headRefOid: head,
                };
            };
            // Squash semantics guarantee `main` never reaches the parent's original commits, so the
            // raw comparison range still carries the human parent email; with the comparison head
            // resolved to main, only adding the parent-head exclusion clears what the child retained.
            expect(fixtureGit(f.lane, ['log', '--format=%ae', `${mainSha}..${head}`])).toContain(HUMAN_EMAIL);
            const emails = (excluded: string[]) =>
                f.port.commitIdentities(f.lane, mainSha, excluded, head).map((commit) => commit.authorEmail);
            expect(emails([mainSha])).toContain(HUMAN_EMAIL);
            expect(emails([mainSha, landed.parentHead])).not.toContain(HUMAN_EMAIL);

            expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toBe(head);
        } finally {
            dispose(f);
        }
    });

    it('refuses a merged-parent stack child naming only the human lane commit with no rebase to offer', () => {
        const f = authorshipFixture();
        try {
            const landed = mergedParentFixture(f);
            const mainSha = fixtureGit(f.primary, ['rev-parse', 'main']);
            commitInLane(f.lane, 'child.txt', 'feat(gate): child bot commit', 'bot');
            const head = commitInLane(f.lane, 'human-lane.txt', 'feat(gate): human lane commit', 'human');
            f.port.stackBase = () => ({
                branch: 'main',
                head: mainSha,
                parentNumber: 11,
                parentState: 'MERGED',
                parentHead: landed.parentHead,
            });
            f.port.pinStackParent = () => undefined;
            f.port.createPullRequest = () => 88;
            const humanShortSha = fixtureGit(f.lane, ['rev-parse', '--short', head]);
            const parentShortShas = landed.parentCommits.map((sha) =>
                fixtureGit(f.lane, ['rev-parse', '--short', sha])
            );

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            // The retained parent commits are foreign to main but excluded as base-side, so the
            // refusal names only the lane's own human commit. A rebase onto main would replay the
            // parent's pre-squash commits re-authored as the App, so re-creation is the only
            // remedy offered.
            expect(message).toContain(`${humanShortSha} (${HUMAN_IDENTITY_MISMATCH})`);
            for (const sha of parentShortShas) {
                expect(message).not.toContain(sha);
            }
            expect(message).toContain('re-create the listed offending commits');
            expect(message).not.toContain('git rebase');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });

    it('refuses a commit whose author email is empty instead of pushing it silently', () => {
        const f = authorshipFixture();
        try {
            commitInLane(f.lane, 'one.txt', 'feat(gate): bot commit', 'bot');
            writeFileSync(join(f.lane, 'empty.txt'), 'empty\n');
            fixtureGit(f.lane, ['add', '--', 'empty.txt']);
            execFileSync(
                'git',
                ['commit', '--no-gpg-sign', '--author=Jose <>', '-m', 'feat(gate): empty author email'],
                {
                    cwd: f.lane,
                    env: fixtureGitEnv(),
                    encoding: 'utf8',
                }
            );

            const message = refusalMessage(() =>
                publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)
            );

            expect(message).toContain('author email (empty)');
            expect(() => fixtureGit(f.remote, ['rev-parse', `refs/heads/${BRANCH}`])).toThrow();
        } finally {
            dispose(f);
        }
    });
});
