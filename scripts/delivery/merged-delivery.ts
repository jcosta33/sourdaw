import { fail, PR_STATE } from '../prContract.ts';

import {
    type DeliveryPort,
    type DeliveryReceiptComment,
    type PersistedPreparedPostMergeValidation,
    type PullRequestSnapshot,
    type StackedPullRequest,
    type TrackerCompletionPort,
} from './contracts.ts';
import {
    persistMergeAuthorizedDeliveryReceiptAuthority,
    persistTerminalDeliveryReceiptAuthority,
} from './delivery-receipt-authority.ts';
import {
    ensureDeliveryReceipt,
    provenDeliveryReceiptComments,
    readPersistedMergedRecoveryReceipt,
} from './delivery-receipt-recovery.ts';
import { assertDeliveryReceiptForHead, deliveryReceiptsForHead } from './delivery-receipt-state.ts';
import {
    persistedPreparedPostMergeValidation,
    trackerCompletionTarget,
    validateBaseBranch,
    validateFreshMerger,
    validateHistoricalMerger,
} from './delivery-validation.ts';
import { type CiAdmissionMode } from './gate-validation.ts';

import type { DeliveryReceiptPayload } from '../deliveryReceipt.ts';

export function retargetDependents(dependents: StackedPullRequest[], baseBranch: string, port: DeliveryPort): void {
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

export function retargetAllRemainingDependents(
    headRefName: string,
    baseRefName: string,
    deliveringNumber: number,
    port: DeliveryPort,
    alreadyRetargeted: Iterable<number> = []
): void {
    const retargeted = new Set<number>(alreadyRetargeted);
    for (;;) {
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

export function completeIssueAfterMerge(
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

export function squashCommitTitle(pullRequest: Pick<PullRequestSnapshot, 'number' | 'title'>): string {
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

export function deliverAlreadyMergedPullRequest(
    number: number,
    rawInitial: PullRequestSnapshot,
    initial: PullRequestSnapshot,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    ciAdmissionMode: CiAdmissionMode
): string {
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
        if (receiptsForHead.length > 0) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
        remaining = port.dependents(initial.headRefName).filter((candidate) => candidate.number !== number);
        const target = trackerCompletionTarget(initial);
        if (remaining.length === 0 && target === undefined) {
            port.log(`PR #${number} was already merged; repaired 0 remaining dependent(s)`);
            return initial.headRefOid;
        }
        if (target !== undefined) {
            assertClosingTargetBoundToMergeCommit(initial, target, port);
        }
        recoveryPostMergeValidation = persistedPreparedPostMergeValidation(initial, target);
        receipt = ensureDeliveryReceipt(initial, target, port, ciAdmissionMode);
        receiptPayload = assertDeliveryReceiptForHead(receipt, initial);
        persistMergeAuthorizedDeliveryReceiptAuthority(number, receipt, recoveryPostMergeValidation, port);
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
    return initial.headRefOid;
}
