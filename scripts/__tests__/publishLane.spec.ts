import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { registerCustomLane } from '../customLanePath.ts';
import {
    AUTHOR_BOT_COMMIT_EMAIL,
    AUTHOR_BOT_COMMIT_NAME,
    AUTHOR_BOT_NODE_ID,
    AUTHOR_LOCK_REASON,
    GITHUB_HTTPS_REMOTE,
    createGhSession,
    githubAuthorizationGitEnv,
    githubChildEnv,
    parseJson,
    resolvePrimaryRoot,
    type GhSession,
} from '../githubAppIdentity.ts';
import { AUTHOR_MODEL_PATTERN as OPEN_LANE_MODEL_PATTERN, AUTHOR_MODEL_RULE } from '../openLane.ts';
import { composePublishBody, readGuardFailureReceipt, type GuardFailureReceipt } from '../prContract.ts';
import {
    AUTHOR_MODEL_PATTERN,
    addPullRequestProjectsArgs,
    applyPullRequestMetadataArgs,
    canonicalLabelName,
    canonicalMilestoneTitle,
    canonicalProjectTitle,
    conflictingPathsFromMergeTree,
    derivedLabelFromSubject,
    descriptiveLabelNames,
    ensureModelLabelArgs,
    existingOpenPullRequestArgs,
    isProductScopeChange,
    issueTrackerMetadataArgs,
    labelListArgs,
    labelRowsFromListing,
    metadataEditPlan,
    modelLabelName,
    openMilestoneTitlesArgs,
    openMilestoneTitlesFromRows,
    operatorSessionAccess,
    PRODUCT_SCOPE_PREFIXES,
    projectListArgs,
    projectTitlesFromListing,
    projectTitlesFromRow,
    pullRequestMergeabilityArgs,
    pullRequestMetadataArgs,
    pullRequestLabelMetadataFromRow,
    runPublishLaneCli,
    trackerMetadataFromIssueRow,
    updatePullRequestArgs,
    issueExistsFromLookup,
    issueLookupArgs,
    laneIssueNumber,
    matchingOpenPullRequest,
    mergeabilityFromPullRequestRow,
    parsePublishLaneArgs,
    parsePublishWorktrees,
    PUBLISH_LANE_TEST_GUIDANCE,
    pullRequestProjectItemsArgs,
    PUBLISH_LANE_USAGE,
    fetchPublishBaseSha,
    publishLane,
    readyLanePullRequest,
    resolveAuthorLane,
    shellPort,
    localAdoptionPort,
    parseCommitIdentities,
    type CommitIdentity,
    type LabelRow,
    type PullRequestLabelMetadata,
    type PullRequestMergeability,
    type OpenPullRequestRow,
    type PublishLanePort,
    type PublishWorktree,
    type RemoteBranchRead,
} from '../publishLane.ts';
import {
    MARK_PULL_REQUEST_READY_MUTATION,
    type BranchPullRequestReadiness,
    type MarkedPullRequestReady,
} from '../pullRequestReadiness.ts';
import { detectAuthorLane, writeGuardFailureReceipt } from '../resourceGuard.ts';
import { changedReviewPaths, type ReviewChangedPath } from '../reviewDiffSummary.ts';
import { runSharedConfigWrite } from '../sharedGitConfig.ts';
import { trustedDependencyPaths } from '../trusted-github/command-closures.ts';

import {
    launcherFixtureOrigin,
    publishLauncherOrigin,
    writeLocalLauncher,
    writeTrustedLauncherRuntime,
} from './fixtures/trustedLauncherOrigin.ts';

const PRIMARY_ROOT = '/repo';
const DEFAULT_SUBJECT = 'feat(vcs): add identities';
const DEFAULT_SUMMARY = 'Keep VCS identity records so each authored change names who wrote it.';
const TEST_INSTRUCTIONS = 'Run the focused publisher specs and confirm they pass.';
const ISSUE_LANE = '/repo/.agents/worktrees/agent-12-work';
const CLEANUP_LANE = '/repo/.agents/worktrees/agent--cleanup';
const LEGACY_LANE = '/repo/.agents/worktrees/collab-sync-state';
const LEGACY_BRANCH = 'hotfix/collab-sync-state-2039';
/** A How-to-test value that is nothing but CI narration: exactly what the product-scope gate refuses. */
const COMMAND_ONLY_TEST =
    '- `pnpm test:run scripts/__tests__/publishLane.spec.ts` (140 passed)\n- `pnpm typecheck` (clean)';
const PRODUCT_SCOPE_PATH: ReviewChangedPath = {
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
const PRODUCT_SCOPE_PREFIXES_UNDER_TEST = ['src/modules/', 'src/components/', 'electron/'];

/**
 * Fixture Git runs without the ambient global and system configuration. That configuration can wire
 * Git tracing into a developer's local git-ai daemon, which answers a fixture commit by extending
 * `refs/notes/ai` in the background, racing the unchanged-notes assertions and fixture teardown.
 * The same configuration can enable `commit.gpgsign`, making fixture commits
 * depend on a local signing key. Fixtures own their identity, refs, and objects, so ambient
 * configuration is noise; the production GitHub child is isolated the same way (`githubChildEnv`).
 */
const HERMETIC_GIT_CONFIG: NodeJS.ProcessEnv = {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
};

function fixtureGitEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(env)) {
        if (key.startsWith('GIT_')) {
            delete env[key];
        }
    }
    return { ...env, ...HERMETIC_GIT_CONFIG, ...overrides };
}

function fixtureGit(repository: string, args: string[]): string {
    return execFileSync('git', args, { cwd: repository, env: fixtureGitEnv(), encoding: 'utf8' }).trim();
}

const TRUSTED_LAUNCHER_CALL_TIMEOUT_MS = 20_000;
const LAUNCHER_FIXTURE_HEADROOM_MS = 15_000;
const BOUNDARY_LAUNCHER_CALL_COUNT = 8;

function shSingleQuote(value: string): string {
    return `'${value.replaceAll("'", "'\\''")}'`;
}

function runTrustedLanePublish(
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
            (result.stderr || result.stdout || `trusted launcher exited with status ${result.status}`).trim()
        );
    }
    return result.stdout;
}

/**
 * Token-bearing transports run in a script-written git directory, so a repository `url.insteadOf`
 * cannot stand a bare remote in for GitHub. This `git` wrapper does it on the command line instead.
 */
function githubStandInGit(root: string, remote: string): string {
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

function initializeRepository(path: string): void {
    mkdirSync(path, { recursive: true });
    fixtureGit(path, ['init', '-b', 'main']);
    fixtureGit(path, ['config', 'user.name', 'Fixture']);
    fixtureGit(path, ['config', 'user.email', 'fixture@example.com']);
}

/**
 * A lane a publish accepts is one whose delta the authorship gate passes, so the fixture lanes
 * commit as the author App — the identity `lane:open` stamps into real lanes.
 */
function addLockedLane(primary: string, lane: string, branch: string, changedPath: string): string {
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

function worktree(overrides: Partial<PublishWorktree> = {}): PublishWorktree {
    return {
        path: ISSUE_LANE,
        branch: 'agent/12/work',
        locked: true,
        lockReason: AUTHOR_LOCK_REASON,
        ...overrides,
    };
}

function otherAuthorLanes(): PublishWorktree[] {
    return [
        worktree({ path: '/repo/.agents/worktrees/agent-2237-proof', branch: 'agent/2237/proof' }),
        worktree({ path: '/repo/.agents/worktrees/agent-2241-titlebar', branch: 'agent/2241/titlebar' }),
        worktree({ path: '/repo/.agents/worktrees/agent--policy', branch: 'agent/policy' }),
        worktree({ path: '/repo/.agents/worktrees/agent--tracker', branch: 'agent/tracker' }),
    ];
}

type FakeInput = {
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

function fakePort(input: FakeInput = {}) {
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
            return number === undefined
                ? undefined
                : {
                      number,
                      title: input.existingTitle === undefined ? DEFAULT_SUBJECT : input.existingTitle,
                      body:
                          input.existingBody === undefined
                              ? composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS)
                              : input.existingBody,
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

describe('opening size advisory selection', () => {
    it('does not measure an existing pull-request update', () => {
        const f = fakePort({ existing: 41 });
        f.port.reportOpeningSize = vi.fn();

        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(41);
        expect(f.port.reportOpeningSize).not.toHaveBeenCalled();
        expect(f.calls).toContain('edit:41');
        expect(f.logs.some((message) => message.includes('size advisory'))).toBe(false);
    });

    it('opens against an open parent with unavailable advice and no measurement', () => {
        const f = fakePort();
        let created = false;
        f.port.reportOpeningSize = vi.fn();
        f.port.stackBase = () => ({
            branch: 'agent/parent',
            head: 'parent',
            parentNumber: 10,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        f.port.existingOpenPullRequest = () => {
            if (!created) {
                return undefined;
            }
            return { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: 'agent/parent', headRefOid: 'abc' };
        };
        f.port.createPullRequest = (input) => {
            expect(input.base).toBe('agent/parent');
            created = true;
            return 88;
        };

        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(f.port.reportOpeningSize).not.toHaveBeenCalled();
        expect(f.logs).toContain('PR size advisory unavailable for an open parent target. Publication will continue.');
        expect(f.calls).toContain('push:agent/12/work');
    });
});

describe('stack publication fencing', () => {
    it('updates an existing reconciled child retargeted to main without creating a replacement', () => {
        const f = fakePort({ existing: 41 });
        f.port.stackBase = () => ({
            branch: 'main',
            head: 'base',
            parentNumber: 12,
            parentState: 'MERGED',
            parentHead: 'parent',
        });
        const read = f.port.existingOpenPullRequest;
        f.port.existingOpenPullRequest = (branch) => {
            const current = read(branch);
            return current === undefined ? undefined : { ...current, baseRefName: 'main', headRefOid: 'abc' };
        };
        expect(publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(41);
        expect(f.calls).toContain('edit:41');
        expect(f.calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('stops after a pushed head when the parent merges during the push', () => {
        const f = fakePort();
        let pushed = false;
        f.port.stackBase = () => ({
            branch: pushed ? 'main' : 'agent/parent',
            head: 'parent',
            parentNumber: 12,
            parentState: pushed ? 'MERGED' : 'OPEN',
            parentHead: 'parent',
        });
        f.port.push = () => {
            pushed = true;
            f.calls.push('push');
        };
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(/parent changed/);
        expect(f.calls).toContain('push');
        expect(f.calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it.each(['parent', 'base', 'head'])('reports partial publication when %s changes during create', (change) => {
        const f = fakePort();
        let created = false;
        f.port.stackBase = () => ({
            branch: created && change === 'parent' ? 'main' : 'agent/parent',
            head: 'parent',
            parentNumber: 12,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        f.port.existingOpenPullRequest = () =>
            created
                ? {
                      number: 88,
                      title: DEFAULT_SUBJECT,
                      body: '',
                      baseRefName: change === 'base' ? 'agent/other' : 'agent/parent',
                      headRefOid: change === 'head' ? 'other' : 'abc',
                  }
                : undefined;
        f.port.createPullRequest = () => {
            created = true;
            f.calls.push('create');
            return 88;
        };
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /publication may be partial/
        );
        expect(f.calls).toContain('push:agent/12/work');
        expect(f.calls).toContain('create');
    });

    it.each(['agent/parent', 'main'])(
        'publishes against admitted %s while permission comparison remains main',
        (base) => {
            const { port, calls } = fakePort();
            let created = false;
            const comparison = base === 'main' ? 'base' : 'parent-head';
            port.stackBase = (_lane, _branch, _head, main) => {
                expect(main).toBe('base');
                return {
                    branch: base,
                    head: comparison,
                    parentNumber: 12,
                    parentState: base === 'main' ? 'MERGED' : 'OPEN',
                    parentHead: 'parent-head',
                };
            };
            port.laneSubject = (_lane, actual) => {
                expect(actual).toBe(comparison);
                return DEFAULT_SUBJECT;
            };
            port.reportDiff = (_lane, actual) => {
                expect(actual).toBe(comparison);
                calls.push('size');
            };
            port.existingOpenPullRequest = () =>
                created
                    ? { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: base, headRefOid: 'abc' }
                    : undefined;
            port.createPullRequest = (input) => {
                expect(input.base).toBe(base);
                created = true;
                calls.push('create');
                return 88;
            };
            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(calls.indexOf('size')).toBeLessThan(calls.indexOf('push:agent/12/work'));
        }
    );

    const OPEN_STACK = {
        branch: 'agent/parent',
        head: 'parent',
        parentNumber: 12,
        parentState: 'OPEN',
        parentHead: 'parent',
    } as const;

    it.each<[string, FakeInput, RegExp]>([
        [
            'a non-fast-forward remote',
            { remoteRead: { kind: 'present', sha: 'other' }, ancestor: false },
            /non-fast-forward/,
        ],
        [
            'an authorship mismatch',
            { commitIdentities: [{ committerEmail: 'fixture@example.com' }], remoteRead: { kind: 'absent' } },
            /recorded git identity/,
        ],
        ['an unreadable remote listing', { remoteRead: { kind: 'unreadable' } }, /remote listing was unreadable/],
        [
            'an absent remote branch beside an open pull request',
            { existing: 41, remoteRead: { kind: 'absent' } },
            /did not carry the branch/,
        ],
        ['an object-store rewrite', { objectStoreRewrites: { replaceRefs: 1 } }, /object-store rewrites/],
    ])('leaves the stack parent unpinned when publication refuses %s', (_case, input, refusal) => {
        const { port, calls } = fakePort(input);
        port.stackBase = () => OPEN_STACK;
        port.pinStackParent = (branch, number) => calls.push(`pin:${branch}:${number}`);
        const read = port.existingOpenPullRequest;
        port.existingOpenPullRequest = (branch) => {
            const current = read(branch);
            return current === undefined ? undefined : { ...current, baseRefName: 'agent/parent', headRefOid: 'abc' };
        };

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(refusal);

        expect(calls.some((call) => call.startsWith('pin:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
    });

    it('pins the stack parent only after every pre-push refusal and before the push', () => {
        const { port, calls } = fakePort();
        let created = false;
        port.stackBase = () => OPEN_STACK;
        port.pinStackParent = (branch, number) => calls.push(`pin:${branch}:${number}`);
        port.objectStoreRewrites = () => {
            calls.push('objectStoreRewrites');
            return { graftsFile: undefined, replaceRefs: 0 };
        };
        port.existingOpenPullRequest = () =>
            created
                ? { number: 88, title: DEFAULT_SUBJECT, body: '', baseRefName: 'agent/parent', headRefOid: 'abc' }
                : undefined;
        port.createPullRequest = () => {
            created = true;
            return 88;
        };

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        const pin = calls.indexOf('pin:agent/12/work:12');
        expect(pin).toBeGreaterThan(calls.indexOf('objectStoreRewrites'));
        expect(pin).toBe(calls.indexOf('push:agent/12/work') - 1);
    });

    it('refuses parent transition before push and unexpected child retargets', () => {
        const f = fakePort();
        let reads = 0;
        f.port.stackBase = () => ({
            branch: reads++ === 0 ? 'agent/parent' : 'main',
            head: 'parent',
            parentNumber: 12,
            parentState: 'OPEN',
            parentHead: 'parent',
        });
        expect(() => publishLane(12, f.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(/parent changed/);
        expect(f.calls.some((call) => call.startsWith('push:'))).toBe(false);
        const retarget = fakePort({ existing: 41 });
        retarget.port.stackBase = () => ({
            branch: 'main',
            head: 'base',
            parentNumber: 12,
            parentState: 'MERGED',
            parentHead: 'parent',
        });
        const original = retarget.port.existingOpenPullRequest;
        retarget.port.existingOpenPullRequest = (branch) => {
            const pr = original(branch);
            return pr === undefined ? undefined : { ...pr, baseRefName: 'agent/other' };
        };
        expect(() => publishLane(12, retarget.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /base changed/
        );
        expect(retarget.calls.some((call) => call.startsWith('push:'))).toBe(false);
    });
});

/**
 * The whole text of a refusal, so a test can assert what it must *not* say. `toThrow` can only
 * assert presence, and the defect these tests pin is an extra sentence, not a missing one.
 */
function refusalMessage(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    throw new Error('expected a refusal, but resolution succeeded');
}

/**
 * The single-record pflag StringSlice read: `gh` hands each flag value to Go's CSV reader before
 * appending its fields. This mirrors that read, including Go's CRLF-to-LF normalization, so the
 * test proves a quoted title is one field.
 */
function pflagStringSliceFields(value: string): string[] {
    const fields: string[] = [];
    let field = '';
    let quoted = false;
    for (let index = 0; index < value.length; index += 1) {
        const character = value.charAt(index);
        if (quoted) {
            if (character === '\r' && value.charAt(index + 1) === '\n') {
                // Go encoding/csv drops the CR of a CRLF pair even inside a quoted field.
                continue;
            }
            if (character === '"') {
                if (value.charAt(index + 1) === '"') {
                    field += '"';
                    index += 1;
                } else {
                    quoted = false;
                }
            } else {
                field += character;
            }
        } else if (character === '"' && field === '') {
            quoted = true;
        } else if (character === ',') {
            fields.push(field);
            field = '';
        } else {
            field += character;
        }
    }
    fields.push(field);
    return fields;
}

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
    // The launcher integration runs 8 sequential trusted-launcher calls against a fixture primary
    // and four lanes; POSIX sh shims avoid spawning a Node ESM process on each git/gh call, and the
    // outer budget is composed from the per-call child timeout plus fixture setup headroom.
    it(
        'guard receipt diagnostics: publishes through the protected launcher with exact lane boundaries',
        () => {
            const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-routing-'));
            const primary = join(fixtureRoot, 'primary');
            const authorizedLane = join(fixtureRoot, 'authorized-lane');
            const siblingIssueLane = join(fixtureRoot, 'sibling-issue-lane');
            const foreignIssueLane = join(fixtureRoot, 'foreign-issue-lane');
            const unlockedIssueLane = join(fixtureRoot, 'unlocked-issue-lane');
            const hostilePrimary = join(fixtureRoot, 'hostile-primary');
            const hostileLane = join(fixtureRoot, 'hostile-lane');
            const bin = join(fixtureRoot, 'bin');
            const pushLog = join(fixtureRoot, 'push.json');
            const labelLog = join(fixtureRoot, 'labels.log');
            const mintLog = join(fixtureRoot, 'mint.json');
            const eventLog = join(fixtureRoot, 'events.log');
            const pullRequestLog = join(fixtureRoot, 'pull-requests.json');
            const readLog = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : '');
            const logLines = (path: string) => readLog(path).trim().split('\n').filter(Boolean);
            const snapshotLogs = () => ({
                mint: readLog(mintLog),
                events: readLog(eventLog),
                label: readLog(labelLog),
                push: readLog(pushLog),
                pullRequest: readLog(pullRequestLog),
            });
            try {
                initializeRepository(primary);
                mkdirSync(join(primary, 'scripts'), { recursive: true });
                for (const path of trustedDependencyPaths('lane:publish')) {
                    mkdirSync(dirname(join(primary, path)), { recursive: true });
                    const fixtureSource = readFileSync(join(import.meta.dirname, '../..', path), 'utf8');
                    const fetchFixture =
                        path === 'scripts/githubAppIdentity.ts'
                            ? '\nglobalThis.fetch = async (url, init = {}) => {\n' +
                              "  if (String(url).endsWith('/access_tokens')) { const { appendFileSync } = await import('node:fs'); const body = JSON.parse(String(init.body)); appendFileSync(process.env.TEST_EVENT_LOG, 'mint\\n'); appendFileSync(process.env.TEST_MINT_LOG, JSON.stringify(body) + '\\n'); return new Response(JSON.stringify({ token: 'ghs_minted', permissions: body.permissions }), { status: 201 }); }\n" +
                              "  if (String(url).endsWith('/app')) return new Response(JSON.stringify({ slug: 'renamed-author' }), { status: 200 });\n" +
                              "  if (String(url).includes('/users/')) return new Response(JSON.stringify({ login: 'renamed-author[bot]', node_id: 'BOT_kgDOEv71mA', type: 'Bot' }), { status: 200 });\n" +
                              "  return new Response('{}', { status: 404 });\n" +
                              '};\n'
                            : '';
                    writeFileSync(join(primary, path), fixtureSource + fetchFixture);
                }
                writeLocalLauncher(
                    join(primary, 'scripts', 'trustedGithubWriteBootstrap.ts'),
                    launcherFixtureOrigin(primary)
                );
                writeTrustedLauncherRuntime(primary);
                writeFileSync(
                    join(primary, 'package.json'),
                    JSON.stringify({
                        type: 'module',
                        private: true,
                        scripts: { 'lane:publish': 'node scripts/trustedGithubWriteBootstrap.ts lane:publish' },
                    })
                );
                fixtureGit(primary, ['add', '.']);
                fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: trusted publisher']);
                fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
                publishLauncherOrigin((args) => fixtureGit(primary, args), launcherFixtureOrigin(primary));
                const fixtureBase = fixtureGit(primary, ['rev-parse', 'HEAD']);
                addLockedLane(primary, siblingIssueLane, 'agent/12/sibling', 'sibling.txt');
                const authorizedHead = addLockedLane(
                    primary,
                    authorizedLane,
                    'agent/12/authorized',
                    '.github/workflows/fixture.yml'
                );
                const receipt: GuardFailureReceipt = {
                    version: 1,
                    lane: 'authorized-lane',
                    branch: 'agent/12/authorized',
                    headSha: authorizedHead,
                    failedAt: '2026-12-28T00:00:00.000Z',
                    reason: 'monitor',
                    command: 'pnpm',
                    args: ['test:run'],
                    profile: 'focused',
                    peakRssBytes: 100,
                    maxRssBytes: 200,
                    durationMs: 1000,
                };
                writeGuardFailureReceipt(primary, receipt);
                const receiptPath = join(primary, '.agents/guard-failures/authorized-lane.json');
                const receiptBytes = readFileSync(receiptPath);
                expect(readGuardFailureReceipt(primary, 'authorized-lane')).toEqual(receipt);
                // The lane records its authoring model at open; publish reads it back to label the PR.
                fixtureGit(primary, ['config', 'branch.agent/12/authorized.sourdaw-author-model', 'glm-5.3']);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/foreign', foreignIssueLane]);
                fixtureGit(primary, ['worktree', 'lock', '--reason', 'active:foreign-author', foreignIssueLane]);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/unlocked', unlockedIssueLane]);

                initializeRepository(hostilePrimary);
                writeFileSync(join(hostilePrimary, 'base.txt'), 'base\n');
                fixtureGit(hostilePrimary, ['add', 'base.txt']);
                fixtureGit(hostilePrimary, ['commit', '--no-gpg-sign', '-m', 'test: hostile base']);
                fixtureGit(hostilePrimary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
                addLockedLane(hostilePrimary, hostileLane, 'agent/12/hostile', 'ordinary.txt');

                const { privateKey } = generateKeyPairSync('rsa', {
                    modulusLength: 2048,
                    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
                    publicKeyEncoding: { type: 'spki', format: 'pem' },
                });
                writeFileSync(
                    join(primary, '.env.sourdaw-author'),
                    'SOURDAW_GITHUB_APP_ID=1\n' +
                        'SOURDAW_GITHUB_APP_INSTALLATION_ID=1\n' +
                        `SOURDAW_GITHUB_APP_PRIVATE_KEY="${privateKey.replaceAll('\n', '\\n')}"\n`
                );

                mkdirSync(bin);
                const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
                const gitWrapper = join(bin, 'git');
                const launcherOriginHref = pathToFileURL(launcherFixtureOrigin(primary)).href;
                const fetchHeadEntry = `${fixtureBase}\t\tbranch 'main' of https://github.com/jcosta33/sourdaw.git`;
                const pushJsonScript =
                    "const fs = require('node:fs'); fs.appendFileSync(process.env.TEST_PUSH_LOG, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1) }) + '\\n');";
                const prJsonScript =
                    "const fs = require('node:fs'); fs.appendFileSync(process.env.TEST_PR_LOG, JSON.stringify(process.argv.slice(1)) + '\\n');";
                writeFileSync(
                    gitWrapper,
                    [
                        '#!/bin/sh',
                        'set -eu',
                        "prev2=''",
                        "prev1=''",
                        "last=''",
                        'has_launcher_origin=0',
                        'has_fetch=0',
                        'has_ls_remote=0',
                        'has_push=0',
                        "git_dir=''",
                        'for arg in "$@"; do',
                        '    prev2=$prev1',
                        '    prev1=$last',
                        '    last=$arg',
                        `    if [ "$arg" = ${shSingleQuote(launcherOriginHref)} ]; then has_launcher_origin=1; fi`,
                        '    case "$arg" in',
                        '        fetch) has_fetch=1 ;;',
                        '        ls-remote) has_ls_remote=1 ;;',
                        '        push) has_push=1 ;;',
                        '        --git-dir=*) if [ -z "$git_dir" ]; then git_dir=${arg#--git-dir=}; fi ;;',
                        '    esac',
                        'done',
                        'if [ "$prev2" = "rev-parse" ] && [ "$prev1" = "--verify" ] && [ "$last" = "FETCH_HEAD^{commit}" ] && [ -n "${TEST_BASE_SHA_SEQUENCE:-}" ]; then',
                        '    counter="$TEST_BASE_SHA_COUNTER"',
                        '    idx=0',
                        '    if [ -f "$counter" ]; then IFS= read -r idx < "$counter" || true; fi',
                        '    printf \'%s\' "$((idx + 1))" > "$counter"',
                        "    selected=''",
                        '    i=0',
                        '    for sha in $TEST_BASE_SHA_SEQUENCE; do',
                        '        selected=$sha',
                        '        if [ "$i" -eq "$idx" ]; then break; fi',
                        '        i=$((i + 1))',
                        '    done',
                        '    printf \'%s\\n\' "$selected"',
                        '    exit 0',
                        'fi',
                        'if [ "$has_fetch" -eq 1 ]; then',
                        '    printf \'fetch\\n\' >> "$TEST_EVENT_LOG"',
                        '    if [ "$has_launcher_origin" -eq 0 ]; then',
                        '        if [ -z "${TEST_BASE_SHA_SEQUENCE:-}" ] && [ -n "$git_dir" ]; then',
                        `            printf '%s\\n' ${shSingleQuote(fetchHeadEntry)} > "$git_dir/FETCH_HEAD"`,
                        '        fi',
                        '        exit 0',
                        '    fi',
                        'fi',
                        'if [ "$has_ls_remote" -eq 1 ] && [ "$has_launcher_origin" -eq 0 ]; then',
                        `    printf '%s\\trefs/heads/main\\n' ${shSingleQuote('f'.repeat(40))}`,
                        '    exit 0',
                        'fi',
                        'if [ "$has_push" -eq 1 ]; then',
                        '    printf \'push\\n\' >> "$TEST_EVENT_LOG"',
                        `    exec ${shSingleQuote(process.execPath)} -e ${shSingleQuote(pushJsonScript)} -- "$@"`,
                        'fi',
                        `exec ${shSingleQuote(systemGit)} "$@"`,
                        '',
                    ].join('\n')
                );
                chmodSync(gitWrapper, 0o700);
                const ghWrapper = join(bin, 'gh');
                writeFileSync(
                    ghWrapper,
                    [
                        '#!/bin/sh',
                        'set -eu',
                        'cmd1="${1:-}"',
                        'cmd2="${2:-}"',
                        "last=''",
                        'for arg in "$@"; do last=$arg; done',
                        'if [ "$cmd1" = "repo" ]; then',
                        '    printf \'%s\\n\' "${TEST_REPOSITORY:-jcosta33/sourdaw}"',
                        'elif [ "$cmd1" = "auth" ] && [ "$cmd2" = "token" ]; then',
                        "    printf 'gho_operator\\n'",
                        'elif [ "$cmd1" = "api" ] && [ "$last" = "user" ]; then',
                        '    printf \'{"type":"User","node_id":"MDQ6VXNlcjg5NzgyNzA="}\\n\'',
                        'elif [ "$cmd1" = "api" ]; then',
                        '    case "$cmd2" in',
                        '        */issues/*) printf \'{"number":12,"isPullRequest":false}\\n\' ;;',
                        "        *) printf '[]\\n' ;;",
                        '    esac',
                        'elif [ "$cmd1" = "issue" ] && [ "$cmd2" = "view" ]; then',
                        '    printf \'{"labels":[],"milestone":null}\\n\'',
                        'elif [ "$cmd1" = "label" ] && [ "$cmd2" = "list" ]; then',
                        '    printf \'[{"name":"glm-5.3","description":"Authored by glm-5.3"}]\\n\'',
                        'elif [ "$cmd1" = "label" ] && [ "$cmd2" = "create" ]; then',
                        '    echo label-create >> "$TEST_LABEL_LOG"',
                        '    exit 0',
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "list" ]; then',
                        "    printf '[]\\n'",
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "view" ]; then',
                        '    printf \'{"labels":[{"name":"glm-5.3"}],"milestone":null}\\n\'',
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "create" ]; then',
                        '    printf \'pr-write\\n\' >> "$TEST_EVENT_LOG"',
                        `    ${shSingleQuote(process.execPath)} -e ${shSingleQuote(prJsonScript)} -- "$@"`,
                        "    printf 'https://github.com/jcosta33/sourdaw/pull/88\\n'",
                        'elif [ "$cmd1" = "pr" ] && [ "$cmd2" = "edit" ]; then',
                        '    printf \'pr-write\\n\' >> "$TEST_EVENT_LOG"',
                        `    exec ${shSingleQuote(process.execPath)} -e ${shSingleQuote(prJsonScript)} -- "$@"`,
                        'else',
                        '    printf \'unexpected gh %s\\n\' "$*" >&2',
                        '    exit 1',
                        'fi',
                        '',
                    ].join('\n')
                );
                chmodSync(ghWrapper, 0o700);
                const launcherEnv = {
                    ...process.env,
                    PATH: `${bin}:${process.env.PATH ?? ''}`,
                    GIT_DIR: join(hostilePrimary, '.git'),
                    GIT_WORK_TREE: hostileLane,
                    TEST_LABEL_LOG: labelLog,
                    TEST_PUSH_LOG: pushLog,
                    TEST_MINT_LOG: mintLog,
                    TEST_EVENT_LOG: eventLog,
                    TEST_PR_LOG: pullRequestLog,
                };
                const beforeAmbiguousIssue = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['12', '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        launcherEnv
                    )
                ).toThrow(/expected exactly one locked author lane for issue #12/);
                // Every launcher run fetches origin/main exactly once before resolving its snapshot
                // (#4436) — a read of the remote the git shim records as a `fetch` event. The refusal
                // guarantee under test is that no authenticated write happened and that the refused
                // run performed only that one expected read, so the comparison strips exactly one
                // fetch per launcher run; mint, push, and pull-request events must still be none.
                const fetchCount = (logs: ReturnType<typeof snapshotLogs>) =>
                    logs.events.split('\n').filter((line) => line === 'fetch').length;
                const withoutSnapshotFetches = (logs: ReturnType<typeof snapshotLogs>) => ({
                    ...logs,
                    events: logs.events
                        .split('\n')
                        .filter((line) => line !== 'fetch')
                        .join('\n'),
                });
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeAmbiguousIssue));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeAmbiguousIssue)).toBe(1);
                const explicitTitle = 'fix(delivery): preserve explicit publisher titles';
                runTrustedLanePublish(
                    primary,
                    [
                        '--lane',
                        authorizedLane,
                        '--title',
                        explicitTitle,
                        '--summary',
                        DEFAULT_SUMMARY,
                        '--test',
                        TEST_INSTRUCTIONS,
                    ],
                    launcherEnv
                );

                expect(readFileSync(receiptPath)).toEqual(receiptBytes);
                expect(logLines(labelLog)).toEqual(['label-create']);
                const createdPullRequest = JSON.parse(logLines(pullRequestLog)[0]!) as string[];
                expect(createdPullRequest.slice(0, 2)).toEqual(['pr', 'create']);
                expect(createdPullRequest[createdPullRequest.indexOf('--title') + 1]).toBe(explicitTitle);

                expect(JSON.parse(readFileSync(mintLog, 'utf8').trim())).toEqual({
                    permissions: { contents: 'write', pull_requests: 'write', issues: 'write', workflows: 'write' },
                });
                const push = JSON.parse(readFileSync(pushLog, 'utf8').trim()) as { cwd: string; args: string[] };
                const pushedRefspec = push.args.find((arg) => arg.includes(':refs/heads/'));
                expect(realpathSync(push.cwd)).toBe(realpathSync(authorizedLane));
                expect(pushedRefspec?.split(':')[0]).toBe(authorizedHead);
                expect(pushedRefspec?.split(':')[1]).toBe('refs/heads/agent/12/authorized');
                expect(push.args.some((arg) => arg.endsWith(':refs/heads/agent/12/sibling'))).toBe(false);
                expect(push.args.some((arg) => arg.endsWith(':refs/heads/agent/12/hostile'))).toBe(false);
                expect(push.args).not.toContain('--force');
                expect(push.args).not.toContain('--force-with-lease');
                const events = readFileSync(eventLog, 'utf8').trim().split('\n');
                const mintEvent = events.indexOf('mint');
                const pushEvent = events.indexOf('push');
                const pullRequestWriteEvent = events.indexOf('pr-write');
                expect(events.indexOf('fetch')).toBeLessThan(mintEvent);
                expect(
                    events.filter((event, index) => event === 'fetch' && index > mintEvent && index < pushEvent)
                ).toHaveLength(2);
                expect(events[pushEvent - 1]).toBe('fetch');
                expect(
                    events.findIndex(
                        (event, index) => event === 'fetch' && index > pushEvent && index < pullRequestWriteEvent
                    )
                ).toBeGreaterThan(pushEvent);
                expect(events[pullRequestWriteEvent - 1]).toBe('fetch');
                const beforeForeignLock = snapshotLogs();
                expect(() => runTrustedLanePublish(primary, ['--lane', foreignIssueLane], launcherEnv)).toThrow(
                    /not inside a locked author lane/
                );
                const afterForeignLock = snapshotLogs();
                expect(withoutSnapshotFetches(afterForeignLock)).toEqual(withoutSnapshotFetches(beforeForeignLock));
                expect(fetchCount(afterForeignLock) - fetchCount(beforeForeignLock)).toBe(1);

                const beforeUnlockedLane = snapshotLogs();
                expect(() => runTrustedLanePublish(primary, ['--lane', unlockedIssueLane], launcherEnv)).toThrow(
                    /not inside a locked author lane/
                );
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeUnlockedLane));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeUnlockedLane)).toBe(1);

                const beforeWrongRepository = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(primary, ['--lane', authorizedLane], {
                        ...launcherEnv,
                        TEST_REPOSITORY: 'attacker/sourdaw',
                    })
                ).toThrow(/expected jcosta33\/sourdaw/);
                const afterWrongRepository = snapshotLogs();
                expect(afterWrongRepository.push).toBe(beforeWrongRepository.push);
                expect(afterWrongRepository.pullRequest).toBe(beforeWrongRepository.pullRequest);

                const changedBase = 'f'.repeat(40);
                const beforePrePushRace = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['--lane', authorizedLane, '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        {
                            ...launcherEnv,
                            TEST_BASE_SHA_SEQUENCE: [fixtureBase, fixtureBase, changedBase].join(' '),
                            TEST_BASE_SHA_COUNTER: join(fixtureRoot, 'pre-push-base-counter'),
                        }
                    )
                ).toThrow(
                    new RegExp(
                        `before the branch push.*agent/12/authorized.*${authorizedHead}.*` +
                            `${fixtureBase}.*${changedBase}.*No remote publication write.*` +
                            'protected pnpm lane:publish'
                    )
                );
                const afterPrePushRace = snapshotLogs();
                expect(afterPrePushRace.label).toBe(beforePrePushRace.label);
                expect(afterPrePushRace.push).toBe(beforePrePushRace.push);
                expect(afterPrePushRace.pullRequest).toBe(beforePrePushRace.pullRequest);

                const labelsBeforePostPushRace = readLog(labelLog);
                const pushesBeforePostPushRace = logLines(pushLog).length;
                const pullRequestsBeforePostPushRace = readLog(pullRequestLog);
                expect(() =>
                    runTrustedLanePublish(
                        primary,
                        ['--lane', authorizedLane, '--summary', DEFAULT_SUMMARY, '--test', TEST_INSTRUCTIONS],
                        {
                            ...launcherEnv,
                            TEST_BASE_SHA_SEQUENCE: [fixtureBase, fixtureBase, fixtureBase, changedBase].join(' '),
                            TEST_BASE_SHA_COUNTER: join(fixtureRoot, 'post-push-base-counter'),
                        }
                    )
                ).toThrow(
                    new RegExp(
                        `after the remote branch step.*agent/12/authorized.*${authorizedHead}.*` +
                            `${fixtureBase}.*${changedBase}.*pushed or confirmed the exact head.*stopped before label or pull request writes.*` +
                            'Before rerunning, reconcile the remote source ref and exact PR state, head and base.*' +
                            'stop on ambiguity'
                    )
                );
                expect(readLog(labelLog)).toBe(labelsBeforePostPushRace);
                expect(logLines(pushLog)).toHaveLength(pushesBeforePostPushRace + 1);
                expect(readLog(pullRequestLog)).toBe(pullRequestsBeforePostPushRace);

                const beforeNestedPath = snapshotLogs();
                expect(() =>
                    runTrustedLanePublish(primary, ['--lane', join(authorizedLane, '.github')], launcherEnv)
                ).toThrow(/--lane must name the exact author worktree root/);
                expect(withoutSnapshotFetches(snapshotLogs())).toEqual(withoutSnapshotFetches(beforeNestedPath));
                expect(fetchCount(snapshotLogs()) - fetchCount(beforeNestedPath)).toBe(1);
                expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            } finally {
                rmSync(fixtureRoot, { recursive: true, force: true });
            }
        },
        BOUNDARY_LAUNCHER_CALL_COUNT * TRUSTED_LAUNCHER_CALL_TIMEOUT_MS + LAUNCHER_FIXTURE_HEADROOM_MS
    );

    it('resolves the locked lane before requesting its diff-scoped publishing token', () => {
        const source = readFileSync(join(import.meta.dirname, '../publishLane.ts'), 'utf8');
        const cli = source.slice(source.indexOf('export async function runPublishLaneCli'));
        const resolveLane = cli.indexOf('resolveAuthorLane(parsed.issue, localWorktrees');
        const authenticate = cli.indexOf(
            'authenticatePublishingAuthor({\n        primaryRoot,\n        lane: { path: authenticationLane.path, branch: authenticationLane.branch },'
        );

        expect(resolveLane).toBeGreaterThanOrEqual(0);
        expect(authenticate).toBeGreaterThan(resolveLane);
        expect(cli).not.toMatch(/\bauthenticateRole\b/);
    });

    it.each(['pre-push', 'reference-transaction'])(
        'does not run a lane-controlled %s hook in the token-bearing Git child',
        (hookName) => {
            const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-hooks-'));
            const primary = join(fixtureRoot, 'primary');
            const lane = join(fixtureRoot, 'lane');
            const remote = join(fixtureRoot, 'remote.git');
            const hookMarker = join(fixtureRoot, 'hook-token');
            const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            let session: GhSession | undefined;
            try {
                initializeRepository(primary);
                writeFileSync(join(primary, 'base.txt'), 'base\n');
                fixtureGit(primary, ['add', 'base.txt']);
                fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: hook fixture base']);
                fixtureGit(primary, ['worktree', 'add', '-b', 'agent/12/hook-proof', lane]);

                mkdirSync(join(lane, '.githooks'));
                const hook = join(lane, '.githooks', hookName);
                writeFileSync(
                    hook,
                    `#!/bin/sh\nif [ -n "$GH_TOKEN" ]; then\n  printf '%s\\n' fixture-hook-ran > ${JSON.stringify(hookMarker)}\nfi\n`
                );
                chmodSync(hook, 0o700);
                fixtureGit(lane, ['add', `.githooks/${hookName}`]);
                fixtureGit(lane, ['commit', '--no-gpg-sign', '-m', `test: add hostile ${hookName} hook`]);
                const headSha = fixtureGit(lane, ['rev-parse', 'HEAD']);
                // Activate the lane hook only after fixture commits and notes are complete.
                fixtureGit(lane, ['notes', '--ref=ai', 'add', '-m', 'fixture authorship note', headSha]);
                const notesSha = fixtureGit(lane, ['rev-parse', 'refs/notes/ai']);
                fixtureGit(primary, ['config', 'core.hooksPath', '.githooks']);

                execFileSync(systemGit, ['init', '--bare', remote], {
                    cwd: fixtureRoot,
                    env: fixtureGitEnv(),
                    encoding: 'utf8',
                });
                fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
                session = createGhSession('ghs_hook_marker', { PATH: process.env.PATH });

                expect(existsSync(hookMarker)).toBe(false);
                shellPort(session, lane, primary, { git: githubStandInGit(fixtureRoot, remote), gh: 'gh' }).push(
                    lane,
                    'agent/12/hook-proof',
                    headSha
                );

                expect(existsSync(hookMarker)).toBe(false);
                expect(fixtureGit(remote, ['rev-parse', 'refs/heads/agent/12/hook-proof'])).toBe(headSha);
                expect(fixtureGit(lane, ['rev-parse', 'refs/notes/ai'])).toBe(notesSha);
                expect(fixtureGit(remote, ['for-each-ref', '--format=%(refname)', 'refs/notes/'])).toBe('');
                expect(fixtureGit(lane, ['for-each-ref', '--format=%(refname)', 'refs/agents/'])).toBe('');
            } finally {
                session?.dispose();
                rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        }
    );

    describe('source-only publication', () => {
        function notesFixture() {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lane-notes-'));
            const primary = join(root, 'primary');
            const peer = join(root, 'peer');
            const remote = join(root, 'remote.git');
            initializeRepository(primary);
            writeFileSync(join(primary, 'base.txt'), 'base\n');
            fixtureGit(primary, ['add', 'base.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: notes base']);
            const baseSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            writeFileSync(join(primary, 'lane.txt'), 'lane\n');
            fixtureGit(primary, ['add', 'lane.txt']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: notes lane']);
            const headSha = fixtureGit(primary, ['rev-parse', 'HEAD']);
            fixtureGit(root, ['init', '--bare', remote]);
            fixtureGit(primary, ['push', remote, `${headSha}:refs/heads/main`]);
            fixtureGit(root, ['clone', '--branch', 'main', remote, peer]);
            fixtureGit(peer, ['config', 'user.name', 'Peer']);
            fixtureGit(peer, ['config', 'user.email', 'peer@example.com']);
            fixtureGit(primary, ['config', `url.${remote}.insteadOf`, GITHUB_HTTPS_REMOTE]);
            const session = createGhSession('ghs_hook_marker', { PATH: process.env.PATH });
            const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
            const standIn = githubStandInGit(root, remote);
            const push = (git = standIn) =>
                shellPort(session, primary, primary, { git, gh: 'gh' }).push(primary, 'agent/12/notes-proof', headSha);
            const note = (repository: string, target: string, message: string) => {
                fixtureGit(repository, ['notes', '--ref=ai', 'add', '-m', message, target]);
                return fixtureGit(repository, ['rev-parse', 'refs/notes/ai']);
            };
            const seed = () => {
                const sha = note(primary, baseSha, 'shared note');
                fixtureGit(primary, ['push', remote, 'refs/notes/ai:refs/notes/ai']);
                fixtureGit(peer, ['fetch', remote, 'refs/notes/ai:refs/notes/ai']);
                return sha;
            };
            return {
                root,
                primary,
                peer,
                remote,
                systemGit: standIn,
                baseSha,
                headSha,
                push,
                note,
                seed,
                warnings,
                cleanup() {
                    warnings.mockRestore();
                    session.dispose();
                    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
                },
            };
        }

        it('publishes the exact source without creating absent local AI notes', () => {
            const f = notesFixture();
            try {
                f.push();
                expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(f.headSha);
                expect(fixtureGit(f.remote, ['for-each-ref', '--format=%(refname)', 'refs/notes/'])).toBe('');
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });

        it.each(['divergent', 'unreadable'])(
            'publishes only the exact source and leaves %s metadata untouched',
            (state) => {
                const f = notesFixture();
                try {
                    f.seed();
                    const remoteSha = f.note(f.peer, f.headSha, 'remote authorship note');
                    fixtureGit(f.peer, ['push', f.remote, 'refs/notes/ai:refs/notes/ai']);
                    let localSha = f.note(f.primary, f.headSha, 'local authorship note');
                    if (state === 'unreadable') {
                        localSha = fixtureGit(f.primary, ['hash-object', '-w', 'lane.txt']);
                        fixtureGit(f.primary, ['update-ref', 'refs/notes/ai', localSha]);
                    }
                    const commands = join(f.root, 'git-commands.jsonl');
                    const git = join(f.root, 'source-only-git');
                    writeFileSync(
                        git,
                        `#!/usr/bin/env node\nconst fs=require('node:fs');\nconst {spawnSync}=require('node:child_process');\nconst args=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(commands)},JSON.stringify(args)+'\\n');\nif(args.some(arg=>arg.includes('refs/notes/')||arg.includes('ai-notes'))) { console.error('metadata unavailable'); process.exit(23); }\nconst result=spawnSync(${JSON.stringify(f.systemGit)},args,{env:process.env,stdio:'inherit'});\nprocess.exit(result.status??1);\n`
                    );
                    chmodSync(git, 0o700);
                    f.push(git);
                    const invocations = readFileSync(commands, 'utf8')
                        .trim()
                        .split('\n')
                        .map((line) => JSON.parse(line) as string[]);
                    const pushes = invocations.filter((args) => args.includes('push'));
                    expect(pushes).toHaveLength(1);
                    expect(pushes[0]).toEqual(
                        expect.arrayContaining(['push', '--no-verify', `${f.headSha}:refs/heads/agent/12/notes-proof`])
                    );
                    expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(f.headSha);
                    expect(fixtureGit(f.remote, ['rev-parse', 'refs/notes/ai'])).toBe(remoteSha);
                    expect(fixtureGit(f.primary, ['rev-parse', 'refs/notes/ai'])).toBe(localSha);
                    expect(fixtureGit(f.primary, ['for-each-ref', '--format=%(refname)', 'refs/agents/'])).toBe('');
                    expect(f.warnings).not.toHaveBeenCalled();
                } finally {
                    f.cleanup();
                }
            }
        );

        it('refuses a non-fast-forward source push without replacing the remote branch', () => {
            const f = notesFixture();
            try {
                writeFileSync(join(f.peer, 'peer-only.txt'), 'peer-only\n');
                fixtureGit(f.peer, ['add', 'peer-only.txt']);
                fixtureGit(f.peer, ['commit', '--no-gpg-sign', '-m', 'test: advance remote source']);
                const peerHead = fixtureGit(f.peer, ['rev-parse', 'HEAD']);
                fixtureGit(f.peer, ['push', f.remote, `${peerHead}:refs/heads/agent/12/notes-proof`]);

                expect(() => f.push()).toThrow(/non-fast-forward|fetch first/);
                expect(fixtureGit(f.remote, ['rev-parse', 'refs/heads/agent/12/notes-proof'])).toBe(peerHead);
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });

        it('fails a rejected required source push', () => {
            const f = notesFixture();
            try {
                const localSha = f.note(f.primary, f.headSha, 'local authorship note');
                const hook = join(f.remote, 'hooks/pre-receive');
                writeFileSync(hook, '#!/bin/sh\necho source-rejected >&2\nexit 1\n');
                chmodSync(hook, 0o700);
                expect(() => f.push()).toThrow(/source-rejected/);
                expect(fixtureGit(f.remote, ['for-each-ref', '--format=%(refname)', 'refs/heads/agent/'])).toBe('');
                expect(fixtureGit(f.primary, ['rev-parse', 'refs/notes/ai'])).toBe(localSha);
                expect(f.warnings).not.toHaveBeenCalled();
            } finally {
                f.cleanup();
            }
        });
    });

    it('pushes without force, opens one PR, and prints the number', () => {
        const { port, calls, logs } = fakePort();

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls.some((call) => call.includes('--force'))).toBe(false);
        expect(calls.some((call) => call.includes('merge --auto'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
        expect(logs.at(-1)).toBe('88');
    });

    it('updates an existing open pull request instead of opening a second', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(publishLane(12, port)).toBe(41);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
        expect(calls).toContain('edit:41');
    });

    it('reports a conflicted head and its locally merged path, and still publishes', () => {
        // The defect this pins: a conflicted head gets no merge ref, so no `pull_request` run starts
        // and the required Gate check can never appear. The publish has already succeeded, so the
        // report must name the pull request, the head, why Gate cannot appear, and the path a real
        // trial merge conflicts on — without refusing and without touching the pull request.
        const head = '1'.repeat(40);
        const base = '2'.repeat(40);
        const { port, calls, logs } = fakePort({
            headSha: head,
            baseSha: base,
            mergeability: 'conflicting',
            conflictingPaths: ['src/modules/audio/engine.ts'],
        });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        const report = logs.join('\n');
        expect(report).toContain('pull request #88');
        expect(report).toContain(head);
        expect(report).toContain(base);
        expect(report).toContain('required Gate check cannot appear');
        expect(report).toContain('src/modules/audio/engine.ts');
        expect(calls).toContain(`conflicts:${base}:${head}`);
        expect(calls).toContain('push:agent/12/work');
        expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        expect(logs.at(-1)).toBe('88');
    });

    it('stays quiet about a mergeable head', () => {
        const { port, calls, logs } = fakePort({ mergeability: 'mergeable' });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('mergeability:88');
        expect(calls.some((call) => call.startsWith('conflicts:'))).toBe(false);
        // The uncertainty report also avoids the word `conflict`, so quiet must be observed against
        // every report this check can emit: any line mentioning mergeability is a report.
        expect(logs.some((line) => line.includes('mergeability'))).toBe(false);
        expect(logs.some((line) => line.includes('conflict'))).toBe(false);
        expect(logs.at(-1)).toBe('88');
    });

    it('reports an unknown mergeability as uncertainty, never as a conflict', () => {
        const { port, calls, logs } = fakePort({ mergeability: 'unknown' });

        expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('mergeability:88');
        expect(logs.some((line) => line.includes('not yet known'))).toBe(true);
        expect(logs.some((line) => line.includes('conflict'))).toBe(false);
        expect(calls.some((call) => call.startsWith('conflicts:'))).toBe(false);
    });

    it('refuses to open a pull request without explicit test instructions', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port)).toThrow(/requires --test <instructions>/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses to open a pull request without an explicit summary', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS)).toThrow(/requires --summary <text>/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses a dirty lane instead of committing it under an earlier commit subject', () => {
        const { port, calls } = fakePort({ dirty: true });

        expect(() => publishLane(12, port)).toThrow(
            /agent\/12\/work has uncommitted changes: commit them yourself with a conventional subject/
        );
        expect(calls).not.toContain('fetch');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('publishes a clean lane', () => {
        const { port, calls } = fakePort({ dirty: false });

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(calls).toContain('push:agent/12/work');
    });

    it('pushes the exact permission-classified head and refuses a changed HEAD', () => {
        const classifiedHead = 'a'.repeat(40);
        const authorization = {
            lanePath: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
            headSha: classifiedHead,
            baseSha: 'base',
            permissionClass: 'ordinary' as const,
        };
        const accepted = fakePort({ headSha: classifiedHead });

        publishLane(12, accepted.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization);
        expect(accepted.calls).toContain(`pushHead:${classifiedHead}`);

        const changed = fakePort({ headSha: 'b'.repeat(40) });
        expect(() =>
            publishLane(12, changed.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization)
        ).toThrow(/HEAD changed after its permission-scoped token was minted/);
        expect(changed.calls.some((call) => call.startsWith('push:'))).toBe(false);
    });

    it('refuses when origin/main changes after permission classification', () => {
        const authorization = {
            lanePath: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
            headSha: 'a'.repeat(40),
            baseSha: 'b'.repeat(40),
            permissionClass: 'ordinary' as const,
        };
        const { port, calls } = fakePort({ headSha: authorization.headSha, baseSha: 'c'.repeat(40) });

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, authorization)).toThrow(
            /origin\/main changed after its permission-scoped token was minted/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it('publishes a lane that is behind origin/main when it still has lane commits to publish', () => {
        const { port, calls } = fakePort({ dirty: false, ahead: 1, behind: 1, existing: 41 });

        expect(publishLane(12, port)).toBe(41);

        expect(calls).toContain('push:agent/12/work');
        expect(calls).toContain('edit:41');
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('names the resolved lane before it pushes or opens a pull request', () => {
        const { port, calls } = fakePort();

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        const receipt = calls.indexOf(`log:publishing ${ISSUE_LANE} on agent/12/work`);
        expect(receipt).toBeGreaterThanOrEqual(0);
        expect(receipt).toBeLessThan(calls.findIndex((call) => call.startsWith('push:')));
        expect(receipt).toBeLessThan(calls.findIndex((call) => call.startsWith('create:')));
    });

    it('writes Closes #<issue> into the body when an issue is given', () => {
        const { port, bodies } = fakePort();

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Closes #12');
        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}`);
        expect(bodies.at(-1)).not.toContain(`### 🎯 What does this PR do?\n${DEFAULT_SUBJECT}`);
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${TEST_INSTRUCTIONS}`);
    });

    it('takes Closes #<issue> from the lane branch when no issue argument is given', () => {
        const { port, calls, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: `${ISSUE_LANE}/scripts`,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('issueExists:12');
        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain('Closes #12');
    });

    it('refuses a branch-derived issue that does not exist before mutating the lane or pull request', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: ISSUE_LANE,
            issueExists: false,
        });

        expect(() => publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
            /issue #12 does not exist/
        );
        expect(calls).toContain('issueExists:12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:') || call.startsWith('edit:'))).toBe(false);
    });

    it('references a campaign issue without closing it', () => {
        const { port, bodies } = fakePort();

        publishLane(12, port, 'relates', TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('takes the related issue from the lane branch', () => {
        const { port, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree()],
            cwd: `${ISSUE_LANE}/scripts`,
        });

        publishLane(undefined, port, 'relates', TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(bodies.at(-1)).toContain('Related #12');
    });

    it('preserves Related on a later flagless update', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('preserves Closes on a later flagless update', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain('Closes #12');
        expect(bodies.at(-1)).not.toContain('Related #12');
    });

    it('recomposes the Related section from Closes on a flagless update whose existing body carries extra Related lines', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS).replace(
                'Closes #12',
                'Closes #12\nRelated #7\nRelated #9'
            ),
        });

        publishLane(12, port);

        const relatedSection = bodies.at(-1)?.split('### 📌 Related issues & additional notes\n')[1]?.trim();
        expect(relatedSection).toBe('Closes #12');
    });

    it('preserves existing additional prose notes on flagless and --relates updates', () => {
        const notes = [
            'Evidence summary:',
            '  - Observed sample peak stayed below -1.2 dBFS.',
            '    - Nested detail stays indented.',
            '',
            '<!-- review-anchor:evidence -->',
        ].join('\n');
        const existingBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related issues & additional notes\nCloses #12\n\n${notes}\n`;

        const flagless = fakePort({ existing: 41, existingBody });
        publishLane(12, flagless.port);
        const firstComposed = flagless.bodies.at(-1);
        expect(firstComposed).toBe(existingBody);

        const repeat = fakePort({ existing: 41, existingBody: firstComposed });
        publishLane(12, repeat.port);
        expect(repeat.bodies.at(-1)).toBe(firstComposed);

        const relates = fakePort({ existing: 41, existingBody });
        publishLane(12, relates.port, 'relates');
        expect(relates.bodies.at(-1)).toBe(existingBody.replace('Closes #12', 'Related #12'));

        const updatedSummary = 'Preserve evidence notes across every body recomposition.';
        const updatedTest = 'Re-publish an existing pull request and verify its notes stay intact.';
        const replaced = fakePort({ existing: 41, existingBody });
        publishLane(12, replaced.port, 'relates', updatedTest, updatedSummary);
        expect(replaced.bodies.at(-1)).toBe(
            `### 🎯 What does this PR do?\n${updatedSummary}\n\n` +
                `### 🧪 How to test\n${updatedTest}\n\n` +
                `### 📌 Related issues & additional notes\nRelated #12\n\n${notes}\n`
        );
    });

    it('preserves additional notes on issueless updates and legacy Related tickets headings', () => {
        const notes = 'Audit note:\n  - Retained across update.';
        const issuelessBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related issues & additional notes\nNone.\n\n${notes}\n`;
        const issueless = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: issuelessBody,
        });
        publishLane(undefined, issueless.port);
        expect(issueless.bodies.at(-1)).toBe(issuelessBody);

        const legacyBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
            `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
            `### 📌 Related tickets & additional notes\nCloses #12\n\n${notes}\n`;
        const legacy = fakePort({ existing: 41, existingBody: legacyBody });
        publishLane(12, legacy.port);
        expect(legacy.bodies.at(-1)).toBe(
            legacyBody.replace('### 📌 Related tickets & additional notes', '### 📌 Related issues & additional notes')
        );
    });

    it('refuses an oversized existing PR body with additional notes before any remote mutation', () => {
        const longSummary = `Summary detail: ${'Keep complete evidence context. '.repeat(16)}`.trim();
        const longTest =
            `Verification steps: ${'Inspect the published pull-request body carefully. '.repeat(14)}`.trim();
        const noteBody = `Evidence log:\n${'Measured steady output across repeated passes.\n'.repeat(75)}`.trimEnd();
        const existingBody =
            `### 🎯 What does this PR do?\n${longSummary}\n\n` +
            `### 🧪 How to test\n${longTest}\n\n` +
            `### 📌 Related tickets & additional notes\nCloses #12\n\n${noteBody}\n`;
        const originalBytes = Buffer.byteLength(existingBody, 'utf8');
        expect(originalBytes).toBeGreaterThan(4000);
        expect(originalBytes).toBeLessThan(5200);

        for (const relationship of [undefined, 'relates'] as const) {
            const { port, calls } = fakePort({ existing: 41, existingBody });
            expect(() => publishLane(12, port, relationship)).toThrow(/4000 bytes.*PR comment/s);
            expect(calls.some((call) => /^(?:push:|create:|edit:|label:|metaEdit:|projectEdit:)/.test(call))).toBe(
                false
            );
        }

        const shortened = fakePort({ existing: 41, existingBody });
        const shortSummary = 'Compact summary preserving notes.';
        const shortTest = 'Inspect the PR body and confirm all notes remain.';
        publishLane(12, shortened.port, 'relates', shortTest, shortSummary);
        const written = shortened.bodies.at(-1) ?? '';
        expect(Buffer.byteLength(written, 'utf8')).toBeLessThanOrEqual(4000);
        expect(written).toContain(`Related #12\n\n${noteBody}\n`);
    });

    it.each([
        [
            'preamble before What',
            `Stray preamble\n\n### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n### 📌 Related issues & additional notes\nCloses #12\n`,
            undefined,
            undefined,
            undefined,
            /unsupported preamble/,
        ],
        [
            'non-None retired Screenshots content',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 🖼️ Screenshots\nKeep this caption.\n\n### 📌 Related issues & additional notes\nCloses #12\n`,
            undefined,
            undefined,
            undefined,
            /content under retired/,
        ],
        [
            'missing Related section with explicit flags',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n### 🧪 How to test\n${TEST_INSTRUCTIONS}\n`,
            'relates',
            TEST_INSTRUCTIONS,
            DEFAULT_SUMMARY,
            /exactly one Related issues section/,
        ],
        [
            'foreign closing keyword inside notes on --relates',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nRelated #12\nCloses #99\n`,
            'relates',
            undefined,
            undefined,
            /unexpected issue-closing references/,
        ],
        [
            'inline template heading inside Related notes',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nCloses #12\n\nMention \`### 🎯 What does this PR do?\` here.\n`,
            undefined,
            undefined,
            undefined,
            /unsupported content after Related issues section/,
        ],
        [
            'fenced Related line inside Related notes',
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n` +
                `### 🧪 How to test\n${TEST_INSTRUCTIONS}\n\n` +
                `### 📌 Related issues & additional notes\nCloses #12\n\n\`\`\`text\nRelated #7\n\`\`\`\n`,
            undefined,
            undefined,
            undefined,
            /canonical issue relationship/,
        ],
    ] as const)(
        'refuses unsupported existing body (%s) before any remote mutation',
        (_label, existingBody, relationship, testInstructions, summary, pattern) => {
            const { port, calls } = fakePort({ existing: 41, existingBody });
            expect(() => publishLane(12, port, relationship, testInstructions, summary)).toThrow(pattern);
            expect(calls.some((call) => /^(?:push:|create:|edit:|label:|metaEdit:|projectEdit:)/.test(call))).toBe(
                false
            );
        }
    );

    it('skips recovering a relationship from a body naming a different issue when --relates is explicit', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(7, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        publishLane(12, port, 'relates');

        const relatedSection = bodies.at(-1)?.split('### 📌 Related issues & additional notes\n')[1]?.trim();
        expect(relatedSection).toBe('Related #12');
    });

    it('still refuses that same body on a flagless update, which must recover the lane-issue relationship', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingBody: composePublishBody(7, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS, 'relates'),
        });

        expect(() => publishLane(12, port)).toThrow('pull-request body must contain exactly one relationship to #12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('preserves valid existing test instructions when --test is omitted', () => {
        const existingInstructions = 'Open the settings panel and confirm the new control is visible.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, existingInstructions),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${existingInstructions}`);
    });

    it('preserves a valid existing What section when --summary is omitted', () => {
        const existingSummary = 'Name each authored change so reviewers can see who wrote it.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, existingSummary, TEST_INSTRUCTIONS),
        });

        publishLane(12, port);

        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${existingSummary}`);
        expect(bodies.at(-1)).not.toContain(DEFAULT_SUMMARY);
    });

    it('updates existing test instructions when --test is supplied', () => {
        const updatedInstructions = 'Run the publisher CLI and confirm the updated instructions appear.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, undefined, updatedInstructions);

        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${updatedInstructions}`);
        expect(bodies.at(-1)).not.toContain(TEST_INSTRUCTIONS);
    });

    it('publishes a product-scope change when --test contains command-like prose', () => {
        const { port, calls, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('publishes a product-scope change whose --test teaches an observable step', () => {
        const { port, calls, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
        const observable = 'Open the arrangement view and confirm the new clip handle renders.';

        expect(publishLane(12, port, undefined, observable, DEFAULT_SUMMARY)).toBe(88);

        expect(calls).toContain('push:agent/12/work');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${observable}`);
    });

    describe('screenshots in --test', () => {
        const attachment = 'https://github.com/user-attachments/assets/12345678-1234-4abc-89ab-123456789abc';
        const screenshot = `![Mixer showing output meters for the tracks Kick and CI.](${attachment})`;
        const pastedScreenshot = `<img width="540" alt="Mixer output meters" src="${attachment}">`;
        const instructions = [
            '1. Open the mixer and confirm the left and right output meters are visible.',
            '',
            `   ${screenshot}`,
            '',
            '2. Start playback and confirm both meters move.',
        ].join('\n');

        it('publishes an attachment with its alt text and placement intact', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

            expect(publishLane(12, port, undefined, instructions, DEFAULT_SUMMARY)).toBe(88);

            expect(bodies.at(-1)).toContain(
                `### 🧪 How to test\n${instructions}\n\n### 📌 Related issues & additional notes`
            );
        });

        it.each([
            ['Markdown', instructions],
            ['HTML from GitHub paste', instructions.replace(screenshot, pastedScreenshot)],
        ])('preserves an existing %s screenshot when --test is omitted', (_format, savedInstructions) => {
            const { port, bodies } = fakePort({
                existing: 41,
                existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, savedInstructions),
                changedPaths: [PRODUCT_SCOPE_PATH],
            });

            expect(publishLane(12, port)).toBe(41);

            expect(bodies.at(-1)).toContain(
                `### 🧪 How to test\n${savedInstructions}\n\n### 📌 Related issues & additional notes`
            );
        });

        it.each([
            ['numbered list', `1. ![Mixer output meters](${attachment})\n2. ![Track controls](${attachment})`],
            ['linked image', `[![Mixer output meters](${attachment})](${attachment})`],
        ])('refuses an image-only %s before any branch push', (_format, imagesOnly) => {
            const { port, calls } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });

            expect(() => publishLane(12, port, undefined, imagesOnly, DEFAULT_SUMMARY)).toThrow(/written test steps/);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('preserves ordinary links and quoted examples in its written steps', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps =
                'Open the [mixer](https://example.org/help/mixer) and confirm the track named `![Lead](lead.png)` appears.';

            expect(publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toBe(88);

            expect(bodies.at(-1)).toContain(steps);
        });

        it('accepts a valid screenshot alongside written steps that mention a command', () => {
            const { port, bodies } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps = `\`pnpm typecheck\` ${screenshot}`;

            expect(publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toBe(88);
            expect(bodies.at(-1)).toContain(steps);
        });

        it.each([
            ['empty alt text', `![](${attachment})`],
            ['HTML from GitHub paste', pastedScreenshot],
            ['a Markdown reference', `![Mixer output meters][mixer]\n\n[mixer]: ${attachment}`],
            ['an external image host', '![Output meters](https://example.org/meter.png)'],
            [
                'a host that resembles GitHub',
                `![Output meters](${attachment.replace('github.com', 'github.com.example.org')})`,
            ],
        ])('refuses a screenshot with %s before any branch push', (_case, image) => {
            const { port, calls } = fakePort({ changedPaths: [PRODUCT_SCOPE_PATH] });
            const steps = `Open the mixer and confirm both meters appear.\n\n${image}`;

            expect(() => publishLane(12, port, undefined, steps, DEFAULT_SUMMARY)).toThrow(
                /alt text.*GitHub attachment URL/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });
    });

    it('accepts an explicit command-like --test on a product-scope update of an existing pull request', () => {
        const { port, calls, bodies } = fakePort({ existing: 41, changedPaths: [PRODUCT_SCOPE_PATH] });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('preserves a body verbatim through a product-scope update without re-judging it', () => {
        // The preserved body is command-only on purpose: keying the gate on the resolved value
        // instead of the flag would re-judge it and redden this update, which must succeed with
        // the in-flight pull request's How-to-test carried through untouched.
        const { port, calls, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, COMMAND_ONLY_TEST),
            changedPaths: [PRODUCT_SCOPE_PATH],
        });

        expect(publishLane(12, port)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain(`### 🧪 How to test\n${COMMAND_ONLY_TEST}`);
    });

    it('drops the retired Screenshots block when it re-composes an older body', () => {
        const preservedTest = 'Open the arrangement view and confirm the new clip handle renders.';
        const legacyBody =
            `### 🎯 What does this PR do?\n${DEFAULT_SUMMARY}\n\n### 🧪 How to test\n${preservedTest}\n\n` +
            '### 🖼️ Screenshots\nNone.\n\n### 📌 Related issues & additional notes\nCloses #12\n';
        const { port, calls, bodies } = fakePort({ existing: 41, existingBody: legacyBody });
        const summary = 'Keep VCS identity records so every authored change names its writer.';

        expect(publishLane(12, port, undefined, undefined, summary)).toBe(41);

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toBe(
            `### 🎯 What does this PR do?\n${summary}\n\n### 🧪 How to test\n${preservedTest}\n\n` +
                '### 📌 Related issues & additional notes\nCloses #12\n'
        );
    });

    it('pins the product-scope prefix inventory the gate classifies by', () => {
        expect([...PRODUCT_SCOPE_PREFIXES]).toEqual(PRODUCT_SCOPE_PREFIXES_UNDER_TEST);
    });

    it('skips the gate for test files under a product tree', () => {
        const { port, calls } = fakePort({
            changedPaths: [
                { path: 'src/modules/AiRuntime/x.spec.ts', group: 'tests', added: 1, deleted: 0, binary: false },
            ],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/12/work');
    });

    it('skips the gate for docs under a product tree', () => {
        const { port, calls } = fakePort({
            changedPaths: [{ path: 'electron/README.md', group: 'docs', added: 1, deleted: 0, binary: false }],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/12/work');
    });

    it('publishes a command-only --test when a rename touches no product tree on either side', () => {
        const { port } = fakePort({
            changedPaths: [
                {
                    path: 'src/utils/relay.ts',
                    group: 'handwritten',
                    added: 2,
                    deleted: 1,
                    binary: false,
                    previous: { path: 'src/helpers/relay.ts', group: 'handwritten' },
                },
            ],
        });

        expect(publishLane(12, port, undefined, COMMAND_ONLY_TEST, DEFAULT_SUMMARY)).toBe(88);
    });

    it('fires the gate on an unedited rename’s product source, and not on its destination alone', () => {
        const moved: ReviewChangedPath = {
            path: 'scripts/router.ts',
            group: 'handwritten',
            added: 0,
            deleted: 0,
            binary: false,
            previous: { path: 'electron/ipc/router.ts', group: 'handwritten' },
        };

        expect(isProductScopeChange([moved])).toBe(true);
        // The destination-only view of the same record must not fire: the source path is what the
        // fix adds, so this contrast is what a reverted fix reddens.
        expect(isProductScopeChange([{ ...moved, previous: undefined }])).toBe(false);
    });

    it('updates the existing What section when --summary is supplied', () => {
        const updatedSummary = 'Describe the change for a teammate who was not in the session.';
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, undefined, undefined, updatedSummary);

        expect(bodies.at(-1)).toContain(`### 🎯 What does this PR do?\n${updatedSummary}`);
        expect(bodies.at(-1)).not.toContain(DEFAULT_SUMMARY);
    });

    it('changes a valid existing relationship only when requested', () => {
        const { port, bodies } = fakePort({
            existing: 41,
            existingBody: composePublishBody(12, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(12, port, 'relates');

        expect(bodies.at(-1)).toContain('Related #12');
        expect(bodies.at(-1)).not.toContain('Closes #12');
    });

    it('validates existing state before an explicit relationship change', () => {
        const { port, calls } = fakePort({ existing: 41, existingBody: 'None.' });

        // --relates is explicit, so nothing recovers a relationship from this body; the update
        // still needs a valid existing How-to-test section to fill in the omitted --test flag.
        expect(() => publishLane(12, port, 'relates')).toThrow(/is missing: ### 🧪 How to test/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('validates existing state before a flagless update', () => {
        const { port, calls } = fakePort({ existing: 41, existingBody: null });

        expect(() => publishLane(12, port)).toThrow(/body is unreadable/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('refuses an existing pull request whose title is unreadable', () => {
        const { port, calls } = fakePort({ existing: 41, existingTitle: null });

        expect(() => publishLane(12, port)).toThrow(/title is unreadable/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('rejects mixed None and issue relationships before mutation', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingBody: '### 📌 Related issues & additional notes\nNone.\nCloses #12',
        });

        expect(() => publishLane(12, port)).toThrow(/exactly one relationship/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('validates an existing issueless pull request', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: '### 📌 Related issues & additional notes\nCloses #12',
        });

        expect(() => publishLane(undefined, port)).toThrow(/issueless pull-request body/);
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('preserves None on a later issueless update', () => {
        const { port, bodies } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
        });

        publishLane(undefined, port);

        expect(bodies.at(-1)).toContain('### 📌 Related issues & additional notes\nNone.');
        expect(bodies.at(-1)).not.toContain('Closes #');
        expect(bodies.at(-1)).not.toContain('Related #');
    });

    it('rejects --relates on an issueless lane', () => {
        const { port } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
        });

        expect(() => publishLane(undefined, port, 'relates')).toThrow(/requires an issue lane/);
    });

    it('publishes the lane it is standing in even when other author lanes exist', () => {
        const { port, calls, bodies, logs } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: CLEANUP_LANE,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/cleanup');
        expect(calls.some((call) => call.startsWith('issueExists:'))).toBe(false);
        expect(bodies.at(-1)).not.toContain('Closes #');
        expect(bodies.at(-1)).toContain('### 📌 Related issues & additional notes\nNone.');
        expect(logs.at(-1)).toBe('88');
    });

    it('resolves the lane from a nested subdirectory of the lane', () => {
        const { port, calls } = fakePort({
            trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
            cwd: `${CLEANUP_LANE}/scripts/__tests__`,
        });

        expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
        expect(calls).toContain('push:agent/cleanup');
    });

    it('never matches a lane whose path is only a string prefix of the cwd', () => {
        const foo = worktree({ path: '/repo/.agents/worktrees/agent--foo', branch: 'agent/foo' });
        const fooTwo = worktree({ path: '/repo/.agents/worktrees/agent--foo-2', branch: 'agent/foo-2' });

        expect(resolveAuthorLane(undefined, [foo, fooTwo], '/repo/.agents/worktrees/agent--foo-2')).toEqual({
            path: '/repo/.agents/worktrees/agent--foo-2',
            branch: 'agent/foo-2',
            legacy: false,
        });
        expect(() => resolveAuthorLane(undefined, [foo], '/repo/.agents/worktrees/agent--foo-2')).toThrow(
            /not inside a locked author lane/
        );
    });

    it('picks the innermost lane when one author lane is nested inside another', () => {
        const outer = worktree({ path: '/repo/.agents/worktrees/agent--foo', branch: 'agent/foo' });
        const inner = worktree({ path: '/repo/.agents/worktrees/agent--foo/inner', branch: 'agent/inner' });

        expect(resolveAuthorLane(undefined, [outer, inner], '/repo/.agents/worktrees/agent--foo/inner/src')).toEqual({
            path: '/repo/.agents/worktrees/agent--foo/inner',
            branch: 'agent/inner',
            legacy: false,
        });
    });

    it('measures lane depth on the canonical paths, not the recorded spellings', () => {
        const resolver = (path: string) => (path === '/w' || path.startsWith('/w/') ? `/private${path}` : path);
        const outer = worktree({ path: '/private/w/a', branch: 'agent/outer' });
        const inner = worktree({ path: '/w/a/i', branch: 'agent/inner' });

        expect(resolveAuthorLane(undefined, [outer, inner], '/w/a/i/src', resolver)).toEqual({
            path: '/w/a/i',
            branch: 'agent/inner',
            legacy: false,
        });
    });

    it.each([
        ['there is no locked author lane at all', [] as PublishWorktree[], PRIMARY_ROOT],
        ['the cwd is the primary root', otherAuthorLanes(), PRIMARY_ROOT],
        ['the cwd is outside every lane', otherAuthorLanes(), '/elsewhere/checkout'],
        [
            'the cwd is inside a worktree locked by someone else',
            [
                ...otherAuthorLanes(),
                worktree({
                    path: '/repo/.agents/worktrees/collab-sync-state',
                    branch: 'collab/sync',
                    lockReason: 'active:collab-lane-3',
                }),
            ],
            '/repo/.agents/worktrees/collab-sync-state',
        ],
    ])('refuses to publish without an issue when %s', (_case, trees, cwd) => {
        const { port, calls } = fakePort({ trees, cwd });

        expect(() => publishLane(undefined, port)).toThrow(
            /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses to publish without an issue when the cwd is inside an unlocked worktree with an open pull request', () => {
        // An open pull request alone must never grant push authority: `locked` is the other half
        // of the legacy-candidacy gate, and dropping it would let an unlocked worktree fall to
        // `legacyLockMigrationMessage`, which hands out `git worktree unlock`/`lock` for a
        // worktree that was never locked and never an author lane — the exact misdirection this
        // gate exists to prevent.
        const trees = [
            ...otherAuthorLanes(),
            worktree({
                path: '/repo/.agents/worktrees/scratch',
                branch: 'scratch',
                locked: false,
                lockReason: undefined,
            }),
        ];
        const { port, calls } = fakePort({ trees, cwd: '/repo/.agents/worktrees/scratch', existing: 99 });

        const message = refusalMessage(() => publishLane(undefined, port));
        expect(message).toMatch(
            /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
        );
        expect(message).not.toContain('git worktree unlock');
        expect(message).not.toContain('git worktree lock');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('refuses an author-locked, off-convention branch with no open pull request, naming the branch', () => {
        // Correctly locked (AUTHOR_LOCK_REASON) but off-convention, e.g. a hand-locked release
        // branch or a not-yet-published legacy lane: proves the lock alone is not enough, the open
        // pull request is the actual gate.
        const trees = [...otherAuthorLanes(), worktree({ path: '/repo/release-1-2', branch: 'release/1.2' })];

        expect(() => resolveAuthorLane(undefined, trees, '/repo/release-1-2')).toThrow(/release\/1\.2/);
        expect(() => resolveAuthorLane(undefined, trees, '/repo/release-1-2')).toThrow(/no open pull request/);
    });

    it('resolves symlinked paths on both sides before comparing', () => {
        const resolver = (path: string) => (path.startsWith('/var/') ? `/private${path}` : path);
        const trees = [
            worktree({ path: '/var/lanes/agent--cleanup', branch: 'agent/cleanup' }),
            worktree({ path: '/private/var/lanes/agent--other', branch: 'agent/other' }),
        ];

        expect(resolveAuthorLane(undefined, trees, '/var/lanes/agent--cleanup/scripts', resolver)).toEqual({
            path: '/var/lanes/agent--cleanup',
            branch: 'agent/cleanup',
            legacy: false,
        });
        expect(resolveAuthorLane(undefined, trees, '/private/var/lanes/agent--cleanup', resolver)).toEqual({
            path: '/var/lanes/agent--cleanup',
            branch: 'agent/cleanup',
            legacy: false,
        });
    });

    it('makes a relative lane path absolute before resolving symlinks', () => {
        const laneAbsolute = resolve('lanes/agent--relative');
        const resolver = (path: string) => (path === laneAbsolute ? `${laneAbsolute}-real` : path);
        const trees = [worktree({ path: 'lanes/agent--relative', branch: 'agent/relative' })];

        expect(resolveAuthorLane(undefined, trees, `${laneAbsolute}-real/src`, resolver)).toEqual({
            path: 'lanes/agent--relative',
            branch: 'agent/relative',
            legacy: false,
        });
    });

    it('resolves a supplied issue by branch prefix without consulting the cwd', () => {
        const trees = [...otherAuthorLanes(), worktree()];

        expect(resolveAuthorLane(12, trees, PRIMARY_ROOT)).toEqual({
            path: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
        });
        expect(resolveAuthorLane(12, trees, '/elsewhere/checkout')).toEqual({
            path: ISSUE_LANE,
            branch: 'agent/12/work',
            legacy: false,
        });
        expect(() =>
            resolveAuthorLane(2237, [...trees, worktree({ branch: 'agent/2237/second' })], PRIMARY_ROOT)
        ).toThrow(/expected exactly one locked author lane for issue #2237/);
    });

    it('refuses a supplied issue that does not exist and touches nothing first', () => {
        const { port, calls } = fakePort({ issueExists: false, dirty: true });

        expect(() => publishLane(12, port)).toThrow(/issue #12 does not exist in jcosta33\/sourdaw/);
        expect(calls).toContain('issueExists:12');
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('reads issue existence from the gh api exit status, not from stdout alone', () => {
        expect(issueLookupArgs(12)).toEqual([
            'api',
            'repos/jcosta33/sourdaw/issues/12',
            '--jq',
            '{number: .number, isPullRequest: (has("pull_request"))}',
        ]);
        const found = issueExistsFromLookup(12, {
            status: 0,
            stdout: '{"number":12,"isPullRequest":false}\n',
            stderr: '',
        });
        expect(found).toBe(true);
        expect(issueExistsFromLookup(12, { status: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })).toBe(false);
        expect(() =>
            issueExistsFromLookup(12, { status: 1, stdout: '', stderr: 'gh: Bad credentials (HTTP 401)' })
        ).toThrow(/Bad credentials/);
    });

    it('looks the issue up with a token-bearing gh that starts outside the primary checkout', () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), 'sourdaw-issue-lookup-')));
        try {
            const primary = join(root, 'primary');
            const record = join(root, 'record');
            const gh = join(root, 'bin', 'gh');
            mkdirSync(primary);
            mkdirSync(dirname(gh));
            fixtureGit(primary, ['init', '-q', '-b', 'main']);
            writeFileSync(
                gh,
                [
                    '#!/bin/sh',
                    `printf '%s\\n' "$(pwd -P)" "$(git rev-parse --show-toplevel 2>/dev/null)" > ${JSON.stringify(record)}`,
                    `printf '{"number":12,"isPullRequest":false}\\n'`,
                    '',
                ].join('\n')
            );
            chmodSync(gh, 0o755);
            // Composed at runtime: the pull-request secret scan matches token-shaped literals in source.
            const token = ['ghs', 'issue', 'lookup', 'sentinel'].join('_');

            const session: GhSession = {
                configDir: join(root, 'app'),
                env: { PATH: process.env.PATH, GH_TOKEN: token },
                dispose: () => {},
            };

            const found = shellPort(session, primary, primary, { git: 'git', gh }).issueExists(12);

            const [cwd, toplevel] = readFileSync(record, 'utf8').split('\n');
            expect(found).toBe(true);
            expect(cwd).not.toBe(primary);
            expect(toplevel).toBe('');
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses a pull-request number, which the issues endpoint resolves just as happily', () => {
        expect(() =>
            issueExistsFromLookup(2254, { status: 0, stdout: '{"number":2254,"isPullRequest":true}\n', stderr: '' })
        ).toThrow(/#2254 in jcosta33\/sourdaw is a pull request, not an issue/);
    });

    it('uses the lane subject as the pull-request title', () => {
        const { port, calls } = fakePort({ subject: 'feat(foo): bar' });

        publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

        expect(calls.some((call) => call.includes('feat(foo): bar'))).toBe(true);
    });

    it('does not retitle an existing pull request when the lane subject changes', () => {
        const { port, calls } = fakePort({
            existing: 41,
            subject: 'feat(foo): a later commit',
        });

        publishLane(12, port);

        expect(calls).toContain('edit:41');
        expect(calls).toContain('editKeys:body');
        expect(calls.some((call) => call.includes('feat(foo): a later commit'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

    it('uses an explicit conventional title on creation', () => {
        const { port, calls } = fakePort({ subject: 'test(foo): add regression coverage' });

        publishLane(
            12,
            port,
            undefined,
            TEST_INSTRUCTIONS,
            DEFAULT_SUMMARY,
            undefined,
            undefined,
            'fix(foo): preserve the intended behavior'
        );

        expect(calls).toContain('create:agent/12/work:fix(foo): preserve the intended behavior:closes');
    });

    it('explicitly corrects an existing title through the body update port', () => {
        const { port, calls } = fakePort({ existing: 41 });
        const update = vi.spyOn(port, 'updatePullRequest');

        publishLane(
            12,
            port,
            undefined,
            undefined,
            undefined,
            undefined,
            undefined,
            'fix(foo): preserve the intended behavior'
        );

        expect(update).toHaveBeenCalledWith(41, {
            title: 'fix(foo): preserve the intended behavior',
            body: composePublishBody(
                12,
                'fix(foo): preserve the intended behavior',
                DEFAULT_SUMMARY,
                TEST_INSTRUCTIONS
            ),
        });
        expect(calls).toContain('editKeys:body,title');
    });

    it('refuses an invalid explicit title before any publication write', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() => publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'WIP')).toThrow(
            /pull-request title is not conventional/
        );

        expect(calls.some((call) => /^(push:|edit:|create:|label:|saveModel:|metaEdit:)/.test(call))).toBe(false);
    });

    it('checks a replacement summary against the explicit title before writing', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() =>
            publishLane(
                12,
                port,
                undefined,
                undefined,
                'preserve the intended behavior',
                undefined,
                undefined,
                'fix(foo): preserve the intended behavior'
            )
        ).toThrow(/What section repeats the title/);

        expect(calls.some((call) => /^(push:|edit:|create:)/.test(call))).toBe(false);
    });

    it('derives labels and the branch warning from the explicitly corrected title', () => {
        const { port, calls, logs } = fakePort({
            trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingTitle: 'feat(foo): add knob',
            existingBody: composePublishBody(undefined, 'feat(foo): add knob', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            subject: 'docs(foo): explain knob',
            currentMetadata: { labels: [] },
        });

        publishLane(undefined, port, undefined, undefined, undefined, undefined, undefined, 'fix(foo): tighten knob');

        expect(calls).toContain('metaEdit:41:glm-5.3,bug:-:-');
        expect(logs.find((line) => line.startsWith('warning:'))).toContain('fix(foo): tighten knob');
        expect(calls.some((call) => call.includes('enhancement'))).toBe(false);
    });

    it.each(['constructor: x', 'feat: x\nCloses #1', 'WIP retitled by hand'])(
        'refuses an existing pull request retitled to the non-conventional %j before anything is written',
        (existingTitle) => {
            const { port, calls } = fakePort({
                trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle,
                existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            });

            expect(() => publishLane(undefined, port)).toThrow(
                `existing pull-request title ${JSON.stringify(existingTitle)} is not conventional; ` +
                    'pass --title "<conventional-subject>" to replace it'
            );
            expect(calls.some((call) => /^(push:|edit:|create:|meta)/.test(call))).toBe(false);
        }
    );

    it('replaces a non-conventional existing title with an explicit --title and publishes', () => {
        const { port, calls } = fakePort({
            trees: [worktree({ path: CLEANUP_LANE, branch: 'docs/cleanup' })],
            cwd: CLEANUP_LANE,
            existing: 41,
            existingTitle: 'constructor: x',
            existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            subject: 'docs(foo): explain knob',
            currentMetadata: { labels: [] },
        });

        expect(
            publishLane(
                undefined,
                port,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                'docs(foo): explain knob'
            )
        ).toBe(41);

        expect(calls).toContain('push:docs/cleanup');
        expect(calls).toContain('edit:41');
        expect(calls).toContain('metaEdit:41:glm-5.3,documentation:-:-');
    });

    it('refuses an explicit --title carrying a newline before anything is written', () => {
        const { port, calls } = fakePort({ existing: 41 });

        expect(() =>
            publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'feat: x\nCloses #1')
        ).toThrow(/pull-request title is not conventional/);
        expect(calls.some((call) => /^(push:|edit:|create:|meta)/.test(call))).toBe(false);
    });

    describe('titles that name a closing target', () => {
        const NOTHING_WRITTEN = /^(push:|edit:|create:|meta|saveModel)/;

        it('refuses an explicit --title closing the lane issue at parse and at publish', () => {
            expect(() => parsePublishLaneArgs(['12', '--title', 'fix: CLOSES #12'])).toThrow(
                /pull-request title carries an issue-closing reference \("CLOSES #12"\)/
            );
            const { port, calls } = fakePort({ existing: 41 });

            expect(() =>
                publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'fix: CLOSES #12')
            ).toThrow(/carries an issue-closing reference \("CLOSES #12"\)/);
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });

        it('refuses a rerun that would keep an existing title naming a closing URL', () => {
            const { port, calls } = fakePort({
                existing: 41,
                existingTitle: 'fix: resolves https://github.com/o/r/issues/999',
            });

            expect(() => publishLane(12, port)).toThrow(
                /existing pull-request title "fix: resolves https:\/\/github\.com\/o\/r\/issues\/999" carries an issue-closing reference/
            );
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });

        it('replaces an existing closing title with an explicit --title and publishes', () => {
            const { port, calls } = fakePort({ existing: 41, existingTitle: 'fix: closes #999' });

            expect(
                publishLane(12, port, undefined, undefined, undefined, undefined, undefined, 'fix: repair the knob')
            ).toBe(41);
            expect(calls).toContain('push:agent/12/work');
        });

        it('refuses a first publish whose newest lane subject names a closing target', () => {
            const { port, calls } = fakePort({ subject: 'fix: Fixes owner/repo#999' });

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /pull-request title carries an issue-closing reference \("Fixes owner\/repo#999"\)/
            );
            expect(calls.some((call) => NOTHING_WRITTEN.test(call))).toBe(false);
        });
    });

    it('checks a later --summary against the existing GitHub title, not the newest commit subject', () => {
        const { port, calls, bodies } = fakePort({
            existing: 41,
            existingTitle: DEFAULT_SUBJECT,
            subject: 'feat(foo): a later commit',
        });

        publishLane(12, port, undefined, undefined, 'a later commit');

        expect(calls).toContain('edit:41');
        expect(bodies.at(-1)).toContain('### 🎯 What does this PR do?\na later commit');
    });

    it('refuses a later --summary that repeats the existing GitHub title', () => {
        const { port, calls } = fakePort({
            existing: 41,
            existingTitle: DEFAULT_SUBJECT,
            subject: 'feat(foo): a later commit',
        });

        expect(() => publishLane(12, port, undefined, undefined, 'add identities')).toThrow(
            /What section repeats the title/
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
    });

    it('refuses a summary containing an unexpected closing reference naming the offending phrase and rule', () => {
        const { port, calls } = fakePort();

        expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, 'Addresses defect (closes #2174)')).toThrow(
            'pull-request body contains unexpected issue-closing references ("closes #2174"). ' +
                'GitHub closing keywords (close, fix, resolve #<issue>) in pull-request descriptions auto-close issues on merge; ' +
                'remove the keyword from prose or rephrase.'
        );
        expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
    });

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

    it('parses porcelain worktrees and argv', () => {
        const parsed = parsePublishWorktrees(
            'worktree /repo\0HEAD root\0branch refs/heads/main\0\0worktree /lane\0HEAD head\0branch refs/heads/agent/12/work\0locked active:sourdaw-author\0\0'
        );
        expect(parsed[1]).toEqual({
            path: '/lane',
            branch: 'agent/12/work',
            locked: true,
            lockReason: AUTHOR_LOCK_REASON,
        });
        expect(parsePublishLaneArgs(['12'])).toEqual({ issue: 12, help: false });
        expect(parsePublishLaneArgs(['12', '--relates'])).toEqual({ issue: 12, relationship: 'relates', help: false });
        expect(parsePublishLaneArgs(['--lane', CLEANUP_LANE, '--relates'])).toEqual({
            lanePath: CLEANUP_LANE,
            relationship: 'relates',
            help: false,
        });
        expect(parsePublishLaneArgs(['--test', TEST_INSTRUCTIONS, '12', '--relates'])).toEqual({
            issue: 12,
            relationship: 'relates',
            testInstructions: TEST_INSTRUCTIONS,
            help: false,
        });
        expect(parsePublishLaneArgs(['--summary', DEFAULT_SUMMARY, '12', '--test', TEST_INSTRUCTIONS])).toEqual({
            issue: 12,
            summary: DEFAULT_SUMMARY,
            testInstructions: TEST_INSTRUCTIONS,
            help: false,
        });
        expect(parsePublishLaneArgs(['--relates'])).toEqual({ relationship: 'relates', help: false });
        expect(parsePublishLaneArgs(['12', '--model', 'GLM-5.3', '--milestone', 'v1.2'])).toEqual({
            issue: 12,
            model: 'glm-5.3',
            milestone: 'v1.2',
            help: false,
        });
        expect(parsePublishLaneArgs(['12', '--project', 'Roadmap'])).toEqual({
            issue: 12,
            projects: ['Roadmap'],
            help: false,
        });
        expect(
            parsePublishLaneArgs([
                '12',
                '--model',
                'GLM-5.3',
                '--milestone',
                'v1.2',
                '--project',
                'Roadmap',
                '--project',
                'Backlog',
            ])
        ).toEqual({
            issue: 12,
            model: 'glm-5.3',
            milestone: 'v1.2',
            projects: ['Roadmap', 'Backlog'],
            help: false,
        });
        expect(parsePublishLaneArgs(['--project', 'Roadmap', '--project', 'Roadmap'])).toEqual({
            projects: ['Roadmap'],
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--project'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--project', '--label'])).toThrow(/usage/);
        expect(parsePublishLaneArgs(['12', '--label', 'bug', '--label', 'ENHANCEMENT', '--label', 'bug'])).toEqual({
            issue: 12,
            labels: ['bug', 'ENHANCEMENT'],
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--label'])).toThrow(/usage/);
        expect(parsePublishLaneArgs([])).toEqual({ help: false });
        expect(parsePublishLaneArgs(['--help'])).toEqual({ help: true });
        expect(() => parsePublishLaneArgs(['12', '13'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--relates', '--relates'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--test'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--test', TEST_INSTRUCTIONS, '--test', TEST_INSTRUCTIONS])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--summary'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['--summary', DEFAULT_SUMMARY, '--summary', DEFAULT_SUMMARY])).toThrow(
            /usage/
        );
        expect(() => parsePublishLaneArgs(['--lane', 'relative/lane'])).toThrow(/absolute path/);
        expect(() => parsePublishLaneArgs(['12', '--lane', CLEANUP_LANE])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['beat'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm 5.3'])).toThrow(
            /--model must be the lowercase public name of the model itself/
        );
        expect(() => parsePublishLaneArgs(['12', '--model', 'builtin:glm-5.3'])).toThrow(
            /dropping only deployment-routing prefixes and date-snapshot suffixes/
        );
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm_5.3'])).toThrow(
            /--model must be the lowercase public name of the model itself/
        );
        expect(parsePublishLaneArgs(['12', '--model', 'GLM-5.3-Flash'])).toEqual({
            issue: 12,
            model: 'glm-5.3-flash',
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--model'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--model', 'glm-5.3', '--model', 'kimi-k2.5'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--milestone', 'v1.2', '--milestone', 'v1.3'])).toThrow(/usage/);
    });

    it('prints the --test guidance under the usage line on --help', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        let lines: string[] = [];
        try {
            await expect(runPublishLaneCli(['--help'])).resolves.toBe(0);
            lines = log.mock.calls.map((call) => call.map((part) => String(part)).join(' '));
        } finally {
            log.mockRestore();
        }

        expect(lines[0]).toBe(PUBLISH_LANE_USAGE.replace('usage:', 'Usage:'));
        expect(lines).toContain(PUBLISH_LANE_TEST_GUIDANCE);
        // The guidance derives its tree list from PRODUCT_SCOPE_PREFIXES, so this containment is
        // content-level: dropping a tree from the interpolation reddens here without restating
        // the literals beside the constant.
        const guidance = lines.find((line) => line.includes('product-scope')) ?? '';
        for (const prefix of PRODUCT_SCOPE_PREFIXES_UNDER_TEST) {
            expect(guidance).toContain(prefix);
        }
    });

    it('carries the selected lane path into the port for explicit path resolution', () => {
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const here = import.meta.dirname;

        expect(here).not.toBe(resolvePrimaryRoot(undefined, here));
        expect(shellPort(session, here).cwd()).toBe(here);
        expect(shellPort(session).cwd()).toBe(process.cwd());
    });

    /** A fake `gh` that only logs its token and argv per call; its cases need no stdout. */
    function realGhHarness(root: string): {
        ghPath: string;
        readEntries: () => { token: string; args: string[] }[];
    } {
        const log = join(root, 'gh.log');
        const ghPath = join(root, 'gh');
        writeFileSync(
            ghPath,
            '#!/usr/bin/env node\n' +
                "import { appendFileSync } from 'node:fs';\n" +
                'const args = process.argv.slice(2);\n' +
                `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');\n`
        );
        chmodSync(ghPath, 0o700);
        return {
            ghPath,
            readEntries: () =>
                readFileSync(log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line) as { token: string; args: string[] }),
        };
    }

    /**
     * The regression this pins is a real merge commit, so it is measured against real git history:
     * a fake port can only prove which port member `publishLane` calls, never what the git command
     * behind it answers. The merge subject is the one that reached `main` through pull request
     * #2281, and the `main` commit is dated after the lane commit so a walk that leaves the
     * `origin/main..HEAD` range picks it up.
     */
    it('takes the subject from the newest lane commit, never a merge or an origin/main commit', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-lane-subject-'));
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const git = (args: string[], date = '2026-01-01T00:00:00') =>
            execFileSync('git', args, {
                cwd: repository,
                encoding: 'utf8',
                env: fixtureGitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
            }).trim();
        const commit = (file: string, message: string, date: string) => {
            writeFileSync(join(repository, file), `${message}\n`);
            git(['add', '-A'], date);
            git(['commit', '--no-gpg-sign', '-m', message], date);
        };
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            commit('base.txt', 'chore(fixture): base', '2026-01-01T00:00:00');
            const base = git(['rev-parse', 'HEAD']);
            git(['checkout', '-b', 'agent/12/work']);
            commit('lane.txt', 'feat(issue): add milestone and project support', '2026-01-01T00:01:00');
            git(['checkout', 'main']);
            commit('main.txt', 'docs(main): a commit the lane merely merged in', '2026-01-01T00:05:00');
            git(['update-ref', 'refs/remotes/origin/main', git(['rev-parse', 'main'])]);
            git(['checkout', 'agent/12/work']);
            const mergeSubject = 'chore(build): merge main into the tracker metadata lane';
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', mergeSubject], '2026-01-01T00:10:00');

            expect(git(['log', '-1', '--format=%s'])).toBe(mergeSubject);
            expect(
                shellPort(session, repository).laneSubject(repository, git(['rev-parse', 'origin/main']), 'HEAD', [])
            ).toBe('feat(issue): add milestone and project support');

            git(['checkout', '-b', 'agent/13/merge-only', base]);
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', mergeSubject], '2026-01-01T00:11:00');
            expect(git(['rev-list', '--count', 'origin/main..HEAD'])).toBe('1');
            expect(
                shellPort(session, repository).laneSubject(repository, git(['rev-parse', 'origin/main']), 'HEAD', [])
            ).toBeUndefined();
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('creates a landed stack child title from its own commit despite a later-dated inherited parent repair', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-stacked-lane-subject-'));
        const session: GhSession = { configDir: '/tmp/sourdaw-gh', env: {}, dispose: () => undefined };
        const git = (args: string[], date = '2026-01-01T00:00:00') =>
            execFileSync('git', args, {
                cwd: repository,
                encoding: 'utf8',
                env: fixtureGitEnv({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }),
            }).trim();
        const commit = (file: string, message: string, date: string) => {
            writeFileSync(join(repository, file), `${message}\n`);
            git(['add', file], date);
            git(['commit', '--no-gpg-sign', '-m', message], date);
        };
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            commit('base.txt', 'chore(fixture): base', '2026-01-01T00:00:00');
            git(['checkout', '-b', 'parent']);
            commit('parent.txt', 'fix(parent): initial work', '2026-01-01T00:01:00');
            git(['checkout', '-b', 'child']);
            commit('child.txt', 'fix(child): serialize review publication', '2026-01-01T00:02:00');
            git(['checkout', 'parent']);
            commit('repair.txt', 'fix(parent): later review repair', '2026-01-01T00:05:00');
            const parentHead = git(['rev-parse', 'HEAD']);
            git(['checkout', 'main']);
            git(['merge', '--squash', 'parent']);
            git(['commit', '--no-gpg-sign', '-m', 'fix(parent): landed parent'], '2026-01-01T00:06:00');
            const main = git(['rev-parse', 'HEAD']);
            git(['checkout', 'child']);
            git(['merge', '--no-ff', '--no-gpg-sign', 'parent', '-m', 'chore: sync parent'], '2026-01-01T00:07:00');
            git(['merge', '--no-ff', '--no-gpg-sign', 'main', '-m', 'chore: sync landed main'], '2026-01-01T00:08:00');
            const head = git(['rev-parse', 'HEAD']);
            expect(git(['log', '-1', '--format=%s', '--no-merges', `${main}..${head}`])).toBe(
                'fix(parent): later review repair'
            );

            const { port } = fakePort({ baseSha: main, headSha: head });
            port.laneSubject = (_lane, base, currentHead, excluded) =>
                shellPort(session, repository).laneSubject(repository, base, currentHead, excluded);
            port.stackBase = () => ({
                branch: 'main',
                head: main,
                parentNumber: 11,
                parentState: 'MERGED',
                parentHead,
            });
            let createdTitle: string | undefined;
            port.createPullRequest = (input) => {
                createdTitle = input.title;
                return 88;
            };
            port.existingOpenPullRequest = () =>
                createdTitle === undefined
                    ? undefined
                    : {
                          number: 88,
                          title: createdTitle,
                          body: '',
                          baseRefName: 'main',
                          headRefOid: head,
                      };

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(createdTitle).toBe('fix(child): serialize review publication');
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The conflict report must name paths a real merge actually conflicts on, so this measures the
     * port's own `git merge-tree` against real history: a fake can prove only that the report prints
     * what it is handed, never that the hand-off is a trial merge rather than a guess or a list.
     */
    it('derives conflicting paths from a real trial merge in the lane', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-trial-merge-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        const write = (file: string, content: string) => writeFileSync(join(repository, file), content);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            write('conflicted.txt', 'base\n');
            write('untouched.txt', 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);

            git(['checkout', '-b', 'agent/12/work']);
            write('conflicted.txt', 'lane\n');
            write('lane-only.txt', 'lane\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(fixture): lane change']);
            const head = git(['rev-parse', 'HEAD']);

            git(['checkout', 'main']);
            write('conflicted.txt', 'main\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'fix(fixture): main change']);
            const base = git(['rev-parse', 'HEAD']);

            const port = shellPort(session, repository);
            expect(port.conflictingPaths(repository, base, head)).toEqual(['conflicted.txt']);
            // A clean trial merge names nothing, so the report can never invent a path from it.
            expect(port.conflictingPaths(repository, base, base)).toEqual([]);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The classification the `--test` gate consumes must come from the repository, not a guess, so
     * this measures the port's own numstat read against a real commit: a fake can prove only which
     * port member is called, never that a `src/modules/` change classifies as product scope.
     */
    it('classifies a real lane commit touching src/modules as product scope', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-paths-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'engine.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const engine = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): fixture product change']);

            const paths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');

            expect(paths).toContainEqual({
                path: moduleFile,
                group: 'handwritten',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(paths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The defect #4743 closes, measured against a real rename commit: a numstat rename record
     * carries the source beside the destination, and the port must hand both to the gate. Moving a
     * product file out of src/components/ fires the gate exactly as deleting it would, even though
     * the destination src/app/ is not a product tree — keeping only the destination hid the source
     * and let a command-only --test through.
     */
    it('classifies a real rename out of a product tree as product scope through its source path', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-renamed-paths-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            // The 40-line product file sits at the base commit, so the rename source exists in the
            // gate's base tree and detection can pair it with the moved destination (#4743).
            const meterLines = Array.from({ length: 40 }, (_, line) => `const line${line} = ${line};`);
            const moduleFile = join('src/components', 'Meter.tsx');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), `${meterLines.join('\n')}\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const movedFile = 'src/app/Meter.tsx';
            mkdirSync(join(repository, dirname(movedFile)), { recursive: true });
            git(['mv', moduleFile, movedFile]);
            writeFileSync(join(repository, movedFile), `${meterLines.join('\n')}\nexport const meter = 1;\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'refactor(meter): move the meter out of components']);

            const paths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');

            expect(paths).toEqual([
                {
                    path: movedFile,
                    group: 'handwritten',
                    added: 1,
                    deleted: 0,
                    binary: false,
                    previous: { path: moduleFile, group: 'handwritten' },
                },
            ]);
            expect(isProductScopeChange(paths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The lane-root half of the classification, unpinnable while both real-git fixtures share one
     * root: the gate must read the LANE's .gitattributes, like reportDiff, so a lane that marks its
     * own product-tree file linguist-generated keeps the gate silent even when an alternative root
     * (the primary checkout, say) without that marking would classify the same numstat handwritten.
     */
    it('classifies generated markings from the lane root, not an alternative root', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lane-attributes-'));
        const alternativeRoot = mkdtempSync(join(tmpdir(), 'sourdaw-publish-alt-attributes-'));
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'generated.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const generated = 1;\n');
            writeFileSync(join(repository, '.gitattributes'), `${moduleFile} linguist-generated=true\n`);
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): fixture generated product change']);

            const lanePaths = shellPort(session, repository).changedPaths(repository, base, 'HEAD');
            expect(lanePaths).toContainEqual({
                path: moduleFile,
                group: 'generated',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(lanePaths)).toBe(false);

            const alternativePaths = changedReviewPaths(
                alternativeRoot,
                Buffer.from(git(['diff', '--numstat', '-z', `${base}...HEAD`]))
            );
            expect(alternativePaths).toContainEqual({
                path: moduleFile,
                group: 'handwritten',
                added: 1,
                deleted: 0,
                binary: false,
            });
            expect(isProductScopeChange(alternativePaths)).toBe(true);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            rmSync(alternativeRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The two-dot mutation this pins: diffing against main's moving tip instead of the merge base
     * answers the extra src/modules deletion entry main's advance produced — which the toEqual
     * below catches, and which would fabricate product scope — instead of the lane's own scripts
     * change. The merge-base range must see exactly that change and, because a scripts path is
     * never product scope, must classify the lane as not firing the gate, whatever product paths
     * unrelated main movement carries. The port carries a distinct primary root whose
     * .gitattributes marks the lane's own file generated, so substituting the primary root for the
     * lane in the classification reddens the handwritten expectation instead of passing vacuously.
     */
    it('classifies a scripts-only lane by its merge base, never by advanced main', () => {
        const repository = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-range-'));
        const primary = mkdtempSync(join(tmpdir(), 'sourdaw-publish-changed-primary-'));
        writeFileSync(join(primary, '.gitattributes'), 'scripts/fixture.ts linguist-generated=true\n');
        const session: GhSession = {
            configDir: '/tmp/sourdaw-gh',
            env: { PATH: process.env.PATH, ...HERMETIC_GIT_CONFIG },
            dispose: () => undefined,
        };
        const git = (args: string[]) => fixtureGit(repository, args);
        try {
            git(['init', '-b', 'main']);
            git(['config', 'user.name', 'Fixture']);
            git(['config', 'user.email', 'fixture@example.com']);
            writeFileSync(join(repository, 'base.txt'), 'base\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(fixture): base']);
            const base = git(['rev-parse', 'HEAD']);

            git(['checkout', '-b', 'agent/12/scripts']);
            mkdirSync(join(repository, 'scripts'), { recursive: true });
            writeFileSync(join(repository, 'scripts', 'fixture.ts'), 'export const fixture = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'chore(scripts): fixture lane change']);
            const laneHead = git(['rev-parse', 'HEAD']);

            git(['checkout', 'main']);
            const moduleFile = join(PRODUCT_SCOPE_PREFIXES[0], 'foo.ts');
            mkdirSync(join(repository, dirname(moduleFile)), { recursive: true });
            writeFileSync(join(repository, moduleFile), 'export const foo = 1;\n');
            git(['add', '-A']);
            git(['commit', '--no-gpg-sign', '-m', 'feat(audio): unrelated main movement']);
            const mainTip = git(['rev-parse', 'HEAD']);

            const paths = shellPort(session, repository, primary).changedPaths(repository, mainTip, laneHead);

            // The merge-base view is the lane's own change alone, so the product path main gained
            // never reaches the classification — a two-dot revert answers two records here, the
            // scripts/fixture.ts addition and that same src/modules deletion entry, and the toEqual
            // catches both. The lane's own root has no .gitattributes, so the entry stays
            // handwritten: a primary-root substitution would answer generated.
            expect(paths).toEqual([
                { path: 'scripts/fixture.ts', group: 'handwritten', added: 1, deleted: 0, binary: false },
            ]);
            expect(isProductScopeChange(paths)).toBe(false);
            expect(git(['merge-base', mainTip, laneHead])).toBe(base);
        } finally {
            rmSync(repository, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            rmSync(primary, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    /**
     * The read itself must not conflate "no ref for the branch" with "could not read the remote":
     * a fake port can only hand `publishLane` a pre-classified answer, so the classification of the
     * raw `ls-remote --heads` output is pinned here against the real port, with a git shim answering
     * the listing. The empty case is the guard the regression mutates.
     */
    describe('remote-tip read', () => {
        const REMOTE_HEAD_CASES: Array<[string, string, RemoteBranchRead]> = [
            ['an entirely empty listing', '', { kind: 'unreadable' }],
            ['a listing that lacks the branch', `${'f'.repeat(40)}\trefs/heads/main\n`, { kind: 'absent' }],
            [
                'a listing that names the branch',
                `${'a'.repeat(40)}\trefs/heads/agent/12/work\n`,
                { kind: 'present', sha: 'a'.repeat(40) },
            ],
        ];

        function remoteReadPort(output: string): { port: PublishLanePort; root: string } {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-lsremote-'));
            const configDir = join(root, 'config');
            mkdirSync(configDir, { recursive: true });
            const gitShim = join(root, 'git');
            writeFileSync(
                gitShim,
                '#!/usr/bin/env node\n' +
                    'const args = process.argv.slice(2);\n' +
                    "if (args.includes('ls-remote')) { process.stdout.write(process.env.TEST_LS_REMOTE_OUTPUT ?? ''); process.exit(0); }\n" +
                    `if (args.includes('--git-path')) { process.stdout.write(${JSON.stringify(join(root, 'objects'))}); process.exit(0); }\n` +
                    "if (args.includes('--show-object-format')) { process.stdout.write('sha1'); process.exit(0); }\n" +
                    "if (args.includes('for-each-ref')) { process.exit(0); }\n" +
                    "console.error('unexpected git ' + args.join(' ')); process.exit(1);\n"
            );
            chmodSync(gitShim, 0o700);
            const session: GhSession = {
                configDir,
                env: githubChildEnv('ghs_fixture', configDir, {
                    PATH: process.env.PATH,
                    TEST_LS_REMOTE_OUTPUT: output,
                }),
                dispose: () => {},
            };
            return { port: shellPort(session, root, root, { git: gitShim, gh: 'gh' }), root };
        }

        it.each(REMOTE_HEAD_CASES)('reads %s', (_case, output, expected) => {
            const { port, root } = remoteReadPort(output);
            try {
                expect(port.remoteBranchSha('agent/12/work')).toEqual(expected);
            } finally {
                rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        });
    });

    it('requests headRefName, isCrossRepository, the title, and the body the update path must preserve', () => {
        expect(existingOpenPullRequestArgs('agent/12/work')).toEqual([
            'pr',
            'list',
            '--repo',
            'jcosta33/sourdaw',
            '--head',
            'agent/12/work',
            '--state',
            'open',
            '--json',
            'number,headRefName,isCrossRepository,title,body,baseRefName,headRefOid',
        ]);
        expect(existingOpenPullRequestArgs('agent/12/work').join(' ')).not.toContain('jcosta33:agent');
    });

    it('edits an existing pull request body without sending a title', () => {
        expect(updatePullRequestArgs(41, 'body text')).toEqual([
            'pr',
            'edit',
            '41',
            '--repo',
            'jcosta33/sourdaw',
            '--body',
            'body text',
        ]);
        expect(updatePullRequestArgs(41, 'body text')).not.toContain('--title');
    });

    it('sends an explicit title with the native body edit', () => {
        expect(updatePullRequestArgs(41, 'body text', 'fix(foo): correct title')).toEqual([
            'pr',
            'edit',
            '41',
            '--repo',
            'jcosta33/sourdaw',
            '--body',
            'body text',
            '--title',
            'fix(foo): correct title',
        ]);
    });

    it('carries an explicit correction to the title edit under the author session', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-title-edit-'));
        const app = createGhSession('app-title-edit-marker', { PATH: process.env.PATH });
        try {
            const { ghPath, readEntries } = realGhHarness(root);
            const port = shellPort(app, root, root, { git: 'git', gh: ghPath });

            port.updatePullRequest(41, { body: 'body text', title: 'fix(foo): correct title' });
            port.updatePullRequest(41, { body: 'preserved title' });

            expect(readEntries()).toEqual([
                {
                    token: 'app-title-edit-marker',
                    args: [
                        'pr',
                        'edit',
                        '41',
                        '--repo',
                        'jcosta33/sourdaw',
                        '--body',
                        'body text',
                        '--title',
                        'fix(foo): correct title',
                    ],
                },
                {
                    token: 'app-title-edit-marker',
                    args: ['pr', 'edit', '41', '--repo', 'jcosta33/sourdaw', '--body', 'preserved title'],
                },
            ]);
        } finally {
            app.dispose();
            rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });

    it('parses one explicit conventional title and refuses missing, duplicate or invalid titles', () => {
        expect(parsePublishLaneArgs(['12', '--title', 'fix(foo): correct title'])).toEqual({
            issue: 12,
            title: 'fix(foo): correct title',
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--title'])).toThrow(/usage/);
        expect(() => parsePublishLaneArgs(['12', '--title', 'fix(foo): first', '--title', 'fix(foo): second'])).toThrow(
            /usage/
        );
        expect(() => parsePublishLaneArgs(['12', '--title', 'WIP'])).toThrow(/pull-request title is not conventional/);
    });

    it('reads live mergeability from the pull request with only the field it needs', () => {
        expect(pullRequestMergeabilityArgs(88)).toEqual([
            'pr',
            'view',
            '88',
            '--repo',
            'jcosta33/sourdaw',
            '--json',
            'mergeable',
        ]);
    });

    describe('matchingOpenPullRequest', () => {
        function row(overrides: Partial<OpenPullRequestRow> = {}): OpenPullRequestRow {
            return {
                number: 41,
                headRefName: 'agent/12/work',
                isCrossRepository: false,
                title: 'feat(vcs): add identities',
                body: '### 📌 Related issues & additional notes\nCloses #12',
                ...overrides,
            };
        }

        it('accepts an exact same-repo head match, and carries its title and body forward', () => {
            expect(matchingOpenPullRequest([row()], 'agent/12/work')).toEqual({
                number: 41,
                headRefName: 'agent/12/work',
                isCrossRepository: false,
                title: 'feat(vcs): add identities',
                body: '### 📌 Related issues & additional notes\nCloses #12',
            });
        });

        it('rejects a longer branch name that merely starts with the queried one', () => {
            // Neither `--head` nor `gh`'s matching is documented as exact vs. prefix; the gate must
            // not depend on that. A pull request open on `agent/12/work-extra` must never authorize
            // a push targeting `agent/12/work`.
            expect(
                matchingOpenPullRequest([row({ headRefName: 'agent/12/work-extra' })], 'agent/12/work')
            ).toBeUndefined();
        });

        it('rejects a cross-repository pull request with the identical head name', () => {
            // `--repo` scopes the base repository, not the head repository, so a fork can open a
            // pull request whose head branch happens to share the exact same name.
            expect(matchingOpenPullRequest([row({ isCrossRepository: true })], 'agent/12/work')).toBeUndefined();
        });

        it('still refuses more than one matching open pull request', () => {
            expect(() => matchingOpenPullRequest([row(), row({ number: 42 })], 'agent/12/work')).toThrow(
                /agent\/12\/work has more than one open pull request/
            );
        });
    });

    describe('typed lane branches', () => {
        const TYPED_ISSUE_LANE = '/repo/.agents/worktrees/fix-5573-dont-save-discards-after-load';
        const TYPED_ISSUELESS_LANE = '/repo/.agents/worktrees/docs--five-live-lanes';
        const typedIssue = () => worktree({ path: TYPED_ISSUE_LANE, branch: 'fix/5573/dont-save-discards-after-load' });
        const typedIssueless = () => worktree({ path: TYPED_ISSUELESS_LANE, branch: 'docs/five-live-lanes' });

        it.each([
            ['fix/5573/dont-save-discards-after-load', 5573],
            ['feat/12/work', 12],
            ['agent/5535/overdub-rows-are-one-undo-step', 5535],
            ['agent/4944/nightly-secret-scan-bacteria-fingerprint', 4944],
            ['docs/five-live-lanes', undefined],
            ['agent/cleanup', undefined],
            ['fix/12-beat', undefined],
            ['fix/proof-metering-bs1770-2039', undefined],
            ['hotfix/12/beat', undefined],
            ['style/12/beat', undefined],
        ])('binds %s to issue %s from the issue segment alone', (branch, issue) => {
            expect(laneIssueNumber(branch)).toBe(issue);
        });

        it('resolves a supplied issue to the one typed lane carrying that issue segment', () => {
            const trees = [...otherAuthorLanes(), typedIssue(), typedIssueless()];

            expect(resolveAuthorLane(5573, trees, PRIMARY_ROOT)).toEqual({
                path: TYPED_ISSUE_LANE,
                branch: 'fix/5573/dont-save-discards-after-load',
                legacy: false,
            });
        });

        it('resolves a typed lane and an agent/ lane for the same issue as two matches, never one', () => {
            const trees = [
                typedIssue(),
                worktree({ path: '/repo/.agents/worktrees/agent-5573-old', branch: 'agent/5573/old' }),
            ];

            expect(() => resolveAuthorLane(5573, trees, PRIMARY_ROOT)).toThrow(
                /expected exactly one locked author lane for issue #5573/
            );
        });

        it('never matches an issue by string prefix across types, digits or an issueless slug', () => {
            const trees = [
                worktree({ path: '/repo/.agents/worktrees/a', branch: 'fix/55730/other' }),
                worktree({ path: '/repo/.agents/worktrees/b', branch: 'fix/5573-other' }),
                worktree({ path: '/repo/.agents/worktrees/c', branch: 'hotfix/5573/other' }),
                worktree({ path: '/repo/.agents/worktrees/d', branch: 'style/5573/other' }),
            ];

            expect(() => resolveAuthorLane(5573, trees, PRIMARY_ROOT)).toThrow(/expected exactly one locked author/);
        });

        it('resolves an issueless typed lane from inside it, beside typed and agent/ lanes', () => {
            const trees = [...otherAuthorLanes(), typedIssue(), typedIssueless()];

            expect(resolveAuthorLane(undefined, trees, `${TYPED_ISSUELESS_LANE}/scripts`)).toEqual({
                path: TYPED_ISSUELESS_LANE,
                branch: 'docs/five-live-lanes',
                legacy: false,
            });
        });

        it('treats a typed branch as a conforming lane, not a legacy one, even with no open pull request', () => {
            const trees = [typedIssueless()];

            expect(resolveAuthorLane(undefined, trees, TYPED_ISSUELESS_LANE, undefined, () => false)).toEqual({
                path: TYPED_ISSUELESS_LANE,
                branch: 'docs/five-live-lanes',
                legacy: false,
            });
        });

        it.each(['style/thing', 'Fix/thing', 'fix/Thing', 'fix//thing', 'fix/12/34', 'fix/a/b/c', 'fix/thing\n'])(
            'does not resolve a locked worktree on the malformed branch %j as a conforming lane',
            (branch) => {
                const trees = [worktree({ path: '/repo/.agents/worktrees/odd', branch })];

                expect(() => resolveAuthorLane(undefined, trees, '/repo/.agents/worktrees/odd')).toThrow(
                    /no open pull request|not inside a locked author lane/
                );
            }
        );

        it('publishes a typed issue lane with Closes #<issue> taken from the issue segment', () => {
            const { port, calls, bodies } = fakePort({
                trees: [typedIssue()],
                cwd: `${TYPED_ISSUE_LANE}/scripts`,
                subject: 'fix(save): keep discards after load',
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls).toContain('issueExists:5573');
            expect(calls).toContain('push:fix/5573/dont-save-discards-after-load');
            expect(bodies.at(-1)).toContain('Closes #5573');
        });

        it('publishes a typed issueless lane with no issue reference', () => {
            const { port, calls, bodies } = fakePort({
                trees: [typedIssueless()],
                cwd: TYPED_ISSUELESS_LANE,
                subject: 'docs(delivery): five live lanes',
            });

            publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(calls).toContain('push:docs/five-live-lanes');
            expect(calls.some((call) => call.startsWith('issueExists:'))).toBe(false);
            expect(bodies.at(-1)).toContain('### 📌 Related issues & additional notes\nNone.');
        });

        it('warns, without refusing, when the newest commit type differs from the branch type', () => {
            const { port, calls, logs } = fakePort({
                trees: [typedIssueless()],
                cwd: TYPED_ISSUELESS_LANE,
                subject: 'chore(delivery): restamp',
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            const warning = logs.find((line) => line.startsWith('warning:'));
            expect(warning).toMatch(/docs\/five-live-lanes/);
            expect(warning).toMatch(/docs/);
            expect(warning).toMatch(/chore/);
            expect(calls).toContain('push:docs/five-live-lanes');
            expect(calls.indexOf(`log:${warning}`)).toBeLessThan(calls.findIndex((call) => call.startsWith('push:')));
        });

        it('stays silent when the commit type matches the branch type, and for agent/ branches', () => {
            const matching = fakePort({
                trees: [typedIssueless()],
                cwd: TYPED_ISSUELESS_LANE,
                subject: 'docs(delivery): five live lanes',
            });
            publishLane(undefined, matching.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);
            expect(matching.logs.some((line) => line.startsWith('warning:'))).toBe(false);

            const legacy = fakePort({ subject: 'fix(delivery): anything' });
            publishLane(12, legacy.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);
            expect(legacy.logs.some((line) => line.startsWith('warning:'))).toBe(false);
        });

        it('compares the branch type with the frozen title of an existing pull request', () => {
            const { port, logs } = fakePort({
                trees: [typedIssueless()],
                cwd: TYPED_ISSUELESS_LANE,
                subject: 'docs(delivery): follow-up',
                existing: 41,
                existingTitle: 'feat(delivery): five live lanes',
                existingBody: composePublishBody(undefined, DEFAULT_SUBJECT, DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
            });

            publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(logs.find((line) => line.startsWith('warning:'))).toMatch(/feat/);
        });
    });

    describe('legacy, pre-agent/ lanes', () => {
        function legacyWorktree(overrides: Partial<PublishWorktree> = {}): PublishWorktree {
            return {
                path: LEGACY_LANE,
                branch: LEGACY_BRANCH,
                locked: true,
                lockReason: AUTHOR_LOCK_REASON,
                ...overrides,
            };
        }

        it('refuses explicit title editing on a pre-convention lane even with an explicit model', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(
                    undefined,
                    port,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    { model: 'kimi-k2.5' },
                    'fix(foo): correct a title'
                )
            ).toThrow(/--title requires a conforming lane/);

            expect(calls.some((call) => /^(push:|edit:|create:|saveModel:|label:|metaEdit:)/.test(call))).toBe(false);
        });

        it('never resolves a legacy candidate by issue argument, even fully qualified', () => {
            // The candidate here is exactly what an unmodified legacy fallback would accept: correct
            // lock, an open pull request. Nothing in the branch ties it to issue 2039 specifically —
            // `laneIssueNumber` requires the `agent/` prefix this branch doesn't have — so resolving
            // it here would let `pnpm lane:publish <any real issue>` push an unrelated stranded lane
            // and stamp `Closes #<that issue>` on its pull request. This is the test that goes red if
            // the legacy fallback is reinstated in the issue-argument branch.
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(() => resolveAuthorLane(2039, trees, PRIMARY_ROOT, undefined, () => true)).toThrow(
                /expected exactly one locked author lane for issue #2039/
            );
        });

        it('never resolves a legacy candidate whose path does not enclose cwd, even with an open pull request', () => {
            // Live on this machine: several author-locked, off-convention worktrees carry open
            // pull requests beside the primary root. Without the containment check, `cwd` outside
            // every one of them would still let the loop resolve and push whichever candidate
            // sorts first by canonical path length, instead of refusing outright.
            const trees = [...otherAuthorLanes(), legacyWorktree()];
            const { port, calls } = fakePort({ trees, cwd: PRIMARY_ROOT, existing: 2275 });

            expect(() => publishLane(undefined, port)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('never treats the primary worktree as a legacy candidate, even locked with an open pull request', () => {
            // `git worktree list` always lists the primary checkout first. A hand-locked root
            // whose branch happens to have an open pull request must still refuse, symmetrically
            // with `removeLane`'s own explicit "refusing to remove the primary worktree" check.
            const trees = [
                worktree({ path: PRIMARY_ROOT, branch: 'main', lockReason: AUTHOR_LOCK_REASON }),
                ...otherAuthorLanes(),
            ];
            const { port, calls } = fakePort({ trees, cwd: PRIMARY_ROOT, existing: 2275 });

            expect(() => publishLane(undefined, port)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('resolves an explicitly selected off-convention branch with an open pull request', () => {
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(resolveAuthorLane(undefined, trees, `${LEGACY_LANE}/src`, undefined, () => true)).toEqual({
                path: LEGACY_LANE,
                branch: LEGACY_BRANCH,
                legacy: true,
            });
        });

        it('refuses an off-convention branch with no open pull request, naming the branch as the reason', () => {
            const trees = [...otherAuthorLanes(), legacyWorktree()];

            expect(() => resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => false)).toThrow(
                new RegExp(`${LEGACY_BRANCH.replace('/', '\\/')}.*no open pull request`)
            );
        });

        it('refuses a lock that names another owner without telling the caller how to take it', () => {
            // The lock reason is the only ownership signal this gate has, so an unrecognized
            // `active:<someone>` is an owner, not a lane that forgot to migrate. Printing the
            // unlock/relock pair here is a recipe: run the two commands and the next invocation
            // resolves, commits, pushes, and rewrites that owner's pull request.
            const trees = [...otherAuthorLanes(), legacyWorktree({ lockReason: 'active:principal' })];
            const message = refusalMessage(() =>
                resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => true)
            );

            expect(message).toContain('active:principal');
            expect(message).toContain(`only ${AUTHOR_LOCK_REASON} may publish`);
            expect(message).not.toContain('git worktree unlock');
            expect(message).not.toContain('git worktree lock');
        });

        it('offers the lock migration only for a lock that names nobody', () => {
            const remedy = new RegExp(
                `git worktree unlock ${LEGACY_LANE} && git worktree lock --reason ${AUTHOR_LOCK_REASON} ${LEGACY_LANE}`
            );
            const unowned = (lockReason: string | undefined) => [...otherAuthorLanes(), legacyWorktree({ lockReason })];

            expect(
                refusalMessage(() =>
                    resolveAuthorLane(undefined, unowned(undefined), LEGACY_LANE, undefined, () => true)
                )
            ).toMatch(remedy);
            // `lane-remove:<pid>` is `removeLane`'s own marker: it records a removal, not an owner.
            expect(
                refusalMessage(() =>
                    resolveAuthorLane(undefined, unowned('lane-remove:2147483647'), LEGACY_LANE, undefined, () => true)
                )
            ).toMatch(remedy);
        });

        it('does not treat a foreign lock on an off-convention branch as a legacy candidate at all', () => {
            // A collaboration-session lock is not "not yet migrated" — it was never an author lane.
            // Without a proven open pull request it must fall through to the ordinary refusal, not
            // a legacy-specific one that would wrongly invite relocking someone else's worktree.
            const trees = [
                ...otherAuthorLanes(),
                legacyWorktree({ lockReason: 'active:collab-lane-3', branch: 'collab/sync' }),
            ];

            expect(() => resolveAuthorLane(undefined, trees, LEGACY_LANE, undefined, () => false)).toThrow(
                /not inside a locked author lane: pass its issue number or --lane with its absolute worktree root/
            );
        });

        it('parses no issue number out of a legacy branch whose slug happens to end in digits', () => {
            expect(laneIssueNumber(LEGACY_BRANCH)).toBeUndefined();
            expect(laneIssueNumber('fix/proof-metering-bs1770-2039')).toBeUndefined();
            expect(laneIssueNumber('fix/arrangement-satellite-paths-2039')).toBeUndefined();
        });

        it('falls through to a valid enclosing conforming lane when a deeper legacy candidate refuses', () => {
            // The legacy candidate is nested inside the conforming lane and is the deepest enclosing
            // candidate, so it is tried first. Its lock is wrong (`active:collab-lane-9`, not
            // AUTHOR_LOCK_REASON) and it does have an open pull request, so `resolveLegacyCandidate`
            // refuses it as someone else's worktree. That refusal is the deepest candidate's, not
            // the operator's: the loop must record it and fall through to the shallower conforming
            // lane the operator is actually standing in.
            const outer = worktree({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer' });
            const nestedLegacy = worktree({
                path: '/repo/.agents/worktrees/agent--outer/legacy-nested',
                branch: 'hotfix/legacy-nested',
                lockReason: 'active:collab-lane-9',
            });

            expect(
                resolveAuthorLane(
                    undefined,
                    [outer, nestedLegacy],
                    '/repo/.agents/worktrees/agent--outer/legacy-nested/src',
                    undefined,
                    () => true
                )
            ).toEqual({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer', legacy: false });
        });

        it.each([
            ['the token is rejected', 'gh: Bad credentials (HTTP 401)'],
            [
                'the branch has more than one open pull request',
                'branch fix/legacy-nested has more than one open pull request',
            ],
        ])('propagates a pull-request lookup that failed when %s', (_case, failure) => {
            // A throw out of `hasOpenPullRequest` means "could not find out", never "this candidate
            // does not apply". Only `resolveLegacyCandidate`'s own two refusals mean the latter, so
            // an unknown must stop resolution instead of falling through to a shallower lane and
            // pushing it.
            const outer = worktree({ path: '/repo/.agents/worktrees/agent--outer', branch: 'agent/outer' });
            const nestedLegacy = worktree({
                path: '/repo/.agents/worktrees/agent--outer/legacy-nested',
                branch: 'hotfix/legacy-nested',
            });

            expect(() =>
                resolveAuthorLane(
                    undefined,
                    [outer, nestedLegacy],
                    '/repo/.agents/worktrees/agent--outer/legacy-nested/src',
                    undefined,
                    () => {
                        throw new Error(failure);
                    }
                )
            ).toThrow(failure);
        });

        it('publishes a legacy lane by pushing only, leaving its pull request exactly as written', () => {
            // `lane:publish` did not author this pull request and cannot reproduce it:
            // `laneIssueNumber` reads only the `agent/<issue>/` shape, so recomposing the body would
            // replace a hand-written `Closes #2039` with `None.` and stop the merge closing the
            // issue. The push is the whole deliverable.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(publishLane(undefined, port)).toBe(2275);
            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('readModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('prMeta:'))).toBe(false);
        });

        it('never judges a legacy lane by the product-scope how-to-test gate, even with a command-only --test', () => {
            // A legacy lane writes no body (the contract above), so a command-only --test here is
            // free text the operator chose for some other purpose, not a How-to-test section this
            // gate could be protecting. The gate must not merely decline to act on it: it must
            // never read the lane's diff at all, so it stays a push-only publish exactly as before
            // this gate existed, regardless of --test content or product-scope paths.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                changedPaths: [PRODUCT_SCOPE_PATH],
            });

            expect(publishLane(undefined, port, undefined, COMMAND_ONLY_TEST)).toBe(2275);

            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('changedPaths:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('applies metadata to a legacy pull request only when --model is explicit', () => {
            // The flag is the one thing that proves the operator wants the mechanism applied to a
            // pull request this script never authored. Even then, its title and body stay
            // untouched: only label and milestone are asserted, against the
            // existing pull request number the legacy path already re-proved open.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                currentMetadata: { labels: [] },
            });

            expect(
                publishLane(undefined, port, undefined, undefined, undefined, undefined, { model: 'kimi-k2.5' })
            ).toBe(2275);

            expect(calls).toContain(`saveModel:${LEGACY_BRANCH}:kimi-k2.5`);
            expect(calls).toContain('label:kimi-k2.5');
            expect(calls).toContain('prMeta:2275');
            expect(calls).toContain('metaEdit:2275:kimi-k2.5:-:-');
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('refuses metadata flags on a legacy lane without --model instead of dropping them', () => {
            // A parsed-then-silently-dropped flag is the worst outcome: the operator believes the
            // milestone or label was applied and the publish exits 0. Without --model the
            // whole mechanism is opted out for this lane, so the flags must refuse loudly.
            const milestone = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(undefined, milestone.port, undefined, undefined, undefined, undefined, {
                    milestone: 'v1.2',
                })
            ).toThrow(/metadata flags require --model on a legacy lane/);
            expect(milestone.calls.some((call) => call.startsWith('push:'))).toBe(false);

            const label = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            expect(() =>
                publishLane(undefined, label.port, undefined, undefined, undefined, undefined, {
                    labels: ['bug'],
                })
            ).toThrow(/metadata flags require --model on a legacy lane/);
            expect(label.calls.some((call) => call.startsWith('push:'))).toBe(false);
        });

        it('publishes a legacy lane whose only commits above origin/main are merges', () => {
            // The newest-non-merge-commit title rule, and the refusal for a lane that has no such
            // commit, both exist to name a title this script is about to write. A legacy lane's
            // title is not this script's to write, so neither may reach it. `subject: null` is
            // exactly the input that refuses on a conforming lane; here the push must still happen.
            const { port, calls, bodies } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
                subject: null,
            });

            expect(publishLane(undefined, port)).toBe(2275);
            expect(calls).toContain(`push:${LEGACY_BRANCH}`);
            expect(calls.some((call) => call.startsWith('edit:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(bodies).toEqual([]);
        });

        it('asks about the legacy lane own branch, both when authorizing and after the push', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existing: 2275,
            });

            publishLane(undefined, port);

            expect(calls.filter((call) => call.startsWith('pr:'))).toEqual([
                `pr:${LEGACY_BRANCH}`,
                `pr:${LEGACY_BRANCH}`,
            ]);
        });

        it('refuses when the pull request that authorized the legacy push is gone by the time it lands', () => {
            // Resolution and the post-push lookup are two separate queries. If the pull request
            // closed in between there is nothing to update and nothing this script may author, so
            // it must refuse rather than open a replacement carrying a regenerated body.
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), legacyWorktree()],
                cwd: LEGACY_LANE,
                existingByCall: [2275, undefined],
            });

            expect(() => publishLane(undefined, port)).toThrow(/no longer has an open pull request/);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
        });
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

    describe('authoring model and tracker metadata', () => {
        it('refuses a bare family --model with the same rule and pattern lane:open enforces', () => {
            // The rule and pattern are mirrored in publishLane rather than imported (the trusted
            // publish snapshot's dependency graph is closed), so these pins hold the two spellings
            // to one contract: the quoted message alone would let a diverging pattern through.
            const message = refusalMessage(() => parsePublishLaneArgs(['12', '--model', 'kimi']));
            expect(message).toBe(`--model must be ${AUTHOR_MODEL_RULE}`);
            expect(AUTHOR_MODEL_PATTERN).toEqual(OPEN_LANE_MODEL_PATTERN);
        });

        it.each(['kimi-k2.5', 'glm-5.3-flash', 'claude-sonnet-4.5', 'gpt-5.2-codex', 'kimi-thinking'])(
            'accepts qualified public model %s',
            (model) => {
                expect(parsePublishLaneArgs(['12', '--model', model])).toEqual({ issue: 12, model, help: false });
            }
        );

        it('builds the idempotent model label creation command under the bare model name', () => {
            expect(ensureModelLabelArgs('glm-5.3')).toEqual([
                'label',
                'create',
                'glm-5.3',
                '--repo',
                'jcosta33/sourdaw',
                '--color',
                '8250df',
                '--description',
                'Authored by glm-5.3',
                '--force',
            ]);
            expect(modelLabelName('kimi-k2.5')).toBe('kimi-k2.5');
        });

        it('builds the metadata reads against the required repository', () => {
            expect(issueTrackerMetadataArgs(12)).toEqual([
                'issue',
                'view',
                '12',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'labels,milestone',
            ]);
            expect(openMilestoneTitlesArgs()).toEqual(['api', 'repos/jcosta33/sourdaw/milestones?state=open']);
            // gh's default page is 30; the limit keeps a growing label set from being truncated,
            // and the description is what the authorship fence reads.
            expect(labelListArgs()).toEqual([
                'label',
                'list',
                '--repo',
                'jcosta33/sourdaw',
                '--limit',
                '200',
                '--json',
                'name,description',
            ]);
            expect(pullRequestMetadataArgs(41)).toEqual([
                'pr',
                'view',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'labels,milestone',
            ]);
        });

        it('parses tracker, milestone, label, and pull-request rows defensively', () => {
            expect(
                trackerMetadataFromIssueRow({
                    labels: [
                        { name: 'bug', description: "Something isn't working" },
                        'enhancement',
                        { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                        {},
                        7,
                    ],
                    milestone: { title: 'v1.2' },
                })
            ).toEqual({
                milestoneTitle: 'v1.2',
                labels: [
                    { name: 'bug', description: "Something isn't working" },
                    { name: 'enhancement' },
                    { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                ],
            });
            expect(trackerMetadataFromIssueRow({ milestone: null })).toEqual({ labels: [] });
            expect(openMilestoneTitlesFromRows([{ title: 'v1.2' }, { title: 3 }, 'bare'])).toEqual(['v1.2']);
            expect(() => openMilestoneTitlesFromRows({})).toThrow(/malformed/);
            expect(
                labelRowsFromListing([
                    { name: 'bug', description: "Something isn't working" },
                    { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                    { name: 3 },
                    'enhancement',
                    {},
                ])
            ).toEqual([
                { name: 'bug', description: "Something isn't working" },
                { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                { name: 'enhancement' },
            ]);
            expect(() => labelRowsFromListing({})).toThrow(/malformed/);
            expect(
                pullRequestLabelMetadataFromRow({
                    labels: [{ name: 'glm-5.3' }, 'bug', {}],
                    milestone: { title: 'v1.2' },
                })
            ).toEqual({
                labels: ['glm-5.3', 'bug'],
                fencedAuthorLabels: [],
                milestoneTitle: 'v1.2',
            });
            expect(pullRequestLabelMetadataFromRow({ labels: undefined, milestone: null })).toEqual({
                labels: [],
                fencedAuthorLabels: [],
            });
            expect(mergeabilityFromPullRequestRow({ mergeable: 'CONFLICTING' })).toBe('conflicting');
            expect(mergeabilityFromPullRequestRow({ mergeable: 'MERGEABLE' })).toBe('mergeable');
            expect(mergeabilityFromPullRequestRow({ mergeable: 'UNKNOWN' })).toBe('unknown');
            expect(mergeabilityFromPullRequestRow({ mergeable: 3 })).toBe('unknown');
            expect(mergeabilityFromPullRequestRow({})).toBe('unknown');
            expect(
                conflictingPathsFromMergeTree(
                    'tree-oid\na.ts\nb.ts\n\nAuto-merging a.ts\nCONFLICT (content): Merge conflict in a.ts\n'
                )
            ).toEqual(['a.ts', 'b.ts']);
            expect(conflictingPathsFromMergeTree('tree-oid\n')).toEqual([]);
        });

        it('drops the issue-workflow namespaces and authored-by labels from inherited labels', () => {
            expect(
                descriptiveLabelNames([
                    { name: 'bug' },
                    { name: 'priority:P2' },
                    { name: 'status:ready' },
                    { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                    { name: 'enhancement' },
                ])
            ).toEqual(['bug', 'enhancement']);
            expect(descriptiveLabelNames([])).toEqual([]);
        });

        it('derives one type label from the conventional subject and nothing beyond the map', () => {
            expect(derivedLabelFromSubject('feat(vcs): add identities')).toBe('enhancement');
            expect(derivedLabelFromSubject('fix(audio): repair dropout')).toBe('bug');
            expect(derivedLabelFromSubject('docs: explain lanes')).toBe('documentation');
            // TITLE_PATTERN's breaking-change marker derives like the plain type.
            expect(derivedLabelFromSubject('feat!: change the storage format')).toBe('enhancement');
            expect(derivedLabelFromSubject('fix(ui)!: urgent regression')).toBe('bug');
            expect(derivedLabelFromSubject('chore(build): bump')).toBeUndefined();
            expect(derivedLabelFromSubject('test(delivery): cover publish')).toBeUndefined();
            expect(derivedLabelFromSubject('refactor: simplify')).toBeUndefined();
            expect(derivedLabelFromSubject('Knob polishing pass')).toBeUndefined();
        });

        it.each(['constructor: x', 'toString: x', '__proto__: x', 'hasOwnProperty: x', 'valueOf(scope): x'])(
            'derives no label from an object-prototype key posing as a type: %s',
            (subject) => {
                expect(derivedLabelFromSubject(subject)).toBeUndefined();
            }
        );

        it('resolves --label values to the canonical live spelling', () => {
            const known: LabelRow[] = [
                { name: 'bug', description: "Something isn't working" },
                { name: 'enhancement' },
            ];
            expect(canonicalLabelName('ENHANCEMENT', known)).toBe('enhancement');
            expect(() => canonicalLabelName('Nope', known)).toThrow(/--label "Nope" matches no label in gh label list/);
        });

        it('refuses a --label that resolves to an authored-by label, in every casing', () => {
            // The fence is the `Authored by ` description of the resolved label, and resolution
            // is case-insensitive, so every casing of the bare model token lands on the
            // repository's authorship label and refuses.
            const known: LabelRow[] = [
                { name: 'bug' },
                { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                { name: 'model:glm-5.3', description: 'Authored by glm-5.3' },
            ];
            expect(canonicalLabelName('BUG', known)).toBe('bug');
            for (const spelling of ['glm-5.3', 'GLM-5.3', 'Glm-5.3']) {
                expect(() => canonicalLabelName(spelling, known)).toThrow(
                    `--label "${spelling}" names an authoring model; the authoring model is set with --model <model>, never --label`
                );
            }
            // A pre-change `model:`-prefixed label carries the same Authored-by description, so
            // the description fence still catches the legacy spelling now that no prefix check runs.
            expect(() => canonicalLabelName('MODEL:GLM-5.3', known)).toThrow(/names an authoring model/);
        });

        it('removes exactly the fenced authorship labels a model change supersedes', () => {
            const target = { model: 'glm-5.3', labels: ['glm-5.3'], projectTitles: [] };
            // A republish with a different --model leaves the previous fence behind (the old
            // add-only plan accumulated them); only the current model's fence may stay.
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3', 'glm-5.3-flash'],
                fencedAuthorLabels: ['glm-5.3', 'glm-5.3-flash'],
            });
            expect(plan).toEqual({ addLabels: [], removeLabels: ['glm-5.3-flash'], addProjectTitles: [] });
            // Every stale fence goes, not just the first.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3', 'glm-5.3-flash', 'claude-opus-5'],
                    fencedAuthorLabels: ['glm-5.3', 'glm-5.3-flash', 'claude-opus-5'],
                })?.removeLabels
            ).toEqual(['glm-5.3-flash', 'claude-opus-5']);
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(42, plan)).toEqual([
                'pr',
                'edit',
                '42',
                '--repo',
                'jcosta33/sourdaw',
                '--remove-label',
                'glm-5.3-flash',
            ]);
            // The current fence survives a case-variant spelling, and a label outside the fence
            // list is never a removal candidate even when it shares a model's name.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['GLM-5.3'],
                })
            ).toBeUndefined();
            // Matching fences alone produce no edit at all.
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                })
            ).toBeUndefined();
        });

        it('reads fenced authorship labels from the pull-request row', () => {
            expect(
                pullRequestLabelMetadataFromRow({
                    labels: [
                        { name: 'bug', description: 'Something is broken' },
                        { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                        { name: 'glm-5.3-flash', description: 'Authored by glm-5.3-flash' },
                    ],
                }).fencedAuthorLabels
            ).toEqual(['glm-5.3', 'glm-5.3-flash']);
        });

        it('edits only the metadata pieces the pull request is missing', () => {
            const target = {
                model: 'glm-5.3',
                labels: ['glm-5.3', 'bug'],
                milestoneTitle: 'v1.2',
                projectTitles: [],
            };
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3', 'enhancement'],
                fencedAuthorLabels: ['glm-5.3'],
                milestoneTitle: 'v1.0',
            });
            expect(plan).toEqual({
                addLabels: ['bug'],
                removeLabels: [],
                milestoneTitle: 'v1.2',
                addProjectTitles: [],
            });
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(41, plan)).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-label',
                'bug',
                '--milestone',
                'v1.2',
            ]);
            expect(applyPullRequestMetadataArgs(41, plan)).not.toContain('--add-project');
        });

        it('composes one edit carrying every missing label', () => {
            const plan = metadataEditPlan(
                { model: 'glm-5.3', labels: ['glm-5.3', 'bug', 'security'], projectTitles: [] },
                { labels: [], fencedAuthorLabels: [] }
            );
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(88, plan)).toEqual([
                'pr',
                'edit',
                '88',
                '--repo',
                'jcosta33/sourdaw',
                '--add-label',
                'glm-5.3',
                '--add-label',
                'bug',
                '--add-label',
                'security',
            ]);
        });

        it('issues no metadata edit when the pull request already carries the target', () => {
            const complete = metadataEditPlan(
                {
                    model: 'glm-5.3',
                    labels: ['glm-5.3', 'bug'],
                    milestoneTitle: 'v1.2',
                    projectTitles: [],
                },
                {
                    labels: ['bug', 'glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                    milestoneTitle: 'v1.2',
                }
            );
            expect(complete).toBeUndefined();
        });

        it('plans only missing project links separately from the App-owned metadata edit', () => {
            const target = {
                model: 'glm-5.3',
                labels: ['glm-5.3'],
                projectTitles: ['Roadmap', 'Sourdaw Bugs'],
            };
            const plan = metadataEditPlan(target, {
                labels: ['glm-5.3'],
                fencedAuthorLabels: ['glm-5.3'],
                projectTitles: ['Sourdaw Bugs'],
            });
            expect(plan).toEqual({ addLabels: [], removeLabels: [], addProjectTitles: ['Roadmap'] });
            if (plan === undefined) {
                throw new Error('expected a metadata edit plan');
            }
            expect(applyPullRequestMetadataArgs(41, plan)).not.toContain('--add-project');
            expect(addPullRequestProjectsArgs(41, plan.addProjectTitles)).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-project',
                'Roadmap',
            ]);
            expect(
                metadataEditPlan(target, {
                    labels: ['glm-5.3'],
                    fencedAuthorLabels: ['glm-5.3'],
                    projectTitles: ['Sourdaw Bugs', 'Roadmap'],
                })
            ).toBeUndefined();
        });

        it('labels and asserts metadata on a freshly created pull request', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            const labelIndex = calls.indexOf('label:glm-5.3');
            const createIndex = calls.findIndex((call) => call.startsWith('create:'));
            expect(labelIndex).toBeGreaterThanOrEqual(0);
            expect(labelIndex).toBeGreaterThan(calls.indexOf('push:agent/12/work'));
            expect(labelIndex).toBeLessThan(createIndex);
            expect(calls).toContain('prMeta:88');
            expect(calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('makes no metadata call at all when the pull request is already complete', () => {
            const { port, calls } = fakePort();

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls).toContain('label:glm-5.3');
            expect(calls).toContain('prMeta:88');
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('backfills an explicit --model into the branch config and lets it override the recorded one', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, { model: 'kimi-k2.5' });

            expect(calls).toContain('saveModel:agent/12/work:kimi-k2.5');
            expect(calls).toContain('label:kimi-k2.5');
            expect(calls).toContain('metaEdit:88:kimi-k2.5:-:-');
            expect(calls.some((call) => call.startsWith('label:glm-5.3'))).toBe(false);
        });

        it('fails closed on a lane with no model on record, naming the backfill', () => {
            const { port, calls } = fakePort({ authorModel: null });

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /agent\/12\/work has no authoring model on record; backfill it with pnpm lane:publish --model <model>, the lowercase public name of the model itself, e.g. glm-5.3-flash/
            );
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
        });

        it('skips an inherited milestone that is no longer open', () => {
            const { port, calls, logs } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['v1.1'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(calls).toContain('milestones');
            expect(logs).toContain(
                'milestone "v1.2" on the lane\'s issue is no longer open; leaving the pull request milestone unset'
            );
            expect(calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('carries an open inherited milestone onto the pull request', () => {
            const { port, calls } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['V1.2'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY);

            expect(calls).toContain('metaEdit:88:glm-5.3:v1.2:-');
        });

        it('lets --milestone override what the issue carries', () => {
            const { port, calls } = fakePort({
                issueTracker: { milestone: { title: 'v1.2' } },
                openMilestoneTitles: ['v1.2', 'v1.3'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'v1.3',
            });

            expect(calls).toContain('metaEdit:88:glm-5.3:v1.3:-');
        });

        it('resolves flag titles to the canonical spelling the tracker reports', () => {
            expect(canonicalMilestoneTitle('V1.2', ['v1.1', 'v1.2'])).toBe('v1.2');
            expect(() => canonicalMilestoneTitle('v9.9', ['v1.2'])).toThrow(/matches no open milestone/);
        });

        it('carries the canonical milestone spelling so a case-variant flag converges', () => {
            const { port, calls } = fakePort({
                openMilestoneTitles: ['v1.2'],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'V1.2',
            });

            // The edit carries the canonical 'v1.2', so a pull request that already stores it is
            // complete and the second publish issues no metadata edit at all.
            expect(calls).toContain('metaEdit:88:glm-5.3:v1.2:-');
            const afterFirst = calls.length;
            port.readPullRequestMetadata = () => ({
                labels: ['glm-5.3'],
                fencedAuthorLabels: ['glm-5.3'],
                milestoneTitle: 'v1.2',
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                milestone: 'V1.2',
            });

            expect(calls.slice(afterFirst).some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('does not persist the model when a metadata validation refuses the run', () => {
            const { port, calls } = fakePort({ openMilestoneTitles: ['v1.2'] });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    model: 'kimi-k2.5',
                    milestone: 'v9.9',
                })
            ).toThrow(/matches no open milestone/);
            expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
        });

        it('inherits the bound issue labels minus the workflow namespaces and authored-by labels', () => {
            const { port, calls } = fakePort({
                issueTracker: {
                    labels: [
                        { name: 'bug' },
                        { name: 'priority:P2' },
                        { name: 'status:ready' },
                        { name: 'kimi-k2.5', description: 'Authored by kimi-k2.5' },
                        { name: 'glm-5.3', description: 'Authored by glm-5.3' },
                    ],
                    milestone: null,
                },
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            // Exactly bug joins the model label — once: the retired workflow namespaces stay on the issue,
            // and an authorship label is this lane's own record, never inherited, so the issue's
            // authorship labels contribute nothing and the head of the list is not duplicated.
            expect(calls).toContain('metaEdit:88:glm-5.3,bug:-:-');
            expect(calls.some((call) => call.includes('priority:'))).toBe(false);
            expect(calls.some((call) => call.includes('status:'))).toBe(false);
            expect(calls.some((call) => call.includes('kimi'))).toBe(false);
        });

        it('derives the type label from the lane subject on an issueless lane without flags', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls.some((call) => call.startsWith('issueView:'))).toBe(false);
            expect(calls).toContain('metaEdit:88:glm-5.3,enhancement:-:-');
        });

        it('derives from the frozen existing title on a republish, not the newest subject', () => {
            // lane:publish never retitles: the PR keeps the feat title it opened with, so a
            // fix-typed follow-up commit must not smuggle bug in next to enhancement.
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle: 'feat(foo): add knob',
                existingBody: composePublishBody(undefined, 'feat(foo): add knob', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
                subject: 'fix(foo): tighten knob',
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port)).toBe(41);

            expect(calls).toContain('metaEdit:41:glm-5.3,enhancement:-:-');
            expect(calls.some((call) => call.includes('bug'))).toBe(false);
        });

        it('refuses a manually retitled pull request, and derives nothing from an unmapped corrected title', () => {
            const input: FakeInput = {
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                existing: 41,
                existingTitle: 'Knob polishing pass',
                existingBody: composePublishBody(undefined, 'Knob polishing pass', DEFAULT_SUMMARY, TEST_INSTRUCTIONS),
                currentMetadata: { labels: [] },
            };
            const refused = fakePort(input);
            expect(() => publishLane(undefined, refused.port)).toThrow(/pass --title "<conventional-subject>"/);
            expect(refused.calls.some((call) => /^(push:|edit:|meta)/.test(call))).toBe(false);

            const { port, calls } = fakePort(input);
            expect(
                publishLane(
                    undefined,
                    port,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    'chore: polish knobs'
                )
            ).toBe(41);

            expect(calls).toContain('metaEdit:41:glm-5.3:-:-');
        });

        it('refuses a --label that resolves to an authored-by label before any write', () => {
            // The fence is the `Authored by ` description of the resolved label, and resolution
            // is case-insensitive, so every casing of the bare model token lands on the
            // repository's authorship label and refuses — it cannot sit next to a different
            // recorded model, and the refusal lands before the flagged model record persists.
            for (const spelling of ['glm-5.3', 'GLM-5.3', 'Glm-5.3']) {
                const { port, calls } = fakePort({
                    repositoryLabels: [{ name: 'bug' }, { name: 'glm-5.3', description: 'Authored by glm-5.3' }],
                });

                expect(() =>
                    publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                        model: 'kimi-k2.5',
                        labels: [spelling],
                    })
                ).toThrow(/names an authoring model; the authoring model is set with --model <model>, never --label/);
                expect(calls).toContain('labelList');
                expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
            }
        });

        it('refuses a model token that collides with a repository label before any write', () => {
            // `gh label create --force` would rewrite the color and description of whatever
            // label already owns the name, so a token naming a descriptive label must refuse
            // while nothing is written — in every casing, because GitHub holds label names
            // unique case-insensitively and the update would find the descriptive label anyway.
            for (const existing of ['security', 'Security']) {
                const { port, calls } = fakePort({
                    repositoryLabels: [{ name: existing, description: 'Something is not working' }],
                });

                expect(() =>
                    publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                        model: 'security',
                    })
                ).toThrow(
                    'the model token "security" collides with an existing repository label; ' +
                        "authorship labels never overwrite one; pick the model's exact public name"
                );
                expect(calls).toContain('labelList');
                expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
                expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
            }
        });

        it("publishes when the model's own label exists or the name is free", () => {
            // The guard's other two outcomes: a same-named label carrying the Authored-by
            // description is this mechanism's own output (the --force update lands on it), and a
            // name no label holds creates fresh.
            const own = fakePort({
                repositoryLabels: [{ name: 'glm-5.3', description: 'Authored by glm-5.3' }],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, own.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(own.calls).toContain('label:glm-5.3');
            expect(own.calls).toContain('metaEdit:88:glm-5.3:-:-');

            const fresh = fakePort({
                repositoryLabels: [{ name: 'security', description: 'Something is not working' }],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, fresh.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);
            expect(fresh.calls).toContain('label:glm-5.3');
            expect(fresh.calls).toContain('metaEdit:88:glm-5.3:-:-');
        });

        it('refuses an unknown --label before writing anything, naming the live list', () => {
            const { port, calls } = fakePort({
                repositoryLabels: [{ name: 'bug', description: "Something isn't working" }, { name: 'enhancement' }],
            });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    model: 'kimi-k2.5',
                    labels: ['Nope'],
                })
            ).toThrow(/--label "Nope" matches no label in gh label list for jcosta33\/sourdaw/);
            expect(calls).toContain('labelList');
            expect(calls.some((call) => call.startsWith('saveModel:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('unions canonical --label flags with inheritance, deduped, in one edit', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }, { name: 'enhancement' }] },
                repositoryLabels: [{ name: 'bug' }, { name: 'enhancement' }, { name: 'security' }],
                currentMetadata: { labels: [] },
            });

            publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                labels: ['ENHANCEMENT', 'security'],
            });

            expect(calls).toContain('labelList');
            // bug is inherited, enhancement arrives as a case-variant flag and dedupes against the
            // inherited spelling, security comes from the flag: all missing labels in ONE edit.
            expect(calls).toContain('metaEdit:88:glm-5.3,bug,enhancement,security:-:-');
            expect(calls.filter((call) => call.startsWith('metaEdit:'))).toHaveLength(1);
        });

        it('issues no metadata edit when the pull request already carries every label', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }] },
                currentMetadata: { labels: ['glm-5.3', 'bug'] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(calls).toContain('prMeta:88');
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(false);
        });

        it('refuses an unknown --milestone before writing anything', () => {
            const unknownMilestone = fakePort({ openMilestoneTitles: ['v1.2'] });

            expect(() =>
                publishLane(12, unknownMilestone.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    milestone: 'v9.9',
                })
            ).toThrow(/--milestone "v9\.9" matches no open milestone/);
            expect(unknownMilestone.calls.some((call) => call.startsWith('push:'))).toBe(false);
            expect(unknownMilestone.calls.some((call) => call.startsWith('create:'))).toBe(false);
            expect(unknownMilestone.calls.some((call) => call.startsWith('label:'))).toBe(false);
        });

        it('makes no project calls without --project on a bound issue, including when the issue has project items', () => {
            const { port, calls } = fakePort({
                issueTracker: {
                    labels: [{ name: 'bug' }],
                    milestone: null,
                    projectItems: [{ title: 'Issue Board' }],
                },
                knownProjects: ['Issue Board'],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(
                calls.some(
                    (call) =>
                        call === 'projectList' || call.startsWith('prProjects:') || call.startsWith('projectEdit:')
                )
            ).toBe(false);
            expect(calls).toContain('metaEdit:88:glm-5.3,bug:-:-');
        });

        it('makes no project calls without --project on an issueless lane whose subject could have derived one', () => {
            const { port, calls } = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                subject: 'fix(ui): urgent regression',
                knownProjects: ['Sourdaw Bugs'],
                currentMetadata: { labels: [] },
            });

            expect(publishLane(undefined, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toBe(88);

            expect(
                calls.some(
                    (call) =>
                        call === 'projectList' || call.startsWith('prProjects:') || call.startsWith('projectEdit:')
                )
            ).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:'))).toBe(true);
        });

        it('resolves explicit --project titles case-insensitively and links only those titles', () => {
            const { port, calls } = fakePort({
                issueTracker: { labels: [{ name: 'bug' }], projectItems: [{ title: 'Issue Board' }] },
                knownProjects: ['Explicit Board', 'Sourdaw Roadmap', 'Issue Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });

            expect(
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['explicit board', 'EXPLICIT BOARD', 'sourdaw roadmap'],
                })
            ).toBe(88);

            expect(calls).toContain('projectList');
            expect(calls.indexOf('projectList')).toBeLessThan(calls.indexOf('push:agent/12/work'));
            expect(calls).toContain('prProjects:88');
            expect(calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board,Sourdaw Roadmap',
            ]);
            expect(calls.join('\n')).not.toContain('Issue Board');
        });

        it('refuses an unknown --project title before any write', () => {
            const { port, calls } = fakePort({ knownProjects: ['Roadmap'], currentMetadata: { labels: [] } });

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['Nope'],
                })
            ).toThrow(/--project "Nope" matches no project in gh project list/);

            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('fails an explicit --project before writes when the operator project listing is unavailable', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });
            port.knownProjectTitles = () => {
                calls.push('projectList');
                throw new Error('cannot read stored orchestrator authentication');
            };

            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['Roadmap'],
                })
            ).toThrow(
                /cannot list the owner's projects with the verified operator credential \(cannot read stored orchestrator authentication\); an explicit --project link requires that credential/
            );

            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('adds only missing project links and is a no-op when the pull request already carries them', () => {
            const partial = fakePort({
                knownProjects: ['Roadmap', 'Sourdaw Bugs'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: ['Roadmap'] },
            });
            expect(
                publishLane(12, partial.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['roadmap', 'sourdaw bugs'],
                })
            ).toBe(88);
            expect(partial.calls).toContain('prProjects:88');
            expect(partial.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Sourdaw Bugs',
            ]);

            const complete = fakePort({
                knownProjects: ['Roadmap'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: ['Roadmap'] },
            });
            expect(
                publishLane(12, complete.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: ['ROADMAP'],
                })
            ).toBe(88);
            expect(complete.calls).toContain('projectList');
            expect(complete.calls).toContain('prProjects:88');
            expect(complete.calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(
                false
            );
        });

        it('resolves a closed project title and skips an existing closed-project membership', () => {
            const title = 'Sourdaw Board (retired)';
            const existing = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [title] },
            });
            expect(
                publishLane(12, existing.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toBe(88);
            expect(existing.calls).toContain('projectList');
            expect(existing.calls).toContain('prProjects:88');
            expect(existing.calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(
                false
            );

            const missing = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            expect(
                publishLane(12, missing.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toBe(88);
            expect(missing.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Sourdaw Board (retired)',
            ]);
        });

        it('CSV-quotes comma and quote project titles as one gh StringSlice field', () => {
            const commaTitle = 'Foo, Bar';
            const quoteTitle = 'The "Big" Board';
            const commaArgs = addPullRequestProjectsArgs(41, [commaTitle]);
            const quoteArgs = addPullRequestProjectsArgs(41, [quoteTitle]);
            const commaAt = commaArgs.indexOf('--add-project');
            const quoteAt = quoteArgs.indexOf('--add-project');
            expect(commaAt).toBeGreaterThanOrEqual(0);
            expect(quoteAt).toBeGreaterThanOrEqual(0);
            const commaField = commaArgs[commaAt + 1] ?? '';
            const quoteField = quoteArgs[quoteAt + 1] ?? '';
            expect(commaField).toBe('"Foo, Bar"');
            expect(quoteField).toBe('"The ""Big"" Board"');
            expect(pflagStringSliceFields(commaField)).toEqual([commaTitle]);
            expect(pflagStringSliceFields(quoteField)).toEqual([quoteTitle]);
            expect(commaArgs).not.toContain(commaTitle);
            expect(quoteArgs).not.toContain(quoteTitle);
            // The Go reader's quoted-CRLF normalization is why resolution refuses CR/LF titles.
            expect(pflagStringSliceFields('"A\r\nB"')).toEqual(['A\nB']);
        });

        it('refuses a resolved project title containing CRLF before any PR or metadata write', () => {
            const title = 'A\r\nB';
            const { port, calls } = fakePort({
                knownProjects: [title],
                currentMetadata: { labels: [] },
            });
            expect(() =>
                publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                    projects: [title.toLowerCase()],
                })
            ).toThrow(/contains a CR or LF line break; refusing a title gh cannot round-trip/);
            expect(calls).toContain('projectList');
            expect(calls.some((call) => call.startsWith('push:') || call.startsWith('create:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('label:'))).toBe(false);
            expect(calls.some((call) => call.startsWith('metaEdit:') || call.startsWith('projectEdit:'))).toBe(false);
        });

        it('never inherits issue membership or derives a project from the subject type', () => {
            const bound = fakePort({
                issueTracker: { projectItems: [{ title: 'Issue Board' }] },
                knownProjects: ['Issue Board', 'Sourdaw Bugs', 'Explicit Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            publishLane(12, bound.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                projects: ['Explicit Board'],
            });
            expect(bound.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board',
            ]);
            expect(bound.calls.join('\n')).not.toContain('Issue Board');
            expect(bound.calls.join('\n')).not.toContain('Sourdaw Bugs');

            const issueless = fakePort({
                trees: [...otherAuthorLanes(), worktree({ path: CLEANUP_LANE, branch: 'agent/cleanup' })],
                cwd: CLEANUP_LANE,
                subject: 'fix(ui): urgent regression',
                knownProjects: ['Sourdaw Bugs', 'Explicit Board'],
                currentMetadata: { labels: [modelLabelName('glm-5.3')], projectTitles: [] },
            });
            publishLane(undefined, issueless.port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY, undefined, {
                projects: ['Explicit Board'],
            });
            expect(issueless.calls.filter((call) => call.startsWith('projectEdit:'))).toEqual([
                'projectEdit:88:Explicit Board',
            ]);
        });

        it('parses project rows and arguments and canonicalizes against the live listing', () => {
            expect(projectTitlesFromListing({ projects: [{ title: 'Roadmap' }, { title: 'Bugs' }] })).toEqual([
                'Roadmap',
                'Bugs',
            ]);
            expect(projectTitlesFromRow({ projectItems: [{ title: 'Roadmap' }, {}, { title: 'Roadmap' }] })).toEqual([
                'Roadmap',
            ]);
            expect(canonicalProjectTitle('ROADMAP', ['Roadmap'])).toBe('Roadmap');
            expect(() => canonicalProjectTitle('Nope', ['Roadmap'])).toThrow(
                /--project "Nope" matches no project in gh project list/
            );
            const projectList = projectListArgs('jcosta33');
            expect(projectList).toEqual([
                'project',
                'list',
                '--owner',
                'jcosta33',
                '--format',
                'json',
                '--limit',
                '1000',
                '--closed',
            ]);
            expect(Number(projectList[projectList.indexOf('--limit') + 1])).toBeGreaterThan(30);
            expect(pullRequestProjectItemsArgs(41)).toEqual([
                'pr',
                'view',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--json',
                'projectItems',
            ]);
            expect(addPullRequestProjectsArgs(41, ['Sourdaw Bugs', 'Roadmap'])).toEqual([
                'pr',
                'edit',
                '41',
                '--repo',
                'jcosta33/sourdaw',
                '--add-project',
                'Sourdaw Bugs',
                '--add-project',
                'Roadmap',
            ]);
        });

        it('uses the operator token for explicit project calls and the App token for the rest', () => {
            const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-project-operator-'));
            try {
                const log = join(root, 'gh.log');
                const ghPath = join(root, 'gh');
                writeFileSync(
                    ghPath,
                    [
                        '#!/usr/bin/env node',
                        "import { appendFileSync } from 'node:fs';",
                        'const args = process.argv.slice(2);',
                        `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                        "if (args[0] === 'project') console.log(JSON.stringify({ projects: [{ title: 'Sourdaw Bugs' }], totalCount: 1 }));",
                        "else if (args[0] === 'pr' && args[1] === 'view' && args.includes('projectItems')) console.log(JSON.stringify({ projectItems: [] }));",
                    ].join('\n')
                );
                chmodSync(ghPath, 0o700);
                const app: GhSession = {
                    configDir: join(root, 'app'),
                    env: { PATH: process.env.PATH, GH_TOKEN: 'app-token' },
                    dispose: () => undefined,
                };
                let sessions = 0;
                let disposed = 0;
                const operator = operatorSessionAccess({}, () => {
                    sessions += 1;
                    return {
                        session: {
                            configDir: join(root, 'operator'),
                            env: { PATH: process.env.PATH, GH_TOKEN: 'operator-token' },
                            dispose: () => {
                                disposed += 1;
                            },
                        },
                    };
                });
                const port = shellPort(app, root, root, { git: 'git', gh: ghPath }, operator);

                expect(port.knownProjectTitles()).toEqual(['Sourdaw Bugs']);
                expect(port.readPullRequestProjectTitles(88)).toEqual([]);
                port.applyPullRequestMetadata(88, {
                    addLabels: ['bug'],
                    removeLabels: [],
                    addProjectTitles: ['Sourdaw Bugs'],
                });
                operator.dispose();

                expect(sessions).toBe(1);
                expect(disposed).toBe(1);
                const entries = readFileSync(log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => parseJson<{ token: string; args: string[] }>(line, 'gh call log line'));
                expect(entries).toHaveLength(4);
                const isProjectCall = (entry: { args: string[] }) =>
                    entry.args[0] === 'project' ||
                    entry.args.includes('projectItems') ||
                    entry.args.includes('--add-project');
                for (const entry of entries.filter(isProjectCall)) {
                    expect(entry.token).toBe('operator-token');
                }
                for (const entry of entries.filter((entry) => !isProjectCall(entry))) {
                    expect(entry.token).toBe('app-token');
                }
            } finally {
                rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
            }
        });

        it('opens operatorSessionAccess only on first use and disposes it once', () => {
            let authCalls = 0;
            let disposeCalls = 0;
            const access = operatorSessionAccess({}, () => {
                authCalls += 1;
                return {
                    session: {
                        configDir: '/tmp/sourdaw-operator',
                        env: {},
                        dispose: () => {
                            disposeCalls += 1;
                        },
                    },
                };
            });

            access.dispose();
            expect(authCalls).toBe(0);
            expect(disposeCalls).toBe(0);

            access.session();
            access.session();
            expect(authCalls).toBe(1);
            expect(disposeCalls).toBe(0);

            access.dispose();
            expect(disposeCalls).toBe(1);
            access.dispose();
            expect(disposeCalls).toBe(1);
        });

        it('reports a failed metadata edit as safely re-assertable', () => {
            const { port, calls } = fakePort({ currentMetadata: { labels: [] } });
            port.applyPullRequestMetadata = () => {
                throw new Error('gh: Label does not exist');
            };

            expect(() => publishLane(12, port, undefined, TEST_INSTRUCTIONS, DEFAULT_SUMMARY)).toThrow(
                /the pull request exists, and rerunning pnpm lane:publish re-asserts its metadata safely/
            );
            expect(calls).toContain('push:agent/12/work');
            expect(calls.some((call) => call.startsWith('create:'))).toBe(true);
        });
    });
});

/**
 * The authorship gate is pinned against real Git so its delta semantics cannot drift from what the
 * push actually writes: a bare remote stands in for GitHub through `url.<remote>.insteadOf`, the
 * same substitution the push tests above use, and every git-backed port member is the real
 * `shellPort` one. Only the GitHub reads and writes are faked.
 */
// Each publication runs three isolated transports against real Git; the default 5s is too tight under load.
describe('push delta authorship gate', { timeout: 20_000 }, () => {
    const BRANCH = 'agent/12/authorship';
    const HUMAN_EMAIL = 'fixture@example.com';
    /** A human commit made under the fixture's own config differs from the stamp in all four fields. */
    const HUMAN_IDENTITY_MISMATCH = `author name Fixture, author email ${HUMAN_EMAIL}, committer name Fixture, committer email ${HUMAN_EMAIL}`;

    function commitInLane(lane: string, filename: string, message: string, author: 'bot' | 'human'): string {
        writeFileSync(join(lane, filename), `${filename}\n`);
        fixtureGit(lane, ['add', '--', filename]);
        const overrides: NodeJS.ProcessEnv =
            author === 'bot'
                ? {
                      GIT_AUTHOR_NAME: 'hplovecraft208[bot]',
                      GIT_AUTHOR_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                      GIT_COMMITTER_NAME: 'hplovecraft208[bot]',
                      GIT_COMMITTER_EMAIL: AUTHOR_BOT_COMMIT_EMAIL,
                  }
                : {};
        execFileSync('git', ['commit', '--no-gpg-sign', '-m', message], {
            cwd: lane,
            env: fixtureGitEnv(overrides),
            encoding: 'utf8',
        });
        return fixtureGit(lane, ['rev-parse', 'HEAD']);
    }

    function authorshipFixture(): {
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

    function dispose(fixture: ReturnType<typeof authorshipFixture>): void {
        fixture.session.dispose();
        rmSync(fixture.fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    }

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

    /** Commits with the App's identity except for the given overrides, so one field alone differs. */
    function commitWithIdentity(lane: string, filename: string, overrides: NodeJS.ProcessEnv): string {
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

            expect(message).toContain(`offending commits: ${offending} (${detail}).`);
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

    const FOREIGN_EMAIL = 'dependabot[bot]@users.noreply.github.com';

    /** Advances the fixture's `main` with one foreign-authored commit and pushes it to the remote. */
    function commitForeignMainAdvance(primary: string, remote: string): void {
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
    function mergeMainAsBot(lane: string): void {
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
            f.port.existingOpenPullRequest = () =>
                created
                    ? {
                          number: 88,
                          title: 'feat(gate): bot commit on merged main',
                          body: '',
                          baseRefName: parentBranch,
                          headRefOid: head,
                      }
                    : undefined;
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
            f.port.existingOpenPullRequest = () =>
                created
                    ? {
                          number: 88,
                          title: 'feat(gate): child bot commit',
                          body: '',
                          baseRefName: parentBranch,
                          headRefOid: head,
                      }
                    : undefined;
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

    /**
     * Squash-lands a human-authored parent lane onto the fixture main — one squash commit pushed to
     * the remote — then re-forks the child lane at the parent head and syncs it per the stack
     * workflow: a bot-authored merge of the parent head and the squash commit. Squash semantics keep
     * the parent's original commits off `main` forever, so the child retains them only through its
     * fork point, and only the parent-head exclusion can clear them from the gated range.
     */
    function mergedParentFixture(f: ReturnType<typeof authorshipFixture>): {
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
            f.port.existingOpenPullRequest = () =>
                created
                    ? {
                          number: 88,
                          title: 'feat(gate): child bot commit',
                          body: '',
                          baseRefName: 'main',
                          headRefOid: head,
                      }
                    : undefined;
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

describe('shared config contention in publisher ports', { timeout: 20_000 }, () => {
    function fixture() {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-publish-config-'));
        execFileSync('git', ['init', root], { stdio: 'ignore' });
        const lock = join(root, '.git', 'config.lock');
        const log = join(root, 'attempts');
        const shim = join(root, 'git-shim');
        const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
        writeFileSync(
            shim,
            `#!/usr/bin/env node\n` +
                `const { spawnSync } = require('node:child_process');\n` +
                `const { appendFileSync, existsSync, unlinkSync } = require('node:fs');\n` +
                `const args = process.argv.slice(2);\n` +
                `const result = spawnSync(${JSON.stringify(realGit)}, args, { stdio: 'inherit' });\n` +
                `if (args.includes('config') && !args.includes('--list') && !args.includes('--get')) { appendFileSync(${JSON.stringify(log)}, JSON.stringify([process.env.LC_ALL, process.env.TEST_SENTINEL]) + '\\n'); }\n` +
                `if (result.status !== 0 && existsSync(${JSON.stringify(lock)})) unlinkSync(${JSON.stringify(lock)});\n` +
                `process.exit(result.status ?? 1);\n`
        );
        chmodSync(shim, 0o700);
        const env = githubAuthorizationGitEnv({ PATH: process.env.PATH, TEST_SENTINEL: 'preserved', LC_ALL: 'other' });
        const session: GhSession = { configDir: root, env, dispose: () => {} };
        const port = shellPort(session, root, root, { git: shim, gh: 'gh' });
        const adoption = localAdoptionPort(
            { primaryRoot: root, commonDir: join(root, '.git'), gitPath: shim, ghPath: 'gh', originCommit: '' },
            env
        );
        const git = (args: string[]) => execFileSync(realGit, args, { cwd: root, encoding: 'utf8' }).trim();
        return { root, lock, log, port, adoption, git };
    }

    it.each(['publish', 'adoption'])('waits for a competing writer before recording the %s author model', (route) => {
        const f = fixture();
        try {
            writeFileSync(f.lock, 'competing writer');
            if (route === 'publish') {
                f.port.saveAuthorModel('fix/12/example', 'gpt-6.1-terra');
            } else {
                f.adoption.saveModel('fix/12/example', 'gpt-6.1-terra');
            }
            expect(f.git(['config', '--local', '--get', 'branch.fix/12/example.sourdaw-author-model'])).toBe(
                'gpt-6.1-terra'
            );
            expect(
                readFileSync(f.log, 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line))
            ).toEqual([
                ['C', 'preserved'],
                ['C', 'preserved'],
            ]);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('enables the local extension under contention even when an include says true', () => {
        const f = fixture();
        try {
            const include = join(f.root, 'included-config');
            writeFileSync(include, '[extensions]\nworktreeConfig = true\n');
            f.git(['config', '--local', 'include.path', include]);
            const identityKeys: Array<[string, string]> = [
                ['user.name', AUTHOR_BOT_COMMIT_NAME],
                ['user.email', AUTHOR_BOT_COMMIT_EMAIL],
                ['commit.gpgsign', 'false'],
            ];
            for (const [key, value] of identityKeys) {
                f.git(['config', '--worktree', key, value]);
                expect(f.git(['config', '--worktree', '--get', key])).toBe(value);
            }
            expect(f.adoption.identity(f.root)).toBe(false);
            writeFileSync(f.lock, 'competing writer');
            f.adoption.stamp(f.root);
            expect(f.adoption.identity(f.root)).toBe(true);
            expect(f.git(['config', '--local', '--get', 'extensions.worktreeConfig'])).toBe('true');
            expect(f.git(['config', '--worktree', '--get', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
            expect(
                readFileSync(f.log, 'utf8')
                    .trim()
                    .split('\n')
                    .slice(0, 2)
                    .map((line) => JSON.parse(line))
            ).toEqual([
                ['C', 'preserved'],
                ['C', 'preserved'],
            ]);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('stamps a lane without taking the shared lock when its extension is enabled', () => {
        const f = fixture();
        try {
            f.git(['config', '--local', 'extensions.worktreeConfig', 'true']);
            writeFileSync(f.lock, 'competing writer');
            f.adoption.stamp(f.root);
            expect(existsSync(f.lock)).toBe(true);
            expect(f.git(['config', '--worktree', '--get', 'user.email'])).toBe(AUTHOR_BOT_COMMIT_EMAIL);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });

    it('does not retry a config lock permission failure', () => {
        const error = new Error('error: could not lock config file /repo/File exists/config: Permission denied');
        const write = vi.fn(() => {
            throw error;
        });
        const wait = vi.fn();
        expect(() => runSharedConfigWrite(write, wait)).toThrow(error);
        expect(write).toHaveBeenCalledTimes(1);
        expect(wait).not.toHaveBeenCalled();
    });

    it('waits the default backoff between contended attempts', () => {
        const write = vi
            .fn<() => void>()
            .mockImplementationOnce(() => {
                throw new Error('git failed with exit 255: error: could not lock config file .git/config: File exists');
            })
            .mockImplementationOnce(() => {
                throw new Error('git failed with exit 255: error: could not lock config file .git/config: File exists');
            })
            .mockImplementationOnce(() => undefined);
        const sleep = vi.spyOn(Atomics, 'wait');
        try {
            runSharedConfigWrite(write);
            expect(write).toHaveBeenCalledTimes(3);
            expect(sleep.mock.calls.map((call) => call[3])).toEqual([50, 100]);
        } finally {
            sleep.mockRestore();
        }
    });

    it('propagates a non-lock Git failure without retrying', () => {
        const f = fixture();
        try {
            expect(() => f.port.saveAuthorModel('invalid\nbranch', 'model')).toThrow(/invalid key/);
            expect(readFileSync(f.log, 'utf8').trim().split('\n')).toHaveLength(1);
        } finally {
            rmSync(f.root, { recursive: true, force: true });
        }
    });
});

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
                /origin\/main changed after its permission-scoped token was minted/
            );
            expect(fixtureGit(remote, ['ls-remote', remote, `refs/heads/${BRANCH}`])).toBe('');
        } finally {
            session.dispose();
            rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
        }
    });
});

describe('draft-to-ready transition (--ready)', () => {
    const READY_HEAD = 'a'.repeat(40);
    const READY_OTHER = 'b'.repeat(40);
    const READY_BASE = 'c'.repeat(40);
    const READY_PR_ID = 'PR_kwDO5491Draft';

    function readinessRow(overrides: Partial<BranchPullRequestReadiness> = {}): BranchPullRequestReadiness {
        return {
            number: 77,
            id: READY_PR_ID,
            state: 'open',
            merged: false,
            isDraft: true,
            authorNodeId: AUTHOR_BOT_NODE_ID,
            authorType: 'Bot',
            authorLogin: 'hplovecraft208[bot]',
            headRefName: 'agent/12/work',
            headSha: READY_HEAD,
            baseRefName: 'main',
            ...overrides,
        };
    }

    function readyPort(
        input: FakeInput & {
            rows?: BranchPullRequestReadiness[];
            marked?: MarkedPullRequestReady;
        } = {}
    ) {
        const base = fakePort({
            headSha: READY_HEAD,
            baseSha: READY_BASE,
            remoteRead: { kind: 'present', sha: READY_HEAD },
            authorModel: null,
            ...input,
        });
        base.port.readBranchPullRequests = (branch) => {
            base.calls.push(`readBranchPrs:${branch}`);
            return input.rows ?? [readinessRow()];
        };
        base.port.markPullRequestReady = (pullRequestId, number) => {
            base.calls.push(`markReady:${pullRequestId}:${number}`);
            return (
                input.marked ?? {
                    id: pullRequestId,
                    number,
                    state: 'OPEN',
                    isDraft: false,
                    headRefName: 'agent/12/work',
                    headRefOid: READY_HEAD,
                    baseRefName: 'main',
                }
            );
        };
        return base;
    }

    it('parses --ready exclusively and documents it in --help', async () => {
        expect(parsePublishLaneArgs(['12', '--ready'])).toEqual({ issue: 12, ready: true, help: false });
        expect(parsePublishLaneArgs(['--lane', CLEANUP_LANE, '--ready'])).toEqual({
            lanePath: CLEANUP_LANE,
            ready: true,
            help: false,
        });
        expect(() => parsePublishLaneArgs(['12', '--ready', '--ready'])).toThrow(/usage/);
        for (const forbidden of [
            ['--relates'],
            ['--title', 'fix(a): b'],
            ['--summary', 'text'],
            ['--test', 'steps'],
            ['--model', 'glm-5.3'],
            ['--milestone', 'v1.0'],
            ['--project', 'Roadmap'],
            ['--label', 'bug'],
        ]) {
            expect(() => parsePublishLaneArgs(['12', '--ready', ...forbidden])).toThrow(
                /--ready cannot be combined with body, title, or metadata flags/
            );
        }
        expect(() => parsePublishLaneArgs(['--adopt-pr', '12', '--ready'])).toThrow(/usage/);

        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await expect(runPublishLaneCli(['--help'])).resolves.toBe(0);
            expect(log.mock.calls.flat().join('\n')).toContain(
                'pnpm lane:publish <issue-number | --lane <absolute-path>> --ready'
            );
        } finally {
            log.mockRestore();
        }
    });

    it('marks an owned draft PR ready with zero push or metadata writes even without an author model', () => {
        const f = readyPort({ behind: 5, ahead: 1 });
        expect(readyLanePullRequest(12, f.port)).toBe(77);
        expect(f.calls.filter((call) => call.startsWith('markReady:'))).toEqual([`markReady:${READY_PR_ID}:77`]);
        for (const forbiddenPrefix of [
            'push:',
            'create:',
            'edit:',
            'label:',
            'metaEdit:',
            'projectEdit:',
            'saveModel:',
            'issueView:',
            'projectList',
            'prProjects:',
        ]) {
            expect(f.calls.some((call) => call.startsWith(forbiddenPrefix))).toBe(false);
        }
    });

    it('replays idempotently with zero mutations when the PR is already ready', () => {
        const f = readyPort({ rows: [readinessRow({ isDraft: false })] });
        expect(readyLanePullRequest(12, f.port)).toBe(77);
        expect(f.calls.some((call) => call.startsWith('markReady:'))).toBe(false);
        expect(f.calls.some((call) => call.startsWith('push:'))).toBe(false);
        expect(f.calls.some((call) => call.startsWith('edit:'))).toBe(false);
        expect(f.logs).toContain(`pull request #77 is already ready for review at ${READY_HEAD}`);
    });

    it('verifies stacked draft parent base and legacy lane ownership', () => {
        const stacked = readyPort({
            rows: [readinessRow({ baseRefName: 'feat/parent' })],
            marked: {
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: 'agent/12/work',
                headRefOid: READY_HEAD,
                baseRefName: 'feat/parent',
            },
        });
        stacked.port.stackBase = () => ({
            branch: 'feat/parent',
            head: READY_BASE,
            parentNumber: 11,
            parentState: 'OPEN',
            parentHead: READY_BASE,
        });
        expect(readyLanePullRequest(12, stacked.port)).toBe(77);

        const legacyTree = worktree({ path: LEGACY_LANE, branch: LEGACY_BRANCH });
        const legacy = readyPort({
            trees: [worktree({ path: PRIMARY_ROOT, branch: 'main', locked: false }), legacyTree],
            cwd: LEGACY_LANE,
            existing: 77,
            rows: [readinessRow({ headRefName: LEGACY_BRANCH })],
            marked: {
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: LEGACY_BRANCH,
                headRefOid: READY_HEAD,
                baseRefName: 'main',
            },
        });
        legacy.port.adoptionRecord = () => {
            throw new Error('invalid adopted branch');
        };
        expect(readyLanePullRequest(undefined, legacy.port)).toBe(77);

        const foreignLegacy = readyPort({
            trees: [worktree({ path: PRIMARY_ROOT, branch: 'main', locked: false }), legacyTree],
            cwd: LEGACY_LANE,
            existing: 77,
            rows: [readinessRow({ headRefName: LEGACY_BRANCH, authorNodeId: 'BOT_foreign', authorLogin: 'other' })],
        });
        foreignLegacy.port.adoptionRecord = () => {
            throw new Error('invalid adopted branch');
        };
        expect(() => readyLanePullRequest(undefined, foreignLegacy.port)).toThrow(/other \(Bot:BOT_foreign\)/);
    });

    it('refuses authorization drift, missing ports, and unsafe lane states', () => {
        const missing = fakePort({ headSha: READY_HEAD, baseSha: READY_BASE });
        expect(() => readyLanePullRequest(12, missing.port)).toThrow(/requires branch pull-request read/);

        const mismatchedLane = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedLane.port, {
                lanePath: CLEANUP_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_HEAD,
                baseSha: READY_BASE,
            })
        ).toThrow(/publishing lane changed/);

        const mismatchedHead = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedHead.port, {
                lanePath: ISSUE_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_OTHER,
                baseSha: READY_BASE,
            })
        ).toThrow(/HEAD changed/);

        const mismatchedBase = readyPort();
        expect(() =>
            readyLanePullRequest(12, mismatchedBase.port, {
                lanePath: ISSUE_LANE,
                branch: 'agent/12/work',
                legacy: false,
                permissionClass: 'ordinary',
                headSha: READY_HEAD,
                baseSha: READY_OTHER,
            })
        ).toThrow(/origin\/main changed/);
    });

    it('wires shellPort REST and GraphQL readiness commands through the author GH_TOKEN', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-shell-ready-'));
        const ghLog = join(root, 'gh-calls.jsonl');
        const graphqlErrorFile = join(root, 'graphql-error');
        const fakeGh = join(root, 'gh');
        const session = createGhSession('ghs_author_token', { PATH: process.env.PATH });
        try {
            writeFileSync(
                fakeGh,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, existsSync } from 'node:fs';",
                    'const args = process.argv.slice(2);',
                    `appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    "if (args[0] === 'api' && args[1] === '--paginate') {",
                    `    console.log(JSON.stringify([[{ number: 77, node_id: ${JSON.stringify(READY_PR_ID)}, state: 'open', draft: true, merged_at: null, user: { node_id: ${JSON.stringify(AUTHOR_BOT_NODE_ID)}, type: 'Bot', login: 'hplovecraft208[bot]' }, head: { ref: 'agent/12/work', sha: ${JSON.stringify(READY_HEAD)}, repo: { full_name: 'jcosta33/sourdaw' } }, base: { ref: 'main', repo: { full_name: 'jcosta33/sourdaw' } } }]]));`,
                    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
                    `    const payload = { data: { markPullRequestReadyForReview: { pullRequest: { id: ${JSON.stringify(READY_PR_ID)}, number: 77, state: 'OPEN', isDraft: false, headRefName: 'agent/12/work', headRefOid: ${JSON.stringify(READY_HEAD)}, baseRefName: 'main' } } } };`,
                    `    if (existsSync(${JSON.stringify(graphqlErrorFile)})) { payload.errors = [{ message: 'boom' }]; }`,
                    '    console.log(JSON.stringify(payload));',
                    '} else { process.exit(1); }',
                    '',
                ].join('\n')
            );
            chmodSync(fakeGh, 0o700);
            const port = shellPort(session, root, root, { git: 'git', gh: fakeGh });
            expect(port.readBranchPullRequests?.('agent/12/work')).toEqual([readinessRow()]);
            expect(port.markPullRequestReady?.(READY_PR_ID, 77)).toEqual({
                id: READY_PR_ID,
                number: 77,
                state: 'OPEN',
                isDraft: false,
                headRefName: 'agent/12/work',
                headRefOid: READY_HEAD,
                baseRefName: 'main',
            });
            const calls: unknown[] = readFileSync(ghLog, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
            expect(calls[0]).toEqual({
                token: 'ghs_author_token',
                args: [
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/jcosta33/sourdaw/pulls?state=all&head=${encodeURIComponent('jcosta33:agent/12/work')}&per_page=100`,
                ],
            });
            expect(calls[1]).toEqual({
                token: 'ghs_author_token',
                args: [
                    'api',
                    'graphql',
                    '-f',
                    `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
                    '-f',
                    `pullRequestId=${READY_PR_ID}`,
                ],
            });
            writeFileSync(graphqlErrorFile, '1');
            expect(() => port.markPullRequestReady?.(READY_PR_ID, 77)).toThrow(/invalid GraphQL envelope/);
        } finally {
            session.dispose();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('guard receipt diagnostics: marks ready through the protected launcher and replays without pushing', () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-ready-launcher-'));
        const primary = join(fixtureRoot, 'primary');
        const authorizedLane = join(fixtureRoot, 'authorized-lane');
        const bin = join(fixtureRoot, 'bin');
        const pushLog = join(fixtureRoot, 'push.log');
        const prWriteLog = join(fixtureRoot, 'pr-write.log');
        const readyLog = join(fixtureRoot, 'ready.log');
        const ghCallsLog = join(fixtureRoot, 'gh-calls.jsonl');
        const stateFile = join(fixtureRoot, 'draft-state.json');
        try {
            initializeRepository(primary);
            mkdirSync(join(primary, 'scripts'), { recursive: true });
            for (const path of trustedDependencyPaths('lane:publish')) {
                mkdirSync(dirname(join(primary, path)), { recursive: true });
                const fixtureSource = readFileSync(join(import.meta.dirname, '../..', path), 'utf8');
                let fetchFixture = '';
                if (path === 'scripts/githubAppIdentity.ts') {
                    fetchFixture =
                        '\nglobalThis.fetch = async (url, init = {}) => {\n' +
                        "  if (String(url).endsWith('/access_tokens')) { const body = JSON.parse(String(init.body)); return new Response(JSON.stringify({ token: 'ghs_minted', permissions: body.permissions }), { status: 201 }); }\n" +
                        "  if (String(url).endsWith('/app')) return new Response(JSON.stringify({ slug: 'renamed-author' }), { status: 200 });\n" +
                        "  if (String(url).includes('/users/')) return new Response(JSON.stringify({ login: 'renamed-author[bot]', node_id: 'BOT_kgDOEv71mA', type: 'Bot' }), { status: 200 });\n" +
                        "  return new Response('{}', { status: 404 });\n" +
                        '};\n';
                }
                writeFileSync(join(primary, path), fixtureSource + fetchFixture);
            }
            writeLocalLauncher(
                join(primary, 'scripts', 'trustedGithubWriteBootstrap.ts'),
                launcherFixtureOrigin(primary)
            );
            writeTrustedLauncherRuntime(primary);
            writeFileSync(
                join(primary, 'package.json'),
                JSON.stringify({
                    type: 'module',
                    private: true,
                    scripts: { 'lane:publish': 'node scripts/trustedGithubWriteBootstrap.ts lane:publish' },
                })
            );
            fixtureGit(primary, ['add', '.']);
            fixtureGit(primary, ['commit', '--no-gpg-sign', '-m', 'test: trusted ready']);
            fixtureGit(primary, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
            publishLauncherOrigin((args) => fixtureGit(primary, args), launcherFixtureOrigin(primary));
            const fixtureBase = fixtureGit(primary, ['rev-parse', 'HEAD']);
            const authorizedHead = addLockedLane(primary, authorizedLane, 'fix/12/ready-lane', 'ready.txt');
            const receipt: GuardFailureReceipt = {
                version: 1,
                lane: 'authorized-lane',
                branch: 'fix/12/ready-lane',
                headSha: authorizedHead,
                failedAt: '2026-12-28T00:00:00.000Z',
                reason: 'monitor',
                command: 'pnpm',
                args: ['test:run'],
                profile: 'focused',
                peakRssBytes: 100,
                maxRssBytes: 200,
                durationMs: 1000,
            };
            writeGuardFailureReceipt(primary, receipt);
            const receiptPath = join(primary, '.agents/guard-failures/authorized-lane.json');
            const receiptBytes = readFileSync(receiptPath);
            expect(readGuardFailureReceipt(primary, 'authorized-lane')).toEqual(receipt);
            const { privateKey } = generateKeyPairSync('rsa', {
                modulusLength: 2048,
                privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
                publicKeyEncoding: { type: 'spki', format: 'pem' },
            });
            writeFileSync(
                join(primary, '.env.sourdaw-author'),
                'SOURDAW_GITHUB_APP_ID=1\n' +
                    'SOURDAW_GITHUB_APP_INSTALLATION_ID=1\n' +
                    `SOURDAW_GITHUB_APP_PRIVATE_KEY="${privateKey.replaceAll('\n', '\\n')}"\n`
            );
            writeFileSync(stateFile, JSON.stringify({ draft: true }));

            mkdirSync(bin);
            const systemGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
            const gitWrapper = join(bin, 'git');
            writeFileSync(
                gitWrapper,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, writeFileSync } from 'node:fs';",
                    "import { join } from 'node:path';",
                    "import { spawnSync } from 'node:child_process';",
                    'const args = process.argv.slice(2);',
                    `const launcherOrigin = args.includes(${JSON.stringify(pathToFileURL(launcherFixtureOrigin(primary)).href)});`,
                    "if (args.includes('fetch') && !launcherOrigin) {",
                    "    const gitDirArg = args.find((arg) => arg.startsWith('--git-dir='));",
                    `    if (gitDirArg) writeFileSync(join(gitDirArg.slice('--git-dir='.length), 'FETCH_HEAD'), ${JSON.stringify(`${fixtureBase}\t\tbranch 'main' of https://github.com/jcosta33/sourdaw.git\n`)});`,
                    '    process.exit(0);',
                    '}',
                    "if (args.includes('ls-remote') && !launcherOrigin) {",
                    `    console.log(${JSON.stringify(`${authorizedHead}\trefs/heads/fix/12/ready-lane`)});`,
                    '    process.exit(0);',
                    '}',
                    "if (args.includes('push')) {",
                    `    appendFileSync(${JSON.stringify(pushLog)}, args.join(' ') + '\\n');`,
                    '    process.exit(1);',
                    '}',
                    `const result = spawnSync(${JSON.stringify(systemGit)}, args, { stdio: ['inherit', 'inherit', 'pipe'], env: process.env });`,
                    'if (result.stderr) process.stderr.write(result.stderr);',
                    'process.exit(result.status ?? 1);',
                    '',
                ].join('\n')
            );
            chmodSync(gitWrapper, 0o700);
            const ghWrapper = join(bin, 'gh');
            writeFileSync(
                ghWrapper,
                [
                    '#!/usr/bin/env node',
                    "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
                    'const args = process.argv.slice(2);',
                    "if (args[0] === 'repo') console.log('jcosta33/sourdaw');",
                    "else if (args[0] === 'api' && args[1] === '--paginate') {",
                    `    appendFileSync(${JSON.stringify(ghCallsLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    `    const state = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, 'utf8'));`,
                    `    console.log(JSON.stringify([[{ number: 91, node_id: ${JSON.stringify(READY_PR_ID)}, state: 'open', draft: state.draft, merged_at: null, user: { node_id: ${JSON.stringify(AUTHOR_BOT_NODE_ID)}, type: 'Bot', login: 'hplovecraft208[bot]' }, head: { ref: 'fix/12/ready-lane', sha: ${JSON.stringify(authorizedHead)}, repo: { full_name: 'jcosta33/sourdaw' } }, base: { ref: 'main', repo: { full_name: 'jcosta33/sourdaw' } } }]]));`,
                    "} else if (args[0] === 'api' && args[1] === 'graphql') {",
                    `    appendFileSync(${JSON.stringify(ghCallsLog)}, JSON.stringify({ token: process.env.GH_TOKEN, args }) + '\\n');`,
                    `    appendFileSync(${JSON.stringify(readyLog)}, JSON.stringify(args) + '\\n');`,
                    `    writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ draft: false }));`,
                    `    console.log(JSON.stringify({ data: { markPullRequestReadyForReview: { pullRequest: { id: ${JSON.stringify(READY_PR_ID)}, number: 91, state: 'OPEN', isDraft: false, headRefName: 'fix/12/ready-lane', headRefOid: ${JSON.stringify(authorizedHead)}, baseRefName: 'main' } } } }));`,
                    "} else if (args[0] === 'pr' && (args[1] === 'create' || args[1] === 'edit')) {",
                    `    appendFileSync(${JSON.stringify(prWriteLog)}, args.join(' ') + '\\n');`,
                    '    process.exit(1);',
                    '} else { process.exit(1); }',
                    '',
                ].join('\n')
            );
            chmodSync(ghWrapper, 0o700);
            const launcherEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` };

            const first = runTrustedLanePublish(primary, ['12', '--ready'], launcherEnv);
            expect(first).toContain('pull request #91 marked ready for review');
            expect(first.trim().split('\n').at(-1)).toBe('91');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            expect(existsSync(pushLog)).toBe(false);
            expect(existsSync(prWriteLog)).toBe(false);
            expect(readFileSync(readyLog, 'utf8').trim().split('\n')).toHaveLength(1);

            const replay = runTrustedLanePublish(primary, ['12', '--ready'], launcherEnv);
            expect(replay).toContain('pull request #91 is already ready for review');
            expect(replay.trim().split('\n').at(-1)).toBe('91');
            expect(readFileSync(receiptPath)).toEqual(receiptBytes);
            expect(existsSync(pushLog)).toBe(false);
            expect(existsSync(prWriteLog)).toBe(false);
            expect(readFileSync(readyLog, 'utf8').trim().split('\n')).toHaveLength(1);
            const ghCalls: unknown[] = readFileSync(ghCallsLog, 'utf8')
                .trim()
                .split('\n')
                .map((line) => JSON.parse(line));
            const restArgs = [
                'api',
                '--paginate',
                '--slurp',
                'repos/jcosta33/sourdaw/pulls?state=all&head=jcosta33%3Afix%2F12%2Fready-lane&per_page=100',
            ];
            expect(ghCalls).toEqual([
                { token: 'ghs_minted', args: restArgs },
                {
                    token: 'ghs_minted',
                    args: [
                        'api',
                        'graphql',
                        '-f',
                        `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
                        '-f',
                        `pullRequestId=${READY_PR_ID}`,
                    ],
                },
                { token: 'ghs_minted', args: restArgs },
            ]);
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true });
        }
    }, 60_000);
});
