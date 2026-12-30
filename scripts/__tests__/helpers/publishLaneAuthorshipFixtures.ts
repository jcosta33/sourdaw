import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'vitest';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    GITHUB_HTTPS_REMOTE,
    createGhSession,
    type GhSession,
} from '../../githubAppIdentity.ts';
import { shellPort, trackerMetadataFromIssueRow, type PublishLanePort } from '../../publishLane.ts';

import { fixtureGit, fixtureGitEnv, githubStandInGit } from './publishLaneFixtures.ts';

/**
 * The authorship gate is pinned against real Git so its delta semantics cannot drift from what the
 * push actually writes: a bare remote stands in for GitHub through `url.<remote>.insteadOf`, the
 * same substitution the push tests above use, and every git-backed port member is the real
 * `shellPort` one. Only the GitHub reads and writes are faked.
 */
export const BRANCH = 'agent/12/authorship';
export const HUMAN_EMAIL = 'fixture@example.com';
/** A human commit made under the fixture's own config differs from the stamp in all four fields. */
export const HUMAN_IDENTITY_MISMATCH = `author name Fixture, author email ${HUMAN_EMAIL}, committer name Fixture, committer email ${HUMAN_EMAIL}`;

export function commitInLane(lane: string, filename: string, message: string, author: 'bot' | 'human'): string {
    writeFileSync(join(lane, filename), `${filename}\n`);
    fixtureGit(lane, ['add', '--', filename]);
    let overrides: NodeJS.ProcessEnv = {};
    if (author === 'bot') {
        overrides = {
            GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
            GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
            GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
        };
    }
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', message], {
        cwd: lane,
        env: fixtureGitEnv(overrides),
        encoding: 'utf8',
    });
    return fixtureGit(lane, ['rev-parse', 'HEAD']);
}

export function authorshipFixture(): {
    fixtureRoot: string;
    primary: string;
    lane: string;
    remote: string;
    baseSha: string;
    port: PublishLanePort;
    session: GhSession;
} {
    const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-authorship-'));
    const primary = join(fixtureRoot, 'primary');
    const lane = join(fixtureRoot, 'lane');
    const remote = join(fixtureRoot, 'remote.git');
    const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    mkdirSync(primary, { recursive: true });
    fixtureGit(primary, ['init', '-b', 'main']);
    fixtureGit(primary, ['config', 'user.name', 'Fixture']);
    fixtureGit(primary, ['config', 'user.email', HUMAN_EMAIL]);
    writeFileSync(join(primary, 'base.txt'), 'base\n');
    fixtureGit(primary, ['add', 'base.txt']);
    fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'chore: authorship fixture base']);
    const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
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
    const session = createGhSession('ghs_authorship_marker', { PATH: process.env.PATH });
    const port: PublishLanePort = {
        ...shellPort(session, lane, primary, { git: githubStandInGit(fixtureRoot, remote), gh: 'gh' }),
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
    return { fixtureRoot, primary, lane, remote, baseSha, port, session };
}

export function dispose(fixture: ReturnType<typeof authorshipFixture>): void {
    fixture.session.dispose();
    rmSync(fixture.fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
}

/** Commits with the App's identity except for the given overrides, so one field alone differs. */
export function commitWithIdentity(lane: string, filename: string, overrides: NodeJS.ProcessEnv): string {
    writeFileSync(join(lane, filename), `${filename}\n`);
    fixtureGit(lane, ['add', '--', filename]);
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', `feat(gate): ${filename}`], {
        cwd: lane,
        env: fixtureGitEnv({
            GIT_AUTHOR_NAME: AUTHOR_BOT_COMMIT_NAME,
            GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            GIT_COMMITTER_NAME: AUTHOR_BOT_COMMIT_NAME,
            GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            ...overrides,
        }),
        encoding: 'utf8',
    });
    return fixtureGit(lane, ['rev-parse', '--short', 'HEAD']);
}

export const FOREIGN_EMAIL = 'dependabot[bot]@users.noreply.github.com';

/** Advances the fixture's `main` with one foreign-authored commit and pushes it to the remote. */
export function commitForeignMainAdvance(primary: string, remote: string): void {
    writeFileSync(join(primary, 'main-side.txt'), 'main-side\n');
    fixtureGit(primary, ['add', 'main-side.txt']);
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'chore: foreign main advance'], {
        cwd: primary,
        env: fixtureGitEnv({
            GIT_AUTHOR_NAME: 'dependabot[bot]',
            GIT_AUTHOR_EMAIL: FOREIGN_EMAIL,
            GIT_COMMITTER_NAME: 'dependabot[bot]',
            GIT_COMMITTER_EMAIL: FOREIGN_EMAIL,
        }),
        encoding: 'utf8',
    });
    fixtureGit(primary, ['push', remote, 'main']);
}

/** Merges the advanced `origin/main` into the lane as a merge commit the stamped lane authored. */
export function mergeMainAsBot(lane: string): void {
    fixtureGit(lane, ['fetch', GITHUB_HTTPS_REMOTE, '+refs/heads/main:refs/remotes/origin/main']);
    execFileSync('git', ['merge', '--no-edit', 'origin/main'], {
        cwd: lane,
        env: fixtureGitEnv({
            GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
            GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
            GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
        }),
        encoding: 'utf8',
    });
}

/**
 * Squash-lands a human-authored parent lane onto the fixture main — one squash commit pushed to
 * the remote — then re-forks the child lane at the parent head and syncs it per the stack
 * workflow: a bot-authored merge of the parent head and the squash commit. Squash semantics keep
 * the parent's original commits off `main` forever, so the child retains them only through its
 * fork point, and only the parent-head exclusion can clear them from the gated range.
 */
export function mergedParentFixture(f: ReturnType<typeof authorshipFixture>): {
    parentCommits: string[];
    parentHead: string;
    squashSha: string;
} {
    const parentBranch = 'agent/11/parent';
    const parentLane = join(f.fixtureRoot, 'parent-lane');
    fixtureGit(f.primary, ['worktree', 'add', '-b', parentBranch, parentLane]);
    fixtureGit(f.primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, parentLane]);
    const parentCommits = [
        commitInLane(parentLane, 'parent-one.txt', 'chore: parent first advance', 'human'),
        commitInLane(parentLane, 'parent-two.txt', 'chore: parent second advance', 'human'),
    ];
    const parentHead = parentCommits[parentCommits.length - 1]!;
    // The merge lands as one squash commit on main: its tree carries the parent's content while
    // its history never will, so `main` cannot reach the parent's original human commits.
    const parentTree = fixtureGit(parentLane, ['rev-parse', 'HEAD^{tree}']);
    const squashSha = execFileSync(
        'git',
        ['commit-tree', parentTree, '-p', f.baseSha, '-m', 'chore: squash-land parent lane'],
        {
            cwd: parentLane,
            env: fixtureGitEnv({
                GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
                GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
                GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            }),
            encoding: 'utf8',
        }
    ).trim();
    fixtureGit(f.primary, ['merge', '--ff-only', squashSha]);
    fixtureGit(f.primary, ['push', f.remote, 'main']);
    // The child forked at the parent head — retaining the parent's pre-squash commits exactly
    // as `lane:sync-parent` requires — and then merges the landed squash commit on top.
    fixtureGit(f.lane, ['merge', '--ff-only', parentHead]);
    expect(fixtureGit(f.lane, ['rev-parse', 'HEAD', 'HEAD^{tree}'])).toBe(`${parentHead}\n${parentTree}`);
    execFileSync('git', ['merge', '--no-edit', squashSha], {
        cwd: f.lane,
        env: fixtureGitEnv({
            GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
            GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
            GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
        }),
        encoding: 'utf8',
    });
    return { parentCommits, parentHead, squashSha };
}

export type AuthorshipFixture = ReturnType<typeof authorshipFixture>;
