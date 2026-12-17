import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { composeDeliveryReceipt } from '../deliveryReceipt.ts';
import { AUTHOR_BOT_NODE_ID } from '../githubAppIdentity.ts';
import { assertHandbackDeliveryProof, type HandbackDeliveryProof } from '../handbackDeliveryProof.ts';

const body = '### 📌 Related issues & additional notes\nRelated #7';
const head = 'a'.repeat(40);
const receipt = composeDeliveryReceipt({
    pullRequest: 8,
    head,
    bodySha256: createHash('sha256').update(body).digest('hex'),
});
const proof: HandbackDeliveryProof = {
    issue: 7,
    pullRequest: 8,
    state: 'MERGED',
    repository: 'jcosta33/sourdaw',
    headRepository: 'jcosta33/sourdaw',
    base: 'main',
    head,
    body,
    claimCreatedAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:01:00Z',
    mergedAt: '2026-01-01T00:03:00Z',
    mergerNodeId: AUTHOR_BOT_NODE_ID,
    receipts: [
        {
            id: 'comment-1',
            body: receipt,
            authorNodeId: AUTHOR_BOT_NODE_ID,
            createdAt: '2026-01-01T00:02:00Z',
            updatedAt: '2026-01-01T00:02:00Z',
        },
    ],
};

describe('handback delivery proof', () => {
    it('admits exact native related-only delivery', () => {
        expect(assertHandbackDeliveryProof(proof)).toBe('comment-1');
    });
    it.each([
        { state: 'OPEN' },
        { base: 'other' },
        { headRepository: 'foreign/repo' },
        { mergerNodeId: 'foreign' },
        { head: 'b'.repeat(40) },
        { body: `${body}\nchanged` },
        { body: '### 📌 Related issues & additional notes\nCloses #7' },
        { claimCreatedAt: proof.createdAt },
        { receipts: [] },
        { receipts: [...proof.receipts, ...proof.receipts] },
        { receipts: [{ ...proof.receipts[0]!, updatedAt: '2026-01-01T00:02:01Z' }] },
        { receipts: [{ ...proof.receipts[0]!, createdAt: '2026-01-01T00:04:00Z' }] },
    ])('rejects missing or stale proof: %o', (change) => {
        expect(() => assertHandbackDeliveryProof({ ...proof, ...change })).toThrow();
    });
});
