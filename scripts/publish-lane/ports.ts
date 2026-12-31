import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
    FORMAT_DIAGNOSTIC_BYTE_LIMIT,
    formattingGrowthWarnings,
    isFormattingAdvisoryRow,
} from '../formattingSizeAdvisory.ts';
import {
    AUTHOR_BOT_NODE_ID,
    GITHUB_HTTPS_REMOTE,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
    authenticateOrchestratorSession,
    parseGraphqlResponse,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
    tokenFreeGitEnv,
    type GhSession,
} from '../githubAppIdentity.ts';
import { withIsolatedGitTransport, withIsolatedReadGitTransport, type GitRunner } from '../isolatedGitTransport.ts';
import {
    assertNoAdoptionGuardFailure,
    fail,
    observeAdoptedPullRequest,
    readLaneAdoptionRecord,
    saveLaneAdoptionRecord,
} from '../prContract.ts';
import { measure, SIZE_POLICY } from '../prSizeMeasurement.ts';
import {
    branchPullRequestsArgs,
    markPullRequestReadyArgs,
    parseBranchPullRequests,
    parseMarkedPullRequestReady,
} from '../pullRequestReadiness.ts';
import { changedReviewPaths, formatReviewDiffSummary, summarizeReviewDiff } from '../reviewDiffSummary.ts';
import { runSharedConfigWrite, sharedConfigWriteEnv } from '../sharedGitConfig.ts';
import {
    assertStackAcyclic,
    parseStackParents,
    readLaneStack,
    readRegisteredLaneStack,
    stackParentQuery,
    stackPublicationBase,
    writeLaneStack,
} from '../stackedLanes.ts';

import { laneSubjectArgs, readCommitIdentities, readObjectStoreRewrites } from './authorship.ts';
import {
    conflictingPathsFromMergeTree,
    existingOpenPullRequestArgs,
    issueTrackerMetadataArgs,
    isAncestorCommit,
    lookupIssueExists,
    lsRemoteHeadSha,
    matchingOpenPullRequest,
    openMilestoneTitlesArgs,
    projectListArgs,
    pullRequestMergeabilityArgs,
    pullRequestMetadataArgs,
    pullRequestProjectItemsArgs,
    updatePullRequestArgs,
} from './github-queries.ts';
import { parsePublishWorktrees } from './lane-selection.ts';
import {
    addPullRequestProjectsArgs,
    applyPullRequestMetadataArgs,
    ensureModelLabelArgs,
    labelListArgs,
    labelRowsFromListing,
    mergeabilityFromPullRequestRow,
    openMilestoneTitlesFromRows,
    projectTitlesFromListing,
    projectTitlesFromRow,
    pullRequestLabelMetadataFromRow,
    trackerMetadataFromIssueRow,
} from './metadata.ts';

import type {
    IssueTrackerRow,
    OpenPullRequestRow,
    OperatorSessionAccess,
    PublishLanePort,
    PullRequestMetadataRow,
} from './contracts.ts';

function readRemoteMainBaseSha(transport: GitRunner): string {
    transport.run(['fetch', '--no-tags', GITHUB_HTTPS_REMOTE, 'refs/heads/main']);
    return transport.capture(['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
}

export function operatorSessionAccess(
    env: NodeJS.ProcessEnv,
    authenticate: (input: { env: NodeJS.ProcessEnv }) => { session: GhSession } = authenticateOrchestratorSession
): OperatorSessionAccess {
    let opened: GhSession | undefined;
    return {
        session: () => {
            if (opened === undefined) {
                opened = authenticate({ env }).session;
            }
            return opened;
        },
        dispose: () => {
            opened?.dispose();
            opened = undefined;
        },
    };
}

export function fetchPublishBaseSha(gitPath: string, primaryRoot: string, env: NodeJS.ProcessEnv): string {
    return withIsolatedReadGitTransport(
        {
            capture: (args) => spawnCapture(gitPath, args, { cwd: primaryRoot, env }),
            run: (args) => spawnRun(gitPath, args, { cwd: primaryRoot, env }),
        },
        readRemoteMainBaseSha
    );
}

type ShellPortContext = {
    primaryRoot: string;
    cwd: string;
    session: GhSession;
    executables: { git: string; gh: string };
    repositoryGit: (directory: string) => GitRunner;
    credential: { token: string; helperDir: string };
    gh: (args: string[]) => string;
    ghRun: (args: string[]) => void;
    operatorGh: (args: string[]) => string;
    operatorGhRun: (args: string[]) => void;
    repositoryOwner: string;
};

function createGitReadPort(
    shell: ShellPortContext
): Pick<
    PublishLanePort,
    | 'baseSha'
    | 'worktrees'
    | 'cwd'
    | 'aheadBehind'
    | 'dirty'
    | 'laneSubject'
    | 'commitIdentities'
    | 'objectStoreRewrites'
    | 'headSha'
    | 'remoteBranchSha'
    | 'isAncestor'
> {
    return {
        baseSha: () =>
            withIsolatedGitTransport(shell.repositoryGit(shell.primaryRoot), shell.credential, readRemoteMainBaseSha),
        worktrees: () =>
            parsePublishWorktrees(
                spawnCapture(shell.executables.git, ['worktree', 'list', '--porcelain', '-z'], {
                    cwd: shell.primaryRoot,
                    env: shell.session.env,
                })
            ),
        cwd: () => shell.cwd,
        aheadBehind: (lane, baseSha, headSha) => {
            const output = spawnCapture(
                shell.executables.git,
                ['rev-list', '--left-right', '--count', `${baseSha}...${headSha}`],
                {
                    cwd: lane,
                    env: shell.session.env,
                }
            );
            const [behindText, aheadText] = output.split(/\s+/);
            const behind = Number(behindText);
            const ahead = Number(aheadText);
            if (!Number.isSafeInteger(behind) || !Number.isSafeInteger(ahead)) {
                fail('cannot prove lane ahead/behind origin/main');
            }
            return { ahead, behind };
        },
        dirty: (lane) =>
            spawnCapture(shell.executables.git, ['status', '--porcelain=v1', '--untracked-files=all'], {
                cwd: lane,
                env: shell.session.env,
            }) !== '',
        laneSubject: (lane, baseSha, headSha, excludedBaseShas) =>
            spawnCapture(shell.executables.git, laneSubjectArgs(baseSha, headSha, excludedBaseShas), {
                cwd: lane,
                env: shell.session.env,
            }) || undefined,
        commitIdentities: (lane, deltaBaseSha, excludedBaseShas, headSha) =>
            readCommitIdentities(lane, deltaBaseSha, excludedBaseShas, headSha, (args, cwd) =>
                // Untrimmed: the parse splits off exactly one record terminator itself, so a
                // genuinely empty trailing field survives the read instead of vanishing into the trim.
                spawnCapture(shell.executables.git, args, { cwd, env: shell.session.env, trim: false })
            ),
        objectStoreRewrites: (lane) =>
            readObjectStoreRewrites(lane, (args, cwd) =>
                spawnCapture(shell.executables.git, args, { cwd, env: shell.session.env })
            ),
        headSha: (lane) =>
            spawnCapture(shell.executables.git, ['rev-parse', 'HEAD'], { cwd: lane, env: shell.session.env }),
        remoteBranchSha: (branch) => {
            const output = withIsolatedGitTransport(
                shell.repositoryGit(shell.primaryRoot),
                shell.credential,
                (transport) => transport.capture(['ls-remote', '--heads', GITHUB_HTTPS_REMOTE])
            );
            if (output === '') {
                return { kind: 'unreadable' };
            }
            const sha = lsRemoteHeadSha(output, branch);
            return sha === undefined ? { kind: 'absent' } : { kind: 'present', sha };
        },
        isAncestor: (ancestorSha, descendantSha, lane) =>
            isAncestorCommit(lane, ancestorSha, descendantSha, shell.session.env, shell.executables.git),
    };
}

function createGitWritePort(
    shell: ShellPortContext
): Pick<
    PublishLanePort,
    'push' | 'reportDiff' | 'reportOpeningSize' | 'reportUpdatingSize' | 'changedPaths' | 'conflictingPaths'
> {
    return {
        push: (lane, branch, headSha) => {
            const disabledHooksPath = join(shell.session.configDir, 'disabled-hooks');
            mkdirSync(disabledHooksPath, { recursive: true, mode: 0o700 });
            const pushArgs = ['-c', `core.hooksPath=${disabledHooksPath}`, 'push', '--no-verify', GITHUB_HTTPS_REMOTE];
            withIsolatedGitTransport(shell.repositoryGit(lane), shell.credential, (transport) => {
                transport.run([...pushArgs, `${headSha}:refs/heads/${branch}`]);
            });
        },
        reportDiff: (lane, base, head) => {
            const result = spawnSync(shell.executables.git, ['diff', '--numstat', '-z', `${base}...${head}`], {
                cwd: lane,
                env: tokenFreeGitEnv(shell.session.env),
            });
            if (result.error !== undefined) {
                throw result.error;
            }
            if (result.status !== 0) {
                fail(result.stderr.toString('utf8') || 'cannot measure publication diff');
            }
            console.log(formatReviewDiffSummary(summarizeReviewDiff(lane, result.stdout)));
        },
        reportOpeningSize: (lane, base, head) => {
            try {
                const result = measure(base, head, lane, shell.executables.git);
                const { files, added, deleted } = result.categories.production;
                if (!result.productionLines.complete) {
                    console.log('Production line evidence is incomplete; binary changes have unknown line counts.');
                }
                if (result.advisory.warn === true) {
                    console.log(`PR size warning: ${files} production files, +${added}/-${deleted} lines.`);
                    console.log('Consider splitting independent changes.');
                }
                const formattingRows = result.rows;
                const candidateRows = formattingRows.filter(isFormattingAdvisoryRow);
                const objectCandidates = candidateRows.flatMap((row) => [row.old?.oid, row.next?.oid]);
                const objects = objectCandidates.filter((oid): oid is string => oid !== undefined);
                const sizes = readBlobSizes(lane, objects, shell.executables.git);
                const warnings = formattingGrowthWarnings(formattingRows, sizes);
                if (warnings.length > 0) {
                    console.log(
                        `Formatting diagnostic advisory: ${warnings.join(', ')} exceed the ${FORMAT_DIAGNOSTIC_BYTE_LIMIT} byte suggestion limit.`
                    );
                }
            } catch {
                console.log('PR size advisory unavailable. Publication will continue.');
            }
        },
        reportUpdatingSize: (lane, base, previousHead, proposedHead) => {
            try {
                const previous = measure(base, previousHead, lane, shell.executables.git);
                const proposed = measure(base, proposedHead, lane, shell.executables.git);
                if (previous.mergeBase !== proposed.mergeBase) {
                    console.log('PR size advisory unavailable. Publication will continue.');
                    return;
                }

                const previousLines = previous.productionLines;
                const proposedLines = proposed.productionLines;
                const lineGrowth =
                    previousLines.complete && proposedLines.complete && proposedLines.known > previousLines.known;
                const fileGrowth = proposed.categories.production.files > previous.categories.production.files;
                if (!fileGrowth && (!previousLines.complete || !proposedLines.complete)) {
                    console.log('PR size advisory unavailable. Publication will continue.');
                    return;
                }

                const reachedWarning =
                    proposed.advisory.warn === true || proposed.categories.production.files >= SIZE_POLICY.warnFiles;
                if ((fileGrowth || lineGrowth) && reachedWarning) {
                    const counts = proposedLines.complete
                        ? `+${proposed.categories.production.added}/-${proposed.categories.production.deleted} lines.`
                        : 'line counts incomplete.';
                    console.log(
                        `PR size warning: existing PR grew to ${proposed.categories.production.files} production files, ${counts}`
                    );
                    console.log('Consider splitting independent changes.');
                }
            } catch {
                console.log('PR size advisory unavailable. Publication will continue.');
            }
        },
        // Merge-base range, like reportDiff above: a two-dot range would diff against main's moving
        // tip, so unrelated origin/main movement past the merge base would fabricate product scope
        // for a lane that never touched it. Classified from the lane root like reportDiff, so the
        // gate and the size report cannot disagree about a linguist-generated marking.
        changedPaths: (lane, baseSha, headSha) =>
            changedReviewPaths(
                lane,
                Buffer.from(
                    spawnCapture(shell.executables.git, ['diff', '--numstat', '-z', `${baseSha}...${headSha}`], {
                        cwd: lane,
                        env: shell.session.env,
                        trim: false,
                    })
                )
            ),
        conflictingPaths: (lane, base, head) => {
            const result = spawnSync(shell.executables.git, ['merge-tree', '--write-tree', '--name-only', base, head], {
                cwd: lane,
                env: tokenFreeGitEnv(shell.session.env),
                encoding: 'utf8',
            });
            // Exit 1 is `merge-tree` reporting conflicts, and only that status writes the path
            // block. A clean merge or a failed command names no path, and the report says exactly
            // that rather than inventing one.
            return result.status === 1 ? conflictingPathsFromMergeTree(result.stdout) : [];
        },
    };
}

function readBlobSizes(cwd: string, objects: string[], git: string): Map<string, number | undefined> {
    const sizes = new Map<string, number | undefined>();
    const uniqueObjects = [...new Set(objects)];
    if (uniqueObjects.length === 0) {
        return sizes;
    }
    for (let index = 0; index < uniqueObjects.length; index += 256) {
        const batch = uniqueObjects.slice(index, index + 256);
        const result = spawnSync(git, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
            cwd,
            env: tokenFreeGitEnv(process.env),
            encoding: 'utf8',
            input: `${batch.join('\n')}\n`,
        });
        if (result.status !== 0) {
            continue;
        }
        for (const line of result.stdout.trim().split(/\r?\n/u)) {
            const [oid, type, rawSize] = line.split(/\s+/u);
            if (oid && type === 'blob') {
                const size = Number(rawSize);
                sizes.set(oid, Number.isSafeInteger(size) && size >= 0 ? size : undefined);
            }
        }
    }
    return sizes;
}

function createGitHubReadPort(
    shell: ShellPortContext
): Pick<
    PublishLanePort,
    | 'issueExists'
    | 'existingOpenPullRequest'
    | 'readBranchPullRequests'
    | 'markPullRequestReady'
    | 'adoptionRecord'
    | 'adoptionIntent'
    | 'observeAdoption'
    | 'stackBase'
    | 'readPullRequestMergeability'
> {
    return {
        issueExists: (issue) => lookupIssueExists(shell.executables.gh, issue, shell.primaryRoot, shell.session.env),
        existingOpenPullRequest: (branch) => {
            const rows = parseJson<OpenPullRequestRow[]>(
                shell.gh(existingOpenPullRequestArgs(branch)),
                'open pull-request query'
            );
            return matchingOpenPullRequest(rows, branch);
        },
        readBranchPullRequests: (branch) =>
            parseBranchPullRequests(
                parseJson<unknown>(
                    shell.gh(branchPullRequestsArgs(REQUIRED_REPOSITORY, branch)),
                    'branch pull-request query'
                ),
                REQUIRED_REPOSITORY,
                branch
            ),
        markPullRequestReady: (pullRequestId, number) =>
            parseMarkedPullRequestReady(
                parseGraphqlResponse<unknown>(
                    shell.gh(markPullRequestReadyArgs(pullRequestId)),
                    `mark pull request #${number} ready`
                )
            ),
        adoptionRecord: (branch) => {
            const record = readLaneAdoptionRecord(shell.primaryRoot, branch);
            if (record !== undefined) {
                assertNoAdoptionGuardFailure(shell.primaryRoot, branch);
            }
            return record;
        },
        adoptionIntent: (branch) => readLaneAdoptionRecord(shell.primaryRoot, branch, true),
        observeAdoption: (pr) => observeAdoptedPullRequest(pr, REQUIRED_REPOSITORY, AUTHOR_BOT_NODE_ID, shell.gh),
        stackBase: (lane, branch, head, main) => {
            const descriptor = readRegisteredLaneStack(shell.primaryRoot, branch, (args) =>
                spawnCapture(shell.executables.git, args, { cwd: shell.primaryRoot, env: shell.session.env })
            );
            if (descriptor === undefined) {
                return undefined;
            }
            assertStackAcyclic(descriptor, (parentBranch) => readLaneStack(shell.primaryRoot, parentBranch));
            const context = stackPublicationBase(descriptor, head, main, {
                parents: (parentBranch) => parseStackParents(shell.gh(stackParentQuery(parentBranch))),
                isAncestor: (ancestor, descendant) =>
                    isAncestorCommit(lane, ancestor, descendant, shell.session.env, shell.executables.git),
            });
            return {
                branch: context.branch,
                head: context.head,
                parentNumber: context.parent.number,
                parentState: context.parent.state,
                parentHead: context.parent.headSha,
            };
        },
        readPullRequestMergeability: (number) => {
            try {
                return mergeabilityFromPullRequestRow(
                    parseJson<{ mergeable?: unknown }>(
                        shell.gh(pullRequestMergeabilityArgs(number)),
                        `pull request #${number} mergeability`
                    )
                );
            } catch {
                // GitHub computes mergeability lazily, and the push has already landed. A failed or
                // unreadable read is uncertainty, never a conflict and never a refusal.
                return 'unknown';
            }
        },
    };
}

function createGitHubWritePort(
    shell: ShellPortContext
): Pick<
    PublishLanePort,
    | 'saveAdoptionIntent'
    | 'pinStackParent'
    | 'createPullRequest'
    | 'updatePullRequest'
    | 'saveAuthorModel'
    | 'readAuthorModel'
    | 'ensureModelLabel'
    | 'applyPullRequestMetadata'
    | 'log'
> {
    return {
        saveAdoptionIntent: (branch, intent) => saveLaneAdoptionRecord(shell.primaryRoot, branch, intent),
        pinStackParent: (branch, number) => {
            const descriptor = readLaneStack(shell.primaryRoot, branch);
            if (descriptor === undefined) {
                fail('stack descriptor disappeared before publication');
            }
            writeLaneStack(shell.primaryRoot, { ...descriptor, parentPullRequest: number });
        },
        createPullRequest: ({ branch, title, body, base }) => {
            const url = shell.gh([
                'pr',
                'create',
                '--repo',
                REQUIRED_REPOSITORY,
                '--base',
                base ?? REQUIRED_BASE_BRANCH,
                '--head',
                branch,
                '--title',
                title,
                '--body',
                body,
            ]);
            const number = Number(url.split('/').at(-1));
            if (!Number.isSafeInteger(number) || number <= 0) {
                fail(`gh pr create returned an unreadable url: ${url}`);
            }
            return number;
        },
        updatePullRequest: (number, input) => {
            shell.ghRun(updatePullRequestArgs(number, input.body, input.title));
        },
        saveAuthorModel: (branch, model) => {
            runSharedConfigWrite(() =>
                spawnRun(shell.executables.git, ['config', `branch.${branch}.sourdaw-author-model`, model], {
                    cwd: shell.primaryRoot,
                    env: sharedConfigWriteEnv(shell.session.env),
                })
            );
        },
        readAuthorModel: (branch) => {
            const value = spawnCapture(
                shell.executables.git,
                ['config', '--get', '--default', '', `branch.${branch}.sourdaw-author-model`],
                { cwd: shell.primaryRoot, env: shell.session.env }
            );
            return value === '' ? undefined : value;
        },
        ensureModelLabel: (model) => {
            shell.ghRun(ensureModelLabelArgs(model));
        },
        applyPullRequestMetadata: (number, plan) => {
            if (plan.addLabels.length > 0 || plan.removeLabels.length > 0 || plan.milestoneTitle !== undefined) {
                shell.ghRun(applyPullRequestMetadataArgs(number, plan));
            }
            if (plan.addProjectTitles.length > 0) {
                shell.operatorGhRun(addPullRequestProjectsArgs(number, plan.addProjectTitles));
            }
        },
        log: (message) => {
            console.log(message);
        },
    };
}

function createMetadataPort(
    shell: ShellPortContext
): Pick<
    PublishLanePort,
    | 'readIssueTrackerMetadata'
    | 'openMilestoneTitles'
    | 'knownProjectTitles'
    | 'readPullRequestProjectTitles'
    | 'knownLabels'
    | 'readPullRequestMetadata'
> {
    return {
        readIssueTrackerMetadata: (issue) =>
            trackerMetadataFromIssueRow(
                parseJson<IssueTrackerRow>(
                    shell.gh(issueTrackerMetadataArgs(issue)),
                    `issue #${issue} tracker metadata`
                )
            ),
        openMilestoneTitles: () =>
            openMilestoneTitlesFromRows(
                parseJson<unknown>(shell.gh(openMilestoneTitlesArgs()), 'open milestone titles')
            ),
        knownProjectTitles: () =>
            projectTitlesFromListing(
                parseJson<unknown>(shell.operatorGh(projectListArgs(shell.repositoryOwner)), 'project list')
            ),
        readPullRequestProjectTitles: (number) =>
            projectTitlesFromRow(
                parseJson<{ projectItems?: unknown[] }>(
                    shell.operatorGh(pullRequestProjectItemsArgs(number)),
                    `pull request #${number} project membership`
                )
            ),
        knownLabels: () => labelRowsFromListing(parseJson<unknown>(shell.gh(labelListArgs()), 'repository label list')),
        readPullRequestMetadata: (number) =>
            pullRequestLabelMetadataFromRow(
                parseJson<PullRequestMetadataRow>(
                    shell.gh(pullRequestMetadataArgs(number)),
                    `pull request #${number} metadata`
                )
            ),
    };
}

export function shellPort(
    session: GhSession,
    cwd: string = process.cwd(),
    resolvedPrimaryRoot?: string,
    executables: { git: string; gh: string } = { git: 'git', gh: 'gh' },
    operator?: OperatorSessionAccess
): PublishLanePort {
    const primaryRoot =
        resolvedPrimaryRoot ??
        resolvePrimaryRoot(
            (_command, args, directory) => spawnCapture(executables.git, args, { cwd: directory, env: session.env }),
            cwd
        );
    const token = session.env.GH_TOKEN ?? '';
    const [repositoryOwner] = REQUIRED_REPOSITORY.split('/');
    if (repositoryOwner === undefined) {
        fail(`invalid GitHub repository: ${REQUIRED_REPOSITORY}`);
    }
    const repositoryGit = (directory: string): GitRunner => ({
        capture: (args) => spawnCapture(executables.git, args, { cwd: directory, env: session.env }),
        run: (args) => spawnRun(executables.git, args, { cwd: directory, env: session.env }),
    });
    const credential = { token, helperDir: session.configDir };
    const gh = (args: string[]) => spawnCapture(executables.gh, args, { cwd: primaryRoot, env: session.env });
    const ghRun = (args: string[]) => spawnRun(executables.gh, args, { cwd: primaryRoot, env: session.env });
    const operatorEnv = () => {
        if (operator === undefined) {
            fail('project membership needs the verified operator credential, which this port was built without');
        }
        return operator.session().env;
    };
    const operatorGh = (args: string[]) => spawnCapture(executables.gh, args, { cwd: primaryRoot, env: operatorEnv() });
    const operatorGhRun = (args: string[]) => spawnRun(executables.gh, args, { cwd: primaryRoot, env: operatorEnv() });
    const shell: ShellPortContext = {
        primaryRoot,
        cwd,
        session,
        executables,
        repositoryGit,
        credential,
        gh,
        ghRun,
        operatorGh,
        operatorGhRun,
        repositoryOwner,
    };
    return {
        ...createGitReadPort(shell),
        ...createGitWritePort(shell),
        ...createGitHubReadPort(shell),
        ...createGitHubWritePort(shell),
        ...createMetadataPort(shell),
    };
}
