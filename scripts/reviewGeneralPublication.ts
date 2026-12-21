import { join } from 'node:path';

import { fail } from './prContract.ts';
import { readBundleGeneratedSet, readReviewBundleContext } from './prepareReview.ts';
import { acceptedFindings, publishedReviewId } from './reviewDossierViews.ts';
import {
    assembleGeneralReviewDossier,
    parseNativeReviewDossier,
    serializeNativeReviewDossier,
} from './reviewGeneralDossier.ts';
import { assertReviewEvidenceClaimsSafe } from './reviewStructuralAdmission.ts';

import type { PublishReviewPort } from './publishReview.ts';
import type { ReviewDocument } from './reviewDocumentParser.ts';

const REVIEW_RISK_PLAN_NAME = 'risk-plan.json';
const REVIEW_DOSSIER_NAME = 'dossier.json';
type GeneralPublicationContext = {
    number: number;
    head: string;
    bundle: string;
    document: ReviewDocument;
    port: PublishReviewPort;
    roundBundle?: string;
    generalBase?: string;
    generalBaseRefName?: string;
};

function assertGeneralComparison(input: GeneralPublicationContext): string {
    const { number, head, bundle, port } = input;
    if (port.liveReviewComparison === undefined) {
        fail('general review requires live comparison');
    }
    const live = port.liveReviewComparison(number, head);
    const manifest = readReviewBundleContext(bundle);
    const rawManifest = port.readReviewJson(join(bundle, 'manifest.json'));
    if (
        typeof rawManifest !== 'object' ||
        rawManifest === null ||
        Array.isArray(rawManifest) ||
        (rawManifest as { reviewPolicy?: unknown }).reviewPolicy !== 'general-v1'
    ) {
        fail('general review bundle manifest has no current policy provenance');
    }
    const generated = readBundleGeneratedSet(bundle);
    if (
        manifest.pr !== number ||
        manifest.headSha !== head ||
        manifest.baseRefName !== input.generalBaseRefName ||
        port.liveReviewBaseRefName?.(number, head) !== input.generalBaseRefName ||
        manifest.baseSha !== live.mergeBase ||
        live.mergeBase !== input.generalBase ||
        generated === undefined ||
        generated.has(REVIEW_RISK_PLAN_NAME) ||
        !['manifest.json', 'diff.patch', 'review-size.json', 'pr.md', 'contracts/AGENTS.md'].every((name) =>
            generated.has(name)
        )
    ) {
        fail('general review bundle does not bind the live comparison');
    }
    if (!Buffer.from(port.readBundleDiff(join(bundle, 'diff.patch'))).equals(Buffer.from(live.patch))) {
        fail('general review bundle diff.patch differs from the live comparison');
    }
    return live.mergeBase;
}

function alreadyPublishedGeneral(
    target: string,
    expected: ReturnType<typeof assembleGeneralReviewDossier>,
    port: PublishReviewPort
): boolean {
    const { pr: number, headSha: head, baseSha: base } = expected;
    if (port.bundleFileExists(target)) {
        const dossier = parseNativeReviewDossier(port.readReviewJson(target));
        if (
            dossier.format !== 'dossier-v2' ||
            dossier.pr !== number ||
            dossier.headSha !== head ||
            dossier.baseSha !== base ||
            dossier.recommendation !== expected.recommendation ||
            JSON.stringify(acceptedFindings(dossier)) !== JSON.stringify(acceptedFindings(expected)) ||
            JSON.stringify(dossier.evidence) !== JSON.stringify(expected.evidence)
        ) {
            fail('general review dossier does not match the caller document and live comparison');
        }
        if (publishedReviewId(dossier) !== undefined) {
            return true;
        }
    }
    return false;
}

/** Bind a general verdict to the live comparison before persisting any record. */
export function prepareGeneralDossierPublication(input: GeneralPublicationContext): void {
    const { number, head, bundle, document, port } = input;
    if (port.liveReviewComparison === undefined || port.writeBundleText === undefined) {
        fail('general review requires live comparison and a bundle writer');
    }
    const base = assertGeneralComparison(input);
    if (
        document.draws !== undefined ||
        document.discarded !== undefined ||
        document.reviewerModel !== undefined ||
        document.modelExhaustion !== undefined ||
        document.comments.some((comment) => comment.sources !== undefined)
    ) {
        fail('general review document must not carry dispatch or private evidence');
    }
    assertReviewEvidenceClaimsSafe(document);
    const events = document.comments.map((comment, index) => ({
        kind: 'finding-accepted' as const,
        findingId: `comment-${index}`,
        path: comment.path,
        line: comment.line,
        side: comment.side,
    }));
    const expected = assembleGeneralReviewDossier({
        pr: number,
        headSha: head,
        baseSha: base,
        events,
        evidence: document.evidence?.claims ?? [],
        recommendation: document.event === 'APPROVE' ? 'approve' : 'request-changes',
    });
    const target = join(input.roundBundle ?? bundle, REVIEW_DOSSIER_NAME);
    if (alreadyPublishedGeneral(target, expected, port)) {
        return;
    }
    port.writeBundleText(target, serializeNativeReviewDossier(expected));
}

function hasOnlyKeys(value: unknown, keys: readonly string[]): boolean {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).every((key) => keys.includes(key))
    );
}

function assertGeneralEvidenceShape(value: unknown): void {
    if (value === undefined) {
        return;
    }
    if (
        !hasOnlyKeys(value, ['headSha', 'claims']) ||
        typeof value !== 'object' ||
        value === null ||
        !('claims' in value) ||
        !Array.isArray(value.claims) ||
        !value.claims.every((claim: unknown) => hasOnlyKeys(claim, ['observable', 'verification', 'observed']))
    ) {
        fail('general review evidence carries unsupported fields');
    }
}

export function assertGeneralReviewDocumentShape(parsed: unknown): void {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        fail('general review document must be an object');
    }
    const allowed = new Set(['format', 'event', 'body', 'comments', 'evidence']);
    if (Object.keys(parsed).some((key) => !allowed.has(key))) {
        fail('general review document carries unsupported fields');
    }
    assertGeneralEvidenceShape('evidence' in parsed ? parsed.evidence : undefined);
    const comments = (parsed as { comments?: unknown }).comments;
    if (
        Array.isArray(comments) &&
        comments.some(
            (comment: unknown) =>
                typeof comment !== 'object' ||
                comment === null ||
                Array.isArray(comment) ||
                Object.keys(comment).some(
                    (key) => !['path', 'line', 'side', 'defect', 'consequence', 'done'].includes(key)
                )
        )
    ) {
        fail('general review comments carry unsupported fields');
    }
}
