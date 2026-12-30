import {
    parseDeliveryReceipt,
    sameDeliveryReceiptKey,
    sameDeliveryReceiptMode,
    sameExactDeliveryReceipt,
    sameManualTestReport,
    sameReceiptModeAndReport,
    sameReportBearingReceipt,
    type DeliveryReceiptPayload,
} from '../deliveryReceipt.ts';
import { isAuthorBotNodeId } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import {
    type CurrentPersistedDeliveryReceiptAuthority,
    type CurrentPersistedMergeRecoveredDeliveryReceiptAuthority,
    type CurrentPersistedPreparedDeliveryReceiptAuthority,
    type CurrentPersistedReleasedDeliveryReceiptAuthority,
    type DeliveryPort,
    type DeliveryReceiptAuthorityExpectation,
    type DeliveryReceiptAuthorityPhase,
    type DeliveryReceiptComment,
    type PersistedDeliveryReceiptAuthority,
    type PersistedPreparedPostMergeValidation,
    type PullRequestSnapshot,
} from './contracts.ts';

export function isCurrentPersistedDeliveryReceiptAuthority(
    authority: PersistedDeliveryReceiptAuthority
): authority is CurrentPersistedDeliveryReceiptAuthority {
    return authority.phase !== 'legacy';
}

export function isFrozenPersistedDeliveryReceiptAuthority(
    authority: PersistedDeliveryReceiptAuthority | undefined
): authority is CurrentPersistedDeliveryReceiptAuthority {
    return (
        authority !== undefined &&
        authority.phase !== 'legacy' &&
        (authority.phase === 'merge-authorized' ||
            authority.phase === 'terminal' ||
            (authority.phase === 'prepared' && authority.postMergeValidation !== undefined))
    );
}

function assertFrozenPersistedDeliveryReceiptAuthority(
    number: number,
    current: CurrentPersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority
): void {
    if (current.receiptId !== next.receiptId) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    if (
        current.receiptBody !== undefined &&
        next.receiptBody !== undefined &&
        current.receiptBody !== next.receiptBody
    ) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    if (
        current.phase !== 'released' &&
        next.phase !== 'released' &&
        current.postMergeValidation !== undefined &&
        next.postMergeValidation !== undefined &&
        !samePreparedPostMergeValidation(current.postMergeValidation, next.postMergeValidation)
    ) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
}

export function frozenCurrentDeliveryReceiptPayload(
    number: number,
    receiptBody: string,
    expected: DeliveryReceiptPayload
): DeliveryReceiptPayload {
    const payload = parseDeliveryReceipt(receiptBody);
    if (payload === undefined || payload.schemaVersion === 1 || !sameReceiptModeAndReport(payload, expected)) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
    return payload;
}

export function deliveryReceiptKey(payload: DeliveryReceiptPayload): string {
    return [payload.pullRequest, payload.head, payload.bodySha256, payload.closingIssue ?? 'none'].join(':');
}

function assertCompatibleDeliveryReceiptLineage(
    lineage: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): void {
    const visibleReceiptsByKey = new Map<string, DeliveryReceiptPayload>();
    for (const comment of lineage) {
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (payload.schemaVersion === 1) {
            continue;
        }
        const key = deliveryReceiptKey(payload);
        const previous = visibleReceiptsByKey.get(key);
        if (previous !== undefined && !sameDeliveryReceiptMode(previous, payload)) {
            fail(`PR #${pullRequest.number} has an invalid delivery receipt lineage`);
        }
        visibleReceiptsByKey.set(key, payload);
    }
}

function assertExpectedDeliveryReceiptAuthority(
    lineage: DeliveryReceiptComment[],
    expected: DeliveryReceiptPayload,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): void {
    if (expected.schemaVersion === 1) {
        return;
    }
    for (const comment of lineage) {
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (payload.manualTestReport !== undefined && !sameManualTestReport(payload, expected)) {
            fail('manual test report differs from the prior delivery receipt for this head');
        }
        if (!sameDeliveryReceiptKey(payload, expected) || payload.schemaVersion === 1) {
            continue;
        }
        if (!sameDeliveryReceiptMode(payload, expected)) {
            fail(`PR #${pullRequest.number} has an invalid delivery receipt lineage`);
        }
    }
}

export function authoritativeEquivalentDeliveryReceipt(
    lineage: DeliveryReceiptComment[],
    expected: DeliveryReceiptPayload,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment | undefined {
    assertExpectedDeliveryReceiptAuthority(lineage, expected, pullRequest);
    if (
        !lineage.some((receipt) => sameDeliveryReceiptKey(assertDeliveryReceiptForHead(receipt, pullRequest), expected))
    ) {
        return undefined;
    }
    const newest = lineage.at(-1);
    if (newest === undefined) {
        return undefined;
    }
    const newestPayload = assertDeliveryReceiptForHead(newest, pullRequest);
    if (sameExactDeliveryReceipt(newestPayload, expected) || sameReportBearingReceipt(newestPayload, expected)) {
        return newest;
    }
    return undefined;
}

export function deliveryReceiptsForHead(
    comments: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment[] {
    const candidates: DeliveryReceiptComment[] = [];
    for (const comment of comments) {
        if (!isAuthorBotNodeId(comment.authorNodeId)) {
            continue;
        }
        const payload = parseDeliveryReceipt(comment.body);
        if (payload === undefined) {
            continue;
        }
        assertOwnedDeliveryReceipt(comment, payload, pullRequest.number);
        if (payload.head === pullRequest.headRefOid) {
            candidates.push(comment);
        }
    }
    return candidates;
}

export function orderedDeliveryReceiptLineage(
    comments: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment[] {
    const ordered = deliveryReceiptsForHead(comments, pullRequest);
    assertCompatibleDeliveryReceiptLineage(ordered, pullRequest);
    return ordered;
}

function assertOwnedDeliveryReceipt(
    comment: DeliveryReceiptComment,
    payload: DeliveryReceiptPayload,
    pullRequestNumber: number
): void {
    if (
        comment.id === '' ||
        !isAuthorBotNodeId(comment.authorNodeId) ||
        comment.authorType !== 'Bot' ||
        comment.createdAt === '' ||
        !Number.isFinite(Date.parse(comment.createdAt)) ||
        comment.createdAt !== comment.updatedAt ||
        payload.pullRequest !== pullRequestNumber
    ) {
        fail(`PR #${pullRequestNumber} has an invalid delivery receipt`);
    }
}

export function assertDeliveryReceiptForHead(
    comment: DeliveryReceiptComment,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptPayload {
    const payload = parseDeliveryReceipt(comment.body);
    if (payload === undefined) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    assertOwnedDeliveryReceipt(comment, payload, pullRequest.number);
    if (payload.head !== pullRequest.headRefOid) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    return payload;
}

export function assertCanonicalDeliveryReceipt(
    comment: DeliveryReceiptComment,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>,
    expected: DeliveryReceiptPayload
): DeliveryReceiptPayload {
    const payload = assertDeliveryReceiptForHead(comment, pullRequest);
    if (!sameExactDeliveryReceipt(payload, expected)) {
        fail(`PR #${pullRequest.number} has an invalid delivery receipt`);
    }
    return payload;
}

function deliveryReceiptAuthorityPhaseRank(phase: DeliveryReceiptAuthorityPhase): number {
    if (phase === 'released') {
        return -1;
    }
    if (phase === 'prepared') {
        return 0;
    }
    if (phase === 'merge-authorized') {
        return 1;
    }
    return 2;
}

export function samePreparedPostMergeValidation(
    left: PersistedPreparedPostMergeValidation | undefined,
    right: PersistedPreparedPostMergeValidation | undefined
): boolean {
    return (
        left?.headRefOid === right?.headRefOid &&
        left?.headRefName === right?.headRefName &&
        left?.baseRefName === right?.baseRefName &&
        left?.title === right?.title &&
        left?.bodySha256 === right?.bodySha256 &&
        left?.trackerTarget === right?.trackerTarget
    );
}

export function samePersistedDeliveryReceiptAuthority(
    left: PersistedDeliveryReceiptAuthority | undefined,
    right: PersistedDeliveryReceiptAuthority
): boolean {
    if (left === undefined) {
        return false;
    }
    if (left.phase === 'legacy' || right.phase === 'legacy') {
        return left.phase === right.phase && left.receiptId === right.receiptId;
    }
    return (
        left.phase === right.phase &&
        left.receiptId === right.receiptId &&
        left.receiptBody === right.receiptBody &&
        samePreparedPostMergeValidation(
            left.phase !== 'released' ? left.postMergeValidation : undefined,
            right.phase !== 'released' ? right.postMergeValidation : undefined
        )
    );
}

export function expectedAbsentDeliveryReceiptAuthority(): DeliveryReceiptAuthorityExpectation {
    return { mode: 'absent' };
}

export function exactDeliveryReceiptAuthorityExpectation(
    authority: PersistedDeliveryReceiptAuthority | undefined
): DeliveryReceiptAuthorityExpectation {
    if (authority === undefined) {
        return expectedAbsentDeliveryReceiptAuthority();
    }
    return { mode: 'present', authority };
}

export function matchesDeliveryReceiptAuthorityExpectation(
    current: PersistedDeliveryReceiptAuthority | undefined,
    expected: DeliveryReceiptAuthorityExpectation
): boolean {
    if (expected.mode === 'absent') {
        return current === undefined;
    }
    return samePersistedDeliveryReceiptAuthority(current, expected.authority);
}

function mergePersistedDeliveryReceiptAuthority(
    current: PersistedDeliveryReceiptAuthority,
    next: CurrentPersistedDeliveryReceiptAuthority
): PersistedDeliveryReceiptAuthority {
    if (current.phase === 'legacy') {
        return next;
    }
    if (current.receiptId !== next.receiptId) {
        return next;
    }
    const currentRank = deliveryReceiptAuthorityPhaseRank(current.phase);
    const nextRank = deliveryReceiptAuthorityPhaseRank(next.phase);
    if (currentRank > nextRank) {
        return current;
    }
    if (nextRank > currentRank) {
        return next;
    }
    const receiptBody = next.receiptBody ?? current.receiptBody;
    let postMergeValidation: PersistedPreparedPostMergeValidation | undefined;
    if (current.phase !== 'released' && next.phase !== 'released') {
        postMergeValidation = next.postMergeValidation ?? current.postMergeValidation;
    }
    if (current.phase === 'released') {
        const released: CurrentPersistedReleasedDeliveryReceiptAuthority = {
            phase: 'released',
            receiptId: current.receiptId,
        };
        if (receiptBody !== undefined) {
            released.receiptBody = receiptBody;
        }
        return released;
    }
    if (current.phase === 'prepared') {
        const prepared: CurrentPersistedPreparedDeliveryReceiptAuthority = {
            phase: 'prepared',
            receiptId: current.receiptId,
        };
        if (receiptBody !== undefined) {
            prepared.receiptBody = receiptBody;
        }
        if (postMergeValidation !== undefined) {
            prepared.postMergeValidation = postMergeValidation;
        }
        return prepared;
    }
    const recovered: CurrentPersistedMergeRecoveredDeliveryReceiptAuthority = {
        phase: current.phase,
        receiptId: current.receiptId,
    };
    if (receiptBody !== undefined) {
        recovered.receiptBody = receiptBody;
    }
    if (postMergeValidation !== undefined) {
        recovered.postMergeValidation = postMergeValidation;
    }
    return recovered;
}

export function persistDeliveryReceiptAuthority(
    number: number,
    authority: PersistedDeliveryReceiptAuthority,
    port: DeliveryPort
): void {
    if (!isCurrentPersistedDeliveryReceiptAuthority(authority)) {
        fail(`PR #${number} delivery receipt authority is malformed`);
    }
    const current = port.readDeliveryReceiptAuthority(number);
    if (isFrozenPersistedDeliveryReceiptAuthority(current)) {
        assertFrozenPersistedDeliveryReceiptAuthority(number, current, authority);
    }
    const next = current === undefined ? authority : mergePersistedDeliveryReceiptAuthority(current, authority);
    if (samePersistedDeliveryReceiptAuthority(current, next)) {
        return;
    }
    port.writeDeliveryReceiptAuthority(number, next, exactDeliveryReceiptAuthorityExpectation(current));
}

export function persistPreparedDeliveryReceiptAuthority(
    number: number,
    receipt: Pick<DeliveryReceiptComment, 'id' | 'body'>,
    port: DeliveryPort,
    postMergeValidation?: PersistedPreparedPostMergeValidation
): void {
    const prepared: CurrentPersistedPreparedDeliveryReceiptAuthority = {
        phase: 'prepared',
        receiptId: receipt.id,
        receiptBody: receipt.body,
    };
    if (postMergeValidation !== undefined) {
        prepared.postMergeValidation = postMergeValidation;
    }
    persistDeliveryReceiptAuthority(number, prepared, port);
}
