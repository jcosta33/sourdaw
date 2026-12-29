import { join } from 'node:path';

import { fail } from './prContract.ts';
import { readReviewBundleContext, reviewBundlePath } from './prepareReview.ts';
import { assertApprovalHealth } from './reviewAfterApproval.ts';
import { recoverReviewDossier } from './reviewDossierPublication.ts';
import { acceptedFindings, publishedReviewId } from './reviewDossierViews.ts';
import { parseNativeReviewDossier } from './reviewGeneralDossier.ts';
import {
    assertGeneralDossierContext,
    bundleRecordedPublicationId,
    hasRiskPlan,
    isGeneralDossier,
    persistCanonicalReviewDossier,
    readBundleFile,
    readReviewDossierBuildInput,
    recordedPublicationReplay,
    recordPublicationBindings,
} from './reviewPublicationBinding.ts';

import type { PublishReviewPort } from './publishReview.ts';
import type { ReviewDocument } from './reviewDocumentParser.ts';

const REVIEW_DOSSIER_NAME = 'dossier.json';

type RecoveredPublication = Parameters<typeof recordRecoveredPublicationBindings>[0];

function recoveredApprovalCanAuthorize(
    publication: RecoveredPublication,
    bundle: string,
    document: ReviewDocument,
    port: PublishReviewPort,
    baseSha: string
): boolean {
    const { number, head } = publication;
    let authorizeDelivery = publication.state === 'OPEN' && publication.liveHead === head;
    if (authorizeDelivery && publication.roundBundle !== undefined && document.event === 'APPROVE') {
        const readBaseRef = port.liveReviewBaseRefName;
        const readMergeBase = port.liveReviewMergeBase;
        if (readMergeBase === undefined || readBaseRef === undefined) {
            fail('supplemental approval recovery requires live base context');
        }
        const context = readReviewBundleContext(bundle);
        const matchesBoundBase = () =>
            readBaseRef(number, head) === context.baseRefName && readMergeBase(number, head) === baseSha;
        authorizeDelivery = matchesBoundBase();
        if (authorizeDelivery) {
            const root = parseNativeReviewDossier(port.readReviewJson(join(bundle, REVIEW_DOSSIER_NAME)));
            const priorId = publishedReviewId(root) ?? fail('supplemental recovery requires its exact root approval');
            assertApprovalHealth(number, head, port, priorId, { requirePriorLatest: false });
            authorizeDelivery = matchesBoundBase();
            if (authorizeDelivery) {
                const current = port.pullRequest(number);
                if (current.state !== 'OPEN' || current.head !== head) {
                    return false;
                }
                if (current.mergeable !== 'MERGEABLE') {
                    fail(
                        `supplemental approval recovery requires live MERGEABLE before authorization; observed ${current.mergeable ?? 'unavailable'}`
                    );
                }
            }
        }
    }
    return authorizeDelivery;
}

function recordPlanlessRecovery(
    publication: RecoveredPublication,
    bundle: string,
    document: ReviewDocument,
    port: PublishReviewPort
): void {
    const { number, head, reviewId } = publication;
    const manifestRead = readBundleFile(port, join(bundle, 'manifest.json'));
    if (
        manifestRead.present &&
        typeof manifestRead.value === 'object' &&
        manifestRead.value !== null &&
        !Array.isArray(manifestRead.value) &&
        (manifestRead.value as { reviewPolicy?: unknown }).reviewPolicy === 'general-v1' &&
        !isGeneralDossier(bundle, publication.roundBundle, port)
    ) {
        fail('general recovery requires the original canonical dossier');
    }
    // General recovery requires the canonical record persisted before the landed POST.
    if (publication.expectedGeneral === true || isGeneralDossier(bundle, publication.roundBundle, port)) {
        const record = readBundleFile(port, join(publication.roundBundle ?? bundle, REVIEW_DOSSIER_NAME));
        if (!record.present) {
            fail('general recovery requires the original dossier');
        }
        const dossier = parseNativeReviewDossier(record.value);
        assertGeneralDossierContext(dossier, number, head, bundle);
        const expectedFindings = document.comments.map((comment, index) => ({
            findingId: `comment-${index}`,
            path: comment.path,
            line: comment.line,
            side: comment.side,
        }));
        if (
            dossier.format !== 'dossier-v2' ||
            dossier.recommendation !== (document.event === 'APPROVE' ? 'approve' : 'request-changes') ||
            JSON.stringify(acceptedFindings(dossier)) !== JSON.stringify(expectedFindings) ||
            JSON.stringify(dossier.evidence) !== JSON.stringify(document.evidence?.claims ?? [])
        ) {
            fail('general recovery dossier does not match the journal-bound document');
        }
        const authorizeDelivery = recoveredApprovalCanAuthorize(publication, bundle, document, port, dossier.baseSha);
        recordPublicationBindings(
            number,
            head,
            document,
            reviewId,
            port,
            authorizeDelivery,
            publication.roundBundle,
            publication.expectedGeneral === true
        );
    } else {
        recordPublicationBindings(number, head, document, reviewId, port);
    }
}

/**
 * Binds a publication that review:publish:recover found landed exactly after the posting run died
 * before binding it (#5008), so a later review:publish on the head replays it instead of posting a
 * duplicate. The events are the ones review:publish writes; the escalation warning and the draw floor
 * apply only to fresh posts, so neither re-runs for a review that already landed. A dossier already
 * binding this review is left unchanged.
 * An approval recovered after the pull request's head moved or merged binds no delivery
 * authorization. An open current approval binds authority only while it remains the latest
 * independent reviewer approval on that head with zero unresolved threads.
 * Every other step reads only the bundle and the review's own public record.
 */
export function recordRecoveredPublicationBindings(
    publication: {
        number: number;
        head: string;
        liveHead: string;
        state: string;
        reviewId: number;
        actorNodeId: string;
        roundBundle?: string;
        expectedGeneral?: boolean;
    },
    document: ReviewDocument,
    port: PublishReviewPort
): void {
    const { number, head, reviewId } = publication;
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (publication.expectedGeneral === true) {
        const original = readBundleFile(port, join(publication.roundBundle ?? bundle, REVIEW_DOSSIER_NAME));
        if (!original.present) {
            fail('general recovery requires the original canonical dossier');
        }
        const dossier = parseNativeReviewDossier(original.value);
        if (dossier.format !== 'dossier-v2') {
            fail('general recovery requires the original v2 dossier');
        }
        assertGeneralDossierContext(dossier, number, head, bundle);
        if (hasRiskPlan(bundle, port)) {
            fail('general recovery cannot use a historical risk plan');
        }
    }
    const recorded = bundleRecordedPublicationId(publication.roundBundle ?? bundle, port);
    if (recorded !== undefined && recorded !== reviewId) {
        fail(`review dossier binds publication ${recorded}, not the recovered landed review ${reviewId}`);
    }
    if (
        recordedPublicationReplay(
            number,
            head,
            document,
            publication.actorNodeId,
            port,
            publication.liveHead,
            publication.roundBundle,
            publication.expectedGeneral === true
        ) !== undefined
    ) {
        return;
    }
    if (!hasRiskPlan(bundle, port)) {
        recordPlanlessRecovery(publication, bundle, document, port);
        return;
    }
    // Both recovery callers arrive only after journal binding and two stable exact reviewer reads.
    // Keep historical unknown attribution here; fresh publication never selects this path.
    const buildInput = readReviewDossierBuildInput({
        number,
        head,
        bundle,
        document,
        port,
        authorLabels: port.pullRequest(number).labels ?? [],
        roundBundle: publication.roundBundle,
    });
    if (buildInput === undefined) {
        fail(`review risk plan disappeared while binding recovered review ${reviewId}`);
    }
    const recovered = recoverReviewDossier(buildInput);
    persistCanonicalReviewDossier(recovered, publication.roundBundle ?? bundle, port);
    recordPublicationBindings(
        number,
        head,
        document,
        reviewId,
        port,
        publication.state === 'OPEN' && publication.liveHead === head,
        publication.roundBundle
    );
}
