import { parseDeliveryReceipt, receiptHasReport } from '../deliveryReceipt.ts';
import { fail, PR_STATE } from '../prContract.ts';

import {
    type CurrentPersistedDeliveryReceiptAuthority,
    type CurrentPersistedMergeRecoveredDeliveryReceiptAuthority,
    type CurrentPersistedPreparedDeliveryReceiptAuthority,
    type CurrentPersistedReleasedDeliveryReceiptAuthority,
    type DeliveryPort,
    type DeliveryReceiptComment,
    type PersistedDeliveryReceiptAuthority,
    type PersistedPreparedPostMergeValidation,
    type PullRequestSnapshot,
} from './contracts.ts';
import {
    exactDeliveryReceiptAuthorityExpectation,
    isFrozenPersistedDeliveryReceiptAuthority,
    persistDeliveryReceiptAuthority,
    samePersistedDeliveryReceiptAuthority,
    samePreparedPostMergeValidation,
} from './delivery-receipt-state.ts';
import { persistedPreparedPostMergeValidation, trackerCompletionTarget } from './delivery-validation.ts';
import {
    refreshStructuralMergeability,
    resolveStructuralMergeability,
    validateStructuralMergeability,
} from './gate-validation.ts';

function releasedDeliveryReceiptAuthority(
    authority: Pick<CurrentPersistedDeliveryReceiptAuthority, 'receiptId' | 'receiptBody'>
): CurrentPersistedReleasedDeliveryReceiptAuthority {
    const released: CurrentPersistedReleasedDeliveryReceiptAuthority = {
        phase: 'released',
        receiptId: authority.receiptId,
    };
    if (authority.receiptBody !== undefined) {
        released.receiptBody = authority.receiptBody;
    }
    return released;
}

export function preparedDeliveryReceiptAuthority(
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation?: PersistedPreparedPostMergeValidation
): CurrentPersistedPreparedDeliveryReceiptAuthority {
    const prepared: CurrentPersistedPreparedDeliveryReceiptAuthority = {
        phase: 'prepared',
        receiptId: receipt.id,
        receiptBody: receipt.body,
    };
    if (postMergeValidation !== undefined) {
        prepared.postMergeValidation = postMergeValidation;
    }
    return prepared;
}

export function restorePreArmedDeliveryReceiptAuthority(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    const current = port.readDeliveryReceiptAuthority(number);
    if (!samePersistedDeliveryReceiptAuthority(current, armed)) {
        return;
    }
    if (beforeArming === undefined || beforeArming.phase === 'legacy') {
        port.clearDeliveryReceiptAuthority(number, exactDeliveryReceiptAuthorityExpectation(current));
        return;
    }
    if (samePersistedDeliveryReceiptAuthority(current, beforeArming)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, beforeArming, exactDeliveryReceiptAuthorityExpectation(current));
}

function replacePersistedDeliveryReceiptAuthorityIfUnchanged(
    number: number,
    expectedCurrent: CurrentPersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    if (samePersistedDeliveryReceiptAuthority(expectedCurrent, next)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, next, exactDeliveryReceiptAuthorityExpectation(expectedCurrent));
}

function frozenDeliveryReceiptAuthorityHead(
    number: number,
    authority: CurrentPersistedDeliveryReceiptAuthority
): string | undefined {
    if (authority.phase === 'prepared' && authority.postMergeValidation !== undefined) {
        return authority.postMergeValidation.headRefOid;
    }
    if (authority.receiptBody === undefined) {
        return undefined;
    }
    const payload = parseDeliveryReceipt(authority.receiptBody);
    if (payload === undefined || payload.schemaVersion === 1) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    return payload.head;
}

function samePreparedDeliveryInputsForOpenRetry(
    pullRequest: PullRequestSnapshot,
    authority: CurrentPersistedPreparedDeliveryReceiptAuthority
): boolean {
    if (authority.postMergeValidation === undefined) {
        return false;
    }
    return samePreparedPostMergeValidation(
        authority.postMergeValidation,
        persistedPreparedPostMergeValidation(pullRequest, trackerCompletionTarget(pullRequest))
    );
}

export function releaseStaleFrozenDeliveryReceiptAuthorityBeforeOpenRetry(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort
): void {
    const current = port.readDeliveryReceiptAuthority(pullRequest.number);
    if (!isFrozenPersistedDeliveryReceiptAuthority(current)) {
        return;
    }
    if (current.phase === 'prepared' && current.postMergeValidation !== undefined) {
        if (samePreparedDeliveryInputsForOpenRetry(pullRequest, current) && receiptHasReport(current.receiptBody)) {
            return;
        }
        replacePersistedDeliveryReceiptAuthorityIfUnchanged(
            pullRequest.number,
            current,
            releasedDeliveryReceiptAuthority(current),
            port
        );
        return;
    }
    const frozenHead = frozenDeliveryReceiptAuthorityHead(pullRequest.number, current);
    if (frozenHead === undefined || frozenHead === pullRequest.headRefOid) {
        return;
    }
    replacePersistedDeliveryReceiptAuthorityIfUnchanged(
        pullRequest.number,
        current,
        releasedDeliveryReceiptAuthority(current),
        port
    );
}

export function shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(
    pullRequest: PullRequestSnapshot
): boolean {
    return (
        pullRequest.state === PR_STATE.CLOSED ||
        (pullRequest.state === PR_STATE.OPEN && pullRequest.mergeable !== 'UNKNOWN')
    );
}

export function restoreDeliveryReceiptAuthorityBeforeClosedRetry(number: number, port: DeliveryPort): void {
    const current = port.readDeliveryReceiptAuthority(number);
    if (current?.phase === 'legacy') {
        persistDeliveryReceiptAuthority(number, { phase: 'released', receiptId: current.receiptId }, port);
        return;
    }
    if (current?.phase !== 'prepared' || current.postMergeValidation === undefined) {
        return;
    }
    const beforeArming = releasedDeliveryReceiptAuthority(current);
    restorePreArmedDeliveryReceiptAuthority(number, beforeArming, current, port);
}

export function withRestorablePreArmedDeliveryReceiptAuthority<Result>(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort,
    shouldRestore: () => boolean,
    run: () => Result
): Result {
    try {
        return run();
    } catch (error) {
        if (shouldRestore()) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
        }
        throw error;
    }
}

type StructuralMergeabilityRecovery = { status: 'observed'; snapshot: PullRequestSnapshot } | { status: 'unavailable' };

function recoverStructuralMergeability(port: DeliveryPort, number: number): StructuralMergeabilityRecovery {
    try {
        return {
            status: 'observed',
            snapshot: resolveStructuralMergeability(port.pullRequest(number), port),
        };
    } catch {
        return { status: 'unavailable' };
    }
}

function restoreAfterFinalObservation(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort,
    latestObserved: PullRequestSnapshot | undefined
): void {
    if (
        latestObserved !== undefined &&
        shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(latestObserved)
    ) {
        restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
    }
}

export function resolveFinalSnapshotWithRestorablePreparedAuthority(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): PullRequestSnapshot {
    let latestDefinitiveUnmerged: PullRequestSnapshot | undefined;
    let sawFinalSnapshot = false;

    try {
        port.fetch();
        const initial = port.pullRequest(number);
        sawFinalSnapshot = true;
        if (shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(initial)) {
            latestDefinitiveUnmerged = initial;
        }
        const finalSnapshot = refreshStructuralMergeability(initial, port, (pullRequest) => {
            if (shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(pullRequest)) {
                latestDefinitiveUnmerged = pullRequest;
            }
        });
        if (finalSnapshot.state !== PR_STATE.MERGED) {
            validateStructuralMergeability(finalSnapshot);
        }
        return finalSnapshot;
    } catch (error) {
        if (!sawFinalSnapshot) {
            const recovery = recoverStructuralMergeability(port, number);
            if (
                recovery.status === 'observed' &&
                shouldRestorePreArmedDeliveryReceiptAuthorityAfterFinalObservation(recovery.snapshot)
            ) {
                latestDefinitiveUnmerged = recovery.snapshot;
            }
        }
        if (latestDefinitiveUnmerged !== undefined) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
        }
        throw error;
    }
}

export function tryRestorePreArmedDeliveryReceiptAuthorityAfterMergeFailure(
    number: number,
    beforeArming: PersistedDeliveryReceiptAuthority | undefined,
    armed: CurrentPersistedPreparedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    let latestObserved: PullRequestSnapshot | undefined;
    try {
        port.fetch();
        const raw = port.pullRequest(number);
        latestObserved = raw;
        if (raw.state === PR_STATE.MERGED) {
            return;
        }
        if (raw.state === PR_STATE.CLOSED) {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
            return;
        }
        if (raw.state !== PR_STATE.OPEN) {
            return;
        }
        const current = refreshStructuralMergeability(raw, port, (pullRequest) => {
            latestObserved = pullRequest;
        });
        latestObserved = current;
        if (current.state === PR_STATE.MERGED) {
            return;
        }
        if (current.state === PR_STATE.OPEN && current.mergeable === 'CONFLICTING') {
            restorePreArmedDeliveryReceiptAuthority(number, beforeArming, armed, port);
            return;
        }
        if (current.state !== PR_STATE.OPEN && current.state !== PR_STATE.CLOSED) {
            return;
        }
    } catch {
        restoreAfterFinalObservation(number, beforeArming, armed, port, latestObserved);
        return;
    }
    restoreAfterFinalObservation(number, beforeArming, armed, port, latestObserved);
}

export function persistMergeAuthorizedDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation: PersistedPreparedPostMergeValidation | undefined,
    port: DeliveryPort
): void {
    const authority: CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = {
        phase: 'merge-authorized',
        receiptId: receipt.id,
        receiptBody: receipt.body,
    };
    if (postMergeValidation !== undefined) {
        authority.postMergeValidation = postMergeValidation;
    }
    persistDeliveryReceiptAuthority(number, authority, port);
}

export function persistTerminalDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    postMergeValidation: PersistedPreparedPostMergeValidation | undefined,
    port: DeliveryPort
): void {
    const authority: CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = {
        phase: 'terminal',
        receiptId: receipt.id,
        receiptBody: receipt.body,
    };
    if (postMergeValidation !== undefined) {
        authority.postMergeValidation = postMergeValidation;
    }
    persistDeliveryReceiptAuthority(number, authority, port);
}
