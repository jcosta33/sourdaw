import { describe, expect, it } from 'vitest';

import { ORCHESTRATOR_USER_NODE_ID, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity.ts';
import {
    reconstructReviewRounds,
    type PublicReview,
    type PublicReviewComment,
    type ReviewReconstruction,
} from '../reconstructReviewRounds.ts';
import {
    REVIEW_ROUND_FREEZE_THRESHOLD,
    countReviewerRequestChangesRounds,
    countReviewerRequestChangesRoundsInHistory,
    logReviewRoundFreezeAtThreshold,
    reviewRoundEscalationWarning,
    reviewRoundFreezeFlag,
    warnReviewRoundsAtThreshold,
} from '../reviewRoundEscalation.ts';

const HEAD = 'a'.repeat(40);
const PR = 42;

function reviewerReview(id: number, commitId: string, state: string): PublicReview {
    return { id, state, commitId, actorNodeId: REVIEWER_BOT_NODE_ID, body: 'round' };
}

function reconstruction(
    reviews: readonly PublicReview[],
    comments: readonly PublicReviewComment[] = []
): ReviewReconstruction {
    return reconstructReviewRounds(PR, { state: 'OPEN', head: HEAD }, reviews, comments);
}

describe('countReviewerRequestChangesRounds', () => {
    it('counts reviewer request-changes rounds and ignores approvals, orchestrator rounds and plain comments', () => {
        const reviews: PublicReview[] = [
            reviewerReview(10, HEAD, 'APPROVED'),
            reviewerReview(9, HEAD, 'CHANGES_REQUESTED'),
            { id: 8, state: 'APPROVED', commitId: HEAD, actorNodeId: ORCHESTRATOR_USER_NODE_ID, body: 'accepted' },
            reviewerReview(7, HEAD, 'CHANGES_REQUESTED'),
            { id: 6, state: 'COMMENTED', commitId: HEAD, actorNodeId: REVIEWER_BOT_NODE_ID, body: 'note' },
        ];

        expect(countReviewerRequestChangesRounds(reconstruction(reviews))).toBe(2);
    });

    it('returns zero when no reviewer round requested changes', () => {
        expect(countReviewerRequestChangesRounds(reconstruction([reviewerReview(1, HEAD, 'APPROVED')]))).toBe(0);
    });

    it('counts one review once when the history returns it twice', () => {
        const reviews: PublicReview[] = [
            reviewerReview(14, HEAD, 'CHANGES_REQUESTED'),
            reviewerReview(13, HEAD, 'CHANGES_REQUESTED'),
            reviewerReview(12, HEAD, 'CHANGES_REQUESTED'),
            reviewerReview(11, HEAD, 'CHANGES_REQUESTED'),
            reviewerReview(11, HEAD, 'CHANGES_REQUESTED'),
        ];

        expect(countReviewerRequestChangesRounds(reconstruction(reviews))).toBe(4);
    });
});

describe('countReviewerRequestChangesRoundsInHistory', () => {
    function findingComment(id: number, reviewId: number): PublicReviewComment {
        return {
            id,
            reviewId,
            actorNodeId: REVIEWER_BOT_NODE_ID,
            path: 'src/a.ts',
            line: 1,
            side: 'RIGHT',
            body: 'Defect.',
        };
    }

    const requested = Array.from({ length: REVIEW_ROUND_FREEZE_THRESHOLD - 1 }, (_, index) =>
        reviewerReview(index + 1, HEAD, 'CHANGES_REQUESTED')
    );

    function count(reviews: readonly PublicReview[], comments: readonly PublicReviewComment[]): number {
        return countReviewerRequestChangesRoundsInHistory(PR, { state: 'OPEN', head: HEAD }, reviews, comments);
    }

    it('counts a dismissed reviewer review that owns an inline comment as a request-changes round', () => {
        const dismissed = reviewerReview(50, HEAD, 'DISMISSED');
        const observed = count([...requested, dismissed], [findingComment(500, 50)]);
        expect(observed).toBe(REVIEW_ROUND_FREEZE_THRESHOLD);
        const messages: string[] = [];
        warnReviewRoundsAtThreshold(PR, observed, (message) => messages.push(message));
        expect(messages).toEqual([reviewRoundFreezeFlag(PR, observed), reviewRoundEscalationWarning(PR, observed)]);
    });

    it('leaves a dismissed comment-less reviewer review, a stale approval, uncounted', () => {
        const dismissed = reviewerReview(50, HEAD, 'DISMISSED');
        expect(count([...requested, dismissed], [findingComment(500, 3)])).toBe(REVIEW_ROUND_FREEZE_THRESHOLD - 1);
    });

    it('leaves a dismissed review from another actor uncounted even when it owns a comment', () => {
        const dismissed: PublicReview = {
            id: 50,
            state: 'DISMISSED',
            commitId: HEAD,
            actorNodeId: ORCHESTRATOR_USER_NODE_ID,
            body: 'accepted',
        };
        expect(count([...requested, dismissed], [findingComment(500, 50)])).toBe(REVIEW_ROUND_FREEZE_THRESHOLD - 1);
    });

    it('counts a dismissed request for changes once when the history repeats it', () => {
        const dismissed = reviewerReview(50, HEAD, 'DISMISSED');
        expect(count([dismissed, dismissed], [findingComment(500, 50), findingComment(501, 50)])).toBe(1);
    });
});

describe('reviewRoundEscalationWarning', () => {
    it('pins the threshold at ten reviewer request-changes rounds', () => {
        expect(REVIEW_ROUND_FREEZE_THRESHOLD).toBe(10);
    });

    it('names the pull request, the observed count, and the threshold on one line', () => {
        const observed = REVIEW_ROUND_FREEZE_THRESHOLD + 3;
        const warning = reviewRoundEscalationWarning(PR, observed);
        expect(warning).not.toContain('\n');
        expect(warning).toContain(`PR #${PR}`);
        expect(warning).toContain(String(observed));
        expect(warning).toContain(String(REVIEW_ROUND_FREEZE_THRESHOLD));
        expect(warning).toContain('Do not silently open a replacement pull request to bypass this limit.');
        expect(warning).toContain('Tell the user what is going wrong on the pull request');
        expect(warning).toContain('ask the user to decide whether further review rounds are allowed');
        expect(warning).toContain('respin and supersede this pull request');
    });
});

describe('warnReviewRoundsAtThreshold', () => {
    it.each([0, REVIEW_ROUND_FREEZE_THRESHOLD - 1])('logs nothing after %s rounds', (rounds) => {
        const messages: string[] = [];
        warnReviewRoundsAtThreshold(PR, rounds, (message) => messages.push(message));
        expect(messages).toEqual([]);
    });

    it.each([REVIEW_ROUND_FREEZE_THRESHOLD, REVIEW_ROUND_FREEZE_THRESHOLD + 3])(
        'warns after %s rounds and never throws',
        (rounds) => {
            const messages: string[] = [];
            warnReviewRoundsAtThreshold(PR, rounds, (message) => messages.push(message));
            expect(messages).toEqual([reviewRoundFreezeFlag(PR, rounds), reviewRoundEscalationWarning(PR, rounds)]);
        }
    );
});

describe('logReviewRoundFreezeAtThreshold', () => {
    function loggedReviews(count: number): PublicReview[] {
        return Array.from({ length: count }, (_, index) => reviewerReview(index + 1, HEAD, 'CHANGES_REQUESTED'));
    }

    function messagesFor(count: number): string[] {
        const messages: string[] = [];
        logReviewRoundFreezeAtThreshold(
            PR,
            HEAD,
            () => loggedReviews(count),
            () => [],
            (message) => messages.push(message)
        );
        return messages;
    }

    it('logs nothing below the threshold', () => {
        expect(messagesFor(REVIEW_ROUND_FREEZE_THRESHOLD - 1)).toEqual([]);
    });

    it.each([REVIEW_ROUND_FREEZE_THRESHOLD, REVIEW_ROUND_FREEZE_THRESHOLD + 1])('warns at %s rounds', (rounds) => {
        expect(messagesFor(rounds)).toEqual([
            reviewRoundFreezeFlag(PR, rounds),
            reviewRoundEscalationWarning(PR, rounds),
        ]);
        expect(messagesFor(rounds)[0]).toBe(`review-round-freeze:${PR}:request-changes=${rounds}:threshold=10`);
    });

    it('swallows an unreadable history instead of refusing the repair', () => {
        const messages: string[] = [];
        logReviewRoundFreezeAtThreshold(
            PR,
            HEAD,
            () => {
                throw new Error('unreadable');
            },
            () => [],
            (message) => messages.push(message)
        );
        expect(messages).toEqual([]);
    });
});
