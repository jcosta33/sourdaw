import {
    composeDeliveryReceipt,
    sameDeliveryReceiptKey,
    sameDeliveryReceiptMode,
    sameExactDeliveryReceipt,
    type DeliveryReceiptPayload,
    type ManualTestReport,
} from '../deliveryReceipt.ts';
import { isAuthorBotNodeId } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import {
    type CurrentPersistedDeliveryReceiptAuthority,
    type DeliveryPort,
    type DeliveryReceiptComment,
    type DeliveryReceiptProof,
    type PersistedDeliveryReceiptAuthority,
    type PullRequestSnapshot,
} from './contracts.ts';
import {
    assertCanonicalDeliveryReceipt,
    assertDeliveryReceiptForHead,
    authoritativeEquivalentDeliveryReceipt,
    deliveryReceiptKey,
    frozenCurrentDeliveryReceiptPayload,
    isCurrentPersistedDeliveryReceiptAuthority,
    isFrozenPersistedDeliveryReceiptAuthority,
    orderedDeliveryReceiptLineage,
    persistPreparedDeliveryReceiptAuthority,
} from './delivery-receipt-state.ts';
import {
    bodySha256,
    expectedDeliveryReceipt,
    trackerCompletionTarget,
    validatePostMergeSnapshot,
    validateReceiptPayloadAgainstPreparedPostMergeValidation,
} from './delivery-validation.ts';
import { type CiAdmissionMode } from './gate-validation.ts';

function failWithCause(message: string, cause: unknown): never {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`${message}: ${reason}`, { cause });
}

function readExactDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string
): DeliveryReceiptComment {
    const lineage = orderedDeliveryReceiptLineage(port.deliveryReceipts(pullRequest.number), pullRequest);
    const receipt = lineage.find((comment) => comment.id === expectedReceiptId);
    if (receipt === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    assertDeliveryReceiptForHead(receipt, pullRequest);
    return receipt;
}

export function readStableExactDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string
): DeliveryReceiptComment {
    const firstLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const first = firstLineage.find((comment) => comment.id === expectedReceiptId);
    const secondLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const second = secondLineage.find((comment) => comment.id === expectedReceiptId);
    if (first === undefined || second === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    if (first.id !== second.id || first.body !== second.body) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    assertDeliveryReceiptForHead(second, pullRequest);
    return second;
}

function readStableExactMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expectedReceiptId: string,
    validate: (
        lineage: DeliveryReceiptComment[],
        receipt: DeliveryReceiptComment,
        payload: DeliveryReceiptPayload
    ) => void
): DeliveryReceiptComment {
    const read = () => {
        const lineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
        const receipt = lineage.find((comment) => comment.id === expectedReceiptId);
        if (receipt === undefined) {
            fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
        }
        const payload = assertDeliveryReceiptForHead(receipt, pullRequest);
        validate(lineage, receipt, payload);
        return receipt;
    };
    const first = read();
    const second = read();
    if (first.id !== second.id || first.body !== second.body) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    return second;
}

type DeliveryReceiptProofSets = {
    commentIds: Set<string>;
    editedCommentIds: Set<string>;
};

function deliveryReceiptProofSets(
    number: number,
    comments: DeliveryReceiptComment[],
    proof: DeliveryReceiptProof
): DeliveryReceiptProofSets {
    if (!Array.isArray(proof.commentIds) || proof.commentIds.some((commentId) => typeof commentId !== 'string')) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (new Set(proof.commentIds).size !== proof.commentIds.length) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (
        !Array.isArray(proof.editedCommentIds) ||
        proof.editedCommentIds.some((commentId) => typeof commentId !== 'string') ||
        new Set(proof.editedCommentIds).size !== proof.editedCommentIds.length
    ) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (proof.commentIds.length !== proof.totalCount) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    if (comments.length !== proof.totalCount) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    const commentIdSet = new Set(proof.commentIds);
    const editedCommentIds = new Set(proof.editedCommentIds);
    for (const editedCommentId of editedCommentIds) {
        if (!commentIdSet.has(editedCommentId)) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
    return { commentIds: commentIdSet, editedCommentIds };
}

function assertDeliveryReceiptProofMembership(
    number: number,
    comments: DeliveryReceiptComment[],
    proof: DeliveryReceiptProof,
    proofSets: DeliveryReceiptProofSets
): void {
    if (proof.totalCount === 0) {
        if (
            proof.latestCommentId !== undefined ||
            proofSets.commentIds.size > 0 ||
            proofSets.editedCommentIds.size > 0
        ) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
        return;
    }
    if (proof.latestCommentId !== undefined && !proofSets.commentIds.has(proof.latestCommentId)) {
        fail(`PR #${number} delivery receipt authority cannot be proven`);
    }
    for (const comment of comments) {
        if (!proofSets.commentIds.has(comment.id)) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
}

function assertNoEditedBotDeliveryReceiptProof(
    number: number,
    comments: DeliveryReceiptComment[],
    editedCommentIds: ReadonlySet<string>
): void {
    for (const comment of comments) {
        if (
            editedCommentIds.has(comment.id) &&
            isAuthorBotNodeId(comment.authorNodeId) &&
            comment.authorType === 'Bot'
        ) {
            fail(`PR #${number} delivery receipt authority cannot be proven`);
        }
    }
}

function assertCompleteDeliveryReceiptProof(
    number: number,
    comments: DeliveryReceiptComment[],
    proof: DeliveryReceiptProof
): void {
    const proofSets = deliveryReceiptProofSets(number, comments, proof);
    assertDeliveryReceiptProofMembership(number, comments, proof, proofSets);
    assertNoEditedBotDeliveryReceiptProof(number, comments, proofSets.editedCommentIds);
}

export function provenDeliveryReceiptComments(
    pullRequest: Pick<PullRequestSnapshot, 'number'>,
    port: DeliveryPort
): DeliveryReceiptComment[] {
    const comments = port.deliveryReceipts(pullRequest.number);
    assertCompleteDeliveryReceiptProof(pullRequest.number, comments, port.deliveryReceiptProof(pullRequest.number));
    for (const comment of comments) {
        if (
            isAuthorBotNodeId(comment.authorNodeId) &&
            comment.authorType === 'Bot' &&
            comment.createdAt !== comment.updatedAt
        ) {
            fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
        }
    }
    return comments;
}

function newestCanonicalDeliveryReceiptForKey(
    lineage: DeliveryReceiptComment[],
    key: string,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    for (let index = lineage.length - 1; index >= 0; index -= 1) {
        const comment = lineage[index];
        if (comment === undefined) {
            continue;
        }
        const payload = assertDeliveryReceiptForHead(comment, pullRequest);
        if (deliveryReceiptKey(payload) !== key) {
            continue;
        }
        return comment;
    }
    fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    throw new Error('unreachable');
}

function newestLogicalDeliveryReceiptAuthority(
    lineage: DeliveryReceiptComment[],
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    const newest = lineage.at(-1);
    if (newest === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    const payload = assertDeliveryReceiptForHead(newest, pullRequest);
    return newestCanonicalDeliveryReceiptForKey(lineage, deliveryReceiptKey(payload), pullRequest);
}

function readStrictStableEquivalentDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expected: DeliveryReceiptPayload
): DeliveryReceiptComment | undefined {
    const firstLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const first = authoritativeEquivalentDeliveryReceipt(firstLineage, expected, pullRequest);
    const secondLineage = orderedDeliveryReceiptLineage(provenDeliveryReceiptComments(pullRequest, port), pullRequest);
    const second = authoritativeEquivalentDeliveryReceipt(secondLineage, expected, pullRequest);
    if (first === undefined || second === undefined) {
        if (first === undefined && second === undefined) {
            return undefined;
        }
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    if (first.id !== second.id || first.body !== second.body) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    return second;
}

function tryStableHistoricalDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    expected: DeliveryReceiptPayload
): DeliveryReceiptComment | undefined {
    try {
        return readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expected);
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (
            /delivery receipt authority cannot be proven/u.test(detail) ||
            /delivery receipt changed during delivery/u.test(detail)
        ) {
            return undefined;
        }
        throw error;
    }
}

function compatibleBodylessPersistedMergedRecoveryReceipt(
    lineage: DeliveryReceiptComment[],
    authority: CurrentPersistedDeliveryReceiptAuthority,
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>
): DeliveryReceiptComment {
    const stored = lineage.find((receipt) => receipt.id === authority.receiptId);
    if (stored === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    const storedPayload = assertDeliveryReceiptForHead(stored, pullRequest);
    if (storedPayload.schemaVersion === 1) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if (authority.phase !== 'released') {
        const validation = authority.postMergeValidation;
        if (validation === undefined) {
            fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
        }
        validateReceiptPayloadAgainstPreparedPostMergeValidation(
            pullRequest.number,
            storedPayload,
            validation,
            'recovery'
        );
    }
    const authoritative = newestLogicalDeliveryReceiptAuthority(lineage, pullRequest);
    const authoritativePayload = assertDeliveryReceiptForHead(authoritative, pullRequest);
    if (
        !sameDeliveryReceiptKey(storedPayload, authoritativePayload) ||
        !sameDeliveryReceiptMode(storedPayload, authoritativePayload)
    ) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    return stored;
}

function validateLegacyPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    payload: DeliveryReceiptPayload
): void {
    if (payload.schemaVersion !== 1) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if (payload.bodySha256 !== bodySha256(pullRequest.body)) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    if ((payload.closingIssue ?? undefined) !== trackerCompletionTarget(pullRequest)) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
}

function readCompatibleBodylessPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    authority: CurrentPersistedDeliveryReceiptAuthority
): DeliveryReceiptComment {
    return readStableExactMergedRecoveryReceipt(
        pullRequest,
        port,
        authority.receiptId,
        (lineage, _receipt, _payload) => {
            compatibleBodylessPersistedMergedRecoveryReceipt(lineage, authority, pullRequest);
        }
    );
}

export function readPersistedMergedRecoveryReceipt(
    pullRequest: PullRequestSnapshot,
    port: DeliveryPort,
    authority: PersistedDeliveryReceiptAuthority
): DeliveryReceiptComment {
    if (authority.phase === 'legacy') {
        return readStableExactMergedRecoveryReceipt(
            pullRequest,
            port,
            authority.receiptId,
            (_lineage, _receipt, payload) => validateLegacyPersistedMergedRecoveryReceipt(pullRequest, payload)
        );
    }
    if (authority.phase === 'released') {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    if (authority.postMergeValidation === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    const preparedPostMergeValidation = authority.postMergeValidation;
    validatePostMergeSnapshot(preparedPostMergeValidation, pullRequest, pullRequest.number);
    if (authority.receiptBody === undefined) {
        return readCompatibleBodylessPersistedMergedRecoveryReceipt(pullRequest, port, authority);
    }
    const receipt = readStableExactMergedRecoveryReceipt(pullRequest, port, authority.receiptId, () => undefined);
    if (receipt.body !== authority.receiptBody) {
        fail(`PR #${pullRequest.number} delivery receipt changed during recovery`);
    }
    const payload = assertDeliveryReceiptForHead(receipt, pullRequest);
    if (payload.schemaVersion === 1) {
        validateLegacyPersistedMergedRecoveryReceipt(pullRequest, payload);
        return receipt;
    }
    validateReceiptPayloadAgainstPreparedPostMergeValidation(
        pullRequest.number,
        payload,
        preparedPostMergeValidation,
        'recovery'
    );
    return receipt;
}

export function validateStableDeliveryReceipt(
    number: number,
    expected: DeliveryReceiptPayload,
    recovered: DeliveryReceiptPayload
): void {
    if (!sameExactDeliveryReceipt(expected, recovered)) {
        fail(`PR #${number} delivery receipt changed during delivery`);
    }
}

type DeliveryReceiptCandidate = {
    receipt: DeliveryReceiptComment;
    expectedReceipt: DeliveryReceiptPayload;
};

function readFrozenDeliveryReceiptCandidate(
    pullRequest: PullRequestSnapshot,
    frozenAuthority: CurrentPersistedDeliveryReceiptAuthority,
    expected: DeliveryReceiptPayload,
    port: DeliveryPort
): DeliveryReceiptCandidate {
    if (frozenAuthority.receiptBody === undefined) {
        fail(`PR #${pullRequest.number} delivery receipt authority cannot be proven`);
    }
    const expectedReceipt = frozenCurrentDeliveryReceiptPayload(
        pullRequest.number,
        frozenAuthority.receiptBody,
        expected
    );
    let receipt: DeliveryReceiptComment;
    try {
        receipt = readStableExactDeliveryReceipt(pullRequest, port, frozenAuthority.receiptId);
    } catch (error) {
        failWithCause(`PR #${pullRequest.number} delivery receipt changed during delivery`, error);
    }
    if (receipt.body !== frozenAuthority.receiptBody) {
        fail(`PR #${pullRequest.number} delivery receipt changed during delivery`);
    }
    if (frozenAuthority.phase === 'prepared' && frozenAuthority.postMergeValidation !== undefined) {
        validateReceiptPayloadAgainstPreparedPostMergeValidation(
            pullRequest.number,
            expectedReceipt,
            frozenAuthority.postMergeValidation,
            'delivery'
        );
    }
    assertCanonicalDeliveryReceipt(receipt, pullRequest, expectedReceipt);
    return { receipt, expectedReceipt };
}

function readHistoricalDeliveryReceiptCandidate(
    pullRequest: PullRequestSnapshot,
    expected: DeliveryReceiptPayload,
    port: DeliveryPort
): { candidate: DeliveryReceiptCandidate | undefined; knownReceiptIds: Set<string> } {
    const existing = orderedDeliveryReceiptLineage(port.deliveryReceipts(pullRequest.number), pullRequest);
    const knownReceiptIds = new Set(existing.map((existingReceipt) => existingReceipt.id));
    const historical = authoritativeEquivalentDeliveryReceipt(existing, expected, pullRequest);
    if (historical === undefined) {
        return { candidate: undefined, knownReceiptIds };
    }
    const receipt = tryStableHistoricalDeliveryReceipt(pullRequest, port, expected);
    if (receipt === undefined) {
        return { candidate: undefined, knownReceiptIds };
    }
    return {
        candidate: {
            receipt,
            expectedReceipt: assertDeliveryReceiptForHead(receipt, pullRequest),
        },
        knownReceiptIds,
    };
}

function readCurrentAuthorityDeliveryReceiptCandidate(
    pullRequest: PullRequestSnapshot,
    current: CurrentPersistedDeliveryReceiptAuthority,
    expected: DeliveryReceiptPayload,
    expectedBody: string,
    port: DeliveryPort
): DeliveryReceiptCandidate | undefined {
    if (current.phase === 'released' || current.receiptBody !== expectedBody) {
        return undefined;
    }
    try {
        return {
            receipt: readExactDeliveryReceipt(pullRequest, port, current.receiptId),
            expectedReceipt: expected,
        };
    } catch (error) {
        return failWithCause(`PR #${pullRequest.number} delivery receipt was not durably verified`, error);
    }
}

function addDeliveryReceiptWithRecovery(
    pullRequest: PullRequestSnapshot,
    expectedBody: string,
    expected: DeliveryReceiptPayload,
    knownReceiptIds: ReadonlySet<string>,
    port: DeliveryPort
): DeliveryReceiptComment {
    try {
        return port.addDeliveryReceipt(pullRequest.number, expectedBody);
    } catch (error) {
        let recovered: DeliveryReceiptComment | undefined;
        try {
            recovered = readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expected);
        } catch {
            throw error;
        }
        if (recovered === undefined || knownReceiptIds.has(recovered.id)) {
            throw error;
        }
        return recovered;
    }
}

function verifyPersistedDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    receipt: DeliveryReceiptComment,
    expectedReceipt: DeliveryReceiptPayload,
    receiptPayload: DeliveryReceiptPayload,
    frozenAuthority: CurrentPersistedDeliveryReceiptAuthority | undefined,
    port: DeliveryPort
): DeliveryReceiptComment {
    let verified: DeliveryReceiptComment | undefined;
    try {
        if (frozenAuthority === undefined) {
            verified = readStrictStableEquivalentDeliveryReceipt(pullRequest, port, expectedReceipt);
        } else {
            verified = readStableExactDeliveryReceipt(pullRequest, port, receipt.id);
        }
    } catch (error) {
        failWithCause(`PR #${pullRequest.number} delivery receipt was not durably verified`, error);
    }
    if (
        verified === undefined ||
        verified.id !== receipt.id ||
        verified.body !== receipt.body ||
        !sameExactDeliveryReceipt(assertDeliveryReceiptForHead(verified, pullRequest), expectedReceipt)
    ) {
        fail(`PR #${pullRequest.number} delivery receipt was not durably verified`);
    }
    assertCanonicalDeliveryReceipt(verified, pullRequest, receiptPayload);
    return verified;
}

export function ensureDeliveryReceipt(
    pullRequest: PullRequestSnapshot,
    closingIssue: number | undefined,
    port: DeliveryPort,
    ciAdmissionMode: CiAdmissionMode,
    manualTestReport?: ManualTestReport
): DeliveryReceiptComment {
    const expected = expectedDeliveryReceipt(pullRequest, closingIssue, ciAdmissionMode, port, manualTestReport);
    const expectedBody = composeDeliveryReceipt(expected);
    const persistedAuthority = port.readDeliveryReceiptAuthority(pullRequest.number);
    const currentPersistedAuthority =
        persistedAuthority !== undefined && isCurrentPersistedDeliveryReceiptAuthority(persistedAuthority)
            ? persistedAuthority
            : undefined;
    const frozenAuthority = isFrozenPersistedDeliveryReceiptAuthority(currentPersistedAuthority)
        ? currentPersistedAuthority
        : undefined;
    let candidate: DeliveryReceiptCandidate | undefined;
    let knownReceiptIds = new Set<string>();
    if (frozenAuthority !== undefined) {
        candidate = readFrozenDeliveryReceiptCandidate(pullRequest, frozenAuthority, expected, port);
    } else {
        const historical = readHistoricalDeliveryReceiptCandidate(pullRequest, expected, port);
        candidate = historical.candidate;
        knownReceiptIds = historical.knownReceiptIds;
    }
    if (candidate === undefined && currentPersistedAuthority !== undefined) {
        candidate = readCurrentAuthorityDeliveryReceiptCandidate(
            pullRequest,
            currentPersistedAuthority,
            expected,
            expectedBody,
            port
        );
    }
    if (candidate === undefined) {
        candidate = {
            receipt: addDeliveryReceiptWithRecovery(pullRequest, expectedBody, expected, knownReceiptIds, port),
            expectedReceipt: expected,
        };
    }
    const receiptPayload = assertCanonicalDeliveryReceipt(candidate.receipt, pullRequest, candidate.expectedReceipt);
    persistPreparedDeliveryReceiptAuthority(pullRequest.number, candidate.receipt, port);
    return verifyPersistedDeliveryReceipt(
        pullRequest,
        candidate.receipt,
        candidate.expectedReceipt,
        receiptPayload,
        frozenAuthority,
        port
    );
}
