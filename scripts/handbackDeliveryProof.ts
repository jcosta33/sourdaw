import { createHash } from 'node:crypto';

import { parseDeliveryReceipt } from './deliveryReceipt.ts';
import { isAuthorBotNodeId, REQUIRED_REPOSITORY } from './githubAppIdentity.ts';
import { canonicalIssueReferenceFromBody, fail } from './prContract.ts';

export type HandbackDeliveryProof = {
    issue: number;
    pullRequest: number;
    state: string;
    repository: string;
    headRepository: string;
    base: string;
    head: string;
    body: string;
    createdAt: string;
    mergedAt: string;
    mergerNodeId: string;
    claimCreatedAt: string;
    receipts: { id: string; body: string; authorNodeId: string; createdAt: string; updatedAt: string }[];
};

const reject = () => fail('handback delivery proof is missing, stale, or ambiguous');

function validateEnvelope(proof: HandbackDeliveryProof) {
    if (
        !Number.isSafeInteger(proof.issue) ||
        proof.issue <= 0 ||
        !Number.isSafeInteger(proof.pullRequest) ||
        proof.pullRequest <= 0 ||
        proof.state !== 'MERGED' ||
        proof.repository !== REQUIRED_REPOSITORY ||
        proof.headRepository !== REQUIRED_REPOSITORY ||
        proof.base !== 'main' ||
        !/^[0-9a-f]{40}$/.test(proof.head) ||
        !isAuthorBotNodeId(proof.mergerNodeId)
    ) {
        reject();
    }
    const target = canonicalIssueReferenceFromBody(proof.body, REQUIRED_REPOSITORY);
    if (target?.issue !== proof.issue || target.relationship !== 'relates') {
        reject();
    }
    const created = Date.parse(proof.createdAt);
    const merged = Date.parse(proof.mergedAt);
    const claim = Date.parse(proof.claimCreatedAt);
    if (
        !Number.isFinite(created) ||
        !Number.isFinite(merged) ||
        !Number.isFinite(claim) ||
        claim >= created ||
        created > merged
    ) {
        reject();
    }
    return { created, merged, claim };
}

/** Validate already-fetched live evidence; callers must prove the comment list is complete. */
export function assertHandbackDeliveryProof(proof: HandbackDeliveryProof): string {
    const { created, merged, claim } = validateEnvelope(proof);
    const digest = createHash('sha256').update(proof.body).digest('hex');
    const candidates = proof.receipts
        .filter((receipt) => isAuthorBotNodeId(receipt.authorNodeId))
        .flatMap((receipt) => {
            const payload = parseDeliveryReceipt(receipt.body);
            return payload === undefined ? [] : [{ payload, receipt, time: Date.parse(receipt.createdAt) }];
        });
    if (candidates.length !== 1) {
        reject();
    }
    const receipt = candidates[0];
    if (receipt === undefined) {
        fail('handback delivery proof is missing, stale, or ambiguous');
    }
    if (
        receipt.receipt.id.trim() === '' ||
        receipt.receipt.createdAt !== receipt.receipt.updatedAt ||
        receipt.payload.schemaVersion === 1 ||
        receipt.payload.pullRequest !== proof.pullRequest ||
        receipt.payload.head !== proof.head ||
        receipt.payload.bodySha256 !== digest ||
        receipt.payload.closingIssue !== undefined ||
        !Number.isFinite(receipt.time) ||
        receipt.time < created ||
        receipt.time > merged ||
        receipt.time <= claim
    ) {
        reject();
    }
    return receipt.receipt.id;
}
