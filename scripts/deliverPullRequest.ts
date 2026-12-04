#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { runCleanup } from './cleanupLanes.ts';
import { refreshCommitGraph, trustedDeliveryGitEnv } from './deliveryGit.ts';
import {
    AUTHOR_BOT_NODE_ID,
    AUTHOR_MINT_PERMISSIONS,
    DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS,
    DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS,
    authorWorkflowWriteRequired,
    isOrchestratorUserNodeId,
    isHistoricalMergerActor,
    assertRequiredRepository,
    authenticateRole,
    authenticateTrackerAuthor,
    GITHUB_HTTPS_REMOTE,
    isAuthorBotNodeId,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
    resolvePrimaryRoot,
    spawnCapture,
    spawnRun,
    type MintPermissions,
} from './githubAppIdentity.ts';
import { type GitRunner, withIsolatedGitTransport } from './isolatedGitTransport.ts';
import {
    LEDGER_MEASUREMENT_BRANCH_PREFIX,
    LEDGER_MEASUREMENT_LIVE_RUN_STATUSES,
    LEDGER_MEASUREMENT_JOB_NAME,
    LEDGER_MEASUREMENT_RUN_NAME_PREFIX,
    LEDGER_MEASUREMENT_WORKFLOW_PATH,
    ledgerMeasurementBranch,
    ledgerMeasurementRefPair,
    lintLedgerCrossingRefusal,
    readLintLedgerCrossing,
    readLintLedgerCrossingSinceMeasuredMain,
    type CrossingSinceMeasuredMain,
    type LedgerMeasurementPair,
    type LedgerMeasurementStanding,
    type LintLedgerCrossing,
} from './lintLedgerCrossing.ts';
import {
    assertConventionalSubject,
    assertPullRequestBody,
    canonicalIssueReferenceFromBody,
    composeDeliveryReceipt,
    fail,
    parseDeliveryReceipt,
    PR_STATE,
    TRUSTED_GATE_WORKFLOW_ENV,
    type DeliveryReceiptPayload,
} from './prContract.ts';
import {
    type PullRequestMutationSerialization,
    type PullRequestRemoteMutationBoundary,
    withPullRequestMutationLock,
} from './pullRequestMutationLock.ts';
import {
    readPullRequestReviewState,
    assertIndependentReviewerApproval,
    type ReviewState,
} from './pullRequestReviewState.ts';
import { shellPort as trackerIssueShellPort } from './reconcileTrackerIssue.ts';
import {
    runRecoverDeliveryLockCli,
    type DeliveryLockRecoveryDependencies,
    type DeliveryLockRecoveryTrustedLauncher,
} from './recoverDeliveryLock.ts';
import { reviewBundlePath } from './reviewBundleLocator.ts';
import { authorizedEvidenceDigest, parseReviewDossier } from './reviewDossier.ts';
import { deliveryAuthorization, type RecordedDeliveryAuthorization } from './reviewDossierViews.ts';
import { completeTrackerIssue, type ReconcileTrackerIssuePort } from './trackerIssueReconciliation.ts';

export type HeadCheckRun = {
    name: string;
    status: string;
    conclusion: string | null;
    /** When GitHub began this attempt, or null where the rollup entry reports no start. */
    startedAt: string | null;
};

export type PullRequestSnapshot = {
    number: number;
    /** GitHub's own creation instant; no caller-editable file can move it. */
    createdAt: string;
    state: string;
    isDraft: boolean;
    title: string;
    body: string | null;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
    baseRefOid: string;
    mergeable: string;
    mergeStateStatus: string;
    reviewDecision: string;
    changedFiles: number;
    additions: number;
    deletions: number;
    mergedByActorNodeId: string | null;
    readonly mergeCommit?: { readonly oid: string } | null;
};

export type { ReviewState } from './pullRequestReviewState.ts';

export type StackedPullRequest = Pick<
    PullRequestSnapshot,
    'number' | 'state' | 'headRefName' | 'headRefOid' | 'baseRefName'
>;

/**
 * The evidence a merge state is judged against, kept off `pullRequest` because reading it can
 * refuse. A dependent's snapshot and an already-merged pull request's snapshot are both read after
 * the squash has landed, and a rollup read that throws there would strand the dependents on a merged
 * branch. Only the one caller that judges the head asks for check runs.
 */
export type CheckEvidencePort = {
    /** Raw facts identifying every `Gate` on the head, read completely or not at all. */
    gateProvenance: (number: number, headRefOid: string) => GateProvenanceFacts;
    gateRequiredCheckNames: () => ReadonlySet<string>;
    gateRequiredSkipAliases: () => ReadonlyMap<string, string>;
    headCheckRuns: (number: number, headRefOid: string) => HeadCheckRun[];
    /** The `required_status_checks` contexts on the live `main` ruleset, read fresh from GitHub. */
    requiredStatusCheckContexts: () => string[];
};

/**
 * The REST facts that say which `Gate` satisfies the ruleset. The ruleset requires the context by
 * name with no integration pin, so any app's check run or a commit status named `Gate` would count.
 * Statuses and conclusions are GitHub's lower-case REST values.
 */
export type GateProvenanceFacts = {
    commitStatusContexts: string[];
    gateCheckRuns: Array<{
        id: number;
        status: string;
        conclusion: string | null;
        appNodeId: string | null;
        checkSuiteId: number | null;
    }>;
    /** The health-gates.yml `pull_request` runs for the head, each with every attempt it made. */
    workflowRuns: Array<{
        id: number;
        path: string;
        headSha: string;
        checkSuiteId: number;
        runAttempt: number;
        attempts: Array<{
            attempt: number;
            conclusion: string | null;
            jobs: Array<{ id: number; name: string; conclusion: string | null }>;
        }>;
    }>;
};

/** One `ledger-measurement.yml` run as GitHub's REST API lists it; `displayTitle` is its run-name. */
export type LedgerMeasurementRun = {
    id: number;
    runNumber: number;
    runAttempt: number;
    path: string;
    event: string;
    headBranch: string | null;
    headSha: string;
    displayTitle: string;
    status: string;
    conclusion: string | null;
    htmlUrl: string;
    checkSuiteId: number;
};

/** The latest attempt's jobs of one run, and the app its check suite belongs to. */
export type LedgerMeasurementJobs = {
    appNodeId: string | null;
    jobs: Array<{ name: string; conclusion: string | null }>;
};

/** One branch under `refs/heads/ledger-measurement/<head>/` and the commit it points at. */
export type LedgerMeasurementRef = { ref: string; sha: string };

/**
 * The measurement-branch writes, kept off `DeliveryPort` so only the coordinator's dispatch token
 * and its post-merge sweep reach them.
 */
export type LedgerMeasurementRefPort = {
    /** Every branch whose name starts `ledger-measurement/<head>/`, read completely or not at all. */
    headRefs: (head: string) => LedgerMeasurementRef[];
    /** Every run not yet completed, read in full for each live status with no time bound. */
    liveLedgerMeasurementRuns: () => LedgerMeasurementRun[];
    /** Whether `sha` is the fetched `origin/main` or an ancestor of it. */
    mainContains: (sha: string) => boolean;
    /** Creates `ref` at `sha` and never moves an existing ref. */
    createRef: (ref: string, sha: string) => void;
    deleteRef: (ref: string) => void;
    /** Dispatches the measurement of `head` on `branch`; the run URL when GitHub returns one. */
    dispatch: (branch: string, head: string) => { url: string | undefined };
    log: (message: string) => void;
};

export type DeliveryPort = CheckEvidencePort & {
    fetch: () => void;
    /**
     * Read from fetched object data only: the paths a lint ledger binds that the head and the
     * fetched `origin/main` both changed since their merge base.
     */
    lintLedgerCrossing: (headRefOid: string) => LintLedgerCrossing;
    /** Read from fetched object data only: what `main` crossed since a measured `main`. */
    lintLedgerCrossingSince: (measuredMain: string, main: string, headRefOid: string) => CrossingSinceMeasuredMain;
    /**
     * The runs of the last `LEDGER_MEASUREMENT_LISTING_DAYS`, read completely or not at all. Used only
     * to find older mains a head was measured on; each one's verdict is read from its pair listing.
     */
    ledgerMeasurementRuns: () => LedgerMeasurementRun[];
    /** Every run on one pair's branch, with no time bound, read completely or not at all. */
    ledgerMeasurementPairRuns: (pair: LedgerMeasurementPair) => LedgerMeasurementRun[];
    /** Every run not yet completed, read in full for each live status with no time bound. */
    liveLedgerMeasurementRuns: () => LedgerMeasurementRun[];
    ledgerMeasurementJobs: (
        run: Pick<LedgerMeasurementRun, 'id' | 'runAttempt' | 'checkSuiteId'>
    ) => LedgerMeasurementJobs;
    pullRequest: (number: number) => PullRequestSnapshot;
    reviewState: (number: number, expectedHead: string) => ReviewState;
    reviewBundleDeliveryAuthorization: (number: number, head: string) => DeliveryAuthorizationBinding;
    dependents: (baseBranch: string) => StackedPullRequest[];
    repositoryDeletesMergedBranches: () => boolean;
    /** The full message of a commit on the repository, exactly as GitHub stores it. */
    mergeCommitMessage: (oid: string) => string;
    /**
     * `expectedMessage` pins the squash commit body. Without it GitHub composes the message from the
     * live pull-request body at merge time, so an edit landing after the final validated read would
     * reach history unvalidated.
     */
    merge: (
        number: number,
        expectedHead: string,
        hasDependents: boolean,
        expectedTitle?: string,
        expectedMessage?: string
    ) => void;
    retarget: (number: number, baseBranch: string) => void;
    deliveryReceipts: (number: number) => DeliveryReceiptComment[];
    deliveryReceiptProof: (number: number) => DeliveryReceiptProof;
    addDeliveryReceipt: (number: number, body: string) => DeliveryReceiptComment;
    readDeliveryReceiptAuthority: (number: number) => PersistedDeliveryReceiptAuthority | undefined;
    writeDeliveryReceiptAuthority: (
        number: number,
        authority: PersistedDeliveryReceiptAuthority,
        expectedCurrent?: DeliveryReceiptAuthorityExpectation
    ) => void;
    clearDeliveryReceiptAuthority: (number: number, expectedCurrent?: DeliveryReceiptAuthorityExpectation) => void;
    log: (message: string) => void;
};

/**
 * What the head's review bundle says about delivery authorization (#4584, #3376, spec #3367 AC-005).
 * A bundle whose head-bound manifest never generated a risk plan predates the attributable-evidence
 * contract and is exempt (`legacy`). A planned bundle must record exactly one delivery authorization,
 * and delivery binds it against the live reviewer approval review and publication-time dossier digest —
 * the dossier as it stood before the authorization event itself was appended.
 */
export type DeliveryAuthorizationBinding =
    | { kind: 'legacy' }
    | {
          kind: 'required';
          authorization: RecordedDeliveryAuthorization | undefined;
          /** The dossier digest with any delivery-authorized event stripped — what acceptance authorized. */
          dossierDigest: string;
      };

/**
 * `review:prepare` has generated a risk plan for every bundle since the policy merged (PR #4399).
 * The bundle files are gitignored and caller-editable, so deleting the plan cannot be told apart from
 * a bundle that never had one; only a pull request GitHub records as opened strictly before this
 * instant may still be delivered on a plan-less bundle.
 */
export const RISK_PLAN_POLICY_CUTOVER = '2026-09-19T06:51:45Z';

/**
 * A plan-less bundle is legacy only when its head-bound manifest says it never generated one.
 * The original producer wrote only pr, baseSha, and headSha. Later producers recorded generated;
 * a present generated list or baseRefName still has to be valid.
 */
function assertLegacyReviewBundle(number: number, head: string, bundle: string): void {
    const manifestPath = join(bundle, 'manifest.json');
    let contents: string;
    try {
        contents = readFileSync(manifestPath, 'utf8');
    } catch {
        fail(`PR #${number} review bundle manifest at ${manifestPath} is missing or unreadable`);
    }
    const manifest = parseJson<unknown>(contents, `PR #${number} review bundle manifest at ${manifestPath}`);
    const generated =
        isRecord(manifest) &&
        Array.isArray(manifest.generated) &&
        manifest.generated.every((entry): entry is string => typeof entry === 'string')
            ? manifest.generated
            : undefined;
    const originalManifest =
        isRecord(manifest) &&
        Object.keys(manifest).length === 3 &&
        !Object.hasOwn(manifest, 'generated') &&
        !Object.hasOwn(manifest, 'baseRefName');
    if (
        !isRecord(manifest) ||
        manifest.pr !== number ||
        manifest.headSha !== head ||
        (Object.hasOwn(manifest, 'baseRefName') &&
            (typeof manifest.baseRefName !== 'string' || manifest.baseRefName.trim() === '')) ||
        typeof manifest.baseSha !== 'string' ||
        manifest.baseSha === '' ||
        (generated === undefined && !originalManifest)
    ) {
        fail(`PR #${number} review bundle manifest at ${manifestPath} has invalid provenance`);
    }
    if (generated?.includes('risk-plan.json')) {
        fail(
            `missing review risk plan at ${join(bundle, 'risk-plan.json')}; the bundle manifest records generating it`
        );
    }
    if (existsSync(join(bundle, 'dossier.json'))) {
        fail(`PR #${number} review bundle has a dossier but no risk plan at ${join(bundle, 'risk-plan.json')}`);
    }
}

export type DeliveryReceiptAuthorityExpectation =
    { mode: 'absent' } | { mode: 'present'; authority: PersistedDeliveryReceiptAuthority };

export type DeliveryReceiptComment = {
    id: string;
    body: string;
    authorNodeId: string | null;
    authorLogin: string | null;
    authorType: string | null;
    createdAt: string;
    updatedAt: string;
};

export type TrackerCompletionPort = {
    complete: (issueNumber: number) => void;
};

export type DeliveryReceiptProof = {
    totalCount: number;
    latestCommentId: string | undefined;
    commentIds?: string[];
    editedCommentIds?: string[];
};

export type ShellRunner = {
    /** `trim: false` keeps leading and trailing whitespace, which NUL-separated output depends on. */
    capture: (command: string, args: string[], options?: { trim?: boolean }) => string;
    run: (command: string, args: string[]) => void;
};

const REQUIRED_CHECK_NAME = 'Gate';
const SETTLED_CHECK_STATUS = 'COMPLETED';
const SUPERSEDED_CONCLUSION = 'CANCELLED';
const PASSING_CONCLUSION = 'SUCCESS';
const SKIPPED_CONCLUSION = 'SKIPPED';
const FAILED_CONCLUSION = 'FAILURE';
/**
 * `SKIPPED` is a designed outcome: the workflow's path filters skip whole legs, and `Gate` is built
 * to pass on a skipped dependency. Nothing in it is designed to conclude `NEUTRAL`, which reports a
 * check that ran and reached no verdict — the same undecided state a cancellation with no success
 * beside it is refused for. An irreversible merge does not step over it.
 */
const NON_BLOCKING_CONCLUSIONS = new Set([PASSING_CONCLUSION, SKIPPED_CONCLUSION]);
/**
 * A conclusion that says nothing about this commit. A cancelled attempt was killed before it decided
 * and a skipped one never executed, so neither is a later word on the name it reports under. Not
 * blocking and having decided are different properties, and `SKIPPED` is the conclusion that is
 * non-blocking without being a verdict — which is exactly why the two sets are written apart.
 */
const NON_VERDICT_CONCLUSIONS = new Set([SUPERSEDED_CONCLUSION, SKIPPED_CONCLUSION]);
const CHECKS_PENDING_MERGE_STATE = 'UNSTABLE';
/**
 * The one merge state GitHub's own ruleset enforcement refuses to merge under, whatever CI admission
 * mode this delivery is running in. Every other `mergeStateStatus` value is a report, not a refusal:
 * advisory admission tolerates it and lets the merge attempt stand or fail on its own. `BLOCKED`
 * alone means the merge endpoint would answer 405 no matter what this script does next, so admitting
 * it here would only spend a receipt comment and a merge attempt on a result already decided.
 */
const BLOCKED_MERGE_STATE = 'BLOCKED';
const STRUCTURAL_MERGEABILITY_REFRESH_LIMIT = 1;

type CiAdmissionMode = 'advisory' | 'required';

const ACTIVE_CI_ADMISSION_MODE: CiAdmissionMode = 'advisory';

type DeliveryMergeRejectionCertainty = 'ambiguous' | 'definitive-no-merge';

export type DeliveryReceiptAuthorityPhase = 'released' | 'prepared' | 'merge-authorized' | 'terminal';

export class DeliveryMergeRejectedError extends Error {
    readonly certainty: DeliveryMergeRejectionCertainty;

    constructor(message: string, certainty: DeliveryMergeRejectionCertainty = 'ambiguous') {
        super(message);
        this.name = 'DeliveryMergeRejectedError';
        this.certainty = certainty;
    }
}

function classifyGithubMergeRejection(number: number, error: unknown): DeliveryMergeRejectedError | undefined {
    const detail = error instanceof Error ? error.message : String(error);
    if (!/\bHTTP (403|404|405|409|422)\b/u.test(detail)) {
        return undefined;
    }
    return new DeliveryMergeRejectedError(
        `PR #${number} was not merged: ${detail}`,
        /\bHTTP 422\b/u.test(detail) ? 'definitive-no-merge' : 'ambiguous'
    );
}

export type PersistedPreparedPostMergeValidation = {
    headRefOid: string;
    headRefName: string;
    baseRefName: string;
    bodySha256: string;
    trackerTarget: number | null;
    title?: string;
};

type PersistedDeliveryReceiptAuthorityBase = {
    receiptId: string;
};

type CurrentPersistedDeliveryReceiptAuthorityBase = PersistedDeliveryReceiptAuthorityBase & {
    receiptBody?: string;
};

type LegacyPersistedDeliveryReceiptAuthority = PersistedDeliveryReceiptAuthorityBase & {
    phase: 'legacy';
};

type CurrentPersistedPreparedDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'prepared';
    postMergeValidation?: PersistedPreparedPostMergeValidation;
};

type CurrentPersistedReleasedDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'released';
};

type CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'merge-authorized' | 'terminal';
    postMergeValidation?: PersistedPreparedPostMergeValidation;
};

type CurrentPersistedDeliveryReceiptAuthority =
    | CurrentPersistedReleasedDeliveryReceiptAuthority
    | CurrentPersistedPreparedDeliveryReceiptAuthority
    | CurrentPersistedMergeRecoveredDeliveryReceiptAuthority;

export type PersistedDeliveryReceiptAuthority =
    | LegacyPersistedDeliveryReceiptAuthority
    | CurrentPersistedReleasedDeliveryReceiptAuthority
    | CurrentPersistedPreparedDeliveryReceiptAuthority
    | CurrentPersistedMergeRecoveredDeliveryReceiptAuthority;

type StoredLegacyDeliveryReceiptAuthority = {
    version: 1;
    receiptId: string;
};

type StoredCurrentDeliveryReceiptAuthority =
    | ({ version: 2 } & CurrentPersistedReleasedDeliveryReceiptAuthority)
    | ({ version: 2 } & CurrentPersistedPreparedDeliveryReceiptAuthority)
    | ({ version: 2 } & CurrentPersistedMergeRecoveredDeliveryReceiptAuthority);

type StoredDeliveryReceiptAuthority = StoredLegacyDeliveryReceiptAuthority | StoredCurrentDeliveryReceiptAuthority;

function isCurrentPersistedDeliveryReceiptAuthority(
    authority: PersistedDeliveryReceiptAuthority
): authority is CurrentPersistedDeliveryReceiptAuthority {
    return authority.phase !== 'legacy';
}

function isFrozenPersistedDeliveryReceiptAuthority(
    authority: PersistedDeliveryReceiptAuthority | undefined
): authority is CurrentPersistedDeliveryReceiptAuthority {
    return (
        authority !== undefined &&
        authority.phase !== 'legacy' &&
        (authority.phase === 'merge-authorized' ||
            authority.phase === 'terminal' ||
            (authority.phase === 'prepared' && authority.postMergeValidation !== undefined))
    );
}

function assertFrozenPersistedDeliveryReceiptAuthority(
    number: number,
    current: CurrentPersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority
): void {
    if (current.receiptId !== next.receiptId) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    if (
        current.receiptBody !== undefined &&
        next.receiptBody !== undefined &&
        current.receiptBody !== next.receiptBody
    ) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    if (
        current.phase !== 'released' &&
        next.phase !== 'released' &&
        current.postMergeValidation !== undefined &&
        next.postMergeValidation !== undefined &&
        !samePreparedPostMergeValidation(current.postMergeValidation, next.postMergeValidation)
    ) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
}

function validatePullRequest(
    pullRequest: PullRequestSnapshot,
    checks: CheckEvidencePort,
    ciAdmissionMode: CiAdmissionMode
): void {
    if (pullRequest.state !== PR_STATE.OPEN) {
        fail(`PR #${pullRequest.number} is ${pullRequest.state.toLowerCase()}`);
    }
    if (pullRequest.isDraft) {
        fail(`PR #${pullRequest.number} is still a draft`);
    }
    assertConventionalSubject(pullRequest.title, `PR #${pullRequest.number} title`);
    validateCiAdmission(pullRequest, checks, ciAdmissionMode);
    if (pullRequest.reviewDecision === 'CHANGES_REQUESTED') {
        fail(`PR #${pullRequest.number} has requested changes`);
    }
}

/**
 * The ruleset is non-strict, so `Gate` measured the head merged into an older `main`. Lint ledgers
 * bind exact per-file figures, and a file both sides changed since the merge base can combine two
 * green measurements into a red `main`. A crossing is admitted only on a successful
 * `ledger-measurement.yml` run that merged this exact head into `main` or into an ancestor of it
 * that `main` has not crossed since. Otherwise deliver refuses, and when no measurement of the
 * exact pair is pending or final it throws `LedgerMeasurementDispatchRequired` so the coordinator
 * dispatches one under a token of its own.
 */
function validateLintLedgerCrossing(pullRequest: PullRequestSnapshot, port: DeliveryPort): void {
    const head = pullRequest.headRefOid;
    const crossing = port.lintLedgerCrossing(head);
    if (crossing.paths.length === 0) {
        return;
    }
    const standing = ledgerMeasurementStanding(pullRequest.number, head, crossing.main, port);
    if (standing === undefined) {
        port.log(`PR #${pullRequest.number} lint-ledger crossing admitted by a successful ledger measurement`);
        return;
    }
    if (standing.kind === 'dispatched') {
        throw new LedgerMeasurementDispatchRequired(pullRequest.number, crossing, { head, main: crossing.main });
    }
    fail(lintLedgerCrossingRefusal(pullRequest.number, crossing, standing) ?? 'unreachable empty crossing');
}

/**
 * Only a fresh measurement of `pair` can admit the crossing. Deliver's own token never carries
 * actions write, so it stops here and `coordinateDelivery` dispatches under the dispatch mint.
 */
export class LedgerMeasurementDispatchRequired extends Error {
    readonly number: number;
    readonly crossing: LintLedgerCrossing;
    readonly pair: LedgerMeasurementPair;

    constructor(number: number, crossing: LintLedgerCrossing, pair: LedgerMeasurementPair) {
        super(
            lintLedgerCrossingRefusal(number, crossing, { kind: 'dispatched', url: undefined, ...pair }) ??
                'unreachable empty crossing'
        );
        this.name = 'LedgerMeasurementDispatchRequired';
        this.number = number;
        this.crossing = crossing;
        this.pair = pair;
    }
}

const FORTY_HEX = /^[0-9a-f]{40}$/u;

/** The head a run measured, read from its fixed run-name; undefined unless it is exactly prefix + 40 hex. */
export function ledgerMeasurementRunHead(displayTitle: string): string | undefined {
    if (!displayTitle.startsWith(LEDGER_MEASUREMENT_RUN_NAME_PREFIX)) {
        return undefined;
    }
    const head = displayTitle.slice(LEDGER_MEASUREMENT_RUN_NAME_PREFIX.length);
    return FORTY_HEX.test(head) ? head : undefined;
}

/**
 * A run of this head ran on the pair branch of the main it measured: a run on `main`, or on a branch
 * naming another head or another main, never measured this pair.
 */
function measuresHead(run: LedgerMeasurementRun, head: string): boolean {
    return (
        run.path === LEDGER_MEASUREMENT_WORKFLOW_PATH &&
        run.event === 'workflow_dispatch' &&
        FORTY_HEX.test(run.headSha) &&
        run.headBranch === `${LEDGER_MEASUREMENT_BRANCH_PREFIX}${head}/${run.headSha}` &&
        ledgerMeasurementRunHead(run.displayTitle) === head
    );
}

function newestFirst(runs: LedgerMeasurementRun[]): LedgerMeasurementRun[] {
    return runs.toSorted((left, right) => right.runNumber - left.runNumber);
}

/** The runs of this head in one listing, refused when GitHub's listing is inconsistent. */
function headMeasurementRuns(number: number, head: string, listed: LedgerMeasurementRun[]): LedgerMeasurementRun[] {
    if (new Set(listed.map((run) => run.id)).size !== listed.length) {
        fail(`PR #${number} ledger measurement listing repeats a run id`);
    }
    const runs = listed.filter((run) => measuresHead(run, head));
    if (new Set(runs.map((run) => run.runNumber)).size !== runs.length) {
        fail(`PR #${number} ledger measurements of head ${head} share a run number`);
    }
    return runs;
}

/**
 * Every run of one pair, read from its own branch with no time bound: a pair's verdict is final, so
 * a failure or rerun of any age must still refuse it.
 */
function pairMeasurementRuns(number: number, pair: LedgerMeasurementPair, port: DeliveryPort): LedgerMeasurementRun[] {
    return headMeasurementRuns(number, pair.head, port.ledgerMeasurementPairRuns(pair)).filter(
        (run) => run.headSha === pair.main
    );
}

/**
 * The run that settled a pair against admission for good: a rerun, because deliver never reruns
 * and a later attempt can only retire an earlier verdict, or a first attempt that failed, because a
 * failure is a verdict and a later run of the pair never retires it.
 */
function finalRefusal(runs: LedgerMeasurementRun[]): { run: LedgerMeasurementRun; reason: string } | undefined {
    for (const run of newestFirst(runs)) {
        if (run.runAttempt !== 1) {
            return { run, reason: `was rerun (attempt ${run.runAttempt}); a rerun never retires a measurement` };
        }
        if (run.conclusion === 'failure') {
            return { run, reason: 'concluded failure' };
        }
    }
    return undefined;
}

/**
 * Whether a completed first attempt carries a success verdict. Every other outcome — cancelled,
 * timed out, skipped, a success whose measurement job did not succeed — measured nothing, so it
 * neither admits nor blocks a fresh dispatch of the pair.
 */
function succeeded(run: LedgerMeasurementRun, port: DeliveryPort): boolean {
    if (run.runAttempt !== 1 || run.conclusion !== 'success') {
        return false;
    }
    const evidence = port.ledgerMeasurementJobs(run);
    if (evidence.appNodeId !== GITHUB_ACTIONS_APP_NODE_ID) {
        return false;
    }
    const jobs = evidence.jobs.filter((job) => job.name === LEDGER_MEASUREMENT_JOB_NAME);
    return jobs.length === 1 && jobs[0]?.conclusion === 'success';
}

/** Whether a success on an older main still holds for `main`: nothing it measured moved since. */
function holdsOnMain(measuredMain: string, head: string, main: string, port: DeliveryPort): boolean {
    const since = port.lintLedgerCrossingSince(measuredMain, main, head);
    return since.ancestor && !since.transitiveBaselineChanged && since.paths.length === 0;
}

/** Whether a pair has no final refusal and a successful first attempt. */
function pairSucceeded(runs: LedgerMeasurementRun[], port: DeliveryPort): boolean {
    return finalRefusal(runs) === undefined && runs.some((run) => succeeded(run, port));
}

/**
 * The older mains a recent run measured this head on, newest first. The window only finds
 * candidates: missing one withholds an admission and never grants one.
 */
function olderMeasuredMains(number: number, head: string, main: string, port: DeliveryPort): string[] {
    const recent = headMeasurementRuns(number, head, port.ledgerMeasurementRuns());
    const mains = new Set(newestFirst(recent).map((run) => run.headSha));
    mains.delete(main);
    return [...mains];
}

/** Where the measurement for this head stands against `main`, or undefined when one admits it. */
function ledgerMeasurementStanding(
    number: number,
    head: string,
    main: string,
    port: DeliveryPort
): LedgerMeasurementStanding | undefined {
    if (!FORTY_HEX.test(head)) {
        fail(`PR #${number} head ${head} is not a full commit id`);
    }
    const live = headMeasurementRuns(number, head, port.liveLedgerMeasurementRuns());
    const exactPair = pairMeasurementRuns(number, { head, main }, port);
    const pending = newestFirst([...live, ...exactPair]).find((run) => run.status !== 'completed');
    if (pending !== undefined) {
        return { kind: 'pending', url: pending.htmlUrl, head, main: pending.headSha, status: pending.status };
    }
    const refusal = finalRefusal(exactPair);
    if (refusal !== undefined) {
        return { kind: 'refused', url: refusal.run.htmlUrl, head, main, reason: refusal.reason };
    }
    if (exactPair.some((run) => succeeded(run, port))) {
        return undefined;
    }
    const admitting = olderMeasuredMains(number, head, main, port).find(
        (measured) =>
            pairSucceeded(pairMeasurementRuns(number, { head, main: measured }, port), port) &&
            holdsOnMain(measured, head, main, port)
    );
    return admitting === undefined ? { kind: 'dispatched', url: undefined, head, main } : undefined;
}

/**
 * Removes a head's measurement branches whose runs are no longer queued or in progress, except
 * `keep`. Only names of exactly `ledger-measurement/<head>/<main>` are ever deleted.
 */
function deleteSettledHeadRefs(
    head: string,
    refs: LedgerMeasurementRef[],
    port: LedgerMeasurementRefPort,
    keep: string | undefined
): void {
    const live = new Set(port.liveLedgerMeasurementRuns().map((run) => run.headBranch));
    for (const { ref } of refs) {
        const pair = ledgerMeasurementRefPair(ref);
        if (pair?.head !== head || ref === keep || live.has(ref.slice('refs/heads/'.length))) {
            continue;
        }
        port.deleteRef(ref);
        port.log(`deleted settled ledger measurement branch ${ref.slice('refs/heads/'.length)}`);
    }
}

/**
 * Dispatches the measurement of `pair` on its own branch, which points at the measured main. The
 * branch is created only at a main the fetched `origin/main` contains, reused only when it already
 * points there, and never moved; nothing is dispatched unless it stands at the measured main.
 */
export function dispatchLedgerMeasurementOnPairBranch(
    pair: LedgerMeasurementPair,
    port: LedgerMeasurementRefPort
): { url: string | undefined } {
    const branch = ledgerMeasurementBranch(pair);
    const ref = `refs/heads/${branch}`;
    if (!port.mainContains(pair.main)) {
        fail(`ledger measurement main ${pair.main} is not origin/main or an ancestor of it`);
    }
    const refs = port.headRefs(pair.head);
    const existing = refs.find((candidate) => candidate.ref === ref);
    if (existing !== undefined && existing.sha !== pair.main) {
        fail(
            `ledger measurement branch ${branch} points at ${existing.sha}, not main ${pair.main}; ` +
                'deliver never moves a measurement branch'
        );
    }
    deleteSettledHeadRefs(pair.head, refs, port, ref);
    if (existing === undefined) {
        port.createRef(ref, pair.main);
    }
    return port.dispatch(branch, pair.head);
}

/** After a merge, a delivered head's measurement branches are spent unless a run still needs one. */
export function sweepDeliveredLedgerMeasurementRefs(head: string, port: LedgerMeasurementRefPort): void {
    const refs = port.headRefs(head);
    if (refs.length > 0) {
        deleteSettledHeadRefs(head, refs, port, undefined);
    }
}

function validateCiAdmission(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort, mode: CiAdmissionMode): void {
    if (mode === 'advisory') {
        validateAdvisoryMergeGate(pullRequest, checks);
    } else {
        validateRequiredCiAdmission(pullRequest, checks);
    }
    validateGateProvenance(pullRequest, checks.gateProvenance(pullRequest.number, pullRequest.headRefOid));
}

/** GitHub Actions' immutable app node id; the app's slug and name are display only. */
const GITHUB_ACTIONS_APP_NODE_ID = 'MDM6QXBwMTUzNjg=';
/**
 * The health-gates.yml `scope` job, which a draft run skips by design. A draft run's `Gate` fails
 * without having judged anything, so only a failed attempt whose scope job did not skip is a verdict.
 */
const DRAFT_SKIPPED_SCOPE_JOB_NAME = 'Plan required checks';
/**
 * A job verdict that stands even when its attempt was later cancelled (a convert-to-draft cancels the
 * run in progress). `Gate` is judged by the attempt conclusion instead: under `always()` a cancelled
 * run's `Gate` fails derivatively, without any job having failed.
 */
const REAL_JOB_FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out']);

/**
 * Positively identifies the `Gate` deliver relies on: no commit status may claim the name, every
 * `Gate` check run must be a GitHub Actions job in a health-gates.yml `pull_request` run for this
 * exact head, and the newest of them must be the succeeded `Gate` job of the newest run's latest
 * attempt. Check-run ids are allocated in increasing order, so the highest id is the newest run.
 *
 * A real `Gate` failure on the head is never retired by a later success: a rerun to green is the
 * flake the repository rules forbid laundering, and the remedy is a new push. A draft run's failure
 * and a superseded run's cancellation are not verdicts and stay tolerated.
 */
function validateGateProvenance(pullRequest: PullRequestSnapshot, facts: GateProvenanceFacts): void {
    const head = pullRequest.headRefOid;
    const label = `PR #${pullRequest.number} Gate on ${head}`;
    if (facts.commitStatusContexts.includes(REQUIRED_CHECK_NAME)) {
        fail(
            `${label} has a commit status named ${REQUIRED_CHECK_NAME}; only the health-gates Gate job may satisfy it`
        );
    }
    const runs = facts.workflowRuns.filter((run) => run.path === HEALTH_GATES_WORKFLOW_PATH && run.headSha === head);
    if (runs.length === 0) {
        fail(`${label} has no health-gates pull_request run`);
    }
    const suites = new Set(runs.map((run) => run.checkSuiteId));
    const foreign = facts.gateCheckRuns.find(
        (run) =>
            run.appNodeId !== GITHUB_ACTIONS_APP_NODE_ID || run.checkSuiteId === null || !suites.has(run.checkSuiteId)
    );
    if (foreign !== undefined) {
        fail(`${label}: check run ${foreign.id} named ${REQUIRED_CHECK_NAME} is not the health-gates Gate job`);
    }
    for (const run of runs) {
        assertNoRealGateFailure(label, run);
    }
    assertNewestGateIsNewestRunGateJob(label, runs, facts.gateCheckRuns);
}

function assertNoRealGateFailure(label: string, run: GateProvenanceFacts['workflowRuns'][number]): void {
    const numbers = run.attempts.map((attempt) => attempt.attempt).sort((left, right) => left - right);
    if (numbers.length !== run.runAttempt || numbers.some((attempt, index) => attempt !== index + 1)) {
        fail(`${label}: the attempts of health-gates run ${run.id} are incomplete`);
    }
    for (const attempt of run.attempts) {
        const scope = attempt.jobs.find((job) => job.name === DRAFT_SKIPPED_SCOPE_JOB_NAME);
        if (scope?.conclusion === 'skipped') {
            continue;
        }
        const failedJob = attempt.jobs.find(
            (job) => job.name !== REQUIRED_CHECK_NAME && REAL_JOB_FAILURE_CONCLUSIONS.has(job.conclusion ?? '')
        );
        if (attempt.conclusion === 'failure' || failedJob !== undefined) {
            fail(
                `${label}: attempt ${attempt.attempt} of health-gates run ${run.id} failed, and a later success ` +
                    `never retires a real Gate failure; push a new commit`
            );
        }
    }
}

function assertNewestGateIsNewestRunGateJob(
    label: string,
    runs: GateProvenanceFacts['workflowRuns'],
    gateCheckRuns: GateProvenanceFacts['gateCheckRuns']
): void {
    const newestGate = gateCheckRuns.reduce<GateProvenanceFacts['gateCheckRuns'][number] | undefined>(
        (newest, run) => (newest === undefined || run.id > newest.id ? run : newest),
        undefined
    );
    if (newestGate === undefined) {
        fail(`${label}: no ${REQUIRED_CHECK_NAME} check run reported`);
    }
    if (newestGate.status !== 'completed' || newestGate.conclusion !== 'success') {
        fail(
            `${label}: the newest ${REQUIRED_CHECK_NAME} check run ${newestGate.id} is ` +
                `${newestGate.status === 'completed' ? (newestGate.conclusion ?? 'unconcluded') : newestGate.status}`
        );
    }
    const newestRun = runs.reduce((newest, run) => (run.id > newest.id ? run : newest));
    const latestAttempt = newestRun.attempts.find((attempt) => attempt.attempt === newestRun.runAttempt);
    const gateJobs = latestAttempt?.jobs.filter((job) => job.name === REQUIRED_CHECK_NAME) ?? [];
    const gateJob = gateJobs.length === 1 ? gateJobs[0] : undefined;
    if (gateJob === undefined) {
        fail(`${label}: the latest attempt of health-gates run ${newestRun.id} has no single Gate job`);
    }
    if (gateJob.id !== newestGate.id) {
        fail(
            `${label}: the newest ${REQUIRED_CHECK_NAME} check run ${newestGate.id} is not the Gate job ` +
                `${gateJob.id} of the latest attempt of health-gates run ${newestRun.id}`
        );
    }
}

/**
 * Advisory admission otherwise ignores `mergeStateStatus` entirely, but `BLOCKED` is GitHub's own
 * ruleset refusing the merge before this script ever calls it: attempting it anyway spends a receipt
 * comment and a merge call on a 405 the ruleset already decided, and both of those calls mark the
 * remote mutation boundary, which is what strands the per-PR lock. Refusing here, before either call,
 * lets the lock release normally. The named checks are read best-effort, purely to make the refusal
 * legible, and the three outcomes say different things: a failed read cannot name anything; an
 * unsatisfied set names what is still pending or failing; an empty set means every required check
 * the ruleset names is satisfied on its newest attempt, so the block is something else the ruleset
 * also enforces — an unresolved review thread, the review decision, or another rule entirely — and
 * saying "could not be listed" there would be false, not just uninformative.
 */
function validateAdvisoryMergeGate(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    if (pullRequest.mergeStateStatus !== BLOCKED_MERGE_STATE) {
        return;
    }
    const unsatisfied = unsatisfiedAdvisoryRequiredContexts(pullRequest, checks);
    if (unsatisfied === undefined) {
        fail(`PR #${pullRequest.number} merge state is BLOCKED and the required checks could not be listed`);
    }
    if (unsatisfied.length === 0) {
        fail(
            `PR #${pullRequest.number} merge state is BLOCKED although every required check succeeded; ` +
                `the block is an unresolved review thread, the review decision, or another ruleset rule`
        );
    }
    fail(`PR #${pullRequest.number} merge state is BLOCKED on required check(s): ${unsatisfied.join(', ')}`);
}

/**
 * The names GitHub's live ruleset requires, filtered to the ones the head's own check runs do not
 * yet show as satisfied. Both the ruleset read and the check-run read are network calls that can
 * fail independently of the `BLOCKED` verdict itself, and either failure leaves this undefined rather
 * than losing the refusal to an unrelated exception.
 */
function unsatisfiedAdvisoryRequiredContexts(
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>,
    checks: CheckEvidencePort
): string[] | undefined {
    try {
        const requiredContexts = checks.requiredStatusCheckContexts();
        const checkRuns = checks.headCheckRuns(pullRequest.number, pullRequest.headRefOid);
        return requiredContexts.filter((context) => !isSatisfiedRequiredContext(context, checkRuns));
    } catch {
        return undefined;
    }
}

/**
 * GitHub evaluates the newest run of a required name, so any satisfying attempt under the name
 * cannot satisfy the context: an older one must not cover a newer red one. The context is satisfied
 * only when some settled success or skip provably started after every other attempt of the name — a
 * newer failure then leaves it unsatisfied, an attempt still in flight leaves it pending, and an
 * attempt GitHub reports no start for supersedes nothing, the same conservatism as `startedAfter`.
 * A `skipped` conclusion satisfies a required check by GitHub's own rule; this repository's
 * topology no longer mints a skipped `Gate`, so the skip arm is latent but faithful.
 */
function isSatisfiedRequiredContext(context: string, checkRuns: HeadCheckRun[]): boolean {
    const attempts = checkRuns.filter((run) => run.name === context);
    const satisfying = attempts.filter(
        (run) =>
            run.status === SETTLED_CHECK_STATUS &&
            (run.conclusion === PASSING_CONCLUSION || run.conclusion === SKIPPED_CONCLUSION)
    );
    if (satisfying.length === 0) {
        return false;
    }
    return attempts.every(
        (attempt) => satisfying.includes(attempt) || satisfying.some((satisfied) => startedAfter(satisfied, attempt))
    );
}

/**
 * Push and approved-review runs still report on the same pull-request head, and GitHub can keep the
 * aggregate `UNSTABLE` when cancelled check runs remain on that head beside later successes on the
 * same commit. Tolerating that state means proving the head green here instead of trusting the
 * aggregate: no check name's newest attempt failed, nothing is still running, the one required check
 * succeeded, every cancelled name also succeeded, and every name the gate needs reported at least
 * once. Every other status still refuses, because it reports something other than checks.
 */
function validateRequiredCiAdmission(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    if (pullRequest.mergeStateStatus === 'CLEAN') {
        return;
    }
    if (pullRequest.mergeStateStatus !== CHECKS_PENDING_MERGE_STATE) {
        fail(`PR #${pullRequest.number} merge state is ${pullRequest.mergeStateStatus}`);
    }
    validateSupersededChecks(pullRequest, checks);
}

function validateStructuralMergeability(pullRequest: PullRequestSnapshot): void {
    if (pullRequest.mergeable === 'MERGEABLE') {
        return;
    }
    if (pullRequest.mergeable === 'CONFLICTING') {
        fail(`PR #${pullRequest.number} has conflicting changes`);
    }
    if (pullRequest.mergeable === 'UNKNOWN') {
        fail(
            `PR #${pullRequest.number} structural mergeability remained UNKNOWN after ` +
                `${STRUCTURAL_MERGEABILITY_REFRESH_LIMIT} refresh`
        );
    }
    fail(`PR #${pullRequest.number} has invalid structural mergeability ${String(pullRequest.mergeable)}`);
}

function refreshStructuralMergeability(
    initial: PullRequestSnapshot,
    port: Pick<DeliveryPort, 'pullRequest'>,
    observe?: (pullRequest: PullRequestSnapshot) => void
): PullRequestSnapshot {
    let pullRequest = initial;
    observe?.(pullRequest);
    if (pullRequest.state === PR_STATE.MERGED || pullRequest.state === PR_STATE.CLOSED) {
        return pullRequest;
    }
    for (
        let refreshes = 0;
        pullRequest.state === PR_STATE.OPEN &&
        pullRequest.mergeable === 'UNKNOWN' &&
        refreshes < STRUCTURAL_MERGEABILITY_REFRESH_LIMIT;
        refreshes += 1
    ) {
        const refreshed = port.pullRequest(initial.number);
        observe?.(refreshed);
        if (refreshed.state === PR_STATE.MERGED || refreshed.state === PR_STATE.CLOSED) {
            return refreshed;
        }
        validateStablePullRequest(initial, refreshed);
        pullRequest = refreshed;
    }
    return pullRequest;
}

function resolveStructuralMergeability(
    initial: PullRequestSnapshot,
    port: Pick<DeliveryPort, 'pullRequest'>
): PullRequestSnapshot {
    const pullRequest = refreshStructuralMergeability(initial, port);
    if (pullRequest.state === PR_STATE.MERGED || pullRequest.state === PR_STATE.CLOSED) {
        return pullRequest;
    }
    validateStructuralMergeability(pullRequest);
    return pullRequest;
}

function validateSupersededChecks(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    const state = `PR #${pullRequest.number} merge state is ${pullRequest.mergeStateStatus}`;
    const checkRuns = checks.headCheckRuns(pullRequest.number, pullRequest.headRefOid);
    const failed = unretiredFailedCheckRun(checkRuns);
    if (failed !== undefined) {
        fail(`${state} and check ${failed.name} concluded ${failed.conclusion ?? 'nothing'}`);
    }
    const unsettled = checkRuns.find((check) => check.status !== SETTLED_CHECK_STATUS);
    if (unsettled !== undefined) {
        fail(`${state} and check ${unsettled.name} is still ${unsettled.status}`);
    }
    if (!checkRuns.some(isSuccessfulRequiredCheck)) {
        fail(`${state} and no ${REQUIRED_CHECK_NAME} check succeeded on ${pullRequest.headRefOid}`);
    }
    const requiredNames = checks.gateRequiredCheckNames();
    const skipAliases = checks.gateRequiredSkipAliases();
    const undecided = undecidedCancelledCheckName(checkRuns, requiredNames, skipAliases);
    if (undecided !== undefined) {
        fail(`${state} and check ${undecided} was cancelled and never succeeded on ${pullRequest.headRefOid}`);
    }
    const absent = absentRequiredCheckName(checkRuns, requiredNames, skipAliases);
    if (absent !== undefined) {
        fail(`${state} and required check ${absent} never reported on ${pullRequest.headRefOid}`);
    }
}

/**
 * A rerun of one job on the same commit reports under the same check name, so a name can carry
 * several attempts and only the newest of them is this head's verdict. Push and approved-review runs
 * produce exactly that: a job that failed on a runner-setup step under the push run is re-executed
 * green by the review run, and counting the retired attempt refuses a head every attempt of which
 * has since been decided.
 *
 * Recency is read from `startedAt`, the moment GitHub began the attempt. It is the field that orders
 * attempts by when they were launched, which is what "superseded" means: the rerun is launched after
 * the attempt it replaces, however long either takes to finish. `completedAt` orders that same pair
 * backwards whenever a slow first attempt outlives a fast rerun, and a node id encodes no promise
 * about time at all.
 */
function unretiredFailedCheckRun(checkRuns: HeadCheckRun[]): HeadCheckRun | undefined {
    return checkRuns
        .filter(isFailedCheckRun)
        .find((failed) => !checkRuns.some((candidate) => retiresAttempt(candidate, failed)));
}

/**
 * Only a later attempt that itself reached a verdict retires an earlier one. A non-verdict
 * conclusion and a still-running rerun decide nothing, so reading either as the newer word would
 * drop a real failure out of the evidence — the one direction this rule must never move.
 * health-gates.yml no longer subscribes to `pull_request_review`, and the heavy workflow's
 * validation lane runs only on approved reviews, so a non-approved review event mints only
 * skipped check runs on the head — no green verdict, and a skip never retires a failure here;
 * a skipped later attempt from any other path would still be the same shape. Were a
 * skip allowed to retire, it would stamp a fresh non-verdict over a genuine failing execution and
 * the head would merge.
 *
 * Attempts GitHub reports no start for, and attempts that share a start, order nothing and so retire
 * nothing: absent or ambiguous recency leaves the failure standing rather than guessing it away.
 *
 * A `FAILURE` is never retired at all. It is a real verdict on this commit, and a green rerun over it
 * is the retry-to-green the repository forbids treating as clean; the remedy is a new push.
 */
function retiresAttempt(candidate: HeadCheckRun, attempt: HeadCheckRun): boolean {
    return (
        attempt.conclusion !== FAILED_CONCLUSION &&
        candidate.name === attempt.name &&
        candidate.status === SETTLED_CHECK_STATUS &&
        !NON_VERDICT_CONCLUSIONS.has(candidate.conclusion ?? '') &&
        startedAfter(candidate, attempt)
    );
}

function startedAfter(candidate: HeadCheckRun, attempt: HeadCheckRun): boolean {
    const candidateStart = Date.parse(candidate.startedAt ?? '');
    const attemptStart = Date.parse(attempt.startedAt ?? '');
    return Number.isFinite(candidateStart) && Number.isFinite(attemptStart) && candidateStart > attemptStart;
}

/**
 * A skip never retires a failure — that stays `retiresAttempt`'s rule alone, unreached from here. It
 * can only speak for a cancellation, and only as the newest attempt under that name: one that started
 * strictly after the cancellation it stands beside, per the same `startedAfter` recency test
 * `retiresAttempt` uses. A skip GitHub reports no start for, or one that started at or before the
 * cancellation, cannot prove it is the later word and so decides nothing.
 *
 * A scope-skipped matrix job is the one shape whose skip carries a different name than the
 * cancellation it retires: GitHub labels a skipped matrix job's single check run with the declared
 * name still carrying its `${{ matrix … }}` expression, not with the per-combination names running
 * shards report under (observed live on this repository's own heads). `skipAliases` maps each
 * resolved matrix name to that raw template name so the skip can still prove recency — only for
 * skips; a template name never satisfies a required check as a success.
 */
function skippedAfter(
    candidate: HeadCheckRun,
    attempt: HeadCheckRun,
    skipAliases: ReadonlyMap<string, string>
): boolean {
    const alias = skipAliases.get(attempt.name);
    return (
        (candidate.name === attempt.name || (alias !== undefined && candidate.name === alias)) &&
        candidate.status === SETTLED_CHECK_STATUS &&
        candidate.conclusion === SKIPPED_CONCLUSION &&
        startedAfter(candidate, attempt)
    );
}

/**
 * A cancelled run is the only tolerated corpse. Anything else that settled without a passing
 * conclusion — an unrecognized one included — is a real result the merge must not step over.
 */
function isFailedCheckRun(check: HeadCheckRun): boolean {
    return (
        check.status === SETTLED_CHECK_STATUS &&
        check.conclusion !== SUPERSEDED_CONCLUSION &&
        !NON_BLOCKING_CONCLUSIONS.has(check.conclusion ?? '')
    );
}

/**
 * Tolerating a cancellation rests on some later attempt under the same name having decided the
 * check on this head. `validateSupersededChecks` requires a `Gate` SUCCESS on the head before this
 * rule ever runs: `gate`'s own step fails unless every job it needs, `decide` included, reports
 * success or skipped, so a `Gate` SUCCESS proves `decide` succeeded in that run and every gating
 * leg without a scope `if` ran and already sits in `passed`. A `decide` that failed on an earlier
 * run is retired by the later `decide` success and does reach this rule together with the
 * dependency skips it produced; that is harmless, because the `Gate`-success run's scope skip is
 * newer than any cancellation of the same leg. For a leg the workflow scope-gates on `decide`'s
 * output, a fixed head's changed-file set only shrinks as the merge base advances, so a scope
 * output flips `true` to `false` and never back — which is why a later `SKIPPED` under
 * a cancelled name is the decision of record rather than an absence of one.
 *
 * A cancellation itself says nothing: it was killed before it could report the leg's own verdict.
 * Only a skip that is itself the newer attempt speaks for it, which `skippedAfter` proves the same
 * way `retiresAttempt` proves a later success. A skip with no recorded start, or one that started at
 * or before the cancellation, cannot prove it is the later word, so it decides nothing and the
 * cancelled name stays undecided.
 *
 * Only a check whose verdict gates the merge is evidence: a cancelled name outside `Gate`'s needs
 * decides nothing the merge waits on. The gating set is whatever `Gate` needs, read from the workflow
 * rather than restated here.
 */
function undecidedCancelledCheckName(
    checks: HeadCheckRun[],
    required: ReadonlySet<string>,
    skipAliases: ReadonlyMap<string, string>
): string | undefined {
    const passed = new Set(
        checks.filter((check) => check.conclusion === PASSING_CONCLUSION).map((check) => check.name)
    );
    return checks.find(
        (check) =>
            check.conclusion === SUPERSEDED_CONCLUSION &&
            required.has(check.name) &&
            !passed.has(check.name) &&
            !checks.some((candidate) => skippedAfter(candidate, check, skipAliases))
    )?.name;
}

/**
 * GitHub reports a check run for every job a run executes, and a job its scope `if` or path filter
 * excludes still reports — as a skip. A required name with no run on this head at all is therefore
 * no decision in either direction: the job never ran here (a matrix shard that was never scheduled),
 * or the name this workflow reader derived matches nothing GitHub reported. Both leave the merge
 * with no verdict for a name the gate needs, which is a coverage gap rather than a pass.
 *
 * A scope-skipped matrix job is the one report that carries a different name than the required ones:
 * GitHub labels its single check run with the raw template name, so the alias — the same map
 * `skippedAfter` consults — is what makes that run count as the report for every shard it stands
 * for. Without it, a head whose matrix leg was skipped outright would refuse on shard names that
 * were decided, not absent.
 */
function absentRequiredCheckName(
    checks: HeadCheckRun[],
    required: ReadonlySet<string>,
    skipAliases: ReadonlyMap<string, string>
): string | undefined {
    const reported = new Set(checks.map((check) => check.name));
    return [...required].find((name) => {
        const alias = skipAliases.get(name);
        return !reported.has(name) && (alias === undefined || !reported.has(alias));
    });
}

function isSuccessfulRequiredCheck(check: HeadCheckRun): boolean {
    return check.name === REQUIRED_CHECK_NAME && check.conclusion === PASSING_CONCLUSION;
}

const HEALTH_GATES_WORKFLOW_PATH = '.github/workflows/health-gates.yml';
const GATE_JOB_ID = 'gate';
const EXPRESSION_OPENER = '${{';

/** One job as the workflow declares it. Every value is unresolved, because resolving one is a rule. */
type WorkflowJob = { name?: unknown; needs?: unknown; uses?: unknown; strategy?: unknown };
type WorkflowJobs = Record<string, WorkflowJob>;

/**
 * A workflow a gated job calls, carried by the launcher read at the pinned commit. GitHub reports
 * its jobs as one check per inner job named `<caller job name> / <inner job name>`, which is what
 * makes the validation lane's legs derivable at all.
 */
type CalledWorkflow = { name?: unknown; jobs: WorkflowJobs } | { unreadable: string };
type CalledWorkflows = Record<string, CalledWorkflow>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function failUnreadableWorkflow(reason: string): never {
    return fail(`cannot read ${HEALTH_GATES_WORKFLOW_PATH} to determine which checks gate the merge: ${reason}`);
}

/**
 * The launcher parses the workflow with a real YAML parser and hands the result over as JSON; this
 * side decides what that result means. Splitting it that way is what lets every shape a line-oriented
 * reader used to trip over — a continued scalar, a quoted or spaced key, a tab before a comment, a
 * block scalar, an anchor, an alias, a tag, a field at any indent — resolve to exactly the name
 * GitHub reports, while every rule that can refuse an irreversible merge stays here, in the closure
 * pinned to `origin/main`.
 *
 * The snapshot holds nothing but `scripts/`, so `JSON.parse` is the only parser reachable here.
 */
export function gateRequiredCheckNames(serialized: string): ReadonlySet<string> {
    const { jobs, called } = workflowSummary(serialized);
    const gate = jobs[GATE_JOB_ID];
    if (gate === undefined) {
        fail(
            `${HEALTH_GATES_WORKFLOW_PATH} declares no ${GATE_JOB_ID} job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const names = new Set<string>();
    const jobByReportedName = new Map<string, string>();
    for (const jobId of gateNeeds(gate.needs)) {
        for (const name of requiredCheckNames(jobId, jobs, called)) {
            refuseCollidingCheckName(jobByReportedName, name, jobId);
            jobByReportedName.set(name, jobId);
            names.add(name);
        }
    }
    return names;
}

/**
 * GitHub reports one check per name on a head, so two gated jobs rendering one name leave the two
 * verdicts indistinguishable in the rollup: the name carries whichever attempt landed last, and one
 * job's success answers for the other job's cancellation. The `Set` this read returns would
 * silently keep a single entry, so the read refuses instead — naming both jobs, or the one job
 * twice when a reusable call renders two of its inner jobs under one name.
 */
function refuseCollidingCheckName(jobByReportedName: ReadonlyMap<string, string>, name: string, jobId: string): void {
    const firstJobId = jobByReportedName.get(name);
    if (firstJobId === undefined) {
        return;
    }
    if (firstJobId === jobId) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} reports the check name ${name} more than once, ` +
                `which GitHub reports as one check name this gate cannot tell apart`
        );
    }
    fail(
        `the ${firstJobId} and ${jobId} jobs in ${HEALTH_GATES_WORKFLOW_PATH} both report the check name ` +
            `${name}, which GitHub reports as one check name this gate cannot tell apart`
    );
}

/**
 * The raw template name a scope-skipped matrix run reports under, for every resolved matrix name in
 * the gating set — the alias `skippedAfter` consults to prove a skip's recency and
 * `absentRequiredCheckName` consults to read a skipped matrix run as the report for its shards;
 * never a required name itself.
 */
export function gateRequiredSkipAliases(serialized: string): ReadonlyMap<string, string> {
    const { jobs, called } = workflowSummary(serialized);
    const gate = jobs[GATE_JOB_ID];
    if (gate === undefined) {
        fail(
            `${HEALTH_GATES_WORKFLOW_PATH} declares no ${GATE_JOB_ID} job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const skipAliases = new Map<string, string>();
    for (const jobId of gateNeeds(gate.needs)) {
        requiredCheckNames(jobId, jobs, called, skipAliases);
    }
    return skipAliases;
}

function workflowSummary(serialized: string): { jobs: WorkflowJobs; called: CalledWorkflows } {
    let summary: unknown;
    try {
        summary = JSON.parse(serialized);
    } catch (error) {
        failUnreadableWorkflow(
            `${TRUSTED_GATE_WORKFLOW_ENV} is not JSON: ${error instanceof Error ? error.message : ''}`
        );
    }
    if (!isRecord(summary)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} is not a workflow summary`);
    }
    if (typeof summary.unreadable === 'string') {
        failUnreadableWorkflow(summary.unreadable);
    }
    if (!isRecord(summary.jobs)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} carries no jobs mapping`);
    }
    return { jobs: declaredJobs(summary.jobs, ''), called: calledWorkflows(summary.called) };
}

function declaredJobs(jobs: Record<string, unknown>, ownerSuffix: string): WorkflowJobs {
    // Every job id here is workflow-controlled text, so a plain object literal would let one resolve
    // against `Object.prototype`: `__proto__` moves the prototype rather than becoming an own key,
    // and `toString` or `constructor` answers a lookup no job declares. A prototype-free map is the
    // only one where "the workflow declares this job" and "this key reads back" are the same claim.
    const declared: WorkflowJobs = Object.create(null) as WorkflowJobs;
    for (const [jobId, job] of Object.entries(jobs)) {
        if (!isRecord(job)) {
            failUnreadableWorkflow(`the ${jobId} job${ownerSuffix} is not a mapping`);
        }
        declared[jobId] = job;
    }
    return declared;
}

/**
 * The called workflows the launcher carried, keyed by the literal `uses` path. A summary written
 * before the lane split carries none, which reads as an empty mapping: every reusable call then
 * refuses for want of the called file rather than for a malformed summary.
 */
function calledWorkflows(carried: unknown): CalledWorkflows {
    const called: CalledWorkflows = Object.create(null) as CalledWorkflows;
    if (carried === undefined) {
        return called;
    }
    if (!isRecord(carried)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} carries a called mapping that is not a mapping`);
    }
    for (const [usesPath, entry] of Object.entries(carried)) {
        if (!isRecord(entry)) {
            failUnreadableWorkflow(`the called workflow ${usesPath} is not a mapping`);
        }
        if (typeof entry.unreadable === 'string') {
            called[usesPath] = { unreadable: entry.unreadable };
            continue;
        }
        if (!isRecord(entry.jobs)) {
            failUnreadableWorkflow(`the called workflow ${usesPath} carries no jobs mapping`);
        }
        called[usesPath] = { name: entry.name, jobs: declaredJobs(entry.jobs, ` in the called workflow ${usesPath}`) };
    }
    return called;
}

/**
 * `needs` is a single job id or a list of them. A gate that needs nothing proves nothing, so it
 * refuses rather than deriving an empty gating set that tolerates every cancellation on the head.
 */
function gateNeeds(declared: unknown): string[] {
    const entries = typeof declared === 'string' ? [declared] : declared;
    if (!Array.isArray(entries) || entries.length === 0) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs no job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const needs = entries.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
    if (needs.length !== entries.length) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs an entry that is not a job id, ` +
                `so no check can be proven to gate the merge`
        );
    }
    return needs;
}

/**
 * Every name GitHub labels a job's checks with, or a refusal where this gate cannot produce them. A
 * matrix job reports one check per combination with its `name:` substituted, so it contributes one
 * name per combination, expanded exactly — include and exclude honoured — from the declared matrix.
 * A job that calls a reusable workflow resolves through the called file the launcher carried, where
 * the same expansion applies to the called file's own matrices. A name still carrying an expression
 * once the matrix values are substituted matches no check on the head, and so tolerates every real
 * cancellation: it refuses.
 *
 * `skipAliases`, when given, records for every resolved matrix name the raw template name GitHub
 * labels a scope-skipped matrix run with — see `skippedAfter` for why only a skip can carry it.
 */
function requiredCheckNames(
    jobId: string,
    jobs: WorkflowJobs,
    called: CalledWorkflows,
    skipAliases?: Map<string, string>
): string[] {
    const job = jobs[jobId];
    if (job === undefined) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs ${jobId}, ` +
                `which no job in that workflow defines`
        );
    }
    if (job.uses !== undefined && job.uses !== null) {
        return reusableCheckNames(jobId, job, called, skipAliases);
    }
    const combinations = matrixCombinations(jobId, job.strategy, HEALTH_GATES_WORKFLOW_PATH);
    if (combinations === undefined) {
        return [
            reportedCheckName(
                jobId,
                declaredCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH),
                undefined,
                HEALTH_GATES_WORKFLOW_PATH
            ),
        ];
    }
    const declared = matrixCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH);
    const resolved = distinctCheckNames(
        jobId,
        combinations.map((combination) => reportedCheckName(jobId, declared, combination, HEALTH_GATES_WORKFLOW_PATH)),
        HEALTH_GATES_WORKFLOW_PATH
    );
    for (const name of resolved) {
        skipAliases?.set(name, declared);
    }
    return resolved;
}

/**
 * The checks of a called reusable workflow, one per inner job, named `<caller name> / <inner name>`.
 * Every arm that cannot derive those names refuses rather than deriving a set that matches nothing:
 * a call the launcher did not carry, a called file it could not read, a caller name GitHub would
 * substitute, a nested call, and a called workflow with no jobs all leave the merge with no verdict.
 */
function reusableCheckNames(
    jobId: string,
    job: WorkflowJob,
    called: CalledWorkflows,
    skipAliases?: Map<string, string>
): string[] {
    if (typeof job.uses !== 'string' || job.uses === '') {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} declares a reusable call that is not a workflow path, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const target = called[job.uses];
    if (target === undefined) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} calls ${job.uses}, ` +
                `which the launcher did not carry, so no check can be proven to gate the merge`
        );
    }
    if ('unreadable' in target) {
        fail(`cannot read ${job.uses} to determine which checks gate the merge: ${target.unreadable}`);
    }
    const callerName = declaredCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH);
    if (callerName.includes(EXPRESSION_OPENER)) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} names its check ${callerName}, ` +
                `which GitHub substitutes before reporting it`
        );
    }
    const innerIds = Object.keys(target.jobs);
    if (innerIds.length === 0) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} calls ${job.uses}, ` +
                `which declares no jobs, so no check can be proven to gate the merge`
        );
    }
    const names: string[] = [];
    const usesPath = job.uses;
    for (const innerId of innerIds) {
        const inner = target.jobs[innerId];
        if (inner === undefined) {
            failUnreadableWorkflow(`the ${innerId} job in the called workflow ${usesPath} read back as absent`);
        }
        if (inner.uses !== undefined && inner.uses !== null) {
            fail(
                `the ${innerId} job in ${usesPath} calls a nested reusable workflow, ` +
                    `whose check names this gate does not derive`
            );
        }
        const combinations = matrixCombinations(innerId, inner.strategy, usesPath);
        if (combinations === undefined) {
            const innerName = declaredCheckName(innerId, inner.name, usesPath);
            names.push(`${callerName} / ${reportedCheckName(innerId, innerName, undefined, usesPath)}`);
            continue;
        }
        const declared = matrixCheckName(innerId, inner.name, usesPath);
        for (const resolved of distinctCheckNames(
            innerId,
            combinations.map((combination) => reportedCheckName(innerId, declared, combination, usesPath)),
            usesPath
        )) {
            names.push(`${callerName} / ${resolved}`);
            skipAliases?.set(`${callerName} / ${resolved}`, `${callerName} / ${declared}`);
        }
    }
    return names;
}

/**
 * GitHub labels a matrix job that declares no name `<job id> (<value>, <value>)` rather than the
 * bare job id, so the fallback a job without a matrix answers with is a name no check on the head
 * carries. Rendering that parenthesised form would mean reproducing which keys GitHub puts in it and
 * in which order, so this refuses instead.
 */
function matrixCheckName(jobId: string, name: unknown, workflowPath: string): string {
    if (name === undefined || name === null || name === '') {
        fail(
            `the ${jobId} job in ${workflowPath} declares a matrix and no name, ` +
                `so GitHub labels its checks with values this gate does not render`
        );
    }
    return declaredCheckName(jobId, name, workflowPath);
}

/** The declared name with this combination substituted into it, or a refusal for any other expression. */
function reportedCheckName(
    jobId: string,
    declared: string,
    combination: MatrixCombination | undefined,
    workflowPath: string
): string {
    const reported =
        combination === undefined ? declared : substituteMatrixValues(jobId, declared, combination, workflowPath);
    if (reported.includes(EXPRESSION_OPENER)) {
        fail(
            `the ${jobId} job in ${workflowPath} names its check ${declared}, ` +
                `which GitHub substitutes per matrix job before reporting it`
        );
    }
    return reported;
}

/**
 * GitHub reports one check per matrix job, so two combinations sharing a name leave one of them
 * with no check of its own: the other's success answers for both, and its cancellation is invisible.
 * A matrix job whose name references no matrix value has this shape for every combination it runs.
 */
function distinctCheckNames(jobId: string, names: string[], workflowPath: string): string[] {
    const duplicate = names.find((name, index) => names.indexOf(name) !== index);
    if (duplicate !== undefined) {
        fail(
            `the ${jobId} job in ${workflowPath} gives more than one matrix job the check name ` +
                `${duplicate}, which GitHub reports as one check name this gate cannot tell apart`
        );
    }
    return names;
}

type MatrixValue = string | number | boolean;

/** One matrix job as GitHub runs it: every key that job carries, mapped to its value. */
type MatrixCombination = ReadonlyMap<string, MatrixValue>;

/** Combinations already in the matrix, kept apart from those an `include` entry added to it. */
type MatrixExpansion = { decorated: MatrixCombination[]; added: MatrixCombination[] };

const MATRIX_KEY = 'matrix';
const MATRIX_INCLUDE = 'include';
const MATRIX_EXCLUDE = 'exclude';
const MATRIX_REFERENCE = /\$\{\{\s*matrix\.([A-Za-z_][A-Za-z0-9_-]*)\s*\}\}/g;

/**
 * The combinations GitHub runs a job as, or `undefined` for a job that declares no matrix. A matrix
 * this gate cannot expand exactly refuses: a combination too many derives a name that matches
 * nothing on the head, and one too few leaves a real shard ungated.
 */
function matrixCombinations(jobId: string, strategy: unknown, workflowPath: string): MatrixCombination[] | undefined {
    const matrix = declaredMatrix(jobId, strategy, workflowPath);
    if (matrix === undefined) {
        return undefined;
    }
    const axes = matrixAxes(jobId, matrix, workflowPath);
    const axisKeys = new Set(axes.map(([axis]) => axis));
    const remaining = withoutExcluded(baseCombinations(axes), excludeEntries(jobId, matrix, axisKeys, workflowPath));
    const combinations = withIncluded(remaining, matrixEntries(jobId, matrix, MATRIX_INCLUDE, workflowPath), axisKeys);
    if (combinations.length === 0) {
        fail(
            `the ${jobId} job in ${workflowPath} declares a matrix that runs no job, ` +
                `so no check of that job can be proven to gate the merge`
        );
    }
    return combinations;
}

function declaredMatrix(jobId: string, strategy: unknown, workflowPath: string): Record<string, unknown> | undefined {
    if (strategy === undefined || strategy === null) {
        return undefined;
    }
    if (!isRecord(strategy)) {
        fail(
            `the ${jobId} job in ${workflowPath} declares a strategy that is not a mapping, ` +
                `so the names GitHub reports for its jobs cannot be derived from the workflow`
        );
    }
    const matrix = strategy[MATRIX_KEY];
    if (matrix === undefined || matrix === null) {
        return undefined;
    }
    if (!isRecord(matrix)) {
        failUnexpandableMatrix(jobId, matrix, workflowPath);
    }
    return matrix;
}

/**
 * A matrix GitHub builds at run time — `fromJSON` of another job's output is the usual form — runs
 * jobs no reading of the workflow enumerates.
 */
function failUnexpandableMatrix(jobId: string, declared: unknown, workflowPath: string): never {
    const shape =
        typeof declared === 'string' && declared.includes(EXPRESSION_OPENER)
            ? `the expression ${declared}`
            : 'something other than a mapping of variations';
    fail(
        `the ${jobId} job in ${workflowPath} declares its matrix as ${shape}, ` +
            `so the names GitHub reports for its jobs cannot be derived from the workflow`
    );
}

function matrixAxes(
    jobId: string,
    matrix: Record<string, unknown>,
    workflowPath: string
): Array<[string, MatrixValue[]]> {
    return Object.entries(matrix)
        .filter(([key]) => key !== MATRIX_INCLUDE && key !== MATRIX_EXCLUDE)
        .map(([axis, declared]): [string, MatrixValue[]] => [axis, axisValues(jobId, axis, declared, workflowPath)]);
}

function axisValues(jobId: string, axis: string, declared: unknown, workflowPath: string): MatrixValue[] {
    if (!Array.isArray(declared) || declared.length === 0) {
        failUnexpandableAxis(jobId, axis, workflowPath);
    }
    return declared.map((value) => matrixValue(jobId, axis, value, workflowPath));
}

/** GitHub substitutes a matrix value as plain text, which it can only do for a plain scalar. */
function matrixValue(jobId: string, axis: string, value: unknown, workflowPath: string): MatrixValue {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
        return value;
    }
    if (typeof value === 'string' && !value.includes(EXPRESSION_OPENER)) {
        return value;
    }
    return failUnexpandableAxis(jobId, axis, workflowPath);
}

function failUnexpandableAxis(jobId: string, axis: string, workflowPath: string): never {
    fail(
        `the ${jobId} job in ${workflowPath} declares matrix ${axis} as something other than ` +
            `a list of plain values, so the names GitHub reports for its jobs cannot be derived from the workflow`
    );
}

function matrixEntries(
    jobId: string,
    matrix: Record<string, unknown>,
    key: string,
    workflowPath: string
): MatrixCombination[] {
    const declared = matrix[key];
    if (declared === undefined || declared === null) {
        return [];
    }
    if (!Array.isArray(declared)) {
        failUnexpandableAxis(jobId, key, workflowPath);
    }
    return declared.map((entry) => {
        if (!isRecord(entry)) {
            failUnexpandableAxis(jobId, key, workflowPath);
        }
        return new Map(
            Object.entries(entry).map(([name, value]): [string, MatrixValue] => [
                name,
                matrixValue(jobId, key, value, workflowPath),
            ])
        );
    });
}

/**
 * An `exclude` key the matrix never declared removes nothing, so the job runs combinations this
 * gate would still have to name. It refuses rather than deriving a set it cannot stand behind.
 */
function excludeEntries(
    jobId: string,
    matrix: Record<string, unknown>,
    axisKeys: ReadonlySet<string>,
    workflowPath: string
): MatrixCombination[] {
    const entries = matrixEntries(jobId, matrix, MATRIX_EXCLUDE, workflowPath);
    const undeclared = entries.flatMap((entry) => [...entry.keys()]).find((key) => !axisKeys.has(key));
    if (undeclared !== undefined) {
        fail(
            `the ${jobId} job in ${workflowPath} excludes matrix ${undeclared}, ` +
                `which its matrix does not declare, so which jobs GitHub runs cannot be derived from the workflow`
        );
    }
    return entries;
}

/** The cartesian product of the axes, and no combination at all when the matrix declares none. */
function baseCombinations(axes: ReadonlyArray<readonly [string, MatrixValue[]]>): MatrixCombination[] {
    if (axes.length === 0) {
        return [];
    }
    return axes.reduce<MatrixCombination[]>(
        (combinations, [axis, values]) =>
            combinations.flatMap((combination) => values.map((value) => new Map(combination).set(axis, value))),
        [new Map<string, MatrixValue>()]
    );
}

function withoutExcluded(combinations: MatrixCombination[], excludes: MatrixCombination[]): MatrixCombination[] {
    return combinations.filter((combination) => !excludes.some((entry) => matchesCombination(combination, entry)));
}

function matchesCombination(combination: MatrixCombination, entry: MatrixCombination): boolean {
    return [...entry].every(([key, value]) => combination.get(key) === value);
}

/**
 * GitHub adds an `include` entry's keys to every combination whose axis values the entry matches,
 * and makes the entry a combination of its own only when it matches none — so an entry naming an
 * axis value the matrix never declared adds a job, while one naming a declared value only adds keys
 * to jobs already there. Entries match the combinations the axes produced and never one an earlier
 * entry added, which is why two entries naming the same undeclared value stay two jobs.
 */
function withIncluded(
    combinations: MatrixCombination[],
    includes: MatrixCombination[],
    axisKeys: ReadonlySet<string>
): MatrixCombination[] {
    const expansion = includes.reduce<MatrixExpansion>((state, entry) => applyInclude(state, entry, axisKeys), {
        decorated: combinations,
        added: [],
    });
    return [...expansion.decorated, ...expansion.added];
}

function applyInclude(
    state: MatrixExpansion,
    entry: MatrixCombination,
    axisKeys: ReadonlySet<string>
): MatrixExpansion {
    const selector = new Map([...entry].filter(([key]) => axisKeys.has(key)));
    if (!state.decorated.some((combination) => matchesCombination(combination, selector))) {
        return { decorated: state.decorated, added: [...state.added, entry] };
    }
    return {
        decorated: state.decorated.map((combination) =>
            matchesCombination(combination, selector) ? new Map([...combination, ...entry]) : combination
        ),
        added: state.added,
    };
}

function substituteMatrixValues(
    jobId: string,
    declared: string,
    combination: MatrixCombination,
    workflowPath: string
): string {
    return declared.replaceAll(MATRIX_REFERENCE, (_reference, key: string) => {
        const value = combination.get(key);
        if (value === undefined) {
            fail(
                `the ${jobId} job in ${workflowPath} names its check with matrix.${key}, ` +
                    `which its matrix does not declare for every job it runs`
            );
        }
        return String(value);
    });
}

/**
 * A job that declares no name is labelled with its job id, which is what GitHub reports for a job
 * that runs no matrix. A matrix job is labelled from its combination instead, and never reaches the
 * fallback here.
 */
function declaredCheckName(jobId: string, name: unknown, workflowPath: string): string {
    if (name === undefined || name === null || name === '') {
        return jobId;
    }
    if (typeof name !== 'string') {
        fail(
            `the ${jobId} job in ${workflowPath} declares a name that is not text, ` +
                `which cannot be the name GitHub reports`
        );
    }
    return name;
}

/**
 * The gating set comes from the launcher, which read the workflow as a git object at the pinned
 * `origin/main` commit — the same commit this closure was snapshotted from. Nothing here reads a
 * lane's copy, a working tree, or a local `HEAD`: a lane's copy is the very thing under review, and
 * neither an uncommitted edit nor an unpulled commit is a pinned input, so either would silently
 * reshape the gate for every delivery, in both directions.
 *
 * Absent, the gate cannot say which checks decide the merge and refuses rather than merging with no
 * verdict — which is also what a `deliver` run outside the protected launcher looks like from here.
 */
export function readGateRequiredCheckNames(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    const serialized = env[TRUSTED_GATE_WORKFLOW_ENV];
    if (serialized === undefined || serialized === '') {
        fail(
            `deliver must run through the protected primary checkout launcher, which passes ` +
                `${TRUSTED_GATE_WORKFLOW_ENV} from ${HEALTH_GATES_WORKFLOW_PATH} at the pinned origin/main commit`
        );
    }
    return gateRequiredCheckNames(serialized);
}

export function readGateRequiredSkipAliases(env: NodeJS.ProcessEnv = process.env): ReadonlyMap<string, string> {
    const serialized = env[TRUSTED_GATE_WORKFLOW_ENV];
    if (serialized === undefined || serialized === '') {
        fail(
            `deliver must run through the protected primary checkout launcher, which passes ` +
                `${TRUSTED_GATE_WORKFLOW_ENV} from ${HEALTH_GATES_WORKFLOW_PATH} at the pinned origin/main commit`
        );
    }
    return gateRequiredSkipAliases(serialized);
}

function trackerCompletionTarget(pullRequest: PullRequestSnapshot): number | undefined {
    const body = pullRequest.body ?? '';
    assertPullRequestBody(body, `PR #${pullRequest.number} body`, pullRequest.title);
    const reference = canonicalIssueReferenceFromBody(body, REQUIRED_REPOSITORY);
    return reference?.relationship === 'closes' ? reference.issue : undefined;
}

function validateReview(number: number, review: ReviewState): void {
    assertIndependentReviewerApproval(number, review);
}

/**
 * The merge consumes the authorization the reviewer's APPROVE publication recorded into the head's
 * dossier (#4584, #3376, spec #3367 AC-005): it must bind the live reviewer approval review id, and
 * the publication-time dossier digest, so a stale or replayed authorization cannot unlock delivery,
 * and the authorized evidence is exactly the evidence this head carries. `parseReviewDossier` has
 * already proven the persisted chain when the port read the record.
 */
function validateDeliveryAuthorization(
    pullRequest: PullRequestSnapshot,
    review: ReviewState,
    port: DeliveryPort
): void {
    const { number, headRefOid: head } = pullRequest;
    const binding = port.reviewBundleDeliveryAuthorization(number, head);
    if (binding.kind === 'legacy') {
        validateLegacyBundleAdmission(pullRequest);
        return;
    }
    const authorization = binding.authorization;
    if (authorization === undefined) {
        fail(
            `PR #${number} carries no recorded delivery authorization on ${head}; ` +
                `obtain the reviewer approval on the current head before delivering`
        );
    }
    if (authorization.evidenceManifestDigest !== binding.dossierDigest) {
        fail(`PR #${number} delivery authorization does not bind the dossier digest the head carries`);
    }
    if (
        review.latestReviewerReviewDatabaseId === null ||
        authorization.reviewId !== review.latestReviewerReviewDatabaseId ||
        authorization.approvalReviewId !== review.latestReviewerReviewDatabaseId
    ) {
        fail(`PR #${number} delivery authorization does not bind the live reviewer approval review`);
    }
}

function validateLegacyBundleAdmission(pullRequest: Pick<PullRequestSnapshot, 'number' | 'createdAt'>): void {
    const createdAt = parseIsoInstant(pullRequest.createdAt);
    if (createdAt === undefined) {
        fail(`PR #${pullRequest.number} creation instant ${JSON.stringify(pullRequest.createdAt)} is malformed`);
    }
    if (createdAt >= Date.parse(RISK_PLAN_POLICY_CUTOVER)) {
        fail(
            `PR #${pullRequest.number} has a plan-less review bundle, and a plan-less review bundle cannot ` +
                `authorize a pull request created after the risk-plan policy (${RISK_PLAN_POLICY_CUTOVER}); ` +
                `re-run review:prepare and review:publish on the current head`
        );
    }
}

function parseIsoInstant(value: unknown): number | undefined {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) {
        return undefined;
    }
    const instant = Date.parse(value);
    return Number.isFinite(instant) ? instant : undefined;
}

/**
 * The base is what the change merges into, and nothing in a pull request's own state proves it is
 * still the branch the reviewer approved against: a retarget moves it silently and leaves the head,
 * the approval and the merge state untouched. Stacking does not need a non-default base here.
 * `deliver` merges the bottom pull request of a stack and then retargets whatever was based on its
 * head onto its own base, so the pull request being delivered always targets the trunk, and only
 * its not-yet-delivered dependents ever carry a lane branch as a base.
 */
function validateBaseBranch(pullRequest: PullRequestSnapshot): void {
    if (pullRequest.baseRefName !== REQUIRED_BASE_BRANCH) {
        fail(
            `PR #${pullRequest.number} targets ${pullRequest.baseRefName}, not ${REQUIRED_BASE_BRANCH}; ` +
                `deliver merges into ${REQUIRED_BASE_BRANCH} only. Deliver the pull request this one is ` +
                `stacked on, which retargets this one.`
        );
    }
}

function validateStablePullRequest(before: PullRequestSnapshot, after: PullRequestSnapshot): void {
    const fields: Array<keyof PullRequestSnapshot> = ['headRefOid', 'headRefName', 'baseRefName', 'title', 'body'];
    for (const field of fields) {
        if (before[field] !== after[field]) {
            fail(`PR #${before.number} ${field} changed during delivery`);
        }
    }
}

function validateStableTrackerTarget(number: number, before: number | undefined, after: number | undefined): void {
    if (before !== after) {
        fail(`PR #${number} closing target changed during delivery`);
    }
}

function bodySha256(body: string | null): string {
    return createHash('sha256')
        .update(body ?? '')
        .digest('hex');
}

function persistedPreparedPostMergeValidation(
    pullRequest: Pick<PullRequestSnapshot, 'headRefOid' | 'headRefName' | 'baseRefName' | 'title' | 'body'>,
    trackerTarget: number | undefined
): PersistedPreparedPostMergeValidation {
    return {
        headRefOid: pullRequest.headRefOid,
        headRefName: pullRequest.headRefName,
        baseRefName: pullRequest.baseRefName,
        title: pullRequest.title,
        bodySha256: bodySha256(pullRequest.body),
        trackerTarget: trackerTarget ?? null,
    };
}

function validatePostMergeSnapshot(
    expected: PersistedPreparedPostMergeValidation,
    merged: PullRequestSnapshot,
    number: number
): void {
    if (expected.title === undefined) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    validateHistoricalMerger(merged);
    validateBaseBranch(merged);
    if (expected.title !== merged.title) {
        fail(`PR #${number} title changed during delivery`);
    }
    if (expected.bodySha256 !== bodySha256(merged.body)) {
        fail(`PR #${number} body changed during delivery`);
    }
    if (expected.headRefOid !== merged.headRefOid) {
        fail(`PR #${number} headRefOid changed during delivery`);
    }
    if (expected.headRefName !== merged.headRefName) {
        fail(`PR #${number} headRefName changed during delivery`);
    }
    if (expected.baseRefName !== merged.baseRefName) {
        fail(`PR #${number} baseRefName changed during delivery`);
    }
    validateStableTrackerTarget(number, expected.trackerTarget ?? undefined, trackerCompletionTarget(merged));
}

function validateReceiptPayloadAgainstPreparedPostMergeValidation(
    number: number,
    payload: DeliveryReceiptPayload,
    validation: PersistedPreparedPostMergeValidation,
    phase: 'delivery' | 'recovery'
): void {
    const timing = phase === 'delivery' ? 'during delivery' : 'during recovery';
    if (payload.schemaVersion === 1) {
        fail(`PR #${number} delivery receipt changed ${timing}`);
    }
    if (payload.head !== validation.headRefOid) {
        fail(`PR #${number} delivery receipt changed ${timing}`);
    }
    if (payload.bodySha256 !== validation.bodySha256) {
        fail(`PR #${number} delivery receipt changed ${timing}`);
    }
    if ((payload.closingIssue ?? undefined) !== (validation.trackerTarget ?? undefined)) {
        fail(`PR #${number} delivery receipt changed ${timing}`);
    }
}

function expectedDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    closingIssue: number | undefined,
    ciAdmissionMode: CiAdmissionMode,
    checks: CheckEvidencePort
): DeliveryReceiptPayload {
    return {
        schemaVersion: 2,
        pullRequest: pullRequest.number,
        head: pullRequest.headRefOid,
        bodySha256: bodySha256(pullRequest.body),
        closingIssue,
        ciAdmissionMode,
        ...(ciAdmissionMode === 'advisory' ? { observedCiState: observedAdvisoryCiState(pullRequest, checks) } : {}),
    };
}

function observedAdvisoryCiState(
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>,
    checks: CheckEvidencePort
): NonNullable<DeliveryReceiptPayload['observedCiState']> {
    try {
        return normalizeObservedCiState(checks.headCheckRuns(pullRequest.number, pullRequest.headRefOid));
    } catch {
        return 'unavailable';
    }
}

const PENDING_CHECK_STATUSES = new Set(['QUEUED', 'IN_PROGRESS', 'PENDING', 'EXPECTED', 'REQUESTED', 'WAITING']);

function normalizeObservedCiState(checkRuns: HeadCheckRun[]): NonNullable<DeliveryReceiptPayload['observedCiState']> {
    if (checkRuns.length === 0) {
        return 'absent';
    }
    const successfulNames = new Set<string>();
    const cancelledNames = new Set<string>();
    let sawSuccess = false;
    let sawSkipped = false;
    let sawPending = false;
    let sawFailed = false;
    let sawMalformed = false;
    for (const check of checkRuns) {
        const state = observedCheckRunState(check);
        if (state === 'successful') {
            sawSuccess = true;
            successfulNames.add(check.name);
            continue;
        }
        if (state === 'skipped') {
            sawSkipped = true;
            continue;
        }
        if (state === 'cancelled') {
            cancelledNames.add(check.name);
            continue;
        }
        if (state === 'pending') {
            sawPending = true;
            continue;
        }
        if (state === 'failed') {
            sawFailed = true;
            continue;
        }
        sawMalformed = true;
    }
    if (sawMalformed) {
        return 'malformed';
    }
    if (sawFailed) {
        return 'failed';
    }
    if (sawPending) {
        return 'pending';
    }
    for (const name of cancelledNames) {
        if (!successfulNames.has(name)) {
            return 'cancelled';
        }
    }
    if (cancelledNames.size > 0) {
        return 'unstable';
    }
    if (sawSuccess) {
        return 'successful';
    }
    return sawSkipped ? 'skipped' : 'absent';
}

function observedCheckRunState(
    check: HeadCheckRun
): 'successful' | 'skipped' | 'failed' | 'pending' | 'cancelled' | 'malformed' {
    if (check.name === '') {
        return 'malformed';
    }
    if (check.status === SETTLED_CHECK_STATUS) {
        if (check.conclusion === PASSING_CONCLUSION) {
            return 'successful';
        }
        if (check.conclusion === 'SKIPPED') {
            return 'skipped';
        }
        if (check.conclusion === SUPERSEDED_CONCLUSION) {
            return 'cancelled';
        }
        if (check.conclusion === null || check.conclusion === '') {
            return 'malformed';
        }
        return 'failed';
    }
    if (check.conclusion !== null) {
        return 'malformed';
    }
    return PENDING_CHECK_STATUSES.has(check.status) ? 'pending' : 'malformed';
}

function sameDeliveryReceiptKey(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    return (
        left.pullRequest === right.pullRequest &&
        left.head === right.head &&
        left.bodySha256 === right.bodySha256 &&
        left.closingIssue === right.closingIssue
    );
}

function sameExactDeliveryReceipt(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    if (!sameDeliveryReceiptKey(left, right)) {
        return false;
    }
    if (left.schemaVersion === 1 || right.schemaVersion === 1) {
        return left.schemaVersion === 1 && right.schemaVersion === 1;
    }
    if (left.ciAdmissionMode !== right.ciAdmissionMode) {
        return false;
    }
    if (left.ciAdmissionMode !== 'advisory') {
        return true;
    }
    return left.observedCiState === right.observedCiState;
}

function sameDeliveryReceiptMode(left: DeliveryReceiptPayload, right: DeliveryReceiptPayload): boolean {
    if (!sameDeliveryReceiptKey(left, right)) {
        return false;
    }
    if (left.schemaVersion === 1 || right.schemaVersion === 1) {
        return true;
    }
    return left.ciAdmissionMode === right.ciAdmissionMode;
}

function frozenCurrentDeliveryReceiptPayload(
    number: number,
    receiptBody: string,
    expected: DeliveryReceiptPayload
): DeliveryReceiptPayload {
    const payload = parseDeliveryReceipt(receiptBody);
    if (payload === undefined || payload.schemaVersion === 1 || !sameDeliveryReceiptMode(payload, expected)) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    return payload;
}

function deliveryReceiptKey(payload: DeliveryReceiptPayload): string {
    return [payload.pullRequest, payload.head, payload.bodySha256, payload.closingIssue ?? 'none'].join(':');
}

function assertCompatibleDeliveryReceiptLineage(
    lineage: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): void {
    const seenV2ByKey = new Map<string, DeliveryReceiptPayload>();
    for (const comment of lineage) {
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (payload.schemaVersion === 1) {
            continue;
        }
        const key = deliveryReceiptKey(payload);
        const previous = seenV2ByKey.get(key);
        if (previous !== undefined && !sameDeliveryReceiptMode(previous, payload)) {
            fail(`PR #${pullRequest.number} has an invalid delivery receipt lineage`);
        }
        seenV2ByKey.set(key, payload);
    }
}

function assertExpectedDeliveryReceiptAuthority(
    lineage: DeliveryReceiptComment[],
    expected: DeliveryReceiptPayload,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): void {
    if (expected.schemaVersion === 1) {
        return;
    }
    for (const comment of lineage) {
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (!sameDeliveryReceiptKey(payload, expected) || payload.schemaVersion === 1) {
            continue;
        }
        if (!sameDeliveryReceiptMode(payload, expected)) {
            fail(`PR #${pullRequest.number} has an invalid delivery receipt lineage`);
        }
    }
}

function authoritativeEquivalentDeliveryReceipt(
    lineage: DeliveryReceiptComment[],
    expected: DeliveryReceiptPayload,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment | undefined {
    assertExpectedDeliveryReceiptAuthority(lineage, expected, pullRequest);
    if (
        !lineage.some((receipt) => sameDeliveryReceiptKey(assertDeliveryReceiptForHead(receipt, pullRequest), expected))
    ) {
        return undefined;
    }
    const newest = lineage.at(-1);
    if (newest === undefined) {
        return undefined;
    }
    if (sameExactDeliveryReceipt(assertDeliveryReceiptForHead(newest, pullRequest), expected)) {
        return newest;
    }
    return undefined;
}

function deliveryReceiptsForHead(
    comments: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment[] {
    const candidates: DeliveryReceiptComment[] = [];
    for (const comment of comments) {
        if (!isAuthorBotNodeId(comment.authorNodeId)) {
            continue;
        }
        const payload = parseDeliveryReceipt(comment.body);
        if (payload === undefined) {
            continue;
        }
        assertOwnedDeliveryReceipt(comment, payload, pullRequest.number);
        if (payload.head === pullRequest.headRefOid) {
            candidates.push(comment);
        }
    }
    return candidates;
}

function orderedDeliveryReceiptLineage(
    comments: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment[] {
    const ordered = deliveryReceiptsForHead(comments, pullRequest);
    assertCompatibleDeliveryReceiptLineage(ordered, pullRequest);
    return ordered;
}

function assertOwnedDeliveryReceipt(
    comment: DeliveryReceiptComment,
    payload: DeliveryReceiptPayload,
    pullRequestNumber: number
): void {
    if (
        comment.id === '' ||
        !isAuthorBotNodeId(comment.authorNodeId) ||
        comment.authorType !== 'Bot' ||
        comment.createdAt === '' ||
        !Number.isFinite(Date.parse(comment.createdAt)) ||
        comment.createdAt !== comment.updatedAt ||
        payload.pullRequest !== pullRequestNumber
    ) {
        fail(`PR #${pullRequestNumber} has an invalid delivery receipt`);
    }
}

function assertDeliveryReceiptForHead(
    comment: DeliveryReceiptComment,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptPayload {
    const payload = parseDeliveryReceipt(comment.body);
    if (payload === undefined) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    assertOwnedDeliveryReceipt(comment, payload, pullRequest.number);
    if (payload.head !== pullRequest.headRefOid) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    return payload;
}

function assertCanonicalDeliveryReceipt(
    comment: DeliveryReceiptComment,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>,
    expected: DeliveryReceiptPayload
): DeliveryReceiptPayload {
    const payload = assertDeliveryReceiptForHead(comment, pullRequest);
    if (!sameExactDeliveryReceipt(payload, expected)) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    return payload;
}

function deliveryReceiptAuthorityPhaseRank(phase: DeliveryReceiptAuthorityPhase): number {
    if (phase === 'released') {
        return -1;
    }
    if (phase === 'prepared') {
        return 0;
    }
    if (phase === 'merge-authorized') {
        return 1;
    }
    return 2;
}

function samePreparedPostMergeValidation(
    left: PersistedPreparedPostMergeValidation | undefined,
    right: PersistedPreparedPostMergeValidation | undefined
): boolean {
    return (
        left?.headRefOid === right?.headRefOid &&
        left?.headRefName === right?.headRefName &&
        left?.baseRefName === right?.baseRefName &&
        left?.title === right?.title &&
        left?.bodySha256 === right?.bodySha256 &&
        left?.trackerTarget === right?.trackerTarget
    );
}

function samePersistedDeliveryReceiptAuthority(
    left: PersistedDeliveryReceiptAuthority | undefined,
    right: PersistedDeliveryReceiptAuthority
): boolean {
    if (left?.phase === 'legacy' || right.phase === 'legacy') {
        return left?.phase === right.phase && left?.receiptId === right.receiptId;
    }
    return (
        left?.phase === right.phase &&
        left?.receiptId === right.receiptId &&
        left?.receiptBody === right.receiptBody &&
        samePreparedPostMergeValidation(
            left?.phase !== 'released' ? left.postMergeValidation : undefined,
            right.phase !== 'released' ? right.postMergeValidation : undefined
        )
    );
}

export function expectedAbsentDeliveryReceiptAuthority(): DeliveryReceiptAuthorityExpectation {
    return { mode: 'absent' };
}

function exactDeliveryReceiptAuthorityExpectation(
    authority: PersistedDeliveryReceiptAuthority | undefined
): DeliveryReceiptAuthorityExpectation {
    if (authority === undefined) {
        return expectedAbsentDeliveryReceiptAuthority();
    }
    return { mode: 'present', authority };
}

function matchesDeliveryReceiptAuthorityExpectation(
    current: PersistedDeliveryReceiptAuthority | undefined,
    expected: DeliveryReceiptAuthorityExpectation
): boolean {
    if (expected.mode === 'absent') {
        return current === undefined;
    }
    return samePersistedDeliveryReceiptAuthority(current, expected.authority);
}

function mergePersistedDeliveryReceiptAuthority(
    current: PersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority
): PersistedDeliveryReceiptAuthority {
    if (current.phase === 'legacy') {
        return next;
    }
    if (current.receiptId !== next.receiptId) {
        return next;
    }
    const currentRank = deliveryReceiptAuthorityPhaseRank(current.phase);
    const nextRank = deliveryReceiptAuthorityPhaseRank(next.phase);
    if (currentRank > nextRank) {
        return current;
    }
    if (nextRank > currentRank) {
        return next;
    }
    const receiptBody = next.receiptBody ?? current.receiptBody;
    let postMergeValidation: PersistedPreparedPostMergeValidation | undefined;
    if (current.phase !== 'released' && next.phase !== 'released') {
        postMergeValidation = next.postMergeValidation ?? current.postMergeValidation;
    }
    if (current.phase === 'released' && next.phase === 'released') {
        return {
            phase: 'released',
            receiptId: current.receiptId,
            ...(receiptBody === undefined ? {} : { receiptBody }),
        };
    }
    if (current.phase === 'prepared' && next.phase === 'prepared') {
        return {
            phase: 'prepared',
            receiptId: current.receiptId,
            ...(receiptBody === undefined ? {} : { receiptBody }),
            ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
        };
    }
    return {
        phase: next.phase,
        receiptId: current.receiptId,
        ...(receiptBody === undefined ? {} : { receiptBody }),
        ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
    };
}

function persistDeliveryReceiptAuthority(
    number: number,
    authority: PersistedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    if (!isCurrentPersistedDeliveryReceiptAuthority(authority)) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const current = port.readDeliveryReceiptAuthority(number);
    if (isFrozenPersistedDeliveryReceiptAuthority(current)) {
        assertFrozenPersistedDeliveryReceiptAuthority(number, current, authority);
    }
    const next = current === undefined ? authority : mergePersistedDeliveryReceiptAuthority(current, authority);
    if (samePersistedDeliveryReceiptAuthority(current, next)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, next, exactDeliveryReceiptAuthorityExpectation(current));
}

function persistPreparedDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    port: DeliveryPort,
    postMergeValidation?: PersistedPreparedPostMergeValidation
): void {
    persistDeliveryReceiptAuthority(
        number,
        {
            phase: 'prepared',
            receiptId: receipt.id,
            receiptBody: receipt.body,
            ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
        },
        port
    );
}

function releasedDeliveryReceiptAuthority(
    authority: Pick<CurrentPersistedDeliveryReceiptAuthority, 'receiptId' | 'receiptBody'>
): CurrentPersistedReleasedDeliveryReceiptAuthority {
    return {
        phase: 'released',
        receiptId: authority.receiptId,
        ...(authority.receiptBody === undefined ? {} : { receiptBody: authority.receiptBody }),
    };
}

function preparedDeliveryReceiptAuthority(
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation?: PersistedPreparedPostMergeValidation
): CurrentPersistedPreparedDeliveryReceiptAuthority {
    return {
        phase: 'prepared',
        receiptId: receipt.id,
        receiptBody: receipt.body,
        ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
    };
}

function restorePreArmedDeliveryReceiptAuthority(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    const current = port.readDeliveryReceiptAuthority(number);
    if (!samePersistedDeliveryReceiptAuthority(current, armed)) {
        return;
    }
    if (beforeArming === undefined || beforeArming.phase === 'legacy') {
        port.clearDeliveryReceiptAuthority(number, exactDeliveryReceiptAuthorityExpectation(current));
        return;
    }
    if (samePersistedDeliveryReceiptAuthority(current, beforeArming)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, beforeArming, exactDeliveryReceiptAuthorityExpectation(current));
}

function replacePersistedDeliveryReceiptAuthorityIfUnchanged(
    number: number,
    expectedCurrent: CurrentPersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    if (samePersistedDeliveryReceiptAuthority(expectedCurrent, next)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, next, exactDeliveryReceiptAuthorityExpectation(expectedCurrent));
}

function frozenDeliveryReceiptAuthorityHead(
    number: number,
    authority: CurrentPersistedDeliveryReceiptAuthority
): string | undefined {
    if (authority.phase === 'prepared' && authority.postMergeValidation !== undefined) {
        return authority.postMergeValidation.headRefOid;
    }
    if (authority.receiptBody === undefined) {
        return undefined;
    }
    const payload = parseDeliveryReceipt(authority.receiptBody);
    if (payload === undefined || payload.schemaVersion === 1) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    return payload.head;
}

function samePreparedDeliveryInputsForOpenRetry(
    pullRequest: PullRequestSnapshot,
    authority: CurrentPersistedPreparedDeliveryReceiptAuthority
): boolean {
    if (authority.postMergeValidation === undefined) {
        return false;
    }
    return samePreparedPostMergeValidation(
        authority.postMergeValidation,
        persistedPreparedPostMergeValidation(pullRequest, trackerCompletionTarget(pullRequest))
    );
}

function releaseStaleFrozenDeliveryReceiptAuthorityBeforeOpenRetry(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort
): void {
    const current = port.readDeliveryReceiptAuthority(pullRequest.number);
    if (!isFrozenPersistedDeliveryReceiptAuthority(current)) {
        return;
    }
    if (current.phase === 'prepared' && current.postMergeValidation !== undefined) {
        if (samePreparedDeliveryInputsForOpenRetry(pullRequest, current)) {
            return;
        }
        replacePersistedDeliveryReceiptAuthorityIfUnchanged(
            pullRequest.number,
            current,
            releasedDeliveryReceiptAuthority(current),
            port
        );
        return;
    }
    const frozenHead = frozenDeliveryReceiptAuthorityHead(pullRequest.number, current);
    if (frozenHead === undefined || frozenHead === pullRequest.headRefOid) {
        return;
    }
    replacePersistedDeliveryReceiptAuthorityIfUnchanged(
        pullRequest.number,
        current,
        releasedDeliveryReceiptAuthority(current),
        port
    );
}

function shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(pullRequest: PullRequestSnapshot): boolean {
    return (
        pullRequest.state === PR_STATE.CLOSED ||
        (pullRequest.state === PR_STATE.OPEN && pullRequest.mergeable !== 'UNKNOWN')
    );
}

function restoreDeliveryReceiptAuthorityBeforeClosedRetry(number: number, port: DeliveryPort): void {
    const current = port.readDeliveryReceiptAuthority(number);
    if (current?.phase === 'legacy') {
        persistDeliveryReceiptAuthority(number, { phase: 'released', receiptId: current.receiptId }, port);
        return;
    }
    if (current?.phase !== 'prepared' || current.postMergeValidation === undefined) {
        return;
    }
    const beforeArming = releasedDeliveryReceiptAuthority(current);
    restorePreArmedDeliveryReceiptAuthority(number, beforeArming, current, port);
}

function withRestorablePreArmedDeliveryReceiptAuthority<Result>(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort,
    shouldRestore: () => boolean,
    run: () => Result
): Result {
    try {
        return run();
    } catch (error) {
        if (shouldRestore()) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
        }
        throw error;
    }
}

function resolveFinalSnapshotWithRestorablePreparedAuthority(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): PullRequestSnapshot {
    let latestDefinitiveUnmerged: PullRequestSnapshot | undefined;
    let sawFinalSnapshot = false;

    try {
        port.fetch();
        const initial = port.pullRequest(number);
        sawFinalSnapshot = true;
        if (shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(initial)) {
            latestDefinitiveUnmerged = initial;
        }
        const finalSnapshot = refreshStructuralMergeability(initial, port, (pullRequest) => {
            if (shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(pullRequest)) {
                latestDefinitiveUnmerged = pullRequest;
            }
        });
        if (finalSnapshot.state !== PR_STATE.MERGED) {
            validateStructuralMergeability(finalSnapshot);
        }
        return finalSnapshot;
    } catch (error) {
        if (!sawFinalSnapshot) {
            try {
                const recovered = resolveStructuralMergeability(port.pullRequest(number), port);
                if (shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(recovered)) {
                    latestDefinitiveUnmerged = recovered;
                }
            } catch {
                // Preserve the armed authority when the post-merge state remains unreadable.
            }
        }
        if (latestDefinitiveUnmerged !== undefined) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
        }
        throw error;
    }
}

function tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    let latestObserved: PullRequestSnapshot | undefined;
    try {
        port.fetch();
        const raw = port.pullRequest(number);
        latestObserved = raw;
        if (raw.state === PR_STATE.MERGED) {
            return;
        }
        if (raw.state === PR_STATE.CLOSED) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
            return;
        }
        if (raw.state !== PR_STATE.OPEN) {
            return;
        }
        const current = refreshStructuralMergeability(raw, port, (pullRequest) => {
            latestObserved = pullRequest;
        });
        latestObserved = current;
        if (current.state === PR_STATE.MERGED) {
            return;
        }
        if (current.state === PR_STATE.OPEN && current.mergeable === 'CONFLICTING') {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
            return;
        }
        if (current.state !== PR_STATE.OPEN && current.state !== PR_STATE.CLOSED) {
            return;
        }
    } catch {
        if (
            latestObserved !== undefined &&
            shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(latestObserved)
        ) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
        }
        return;
    }
    if (
        latestObserved !== undefined &&
        shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(latestObserved)
    ) {
        restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
    }
}

function persistMergeAuthorizedDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation: PersistedPreparedPostMergeValidation | undefined,
    port: DeliveryPort
): void {
    persistDeliveryReceiptAuthority(
        number,
        {
            phase: 'merge-authorized',
            receiptId: receipt.id,
            receiptBody: receipt.body,
            ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
        },
        port
    );
}

function persistTerminalDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation: PersistedPreparedPostMergeValidation | undefined,
    port: DeliveryPort
): void {
    persistDeliveryReceiptAuthority(
        number,
        {
            phase: 'terminal',
            receiptId: receipt.id,
            receiptBody: receipt.body,
            ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
        },
        port
    );
}

function readExactDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string
): DeliveryReceiptComment {
    const lineage = orderedDeliveryReceiptLineage(port.deliveryReceipts(pullRequest.number), pullRequest);
    const receipt = lineage.find((comment) => comment.id === expectedReceiptId);
    if (receipt === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    assertDeliveryReceiptForHead(receipt, pullRequest);
    return receipt;
}

function readStableExactDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string
): DeliveryReceiptComment {
    const firstLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const first = firstLineage.find((comment) => comment.id === expectedReceiptId);
    const secondLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const second = secondLineage.find((comment) => comment.id === expectedReceiptId);
    if (first === undefined || second === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    if (first.id !== second.id) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    assertDeliveryReceiptForHead(second, pullRequest);
    return second;
}

function readStableExactMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string,
    validate: (
        lineage: DeliveryReceiptComment[],
        receipt: DeliveryReceiptComment,
        payload: DeliveryReceiptPayload
    ) => void
): DeliveryReceiptComment {
    const read = () => {
        const lineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
        const receipt = lineage.find((comment) => comment.id === expectedReceiptId);
        if (receipt === undefined) {
            fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
        }
        const payload = assertDeliveryReceiptForHead(receipt, pullRequest);
        validate(lineage, receipt, payload);
        return receipt;
    };
    const first = read();
    const second = read();
    if (first.id !== second.id || first.body !== second.body) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    return second;
}

function assertCompleteDeliveryReceiptProof(
    number: number,
    comments: DeliveryReceiptComment[],
    proof: DeliveryReceiptProof
): void {
    if (!Array.isArray(proof.commentIds) || proof.commentIds.some((commentId) => typeof commentId !== 'string')) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (new Set(proof.commentIds).size !== proof.commentIds.length) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (
        !Array.isArray(proof.editedCommentIds) ||
        proof.editedCommentIds.some((commentId) => typeof commentId !== 'string') ||
        new Set(proof.editedCommentIds).size !== proof.editedCommentIds.length
    ) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (proof.commentIds.length !== proof.totalCount) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (comments.length !== proof.totalCount) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    const commentIdSet = new Set(proof.commentIds);
    const editedCommentIds = new Set(proof.editedCommentIds);
    for (const editedCommentId of editedCommentIds) {
        if (!commentIdSet.has(editedCommentId)) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
    if (proof.totalCount === 0) {
        if (proof.latestCommentId !== undefined || proof.commentIds.length > 0 || proof.editedCommentIds.length > 0) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
        return;
    }
    if (proof.latestCommentId !== undefined && !commentIdSet.has(proof.latestCommentId)) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    const restCommentIds = comments.map((comment) => comment.id);
    for (const commentId of restCommentIds) {
        if (!commentIdSet.has(commentId)) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
    for (let index = 0; index < comments.length; index += 1) {
        const comment = comments[index];
        if (
            comment !== undefined &&
            editedCommentIds.has(comment.id) &&
            isAuthorBotNodeId(comment.authorNodeId) &&
            comment.authorType === 'Bot'
        ) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
}

function provenDeliveryReceiptComments(
    pullRequest: Pick<PullRequestSnapshot, 'number'>,
    port: DeliveryPort
): DeliveryReceiptComment[] {
    const comments = port.deliveryReceipts(pullRequest.number);
    assertCompleteDeliveryReceiptProof(pullRequest.number, comments, port.deliveryReceiptProof(pullRequest.number));
    for (const comment of comments) {
        if (
            isAuthorBotNodeId(comment.authorNodeId) &&
            comment.authorType === 'Bot' &&
            comment.createdAt !== comment.updatedAt
        ) {
            fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
        }
    }
    return comments;
}

function newestCanonicalDeliveryReceiptForKey(
    lineage: DeliveryReceiptComment[],
    key: string,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    for (let index = lineage.length - 1; index >= 0; index -= 1) {
        const comment = lineage[index];
        if (comment === undefined) {
            continue;
        }
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (deliveryReceiptKey(payload) !== key) {
            continue;
        }
        return comment;
    }
    fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    throw new Error('unreachable');
}

function newestLogicalDeliveryReceiptAuthority(
    lineage: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    const newest = lineage.at(-1);
    if (newest === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    const payload = assertDeliveryReceiptForHead(newest, pullRequest);
    return newestCanonicalDeliveryReceiptForKey(lineage, deliveryReceiptKey(payload), pullRequest);
}

function readStrictStableEquivalentDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expected: DeliveryReceiptPayload
): DeliveryReceiptComment | undefined {
    const firstLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const first = authoritativeEquivalentDeliveryReceipt(firstLineage, expected, pullRequest);
    const secondLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const second = authoritativeEquivalentDeliveryReceipt(secondLineage, expected, pullRequest);
    if (first === undefined || second === undefined) {
        if (first === undefined && second === undefined) {
            return undefined;
        }
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    if (first.id !== second.id) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    return second;
}

function tryStableHistoricalDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expected: DeliveryReceiptPayload
): DeliveryReceiptComment | undefined {
    try {
        return readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expected);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (
            /delivery receipt authority cannot be proven/u.test(detail) ||
            /delivery receipt changed during delivery/u.test(detail)
        ) {
            return undefined;
        }
        throw error;
    }
}

function compatibleBodylessPersistedMergedRecoveryReceipt(
    lineage: DeliveryReceiptComment[],
    authority: CurrentPersistedDeliveryReceiptAuthority,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    const stored = lineage.find((receipt) => receipt.id === authority.receiptId);
    if (stored === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    const storedPayload = assertDeliveryReceiptForHead(stored, pullRequest);
    if (storedPayload.schemaVersion === 1) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if (authority.phase !== 'released') {
        const validation = authority.postMergeValidation;
        if (validation === undefined) {
            fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
        }
        validateReceiptPayloadAgainstPreparedPostMergeValidation(
            pullRequest.number,
            storedPayload,
            validation,
            'recovery'
        );
    }
    const authoritative = newestLogicalDeliveryReceiptAuthority(lineage, pullRequest);
    const authoritativePayload = assertDeliveryReceiptForHead(authoritative, pullRequest);
    if (
        !sameDeliveryReceiptKey(storedPayload, authoritativePayload) ||
        !sameDeliveryReceiptMode(storedPayload, authoritativePayload)
    ) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    return stored;
}

function validateLegacyPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    payload: DeliveryReceiptPayload
): void {
    if (payload.schemaVersion !== 1) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if (payload.bodySha256 !== bodySha256(pullRequest.body)) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if ((payload.closingIssue ?? undefined) !== trackerCompletionTarget(pullRequest)) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
}

function readCompatibleBodylessPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    authority: CurrentPersistedDeliveryReceiptAuthority
): DeliveryReceiptComment {
    return readStableExactMergedRecoveryReceipt(
        pullRequest,
        port,
        authority.receiptId,
        (lineage, _receipt, _payload) => {
            compatibleBodylessPersistedMergedRecoveryReceipt(lineage, authority, pullRequest);
        }
    );
}

function readPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    authority: PersistedDeliveryReceiptAuthority
): DeliveryReceiptComment {
    if (authority.phase === 'legacy') {
        return readStableExactMergedRecoveryReceipt(
            pullRequest,
            port,
            authority.receiptId,
            (_lineage, _receipt, payload) => validateLegacyPersistedMergedRecoveryReceipt(pullRequest, payload)
        );
    }
    if (authority.phase === 'released') {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    if (authority.postMergeValidation === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    const preparedPostMergeValidation = authority.postMergeValidation;
    validatePostMergeSnapshot(preparedPostMergeValidation, pullRequest, pullRequest.number);
    if (authority.receiptBody === undefined) {
        return readCompatibleBodylessPersistedMergedRecoveryReceipt(pullRequest, port, authority);
    }
    const receipt = readStableExactMergedRecoveryReceipt(pullRequest, port, authority.receiptId, () => undefined);
    if (receipt.body !== authority.receiptBody) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if (preparedPostMergeValidation !== undefined) {
        const payload = assertDeliveryReceiptForHead(receipt, pullRequest);
        if (payload.schemaVersion === 1) {
            validateLegacyPersistedMergedRecoveryReceipt(pullRequest, payload);
            return receipt;
        }
        validateReceiptPayloadAgainstPreparedPostMergeValidation(
            pullRequest.number,
            payload,
            preparedPostMergeValidation,
            'recovery'
        );
    }
    return receipt;
}

function validateStableDeliveryReceipt(
    number: number,
    expected: DeliveryReceiptPayload,
    recovered: DeliveryReceiptPayload
): void {
    if (!sameExactDeliveryReceipt(expected, recovered)) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
}

function ensureDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    closingIssue: number | undefined,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode
): DeliveryReceiptComment {
    const expected = expectedDeliveryReceipt(pullRequest, closingIssue, ciAdmissionMode, port);
    const expectedBody = composeDeliveryReceipt(expected);
    const persistedAuthority = port.readDeliveryReceiptAuthority(pullRequest.number);
    const currentPersistedAuthority =
        persistedAuthority !== undefined && isCurrentPersistedDeliveryReceiptAuthority(persistedAuthority)
            ? persistedAuthority
            : undefined;
    const frozenAuthority = isFrozenPersistedDeliveryReceiptAuthority(currentPersistedAuthority)
        ? currentPersistedAuthority
        : undefined;
    let receipt: DeliveryReceiptComment | undefined;
    let expectedReceipt = expected;
    if (frozenAuthority !== undefined) {
        if (frozenAuthority.receiptBody === undefined) {
            fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
        }
        expectedReceipt = frozenCurrentDeliveryReceiptPayload(
            pullRequest.number,
            frozenAuthority.receiptBody,
            expected
        );
        try {
            receipt = readStableExactDeliveryReceipt(pullRequest, port, frozenAuthority.receiptId);
        } catch {
            fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
        }
        if (receipt.body !== frozenAuthority.receiptBody) {
            fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
        }
        if (frozenAuthority.phase === 'prepared' && frozenAuthority.postMergeValidation !== undefined) {
            validateReceiptPayloadAgainstPreparedPostMergeValidation(
                pullRequest.number,
                expectedReceipt,
                frozenAuthority.postMergeValidation,
                'delivery'
            );
        }
        assertCanonicalDeliveryReceipt(receipt, pullRequest, expectedReceipt);
    }
    const existing =
        receipt === undefined
            ? orderedDeliveryReceiptLineage(port.deliveryReceipts(pullRequest.number), pullRequest)
            : [];
    const knownReceiptIds = new Set(existing.map((existingReceipt) => existingReceipt.id));
    const historical = authoritativeEquivalentDeliveryReceipt(existing, expected, pullRequest);
    if (receipt === undefined) {
        receipt =
            historical === undefined ? undefined : tryStableHistoricalDeliveryReceipt(pullRequest, port, expected);
    }
    if (
        receipt === undefined &&
        currentPersistedAuthority?.phase !== 'released' &&
        currentPersistedAuthority?.receiptBody === expectedBody
    ) {
        try {
            receipt = readExactDeliveryReceipt(pullRequest, port, currentPersistedAuthority.receiptId);
        } catch {
            fail(`PR #${pullRequest.number} delivery receipt was not durably verified`);
        }
    }
    if (receipt === undefined) {
        try {
            receipt = port.addDeliveryReceipt(pullRequest.number, expectedBody);
        } catch (error) {
            let recovered: DeliveryReceiptComment | undefined;
            try {
                recovered = readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expected);
            } catch {
                throw error;
            }
            if (recovered === undefined || knownReceiptIds.has(recovered.id)) {
                throw error;
            }
            receipt = recovered;
        }
    }
    if (receipt === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt was not durably verified`);
    }
    const receiptPayload = assertCanonicalDeliveryReceipt(receipt, pullRequest, expectedReceipt);
    persistPreparedDeliveryReceiptAuthority(pullRequest.number, receipt, port);
    let verified: DeliveryReceiptComment | undefined;
    try {
        verified =
            frozenAuthority === undefined
                ? readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expectedReceipt)
                : readStableExactDeliveryReceipt(pullRequest, port, receipt.id);
    } catch {
        fail(`PR #${pullRequest.number} delivery receipt was not durably verified`);
    }
    if (
        verified === undefined ||
        verified.id !== receipt.id ||
        verified.body !== receipt.body ||
        !sameExactDeliveryReceipt(assertDeliveryReceiptForHead(verified, pullRequest), expectedReceipt)
    ) {
        fail(`PR #${pullRequest.number} delivery receipt was not durably verified`);
    }
    assertCanonicalDeliveryReceipt(verified, pullRequest, receiptPayload);
    return verified;
}

function validateDependent(current: PullRequestSnapshot, expected: StackedPullRequest): void {
    if (
        current.state !== PR_STATE.OPEN ||
        current.headRefOid !== expected.headRefOid ||
        current.headRefName !== expected.headRefName ||
        current.baseRefName !== expected.baseRefName
    ) {
        fail(`stacked PR #${expected.number} changed during delivery`);
    }
}

function validateDependentSet(before: StackedPullRequest[], after: StackedPullRequest[]): void {
    const beforeByNumber = new Map(before.map((dependent) => [dependent.number, dependent]));
    const afterByNumber = new Map(after.map((dependent) => [dependent.number, dependent]));
    if (beforeByNumber.size !== afterByNumber.size) {
        fail('stacked pull-request set changed during delivery');
    }
    for (const [number, expected] of beforeByNumber) {
        const current = afterByNumber.get(number);
        if (
            current === undefined ||
            current.state !== PR_STATE.OPEN ||
            current.headRefOid !== expected.headRefOid ||
            current.headRefName !== expected.headRefName ||
            current.baseRefName !== expected.baseRefName
        ) {
            fail(`stacked PR #${number} changed during delivery`);
        }
    }
}

function retargetDependents(dependents: StackedPullRequest[], baseBranch: string, port: DeliveryPort): void {
    for (const dependent of dependents) {
        port.retarget(dependent.number, baseBranch);
        const retargeted = port.pullRequest(dependent.number);
        if (
            retargeted.state !== PR_STATE.OPEN ||
            retargeted.headRefOid !== dependent.headRefOid ||
            retargeted.baseRefName !== baseBranch
        ) {
            fail(`stacked PR #${dependent.number} was not safely retargeted`);
        }
    }
}

function retargetAllRemainingDependents(
    headRefName: string,
    baseRefName: string,
    deliveringNumber: number,
    port: DeliveryPort,
    alreadyRetargeted: Iterable<number> = []
): void {
    const retargeted = new Set<number>(alreadyRetargeted);
    while (true) {
        const remaining = port
            .dependents(headRefName)
            .filter((candidate) => candidate.number !== deliveringNumber && !retargeted.has(candidate.number));
        if (remaining.length === 0) {
            break;
        }
        retargetDependents(remaining, baseRefName, port);
        for (const candidate of remaining) {
            retargeted.add(candidate.number);
        }
    }
}

function completeIssueAfterMerge(
    pullRequestNumber: number,
    issueNumber: number | undefined,
    tracker: TrackerCompletionPort
): void {
    if (issueNumber === undefined) {
        return;
    }
    try {
        tracker.complete(issueNumber);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
            `PR #${pullRequestNumber} is already merged, but issue #${issueNumber} was not completed: ${detail}`,
            { cause: error }
        );
    }
}

function squashCommitTitle(pullRequest: Pick<PullRequestSnapshot, 'number' | 'title'>): string {
    return `${pullRequest.title} (#${pullRequest.number})`;
}

/**
 * What GitHub may append after the pinned squash message: a final newline, and a co-author trailer
 * block, optionally behind its `---------` separator. Anything else means the message is not the one
 * deliver pinned.
 */
const SQUASH_MESSAGE_TRAILER_PATTERN =
    /^(?:\n\n(?:-{9}\n\n)?Co-authored-by: [^\n]+(?:\nCo-authored-by: [^\n]+)*)?\n?$/u;

/**
 * Without a receipt, the only closing target this recovery has is the live pull-request body, which
 * stays editable after merge. The squash message deliver pins is that body as it was validated, so
 * the target is trusted only when the merged commit still carries exactly the current title and body.
 * Older merges whose message GitHub composed and line-wrapped itself cannot be bound this way.
 */
function assertClosingTargetBoundToMergeCommit(
    pullRequest: PullRequestSnapshot,
    target: number,
    port: Pick<DeliveryPort, 'mergeCommitMessage'>
): void {
    const unbound =
        `PR #${pullRequest.number} closing target #${target} cannot be bound to the merged commit; ` +
        `if closing #${target} is appropriate, close it by hand`;
    const oid = pullRequest.mergeCommit?.oid;
    if (oid === undefined || oid === '') {
        fail(`${unbound} (the merge commit is unknown)`);
    }
    const body = pullRequest.body ?? '';
    const pinned = body === '' ? squashCommitTitle(pullRequest) : `${squashCommitTitle(pullRequest)}\n\n${body}`;
    const message = port.mergeCommitMessage(oid);
    if (!message.startsWith(pinned) || !SQUASH_MESSAGE_TRAILER_PATTERN.test(message.slice(pinned.length))) {
        fail(`${unbound} (merge commit ${oid} does not carry the current title and body)`);
    }
}

function validateFreshMerger(pullRequest: PullRequestSnapshot): void {
    if (!isAuthorBotNodeId(pullRequest.mergedByActorNodeId)) {
        fail(`PR #${pullRequest.number} fresh merge was not performed by the author App`);
    }
}

function validateHistoricalMerger(pullRequest: PullRequestSnapshot): void {
    if (
        pullRequest.state !== PR_STATE.MERGED ||
        (!isAuthorBotNodeId(pullRequest.mergedByActorNodeId) &&
            !isOrchestratorUserNodeId(pullRequest.mergedByActorNodeId))
    ) {
        fail(`PR #${pullRequest.number} was not merged by the author App or orchestrator user`);
    }
}

function deliverPullRequestWithCiAdmission(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    ciAdmissionMode: CiAdmissionMode,
    markRemoteMutationKnownAbsent?: () => void
): void {
    port.fetch();
    const rawInitial = port.pullRequest(number);
    if (rawInitial.state === PR_STATE.CLOSED) {
        restoreDeliveryReceiptAuthorityBeforeClosedRetry(number, port);
    }
    const initial = resolveStructuralMergeability(rawInitial, port);
    if (initial.state === PR_STATE.CLOSED) {
        restoreDeliveryReceiptAuthorityBeforeClosedRetry(number, port);
    }
    if (initial.state === PR_STATE.MERGED) {
        if (rawInitial.state !== PR_STATE.MERGED) {
            validateFreshMerger(initial);
        }
        validateBaseBranch(initial);
        validateHistoricalMerger(initial);
        const receiptAuthority = port.readDeliveryReceiptAuthority(number);
        let receipt: DeliveryReceiptComment;
        let receiptPayload: DeliveryReceiptPayload;
        let recoveryPostMergeValidation: PersistedPreparedPostMergeValidation | undefined;
        let remaining: StackedPullRequest[];

        if (receiptAuthority !== undefined) {
            receipt = readPersistedMergedRecoveryReceipt(initial, port, receiptAuthority);
            receiptPayload = assertDeliveryReceiptForHead(receipt, initial);
            if (receiptAuthority.phase === 'legacy') {
                recoveryPostMergeValidation = persistedPreparedPostMergeValidation(
                    initial,
                    receiptPayload.closingIssue ?? undefined
                );
            } else if (receiptAuthority.phase !== 'released') {
                recoveryPostMergeValidation = receiptAuthority.postMergeValidation;
            }
            if (receiptAuthority.phase !== 'terminal') {
                persistMergeAuthorizedDeliveryReceiptAuthority(number, receipt, recoveryPostMergeValidation, port);
            }
            remaining = port.dependents(initial.headRefName).filter((candidate) => candidate.number !== number);
        } else {
            const comments = provenDeliveryReceiptComments(initial, port);
            const receiptsForHead = deliveryReceiptsForHead(comments, initial);
            if (receiptsForHead.length === 0) {
                remaining = port.dependents(initial.headRefName).filter((candidate) => candidate.number !== number);
                const target = trackerCompletionTarget(initial);
                if (remaining.length === 0 && target === undefined) {
                    port.log(`PR #${number} was already merged; repaired 0 remaining dependent(s)`);
                    return;
                }
                if (target !== undefined) {
                    assertClosingTargetBoundToMergeCommit(initial, target, port);
                }
                recoveryPostMergeValidation = persistedPreparedPostMergeValidation(initial, target);
                receipt = ensureDeliveryReceipt(initial, target, port, ciAdmissionMode);
                receiptPayload = assertDeliveryReceiptForHead(receipt, initial);
                persistMergeAuthorizedDeliveryReceiptAuthority(number, receipt, recoveryPostMergeValidation, port);
            } else {
                fail(`PR #${number} delivery receipt authority cannot be proven`);
            }
        }
        retargetDependents(remaining, initial.baseRefName, port);
        retargetAllRemainingDependents(
            initial.headRefName,
            initial.baseRefName,
            number,
            port,
            remaining.map((dependent) => dependent.number)
        );
        completeIssueAfterMerge(number, receiptPayload.closingIssue, tracker);
        persistTerminalDeliveryReceiptAuthority(number, receipt, recoveryPostMergeValidation, port);
        port.log(`PR #${number} was already merged; repaired ${remaining.length} remaining dependent(s)`);
        return;
    }
    releaseStaleFrozenDeliveryReceiptAuthorityBeforeOpenRetry(initial, port);
    validateBaseBranch(initial);
    const initialTrackerTarget = trackerCompletionTarget(initial);
    validatePullRequest(initial, port, ciAdmissionMode);
    const initialReview = port.reviewState(number, initial.headRefOid);
    validateReview(number, initialReview);
    validateDeliveryAuthorization(initial, initialReview, port);
    // After the review checks: a dispatch runs the approved head's code in main's scope.
    validateLintLedgerCrossing(initial, port);

    const dependents = port.dependents(initial.headRefName).filter((candidate) => candidate.number !== number);
    if (dependents.length > 0 && port.repositoryDeletesMergedBranches()) {
        fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
    }
    port.log(`review size: ${initial.changedFiles} file(s), +${initial.additions}/-${initial.deletions}`);

    const receipt = ensureDeliveryReceipt(initial, initialTrackerTarget, port, ciAdmissionMode);
    const receiptPayload = assertDeliveryReceiptForHead(receipt, initial);
    const preparedPostMergeValidation = persistedPreparedPostMergeValidation(initial, initialTrackerTarget);
    const authorityBeforeFinalFetchArming = port.readDeliveryReceiptAuthority(number);
    const finalFetchArmedAuthority = preparedDeliveryReceiptAuthority(receipt, preparedPostMergeValidation);
    persistPreparedDeliveryReceiptAuthority(number, receipt, port, preparedPostMergeValidation);

    const finalSnapshot = resolveFinalSnapshotWithRestorablePreparedAuthority(
        number,
        authorityBeforeFinalFetchArming,
        finalFetchArmedAuthority,
        port
    );
    if (finalSnapshot.state === PR_STATE.MERGED) {
        validateFreshMerger(finalSnapshot);
        validatePostMergeSnapshot(preparedPostMergeValidation, finalSnapshot, number);
        const recoveredReceipt = readStableExactDeliveryReceipt(finalSnapshot, port, receipt.id);
        const recoveredPayload = assertCanonicalDeliveryReceipt(recoveredReceipt, finalSnapshot, receiptPayload);
        validateReceiptPayloadAgainstPreparedPostMergeValidation(
            number,
            recoveredPayload,
            preparedPostMergeValidation,
            'delivery'
        );
        validateStableDeliveryReceipt(number, receiptPayload, recoveredPayload);
        persistMergeAuthorizedDeliveryReceiptAuthority(number, recoveredReceipt, preparedPostMergeValidation, port);
        const finalDependents = port
            .dependents(finalSnapshot.headRefName)
            .filter((candidate) => candidate.number !== number);
        validateDependentSet(dependents, finalDependents);
        for (const dependent of finalDependents) {
            validateDependent(port.pullRequest(dependent.number), dependent);
        }
        retargetDependents(finalDependents, finalSnapshot.baseRefName, port);
        retargetAllRemainingDependents(
            finalSnapshot.headRefName,
            finalSnapshot.baseRefName,
            number,
            port,
            finalDependents.map((dependent) => dependent.number)
        );
        completeIssueAfterMerge(number, recoveredPayload.closingIssue, tracker);
        persistTerminalDeliveryReceiptAuthority(number, recoveredReceipt, preparedPostMergeValidation, port);
        port.log(`PR #${number} became merged during delivery; repaired ${finalDependents.length} dependent(s)`);
        return;
    }
    const { finalDependents, finalTrackerTarget, finalReceipt, finalReceiptPayload, preMergeArmedAuthority } =
        withRestorablePreArmedDeliveryReceiptAuthority(
            number,
            authorityBeforeFinalFetchArming,
            finalFetchArmedAuthority,
            port,
            () => shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(finalSnapshot),
            () => {
                restorePreArmedDeliveryReceiptAuthority(
                    number,
                    authorityBeforeFinalFetchArming,
                    finalFetchArmedAuthority,
                    port
                );
                const finalTrackerTarget = trackerCompletionTarget(finalSnapshot);
                validateStableTrackerTarget(number, initialTrackerTarget, finalTrackerTarget);
                validateStablePullRequest(initial, finalSnapshot);
                validatePullRequest(finalSnapshot, port, ciAdmissionMode);
                validateBaseBranch(finalSnapshot);
                const finalReview = port.reviewState(number, finalSnapshot.headRefOid);
                validateReview(number, finalReview);
                validateDeliveryAuthorization(finalSnapshot, finalReview, port);
                validateLintLedgerCrossing(finalSnapshot, port);
                const finalDependents = port
                    .dependents(finalSnapshot.headRefName)
                    .filter((candidate) => candidate.number !== number);
                validateDependentSet(dependents, finalDependents);
                for (const dependent of finalDependents) {
                    validateDependent(port.pullRequest(dependent.number), dependent);
                }

                const finalReceipt = ensureDeliveryReceipt(finalSnapshot, finalTrackerTarget, port, ciAdmissionMode);
                const finalReceiptPayload = assertDeliveryReceiptForHead(finalReceipt, finalSnapshot);
                const preMergeArmedAuthority = preparedDeliveryReceiptAuthority(
                    finalReceipt,
                    persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget)
                );
                persistPreparedDeliveryReceiptAuthority(
                    number,
                    finalReceipt,
                    port,
                    preMergeArmedAuthority.postMergeValidation
                );
                return {
                    finalDependents,
                    finalTrackerTarget,
                    finalReceipt,
                    finalReceiptPayload,
                    preMergeArmedAuthority,
                };
            }
        );
    const preMergeDependents = port
        .dependents(finalSnapshot.headRefName)
        .filter((candidate) => candidate.number !== number);
    const hasDependents = finalDependents.length > 0 || preMergeDependents.length > 0;
    if (hasDependents && port.repositoryDeletesMergedBranches()) {
        fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
    }
    try {
        port.merge(
            number,
            finalSnapshot.headRefOid,
            hasDependents,
            squashCommitTitle(finalSnapshot),
            finalSnapshot.body ?? ''
        );
    } catch (error) {
        if (error instanceof DeliveryMergeRejectedError) {
            if (error.certainty === 'definitive-no-merge') {
                markRemoteMutationKnownAbsent?.();
            }
            tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure(
                number,
                authorityBeforeFinalFetchArming,
                preMergeArmedAuthority,
                port
            );
        }
        throw error;
    }
    const mergedSnapshot = port.pullRequest(number);
    validateFreshMerger(mergedSnapshot);
    validatePostMergeSnapshot(
        persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget),
        mergedSnapshot,
        number
    );
    persistMergeAuthorizedDeliveryReceiptAuthority(
        number,
        finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget),
        port
    );
    retargetDependents(finalDependents, finalSnapshot.baseRefName, port);
    retargetAllRemainingDependents(
        finalSnapshot.headRefName,
        finalSnapshot.baseRefName,
        number,
        port,
        finalDependents.map((dependent) => dependent.number)
    );
    completeIssueAfterMerge(number, finalReceiptPayload.closingIssue, tracker);
    persistTerminalDeliveryReceiptAuthority(
        number,
        finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget),
        port
    );
}

export function deliverPullRequest(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    markRemoteMutationKnownAbsent?: () => void
): void {
    deliverPullRequestWithCiAdmission(number, port, tracker, ACTIVE_CI_ADMISSION_MODE, markRemoteMutationKnownAbsent);
}

/** Retained as the snapshot-backed cutover path if CI becomes merge-authoritative again. */
export function deliverPullRequestWithRequiredCi(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    markRemoteMutationKnownAbsent?: () => void
): void {
    deliverPullRequestWithCiAdmission(number, port, tracker, 'required', markRemoteMutationKnownAbsent);
}

function capture(command: string, args: string[], options: { trim?: boolean } = {}): string {
    const result = spawnSync(command, args, {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: false,
        ...(command === 'git' ? { env: trustedDeliveryGitEnv() } : {}),
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        throw new Error(result.stderr.trim() || `${command} failed with exit ${result.status ?? 'signal'}`);
    }
    return options.trim === false ? result.stdout : result.stdout.trim();
}

export function run(command: string, args: string[]): void {
    const result = spawnSync(command, args, {
        cwd: process.cwd(),
        // Capture stderr so a failing child names its own failure.
        stdio: ['inherit', 'inherit', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
        shell: false,
        ...(command === 'git' ? { env: trustedDeliveryGitEnv() } : {}),
    });
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.stderr !== null && result.stderr.length > 0) {
        console.error(result.stderr.toString().trim());
    }
    if (result.status !== 0) {
        const stderr = result.stderr === null ? '' : result.stderr.toString().trim();
        if (stderr !== '') {
            throw new Error(`${command} failed with exit ${result.status ?? 'signal'}: ${stderr}`);
        }
        throw new Error(`${command} failed with exit ${result.status ?? 'signal'}`);
    }
}

function parseJson<Value>(value: string, label: string): Value {
    try {
        return JSON.parse(value) as Value;
    } catch (error) {
        throw new Error(`${label} returned invalid JSON`, { cause: error });
    }
}

type RepositoryMergeSettings = {
    allow_merge_commit?: unknown;
    allow_rebase_merge?: unknown;
    allow_squash_merge?: unknown;
    delete_branch_on_merge?: unknown;
};

type RepositoryMergePolicy = {
    method: 'squash';
    deletesMergedBranches: boolean;
};

function repositoryMergePolicy(repository: string, shell: ShellRunner): RepositoryMergePolicy {
    let settings: RepositoryMergeSettings;
    try {
        settings = parseJson<RepositoryMergeSettings>(
            shell.capture('gh', ['api', `repos/${repository}`]),
            'repository merge settings'
        );
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`cannot determine repository merge settings: ${detail}`, { cause: error });
    }
    if (
        typeof settings.allow_merge_commit !== 'boolean' ||
        typeof settings.allow_squash_merge !== 'boolean' ||
        typeof settings.allow_rebase_merge !== 'boolean' ||
        typeof settings.delete_branch_on_merge !== 'boolean'
    ) {
        throw new TypeError('cannot prove repository merge settings');
    }
    if (!settings.allow_squash_merge) {
        throw new Error('squash merge is not enabled for this repository');
    }
    return { method: 'squash', deletesMergedBranches: settings.delete_branch_on_merge };
}

type RollupPage = {
    totalCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: unknown[];
};

type RawRollupContexts = {
    totalCount?: unknown;
    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
    nodes?: unknown;
};

type RawRollupEntry = {
    id?: unknown;
    __typename?: unknown;
    name?: unknown;
    status?: unknown;
    conclusion?: unknown;
    startedAt?: unknown;
    context?: unknown;
    state?: unknown;
    createdAt?: unknown;
};

type RollupNode = {
    id: string;
    checkRun: HeadCheckRun;
};

type DeliveryReceiptProofResponse = {
    data?: {
        repository?: {
            pullRequest?: {
                comments?: {
                    totalCount?: unknown;
                    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
                    nodes?: Array<{ id?: unknown; lastEditedAt?: unknown } | null> | null;
                } | null;
            } | null;
        };
    };
};

const UNSETTLED_STATUS_CONTEXT_STATES = new Set(['PENDING', 'EXPECTED']);

const ROLLUP_PAGE_SIZE = 100;

const ROLLUP_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!,$cursor:String){
  repository(owner:$owner,name:$name){
    object(oid:$oid){
      ... on Commit{
        statusCheckRollup{
          contexts(first:${ROLLUP_PAGE_SIZE},after:$cursor){
            totalCount
            pageInfo{hasNextPage endCursor}
            nodes{
              __typename
              ... on CheckRun{id name status conclusion startedAt}
              ... on StatusContext{id context state createdAt}
            }
          }
        }
      }
    }
  }
}`;

/**
 * `gh pr view --json statusCheckRollup` asks GitHub for the first hundred contexts and reports
 * neither a total nor a cursor, so a head that outgrew one page arrives silently truncated. Every
 * conclusion this gate draws from the rollup — a tolerated cancellation as much as a refusal — would
 * then rest on evidence that may simply be absent, and each further review event adds a whole run's
 * worth of contexts, so heads cross that line in the ordinary course of a long review. The rollup is
 * read through GraphQL instead, pinned to the first page's declared total, paged through every page
 * GitHub offers, and refused unless the terminal page accounts for that exact unique node count.
 * A partial or self-contradictory list is never merged over.
 */
function readHeadCheckRuns(pullRequestNumber: number, readPage: (cursor: string | null) => RollupPage): HeadCheckRun[] {
    const runs: HeadCheckRun[] = [];
    const seenNodeIds = new Set<string>();
    const emittedCursors = new Set<string>();
    let page = readPage(null);
    let cursor: string | null = null;
    const expectedTotalCount = page.totalCount;
    while (true) {
        if (page.totalCount !== expectedTotalCount) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: rollup totalCount drifted`);
        }
        for (const entry of page.nodes) {
            const node = toRollupNode(entry, pullRequestNumber);
            if (seenNodeIds.has(node.id)) {
                fail(
                    `cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: rollup repeated a node`
                );
            }
            seenNodeIds.add(node.id);
            runs.push(node.checkRun);
        }
        if (runs.length > expectedTotalCount) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: got ${runs.length}`);
        }
        if (!page.pageInfo.hasNextPage) {
            break;
        }
        if (page.pageInfo.endCursor === null || page.pageInfo.endCursor === cursor) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: cursor did not advance`);
        }
        if (emittedCursors.has(page.pageInfo.endCursor)) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: cursor did not advance`);
        }
        emittedCursors.add(page.pageInfo.endCursor);
        cursor = page.pageInfo.endCursor;
        page = readPage(cursor);
    }
    if (runs.length !== expectedTotalCount) {
        fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: got ${runs.length}`);
    }
    return runs;
}

function parseRollupPage(response: string, pullRequestNumber: number): RollupPage {
    const contexts = parseJson<{
        data?: { repository?: { object?: { statusCheckRollup?: { contexts?: RawRollupContexts } | null } | null } };
    }>(response, `PR #${pullRequestNumber} checks`).data?.repository?.object?.statusCheckRollup?.contexts;
    if (
        contexts === undefined ||
        typeof contexts.totalCount !== 'number' ||
        typeof contexts.pageInfo?.hasNextPage !== 'boolean' ||
        !Array.isArray(contexts.nodes)
    ) {
        fail(`cannot read the checks on PR #${pullRequestNumber}`);
    }
    return {
        totalCount: contexts.totalCount,
        pageInfo: {
            hasNextPage: contexts.pageInfo.hasNextPage,
            endCursor: typeof contexts.pageInfo.endCursor === 'string' ? contexts.pageInfo.endCursor : null,
        },
        nodes: contexts.nodes,
    };
}

/**
 * The rollup is a union. GitHub Actions reports a `CheckRun` carrying a status and a conclusion,
 * while an external integration reports a `StatusContext` whose single state carries both. Reading
 * only the `CheckRun` arm would drop a failing status context out of the evidence entirely, so an
 * entry that matches neither arm refuses rather than being skipped.
 */
function toRollupNode(value: unknown, pullRequestNumber: number): RollupNode {
    const entry = (value === null || typeof value !== 'object' ? {} : value) as RawRollupEntry;
    if (
        typeof entry.id === 'string' &&
        entry.__typename === 'CheckRun' &&
        typeof entry.name === 'string' &&
        typeof entry.status === 'string'
    ) {
        return {
            id: entry.id,
            checkRun: {
                name: entry.name,
                status: entry.status,
                conclusion: typeof entry.conclusion === 'string' && entry.conclusion !== '' ? entry.conclusion : null,
                startedAt: reportedTimestamp(entry.startedAt),
            },
        };
    }
    if (
        typeof entry.id === 'string' &&
        entry.__typename === 'StatusContext' &&
        typeof entry.context === 'string' &&
        typeof entry.state === 'string'
    ) {
        // A status context carries no start of its own; its creation is when the reporting integration
        // first spoke about this commit, which is the same ordering evidence for the same purpose.
        return {
            id: entry.id,
            checkRun: toStatusContextCheckRun(entry.context, entry.state, reportedTimestamp(entry.createdAt)),
        };
    }
    return fail(`cannot read a check on PR #${pullRequestNumber}`);
}

function reportedTimestamp(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

function toStatusContextCheckRun(name: string, state: string, startedAt: string | null): HeadCheckRun {
    if (UNSETTLED_STATUS_CONTEXT_STATES.has(state)) {
        return { name, status: state, conclusion: null, startedAt };
    }
    return { name, status: SETTLED_CHECK_STATUS, conclusion: state, startedAt };
}

function toDeliveryReceiptComment(value: unknown): DeliveryReceiptComment {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('invalid delivery receipt comment');
    }
    const comment = value as {
        node_id?: unknown;
        body?: unknown;
        user?: { node_id?: unknown; login?: unknown; type?: unknown } | null;
        created_at?: unknown;
        updated_at?: unknown;
    };
    if (
        typeof comment.node_id !== 'string' ||
        typeof comment.body !== 'string' ||
        typeof comment.created_at !== 'string' ||
        typeof comment.updated_at !== 'string'
    ) {
        fail('invalid delivery receipt comment');
    }
    return {
        id: comment.node_id,
        body: comment.body,
        authorNodeId: typeof comment.user?.node_id === 'string' ? comment.user.node_id : null,
        authorLogin: typeof comment.user?.login === 'string' ? comment.user.login : null,
        authorType: typeof comment.user?.type === 'string' ? comment.user.type : null,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
    };
}

function toPullRequestSnapshot(value: string, number: number): PullRequestSnapshot {
    const parsed = parseJson<
        Omit<PullRequestSnapshot, 'mergedByActorNodeId'> & {
            mergedBy?: { is_bot?: unknown; login?: unknown } | null;
        }
    >(value, `PR #${number}`);
    const { mergedBy: _mergedBy, ...snapshot } = parsed;
    return {
        ...snapshot,
        mergedByActorNodeId: null,
    };
}

function readMergedByActorNodeId(
    number: number,
    repository: { owner: string; name: string },
    shell: Pick<ShellRunner, 'capture'>
): string {
    const query =
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergedBy{__typename ... on Bot{id} ... on User{id}}}}}';
    const response = parseJson<{
        data?: {
            repository?: {
                pullRequest?: {
                    mergedBy?: { __typename?: unknown; id?: unknown } | null;
                };
            };
        };
    }>(
        shell.capture('gh', [
            'api',
            'graphql',
            '-f',
            `query=${query}`,
            '-f',
            `owner=${repository.owner}`,
            '-f',
            `name=${repository.name}`,
            '-F',
            `number=${number}`,
        ]),
        `PR #${number} merger query`
    );
    const mergedBy = response.data?.repository?.pullRequest?.mergedBy;
    if (
        typeof mergedBy?.id !== 'string' ||
        typeof mergedBy.__typename !== 'string' ||
        !isHistoricalMergerActor(mergedBy.id, mergedBy.__typename)
    ) {
        fail(`PR #${number} merger cannot be verified`);
    }
    return mergedBy.id;
}

function readDeliveryReceiptProofFromGithub(
    number: number,
    repository: { owner: string; name: string },
    shell: Pick<ShellRunner, 'capture'>
): DeliveryReceiptProof {
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){comments(first:${ROLLUP_PAGE_SIZE},after:$cursor,orderBy:{field:UPDATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id lastEditedAt}}}}}`;
    const readPage = (cursor: string | null) => {
        const response = parseJson<DeliveryReceiptProofResponse>(
            shell.capture('gh', [
                'api',
                'graphql',
                '-f',
                `query=${query}`,
                '-f',
                `owner=${repository.owner}`,
                '-f',
                `name=${repository.name}`,
                '-F',
                `number=${number}`,
                ...(cursor === null ? [] : ['-f', `cursor=${cursor}`]),
            ]),
            `PR #${number} delivery receipt proof`
        );
        const comments = response.data?.repository?.pullRequest?.comments;
        if (
            typeof comments?.totalCount !== 'number' ||
            typeof comments.pageInfo?.hasNextPage !== 'boolean' ||
            !Array.isArray(comments.nodes)
        ) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        return {
            totalCount: comments.totalCount,
            pageInfo: {
                hasNextPage: comments.pageInfo.hasNextPage,
                endCursor: typeof comments.pageInfo.endCursor === 'string' ? comments.pageInfo.endCursor : null,
            },
            nodes: comments.nodes.map((comment) => {
                if (comment === null || comment === undefined || typeof comment.id !== 'string') {
                    fail(`cannot inspect delivery receipts for PR #${number}`);
                }
                if (
                    comment.lastEditedAt !== undefined &&
                    comment.lastEditedAt !== null &&
                    typeof comment.lastEditedAt !== 'string'
                ) {
                    fail(`cannot inspect delivery receipts for PR #${number}`);
                }
                return {
                    id: comment.id,
                    lastEditedAt: typeof comment.lastEditedAt === 'string' ? comment.lastEditedAt : undefined,
                };
            }),
        };
    };
    let page = readPage(null);
    const expectedTotalCount = page.totalCount;
    const commentIds: string[] = [];
    const editedCommentIds: string[] = [];
    const seenCommentIds = new Set<string>();
    const emittedCursors = new Set<string>();
    let cursor: string | null = null;
    while (true) {
        if (page.totalCount !== expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        let pageContributed = 0;
        for (const node of page.nodes) {
            if (seenCommentIds.has(node.id)) {
                fail(`cannot inspect delivery receipts for PR #${number}`);
            }
            seenCommentIds.add(node.id);
            commentIds.push(node.id);
            if (node.lastEditedAt !== undefined) {
                editedCommentIds.push(node.id);
            }
            pageContributed += 1;
        }
        if (commentIds.length > expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (!page.pageInfo.hasNextPage) {
            break;
        }
        if (cursor !== null && pageContributed === 0) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (page.pageInfo.endCursor === null || page.pageInfo.endCursor === cursor) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (commentIds.length >= expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (emittedCursors.has(page.pageInfo.endCursor)) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        emittedCursors.add(page.pageInfo.endCursor);
        cursor = page.pageInfo.endCursor;
        page = readPage(cursor);
    }
    if (commentIds.length !== expectedTotalCount) {
        fail(`cannot inspect delivery receipts for PR #${number}`);
    }
    return {
        totalCount: expectedTotalCount,
        latestCommentId: commentIds.at(-1),
        commentIds,
        editedCommentIds,
    };
}

type BranchRulesetRule = {
    type: string;
    parameters?: {
        required_status_checks?: Array<{ context: string }>;
    };
};

/**
 * A live read of the rule GitHub itself merges against, as opposed to `readGateRequiredCheckNames`,
 * which derives a name from the pinned workflow for the required-CI path's own, unrelated purpose.
 * This one exists only to name what a `BLOCKED` head is waiting on, and the caller's own "found
 * nothing" outcome — every required check already succeeded, so the block is something else — is
 * only true when the ruleset itself explicitly says so. A missing or malformed
 * `required_status_checks` rule has not said that; it is a failed read, and must land in the caller's
 * could-not-be-listed branch rather than being mistaken for an explicit, empty requirement.
 *
 * `rules/branches/main` aggregates every ruleset that applies to the branch, not one: more than one
 * can carry its own `required_status_checks` rule, and the merge is blocked on the union of what any
 * of them require. Keeping only the first, as `find` would, silently drops a second rule's contexts —
 * and dropping only the rules that failed to parse, keeping the rest, has the same failure shape:
 * the union comes back short of one rule's contexts and reads as complete. The union is trustworthy
 * only when every matching rule parsed, so one unparsed rule fails the whole read.
 */
function readRequiredStatusCheckContexts(repository: string, shell: ShellRunner): string[] {
    const rules = parseJson<BranchRulesetRule[]>(
        shell.capture('gh', ['api', `repos/${repository}/rules/branches/main`]),
        `branch ruleset for ${repository}`
    );
    const requiredStatusCheckRules = rules.filter((rule) => rule.type === 'required_status_checks');
    if (requiredStatusCheckRules.length === 0) {
        fail(`branch ruleset for ${repository} carries no required_status_checks rule with a parameters array`);
    }
    const requiredStatusCheckArrays = requiredStatusCheckRules
        .map((rule) => rule.parameters?.required_status_checks)
        .filter((contexts): contexts is Array<{ context: string }> => contexts !== undefined);
    if (requiredStatusCheckArrays.length !== requiredStatusCheckRules.length) {
        fail(`branch ruleset for ${repository} carries a required_status_checks rule with no parameters array`);
    }
    return [...new Set(requiredStatusCheckArrays.flat().map((check) => check.context))];
}

function readPaginatedRestPages(shell: Pick<ShellRunner, 'capture'>, path: string, label: string): unknown[] {
    const pages = parseJson<unknown>(shell.capture('gh', ['api', '--paginate', '--slurp', path]), label);
    if (!Array.isArray(pages) || pages.length === 0) {
        fail(`${label} is unreadable`);
    }
    return pages;
}

/** Every item of a `{ total_count, <key>: [] }` listing, refused unless the pages add up to the total. */
function readCountedRestItems(
    shell: Pick<ShellRunner, 'capture'>,
    path: string,
    key: string,
    label: string
): Record<string, unknown>[] {
    let total: number | undefined;
    const items: unknown[] = [];
    for (const page of readPaginatedRestPages(shell, path, label)) {
        if (!isRecord(page) || !Number.isSafeInteger(page.total_count) || !Array.isArray(page[key])) {
            fail(`${label} is unreadable`);
        }
        if (total !== undefined && total !== page.total_count) {
            fail(`${label} changed while it was read`);
        }
        total = page.total_count as number;
        items.push(...(page[key] as unknown[]));
    }
    if (items.length !== total) {
        fail(`${label} is incomplete: ${items.length} of ${String(total)} item(s) read`);
    }
    if (!items.every(isRecord)) {
        fail(`${label} is unreadable`);
    }
    return items;
}

function isPositiveInteger(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNullableString(value: unknown): value is string | null {
    return value === null || typeof value === 'string';
}

function readGateProvenance(
    repository: string,
    number: number,
    head: string,
    shell: Pick<ShellRunner, 'capture'>
): GateProvenanceFacts {
    const label = `PR #${number} Gate provenance on ${head}`;
    const commit = `repos/${repository}/commits/${encodeURIComponent(head)}`;
    const commitStatusContexts = readPaginatedRestPages(
        shell,
        `${commit}/statuses?per_page=100`,
        `${label} commit statuses`
    ).flatMap((page) => {
        if (!Array.isArray(page) || !page.every((status) => isRecord(status) && typeof status.context === 'string')) {
            fail(`${label} commit statuses are unreadable`);
        }
        return page.map((status: { context: string }) => status.context);
    });
    const gateCheckRuns = readCountedRestItems(
        shell,
        `${commit}/check-runs?check_name=${REQUIRED_CHECK_NAME}&filter=all&per_page=100`,
        'check_runs',
        `${label} check runs`
    ).map((run) => {
        const app = run.app;
        const suite = run.check_suite;
        if (
            !isPositiveInteger(run.id) ||
            run.name !== REQUIRED_CHECK_NAME ||
            typeof run.status !== 'string' ||
            !isNullableString(run.conclusion) ||
            (app !== null && !isRecord(app)) ||
            (suite !== null && !isRecord(suite))
        ) {
            fail(`${label} check runs are unreadable`);
        }
        const appNodeId = app?.node_id;
        const checkSuiteId = suite?.id;
        return {
            id: run.id,
            status: run.status,
            conclusion: run.conclusion,
            appNodeId: typeof appNodeId === 'string' ? appNodeId : null,
            checkSuiteId: isPositiveInteger(checkSuiteId) ? checkSuiteId : null,
        };
    });
    const listedRuns = readCountedRestItems(
        shell,
        `repos/${repository}/actions/runs?head_sha=${encodeURIComponent(head)}&event=pull_request&per_page=100`,
        'workflow_runs',
        `${label} workflow runs`
    ).map((run) => {
        if (
            !isPositiveInteger(run.id) ||
            typeof run.path !== 'string' ||
            typeof run.head_sha !== 'string' ||
            !isPositiveInteger(run.check_suite_id) ||
            !isPositiveInteger(run.run_attempt)
        ) {
            fail(`${label} workflow runs are unreadable`);
        }
        return {
            id: run.id,
            path: run.path,
            headSha: run.head_sha,
            checkSuiteId: run.check_suite_id,
            runAttempt: run.run_attempt,
        };
    });
    const healthGatesRuns = listedRuns.filter((run) => run.path === HEALTH_GATES_WORKFLOW_PATH && run.headSha === head);
    const workflowRuns = healthGatesRuns.map((run) => ({
        ...run,
        attempts: readWorkflowRunAttempts(repository, run, label, shell),
    }));
    return { commitStatusContexts, gateCheckRuns, workflowRuns };
}

function readWorkflowRunAttempts(
    repository: string,
    run: { id: number; runAttempt: number },
    label: string,
    shell: Pick<ShellRunner, 'capture'>
): GateProvenanceFacts['workflowRuns'][number]['attempts'] {
    return Array.from({ length: run.runAttempt }, (_unused, index) => {
        const attempt = index + 1;
        const path = `repos/${repository}/actions/runs/${run.id}/attempts/${attempt}`;
        const attemptLabel = `${label} run ${run.id} attempt ${attempt}`;
        const summary = parseJson<unknown>(shell.capture('gh', ['api', path]), attemptLabel);
        if (
            !isRecord(summary) ||
            summary.id !== run.id ||
            summary.run_attempt !== attempt ||
            !isNullableString(summary.conclusion)
        ) {
            fail(`${attemptLabel} is unreadable`);
        }
        const jobs = readCountedRestItems(shell, `${path}/jobs?per_page=100`, 'jobs', `${attemptLabel} jobs`).map(
            (job) => {
                if (!isPositiveInteger(job.id) || typeof job.name !== 'string' || !isNullableString(job.conclusion)) {
                    fail(`${attemptLabel} jobs are unreadable`);
                }
                return { id: job.id, name: job.name, conclusion: job.conclusion };
            }
        );
        return { attempt, conclusion: summary.conclusion, jobs };
    });
}

/**
 * How far back deliver looks for older mains a head was measured on. The window only finds
 * candidates for admission: each candidate's verdict, like the exact pair's and every live run, is
 * read by a listing with no time bound, so a run outside the window can withhold an admission but
 * never grant one or let a settled pair be dispatched again. It keeps this listing under GitHub's
 * 1,000-result cap; a listing that reaches the cap is refused as incomplete.
 */
const LEDGER_MEASUREMENT_LISTING_DAYS = 14;
const LEDGER_MEASUREMENT_WORKFLOW_ID = LEDGER_MEASUREMENT_WORKFLOW_PATH.slice('.github/workflows/'.length);

function readRecentLedgerMeasurementRuns(
    repository: string,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementRun[] {
    const since = new Date(Date.now() - LEDGER_MEASUREMENT_LISTING_DAYS * 86_400_000).toISOString().slice(0, 10);
    return readLedgerMeasurementRuns(
        repository,
        `created=${encodeURIComponent(`>=${since}`)}`,
        'recent ledger measurement runs',
        shell
    );
}

function readLedgerMeasurementPairRuns(
    repository: string,
    pair: LedgerMeasurementPair,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementRun[] {
    const branch = ledgerMeasurementBranch(pair);
    return readLedgerMeasurementRuns(
        repository,
        `branch=${encodeURIComponent(branch)}`,
        `ledger measurement runs on ${branch}`,
        shell
    );
}

/**
 * Every live status read in lifecycle order, so a run that advances during the read is met again in
 * a later status rather than skipped; one met twice is kept once, at its later status.
 */
function readLiveLedgerMeasurementRuns(
    repository: string,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementRun[] {
    const runs = new Map<number, LedgerMeasurementRun>();
    for (const status of LEDGER_MEASUREMENT_LIVE_RUN_STATUSES) {
        for (const run of readLedgerMeasurementRuns(
            repository,
            `status=${status}`,
            `${status} ledger measurement runs`,
            shell
        )) {
            runs.set(run.id, run);
        }
    }
    return [...runs.values()];
}

function readLedgerMeasurementRuns(
    repository: string,
    filter: string,
    label: string,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementRun[] {
    return readCountedRestItems(
        shell,
        `repos/${repository}/actions/workflows/${LEDGER_MEASUREMENT_WORKFLOW_ID}/runs?event=workflow_dispatch` +
            `&${filter}&per_page=100`,
        'workflow_runs',
        label
    ).map((run) => {
        if (
            !isPositiveInteger(run.id) ||
            !isPositiveInteger(run.run_number) ||
            !isPositiveInteger(run.run_attempt) ||
            !isPositiveInteger(run.check_suite_id) ||
            typeof run.path !== 'string' ||
            typeof run.event !== 'string' ||
            !isNullableString(run.head_branch) ||
            typeof run.head_sha !== 'string' ||
            typeof run.display_title !== 'string' ||
            typeof run.status !== 'string' ||
            !isNullableString(run.conclusion) ||
            typeof run.html_url !== 'string'
        ) {
            fail(`${label} are unreadable`);
        }
        return {
            id: run.id,
            runNumber: run.run_number,
            runAttempt: run.run_attempt,
            path: run.path,
            event: run.event,
            headBranch: run.head_branch,
            headSha: run.head_sha,
            displayTitle: run.display_title,
            status: run.status,
            conclusion: run.conclusion,
            htmlUrl: run.html_url,
            checkSuiteId: run.check_suite_id,
        };
    });
}

function readLedgerMeasurementJobs(
    repository: string,
    run: Pick<LedgerMeasurementRun, 'id' | 'runAttempt' | 'checkSuiteId'>,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementJobs {
    const label = `ledger measurement run ${run.id} attempt ${run.runAttempt}`;
    const suite = parseJson<unknown>(
        shell.capture('gh', ['api', `repos/${repository}/check-suites/${run.checkSuiteId}`]),
        `${label} check suite`
    );
    const app = isRecord(suite) && isRecord(suite.app) ? suite.app : undefined;
    const jobs = readCountedRestItems(
        shell,
        `repos/${repository}/actions/runs/${run.id}/attempts/${run.runAttempt}/jobs?per_page=100`,
        'jobs',
        `${label} jobs`
    ).map((job) => {
        if (typeof job.name !== 'string' || !isNullableString(job.conclusion)) {
            fail(`${label} jobs are unreadable`);
        }
        return { name: job.name, conclusion: job.conclusion };
    });
    return { appNodeId: typeof app?.node_id === 'string' ? app.node_id : null, jobs };
}

function dispatchLedgerMeasurement(
    repository: string,
    branch: string,
    head: string,
    shell: Pick<ShellRunner, 'capture'>
): { url: string | undefined } {
    const pair = ledgerMeasurementRefPair(`refs/heads/${branch}`);
    if (pair?.head !== head) {
        fail(`ledger measurement branch ${branch} is not the pair branch of head ${head}`);
    }
    const response = shell.capture('gh', [
        'api',
        '--method',
        'POST',
        `repos/${repository}/actions/workflows/${LEDGER_MEASUREMENT_WORKFLOW_ID}/dispatches`,
        '-f',
        `ref=${branch}`,
        '-f',
        `inputs[head]=${head}`,
        '-F',
        'return_run_details=true',
    ]);
    if (response.trim() === '') {
        return { url: undefined };
    }
    const details = parseJson<unknown>(response, 'ledger measurement dispatch');
    const url = isRecord(details) ? details.html_url : undefined;
    const runs = `https://github.com/${repository}/actions/runs/`;
    return { url: typeof url === 'string' && url.startsWith(runs) ? url : undefined };
}

function requireLedgerMeasurementRef(ref: string): void {
    if (ledgerMeasurementRefPair(ref) === undefined) {
        fail(`${ref} is not refs/heads/ledger-measurement/<head>/<main> of full commit ids`);
    }
}

function readLedgerMeasurementHeadRefs(
    repository: string,
    head: string,
    shell: Pick<ShellRunner, 'capture'>
): LedgerMeasurementRef[] {
    if (!FORTY_HEX.test(head)) {
        fail(`ledger measurement head ${head} is not a full commit id`);
    }
    const label = `ledger measurement branches of head ${head}`;
    const listed = parseJson<unknown>(
        shell.capture('gh', [
            'api',
            '--paginate',
            '--slurp',
            `repos/${repository}/git/matching-refs/heads/${LEDGER_MEASUREMENT_BRANCH_PREFIX}${head}/`,
        ]),
        label
    );
    if (!Array.isArray(listed) || !listed.every(Array.isArray)) {
        fail(`${label} are unreadable`);
    }
    return listed.flat().map((entry: unknown) => {
        const object = isRecord(entry) && isRecord(entry.object) ? entry.object : undefined;
        if (!isRecord(entry) || typeof entry.ref !== 'string' || typeof object?.sha !== 'string') {
            fail(`${label} are unreadable`);
        }
        return { ref: entry.ref, sha: object.sha };
    });
}

/**
 * Creates a measurement branch without `force`: GitHub refuses to create a ref that already
 * exists, and deliver never sends the update that would move one.
 */
function createLedgerMeasurementRef(
    repository: string,
    ref: string,
    sha: string,
    shell: Pick<ShellRunner, 'capture'>
): void {
    requireLedgerMeasurementRef(ref);
    if (ledgerMeasurementRefPair(ref)?.main !== sha) {
        fail(`ledger measurement branch ${ref} must be created at the main it names, not ${sha}`);
    }
    shell.capture('gh', [
        'api',
        '--method',
        'POST',
        `repos/${repository}/git/refs`,
        '-f',
        `ref=${ref}`,
        '-f',
        `sha=${sha}`,
    ]);
}

function deleteLedgerMeasurementRef(repository: string, ref: string, shell: Pick<ShellRunner, 'capture'>): void {
    requireLedgerMeasurementRef(ref);
    shell.capture('gh', ['api', '--method', 'DELETE', `repos/${repository}/git/${ref}`]);
}

function originMainContains(sha: string, shell: Pick<ShellRunner, 'capture'>): boolean {
    if (!FORTY_HEX.test(sha)) {
        return false;
    }
    try {
        shell.capture('git', [
            'merge-base',
            '--is-ancestor',
            '--end-of-options',
            sha,
            `refs/remotes/origin/${REQUIRED_BASE_BRANCH}`,
        ]);
        return true;
    } catch {
        return false;
    }
}

export function ledgerMeasurementRefShellPort(
    repository: string,
    shell: Pick<ShellRunner, 'capture'>,
    log: (message: string) => void = (message) => console.log(message)
): LedgerMeasurementRefPort {
    return {
        headRefs: (head) => readLedgerMeasurementHeadRefs(repository, head, shell),
        liveLedgerMeasurementRuns: () => readLiveLedgerMeasurementRuns(repository, shell),
        mainContains: (sha) => originMainContains(sha, shell),
        createRef: (ref, sha) => createLedgerMeasurementRef(repository, ref, sha, shell),
        deleteRef: (ref) => deleteLedgerMeasurementRef(repository, ref, shell),
        dispatch: (branch, head) => dispatchLedgerMeasurement(repository, branch, head, shell),
        log,
    };
}

export function shellPort(
    repository: string,
    shell: ShellRunner = { capture, run },
    options: {
        mergeCapture?: ShellRunner['capture'];
        gitToken?: string;
        helperDir?: string;
        primaryRoot?: string;
        markRemoteMutationAttempt?: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'];
    } = {}
): DeliveryPort {
    const [owner, name] = repository.split('/');
    if (owner === undefined || name === undefined) {
        fail(`invalid GitHub repository: ${repository}`);
    }
    const primaryRoot = options.primaryRoot ?? process.cwd();
    const pullRequestFields = [
        'number',
        'createdAt',
        'state',
        'isDraft',
        'title',
        'body',
        'headRefName',
        'headRefOid',
        'baseRefName',
        'baseRefOid',
        'mergeable',
        'mergeStateStatus',
        'reviewDecision',
        'changedFiles',
        'additions',
        'deletions',
        'mergedBy',
        'mergeCommit',
    ].join(',');
    const readRollupPage = (number: number, headRefOid: string, cursor: string | null): RollupPage =>
        parseRollupPage(
            shell.capture('gh', [
                'api',
                'graphql',
                '-f',
                `query=${ROLLUP_QUERY}`,
                '-f',
                `owner=${owner}`,
                '-f',
                `name=${name}`,
                '-f',
                `oid=${headRefOid}`,
                ...(cursor === null ? [] : ['-f', `cursor=${cursor}`]),
            ]),
            number
        );

    return {
        fetch: () => {
            const fetchArgs = [
                'fetch',
                '--prune',
                '--no-tags',
                options.gitToken === undefined ? 'origin' : GITHUB_HTTPS_REMOTE,
                '+refs/heads/*:refs/remotes/origin/*',
            ];
            if (options.gitToken !== undefined) {
                const helperDir =
                    options.helperDir ?? fail('authenticated git fetch requires a credential helper directory');
                const repository: GitRunner = {
                    capture: (args) => shell.capture('git', args),
                    run: (args) => shell.run('git', args),
                };
                withIsolatedGitTransport(repository, { token: options.gitToken, helperDir }, (transport) => {
                    transport.run(fetchArgs);
                });
            } else {
                shell.run('git', fetchArgs);
            }
        },
        lintLedgerCrossing: (headRefOid) =>
            readLintLedgerCrossing(
                (args) => shell.capture('git', args, { trim: false }),
                `refs/remotes/origin/${REQUIRED_BASE_BRANCH}`,
                headRefOid
            ),
        lintLedgerCrossingSince: (measuredMain, main, headRefOid) =>
            readLintLedgerCrossingSinceMeasuredMain(
                (args) => shell.capture('git', args, { trim: false }),
                measuredMain,
                main,
                headRefOid
            ),
        ledgerMeasurementRuns: () => readRecentLedgerMeasurementRuns(repository, shell),
        ledgerMeasurementPairRuns: (pair) => readLedgerMeasurementPairRuns(repository, pair, shell),
        liveLedgerMeasurementRuns: () => readLiveLedgerMeasurementRuns(repository, shell),
        ledgerMeasurementJobs: (run) => readLedgerMeasurementJobs(repository, run, shell),
        pullRequest: (number) => {
            const snapshot = toPullRequestSnapshot(
                shell.capture('gh', ['pr', 'view', String(number), '--repo', repository, '--json', pullRequestFields]),
                number
            );
            if (snapshot.state !== PR_STATE.MERGED) {
                return snapshot;
            }
            return {
                ...snapshot,
                mergedByActorNodeId: readMergedByActorNodeId(number, { owner, name }, shell),
            };
        },
        gateProvenance: (number, headRefOid) => readGateProvenance(repository, number, headRefOid, shell),
        headCheckRuns: (number, headRefOid) =>
            readHeadCheckRuns(number, (cursor) => readRollupPage(number, headRefOid, cursor)),
        gateRequiredCheckNames: () => readGateRequiredCheckNames(),
        gateRequiredSkipAliases: () => readGateRequiredSkipAliases(),
        requiredStatusCheckContexts: () => readRequiredStatusCheckContexts(repository, shell),
        reviewState: (number, expectedHead) =>
            readPullRequestReviewState(number, expectedHead, repository, (args) => shell.capture('gh', args)),
        reviewBundleDeliveryAuthorization: (number, head) => {
            const bundle = reviewBundlePath(primaryRoot, number, head);
            if (!existsSync(join(bundle, 'risk-plan.json'))) {
                assertLegacyReviewBundle(number, head, bundle);
                return { kind: 'legacy' };
            }
            const dossierPath = join(bundle, 'dossier.json');
            if (!existsSync(dossierPath)) {
                fail(`PR #${number} review bundle carries a risk plan but no dossier at ${dossierPath}`);
            }
            const dossier = parseReviewDossier(parseJson(readFileSync(dossierPath, 'utf8'), 'review dossier'));
            return {
                kind: 'required',
                authorization: deliveryAuthorization(dossier),
                dossierDigest: authorizedEvidenceDigest(dossier),
            };
        },
        dependents: (baseBranch) => {
            const pages = parseJson<
                Array<
                    Array<{
                        number: number;
                        state: string;
                        head: { ref: string; sha: string };
                        base: { ref: string };
                    }>
                >
            >(
                shell.capture('gh', [
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/${repository}/pulls?state=open&base=${encodeURIComponent(baseBranch)}&per_page=100`,
                ]),
                'stacked pull-request query'
            );
            return pages.flat().map((pullRequest) => ({
                number: pullRequest.number,
                state: pullRequest.state.toUpperCase(),
                headRefName: pullRequest.head.ref,
                headRefOid: pullRequest.head.sha,
                baseRefName: pullRequest.base.ref,
            }));
        },
        repositoryDeletesMergedBranches: () =>
            shell.capture('gh', ['api', `repos/${repository}`, '--jq', '.delete_branch_on_merge']) === 'true',
        mergeCommitMessage: (oid) => {
            if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
                fail(`merge commit ${oid} is not a commit object id`);
            }
            const message = parseJson<unknown>(
                shell.capture('gh', ['api', `repos/${repository}/commits/${oid}`, '--jq', '.commit.message | tojson']),
                `merge commit ${oid} message`
            );
            if (typeof message !== 'string') {
                fail(`merge commit ${oid} message is unreadable`);
            }
            return message;
        },
        merge: (number, expectedHead, hasDependents, expectedTitle, expectedMessage) => {
            const policy = repositoryMergePolicy(repository, shell);
            if (hasDependents && policy.deletesMergedBranches) {
                fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
            }
            const mergeCapture = options.mergeCapture ?? fail('author-authenticated merge runner is required');
            options.markRemoteMutationAttempt?.();
            const mergeArgs = [
                'api',
                '--method',
                'PUT',
                `repos/${repository}/pulls/${number}/merge`,
                '-f',
                `sha=${expectedHead}`,
                '-f',
                `merge_method=${policy.method}`,
                ...(expectedTitle === undefined ? [] : ['-f', `commit_title=${expectedTitle}`]),
                ...(expectedMessage === undefined ? [] : ['-f', `commit_message=${expectedMessage}`]),
            ];
            let response: string;
            try {
                response = mergeCapture('gh', mergeArgs);
            } catch (error) {
                const rejection = classifyGithubMergeRejection(number, error);
                if (rejection !== undefined) {
                    throw rejection;
                }
                throw error;
            }
            const result = parseJson<{ merged: boolean; message: string }>(response, 'merge request');
            if (!result.merged) {
                throw new DeliveryMergeRejectedError(
                    `PR #${number} was not merged: ${result.message}`,
                    'definitive-no-merge'
                );
            }
        },
        retarget: (number, baseBranch) => {
            options.markRemoteMutationAttempt?.();
            shell.run('gh', [
                'api',
                '--method',
                'PATCH',
                `repos/${repository}/pulls/${number}`,
                '-f',
                `base=${baseBranch}`,
                '--silent',
            ]);
        },
        // REST issue comments are returned in ascending comment-ID order. Pagination, flattening,
        // and filtering preserve that immutable order; receipt authority must never sort by time.
        deliveryReceipts: (number) => {
            const pages = parseJson<unknown>(
                shell.capture('gh', [
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/${repository}/issues/${number}/comments?per_page=100`,
                ]),
                `delivery receipts for PR #${number}`
            );
            if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
                fail(`cannot inspect delivery receipts for PR #${number}`);
            }
            const comments = pages.flat().map(toDeliveryReceiptComment);
            if (new Set(comments.map((comment) => comment.id)).size !== comments.length) {
                fail(`duplicate comment identity on PR #${number}`);
            }
            return comments;
        },
        deliveryReceiptProof: (number) => readDeliveryReceiptProofFromGithub(number, { owner, name }, shell),
        addDeliveryReceipt: (number, body) => {
            options.markRemoteMutationAttempt?.();
            return toDeliveryReceiptComment(
                parseJson<unknown>(
                    shell.capture('gh', [
                        'api',
                        '--method',
                        'POST',
                        `repos/${repository}/issues/${number}/comments`,
                        '-f',
                        `body=${body}`,
                    ]),
                    `delivery receipt for PR #${number}`
                )
            );
        },
        readDeliveryReceiptAuthority: (number) => readDeliveryReceiptAuthority(primaryRoot, number),
        writeDeliveryReceiptAuthority: (number, authority, expectedCurrent) =>
            writeDeliveryReceiptAuthority(primaryRoot, number, authority, expectedCurrent),
        clearDeliveryReceiptAuthority: (number, expectedCurrent) =>
            clearDeliveryReceiptAuthority(primaryRoot, number, expectedCurrent),
        log: (message) => console.log(message),
    };
}

const DELIVER_USAGE = [
    'Usage:',
    '  pnpm deliver <pr-number>',
    '  pnpm deliver --recover-lock <pr-number> --owner <owner-oid>',
].join('\n');

export type DeliverCliArgs = { number?: number; recoverLockArgs?: string[]; help: boolean };

export function parseCliArgs(args: string[]): DeliverCliArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    if (args[0] === '--recover-lock') {
        return { help: false, recoverLockArgs: args.slice(1) };
    }
    const number = Number(args[0]);
    if (!Number.isSafeInteger(number) || number <= 0) {
        fail('usage: pnpm deliver <pr-number>');
    }
    if (args.length !== 1) {
        fail(`unknown option: ${args[1] ?? ''}`);
    }
    return { number, help: false };
}

export type DeliveryAuthentication = {
    minted: { token: string; login: string; actorNodeId: string; permissions: Record<string, string> };
    session: { configDir: string; env: NodeJS.ProcessEnv; dispose: () => void };
};

type DeliveryReceiptAuthority = StoredDeliveryReceiptAuthority;

function deliveryReceiptAuthorityRef(number: number): string {
    if (!Number.isSafeInteger(number) || number <= 0) {
        fail('delivery receipt authority requires a positive pull-request number');
    }
    return `refs/sourdaw/delivery-receipt/pr-${number}`;
}

function deliveryLockGit(primaryRoot: string, args: string[], input?: string) {
    return spawnSync('git', args, {
        cwd: primaryRoot,
        env: trustedDeliveryGitEnv(),
        encoding: 'utf8',
        shell: false,
        ...(input === undefined ? {} : { input }),
    });
}

function deliveryObjectId(value: string, invalidMessage: string): string {
    const oid = value.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
        fail(invalidMessage);
    }
    return oid;
}

function isPersistedPreparedPostMergeValidation(value: unknown): value is PersistedPreparedPostMergeValidation {
    const allowedKeys = new Set(['headRefOid', 'headRefName', 'baseRefName', 'title', 'bodySha256', 'trackerTarget']);
    const keys = typeof value === 'object' && value !== null ? Object.keys(value) : [];
    return (
        typeof value === 'object' &&
        value !== null &&
        (keys.length === 5 || keys.length === 6) &&
        keys.every((key) => allowedKeys.has(key)) &&
        'headRefOid' in value &&
        typeof value.headRefOid === 'string' &&
        value.headRefOid !== '' &&
        'headRefName' in value &&
        typeof value.headRefName === 'string' &&
        value.headRefName !== '' &&
        'baseRefName' in value &&
        typeof value.baseRefName === 'string' &&
        value.baseRefName !== '' &&
        'bodySha256' in value &&
        typeof value.bodySha256 === 'string' &&
        /^[0-9a-f]{64}$/u.test(value.bodySha256) &&
        (!('title' in value) || (typeof value.title === 'string' && value.title !== '')) &&
        'trackerTarget' in value &&
        (value.trackerTarget === null ||
            (typeof value.trackerTarget === 'number' &&
                Number.isSafeInteger(value.trackerTarget) &&
                value.trackerTarget > 0))
    );
}

function skipJsonWhitespace(source: string, index: number): number {
    while (index < source.length && /\s/u.test(source[index] ?? '')) {
        index += 1;
    }
    return index;
}

function readJsonStringToken(source: string, start: number): { value: string; end: number } {
    if (source[start] !== '"') {
        throw new Error('expected JSON string');
    }
    let index = start + 1;
    while (index < source.length) {
        const character = source[index];
        if (character === '"') {
            const end = index + 1;
            return { value: JSON.parse(source.slice(start, end)) as string, end };
        }
        if (character === '\\') {
            index += 2;
            continue;
        }
        if (character === undefined || character < ' ') {
            throw new Error('invalid JSON string');
        }
        index += 1;
    }
    throw new Error('unterminated JSON string');
}

function readJsonNumberEnd(source: string, start: number): number {
    let index = start;
    if (source[index] === '-') {
        index += 1;
    }
    const firstDigit = source[index];
    if (firstDigit === '0') {
        index += 1;
    } else {
        if (firstDigit === undefined || firstDigit < '1' || firstDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    if (source[index] === '.') {
        index += 1;
        const fractionDigit = source[index];
        if (fractionDigit === undefined || fractionDigit < '0' || fractionDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    const exponent = source[index];
    if (exponent === 'e' || exponent === 'E') {
        index += 1;
        const sign = source[index];
        if (sign === '+' || sign === '-') {
            index += 1;
        }
        const exponentDigit = source[index];
        if (exponentDigit === undefined || exponentDigit < '0' || exponentDigit > '9') {
            throw new Error('invalid JSON number');
        }
        index += 1;
        while (index < source.length) {
            const digit = source[index];
            if (digit === undefined || digit < '0' || digit > '9') {
                break;
            }
            index += 1;
        }
    }
    return index;
}

function readJsonLiteralEnd(source: string, start: number, literal: 'true' | 'false' | 'null'): number {
    if (!source.startsWith(literal, start)) {
        throw new Error(`invalid JSON literal ${literal}`);
    }
    return start + literal.length;
}

function scanJsonValueForDuplicateMembers(source: string, start: number): number {
    const index = skipJsonWhitespace(source, start);
    const character = source[index];
    if (character === '{') {
        return scanJsonObjectForDuplicateMembers(source, index);
    }
    if (character === '[') {
        return scanJsonArrayForDuplicateMembers(source, index);
    }
    if (character === '"') {
        return readJsonStringToken(source, index).end;
    }
    if (character === 't') {
        return readJsonLiteralEnd(source, index, 'true');
    }
    if (character === 'f') {
        return readJsonLiteralEnd(source, index, 'false');
    }
    if (character === 'n') {
        return readJsonLiteralEnd(source, index, 'null');
    }
    return readJsonNumberEnd(source, index);
}

function scanJsonObjectForDuplicateMembers(source: string, start: number): number {
    let index = skipJsonWhitespace(source, start + 1);
    const keys = new Set<string>();
    if (source[index] === '}') {
        return index + 1;
    }
    while (true) {
        const key = readJsonStringToken(source, index);
        if (keys.has(key.value)) {
            throw new Error(`duplicate key ${key.value}`);
        }
        keys.add(key.value);
        index = skipJsonWhitespace(source, key.end);
        if (source[index] !== ':') {
            throw new Error('expected object colon');
        }
        index = scanJsonValueForDuplicateMembers(source, index + 1);
        index = skipJsonWhitespace(source, index);
        if (source[index] === '}') {
            return index + 1;
        }
        if (source[index] !== ',') {
            throw new Error('expected object comma');
        }
        index = skipJsonWhitespace(source, index + 1);
    }
}

function scanJsonArrayForDuplicateMembers(source: string, start: number): number {
    let index = skipJsonWhitespace(source, start + 1);
    if (source[index] === ']') {
        return index + 1;
    }
    while (true) {
        index = scanJsonValueForDuplicateMembers(source, index);
        index = skipJsonWhitespace(source, index);
        if (source[index] === ']') {
            return index + 1;
        }
        if (source[index] !== ',') {
            throw new Error('expected array comma');
        }
        index = skipJsonWhitespace(source, index + 1);
    }
}

function parseJsonWithoutDuplicateMembers<Value>(source: string): Value {
    const end = scanJsonValueForDuplicateMembers(source, 0);
    if (skipJsonWhitespace(source, end) !== source.length) {
        throw new Error('unexpected trailing JSON content');
    }
    return JSON.parse(source) as Value;
}

function parseDeliveryReceiptAuthority(contents: string, number: number): DeliveryReceiptAuthority {
    let value: unknown;
    try {
        value = parseJsonWithoutDuplicateMembers<unknown>(contents);
    } catch {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (typeof value !== 'object' || value === null) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const authority = value as Record<string, unknown>;
    if (
        Object.keys(authority).length === 2 &&
        authority.version === 1 &&
        typeof authority.receiptId === 'string' &&
        authority.receiptId !== ''
    ) {
        return { version: 1, receiptId: authority.receiptId };
    }
    const keys = Object.keys(authority);
    if (
        !keys.includes('version') ||
        authority.version !== 2 ||
        !keys.includes('phase') ||
        (authority.phase !== 'released' &&
            authority.phase !== 'prepared' &&
            authority.phase !== 'merge-authorized' &&
            authority.phase !== 'terminal') ||
        !keys.includes('receiptId') ||
        typeof authority.receiptId !== 'string' ||
        authority.receiptId === '' ||
        keys.some((key) => !['version', 'phase', 'receiptId', 'receiptBody', 'postMergeValidation'].includes(key))
    ) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (
        authority.receiptBody !== undefined &&
        (typeof authority.receiptBody !== 'string' || authority.receiptBody === '')
    ) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.phase === 'released' && authority.postMergeValidation !== undefined) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (
        authority.postMergeValidation !== undefined &&
        !isPersistedPreparedPostMergeValidation(authority.postMergeValidation)
    ) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const receiptBody = typeof authority.receiptBody === 'string' ? authority.receiptBody : undefined;
    const postMergeValidation =
        authority.phase !== 'released' && isPersistedPreparedPostMergeValidation(authority.postMergeValidation)
            ? authority.postMergeValidation
            : undefined;
    return {
        version: 2,
        phase: authority.phase,
        receiptId: authority.receiptId,
        ...(receiptBody === undefined ? {} : { receiptBody }),
        ...(postMergeValidation === undefined ? {} : { postMergeValidation }),
    };
}

function writeDeliveryReceiptAuthorityBlob(
    primaryRoot: string,
    authority: DeliveryReceiptAuthority,
    number: number
): string {
    const result = deliveryLockGit(primaryRoot, ['hash-object', '-w', '--stdin'], JSON.stringify(authority));
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    return deliveryObjectId(result.stdout, `PR #${number} delivery receipt authority object identity is malformed`);
}

function readOptionalDeliveryRefOid(
    primaryRoot: string,
    ref: string,
    number: number,
    label: string
): string | undefined {
    const refPath = deliveryLockGit(primaryRoot, ['rev-parse', '--git-path', ref]);
    if (refPath.error !== undefined) {
        throw refPath.error;
    }
    if (refPath.status !== 0) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const exactRefPath = resolve(primaryRoot, refPath.stdout.trim());
    let exactPathKind: 'missing' | 'directory' | 'regular' = 'missing';
    let refStats: ReturnType<typeof lstatSync> | undefined;
    try {
        refStats = lstatSync(exactRefPath);
    } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
            throw error;
        }
        exactPathKind = 'missing';
    }
    if (refStats !== undefined) {
        if (refStats.isDirectory()) {
            exactPathKind = 'directory';
        } else if (refStats.isFile()) {
            exactPathKind = 'regular';
        } else {
            fail(`PR #${number} ${label} cannot be verified`);
        }
    }
    const result = deliveryLockGit(primaryRoot, [
        'for-each-ref',
        '--format=%(refname)%00%(objectname)%00%(symref)',
        '--',
        ref,
    ]);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const entries = result.stdout
        .split('\n')
        .filter((entry) => entry.length > 0)
        .map((entry) => entry.split('\u0000'));
    if (entries.length > 1) {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    const entry = entries[0];
    if (entry !== undefined) {
        if (exactPathKind === 'directory') {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        const [resolvedRef = '', oid = '', symref = ''] = entry;
        if (resolvedRef !== ref) {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        if (symref !== '') {
            fail(`PR #${number} ${label} cannot be verified`);
        }
        return deliveryObjectId(oid, `PR #${number} ${label} object identity is malformed`);
    }
    if (exactPathKind !== 'missing' && exactPathKind !== 'directory') {
        fail(`PR #${number} ${label} cannot be verified`);
    }
    return undefined;
}

function readDeliveryReceiptAuthorityBlob(primaryRoot: string, oid: string, number: number): DeliveryReceiptAuthority {
    const type = deliveryLockGit(primaryRoot, ['cat-file', '-t', oid]);
    if (type.error !== undefined) {
        throw type.error;
    }
    if (type.status !== 0 || type.stdout.trim() !== 'blob') {
        fail(`PR #${number} delivery receipt authority cannot be verified`);
    }
    const result = deliveryLockGit(primaryRoot, ['cat-file', 'blob', oid]);
    if (result.error !== undefined) {
        throw result.error;
    }
    if (result.status !== 0) {
        fail(`PR #${number} delivery receipt authority cannot be verified`);
    }
    return parseDeliveryReceiptAuthority(result.stdout, number);
}

function updateDeliveryLockRef(primaryRoot: string, args: string[]): boolean {
    const result = deliveryLockGit(primaryRoot, ['update-ref', ...args]);
    if (result.error !== undefined) {
        throw result.error;
    }
    return result.status === 0;
}

function toPersistedDeliveryReceiptAuthority(authority: DeliveryReceiptAuthority): PersistedDeliveryReceiptAuthority {
    if (authority.version === 1) {
        return { phase: 'legacy', receiptId: authority.receiptId };
    }
    return {
        phase: authority.phase,
        receiptId: authority.receiptId,
        ...(authority.receiptBody === undefined ? {} : { receiptBody: authority.receiptBody }),
        ...(authority.phase === 'released' || authority.postMergeValidation === undefined
            ? {}
            : { postMergeValidation: authority.postMergeValidation }),
    };
}

function readDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number
): PersistedDeliveryReceiptAuthority | undefined {
    return readDeliveryReceiptAuthorityEntry(primaryRoot, number)?.authority;
}

function readDeliveryReceiptAuthorityEntry(
    primaryRoot: string,
    number: number
): { oid: string; authority: PersistedDeliveryReceiptAuthority } | undefined {
    const oid = readOptionalDeliveryRefOid(
        primaryRoot,
        deliveryReceiptAuthorityRef(number),
        number,
        'delivery receipt authority'
    );
    if (oid === undefined) {
        return undefined;
    }
    return {
        oid,
        authority: toPersistedDeliveryReceiptAuthority(readDeliveryReceiptAuthorityBlob(primaryRoot, oid, number)),
    };
}

function writeDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number,
    authority: PersistedDeliveryReceiptAuthority,
    expectedCurrent?: DeliveryReceiptAuthorityExpectation
): void {
    if (!isCurrentPersistedDeliveryReceiptAuthority(authority)) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.receiptId === '') {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    if (authority.receiptBody !== undefined && authority.receiptBody === '') {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const stored: StoredCurrentDeliveryReceiptAuthority = {
        version: 2,
        phase: authority.phase,
        receiptId: authority.receiptId,
        ...(authority.receiptBody === undefined ? {} : { receiptBody: authority.receiptBody }),
        ...(authority.phase === 'released' || authority.postMergeValidation === undefined
            ? {}
            : { postMergeValidation: authority.postMergeValidation }),
    };
    const current = readDeliveryReceiptAuthorityEntry(primaryRoot, number);
    if (
        expectedCurrent !== undefined &&
        !matchesDeliveryReceiptAuthorityExpectation(current?.authority, expectedCurrent)
    ) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    if (samePersistedDeliveryReceiptAuthority(current?.authority, authority)) {
        return;
    }
    const oid = writeDeliveryReceiptAuthorityBlob(primaryRoot, stored, number);
    const expectedOldOid = current?.oid ?? '0'.repeat(oid.length);
    if (!updateDeliveryLockRef(primaryRoot, ['--no-deref', deliveryReceiptAuthorityRef(number), oid, expectedOldOid])) {
        fail(`PR #${number} delivery receipt authority could not be stored`);
    }
    const verified = readDeliveryReceiptAuthority(primaryRoot, number);
    if (!samePersistedDeliveryReceiptAuthority(verified, authority)) {
        fail(`PR #${number} delivery receipt authority could not be verified`);
    }
}

function clearDeliveryReceiptAuthority(
    primaryRoot: string,
    number: number,
    expectedCurrent?: DeliveryReceiptAuthorityExpectation
): void {
    const ref = deliveryReceiptAuthorityRef(number);
    const current = readDeliveryReceiptAuthorityEntry(primaryRoot, number);
    if (
        expectedCurrent !== undefined &&
        !matchesDeliveryReceiptAuthorityExpectation(current?.authority, expectedCurrent)
    ) {
        fail(`PR #${number} delivery receipt authority could not be cleared`);
    }
    if (current === undefined) {
        return;
    }
    if (!updateDeliveryLockRef(primaryRoot, ['--no-deref', '-d', ref, current.oid])) {
        fail(`PR #${number} delivery receipt authority could not be cleared`);
    }
    if (readDeliveryReceiptAuthority(primaryRoot, number) !== undefined) {
        fail(`PR #${number} delivery receipt authority could not be verified`);
    }
}

export type DeliverySerialization = PullRequestMutationSerialization;
export { withPullRequestMutationLock as withPullRequestDeliveryLock };

export type DeliveryCoordinatorDependencies = {
    cleanupAfterDelivery?: (primaryRoot: string, head: string) => Promise<void>;
    reportCleanupFailure?: (message: string) => void;
    refreshCommitGraph?: (primaryRoot: string) => void;
    primaryRoot: () => string;
    serializeDelivery: DeliverySerialization;
    authenticateAuthor: (primaryRoot: string, permissions: MintPermissions) => Promise<DeliveryAuthentication>;
    authenticateTracker: (primaryRoot: string) => Promise<DeliveryAuthentication>;
    repositoryName: (session: DeliveryAuthentication['session'], primaryRoot: string) => string;
    deliveryPort: (
        repository: string,
        authentication: DeliveryAuthentication,
        primaryRoot: string,
        markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt']
    ) => DeliveryPort;
    /**
     * The measurement-branch port over one authentication. Absent, a crossing that needs a fresh
     * measurement is refused without one being dispatched, and no branch is swept after a merge.
     */
    ledgerMeasurementRefPort?: (
        repository: string,
        authentication: DeliveryAuthentication,
        primaryRoot: string
    ) => LedgerMeasurementRefPort;
    trackerPort: (session: DeliveryAuthentication['session']) => ReconcileTrackerIssuePort;
    completeIssue: (issueNumber: number, actorNodeId: string, port: ReconcileTrackerIssuePort) => void;
    deliver: (
        number: number,
        port: DeliveryPort,
        tracker: TrackerCompletionPort,
        markRemoteMutationKnownAbsent?: () => void
    ) => void;
};

function defaultDeliveryCoordinatorDependencies(cwd: string): DeliveryCoordinatorDependencies {
    return {
        primaryRoot: () => resolvePrimaryRoot(),
        cleanupAfterDelivery: async (primaryRoot, head) => {
            await runCleanup(primaryRoot, head);
        },
        reportCleanupFailure: (message) => console.error(message),
        refreshCommitGraph,
        serializeDelivery: withPullRequestMutationLock,
        authenticateAuthor: (primaryRoot, permissions) =>
            authenticateRole({ primaryRoot, role: 'author', permissions }),
        authenticateTracker: (primaryRoot) => authenticateTrackerAuthor({ primaryRoot }),
        repositoryName: (session, primaryRoot) =>
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: session.env,
                cwd: primaryRoot,
            }),
        deliveryPort: (repository, authentication, primaryRoot, markRemoteMutationAttempt) => {
            const shell: ShellRunner = {
                capture: (command, args, options) =>
                    spawnCapture(command, args, {
                        env:
                            command === 'git'
                                ? trustedDeliveryGitEnv(authentication.session.env)
                                : authentication.session.env,
                        cwd: primaryRoot,
                        ...(options?.trim === false ? { trim: false } : {}),
                    }),
                run: (command, args) =>
                    spawnRun(command, args, {
                        env:
                            command === 'git'
                                ? trustedDeliveryGitEnv(authentication.session.env)
                                : authentication.session.env,
                        cwd: primaryRoot,
                    }),
            };
            return shellPort(repository, shell, {
                mergeCapture: (command, args) =>
                    spawnCapture(command, args, { env: authentication.session.env, cwd: primaryRoot }),
                gitToken: authentication.minted.token,
                helperDir: authentication.session.configDir,
                primaryRoot,
                markRemoteMutationAttempt,
            });
        },
        ledgerMeasurementRefPort: (repository, authentication, primaryRoot) => {
            const ghEnv = authentication.session.env;
            const gitEnv = trustedDeliveryGitEnv(ghEnv);
            return ledgerMeasurementRefShellPort(repository, {
                capture: (command, args) =>
                    spawnCapture(command, args, { env: command === 'git' ? gitEnv : ghEnv, cwd: primaryRoot }),
            });
        },
        trackerPort: (session) => trackerIssueShellPort(session, cwd),
        completeIssue: completeTrackerIssue,
        deliver: deliverPullRequest,
    };
}

function markTrackerMutationAttempts(
    port: ReconcileTrackerIssuePort,
    markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt']
): ReconcileTrackerIssuePort {
    return {
        ...port,
        update: (number, input) => {
            markRemoteMutationAttempt();
            return port.update(number, input);
        },
        comment: (number, body) => {
            markRemoteMutationAttempt();
            return port.comment(number, body);
        },
    };
}

/**
 * Dispatches the measurement deliver asked for under a token of its own, the only author token that
 * carries actions write, and refuses the delivery with where that measurement now stands.
 */
async function dispatchRequiredLedgerMeasurement(
    required: LedgerMeasurementDispatchRequired,
    repository: string,
    primaryRoot: string,
    dependencies: DeliveryCoordinatorDependencies
): Promise<never> {
    const refPort = dependencies.ledgerMeasurementRefPort;
    if (refPort === undefined) {
        throw required;
    }
    const dispatchAuth = await dependencies.authenticateAuthor(primaryRoot, DELIVER_LEDGER_DISPATCH_MINT_PERMISSIONS);
    try {
        if (!isAuthorBotNodeId(dispatchAuth.minted.actorNodeId)) {
            fail(`minted actor ${dispatchAuth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
        }
        const { url } = dispatchLedgerMeasurementOnPairBranch(
            required.pair,
            refPort(repository, dispatchAuth, primaryRoot)
        );
        fail(
            lintLedgerCrossingRefusal(required.number, required.crossing, {
                kind: 'dispatched',
                url,
                ...required.pair,
            }) ?? required.message
        );
    } finally {
        dispatchAuth.session.dispose();
    }
}

/** Best-effort like lane cleanup: a failed sweep leaves branches `branch:prune` removes later. */
function sweepLedgerMeasurementRefsAfterDelivery(
    head: string,
    repository: string,
    authentication: DeliveryAuthentication,
    primaryRoot: string,
    dependencies: DeliveryCoordinatorDependencies
): void {
    const refPort = dependencies.ledgerMeasurementRefPort;
    if (refPort === undefined) {
        return;
    }
    try {
        sweepDeliveredLedgerMeasurementRefs(head, refPort(repository, authentication, primaryRoot));
    } catch (error) {
        const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
        dependencies.reportCleanupFailure?.(
            `Delivery completed; the ledger measurement branch sweep failed: ${firstLine}`
        );
    }
}

export async function coordinateDelivery(
    number: number,
    dependencies: DeliveryCoordinatorDependencies = defaultDeliveryCoordinatorDependencies(process.cwd())
): Promise<void> {
    const primaryRoot = dependencies.primaryRoot();
    const deliveredHead = await dependencies.serializeDelivery(
        primaryRoot,
        number,
        async ({ markRemoteMutationAttempt, markRemoteMutationKnownAbsent }) => {
            let authorAuth = await dependencies.authenticateAuthor(primaryRoot, AUTHOR_MINT_PERMISSIONS);
            let trackerAuth: DeliveryAuthentication | undefined;
            try {
                const repository = dependencies.repositoryName(authorAuth.session, primaryRoot);
                assertRequiredRepository(repository);
                // The snapshot read itself needs a session token, so delivery authenticates
                // ordinarily first and classifies the pull request's committed merge diff
                // afterwards: GitHub refuses a merge whose diff changes workflows unless the
                // merging token carries workflows write. The derivation is fixed here, never
                // caller input, and runs before any remote mutation.
                const classificationPort = dependencies.deliveryPort(
                    repository,
                    authorAuth,
                    primaryRoot,
                    markRemoteMutationAttempt
                );
                classificationPort.fetch();
                const mergeSnapshot = classificationPort.pullRequest(number);
                if (authorWorkflowWriteRequired(primaryRoot, mergeSnapshot.baseRefOid, mergeSnapshot.headRefOid)) {
                    const ordinary = authorAuth;
                    authorAuth = await dependencies.authenticateAuthor(
                        primaryRoot,
                        DELIVER_AUTHOR_WORKFLOW_MINT_PERMISSIONS
                    );
                    ordinary.session.dispose();
                }
                if (!isAuthorBotNodeId(authorAuth.minted.actorNodeId)) {
                    fail(`minted actor ${authorAuth.minted.actorNodeId} is not ${AUTHOR_BOT_NODE_ID}`);
                }
                const authenticatedTracker = await dependencies.authenticateTracker(primaryRoot);
                trackerAuth = authenticatedTracker;
                const trackerPort = markTrackerMutationAttempts(
                    dependencies.trackerPort(authenticatedTracker.session),
                    markRemoteMutationAttempt
                );
                try {
                    dependencies.deliver(
                        number,
                        dependencies.deliveryPort(repository, authorAuth, primaryRoot, markRemoteMutationAttempt),
                        {
                            complete: (issueNumber) =>
                                dependencies.completeIssue(
                                    issueNumber,
                                    authenticatedTracker.minted.actorNodeId,
                                    trackerPort
                                ),
                        },
                        markRemoteMutationKnownAbsent
                    );
                } catch (error) {
                    if (!(error instanceof LedgerMeasurementDispatchRequired)) {
                        throw error;
                    }
                    return await dispatchRequiredLedgerMeasurement(error, repository, primaryRoot, dependencies);
                }
                sweepLedgerMeasurementRefsAfterDelivery(
                    mergeSnapshot.headRefOid,
                    repository,
                    authorAuth,
                    primaryRoot,
                    dependencies
                );
                return mergeSnapshot.headRefOid;
            } finally {
                trackerAuth?.session.dispose();
                authorAuth.session.dispose();
            }
        }
    );
    // Cleanup is local follow-up work. A retained lane must never turn a completed merge into failure.
    if (dependencies.cleanupAfterDelivery !== undefined) {
        try {
            await dependencies.cleanupAfterDelivery(primaryRoot, deliveredHead);
        } catch {
            dependencies.reportCleanupFailure?.(
                'Delivery completed; lane cleanup is pending. Inspect pnpm lane:cleanup --status and worker-error.log.'
            );
        }
    }
    // Best-effort like cleanup: a busy commit-graph lock or an I/O error must not fail a completed merge.
    if (dependencies.refreshCommitGraph !== undefined) {
        try {
            dependencies.refreshCommitGraph(primaryRoot);
        } catch (error) {
            const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';
            dependencies.reportCleanupFailure?.(`Delivery completed; the commit-graph refresh failed: ${firstLine}`);
        }
    }
}

export type DeliverCliTrustedDependencies = {
    trustedLauncher?: DeliveryLockRecoveryTrustedLauncher;
    recovery?: DeliveryLockRecoveryDependencies;
};

export type DeliverCliDependencies = DeliveryCoordinatorDependencies | DeliverCliTrustedDependencies;

function isDeliveryCoordinatorDependencies(
    dependencies: DeliverCliDependencies | undefined
): dependencies is DeliveryCoordinatorDependencies {
    return dependencies !== undefined && 'primaryRoot' in dependencies;
}

function recoveryDependencies(
    dependencies: DeliverCliDependencies | undefined
): DeliveryLockRecoveryDependencies | undefined {
    if (dependencies === undefined || isDeliveryCoordinatorDependencies(dependencies)) {
        return undefined;
    }
    return dependencies.recovery ?? { trustedLauncher: dependencies.trustedLauncher };
}

export async function runDeliverCli(args: string[], dependencies?: DeliverCliDependencies): Promise<number> {
    const parsed = parseCliArgs(args);
    if (parsed.help) {
        console.log(DELIVER_USAGE);
        return 0;
    }
    if (parsed.recoverLockArgs !== undefined) {
        return runRecoverDeliveryLockCli(parsed.recoverLockArgs, recoveryDependencies(dependencies));
    }
    if (parsed.number === undefined) {
        fail('usage: pnpm deliver <pr-number>');
    }
    await coordinateDelivery(parsed.number, isDeliveryCoordinatorDependencies(dependencies) ? dependencies : undefined);
    return 0;
}
