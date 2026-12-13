/**
 * The advisory escalation on the reviewer change-request loop (ADR 0070): once a pull request's
 * public history holds `REVIEW_ROUND_FREEZE_THRESHOLD` reviewer `REQUEST_CHANGES` rounds,
 * `review:prepare`, `review:repair`, and `review:publish` warn the agent. The warning never blocks
 * a later review. The agent tells the user what is going wrong and asks whether further review
 * rounds are allowed. It does not silently open a replacement pull request to bypass the threshold.
 *
 * Pure by construction: counting takes data, never a live session. The repair reader swallows an
 * unreadable history so a repair is never refused.
 */

import { REVIEWER_BOT_NODE_ID } from './githubAppIdentity.ts';
import {
    reconstructReviewRounds,
    type PublicReview,
    type PublicReviewComment,
    type ReviewReconstruction,
} from './reconstructReviewRounds.ts';

export const REVIEW_ROUND_FREEZE_THRESHOLD = 10;

/**
 * The reviewer `REQUEST_CHANGES` rounds in a reconstruction — rounds, never findings. A round is its
 * review, so the same review appearing twice, as a paginated read can return it, counts once.
 */
export function countReviewerRequestChangesRounds(reconstruction: ReviewReconstruction): number {
    return reviewerRequestChangesReviewIds(reconstruction).size;
}

function reviewerRequestChangesReviewIds(reconstruction: ReviewReconstruction): Set<number> {
    const reviews = new Set<number>();
    for (const round of reconstruction.rounds) {
        if (round.role === 'reviewer' && round.verdict === 'changes-requested') {
            reviews.add(round.reviewId);
        }
    }
    return reviews;
}

/**
 * The reviewer request-changes rounds the public history holds, the one count every escalation
 * reader uses. A dismissed reviewer review that owns an inline comment still counts: `review:publish`
 * refuses an approval with comments and a request for changes without one, so only a request for
 * changes leaves that shape, and dismissing it must not lower the count. A dismissed comment-less
 * review is an approval a later push made stale, and stays uncounted.
 */
export function countReviewerRequestChangesRoundsInHistory(
    number: number,
    pullRequest: { state: string; head: string },
    reviews: readonly PublicReview[],
    comments: readonly PublicReviewComment[]
): number {
    const rounds = reviewerRequestChangesReviewIds(reconstructReviewRounds(number, pullRequest, reviews, comments));
    const commentedReviews = new Set(comments.map((comment) => comment.reviewId));
    for (const review of reviews) {
        if (
            review.state === 'DISMISSED' &&
            review.actorNodeId === REVIEWER_BOT_NODE_ID &&
            commentedReviews.has(review.id)
        ) {
            rounds.add(review.id);
        }
    }
    return rounds.size;
}

export function reviewRoundFreezeFlag(number: number, observed: number | 'unreadable'): string {
    return `review-round-freeze:${number}:request-changes=${observed}:threshold=${REVIEW_ROUND_FREEZE_THRESHOLD}`;
}

/** One line telling the agent to escalate to the user instead of bypassing the threshold. */
export function reviewRoundEscalationWarning(number: number, observedCount: number): string {
    return (
        `review-round-escalation: PR #${number} has taken ${observedCount} reviewer request-changes rounds, ` +
        `at or above the threshold ${REVIEW_ROUND_FREEZE_THRESHOLD}. ` +
        'Do not silently open a replacement pull request to bypass this limit. ' +
        'Tell the user what is going wrong on the pull request and ask the user to decide whether ' +
        'further review rounds are allowed, or whether to respin and supersede this pull request.'
    );
}

/**
 * Logs the freeze flag and the escalation warning once the observed count reaches the threshold.
 * Below the threshold it logs nothing. It never throws.
 */
export function warnReviewRoundsAtThreshold(
    number: number,
    observedCount: number,
    log: (message: string) => void
): void {
    if (observedCount < REVIEW_ROUND_FREEZE_THRESHOLD) {
        return;
    }
    log(reviewRoundFreezeFlag(number, observedCount));
    log(reviewRoundEscalationWarning(number, observedCount));
}

/**
 * Logs the escalation warning when the observed reviewer request-changes rounds reach the threshold.
 * Advisory by design: the repair path must never refuse on an unreadable public history, so both a
 * missing reader and a failed reconstruction are swallowed rather than thrown.
 */
export function logReviewRoundFreezeAtThreshold(
    number: number,
    head: string,
    reviews: ((number: number) => PublicReview[]) | undefined,
    comments: ((number: number) => PublicReviewComment[]) | undefined,
    log: (message: string) => void
): void {
    try {
        if (reviews === undefined || comments === undefined) {
            return;
        }
        const requestChanges = countReviewerRequestChangesRoundsInHistory(
            number,
            { state: 'OPEN', head },
            reviews(number),
            comments(number)
        );
        if (requestChanges >= REVIEW_ROUND_FREEZE_THRESHOLD) {
            warnReviewRoundsAtThreshold(number, requestChanges, log);
        }
    } catch {
        // Never refuse a repair because the public round history was unreadable.
    }
}
