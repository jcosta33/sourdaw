import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { expect } from 'vitest';

import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_LOCK_REASON,
    GITHUB_HTTPS_REMOTE,
} from '../../githubAppIdentity.ts';
import { composePublishBody } from '../../prContract.ts';
import {
    modelLabelName,
    trackerMetadataFromIssueRow,
    type CommitIdentity,
    type LabelRow,
    type PullRequestLabelMetadata,
    type PullRequestMergeability,
    type PublishLanePort,
    type PublishWorktree,
    type RemoteBranchRead,
} from '../../publishLane.ts';

import type { ReviewChangedPath } from '../../reviewDiffSummary.ts';

export const PRIMARY_ROOT = '/repo';
export const DEFAULT_SUBJECT = 'feat(vcs): add identities';
export const DEFAULT_SUMMARY = 'Keep VCS identity records so each authored change names who wrote it.';
export const TEST_INSTRUCTIONS = 'Run the focused publisher specs and confirm they pass.';
export const ISSUE_LANE = '/repo/.agents/worktrees/agent-12-work';
export const CLEANUP_LANE = '/repo/.agents/worktrees/agent--cleanup';
export const LEGACY_LANE = '/repo/.agents/worktrees/collab-sync-state';
export const LEGACY_BRANCH = 'hotfix/collab-sync-state-2039';
/** A How-to-test value that is nothing but CI narration: exactly what the product-scope gate refuses. */
export const COMMAND_ONLY_TEST =
    '- `pnpm test:run scripts/__tests__/publishLane.spec.ts` (140 passed)\n- `pnpm typecheck` (clean)';
export const PRODUCT_SCOPE_PATH: ReviewChangedPath = {
    path: 'src/modules/AiRuntime/x.ts',
    group: 'handwritten',
    added: 1,
    deleted: 0,
    binary: false,
};
/**
 * The full product-scope inventory, spec-owned on purpose: trimming the production
 * PRODUCT_SCOPE_PREFIXES to a proper subset must redden the dropped prefixes' iterations below —
 * their paths stop firing the gate — instead of silently shrinking this loop.
 */
export const PRODUCT_SCOPE_PREFIXES_UNDER_TEST = ['src/modules/', 'src/components/', 'electron/'];

/**
 * Fixture Git runs without the ambient global and system configuration. That configuration can wire
 * Git tracing into a developer's local git-ai daemon, which answers a fixture commit by extending
 * `refs/notes/ai` in the background, racing the unchanged-notes assertions and fixture teardown.
 * The same configuration can enable `commit.gpgsign`, making fixture commits
 * depend on a local signing key. Fixtures own their identity, refs, and objects, so ambient
 * configuration is noise; the production GitHub child is isolated the same way (`githubChildEnv`).
 */
export const HERMETIC_GIT_CONFIG: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
};

export function fixtureGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (!key.startsWith('GIT_')) {
            env[key] = value;
        }
    }
    return { ...env, ...HERMETIC_GIT_CONFIG, ...overrides };
}

export function fixtureGit(repository: string, args: string[]): string {
    return execFileSync('git', args, { cwd: repository, env: fixtureGitEnv(), encoding: 'utf8' }).trim();
}

export const TRUSTED_LAUNCHER_CALL_TIMEOUT_MS = 20_000;
export const LAUNCHER_FIXTURE_HEADROOM_MS = 15_000;
export const BOUNDARY_LAUNCHER_CALL_COUNT = 8;

export function shSingleQuote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

export function runTrustedLanePublish(
    cwd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    timeoutMs = TRUSTED_LAUNCHER_CALL_TIMEOUT_MS
): string {
    const result = spawnSync(process.execPath, ['scripts/trustedGithubWriteBootstrap.ts', 'lane:publish', ...args], {
        cwd,
        env,
        encoding: 'utf8',
        // Captured stderr keeps a deliberately provoked refusal on the thrown error's message
        // instead of the spec process's own stderr, where it read as a shard failure (#4486).
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: timeoutMs,
    });
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    if (result.status !== 0) {
        throw new Error(
            (result.stderr || result.stdout || `trusted launcher exited with status ${String(result.status)}`).trim()
        );
    }
    return result.stdout;
}

/**
 * Token-bearing transports run in a script-written git directory, so a repository `url.insteadOf`
 * cannot stand a bare remote in for GitHub. This `git` wrapper does it on the command line instead.
 */
export function githubStandInGit(root: string, remote: string): string {
    const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const directory = join(root, 'github-stand-in');
    mkdirSync(directory, { recursive: true });
    const wrapper = join(directory, 'git');
    writeFileSync(
        wrapper,
        [
            '#!/bin/sh',
            'for arg do',
            '    shift',
            `    if [ "$arg" = ${JSON.stringify(GITHUB_HTTPS_REMOTE)} ]; then set -- "$@" ${JSON.stringify(remote)}; else set -- "$@" "$arg"; fi`,
            'done',
            `exec ${JSON.stringify(systemGit)} "$@"`,
            '',
        ].join('\n')
    );
    chmodSync(wrapper, 0o700);
    return wrapper;
}

export function initializeRepository(path: string): void {
    mkdirSync(path, { recursive: true });
    fixtureGit(path, ['init', '-b', 'main']);
    fixtureGit(path, ['config', 'user.name', 'Fixture']);
    fixtureGit(path, ['config', 'user.email', 'fixture@example.com']);
}

/**
 * A lane a publish accepts is one whose delta the authorship gate passes, so the fixture lanes
 * commit as the author App — the identity `lane:open` stamps into real lanes.
 */
export function addLockedLane(primary: string, lane: string, branch: string, changedPath: string): string {
    fixtureGit(primary, ['worktree', 'add', '-b', branch, lane]);
    const target = join(lane, changedPath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'change\n');
    fixtureGit(lane, ['add', '--', changedPath]);
    execFileSync('git', ['commit', '--no-gpg-sign', '-m', 'fix(delivery): fixture lane'], {
        cwd: lane,
        env: fixtureGitEnv({
            GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
            GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
            GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
            GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
        }),
        encoding: 'utf8',
    });
    fixtureGit(primary, ['worktree', 'lock', '--reason', AUTHOR_LOCK_REASON, lane]);
    return fixtureGit(lane, ['rev-parse', 'HEAD']);
}

export function worktree(overrides: Partial<PublishWorktree> = {}): PublishWorktree {
    return {
        path: ISSUE_LANE,
        branch: 'agent/12/work',
        locked: true,
        lockReason: AUTHOR_LOCK_REASON,
        ...overrides,
    };
}

export function otherAuthorLanes(): PublishWorktree[] {
    return [
        worktree({ path: '/repo/.agents/worktrees/agent-2237-proof', branch: 'agent/2237/proof' }),
        worktree({ path: '/repo/.agents/worktrees/agent-2241-titlebar', branch: 'agent/2241/titlebar' }),
        worktree({ path: '/repo/.agents/worktrees/agent--policy', branch: 'agent/policy' }),
        worktree({ path: '/repo/.agents/worktrees/agent--tracker', branch: 'agent/tracker' }),
    ];
}

export type FakeInput = {
    trees?: PublishWorktree[];
    cwd?: string;
    ahead?: number;
    behind?: number;
    dirty?: boolean;
    /** `null` stands for a lane with no non-merge commit of its own above `origin/main`. */
    subject?: string | null;
    /**
     * Identities the publish delta's authorship read answers, one per commit; every omitted field
     * is the author App's, and the whole list defaults to one fully App-stamped commit.
     */
    commitIdentities?: Array<Partial<Omit<CommitIdentity, 'sha'>>>;
    /** Object-store rewrites the pre-push read answers; defaults to a clean store. */
    objectStoreRewrites?: { graftsFile?: string; replaceRefs?: number };
    headSha?: string;
    baseSha?: string;
    /** The remote-tip read the port answers; defaults to `{ kind: 'present' }` (the branch exists). */
    remoteRead?: RemoteBranchRead;
    ancestor?: boolean;
    existing?: number;
    /** Per-lookup answers, so a pull request can close between the authorizing query and the push. */
    existingByCall?: Array<number | undefined>;
    existingBody?: unknown;
    existingTitle?: unknown;
    existingBaseRefName?: string;
    existingHeadRefOid?: string;
    /** Live structural mergeability the post-push pull-request read answers; defaults to mergeable. */
    mergeability?: PullRequestMergeability;
    /** Conflicting paths the lane's trial merge answers; defaults to none. */
    conflictingPaths?: string[];
    /** Classified changed paths the lane's diff read answers; defaults to no paths at all. */
    changedPaths?: ReviewChangedPath[];
    issueExists?: boolean;
    /** `branch.<branch>.sourdaw-author-model` as publish reads it back; `null` records no model. */
    authorModel?: string | null;
    /** Raw `gh issue view` rows for the tracker metadata fixture. */
    issueTracker?: { labels?: unknown[]; milestone?: { title?: unknown } | null; projectItems?: unknown[] };
    openMilestoneTitles?: string[];
    /** The owner's live project titles as the verified operator credential would list them. */
    knownProjects?: string[];
    /** The repository label list `gh label list --limit 200 --json name,description` would answer. */
    repositoryLabels?: LabelRow[];
    /** Current pull-request metadata `gh pr view` would answer; defaults to a complete state. */
    currentMetadata?: {
        labels: string[];
        fencedAuthorLabels?: string[];
        milestoneTitle?: string;
        projectTitles?: string[];
    };
};

export function fakePort(input: FakeInput = {}) {
    const calls: string[] = [];
    const logs: string[] = [];
    const bodies: string[] = [];
    const dirty = input.dirty ?? false;
    const subject = input.subject === undefined ? DEFAULT_SUBJECT : (input.subject ?? undefined);
    const currentMetadata = input.currentMetadata ?? { labels: [modelLabelName('glm-5.3')] };
    let pullRequestQueries = 0;
    const port: PublishLanePort = {
        baseSha: () => input.baseSha ?? 'base',
        worktrees: () => input.trees ?? [worktree()],
        cwd: () => input.cwd ?? PRIMARY_ROOT,
        issueExists: (issue) => {
            calls.push(`issueExists:${issue}`);
            return input.issueExists ?? true;
        },
        aheadBehind: () => ({ ahead: input.ahead ?? 1, behind: input.behind ?? 0 }),
        dirty: () => dirty,
        laneSubject: () => subject,
        commitIdentities: () =>
            (input.commitIdentities ?? [{}]).map((identity, index) => ({
                sha: `sha${index}`,
                authorName: AUTHOR_BOT_COMMIT_NAME,
                authorEmail: AUTHOR_BOT_COMMIT_EMAIL,
                committerName: AUTHOR_BOT_COMMIT_NAME,
                committerEmail: AUTHOR_BOT_COMMIT_EMAIL,
                ...identity,
            })),
        // The store read is ledgered so the gate-order pins below can prove the classification
        // read follows the object-store verification instead of merely preceding the push.
        objectStoreRewrites: () => {
            calls.push('objectStoreRewrites');
            return {
                graftsFile: input.objectStoreRewrites?.graftsFile,
                replaceRefs: input.objectStoreRewrites?.replaceRefs ?? 0,
            };
        },
        headSha: () => input.headSha ?? 'abc',
        remoteBranchSha: () => input.remoteRead ?? { kind: 'present', sha: 'abc' },
        isAncestor: () => input.ancestor ?? true,
        push: (_lane, branch, headSha) => {
            calls.push(`push:${branch}`);
            calls.push(`pushHead:${headSha}`);
        },
        readPullRequestMergeability: (number) => {
            calls.push(`mergeability:${number}`);
            return input.mergeability ?? 'mergeable';
        },
        conflictingPaths: (_lane, base, head) => {
            calls.push(`conflicts:${base}:${head}`);
            return input.conflictingPaths ?? [];
        },
        changedPaths: (lane, baseSha, headSha) => {
            calls.push(`changedPaths:${lane}:${baseSha}:${headSha}`);
            return input.changedPaths ?? [];
        },
        // The queried branch is the entire authorization decision on the legacy path, so it goes
        // into the ledger: a fake that discarded it would stay green if resolution asked about a
        // sibling lane's branch, or a constant.
        existingOpenPullRequest: (branch) => {
            const query = pullRequestQueries++;
            calls.push(`pr:${branch}`);
            const number = input.existingByCall === undefined ? input.existing : input.existingByCall[query];
            if (number === undefined) {
                return undefined;
            }
            const title = input.existingTitle === undefined ? DEFAULT_SUBJECT : input.existingTitle;
            let body = input.existingBody;
            if (body === undefined) {
                body = composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS);
            }
            return {
                number,
                title,
                body,
                baseRefName: input.existingBaseRefName,
                headRefOid: input.existingHeadRefOid,
            };
        },
        createPullRequest: ({ title, body, branch }) => {
            bodies.push(body);
            calls.push(`create:${branch}:${title}:${body.includes('Closes #12') ? 'closes' : 'missing'}`);
            return 88;
        },
        updatePullRequest: (number, input) => {
            bodies.push(input.body);
            calls.push(`edit:${number}`);
            calls.push(`editKeys:${[...Object.keys(input)].sort().join(',')}`);
        },
        saveAuthorModel: (branch, model) => {
            calls.push(`saveModel:${branch}:${model}`);
        },
        readAuthorModel: (branch) => {
            calls.push(`readModel:${branch}`);
            return input.authorModel === null ? undefined : (input.authorModel ?? 'glm-5.3');
        },
        ensureModelLabel: (model) => {
            calls.push(`label:${modelLabelName(model)}`);
        },
        readIssueTrackerMetadata: (issue) => {
            calls.push(`issueView:${issue}`);
            return trackerMetadataFromIssueRow(input.issueTracker ?? {});
        },
        openMilestoneTitles: () => {
            calls.push('milestones');
            return input.openMilestoneTitles ?? [];
        },
        knownProjectTitles: () => {
            calls.push('projectList');
            return input.knownProjects ?? [];
        },
        readPullRequestProjectTitles: (number) => {
            calls.push(`prProjects:${number}`);
            return currentMetadata.projectTitles ?? [];
        },
        knownLabels: () => {
            calls.push('labelList');
            return input.repositoryLabels ?? [];
        },
        // The App read answers labels and milestone alone, exactly as the split `gh pr view` does.
        readPullRequestMetadata: (number) => {
            calls.push(`prMeta:${number}`);
            const metadata: PullRequestLabelMetadata = {
                labels: currentMetadata.labels,
                fencedAuthorLabels: currentMetadata.fencedAuthorLabels ?? [],
            };
            if (currentMetadata.milestoneTitle !== undefined) {
                metadata.milestoneTitle = currentMetadata.milestoneTitle;
            }
            return metadata;
        },
        applyPullRequestMetadata: (number, plan) => {
            calls.push(
                `metaEdit:${number}:${plan.addLabels.join(',') || '-'}:${plan.milestoneTitle ?? '-'}:${
                    plan.removeLabels.join(',') || '-'
                }`
            );
            if (plan.addProjectTitles.length > 0) {
                calls.push(`projectEdit:${number}:${plan.addProjectTitles.join(',')}`);
            }
        },
        // Logging is ordered against the mutating calls, so it shares their ledger.
        log: (message) => {
            calls.push(`log:${message}`);
            logs.push(message);
        },
    };
    return { port, calls, logs, bodies };
}

/**
 * The whole text of a refusal, so a test can assert what it must *not* say. `toThrow` can only
 * assert presence, and the defect these tests pin is an extra sentence, not a missing one.
 */
export function refusalMessage(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected a refusal, but resolution succeeded');
}
