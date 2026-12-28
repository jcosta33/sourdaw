/**
 * Derived views over a parsed review dossier (#2999, spec #2995 AC-009; #3375, spec #3367 AC-004).
 * Each view reads one event kind out of the chain; none re-validates — `parseReviewDossier` has
 * already proven the record these read.
 */

import type {
    AcceptedReviewFinding,
    AssessmentImpact,
    CompletedReviewStance,
    ReviewDossier,
    ReviewDossierStance,
    ReviewDossierEventRecord,
} from './reviewDossier.ts';

/**
 * The assessment impact the recommendation is recorded beside: how the round's advisory semantic
 * assessment influenced it, or undefined on a record persisted before the field existed. It records
 * influence, never agreement — it is not a verdict, an approval, or merge authority.
 */
export function assessmentImpact(dossier: ReviewDossier): AssessmentImpact | undefined {
    return dossier.assessmentImpact;
}

/**
 * The acknowledgement recorded beside a `none` impact: why the delivered assessment had no effect,
 * or undefined when the record carries none. It records an acknowledgement, never agreement, and
 * confers no verdict, approval or merge authority.
 */
export function assessmentIgnoredReason(dossier: ReviewDossier): string | undefined {
    return dossier.assessmentIgnoredReason;
}

export function completedStances(dossier: ReviewDossier): CompletedReviewStance[] {
    return dossier.events
        .filter((event) => event.kind === 'stance-completed')
        .map((event) => ({
            stance: event.stance,
            reviewerModel: event.reviewerModel,
            modelTier: event.modelTier,
            outcome: event.outcome,
            exhaustion: event.exhaustion,
        }));
}

export function acceptedFindings(dossier: { events: ReviewDossierEventRecord[] }): AcceptedReviewFinding[] {
    return dossier.events
        .filter((event) => event.kind === 'finding-accepted')
        .map((event) => {
            const finding: AcceptedReviewFinding = {
                findingId: event.findingId,
                path: event.path,
                line: event.line,
                side: event.side,
            };
            if (event.sources !== undefined) {
                finding.sources = event.sources;
            }
            return finding;
        });
}

export function discardedDispositions(
    dossier: ReviewDossier
): { findingId: string; stance: ReviewDossierStance; reason: string }[] {
    return dossier.events
        .filter((event) => event.kind === 'finding-discarded')
        .map((event) => ({ findingId: event.findingId, stance: event.stance, reason: event.reason }));
}

/** The one publication the record binds, or undefined while none has been recorded. */
export function publishedReviewId(dossier: { events: ReviewDossierEventRecord[] }): number | undefined {
    return dossier.events.find((event) => event.kind === 'review-published')?.reviewId;
}

/** The public comment id each accepted finding produced, bound to the recorded review. */
export function publishedFindings(dossier: {
    events: ReviewDossierEventRecord[];
}): { findingId: string; reviewId: number; commentId: number }[] {
    return dossier.events
        .filter((event) => event.kind === 'finding-published')
        .map((event) => ({ findingId: event.findingId, reviewId: event.reviewId, commentId: event.commentId }));
}

export type RecordedDeliveryAuthorization = {
    reviewId: number;
    approvalReviewId: number;
    evidenceManifestDigest: string;
    unresolvedThreads: number;
    intent: 'deliver';
};

/** The one delivery authorization the record binds, or undefined while none has been recorded. */
export function deliveryAuthorization(dossier: {
    events: ReviewDossierEventRecord[];
}): RecordedDeliveryAuthorization | undefined {
    const event = dossier.events.find((entry) => entry.kind === 'delivery-authorized');
    if (!event) {
        return undefined;
    }
    return {
        reviewId: event.reviewId,
        approvalReviewId: event.approvalReviewId,
        evidenceManifestDigest: event.evidenceManifestDigest,
        unresolvedThreads: event.unresolvedThreads,
        intent: event.intent,
    };
}
