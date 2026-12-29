import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ORCHESTRATOR_USER_NODE_ID } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import { readReviewBundleContext, reviewBundlePath } from './prepareReview.ts';
import {
    parseReviewDocument,
    parseAcceptanceDocument,
    renderReviewDocumentBody,
    reviewPublicationPayload,
    reviewPublicationPayloadDigest,
    type ReviewDocument,
} from './publishReview.ts';
import { afterApprovalDocument, afterApprovalRoundPath } from './reviewAfterApproval.ts';
import { assertReviewCommentLinesInBundleDiff } from './reviewCommentDiffPreflight.ts';
import { parseNativeReviewDossier } from './reviewGeneralDossier.ts';

import type { AttestedRecoveryOwner } from './recoverPublishReviewLock.ts';

export function readRecoveryBundleDocument(
    primaryRoot: string,
    number: number,
    attestation: AttestedRecoveryOwner
): ReviewDocument {
    const bundle = reviewBundlePath(primaryRoot, number, attestation.expectedHead);
    const isAcceptance = attestation.expectedActorNodeId === ORCHESTRATOR_USER_NODE_ID;
    let documentBundle = bundle;
    if (attestation.journaledOwner?.afterApprovalId !== undefined) {
        documentBundle = afterApprovalRoundPath(bundle, attestation.journaledOwner.afterApprovalId);
    }
    const parsed = JSON.parse(
        readFileSync(join(documentBundle, isAcceptance ? 'acceptance.json' : 'review.json'), 'utf8')
    ) as unknown;
    let document = isAcceptance ? parseAcceptanceDocument(parsed) : parseReviewDocument(parsed);
    if (attestation.journaledOwner?.afterApprovalId !== undefined) {
        document = afterApprovalDocument(document, attestation.journaledOwner.afterApprovalId, document.event);
    }
    assertReviewCommentLinesInBundleDiff(document.comments, readFileSync(join(bundle, 'diff.patch'), 'utf8'));
    if (
        attestation.legacyIncident !== undefined &&
        JSON.stringify(document) !== JSON.stringify(attestation.legacyIncident.preparedPayload)
    ) {
        fail('legacy review-publication recovery bundle does not match the trusted incident receipt');
    }
    return { ...document, body: renderReviewDocumentBody(document) };
}

export function requireMatchingRecoveryDigest(
    primaryRoot: string,
    number: number,
    attestation: AttestedRecoveryOwner,
    document: ReviewDocument
): string {
    const bundle = reviewBundlePath(primaryRoot, number, attestation.expectedHead);
    let round = bundle;
    if (attestation.journaledOwner?.afterApprovalId !== undefined) {
        round = afterApprovalRoundPath(bundle, attestation.journaledOwner.afterApprovalId);
    }
    const path = join(round, 'dossier.json');
    let generalBase: string | undefined;
    if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (
            typeof raw === 'object' &&
            raw !== null &&
            !Array.isArray(raw) &&
            (raw as { format?: unknown }).format === 'dossier-v2'
        ) {
            const dossier = parseNativeReviewDossier(raw);
            const manifest = readReviewBundleContext(bundle);
            if (
                dossier.pr !== number ||
                dossier.headSha !== attestation.expectedHead ||
                manifest.pr !== number ||
                manifest.headSha !== dossier.headSha ||
                manifest.baseSha !== dossier.baseSha
            ) {
                fail('general recovery dossier does not bind the retained journal and manifest');
            }
            generalBase = dossier.baseSha;
        }
    }
    const payloadDigest = reviewPublicationPayloadDigest(
        reviewPublicationPayload({
            commitId: attestation.expectedHead,
            event: document.event,
            body: document.body,
            comments: document.comments,
        }),
        generalBase
    );
    let expectedDigest: string;
    if (attestation.legacyIncident === undefined) {
        expectedDigest = (
            attestation.journaledOwner ?? fail(`PR #${number} recovery requires a review-publication lock owner`)
        ).payloadDigest;
    } else {
        expectedDigest = reviewPublicationPayloadDigest(
            reviewPublicationPayload({
                commitId: attestation.expectedHead,
                event: attestation.legacyIncident.preparedPayload.event,
                body: attestation.legacyIncident.preparedPayload.body,
                comments: attestation.legacyIncident.preparedPayload.comments,
            })
        );
    }
    if (payloadDigest !== expectedDigest) {
        fail('review-publication recovery payload does not match the retained lock');
    }
    return expectedDigest;
}
