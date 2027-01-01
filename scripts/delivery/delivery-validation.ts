import { createHash } from 'node:crypto';

import { type DeliveryReceiptPayload, type ManualTestReport } from '../deliveryReceipt.ts';
import {
    isOrchestratorUserNodeId,
    isAuthorBotNodeId,
    REQUIRED_BASE_BRANCH,
    REQUIRED_REPOSITORY,
} from '../githubAppIdentity.ts';
import { assertPullRequestBody, canonicalIssueReferenceFromBody, fail, PR_STATE } from '../prContract.ts';
import { assertIndependentReviewerApproval, type ReviewState } from '../pullRequestReviewState.ts';

import {
    type CheckEvidencePort,
    type DeliveryPort,
    type HeadCheckRun,
    type PersistedPreparedPostMergeValidation,
    type PullRequestSnapshot,
    RISK_PLAN_POLICY_CUTOVER,
} from './contracts.ts';
import {
    type CiAdmissionMode,
    PASSING_CONCLUSION,
    SETTLED_CHECK_STATUS,
    SUPERSEDED_CONCLUSION,
} from './gate-validation.ts';

export function trackerCompletionTarget(pullRequest: PullRequestSnapshot): number | undefined {
    const body = pullRequest.body ?? '';
    assertPullRequestBody(body, `PR #${pullRequest.number} body`, pullRequest.title);
    const reference = canonicalIssueReferenceFromBody(body, REQUIRED_REPOSITORY);
    return reference?.relationship === 'closes' ? reference.issue : undefined;
}

export function validateReview(number: number, review: ReviewState): void {
    assertIndependentReviewerApproval(number, review);
}

/**
 * The merge consumes the authorization the reviewer's APPROVE publication recorded into the head's
 * dossier (#4584, #3376, spec #3367 AC-005): it must bind the live reviewer approval review id, and
 * the publication-time dossier digest, so a stale or replayed authorization cannot unlock delivery,
 * and the authorized evidence is exactly the evidence this head carries. `parseReviewDossier` has
 * already proven the persisted chain when the port read the record.
 */
export function validateDeliveryAuthorization(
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
export function validateBaseBranch(pullRequest: PullRequestSnapshot): void {
    if (pullRequest.baseRefName !== REQUIRED_BASE_BRANCH) {
        fail(
            `PR #${pullRequest.number} targets ${pullRequest.baseRefName}, not ${REQUIRED_BASE_BRANCH}; ` +
                `deliver merges into ${REQUIRED_BASE_BRANCH} only. Deliver the pull request this one is ` +
                `stacked on, which retargets this one.`
        );
    }
}

export function validateStableTrackerTarget(
    number: number,
    before: number | undefined,
    after: number | undefined
): void {
    if (before !== after) {
        fail(`PR #${number} closing target changed during delivery`);
    }
}

export function bodySha256(body: string | null): string {
    return createHash('sha256')
        .update(body ?? '')
        .digest('hex');
}

export function persistedPreparedPostMergeValidation(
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

export function validatePostMergeSnapshot(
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

export function validateReceiptPayloadAgainstPreparedPostMergeValidation(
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

export function expectedDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    closingIssue: number | undefined,
    ciAdmissionMode: CiAdmissionMode,
    checks: CheckEvidencePort,
    manualTestReport?: ManualTestReport
): DeliveryReceiptPayload {
    const receipt: DeliveryReceiptPayload = {
        manualTestReport,
        pullRequest: pullRequest.number,
        head: pullRequest.headRefOid,
        bodySha256: bodySha256(pullRequest.body),
        closingIssue,
        ciAdmissionMode,
    };
    if (ciAdmissionMode === 'advisory') {
        receipt.observedCiState = observedAdvisoryCiState(pullRequest, checks);
    }
    return receipt;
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

export function validateFreshMerger(pullRequest: PullRequestSnapshot): void {
    if (!isAuthorBotNodeId(pullRequest.mergedByActorNodeId)) {
        fail(`PR #${pullRequest.number} fresh merge was not performed by the author App`);
    }
}

export function validateHistoricalMerger(pullRequest: PullRequestSnapshot): void {
    if (
        pullRequest.state !== PR_STATE.MERGED ||
        (!isAuthorBotNodeId(pullRequest.mergedByActorNodeId) &&
            !isOrchestratorUserNodeId(pullRequest.mergedByActorNodeId))
    ) {
        fail(`PR #${pullRequest.number} was not merged by the author App or orchestrator user`);
    }
}
