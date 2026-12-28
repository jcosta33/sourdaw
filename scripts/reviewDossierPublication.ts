/**
 * Publication bridge for the durable review-dossier record (#2999; ADR 0054).
 *
 * The trusted publisher derives the canonical record itself, from the review document's `draws`,
 * comments, event and approval evidence plus the bundle's `risk-plan.json`; no caller document
 * carries the record. `buildReviewDossier` assembles that record, or recognizes the head's
 * already-persisted record and replays it unchanged so a retried publication is idempotent. Both
 * paths bind the record's identity and risk classes to the plan, its comment findings to the review
 * document, and its recommendation to the document's event.
 */

import { fail } from './prContract.ts';
import {
    REVIEW_DOSSIER_FORMAT,
    assembleReviewDossier,
    parseReviewDossier,
    serializeReviewDossier,
} from './reviewDossier.ts';
import { acceptedFindings, discardedDispositions, publishedReviewId } from './reviewDossierViews.ts';
import { authorMatchedReviewerModels, reviewModelToken, type AuthorshipLabel } from './reviewerModelDiversity.ts';

import type { ReviewDocument, ReviewDraw } from './reviewDocumentParser.ts';
import type { AcceptedReviewFinding, ReviewDossier, ReviewDossierEvent, ReviewFindingSource } from './reviewDossier.ts';
import type { ReviewRiskPlan } from './reviewRiskPolicy.ts';

type ReviewDossierComment = { path: string; line: number; side: 'LEFT' | 'RIGHT'; sources?: ReviewFindingSource[] };
type ReviewRecommendation = 'approve' | 'request-changes';
type ReviewDossierBuildInput = {
    plan: ReviewRiskPlan;
    /** The bundle's `dossier.json` value when the file exists, or undefined. */
    persisted: unknown;
    draws: readonly ReviewDraw[] | undefined;
    evidence: readonly { observable: string; verification: string; observed: string }[];
    comments: readonly ReviewDossierComment[];
    recommendation: ReviewRecommendation;
    /** The bounded same-model fallback reason supplied in review.json, when one was supplied. */
    modelExhaustion?: string;
    /** Author-matched model tokens admitted by the older exhaustion fallback; absent otherwise. */
    authorMatchedModels?: readonly string[];
};
type ReviewDossierPublication = { dossier: ReviewDossier; canonical: string; fromPersisted: boolean };

const DRAW_OUTCOMES: Record<ReviewDraw['outcome'], 'blocker-found' | 'clean'> = {
    clean: 'clean',
    findings: 'blocker-found',
};

/** Marks a round-level same-model fallback limitation and separates its bounded reason. */
const MODEL_EXHAUSTION_LIMITATION_PREFIX = 'same-model reviewer fallback: ';

function modelExhaustionLimitation(reason: string): string {
    return `${MODEL_EXHAUSTION_LIMITATION_PREFIX}${reason}`;
}

function describeValue(value: unknown): string {
    return JSON.stringify(value) ?? typeof value;
}

/**
 * The head's persisted canonical record, or undefined when `dossier.json` holds anything else — a
 * retired caller input is no record and is replaced by the derived one. The check keys on the format
 * field alone: a value claiming the canonical format must validate in full, chain digests included,
 * so a tampered record fails closed with its own corruption error instead of being replaced.
 */
export function persistedReviewDossier(raw: unknown): ReviewDossier | undefined {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return undefined;
    }
    if ((raw as { format?: unknown }).format !== REVIEW_DOSSIER_FORMAT) {
        return undefined;
    }
    return parseReviewDossier(raw);
}

/**
 * The exhaustion fields a dossier build input carries for the live authorship fences. An opted-in
 * blind-session base records no exhaustion, so it gets none even when review.json carries a reason;
 * the policy is read only for an author-matched model that needs the older fallback.
 */
export function exhaustionFallbackInput(
    document: Pick<ReviewDocument, 'reviewerModel' | 'draws' | 'modelExhaustion'>,
    authorLabels: readonly AuthorshipLabel[] | undefined,
    blindSessions: () => boolean
): Pick<ReviewDossierBuildInput, 'modelExhaustion' | 'authorMatchedModels'> {
    const modelExhaustion = document.modelExhaustion;
    if (modelExhaustion === undefined || authorLabels === undefined) {
        return { modelExhaustion };
    }
    const matched = authorMatchedReviewerModels(document, authorLabels);
    if (matched.size === 0 || blindSessions()) {
        return { modelExhaustion };
    }
    return { modelExhaustion, authorMatchedModels: [...matched] };
}

function requiredFindingSources(comment: ReviewDossierComment, index: number): ReviewFindingSource[] {
    if (comment.sources === undefined) {
        fail(
            `review.json comment ${index} requires sources: non-empty { stance, reviewerModel } pairs naming the completed findings draws that independently detected it`
        );
    }
    return comment.sources;
}

function assembleFromDraws(input: ReviewDossierBuildInput, draws: readonly ReviewDraw[]): ReviewDossier {
    const fallbackReason = input.modelExhaustion;
    const authorMatchedModels = new Set(input.authorMatchedModels ?? []);
    let fallbackRepresentedByDraw = false;
    const stanceEvents = draws.map((draw): ReviewDossierEvent => {
        const event: Extract<ReviewDossierEvent, { kind: 'stance-completed' }> = {
            kind: 'stance-completed',
            stance: draw.stance,
            reviewerModel: draw.reviewerModel,
            modelTier: draw.tier,
            outcome: DRAW_OUTCOMES[draw.outcome],
        };
        if (fallbackReason !== undefined && authorMatchedModels.has(reviewModelToken(draw.reviewerModel))) {
            event.exhaustion = fallbackReason;
            fallbackRepresentedByDraw = true;
        }
        return event;
    });
    // A fallback reason whose only author-matched model is the summary reviewer, with no stance
    // draw on that model, still belongs to the round: a limitation carries it without inventing a
    // stance-completed exhaustion event for a draw that did not fall back.
    let limitations: string[] = [];
    if (fallbackReason !== undefined && authorMatchedModels.size > 0 && !fallbackRepresentedByDraw) {
        limitations = [modelExhaustionLimitation(fallbackReason)];
    }
    const findingEvents = input.comments.map((comment, index): ReviewDossierEvent => ({
        kind: 'finding-accepted',
        findingId: `comment-${index}`,
        path: comment.path,
        line: comment.line,
        side: comment.side,
        sources: requiredFindingSources(comment, index),
    }));
    return assembleReviewDossier({
        plan: input.plan,
        events: [...stanceEvents, ...findingEvents],
        evidence: input.evidence,
        limitations,
        recommendation: input.recommendation,
    });
}

function assertSameValue(label: string, actual: unknown, expected: unknown): void {
    if (actual !== expected) {
        fail(`${label} mismatch: record has ${describeValue(actual)}, expected ${describeValue(expected)}`);
    }
}

function assertEqualList(label: string, actual: readonly string[], expected: readonly string[]): void {
    if (actual.length === expected.length && actual.every((value, index) => value === expected[index])) {
        return;
    }
    fail(`${label} mismatch: record has [${actual.join(', ')}], expected [${expected.join(', ')}]`);
}

function sourceKeys(sources: readonly ReviewFindingSource[] | undefined): string | undefined {
    if (sources === undefined) {
        return undefined;
    }
    return JSON.stringify(sources.map((source) => [source.stance, source.reviewerModel]));
}

function assertFindingsMatchComments(
    accepted: readonly AcceptedReviewFinding[],
    comments: readonly ReviewDossierComment[]
): void {
    if (accepted.length !== comments.length) {
        fail(
            `review dossier publication accepted finding count ${accepted.length} does not match ${comments.length} review comments`
        );
    }
    for (const [index, finding] of accepted.entries()) {
        const comment = comments[index];
        if (comment === undefined) {
            fail(`review dossier publication has no review comment at index ${index}`);
        }
        if (finding.findingId !== `comment-${index}`) {
            fail(
                `review dossier publication accepted finding ${index} id ${finding.findingId} must be comment-${index}`
            );
        }
        if (sourceKeys(finding.sources) !== sourceKeys(comment.sources)) {
            fail(`review dossier publication accepted finding ${index} sources mismatch with review comment`);
        }
        if (finding.path !== comment.path || finding.line !== comment.line || finding.side !== comment.side) {
            fail(
                `review dossier publication accepted finding ${index} ${finding.path}:${finding.line}:${finding.side} does not match review comment ${comment.path}:${comment.line}:${comment.side}`
            );
        }
    }
}

/** Historical records carry discards; their ids must stay outside the positional comment ids. */
function assertNoCommentIdCollision(
    discarded: readonly { findingId: string }[],
    comments: readonly ReviewDossierComment[]
): void {
    const commentIds = new Set(comments.map((_comment, index) => `comment-${index}`));
    for (const entry of discarded) {
        if (commentIds.has(entry.findingId)) {
            fail(
                `review dossier publication discarded finding id ${entry.findingId} collides with a review comment id`
            );
        }
    }
}

function assertPublicationAgreement(dossier: ReviewDossier, input: ReviewDossierBuildInput): void {
    assertSameValue('review dossier publication pr', dossier.pr, input.plan.pr);
    assertSameValue('review dossier publication headSha', dossier.headSha, input.plan.headSha);
    assertSameValue('review dossier publication baseSha', dossier.baseSha, input.plan.baseSha);
    assertEqualList('review dossier publication riskClasses', dossier.riskClasses, input.plan.riskClasses);
    assertSameValue('review dossier publication recommendation', dossier.recommendation, input.recommendation);
    assertRecordedModelExhaustion(dossier, input.modelExhaustion);
    assertNoCommentIdCollision(discardedDispositions(dossier), input.comments);
    assertFindingsMatchComments(acceptedFindings(dossier), input.comments);
}

/** A replay must not present a different same-model rationale than the durable record it replays. */
function assertRecordedModelExhaustion(dossier: ReviewDossier, modelExhaustion: string | undefined): void {
    if (modelExhaustion === undefined) {
        return;
    }
    for (const event of dossier.events) {
        if (event.kind !== 'stance-completed' || event.exhaustion === undefined) {
            continue;
        }
        if (event.exhaustion !== modelExhaustion) {
            fail(
                `review dossier publication modelExhaustion mismatch for stance "${event.stance}": ` +
                    `record has ${describeValue(event.exhaustion)}, expected ${describeValue(modelExhaustion)}`
            );
        }
    }
    const expectedLimitation = modelExhaustionLimitation(modelExhaustion);
    for (const limitation of dossier.limitations) {
        if (limitation.startsWith(MODEL_EXHAUSTION_LIMITATION_PREFIX) && limitation !== expectedLimitation) {
            fail(
                `review dossier publication modelExhaustion mismatch for round limitation: ` +
                    `record has ${describeValue(limitation)}, expected ${describeValue(expectedLimitation)}`
            );
        }
    }
}

/**
 * The record a publication persists or replays. A persisted record that already binds its
 * publication replays unchanged. Otherwise the record is derived from the document's `draws`, and
 * a document without them is refused whatever unpublished record the bundle carries. Historical
 * unknown attribution is reserved for proven landed recovery. A claimed publication is not trusted
 * alone: the publish path's replay must still prove the named review stands live and exact.
 */
export function buildReviewDossier(input: ReviewDossierBuildInput): ReviewDossierPublication {
    const persisted = persistedReviewDossier(input.persisted);
    const dossier = selectPublicationRecord(persisted, input);
    assertPublicationAgreement(dossier, input);
    return { dossier, canonical: serializeReviewDossier(dossier), fromPersisted: dossier === persisted };
}

/**
 * Recovery has already proven a stable exact landed reviewer publication and its journal payload.
 * Reuse the verified record that preceded that POST, preserving unknown historical attribution.
 * This path never authorizes a new POST; fresh publications must use buildReviewDossier instead.
 */
export function recoverReviewDossier(input: ReviewDossierBuildInput): ReviewDossierPublication {
    const persisted = persistedReviewDossier(input.persisted);
    if (persisted === undefined) {
        return buildReviewDossier(input);
    }
    assertPublicationAgreement(persisted, input);
    return { dossier: persisted, canonical: serializeReviewDossier(persisted), fromPersisted: true };
}

function selectPublicationRecord(persisted: ReviewDossier | undefined, input: ReviewDossierBuildInput): ReviewDossier {
    if (persisted !== undefined && publishedReviewId(persisted) !== undefined) {
        return persisted;
    }
    if (input.draws !== undefined) {
        return assembleFromDraws(input, input.draws);
    }
    // An unpublished record is bundle-writable and no evidence that a review landed, so it never
    // supplies a fresh publication's draws.
    return fail(
        `review.json must carry draws for head ${input.plan.headSha}: one { stance, reviewerModel, tier, outcome } entry per completed blind draw`
    );
}
