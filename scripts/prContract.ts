/**
 * Public facade for the delivery-script contract. Owners live under `scripts/pr-contract/`; every
 * exported name is explicit here so consumers keep one import path and no public name is implicit.
 */
export {
    GUARD_FAILURES_DIR,
    guardFailureReceiptPath,
    isGuardFailureReason,
    parseGuardFailureReceipt,
    type GuardFailureReason,
    type GuardFailureReceipt,
    type GuardOriginalEvidence,
} from './guardFailureReceipt.ts';

export {
    fail,
    TRUSTED_PRIMARY_ROOT_ENV,
    TRUSTED_COMMON_DIR_ENV,
    TRUSTED_GIT_PATH_ENV,
    TRUSTED_GH_PATH_ENV,
    TRUSTED_PS_PATH_ENV,
    TRUSTED_POWERSHELL_PATH_ENV,
    TRUSTED_ORIGIN_COMMIT_ENV,
    TRUSTED_GATE_WORKFLOW_ENV,
} from './pr-contract/shared.ts';

export {
    LANE_CHANGE_TYPES,
    type LaneChangeType,
    TITLE_PATTERN,
    conventionalType,
    isLaneChangeType,
    assertLaneChangeType,
    PR_STATE,
    type PullRequestState,
    LEGACY_LANE_BRANCH_PREFIX,
    MAX_LANE_BRANCH_LENGTH,
    type LaneBranchPrefix,
    type ParsedLaneBranch,
    parseLaneBranch,
    isLaneBranch,
    assertTitleCarriesNoClosingReference,
    assertConventionalSubject,
    assertLaneSlug,
    laneBranchName,
    canonicalPath,
    containsPath,
} from './pr-contract/lane-contract.ts';

export {
    REQUIRED_BODY_HEADINGS,
    PULL_REQUEST_BODY_BYTE_LIMIT,
    type RequiredBodyHeading,
    whatFromBody,
    howToTestFromBody,
    assertPullRequestBody,
    ISSUE_NUMBER_PATTERN,
    NO_RELATED_TICKETS,
    type IssueRelationship,
    type CanonicalIssueReference,
    additionalNotesFromBody,
    canonicalIssueReferenceFromBody,
    issueRelationshipFromBody,
    isIssueArgument,
    assertIssueNumber,
} from './pr-contract/pull-request-body.ts';

export { composePublishBody } from './pr-contract/publish-body.ts';

export {
    isReviewPublicationDigest,
    type ReviewCommentContent,
    REVIEW_COMMENT_MAX_BYTES,
    composeReviewCommentBody,
} from './pr-contract/review-publication.ts';

export {
    type ParsedSupersessionReceipt,
    supersessionCommentBody,
    parseSupersessionReceipt,
    supersessionReplacement,
} from './pr-contract/supersession.ts';

export {
    type AdoptedPullRequest,
    type LaneAdoption,
    type LaneAdoptionIntent,
    parseAdoptedPullRequest,
    parseLaneAdoption,
    parseLaneAdoptionIntent,
    laneAdoptionPath,
    readLaneAdoptionRecord,
    saveLaneAdoptionRecord,
    assertNoAdoptionGuardFailure,
    readGuardFailureReceipt,
} from './pr-contract/adoption-record.ts';

export { observeAdoptedPullRequest, assertAdoptedPullRequest } from './pr-contract/adoption-ownership.ts';

export {
    type AdoptionWorktree,
    type AdoptionPort,
    adoptPresentPullRequest,
    adoptionPathExists,
    parseLaneAdoptionArgs,
    assertAdoptionParent,
} from './pr-contract/adoption-operation.ts';
