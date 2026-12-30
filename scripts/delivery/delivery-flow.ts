import { validateLintLedgerCrossing } from '../deliverLedgerMeasurement.ts';
import {
    assertManualTestReportForHead,
    type DeliveryReceiptPayload,
    type ManualTestReport,
} from '../deliveryReceipt.ts';
import { observeDeliveryPair, type DeliveryPair } from '../deliveryRemoteInspection.ts';
import { fail, PR_STATE } from '../prContract.ts';

import {
    type CurrentPersistedPreparedDeliveryReceiptAuthority,
    DeliveryMergeRejectedError,
    type DeliveryPort,
    type DeliveryReceiptComment,
    type PersistedDeliveryReceiptAuthority,
    type PersistedPreparedPostMergeValidation,
    type PullRequestSnapshot,
    type StackedPullRequest,
    type TrackerCompletionPort,
} from './contracts.ts';
import {
    persistMergeAuthorizedDeliveryReceiptAuthority,
    persistTerminalDeliveryReceiptAuthority,
    preparedDeliveryReceiptAuthority,
    releaseStaleFrozenDeliveryReceiptAuthorityBeforeOpenRetry,
    resolveFinalSnapshotWithRestorablePreparedAuthority,
    restoreDeliveryReceiptAuthorityBeforeClosedRetry,
    restorePreArmedDeliveryReceiptAuthority,
    shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation,
    tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure,
    withRestorablePreArmedDeliveryReceiptAuthority,
} from './delivery-receipt-authority.ts';
import {
    ensureDeliveryReceipt,
    provenDeliveryReceiptComments,
    readPersistedMergedRecoveryReceipt,
    readStableExactDeliveryReceipt,
    validateStableDeliveryReceipt,
} from './delivery-receipt-recovery.ts';
import {
    assertCanonicalDeliveryReceipt,
    assertDeliveryReceiptForHead,
    deliveryReceiptsForHead,
    persistPreparedDeliveryReceiptAuthority,
} from './delivery-receipt-state.ts';
import {
    persistedPreparedPostMergeValidation,
    trackerCompletionTarget,
    validateBaseBranch,
    validateDeliveryAuthorization,
    validateFreshMerger,
    validateHistoricalMerger,
    validatePostMergeSnapshot,
    validateReceiptPayloadAgainstPreparedPostMergeValidation,
    validateReview,
    validateStableTrackerTarget,
} from './delivery-validation.ts';
import {
    ACTIVE_CI_ADMISSION_MODE,
    type CiAdmissionMode,
    resolveStructuralMergeability,
    validatePullRequest,
    validateStablePullRequest,
} from './gate-validation.ts';

type OpenDeliveryPreparation = {
    authorityBeforeFinalFetchArming: PersistedDeliveryReceiptAuthority | undefined;
    dependents: StackedPullRequest[];
    finalFetchArmedAuthority: CurrentPersistedPreparedDeliveryReceiptAuthority;
    initialTrackerTarget: number | undefined;
    preparedPostMergeValidation: PersistedPreparedPostMergeValidation;
    pair: DeliveryPair;
    receipt: DeliveryReceiptComment;
    receiptPayload: DeliveryReceiptPayload;
};

type StableFinalDelivery = {
    authorityBeforeFinalFetchArming: PersistedDeliveryReceiptAuthority | undefined;
    finalDependents: StackedPullRequest[];
    finalReceipt: DeliveryReceiptComment;
    finalReceiptPayload: DeliveryReceiptPayload;
    finalTrackerTarget: number | undefined;
    pair: DeliveryPair;
    preMergeArmedAuthority: CurrentPersistedPreparedDeliveryReceiptAuthority;
};

function validateDependent(current: PullRequestSnapshot, expected: StackedPullRequest): void {
    if (
        current.state !== PR_STATE.OPEN ||
        current.headRefOid !== expected.headRefOid ||
        current.headRefName !== expected.headRefName ||
        current.baseRefName !== expected.baseRefName
    ) {
        fail(`stacked PR #${expected.number} changed during delivery`);
    }
}

function validateDependentSet(before: StackedPullRequest[], after: StackedPullRequest[]): void {
    const beforeByNumber = new Map(before.map((dependent) => [dependent.number, dependent]));
    const afterByNumber = new Map(after.map((dependent) => [dependent.number, dependent]));
    if (beforeByNumber.size !== afterByNumber.size) {
        fail('stacked pull-request set changed during delivery');
    }
    for (const [number, expected] of beforeByNumber) {
        const current = afterByNumber.get(number);
        if (
            current === undefined ||
            current.state !== PR_STATE.OPEN ||
            current.headRefOid !== expected.headRefOid ||
            current.headRefName !== expected.headRefName ||
            current.baseRefName !== expected.baseRefName
        ) {
            fail(`stacked PR #${number} changed during delivery`);
        }
    }
}

function retargetDependents(dependents: StackedPullRequest[], baseBranch: string, port: DeliveryPort): void {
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

function retargetAllRemainingDependents(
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

function completeIssueAfterMerge(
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

function squashCommitTitle(pullRequest: Pick<PullRequestSnapshot, 'number' | 'title'>): string {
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

function deliverAlreadyMergedPullRequest(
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

function proveDeliveryPair(number: number, pair: DeliveryPair, port: DeliveryPort): void {
    validateLintLedgerCrossing(
        { number, headRefOid: pair.head },
        {
            ...port,
            lintLedgerCrossing: () => {
                const crossing = port.lintLedgerCrossing(pair);
                if (crossing.main !== pair.main) {
                    fail(`PR #${number} lint ledger proof has a different main`);
                }
                return crossing;
            },
        }
    );
}

function prepareOpenDelivery(
    number: number,
    initial: PullRequestSnapshot,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    manualTestReport?: ManualTestReport
): OpenDeliveryPreparation {
    validateBaseBranch(initial);
    const initialTrackerTarget = trackerCompletionTarget(initial);
    validatePullRequest(initial, port, ciAdmissionMode);
    const initialReview = port.reviewState(number, initial.headRefOid);
    validateReview(number, initialReview);
    validateDeliveryAuthorization(initial, initialReview, port);
    assertManualTestReportForHead(manualTestReport, initial.headRefOid);
    releaseStaleFrozenDeliveryReceiptAuthorityBeforeOpenRetry(initial, port);
    // After the review checks: a dispatch runs the approved head's code in main's scope.
    let pair = observeDeliveryPair(number, initial.headRefOid, port);
    port.fetch();
    proveDeliveryPair(number, pair, port);
    const beforeReceipt = observeDeliveryPair(number, initial.headRefOid, port);
    if (beforeReceipt.main !== pair.main) {
        port.fetch();
        proveDeliveryPair(number, beforeReceipt, port);
        pair = beforeReceipt;
        if (observeDeliveryPair(number, initial.headRefOid, port).main !== pair.main) {
            fail(`PR #${number} main continued advancing during proof`);
        }
    }

    const dependents = port.dependents(initial.headRefName).filter((candidate) => candidate.number !== number);
    if (dependents.length > 0 && port.repositoryDeletesMergedBranches()) {
        fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
    }
    port.log(`review size: ${initial.changedFiles} file(s), +${initial.additions}/-${initial.deletions}`);

    const receipt = ensureDeliveryReceipt(initial, initialTrackerTarget, port, ciAdmissionMode, manualTestReport);
    const receiptPayload = assertDeliveryReceiptForHead(receipt, initial);
    const preparedPostMergeValidation = persistedPreparedPostMergeValidation(initial, initialTrackerTarget);
    const authorityBeforeFinalFetchArming = port.readDeliveryReceiptAuthority(number);
    const finalFetchArmedAuthority = preparedDeliveryReceiptAuthority(receipt, preparedPostMergeValidation);
    persistPreparedDeliveryReceiptAuthority(number, receipt, port, preparedPostMergeValidation);
    return {
        authorityBeforeFinalFetchArming,
        dependents,
        finalFetchArmedAuthority,
        initialTrackerTarget,
        pair,
        preparedPostMergeValidation,
        receipt,
        receiptPayload,
    };
}

function deliverMergedDuringDelivery(
    number: number,
    finalSnapshot: PullRequestSnapshot,
    prepared: OpenDeliveryPreparation,
    port: DeliveryPort,
    tracker: TrackerCompletionPort
): string {
    validateFreshMerger(finalSnapshot);
    validatePostMergeSnapshot(prepared.preparedPostMergeValidation, finalSnapshot, number);
    const recoveredReceipt = readStableExactDeliveryReceipt(finalSnapshot, port, prepared.receipt.id);
    const recoveredPayload = assertCanonicalDeliveryReceipt(recoveredReceipt, finalSnapshot, prepared.receiptPayload);
    validateReceiptPayloadAgainstPreparedPostMergeValidation(
        number,
        recoveredPayload,
        prepared.preparedPostMergeValidation,
        'delivery'
    );
    validateStableDeliveryReceipt(number, prepared.receiptPayload, recoveredPayload);
    persistMergeAuthorizedDeliveryReceiptAuthority(
        number,
        recoveredReceipt,
        prepared.preparedPostMergeValidation,
        port
    );
    const finalDependents = port
        .dependents(finalSnapshot.headRefName)
        .filter((candidate) => candidate.number !== number);
    validateDependentSet(prepared.dependents, finalDependents);
    for (const dependent of finalDependents) {
        validateDependent(port.pullRequest(dependent.number), dependent);
    }
    retargetDependents(finalDependents, finalSnapshot.baseRefName, port);
    retargetAllRemainingDependents(
        finalSnapshot.headRefName,
        finalSnapshot.baseRefName,
        number,
        port,
        finalDependents.map((dependent) => dependent.number)
    );
    completeIssueAfterMerge(number, recoveredPayload.closingIssue, tracker);
    persistTerminalDeliveryReceiptAuthority(number, recoveredReceipt, prepared.preparedPostMergeValidation, port);
    port.log(`PR #${number} became merged during delivery; repaired ${finalDependents.length} dependent(s)`);
    return finalSnapshot.headRefOid;
}

function prepareFinalDeliveryAfterFetch(
    number: number,
    initial: PullRequestSnapshot,
    finalSnapshot: PullRequestSnapshot,
    prepared: OpenDeliveryPreparation,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    manualTestReport?: ManualTestReport
): StableFinalDelivery {
    restorePreArmedDeliveryReceiptAuthority(
        number,
        prepared.authorityBeforeFinalFetchArming,
        prepared.finalFetchArmedAuthority,
        port
    );
    const finalTrackerTarget = trackerCompletionTarget(finalSnapshot);
    validateStableTrackerTarget(number, prepared.initialTrackerTarget, finalTrackerTarget);
    validateStablePullRequest(initial, finalSnapshot);
    validatePullRequest(finalSnapshot, port, ciAdmissionMode);
    validateBaseBranch(finalSnapshot);
    const finalReview = port.reviewState(number, finalSnapshot.headRefOid);
    validateReview(number, finalReview);
    validateDeliveryAuthorization(finalSnapshot, finalReview, port);
    const finalPair = observeDeliveryPair(number, finalSnapshot.headRefOid, port);
    if (finalPair.main !== prepared.pair.main) {
        port.fetch();
    }
    proveDeliveryPair(number, finalPair, port);
    const finalDependents = port
        .dependents(finalSnapshot.headRefName)
        .filter((candidate) => candidate.number !== number);
    validateDependentSet(prepared.dependents, finalDependents);
    for (const dependent of finalDependents) {
        validateDependent(port.pullRequest(dependent.number), dependent);
    }

    const finalReceipt = ensureDeliveryReceipt(
        finalSnapshot,
        finalTrackerTarget,
        port,
        ciAdmissionMode,
        manualTestReport
    );
    const finalReceiptPayload = assertDeliveryReceiptForHead(finalReceipt, finalSnapshot);
    const preMergeArmedAuthority = preparedDeliveryReceiptAuthority(
        finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget)
    );
    persistPreparedDeliveryReceiptAuthority(number, finalReceipt, port, preMergeArmedAuthority.postMergeValidation);
    return {
        authorityBeforeFinalFetchArming: prepared.authorityBeforeFinalFetchArming,
        finalDependents,
        finalReceipt,
        finalReceiptPayload,
        finalTrackerTarget,
        pair: finalPair,
        preMergeArmedAuthority,
    };
}

function prepareStableFinalDelivery(
    number: number,
    initial: PullRequestSnapshot,
    finalSnapshot: PullRequestSnapshot,
    prepared: OpenDeliveryPreparation,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    manualTestReport?: ManualTestReport
): StableFinalDelivery {
    return withRestorablePreArmedDeliveryReceiptAuthority(
        number,
        prepared.authorityBeforeFinalFetchArming,
        prepared.finalFetchArmedAuthority,
        port,
        () => shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(finalSnapshot),
        () =>
            prepareFinalDeliveryAfterFetch(
                number,
                initial,
                finalSnapshot,
                prepared,
                port,
                ciAdmissionMode,
                manualTestReport
            )
    );
}

function finishOpenDelivery(
    number: number,
    finalSnapshot: PullRequestSnapshot,
    finalDelivery: StableFinalDelivery,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    markRemoteMutationKnownAbsent?: () => void
): string {
    const preMergeDependents = port
        .dependents(finalSnapshot.headRefName)
        .filter((candidate) => candidate.number !== number);
    const hasDependents = finalDelivery.finalDependents.length > 0 || preMergeDependents.length > 0;
    if (hasDependents && port.repositoryDeletesMergedBranches()) {
        fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
    }
    try {
        port.merge(
            number,
            finalDelivery.pair,
            hasDependents,
            squashCommitTitle(finalSnapshot),
            finalSnapshot.body ?? ''
        );
    } catch (error) {
        if (error instanceof DeliveryMergeRejectedError) {
            if (error.certainty === 'definitive-no-merge') {
                markRemoteMutationKnownAbsent?.();
            }
            tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure(
                number,
                finalDelivery.authorityBeforeFinalFetchArming,
                finalDelivery.preMergeArmedAuthority,
                port
            );
        }
        throw error;
    }
    const mergedSnapshot = port.pullRequest(number);
    validateFreshMerger(mergedSnapshot);
    validatePostMergeSnapshot(
        persistedPreparedPostMergeValidation(finalSnapshot, finalDelivery.finalTrackerTarget),
        mergedSnapshot,
        number
    );
    persistMergeAuthorizedDeliveryReceiptAuthority(
        number,
        finalDelivery.finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalDelivery.finalTrackerTarget),
        port
    );
    retargetDependents(finalDelivery.finalDependents, finalSnapshot.baseRefName, port);
    retargetAllRemainingDependents(
        finalSnapshot.headRefName,
        finalSnapshot.baseRefName,
        number,
        port,
        finalDelivery.finalDependents.map((dependent) => dependent.number)
    );
    completeIssueAfterMerge(number, finalDelivery.finalReceiptPayload.closingIssue, tracker);
    persistTerminalDeliveryReceiptAuthority(
        number,
        finalDelivery.finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalDelivery.finalTrackerTarget),
        port
    );
    return mergedSnapshot.headRefOid;
}

function deliverOpenPullRequest(
    number: number,
    initial: PullRequestSnapshot,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    ciAdmissionMode: CiAdmissionMode,
    markRemoteMutationKnownAbsent?: () => void,
    manualTestReport?: ManualTestReport
): string {
    const prepared = prepareOpenDelivery(number, initial, port, ciAdmissionMode, manualTestReport);
    const finalSnapshot = resolveFinalSnapshotWithRestorablePreparedAuthority(
        number,
        prepared.authorityBeforeFinalFetchArming,
        prepared.finalFetchArmedAuthority,
        port
    );
    if (finalSnapshot.state === PR_STATE.MERGED) {
        return deliverMergedDuringDelivery(number, finalSnapshot, prepared, port, tracker);
    }
    const finalDelivery = prepareStableFinalDelivery(
        number,
        initial,
        finalSnapshot,
        prepared,
        port,
        ciAdmissionMode,
        manualTestReport
    );
    return finishOpenDelivery(number, finalSnapshot, finalDelivery, port, tracker, markRemoteMutationKnownAbsent);
}

function deliverPullRequestWithCiAdmission(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    ciAdmissionMode: CiAdmissionMode,
    markRemoteMutationKnownAbsent?: () => void,
    manualTestReport?: ManualTestReport
): string {
    port.fetch();
    const rawInitial = port.pullRequest(number);
    if (rawInitial.state === PR_STATE.CLOSED) {
        restoreDeliveryReceiptAuthorityBeforeClosedRetry(number, port);
    }
    const initial = resolveStructuralMergeability(rawInitial, port);
    if (initial.state === PR_STATE.CLOSED) {
        restoreDeliveryReceiptAuthorityBeforeClosedRetry(number, port);
    }
    if (initial.state === PR_STATE.MERGED) {
        return deliverAlreadyMergedPullRequest(number, rawInitial, initial, port, tracker, ciAdmissionMode);
    }
    return deliverOpenPullRequest(
        number,
        initial,
        port,
        tracker,
        ciAdmissionMode,
        markRemoteMutationKnownAbsent,
        manualTestReport
    );
}

export function deliverPullRequest(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    markRemoteMutationKnownAbsent?: () => void,
    manualTestReport?: ManualTestReport
): string {
    return deliverPullRequestWithCiAdmission(
        number,
        port,
        tracker,
        ACTIVE_CI_ADMISSION_MODE,
        markRemoteMutationKnownAbsent,
        manualTestReport
    );
}

/** Retained as the snapshot-backed cutover path if CI becomes merge-authoritative again. */
export function deliverPullRequestWithRequiredCi(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    markRemoteMutationKnownAbsent?: () => void,
    manualTestReport?: ManualTestReport
): void {
    deliverPullRequestWithCiAdmission(
        number,
        port,
        tracker,
        'required',
        markRemoteMutationKnownAbsent,
        manualTestReport
    );
}
