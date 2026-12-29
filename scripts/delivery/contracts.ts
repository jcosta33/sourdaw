import { type LedgerMeasurementReadPort, type LedgerMeasurementRefPort } from '../deliverLedgerMeasurement.ts';
import type { readLiveDeliveryTarget } from '../deliveryRemoteInspection.ts';
import { type MintPermissions } from '../githubAppIdentity.ts';
import { type LintLedgerCrossing } from '../lintLedgerCrossing.ts';
import {
    type PullRequestMutationSerialization,
    type PullRequestRemoteMutationBoundary,
} from '../pullRequestMutationLock.ts';
import { type ReviewState } from '../pullRequestReviewState.ts';
import {
    type DeliveryLockRecoveryDependencies,
    type DeliveryLockRecoveryTrustedLauncher,
} from '../recoverDeliveryLock.ts';
import { type ReconcileTrackerIssuePort } from '../trackerIssueReconciliation.ts';
import type { RecordedDeliveryAuthorization } from '../reviewDossierViews.ts';

export type DeliveryPair = ReturnType<typeof readLiveDeliveryTarget>;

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

export type DeliveryPort = CheckEvidencePort &
    LedgerMeasurementReadPort & {
        fetch: () => void;
        /** Read the lint ledger crossing from the immutable pair's objects. */
        lintLedgerCrossing: (pair: DeliveryPair) => LintLedgerCrossing;
        liveDeliveryTarget: (number: number) => DeliveryPair;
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
            pair: DeliveryPair,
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

export function classifyGithubMergeRejection(number: number, error: unknown): DeliveryMergeRejectedError | undefined {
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

export type CurrentPersistedPreparedDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'prepared';
    postMergeValidation?: PersistedPreparedPostMergeValidation;
};

export type CurrentPersistedReleasedDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'released';
};

export type CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = CurrentPersistedDeliveryReceiptAuthorityBase & {
    phase: 'merge-authorized' | 'terminal';
    postMergeValidation?: PersistedPreparedPostMergeValidation;
};

export type CurrentPersistedDeliveryReceiptAuthority =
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

export type StoredCurrentDeliveryReceiptAuthority =
    | ({ version: 2 } & CurrentPersistedReleasedDeliveryReceiptAuthority)
    | ({ version: 2 } & CurrentPersistedPreparedDeliveryReceiptAuthority)
    | ({ version: 2 } & CurrentPersistedMergeRecoveredDeliveryReceiptAuthority);

export type StoredDeliveryReceiptAuthority =
    | StoredLegacyDeliveryReceiptAuthority
    | StoredCurrentDeliveryReceiptAuthority;

export type DeliveryAuthentication = {
    minted: { token: string; login: string; actorNodeId: string; permissions: Record<string, string> };
    session: { configDir: string; env: NodeJS.ProcessEnv; dispose: () => void };
};

export type DeliverySerialization = PullRequestMutationSerialization;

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

export type DeliverCliTrustedDependencies = {
    trustedLauncher?: DeliveryLockRecoveryTrustedLauncher;
    recovery?: DeliveryLockRecoveryDependencies;
};

export type DeliverCliDependencies = DeliveryCoordinatorDependencies | DeliverCliTrustedDependencies;
