import { fail } from './prContract.ts';

import type { PublishReviewPort } from './publishReview.ts';
import type { ReviewState } from './pullRequestReviewState.ts';

type ApprovalAuthorizationPort = Pick<PublishReviewPort, 'pullRequest' | 'reviewState' | 'supplementalApprovalContext'>;

function assertCompleteReviewerIdentityForBinding(state: ReviewState, reviewId: number): void {
    if (
        state.latestReviewerCommitOid === null ||
        state.latestReviewerCommitOid === undefined ||
        (state.latestReviewerStateOnHead === 'APPROVED' && state.latestReviewerReviewDatabaseId === null)
    ) {
        fail(`review ${reviewId} has incomplete reviewer approval identity; retry when the live state is complete`);
    }
}

function supplementalApprovalCanAuthorize(
    number: number,
    head: string,
    reviewId: number,
    bundle: string,
    port: ApprovalAuthorizationPort,
    rootApprovalId: number | undefined
): boolean {
    if (port.supplementalApprovalContext === undefined) {
        fail('supplemental approval requires a complete final context reader');
    }
    const context = port.supplementalApprovalContext(number, head, bundle);
    if (context.kind === 'historical') {
        return false;
    }
    assertCompleteReviewerIdentityForBinding(context.review, reviewId);
    if (rootApprovalId === undefined) {
        fail('supplemental approval binding requires its recorded original approval');
    }
    if (
        context.review.latestReviewerStateOnHead === 'APPROVED' &&
        context.review.latestReviewerReviewDatabaseId === rootApprovalId &&
        context.review.latestReviewerCommitOid === head
    ) {
        fail(`supplemental approval still observes original approval ${rootApprovalId}; retry retained journal`);
    }
    if (
        context.review.latestReviewerStateOnHead !== 'APPROVED' ||
        context.review.latestReviewerReviewDatabaseId !== reviewId ||
        context.review.latestReviewerCommitOid !== head ||
        context.review.unresolvedThreads !== 0
    ) {
        return false;
    }
    if (context.mergeable !== 'MERGEABLE') {
        fail(
            `supplemental approval binding requires live MERGEABLE before authorization; observed ${context.mergeable}`
        );
    }
    return true;
}

export function approvalCanAuthorize(
    number: number,
    head: string,
    reviewId: number,
    bundle: string,
    port: ApprovalAuthorizationPort,
    roundBundle?: string,
    rootApprovalId?: number
): boolean {
    if (roundBundle !== undefined) {
        return supplementalApprovalCanAuthorize(number, head, reviewId, bundle, port, rootApprovalId);
    }
    if (port.reviewState === undefined) {
        fail(
            `review ${reviewId} approved a plan-carrying bundle but the port has no review-state reader to bind its delivery authorization`
        );
    }
    const state = port.reviewState(number, head);
    assertCompleteReviewerIdentityForBinding(state, reviewId);
    const current = port.pullRequest(number);
    return (
        current.state === 'OPEN' &&
        current.head === head &&
        state.latestReviewerStateOnHead === 'APPROVED' &&
        state.latestReviewerReviewDatabaseId === reviewId &&
        state.unresolvedThreads === 0
    );
}
