import {
    assertManualTestReportForHead,
    type DeliveryReceiptPayload,
    type ManualTestReport,
} from '../deliveryReceipt.ts';
import { fail, PR_STATE } from '../prContract.ts';

import {
    type CurrentPersistedPreparedDeliveryReceiptAuthority,
    DeliveryMergeRejectedError,
    type DeliveryPair,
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
    readStableExactDeliveryReceipt,
    validateStableDeliveryReceipt,
} from './delivery-receipt-recovery.ts';
import {
    assertCanonicalDeliveryReceipt,
    assertDeliveryReceiptForHead,
    persistPreparedDeliveryReceiptAuthority,
} from './delivery-receipt-state.ts';
import {
    persistedPreparedPostMergeValidation,
    trackerCompletionTarget,
    validateBaseBranch,
    validateDeliveryAuthorization,
    validateFreshMerger,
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
import { createMainProof, type MainProof } from './main-proof.ts';
import {
    completeIssueAfterMerge,
    deliverAlreadyMergedPullRequest,
    retargetAllRemainingDependents,
    retargetDependents,
    squashCommitTitle,
} from './merged-delivery.ts';

type OpenDeliveryPreparation = {
    authorityBeforeFinalFetchArming: PersistedDeliveryReceiptAuthority | undefined;
    dependents: StackedPullRequest[];
    finalFetchArmedAuthority: CurrentPersistedPreparedDeliveryReceiptAuthority;
    followsEarlierRound: boolean;
    initialTrackerTarget: number | undefined;
    manualTestReport: ManualTestReport | undefined;
    preparedPostMergeValidation: PersistedPreparedPostMergeValidation;
    receipt: DeliveryReceiptComment;
    receiptPayload: DeliveryReceiptPayload;
};

type StableFinalDelivery = {
    authorityBeforeFinalFetchArming: PersistedDeliveryReceiptAuthority | undefined;
    finalDependents: StackedPullRequest[];
    finalReceipt: DeliveryReceiptComment;
    finalReceiptPayload: DeliveryReceiptPayload;
    finalTrackerTarget: number | undefined;
    hasDependents: boolean;
    pair: DeliveryPair;
    preMergeArmedAuthority: CurrentPersistedPreparedDeliveryReceiptAuthority;
};

/** What a round leaves for the next one: the authority it left armed and the receipt that names. */
type CarriedRound = Pick<OpenDeliveryPreparation, 'finalFetchArmedAuthority' | 'receipt' | 'receiptPayload'>;

type FinalRound = { kind: 'ready'; delivery: StableFinalDelivery } | { kind: 'main-moved'; carried: CarriedRound };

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

function prepareOpenDelivery(
    number: number,
    initial: PullRequestSnapshot,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    mainProof: MainProof,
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
    mainProof.proveLiveMain();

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
        followsEarlierRound: false,
        initialTrackerTarget,
        manualTestReport,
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

function prepareFinalDelivery(
    number: number,
    initial: PullRequestSnapshot,
    finalSnapshot: PullRequestSnapshot,
    prepared: OpenDeliveryPreparation,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    mainProof: MainProof
): FinalRound {
    // After an earlier round the armed record stays, so the receipt it names is reused, not posted again.
    if (!prepared.followsEarlierRound) {
        restorePreArmedDeliveryReceiptAuthority(
            number,
            prepared.authorityBeforeFinalFetchArming,
            prepared.finalFetchArmedAuthority,
            port
        );
    }
    const finalTrackerTarget = trackerCompletionTarget(finalSnapshot);
    validateStableTrackerTarget(number, prepared.initialTrackerTarget, finalTrackerTarget);
    validateStablePullRequest(initial, finalSnapshot);
    validatePullRequest(finalSnapshot, port, ciAdmissionMode);
    validateBaseBranch(finalSnapshot);
    const finalReview = port.reviewState(number, finalSnapshot.headRefOid);
    validateReview(number, finalReview);
    validateDeliveryAuthorization(finalSnapshot, finalReview, port);
    const finalDependents = port
        .dependents(finalSnapshot.headRefName)
        .filter((candidate) => candidate.number !== number);
    validateDependentSet(prepared.dependents, finalDependents);
    for (const dependent of finalDependents) {
        validateDependent(port.pullRequest(dependent.number), dependent);
    }

    const report = prepared.manualTestReport;
    const finalReceipt = ensureDeliveryReceipt(finalSnapshot, finalTrackerTarget, port, ciAdmissionMode, report);
    const finalReceiptPayload = assertDeliveryReceiptForHead(finalReceipt, finalSnapshot);
    const preMergeArmedAuthority = preparedDeliveryReceiptAuthority(
        finalReceipt,
        persistedPreparedPostMergeValidation(finalSnapshot, finalTrackerTarget)
    );
    persistPreparedDeliveryReceiptAuthority(number, finalReceipt, port, preMergeArmedAuthority.postMergeValidation);

    // A replaced receipt changes the armed record, so a refusal from here restores from the new one.
    return withRestorablePreArmedDeliveryReceiptAuthority(
        number,
        prepared.authorityBeforeFinalFetchArming,
        preMergeArmedAuthority,
        port,
        () => shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(finalSnapshot),
        (): FinalRound => {
            const pass = mainProof.proveLiveMainOnce();
            if (pass.kind === 'main-moved') {
                const carried = {
                    finalFetchArmedAuthority: preMergeArmedAuthority,
                    receipt: finalReceipt,
                    receiptPayload: finalReceiptPayload,
                };
                return { kind: 'main-moved', carried };
            }

            const lateDependents = port
                .dependents(finalSnapshot.headRefName)
                .filter((candidate) => candidate.number !== number);
            const hasDependents = finalDependents.length > 0 || lateDependents.length > 0;
            if (hasDependents && port.repositoryDeletesMergedBranches()) {
                fail('automatic merged-branch deletion must be disabled before delivering a stacked PR');
            }
            const delivery = {
                authorityBeforeFinalFetchArming: prepared.authorityBeforeFinalFetchArming,
                finalDependents,
                finalReceipt,
                finalReceiptPayload,
                finalTrackerTarget,
                hasDependents,
                pair: pass.pair,
                preMergeArmedAuthority,
            };
            return { kind: 'ready', delivery };
        }
    );
}

function prepareStableFinalDelivery(
    number: number,
    initial: PullRequestSnapshot,
    finalSnapshot: PullRequestSnapshot,
    prepared: OpenDeliveryPreparation,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    mainProof: MainProof
): FinalRound {
    return withRestorablePreArmedDeliveryReceiptAuthority(
        number,
        prepared.authorityBeforeFinalFetchArming,
        prepared.finalFetchArmedAuthority,
        port,
        () => shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(finalSnapshot),
        () => prepareFinalDelivery(number, initial, finalSnapshot, prepared, port, ciAdmissionMode, mainProof)
    );
}

type MergeAttempt = 'merged' | 'main-moved';

/** Returns `main-moved` only when nothing was merged and another round is still allowed. */
function attemptMerge(
    number: number,
    finalSnapshot: PullRequestSnapshot,
    finalDelivery: StableFinalDelivery,
    port: DeliveryPort,
    mainProof: MainProof,
    markRemoteMutationKnownAbsent?: () => void
): MergeAttempt {
    try {
        port.merge(
            number,
            finalDelivery.pair,
            finalDelivery.hasDependents,
            squashCommitTitle(finalSnapshot),
            finalSnapshot.body ?? ''
        );
        return 'merged';
    } catch (error) {
        if (!(error instanceof DeliveryMergeRejectedError)) {
            throw error;
        }
        const mainMoved = error.certainty === 'main-moved';
        if (mainMoved && mainProof.recordRefusedMerge()) {
            return 'main-moved';
        }
        if (error.certainty === 'definitive-no-merge') {
            markRemoteMutationKnownAbsent?.();
        }
        tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure(
            number,
            finalDelivery.authorityBeforeFinalFetchArming,
            finalDelivery.preMergeArmedAuthority,
            port
        );
        if (mainMoved) {
            throw new Error(mainProof.limitRefusal(), { cause: error });
        }
        throw error;
    }
}

function completeMergedDelivery(
    number: number,
    finalSnapshot: PullRequestSnapshot,
    finalDelivery: StableFinalDelivery,
    port: DeliveryPort,
    tracker: TrackerCompletionPort
): string {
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
    const mainProof = createMainProof(number, initial.headRefOid, port);
    let prepared = prepareOpenDelivery(number, initial, port, ciAdmissionMode, mainProof, manualTestReport);

    // Each further round follows a counted move of main, so the main proof's limit ends the loop.
    for (;;) {
        const finalSnapshot = resolveFinalSnapshotWithRestorablePreparedAuthority(
            number,
            prepared.authorityBeforeFinalFetchArming,
            prepared.finalFetchArmedAuthority,
            port
        );
        if (finalSnapshot.state === PR_STATE.MERGED) {
            return deliverMergedDuringDelivery(number, finalSnapshot, prepared, port, tracker);
        }
        const round = prepareStableFinalDelivery(
            number,
            initial,
            finalSnapshot,
            prepared,
            port,
            ciAdmissionMode,
            mainProof
        );
        if (round.kind === 'main-moved') {
            prepared = { ...prepared, ...round.carried, followsEarlierRound: true };
            continue;
        }
        const finalDelivery = round.delivery;
        const attempt = attemptMerge(
            number,
            finalSnapshot,
            finalDelivery,
            port,
            mainProof,
            markRemoteMutationKnownAbsent
        );
        if (attempt === 'merged') {
            return completeMergedDelivery(number, finalSnapshot, finalDelivery, port, tracker);
        }
        prepared = {
            ...prepared,
            finalFetchArmedAuthority: finalDelivery.preMergeArmedAuthority,
            followsEarlierRound: true,
            receipt: finalDelivery.finalReceipt,
            receiptPayload: finalDelivery.finalReceiptPayload,
        };
    }
}

function deliverPullRequestWithCiAdmission(
    number: number,
    port: DeliveryPort,
    tracker: TrackerCompletionPort,
    ciAdmissionMode: CiAdmissionMode,
    markRemoteMutationKnownAbsent?: () => void,
    manualTestReport?: ManualTestReport
): string {
    port.fetch(number);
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
