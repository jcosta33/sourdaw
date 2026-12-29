#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    AUTHOR_BOT_NODE_ID,
    assertRequiredRepository,
    authenticatePublishingAuthor,
    isAuthorBotNodeId,
    spawnCapture,
} from './githubAppIdentity.ts';
import { adoptPresentPullRequest, fail } from './prContract.ts';
import { localAdoptionPort } from './publish-lane/adoption.ts';
import {
    parsePublishLaneArgs,
    PUBLISH_LANE_TEST_GUIDANCE,
    PUBLISH_LANE_USAGE,
    trustedPublicationContext,
} from './publish-lane/cli-args.ts';
import type { PublishMetadataFlags, TrustedPublishRuntime } from './publish-lane/contracts.ts';
import { parsePublishWorktrees, readyLanePullRequest, resolveAuthorLane } from './publish-lane/lane-selection.ts';
import { fetchPublishBaseSha, operatorSessionAccess, shellPort } from './publish-lane/ports.ts';
import { publishLane } from './publish-lane/publication.ts';

export { canonicalPath, containsPath } from './prContract.ts';

export type {
    CommitIdentity,
    ExistingPullRequest,
    IssueTrackerRow,
    LabelRow,
    MetadataEditPlan,
    ObjectStoreRewrites,
    OpenPullRequestRow,
    OperatorSessionAccess,
    PublishLanePort,
    PublishMetadataFlags,
    PublishMetadataTarget,
    PublishWorktree,
    PullRequestLabelMetadata,
    PullRequestMergeability,
    PullRequestMetadataRow,
    RemoteBranchRead,
    StackPublicationContext,
    TrustedPublishRuntime,
} from './publish-lane/contracts.ts';
export type { LegacyLaneCandidate } from './publish-lane/lane-selection.ts';
export {
    AUTHOR_MODEL_PATTERN,
    isProductScopeChange,
    PRODUCT_SCOPE_PREFIXES,
    parsePublishLaneArgs,
    PUBLISH_LANE_TEST_GUIDANCE,
    PUBLISH_LANE_USAGE,
    trustedPublishRuntime,
} from './publish-lane/cli-args.ts';
export { localAdoptionPort, prepareAdoptedPublication } from './publish-lane/adoption.ts';
export { parseCommitIdentities } from './publish-lane/authorship.ts';
export {
    conflictingPathsFromMergeTree,
    existingOpenPullRequestArgs,
    isAncestorCommit,
    ISSUE_LOOKUP_JQ,
    issueExistsFromLookup,
    issueLookupArgs,
    issueTrackerMetadataArgs,
    matchingOpenPullRequest,
    openMilestoneTitlesArgs,
    PROJECT_LIST_LIMIT,
    projectListArgs,
    pullRequestMergeabilityArgs,
    pullRequestMetadataArgs,
    pullRequestProjectItemsArgs,
    updatePullRequestArgs,
} from './publish-lane/github-queries.ts';
export {
    DIRTY_LANE_FAILURE,
    laneIssueNumber,
    NO_ISSUE_LANE_FAILURE,
    NO_LANE_SUBJECT_FAILURE,
    parsePublishWorktrees,
    readyLanePullRequest,
    resolveAuthorLane,
} from './publish-lane/lane-selection.ts';
export {
    addPullRequestProjectsArgs,
    applyPullRequestMetadataArgs,
    canonicalLabelName,
    canonicalMilestoneTitle,
    canonicalProjectTitle,
    csvStringSliceField,
    derivedLabelFromSubject,
    descriptiveLabelNames,
    ensureModelLabelArgs,
    labelListArgs,
    labelRowsFromListing,
    mergeabilityFromPullRequestRow,
    metadataEditPlan,
    MODEL_LABEL_COLOR,
    modelLabelName,
    openMilestoneTitlesFromRows,
    projectTitlesFromListing,
    projectTitlesFromRow,
    pullRequestLabelMetadataFromRow,
    trackerMetadataFromIssueRow,
} from './publish-lane/metadata.ts';
export { fetchPublishBaseSha, operatorSessionAccess, shellPort } from './publish-lane/ports.ts';
export { publishLane } from './publish-lane/publication.ts';

type PublishingAuthentication = Awaited<ReturnType<typeof authenticatePublishingAuthor>>;

function assertPublishActor(
    auth: PublishingAuthentication,
    runtime: TrustedPublishRuntime,
    primaryRoot: string
): void {
    const repository = spawnCapture(
        runtime.ghPath,
        ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
        {
            env: auth.session.env,
            cwd: primaryRoot,
        }
    );
    assertRequiredRepository(repository);
    if (!isAuthorBotNodeId(auth.minted.actorNodeId)) {
        fail(`minted actor ${auth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
    }
}

function publishMetadataFlags(parsed: ReturnType<typeof parsePublishLaneArgs>): PublishMetadataFlags {
    const flags: PublishMetadataFlags = {};
    if (parsed.model !== undefined) {
        flags.model = parsed.model;
    }
    if (parsed.milestone !== undefined) {
        flags.milestone = parsed.milestone;
    }
    if (parsed.labels !== undefined) {
        flags.labels = parsed.labels;
    }
    if (parsed.projects !== undefined) {
        flags.projects = parsed.projects;
    }
    return flags;
}

export async function runPublishLaneCli(args: string[]): Promise<number> {
    const parsed = parsePublishLaneArgs(args);
    if (parsed.help) {
        console.log(PUBLISH_LANE_USAGE.replace('usage:', 'Usage:'));
        console.log(PUBLISH_LANE_TEST_GUIDANCE);
        return 0;
    }
    if (parsed.adoptPr === undefined && parsed.issue === undefined && parsed.lanePath === undefined) {
        fail(PUBLISH_LANE_USAGE);
    }
    const { runtime, authorizationEnv, primaryRoot } = trustedPublicationContext();
    if (parsed.adoptPr !== undefined) {
        if (parsed.expectedHead === undefined || parsed.model === undefined) {
            fail(PUBLISH_LANE_USAGE);
        }
        adoptPresentPullRequest(
            parsed.adoptPr,
            parsed.expectedHead,
            parsed.model,
            localAdoptionPort(runtime, authorizationEnv)
        );
        return 0;
    }
    const cwd = process.cwd();
    const localWorktrees = parsePublishWorktrees(
        spawnCapture(runtime.gitPath, ['worktree', 'list', '--porcelain', '-z'], {
            cwd: primaryRoot,
            env: authorizationEnv,
        })
    );
    // Resolve the locally locked lane before mint so the token scope comes only from that lane's
    // committed diff. Legacy eligibility is re-proven through GitHub after authentication below;
    // `true` here grants no publish authority, it only lets the enclosing locked lane be inspected.
    // An exact path may select a conforming issue lane: publishLane derives and validates its issue
    // from the branch after the authenticated resolution is re-proven.
    const selectionPath = parsed.lanePath ?? cwd;
    const authenticationLane = resolveAuthorLane(parsed.issue, localWorktrees, selectionPath, realpathSync, () => true);
    if (parsed.lanePath !== undefined) {
        if (realpathSync(parsed.lanePath) !== realpathSync(authenticationLane.path)) {
            fail('--lane must name the exact author worktree root');
        }
    }
    const baseSha = fetchPublishBaseSha(runtime.gitPath, primaryRoot, authorizationEnv);
    const auth = await authenticatePublishingAuthor({
        primaryRoot,
        lane: { path: authenticationLane.path, branch: authenticationLane.branch },
        baseSha,
        capture: (_command, commandArgs, directory) =>
            spawnCapture(runtime.gitPath, commandArgs, {
                cwd: directory,
                env: authorizationEnv,
                trim: false,
            }),
    });
    // The App session env strips every GH_/GITHUB_ variable and points gh at a throwaway config
    // directory, so the stored operator credential is only reachable from the process-derived
    // authorization env. The access stays unopened unless an explicit --project needs it.
    const operator = operatorSessionAccess(authorizationEnv);
    try {
        assertPublishActor(auth, runtime, primaryRoot);
        const port = shellPort(
            auth.session,
            selectionPath,
            primaryRoot,
            { git: runtime.gitPath, gh: runtime.ghPath },
            operator
        );
        if (parsed.ready) {
            readyLanePullRequest(parsed.issue, port, { ...auth.authorization, legacy: authenticationLane.legacy });
            return 0;
        }
        const metadataFlags = publishMetadataFlags(parsed);
        publishLane(
            parsed.issue,
            port,
            parsed.relationship,
            parsed.testInstructions,
            parsed.summary,
            { ...auth.authorization, legacy: authenticationLane.legacy },
            metadataFlags,
            parsed.title
        );
        return 0;
    } finally {
        auth.session.dispose();
        operator.dispose();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void runPublishLaneCli(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error instanceof Error ? error.message : error);
            process.exit(1);
        }
    );
}
