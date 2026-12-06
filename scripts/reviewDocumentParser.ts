/**
 * Parsing and shape contracts for the review and acceptance documents
 * (`review.json` / `acceptance.json`) posted by `review:publish` and
 * `review:accept`. Extracted from `publishReview.ts` so the publication
 * machinery and the document contract evolve independently.
 */
import { assertPublicationSafeEvidence } from './evidenceSafety.ts';
import { composeReviewCommentBody, fail, type ReviewCommentContent } from './prContract.ts';
import { assertReviewDocumentFormat, parseApprovalEvidence, renderLegacyApprovalBody } from './reviewApprovalFormat.ts';
import { readReviewFindingSources } from './reviewDossier.ts';

import type { ReviewFindingSource, ReviewModelTier } from './reviewDossier.ts';

export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES';

export type ReviewComment = {
    path: string;
    line: number;
    side: 'LEFT' | 'RIGHT';
    defect: string;
    consequence: string;
    done: string;
    /** Required for new plan-carrying findings; exact draw pairs that independently found this defect. */
    sources?: ReviewFindingSource[];
};

/** One completed blind review draw: one stance performed by one reviewer model. */
export type ReviewDraw = {
    stance: string;
    reviewerModel: string;
    tier: ReviewModelTier;
    outcome: 'clean' | 'findings';
    session?: { id: string; headSha: string };
};

/** One candidate finding the orchestrator discarded, with its one-line reason. Never posted. */
export type ReviewDiscard = {
    finding: string;
    reason: string;
};

export type ApprovalEvidence = {
    headSha: string;
    claims: { observable: string; verification: string; observed: string }[];
};

/**
 * The orchestrator's delivery authorization (#3376, spec #3367 AC-005): a distinct authorization
 * bound to the current head (through the document's evidence), the durable evidence-manifest
 * digest, the reviewer App's approval review id, the observed unresolved-thread count, and the
 * delivery intent. Acceptance-only: a review document carrying it is refused.
 */
export type DeliveryAuthorization = {
    intent: 'deliver';
    approvalReviewId: number;
    unresolvedThreads: number;
    evidenceManifestDigest: string;
};

export type AcceptanceDocument = ReviewDocument;

export type ReviewDocument = {
    format?: 'compact-v1';
    event: ReviewEvent;
    body: string;
    comments: ReviewComment[];
    evidence?: ApprovalEvidence;
    /**
     * The model that performed the review stance, in the same token form
     * `lane:open --model` records (e.g. `glm-5.3`, `glm-5.3-flash`). Required
     * on fresh review publications so `review:publish` can enforce the
     * reviewer-diversity rule and its governing same-model admission policy.
     */
    reviewerModel?: string;
    /**
     * Legacy same-model fallback when no other harness model was available:
     * one non-empty line naming what was unavailable. Its presence is the
     * deliberate fallback assertion, and the published body must still name the
     * reviewer model so the deviation is recorded in the review itself.
     */
    modelExhaustion?: string;
    /**
     * The round's completed draws. Required on a fresh plan-carrying reviewer publication, where
     * `review:publish` derives the head's durable record from them and enforces the risk plan's
     * stance floor; optional on the parse so legacy bundles and exact replays read unchanged.
     */
    draws?: ReviewDraw[];
    /** The orchestrator's discarded candidates: shape-checked and evidence-safe, never posted. */
    discarded?: ReviewDiscard[];
    /**
     * Acceptance-only delivery authorization: `parseAcceptanceDocument` sets it from the
     * `authorization` block, and `parseReviewDocument` refuses that key, so a review document
     * never carries it. Absent on legacy acceptance bundles with no evidence manifest to bind.
     */
    authorization?: DeliveryAuthorization;
};

function assertReviewDocumentCarriesNoAuthorization(record: Record<string, unknown>): void {
    if ('authorization' in record && record.authorization !== undefined) {
        fail('review.json must not carry authorization; delivery authorization is acceptance-only');
    }
}

export function parseReviewDocument(value: unknown): ReviewDocument {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('review.json must be an object');
    }
    const record = value as Record<string, unknown>;
    assertReviewDocumentCarriesNoAuthorization(record);
    assertReviewDocumentFormat(record);
    if (record.event !== 'APPROVE' && record.event !== 'REQUEST_CHANGES') {
        fail('review.json event must be APPROVE or REQUEST_CHANGES');
    }
    const rawComments = commentsArray(record.comments);
    if (record.event === 'APPROVE' && rawComments.length > 0) {
        fail('APPROVE must carry no comments; an inline comment opens a thread that blocks the merge');
    }
    const comments = parseCommentEntries(rawComments);
    const body = typeof record.body === 'string' ? record.body : '';
    if (record.event === 'REQUEST_CHANGES') {
        if (comments.length === 0) {
            fail('REQUEST_CHANGES requires comments');
        }
        if (body.trim() === '') {
            fail('REQUEST_CHANGES requires a top-level body');
        }
    }
    if (record.event === 'APPROVE' && body.trim() === '') {
        fail('APPROVE requires a body stating what was attacked and held');
    }
    const declared = { ...extractDeclaredModelFields(record), ...extractRoundRecordFields(record) };
    if ('evidence' in record && record.evidence !== undefined) {
        if (record.event !== 'APPROVE') {
            fail('REQUEST_CHANGES must not carry approval evidence');
        }
        const evidence = parseApprovalEvidence(record.evidence);
        if (record.format === 'compact-v1') {
            return { format: record.format, event: record.event, body, comments, evidence, ...declared };
        }
        return {
            event: record.event,
            body: renderLegacyApprovalBody(body, evidence),
            comments,
            evidence,
            ...declared,
        };
    }
    if (record.format === 'compact-v1') {
        fail('compact-v1 requires APPROVE with evidence');
    }
    return { event: record.event, body, comments, ...declared };
}

/**
 * The optional model fields, omitted entirely when absent: JSON cannot carry `undefined`, and
 * callers (and spec fixtures) distinguish "document declares no model" from a set value by key
 * presence.
 */
const DRAW_KEYS = ['outcome', 'reviewerModel', 'stance', 'tier'].join(',');
const DISCARD_KEYS = ['finding', 'reason'].join(',');
const DRAW_TIERS: ReadonlySet<string> = new Set(['economy', 'standard', 'strongest']);
const DRAW_OUTCOMES: ReadonlySet<string> = new Set(['clean', 'findings']);

function roundRecordEntry(value: unknown, label: string, keys: string): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail(`${label} must be an object`);
    }
    const entry = value as Record<string, unknown>;
    const actual = Object.keys(entry).sort().join(',');
    if (actual !== keys) {
        fail(`${label} fields must be ${keys}, found ${actual}`);
    }
    return entry;
}

/** A recorded round value: a non-empty string carrying the published-evidence safety rules. */
function roundRecordString(value: unknown, label: string): string {
    if (typeof value !== 'string') {
        fail(`${label} must be a string`);
    }
    assertPublicationSafeEvidence(label, [value]);
    return value;
}

function roundRecordToken<Value extends string>(value: unknown, label: string, allowed: ReadonlySet<string>): Value {
    if (typeof value !== 'string' || !allowed.has(value)) {
        fail(`${label} must be one of ${[...allowed].join(', ')}, found ${JSON.stringify(value) ?? typeof value}`);
    }
    return value as Value;
}

function parseDraws(value: unknown): ReviewDraw[] {
    if (!Array.isArray(value)) {
        fail('review.json draws must be an array');
    }
    const seen = new Set<string>();
    return value.map((raw: unknown, index) => {
        const label = `review.json draws[${index}]`;
        const hasSession = raw !== null && typeof raw === 'object' && !Array.isArray(raw) && 'session' in raw;
        const entry = roundRecordEntry(
            raw,
            label,
            hasSession ? 'outcome,reviewerModel,session,stance,tier' : DRAW_KEYS
        );
        const draw: ReviewDraw = {
            stance: roundRecordString(entry.stance, `${label}.stance`),
            reviewerModel: roundRecordString(entry.reviewerModel, `${label}.reviewerModel`),
            tier: roundRecordToken<ReviewModelTier>(entry.tier, `${label}.tier`, DRAW_TIERS),
            outcome: roundRecordToken<ReviewDraw['outcome']>(entry.outcome, `${label}.outcome`, DRAW_OUTCOMES),
        };
        if (hasSession) {
            const session = roundRecordEntry(entry.session, `${label}.session`, 'headSha,id');
            draw.session = {
                id: roundRecordString(session.id, `${label}.session.id`),
                headSha: roundRecordString(session.headSha, `${label}.session.headSha`),
            };
        }
        // One stance may carry several draws on distinct models; an exact repeat is one draw twice.
        const key = JSON.stringify([draw.stance, draw.reviewerModel]);
        if (seen.has(key)) {
            fail(`${label} repeats stance ${draw.stance} on ${draw.reviewerModel}`);
        }
        seen.add(key);
        return draw;
    });
}

function parseDiscards(value: unknown): ReviewDiscard[] {
    if (!Array.isArray(value)) {
        fail('review.json discarded must be an array');
    }
    return value.map((raw: unknown, index) => {
        const label = `review.json discarded[${index}]`;
        const entry = roundRecordEntry(raw, label, DISCARD_KEYS);
        return {
            finding: roundRecordString(entry.finding, `${label}.finding`),
            reason: roundRecordString(entry.reason, `${label}.reason`),
        };
    });
}

/** The round record fields, omitted entirely when absent, exactly like the model fields below. */
function extractRoundRecordFields(
    record: Record<string, unknown>
): Partial<Pick<ReviewDocument, 'draws' | 'discarded'>> {
    const fields: Partial<Pick<ReviewDocument, 'draws' | 'discarded'>> = {};
    if (record.draws !== undefined) {
        fields.draws = parseDraws(record.draws);
    }
    if (record.discarded !== undefined) {
        fields.discarded = parseDiscards(record.discarded);
    }
    return fields;
}

function extractDeclaredModelFields(
    record: Record<string, unknown>
): Partial<Pick<ReviewDocument, 'reviewerModel' | 'modelExhaustion'>> {
    const fields: Partial<Pick<ReviewDocument, 'reviewerModel' | 'modelExhaustion'>> = {};
    if (typeof record.reviewerModel === 'string') {
        fields.reviewerModel = record.reviewerModel;
    }
    if (record.modelExhaustion !== undefined) {
        if (typeof record.modelExhaustion !== 'string') {
            fail('review.json modelExhaustion must be a string');
        }
        const value = record.modelExhaustion.trim();
        // The repo's single-line convention (evidenceLine) rejects \r and the Unicode line
        // separators too, not just \n.
        if (value === '' || /[\r\n\u2028\u2029]/u.test(value)) {
            fail(
                'review.json modelExhaustion must be one non-empty line naming what made every other model unavailable'
            );
        }
        fields.modelExhaustion = value;
    }
    return fields;
}

export function assertPublicationEvidence(document: ReviewDocument, head: string): void {
    if (document.event === 'APPROVE' && document.evidence === undefined) {
        fail('new APPROVE publication requires evidence');
    }
    if (document.event === 'APPROVE' && document.format !== 'compact-v1') {
        fail('new APPROVE publication requires format: compact-v1');
    }
    if (document.evidence !== undefined && document.evidence.headSha !== head) {
        fail('approval evidence.headSha does not match the pull-request head');
    }
}

export function parseAcceptanceDocument(value: unknown): AcceptanceDocument {
    let stripped = value;
    let authorization: DeliveryAuthorization | undefined;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (record.authorization !== undefined) {
            authorization = parseDeliveryAuthorization(record.authorization);
            const { authorization: _authorization, ...rest } = record;
            stripped = rest;
        }
    }
    const document = parseReviewDocument(stripped);
    if (document.event !== 'APPROVE') {
        fail('acceptance.json must APPROVE');
    }
    let accepted: AcceptanceDocument = document;
    if (document.format !== 'compact-v1' && !document.body.startsWith(`${ACCEPTANCE_ATTRIBUTION}\n\n`)) {
        accepted = { ...document, body: `${ACCEPTANCE_ATTRIBUTION}\n\n${document.body}` };
    }
    return authorization === undefined ? accepted : { ...accepted, authorization };
}

const ACCEPTANCE_ATTRIBUTION = 'Orchestrator acceptance on behalf of jcosta33';

function parseDeliveryAuthorization(value: unknown): DeliveryAuthorization {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('acceptance.json authorization must be an object');
    }
    const record = value as Record<string, unknown>;
    if (record.intent !== 'deliver') {
        fail("acceptance.json authorization.intent must be 'deliver'");
    }
    const approvalReviewId = record.approvalReviewId;
    if (typeof approvalReviewId !== 'number' || !Number.isSafeInteger(approvalReviewId) || approvalReviewId <= 0) {
        fail('acceptance.json authorization.approvalReviewId must be a positive safe integer');
    }
    const unresolvedThreads = record.unresolvedThreads;
    if (typeof unresolvedThreads !== 'number' || !Number.isSafeInteger(unresolvedThreads) || unresolvedThreads < 0) {
        fail('acceptance.json authorization.unresolvedThreads must be a non-negative safe integer');
    }
    const evidenceManifestDigest = record.evidenceManifestDigest;
    if (typeof evidenceManifestDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(evidenceManifestDigest)) {
        fail('acceptance.json authorization.evidenceManifestDigest must be a sha256 hex digest');
    }
    return { intent: 'deliver', approvalReviewId, unresolvedThreads, evidenceManifestDigest };
}

function commentsArray(value: unknown): unknown[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        fail('review.json comments must be an array');
    }
    return value;
}

/**
 * The one place `defect` / `consequence` / `done` are still `unknown`: everything upstream of this
 * function reads raw JSON, and everything downstream trusts `ReviewCommentContent`. Each `typeof`
 * check below narrows a genuinely unknown value, unlike a check written against an input already
 * typed `string` — that version compiles clean but is unreachable, and an "unnecessary condition"
 * cleanup would delete it as dead code with nothing to object. Composing through
 * `composeReviewCommentBody` here, rather than after returning, keeps the byte-ceiling and format
 * failures for this comment's fields naming this comment's index too.
 */
function parseReviewCommentContent(
    fields: { defect: unknown; consequence: unknown; done: unknown },
    index: number
): ReviewCommentContent {
    const { defect, consequence, done } = fields;
    if (typeof defect !== 'string') {
        fail(`review.json comments[${index}] defect is invalid`);
    }
    if (typeof consequence !== 'string') {
        fail(`review.json comments[${index}] consequence is invalid`);
    }
    if (typeof done !== 'string') {
        fail(`review.json comments[${index}] done is invalid`);
    }
    const content: ReviewCommentContent = { defect, consequence, done };
    composeReviewCommentBody(content, `review.json comments[${index}]`);
    return content;
}

function parseCommentEntries(entries: unknown[]): ReviewComment[] {
    return entries.map((entry, index) => {
        if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            fail(`review.json comments[${index}] must be an object`);
        }
        const record = entry as Record<string, unknown>;
        if ('body' in record) {
            fail(`review.json comments[${index}] uses body; supply defect, consequence, and done instead`);
        }
        const path = record.path;
        const line = record.line;
        const side = record.side;
        if (typeof path !== 'string' || path === '') {
            fail(`review.json comments[${index}] path is invalid`);
        }
        if (typeof line !== 'number' || !Number.isSafeInteger(line) || line <= 0) {
            fail(`review.json comments[${index}] line is invalid`);
        }
        if (side !== 'LEFT' && side !== 'RIGHT') {
            fail(`review.json comments[${index}] side must be LEFT or RIGHT`);
        }
        const content = parseReviewCommentContent(
            { defect: record.defect, consequence: record.consequence, done: record.done },
            index
        );
        const comment: ReviewComment = { path, line, side, ...content };
        if ('sources' in record) {
            comment.sources = readReviewFindingSources(record.sources, `review.json comments[${index}] sources`);
        }
        return comment;
    });
}
