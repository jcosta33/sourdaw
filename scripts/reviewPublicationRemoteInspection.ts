import { REQUIRED_REPOSITORY, REVIEWER_BOT_NODE_ID, parseJson } from './githubAppIdentity.ts';
import { composeReviewCommentBody, fail } from './prContract.ts';
import { EXPECTED_REVIEW_STATE, type ReviewDocument } from './publishReview.ts';

const DISMISSED_REVIEW_STATE = 'DISMISSED';

export type RemotePublishedReview = {
    id: number;
    state: string;
    submittedAt?: string;
    body: string;
    commitId: string;
    actorNodeId: string;
    comments: Array<{ path: string; line: number; side: 'LEFT' | 'RIGHT'; body: string }>;
};

/** A public pull-request review comment as the publication binding needs it. */
export type PublishedReviewComment = {
    id: number;
    path: string;
    line: number;
    side: 'LEFT' | 'RIGHT';
    body: string;
};

export type RecoveryInspection = {
    state: string;
    head: string;
    reviews: RemotePublishedReview[];
    otherActorReviews?: RemotePublishedReview[];
};

export function inspectReviewPublicationRemote(
    number: number,
    expectedActorNodeId: string,
    expectedHead: string,
    gh: (args: string[]) => string
): { state: string; head: string; reviews: RemotePublishedReview[] } {
    const pullRequest = parseJson<{ state?: unknown; headRefOid?: unknown }>(
        gh(['pr', 'view', String(number), '--repo', REQUIRED_REPOSITORY, '--json', 'state,headRefOid']),
        'review-publication recovery pull request'
    );
    if (typeof pullRequest.state !== 'string' || typeof pullRequest.headRefOid !== 'string') {
        fail('review-publication recovery pull request is unreadable');
    }
    const remote = flattenedGhPages(
        parseJson<unknown>(
            gh(['api', '--paginate', '--slurp', `repos/${REQUIRED_REPOSITORY}/pulls/${number}/reviews?per_page=100`]),
            'review-publication recovery reviews'
        ),
        'review-publication recovery reviews'
    );
    const remoteComments = flattenedGhPages(
        parseJson<unknown>(
            gh(['api', '--paginate', '--slurp', `repos/${REQUIRED_REPOSITORY}/pulls/${number}/comments?per_page=100`]),
            'review-publication recovery pull-request comments'
        ),
        'review-publication recovery pull-request comments'
    );
    const reviews: RemotePublishedReview[] = [];
    const otherActorReviews: RemotePublishedReview[] = [];
    for (const entry of remote) {
        if (entry === null || typeof entry !== 'object') {
            fail('review-publication recovery reviews are unreadable');
        }
        const record = entry as Record<string, unknown>;
        const user = record.user;
        if (typeof user !== 'object' || user === null || typeof (user as { node_id?: unknown }).node_id !== 'string') {
            fail('review-publication recovery reviews are unreadable');
        }
        if (record.commit_id !== expectedHead) {
            continue;
        }
        if (
            typeof record.id !== 'number' ||
            !Number.isSafeInteger(record.id) ||
            typeof record.state !== 'string' ||
            typeof record.body !== 'string' ||
            typeof record.commit_id !== 'string'
        ) {
            fail('review-publication recovery review candidate is unreadable');
        }
        const reviewComments = commentsOfReview(remoteComments, record.id);
        const candidate: RemotePublishedReview = {
            id: record.id,
            state: record.state,
            body: record.body,
            commitId: record.commit_id,
            actorNodeId: (user as { node_id: string }).node_id,
            comments: reviewComments.map((comment) => {
                if (
                    comment === null ||
                    typeof comment !== 'object' ||
                    typeof (comment as { path?: unknown }).path !== 'string' ||
                    (comment as { path: string }).path.trim().length === 0 ||
                    !Number.isSafeInteger((comment as { original_line?: unknown }).original_line) ||
                    ((comment as { side?: unknown }).side !== 'LEFT' &&
                        (comment as { side?: unknown }).side !== 'RIGHT') ||
                    typeof (comment as { body?: unknown }).body !== 'string'
                ) {
                    fail('review-publication recovery pull-request comment is unreadable');
                }
                return {
                    path: (comment as { path: string }).path,
                    line: (comment as { original_line: number }).original_line,
                    side: (comment as { side: 'LEFT' | 'RIGHT' }).side,
                    body: (comment as { body: string }).body,
                };
            }),
        };
        if ((user as { node_id: string }).node_id === expectedActorNodeId) {
            if (!isThreadReplyOnlyReview(record.state, record.body, reviewComments)) {
                reviews.push(candidate);
            }
        } else {
            otherActorReviews.push(candidate);
        }
    }
    return {
        state: pullRequest.state,
        head: pullRequest.headRefOid.toLowerCase(),
        reviews,
        ...(otherActorReviews.length === 0 ? {} : { otherActorReviews }),
    };
}

function commentsOfReview(remoteComments: unknown[], reviewId: number): unknown[] {
    return remoteComments.filter((comment) => {
        if (
            comment === null ||
            typeof comment !== 'object' ||
            !Number.isSafeInteger((comment as { pull_request_review_id?: unknown }).pull_request_review_id)
        ) {
            fail('review-publication recovery pull-request comment is unreadable');
        }
        return (comment as { pull_request_review_id: number }).pull_request_review_id === reviewId;
    });
}

/**
 * A review GitHub minted for thread replies alone — review:confirm's included: COMMENTED, an empty
 * body, and every comment answering an existing thread. review:publish only ever posts APPROVE or
 * REQUEST_CHANGES with top-level comments, so this shape can never be the publication and is no
 * candidate for it (#5008).
 */
function isThreadReplyOnlyReview(state: string, body: string, comments: unknown[]): boolean {
    return (
        state === 'COMMENTED' &&
        body === '' &&
        comments.length > 0 &&
        comments.every((comment) => isRecord(comment) && asSafeInteger(comment.in_reply_to_id) !== undefined)
    );
}

function flattenedGhPages(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) {
        fail(`${label} are unreadable`);
    }
    if (value.every((page) => Array.isArray(page))) {
        return value.flat();
    }
    if (value.every((entry) => !Array.isArray(entry))) {
        return value;
    }
    return fail(`${label} are unreadable`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asSafeInteger(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** The public comments one review carries, strict-parsed and in GitHub's ascending creation order. */
export function readReviewComments(
    gh: (args: string[]) => string,
    number: number,
    reviewId: number
): PublishedReviewComment[] {
    const pages = flattenedGhPages(
        parseJson<unknown>(
            gh(['api', '--paginate', '--slurp', `repos/${REQUIRED_REPOSITORY}/pulls/${number}/comments?per_page=100`]),
            'review publication comments'
        ),
        'review publication comments'
    );
    const comments: PublishedReviewComment[] = [];
    for (const entry of pages) {
        if (!isRecord(entry)) {
            fail('review publication comment is unreadable');
        }
        if (entry.pull_request_review_id !== reviewId) {
            continue;
        }
        const id = asSafeInteger(entry.id);
        const line = asSafeInteger(entry.original_line);
        if (
            id === undefined ||
            line === undefined ||
            typeof entry.path !== 'string' ||
            entry.path.trim().length === 0 ||
            (entry.side !== 'LEFT' && entry.side !== 'RIGHT') ||
            typeof entry.body !== 'string'
        ) {
            fail('review publication comment is unreadable');
        }
        comments.push({ id, path: entry.path, line, side: entry.side, body: entry.body });
    }
    return comments;
}

/** One posted review by id, or undefined when GitHub answers 404. */
export function readRemoteReview(
    gh: (args: string[]) => string,
    number: number,
    reviewId: number
): RemotePublishedReview | undefined {
    let raw: string;
    try {
        raw = gh(['api', `repos/${REQUIRED_REPOSITORY}/pulls/${number}/reviews/${reviewId}`]);
    } catch (error) {
        if (error instanceof Error && /\bHTTP 404\b/u.test(error.message)) {
            return undefined;
        }
        throw error;
    }
    const record = parseJson<{
        id?: unknown;
        state?: unknown;
        submitted_at?: unknown;
        body?: unknown;
        commit_id?: unknown;
        user?: { node_id?: unknown };
    }>(raw, 'review publication review read');
    const id = asSafeInteger(record.id);
    if (
        id === undefined ||
        typeof record.state !== 'string' ||
        typeof record.body !== 'string' ||
        typeof record.commit_id !== 'string' ||
        typeof record.user?.node_id !== 'string'
    ) {
        fail('review publication review read is unreadable');
    }
    const comments = readReviewComments(gh, number, reviewId);
    return {
        id,
        state: record.state,
        submittedAt: typeof record.submitted_at === 'string' ? record.submitted_at : undefined,
        body: record.body,
        commitId: record.commit_id,
        actorNodeId: record.user.node_id,
        comments: comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: comment.side,
            body: comment.body,
        })),
    };
}

/**
 * Matches a live GitHub review comment against the document comment at the same index. `path` is
 * treated as descriptive (requiring only a non-empty value) because GitHub rewrites live `path`
 * when a later push renames the file and exposes no `original_path`; `line` reads `original_line`.
 */
export function publishedCommentMatchesDocument(
    comment: RemotePublishedReview['comments'][number],
    expected: ReviewDocument['comments'][number] | undefined
): boolean {
    return (
        expected !== undefined &&
        comment.path.trim().length > 0 &&
        comment.line === expected.line &&
        comment.side === expected.side &&
        comment.body === composeReviewCommentBody(expected)
    );
}

export function exactPublishedReview(
    review: RemotePublishedReview,
    document: ReviewDocument,
    head: string,
    actorNodeId: string
): boolean {
    if (
        review.actorNodeId !== actorNodeId ||
        review.commitId !== head ||
        review.state !== EXPECTED_REVIEW_STATE[document.event] ||
        review.body !== document.body ||
        review.comments.length !== document.comments.length
    ) {
        return false;
    }
    return review.comments.every((comment, index) =>
        publishedCommentMatchesDocument(comment, document.comments[index])
    );
}

/**
 * Recovery only (#5046): an exact copy of an APPROVE document that a later push dismissed. The
 * live main ruleset dismisses stale approvals on push, so once the pull request head moved past
 * the review's commit GitHub reports the approval as DISMISSED and `exactPublishedReview` refuses
 * it. Every other field must still match exactly; a DISMISSED review on an unmoved head and a
 * dismissed REQUEST_CHANGES (a stale-review push never dismisses one) are not a copy here. This
 * is the match for the reviewer's own review standing as the publication; the actor is not
 * judged here, and recovery's unauthorized-evidence check uses `exactOrDismissedCopy`, which
 * drops the moved-head and APPROVE conditions.
 */
export function dismissedApprovalCopy(
    review: RemotePublishedReview,
    document: ReviewDocument,
    head: string,
    actorNodeId: string,
    liveHead: string
): boolean {
    return (
        review.state === DISMISSED_REVIEW_STATE &&
        document.event === 'APPROVE' &&
        liveHead !== head &&
        exactPublishedReview({ ...review, state: EXPECTED_REVIEW_STATE.APPROVE }, document, head, actorNodeId)
    );
}

/**
 * Recovery only (#5046): a review that is an exact copy of the document, in the state its event
 * expects or in DISMISSED, whatever the head or event. Recovery's unauthorized-evidence check
 * flags another actor's copy with this match, so a dismissed copy is refused exactly as a live
 * one is.
 */
export function exactOrDismissedCopy(
    review: RemotePublishedReview,
    document: ReviewDocument,
    head: string,
    actorNodeId: string
): boolean {
    if (exactPublishedReview(review, document, head, actorNodeId)) {
        return true;
    }
    return (
        review.state === DISMISSED_REVIEW_STATE &&
        exactPublishedReview({ ...review, state: EXPECTED_REVIEW_STATE[document.event] }, document, head, actorNodeId)
    );
}

/**
 * Recovery only (#5046): the landed review is exact, or it is the reviewer App's APPROVE that a
 * later push dismissed (see `dismissedApprovalCopy`). Normal publication and delivery never call
 * this; they keep `exactPublishedReview`.
 */
export function landedPublishedReview(
    review: RemotePublishedReview,
    document: ReviewDocument,
    head: string,
    actorNodeId: string,
    liveHead: string
): boolean {
    if (exactPublishedReview(review, document, head, actorNodeId)) {
        return true;
    }
    return actorNodeId === REVIEWER_BOT_NODE_ID && dismissedApprovalCopy(review, document, head, actorNodeId, liveHead);
}

/**
 * The match a recorded publication's replay applies: `exactPublishedReview`, or
 * `landedPublishedReview` when recovery supplies the pull request's live head (#5046).
 */
export function recordedReviewStands(
    remote: RemotePublishedReview,
    document: ReviewDocument,
    head: string,
    actorNodeId: string,
    recoveryLiveHead: string | undefined
): boolean {
    if (recoveryLiveHead === undefined) {
        return exactPublishedReview(remote, document, head, actorNodeId);
    }
    return landedPublishedReview(remote, document, head, actorNodeId, recoveryLiveHead);
}
