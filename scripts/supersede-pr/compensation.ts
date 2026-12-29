import { fail, PR_STATE } from '../prContract.ts';
import {
    type IssueComment,
    type PullRequestCloseReceipt,
    type SupersedePullRequestPort,
    type SupersededPullRequest,
} from '../supersedePullRequestGh.ts';
import { staleRecoveryCompensationNote } from '../supersedeStaleLineageRecovery.ts';

import { type CommentTransaction } from './contracts.ts';
import { hasExpectedComment, requireOneOrMoreCommentMarker } from './markers.ts';
import { errorMessage } from './validators.ts';

export class VerifiedSupersessionCompensationError extends Error {
    readonly refusal: unknown;

    constructor(refusal: unknown) {
        super(errorMessage(refusal), { cause: refusal });
        this.refusal = refusal;
    }
}

export function compensateSupersession(
    number: number,
    before: SupersededPullRequest,
    transaction: CommentTransaction,
    closeAttempted: boolean,
    closeReceipt: PullRequestCloseReceipt | undefined,
    staleDeletionAttempted: boolean,
    port: SupersedePullRequestPort,
    original: unknown
): never {
    const failures: string[] = [];
    let current: SupersededPullRequest | undefined;
    attempt(failures, 'inspect ambiguous supersession transaction', () => {
        current = port.inspect(number);
    });
    if (current === undefined) {
        failures.push('cannot determine ambiguous supersession transaction state');
    } else {
        const stateMayHaveMutated = closeReceipt !== undefined || closeAttempted || staleDeletionAttempted;
        const note = staleRecoveryCompensationNote(
            closeReceipt !== undefined || closeAttempted,
            staleDeletionAttempted
        );
        const unverified = transaction.attempts > transaction.created.length;
        if (note !== null) {
            failures.push(note);
        }
        if (!stateMayHaveMutated && current.state === PR_STATE.CLOSED && transaction.created.length > 0) {
            deleteCreatedNoncanonicalComments(current.comments, transaction, port, failures);
        } else if (unverified) {
            failures.push('ambiguous supersession comment mutation; refusing to delete an unverified comment');
        } else if (transaction.created.length > 0 && !stateMayHaveMutated && current.state === before.state) {
            deleteCreatedComments(current.comments, transaction, port, failures);
        }
    }
    if (
        current !== undefined &&
        compensationIsVerified(
            number,
            before,
            transaction,
            current,
            closeAttempted,
            staleDeletionAttempted,
            port,
            failures
        )
    ) {
        throw new VerifiedSupersessionCompensationError(original);
    }
    throwWithCompensation(original, failures);
}

function compensationIsVerified(
    number: number,
    before: SupersededPullRequest,
    transaction: CommentTransaction,
    current: SupersededPullRequest,
    closeAttempted: boolean,
    staleDeletionAttempted: boolean,
    port: SupersedePullRequestPort,
    failures: string[]
): boolean {
    if (
        current.state !== before.state ||
        closeAttempted ||
        staleDeletionAttempted ||
        transaction.attempts !== transaction.created.length
    ) {
        return false;
    }
    attempt(failures, 'verify supersession compensation', () => {
        const verified = port.inspect(number);
        const createdRemains = transaction.created.some((created) =>
            verified.comments.some((comment) => comment.id === created.id)
        );
        if (verified.state !== before.state || !sameCommentIds(verified.comments, before.comments) || createdRemains) {
            fail(`PR #${number} compensation was not verified`);
        }
    });
    return failures.length === 0;
}

function sameCommentIds(left: IssueComment[], right: IssueComment[]): boolean {
    if (left.length !== right.length) {
        return false;
    }
    const ids = new Set(left.map((comment) => comment.id));
    return ids.size === right.length && right.every((comment) => ids.has(comment.id));
}

export function throwWithCompensation(original: unknown, failures: string[]): never {
    const message = errorMessage(original);
    if (failures.length > 0) {
        throw new Error(`${message}; compensation failed: ${failures.join('; ')}`, { cause: original });
    }
    if (original instanceof Error) {
        throw original;
    }
    throw new Error(message);
}

function attempt(failures: string[], label: string, operation: () => void): void {
    try {
        operation();
    } catch (error) {
        failures.push(`${label}: ${errorMessage(error)}`);
    }
}

/** Deletes this invocation's noncanonical markers once another invocation has closed the pull request. */
function deleteCreatedNoncanonicalComments(
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    failures: string[]
): void {
    for (const created of transaction.created) {
        let canonical: IssueComment;
        try {
            canonical = requireOneOrMoreCommentMarker(comments, created.spec, transaction.markers, 0);
        } catch (error) {
            failures.push(`inspect concurrent supersession markers: ${errorMessage(error)}`);
            return;
        }
        if (canonical.id === created.id || !hasExpectedComment(comments, created.id, created.spec.body)) {
            failures.push("concurrent closure retained this invocation's canonical or unverified supersession comment");
            return;
        }
        attempt(failures, 'delete noncanonical supersession comment', () => port.deleteComment(created.id));
    }
}

/** Every acknowledged marker must be observed exact before deletion can account for it. */
function deleteCreatedComments(
    comments: IssueComment[],
    transaction: CommentTransaction,
    port: SupersedePullRequestPort,
    failures: string[]
): void {
    const altered = transaction.created.filter(
        (created) =>
            comments.some((comment) => comment.id === created.id) &&
            !hasExpectedComment(comments, created.id, created.spec.body)
    );
    if (altered.length > 0) {
        failures.push(`${altered.length} created supersession marker(s) are no longer exact; refusing to roll back`);
        return;
    }
    const missing = transaction.created.filter((created) => !comments.some((comment) => comment.id === created.id));
    if (missing.length > 0) {
        failures.push(
            `${missing.length} acknowledged supersession marker(s) are missing from observation; rollback remains unverified`
        );
    }
    for (const created of transaction.created) {
        if (hasExpectedComment(comments, created.id, created.spec.body)) {
            attempt(failures, 'delete supersession comment', () => port.deleteComment(created.id));
        }
    }
}
