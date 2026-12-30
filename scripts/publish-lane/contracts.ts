import type { GhSession, PublishingAuthorAuthorization } from '../githubAppIdentity.ts';
import type { AdoptedPullRequest, LaneAdoption, LaneAdoptionIntent } from '../prContract.ts';
import type { BranchPullRequestReadiness, MarkedPullRequestReady } from '../pullRequestReadiness.ts';
import type { ReviewChangedPath } from '../reviewDiffSummary.ts';

export type PublishWorktree = {
    path: string;
    branch?: string;
    locked: boolean;
    lockReason?: string;
};

export type ExistingPullRequest = {
    number: number;
    title: unknown;
    body: unknown;
    baseRefName?: string;
    headRefOid?: string;
};

export type StackPublicationContext = {
    branch: string;
    head: string;
    parentNumber: number;
    parentState: string;
    parentHead: string;
};

export type TrustedPublishRuntime = {
    primaryRoot: string;
    commonDir: string;
    gitPath: string;
    ghPath: string;
    originCommit: string;
};

/**
 * Flag-authored metadata overrides for one publication. `model` is pre-normalized by argv parsing;
 * `milestone`, explicit `projects`, and `labels` are validated against live tracker state before
 * anything is written. Projects are opt-in only: no issue, subject or type can supply them.
 */
export type PublishMetadataFlags = {
    model?: string;
    milestone?: string;
    projects?: string[];
    labels?: string[];
};

/** The pull request metadata the author App reads and writes. */
export type PullRequestLabelMetadata = {
    labels: string[];
    /** Fenced authorship labels (`Authored by …` description) the pull request wears now. */
    fencedAuthorLabels: string[];
    milestoneTitle?: string;
};

/** The metadata a publication must leave on its pull request. `labels` leads with the model label. */
export type PublishMetadataTarget = {
    model: string;
    labels: string[];
    milestoneTitle?: string;
    /** Only explicit `--project` flags may populate this list. */
    projectTitles: string[];
};

/**
 * The pieces of the target a pull request is missing, plus the fenced authorship labels a model
 * change supersedes, or `undefined` when it is already complete.
 */
export type MetadataEditPlan = {
    addLabels: string[];
    removeLabels: string[];
    milestoneTitle?: string;
    addProjectTitles: string[];
};

/** One repository label as the tracker reports it: its canonical name and, when present, its description. */
export type LabelRow = { name: string; description?: string };

export type IssueTrackerRow = {
    labels?: unknown[];
    milestone?: { title?: unknown } | null;
};

export type PullRequestMetadataRow = {
    labels?: unknown[];
    milestone?: { title?: unknown } | null;
};

/**
 * GitHub's live structural mergeability, reduced to the three answers a publish report
 * distinguishes. `CONFLICTING` is the only conflict; the `UNKNOWN` GitHub returns while it computes,
 * and every other or unreadable value, is uncertainty. Reporting uncertainty as a conflict would
 * send an operator to resolve a conflict that may not exist.
 */
export type PullRequestMergeability = 'mergeable' | 'conflicting' | 'unknown';

/** One commit the authorship gate read: its short sha and its recorded author and committer identity. */
export type CommitIdentity = {
    sha: string;
    authorName: string;
    authorEmail: string;
    committerName: string;
    committerEmail: string;
};

/**
 * Object-store rewrites that split what a traversal sees from what a push sends: `git log` follows
 * the common dir's `info/grafts` file even under `--no-replace-objects`, and the replace-refs
 * disable applies only to the gate's own read, so every other view — the remote's included — still
 * honors them. Any lane shell sharing the common dir can write both, so their presence refuses
 * publication instead of trusting a read the store can contradict.
 */
export type ObjectStoreRewrites = {
    /** Absolute path of the common dir's `info/grafts`, set only while that file exists. */
    graftsFile: string | undefined;
    /** How many `refs/replace/*` refs the repository carries. */
    replaceRefs: number;
};

/**
 * The three states a remote-tip read can report. `unreadable` is distinct from `absent`: an
 * entirely empty `ls-remote --heads` answer means the remote could not be read (a reachable remote
 * always has at least one head in this repository), while a non-empty listing that lacks the target
 * branch is `absent`. Whether `absent` is a legitimate first publication or a transport flake is the
 * caller's call: the caller fails closed when an open pull request already heads the branch.
 */
export type RemoteBranchRead = { kind: 'present'; sha: string } | { kind: 'absent' } | { kind: 'unreadable' };

export type PublishLanePort = {
    baseSha: () => string;
    worktrees: () => PublishWorktree[];
    cwd: () => string;
    issueExists: (issue: number) => boolean;
    aheadBehind: (lane: string, baseSha: string, headSha: string) => { ahead: number; behind: number };
    dirty: (lane: string) => boolean;
    laneSubject: (lane: string, baseSha: string, headSha: string, excludedBaseShas: string[]) => string | undefined;
    /**
     * Author and committer identity of every commit reachable from `headSha` but from neither
     * `deltaBaseSha` nor any `excludedBaseSha`, merges included, read in the lane itself without
     * replacement objects, so the gate sees exactly the objects a push would send.
     */
    commitIdentities: (
        lane: string,
        deltaBaseSha: string,
        excludedBaseShas: string[],
        headSha: string
    ) => CommitIdentity[];
    /**
     * The lane repository's object-store rewrites, resolved in the lane itself before any remote
     * write: a graft file or replace ref lets the object store show one history to a traversal and
     * send another to a push, so their presence refuses publication outright.
     */
    objectStoreRewrites: (lane: string) => ObjectStoreRewrites;
    headSha: (lane: string) => string;
    remoteBranchSha: (branch: string) => RemoteBranchRead;
    isAncestor: (ancestorSha: string, descendantSha: string, lane: string) => boolean;
    push: (lane: string, branch: string, headSha: string) => void;
    existingOpenPullRequest: (branch: string) => ExistingPullRequest | undefined;
    readBranchPullRequests?: (branch: string) => BranchPullRequestReadiness[];
    markPullRequestReady?: (pullRequestId: string, number: number) => MarkedPullRequestReady;
    adoptionRecord?: (branch: string) => LaneAdoption | undefined;
    adoptionIntent?: (branch: string) => LaneAdoptionIntent | undefined;
    saveAdoptionIntent?: (branch: string, intent: LaneAdoptionIntent) => void;
    observeAdoption?: (pr: number) => AdoptedPullRequest;
    stackBase?: (lane: string, branch: string, head: string, main: string) => StackPublicationContext | undefined;
    pinStackParent?: (branch: string, number: number) => void;
    reportDiff?: (lane: string, base: string, head: string) => void;
    reportOpeningSize?: (lane: string, base: string, head: string) => void;
    reportUpdatingSize?: (
        lane: string,
        base: string,
        previousHead: string,
        proposedHead: string
    ) => void;
    /** Read after the push: the pull request's live mergeability, never a pre-push guess. */
    readPullRequestMergeability: (number: number) => PullRequestMergeability;
    /** The paths a real trial merge of `base` and `head` conflicts on, in the lane's own repository. */
    conflictingPaths: (lane: string, base: string, head: string) => string[];
    /** The lane's changed paths between `baseSha` and `headSha`, classified for scope gates. */
    changedPaths: (lane: string, baseSha: string, headSha: string) => readonly ReviewChangedPath[];
    createPullRequest: (input: { branch: string; title: string; body: string; base?: string }) => number;
    updatePullRequest: (number: number, input: { body: string; title?: string }) => void;
    saveAuthorModel: (branch: string, model: string) => void;
    readAuthorModel: (branch: string) => string | undefined;
    ensureModelLabel: (model: string) => void;
    readIssueTrackerMetadata: (issue: number) => {
        milestoneTitle?: string;
        labels: LabelRow[];
    };
    openMilestoneTitles: () => string[];
    /** Operator-credentialed: user-owned Projects v2 are unreachable for an installation token. */
    knownProjectTitles: () => string[];
    readPullRequestProjectTitles: (number: number) => string[];
    knownLabels: () => LabelRow[];
    readPullRequestMetadata: (number: number) => PullRequestLabelMetadata;
    applyPullRequestMetadata: (number: number, plan: MetadataEditPlan) => void;
    log: (message: string) => void;
};

/**
 * `legacy` marks a lane resolved through the pre-convention path (a branch `parseLaneBranch` does
 * not recognise; `agent/...` lanes are recognised and are not this). It is not decoration: that lane's
 * pull request predates `lane:publish` and is not this script's to rewrite, so the flag has to
 * travel with the lane all the way to the publish step.
 */
export type ResolvedLane = { path: string; branch: string; legacy: boolean };

export type AuthorizedResolvedLane = PublishingAuthorAuthorization & { legacy: boolean };

/**
 * The verified operator credential, opened on its first project read and reused for the rest of the
 * publish. Opening it lazily keeps every publish without explicit `--project` flags working on a
 * machine that holds no operator credential at all, and keeps the token's lifetime to the window
 * that needs it.
 */
export type OperatorSessionAccess = {
    session: () => GhSession;
    dispose: () => void;
};

export type OpenPullRequestRow = {
    number: number;
    headRefName: string;
    isCrossRepository: boolean;
    title: unknown;
    body: unknown;
    baseRefName?: string;
    headRefOid?: string;
};
