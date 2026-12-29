/**
 * Bundle-side dossier work for review publication (#3375, spec #3367 AC-004; ADR 0054, ADR 0070):
 * the advisory review-round escalation, deriving the canonical dossier from review.json before the
 * POST, replaying an already-recorded publication instead of re-posting, and binding the landed
 * review's public ids into the record after the POST.
 *
 * Split out of publishReview.ts to keep that module under the script-file line ceiling; the
 * publication flow itself stays there.
 */

import { join } from 'node:path';

import { fail } from './prContract.ts';
import {
    readBundleGeneratedSet,
    readReviewBundleContext,
    reviewBundlePath,
    type ReviewBundleContext,
} from './prepareReview.ts';
import { renderReviewDocumentBody } from './reviewApprovalFormat.ts';
import { changedReviewPaths } from './reviewDiffSummary.ts';
import { REVIEW_DOSSIER_FORMAT, appendReviewDossierEvents, parseReviewDossier } from './reviewDossier.ts';
import { serializeReviewDossier } from './reviewDossierChain.ts';
import { buildReviewDossier, exhaustionFallbackInput, persistedReviewDossier } from './reviewDossierPublication.ts';
import {
    acceptedFindings,
    completedStances,
    deliveryAuthorization,
    publishedFindings,
    publishedReviewId,
} from './reviewDossierViews.ts';
import {
    appendNativeReviewDossierEvents,
    nativeAuthorizedEvidenceDigest,
    parseNativeReviewDossier,
    serializeNativeReviewDossier,
} from './reviewGeneralDossier.ts';
import { prepareGeneralDossierPublication } from './reviewGeneralPublication.ts';
import { publishedCommentMatchesDocument, recordedReviewStands } from './reviewPublicationRemoteInspection.ts';
import { parseReviewRiskPlan, planReviewRisk, type ReviewRiskPlan } from './reviewRiskPolicy.ts';
import { assertReviewDrawFloor, assertReviewEvidenceClaimsSafe } from './reviewStructuralAdmission.ts';

import type { PublishReviewPort } from './publishReview.ts';
import type { ReviewState } from './pullRequestReviewState.ts';
import type { DeliveryAuthorization, ReviewDocument } from './reviewDocumentParser.ts';
import type { AuthorshipLabel } from './reviewerModelDiversity.ts';

export const REVIEW_RISK_PLAN_NAME = 'risk-plan.json';
/**
 * The merge of #4399, when `review:prepare` began writing risk plans. A pull request opened at or
 * after it has always been prepared with a plan, so a plan-less bundle for it is a deleted plan.
 */
export const PLANLESS_REVIEW_BUNDLE_CUTOVER = '2026-09-19T06:51:45Z';
const REVIEW_DOSSIER_NAME = 'dossier.json';
/** Caller documents the retired contract required; ADR 0054 reads none of them. */
const RETIRED_CALLER_DOCUMENTS = ['stances.json', 'discarded.json', 'reassessment.json'] as const;

type BundleFileRead = { present: true; value: unknown } | { present: false };

/**
 * The publication port signals an absent bundle file by throwing, and a file that does not parse
 * arrives the same way. The port's own existence probe tells the two apart, so a file that is
 * present but unparseable is refused here instead of being mistaken for an absent legacy artifact.
 */
export function readBundleFile(port: PublishReviewPort, path: string): BundleFileRead {
    try {
        return { present: true, value: port.readReviewJson(path) };
    } catch {
        if (port.bundleFileExists(path)) {
            fail(`review bundle file at ${path} does not parse`);
        }
        return { present: false };
    }
}

function assertReviewRiskPlanBindsBundle(number: number, head: string, plan: ReviewRiskPlan, bundle: string): void {
    let manifest: ReviewBundleContext;
    try {
        manifest = readReviewBundleContext(bundle);
    } catch {
        fail(`review risk plan has no readable bundle manifest at ${join(bundle, 'manifest.json')}`);
    }
    if (plan.pr !== number) {
        fail(`review risk plan pr ${plan.pr} does not match pull request ${number}`);
    }
    if (plan.headSha !== head) {
        fail(`review risk plan headSha ${plan.headSha} does not match the live head ${head}`);
    }
    if (plan.pr !== manifest.pr) {
        fail(`review risk plan pr ${plan.pr} does not match the bundle manifest pr ${manifest.pr}`);
    }
    if (plan.headSha !== manifest.headSha) {
        fail(`review risk plan headSha ${plan.headSha} does not match the bundle manifest headSha ${manifest.headSha}`);
    }
    if (plan.baseSha !== manifest.baseSha) {
        fail(`review risk plan baseSha ${plan.baseSha} does not match the bundle manifest baseSha ${manifest.baseSha}`);
    }
}

/**
 * A fresh publication binds the bundle to live git objects and recomputes the plan from them with
 * the planner `review:prepare` used, so neither a hand-edited `risk-plan.json`, a replaced
 * `diff.patch`, nor a moved `baseSha` can lower the floor it is held to or steer the comment
 * preflight. The plan's `baseSha` is already bound to the manifest; here it must equal the live
 * merge base. Replays and recovered bindings are exempt: they post nothing and answer to the record
 * they bound.
 */
function assertReviewRiskPlanMatchesLiveDiff(
    number: number,
    plan: ReviewRiskPlan,
    bundle: string,
    port: PublishReviewPort
): void {
    if (port.liveReviewComparison === undefined) {
        fail('a fresh review publication requires the port to read the live comparison from git objects');
    }
    const live = port.liveReviewComparison(number, plan.headSha);
    const reprepare = `; re-run pnpm review:prepare ${number}`;
    if (live.mergeBase !== plan.baseSha) {
        fail(`review risk plan baseSha ${plan.baseSha} is not the live merge base ${live.mergeBase}${reprepare}`);
    }
    const bundleDiff = port.readBundleDiff(join(bundle, 'diff.patch'));
    const bundleBytes = typeof bundleDiff === 'string' ? Buffer.from(bundleDiff) : bundleDiff;
    const liveBytes = typeof live.patch === 'string' ? Buffer.from(live.patch) : live.patch;
    if (!bundleBytes.equals(liveBytes)) {
        fail(`bundle diff.patch differs from git diff ${plan.baseSha}...${plan.headSha}${reprepare}`);
    }
    const derived = planReviewRisk({
        pr: plan.pr,
        headSha: plan.headSha,
        baseSha: plan.baseSha,
        paths: changedReviewPaths(port.primaryRoot(), live.numstat),
    });
    if (derived.riskClasses.join(',') !== plan.riskClasses.join(',')) {
        fail(
            `review risk plan riskClasses ${plan.riskClasses.join(', ')} differ from the ${derived.riskClasses.join(', ')} the live diff earns`
        );
    }
}

export function persistCanonicalReviewDossier(
    publication: ReturnType<typeof buildReviewDossier>,
    bundle: string,
    port: PublishReviewPort
): void {
    if (publication.fromPersisted) {
        return;
    }
    if (port.writeBundleText === undefined) {
        fail(`review publication cannot write ${join(bundle, REVIEW_DOSSIER_NAME)}: the port has no bundle writer`);
    }
    port.writeBundleText(join(bundle, REVIEW_DOSSIER_NAME), publication.canonical);
}

/**
 * Whether this run replays a review its plan-carrying bundle already records. A replay posts
 * nothing: the recorded review was already admitted, and `recordedPublicationReplay` proves it
 * still stands exact. The escalation warning is not logged again for a replay.
 */
export function bundleReplaysRecordedPublication(
    bundle: string,
    port: PublishReviewPort,
    roundBundle = bundle
): boolean {
    return (
        (hasRiskPlan(bundle, port) || isGeneralDossier(bundle, roundBundle, port)) &&
        bundleRecordsPublication(roundBundle, port)
    );
}

/**
 * One log line naming the retired caller documents a bundle still carries, so an operator following
 * the old procedure learns they changed nothing. A `dossier.json` that is not the canonical record
 * is a retired caller input too; the derived record replaces it.
 */
function logIgnoredCallerDocuments(
    bundle: string,
    dossierRead: BundleFileRead | undefined,
    port: PublishReviewPort
): void {
    const ignored: string[] = RETIRED_CALLER_DOCUMENTS.filter((name) => port.bundleFileExists(join(bundle, name)));
    if (dossierRead?.present === true && persistedReviewDossier(dossierRead.value) === undefined) {
        ignored.push(`${REVIEW_DOSSIER_NAME} (caller input)`);
    }
    if (ignored.length > 0) {
        port.log(`review:publish ignores ${ignored.join(', ')} in ${bundle}: review.json is the only caller document`);
    }
}

/**
 * Whether the bundle carries a risk plan, and so a risk plan's gate. The plan's presence is what
 * distinguishes a bundle prepared under the current contract from a legacy one, whose dossier the
 * escalation warning must not read on its behalf (#4754).
 */
export function hasRiskPlan(bundle: string, port: PublishReviewPort): boolean {
    return readBundleFile(port, join(bundle, REVIEW_RISK_PLAN_NAME)).present;
}

/**
 * Whether a plan-carrying bundle's dossier already records its publication. A retired caller input
 * in `dossier.json`, or a persisted record whose POST never landed its binding, records no
 * publication and answers false.
 * The dossier's own presence gates the read, so a legacy bundle that carries none answers false
 * without the caller having to establish the risk plan first.
 */
function bundleRecordsPublication(bundle: string, port: PublishReviewPort): boolean {
    return bundleRecordedPublicationId(bundle, port) !== undefined;
}

export function bundleRecordedPublicationId(bundle: string, port: PublishReviewPort): number | undefined {
    const dossierRead = readBundleFile(port, join(bundle, REVIEW_DOSSIER_NAME));
    if (!dossierRead.present) {
        return undefined;
    }
    const value = dossierRead.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return undefined;
    }
    if (
        (value as { format?: unknown }).format !== REVIEW_DOSSIER_FORMAT &&
        (value as { format?: unknown }).format !== 'dossier-v2'
    ) {
        return undefined;
    }
    return publishedReviewId(parseNativeReviewDossier(value));
}

type DossierPublicationContext = {
    number: number;
    head: string;
    /** The live pull request's GitHub `createdAt`, read with its head; only a plan-less bundle needs it. */
    createdAt?: string;
    bundle: string;
    document: ReviewDocument;
    port: PublishReviewPort;
    /** The live pull request's authorship fences; admission and the dossier read this same set. */
    authorLabels?: readonly AuthorshipLabel[];
    freshAdmission?: (base: string | undefined) => void;
    roundBundle?: string;
    general?: boolean;
    generalBase?: string;
    generalBaseRefName?: string;
};

/** Milliseconds since the epoch for a GitHub UTC timestamp, or `undefined` when it is absent or not one. */
function readableInstant(timestamp: string | undefined): number | undefined {
    if (timestamp === undefined || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(timestamp)) {
        return undefined;
    }
    const instant = Date.parse(timestamp);
    return Number.isNaN(instant) ? undefined : instant;
}

/** A fresh plan-less publication is admitted only for a pull request GitHub records as opened before the cutover. */
function assertPlanlessBundlePredatesRiskPlans(number: number, planPath: string, createdAt: string | undefined): void {
    const opened = readableInstant(createdAt);
    if (opened === undefined) {
        fail(
            `missing review risk plan at ${planPath} and pull request #${number} has no readable createdAt; re-run pnpm review:prepare ${number}`
        );
    }
    if (opened >= Date.parse(PLANLESS_REVIEW_BUNDLE_CUTOVER)) {
        fail(
            `missing review risk plan at ${planPath}: pull request #${number} was opened at ${createdAt}, after risk plans began (${PLANLESS_REVIEW_BUNDLE_CUTOVER}); re-run pnpm review:prepare ${number}`
        );
    }
}

export function readReviewDossierBuildInput(
    input: DossierPublicationContext
): Parameters<typeof buildReviewDossier>[0] | undefined {
    const planPath = join(input.bundle, REVIEW_RISK_PLAN_NAME);
    const planRead = readBundleFile(input.port, planPath);
    if (!planRead.present) {
        // Legacy compatibility: a bundle whose manifest was prepared before `review:prepare` wrote
        // risk plans records no such generated file, so it publishes exactly as before.
        if (readBundleGeneratedSet(input.bundle)?.has(REVIEW_RISK_PLAN_NAME) === true) {
            fail(`missing review risk plan at ${planPath}; the bundle manifest records generating it`);
        }
        assertPlanlessBundlePredatesRiskPlans(input.number, planPath, input.createdAt);
        logIgnoredCallerDocuments(input.bundle, undefined, input.port);
        return undefined;
    }
    const plan = parseReviewRiskPlan(planRead.value);
    assertReviewRiskPlanBindsBundle(input.number, input.head, plan, input.bundle);
    assertReviewEvidenceClaimsSafe(input.document);
    const dossierRead = readBundleFile(input.port, join(input.roundBundle ?? input.bundle, REVIEW_DOSSIER_NAME));
    logIgnoredCallerDocuments(input.roundBundle ?? input.bundle, dossierRead, input.port);
    return {
        plan,
        persisted: dossierRead.present ? dossierRead.value : undefined,
        draws: input.document.draws,
        evidence: input.document.evidence?.claims ?? [],
        comments: input.document.comments,
        recommendation: input.document.event === 'APPROVE' ? 'approve' : 'request-changes',
        ...exhaustionFallbackInput(
            input.document,
            input.authorLabels,
            () => input.port.sameModelBlindSessionsPolicy?.(plan.baseSha) === true
        ),
    };
}

/** Fresh plan-carrying publications derive their record and meet the draw floor before any POST. */
export function prepareReviewDossierPublication(input: DossierPublicationContext): void {
    if (input.general === true) {
        prepareGeneralDossierPublication(input);
        return;
    }
    const buildInput = readReviewDossierBuildInput(input);
    if (buildInput === undefined) {
        input.freshAdmission?.(undefined);
        return;
    }
    const publication = buildReviewDossier(buildInput);
    if (publishedReviewId(publication.dossier) === undefined) {
        assertReviewRiskPlanMatchesLiveDiff(input.number, buildInput.plan, input.bundle, input.port);
        input.freshAdmission?.(buildInput.plan.baseSha);
        assertReviewDrawFloor(buildInput.plan, completedStances(publication.dossier));
    }
    persistCanonicalReviewDossier(publication, input.roundBundle ?? input.bundle, input.port);
}

export function isGeneralDossier(bundle: string, roundBundle: string | undefined, port: PublishReviewPort): boolean {
    const path = join(roundBundle ?? bundle, REVIEW_DOSSIER_NAME);
    if (!port.bundleFileExists(path)) {
        return false;
    }
    const read = readBundleFile(port, path);
    return (
        read.present &&
        typeof read.value === 'object' &&
        read.value !== null &&
        !Array.isArray(read.value) &&
        (read.value as { format?: unknown }).format === 'dossier-v2'
    );
}

export function assertGeneralDossierContext(
    dossier: ReturnType<typeof parseNativeReviewDossier>,
    number: number,
    head: string,
    bundle: string
): void {
    if (dossier.format !== 'dossier-v2') {
        return;
    }
    const manifest = readReviewBundleContext(bundle);
    if (
        dossier.pr !== number ||
        dossier.headSha !== head ||
        manifest.pr !== number ||
        manifest.headSha !== head ||
        manifest.baseSha !== dossier.baseSha
    ) {
        fail('general review dossier does not bind the journal and original manifest');
    }
}

/**
 * The dossier's recorded publication for this head, replayed (#3375, spec #3367 AC-004): when the
 * persisted record already binds a review id, the exact same review must stand live — same actor,
 * head, state, body, and comments — and every accepted finding must carry its public comment
 * binding. The run then reports that id instead of posting a duplicate. A recorded publication that
 * no longer stands, or stands differently, is corrupt evidence and fails closed before any write.
 * Returns undefined while the bundle records no publication: a legacy bundle (no risk plan) or a
 * dossier whose POST has not completed. Only recovery passes `recoveryLiveHead`, which lets a
 * reviewer approval that a later push dismissed stand as the recorded publication (#5046).
 */
export function recordedPublicationReplay(
    number: number,
    head: string,
    document: ReviewDocument,
    actorNodeId: string,
    port: PublishReviewPort,
    recoveryLiveHead?: string,
    roundBundle?: string,
    expectedGeneral = false
): number | undefined {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (
        !expectedGeneral &&
        readBundleFile(port, join(bundle, REVIEW_RISK_PLAN_NAME)).present !== true &&
        !isGeneralDossier(bundle, roundBundle, port)
    ) {
        // A manifest that records the plan while the file is absent is a refusal, exactly as at
        // dossier assembly; a bundle with neither is the legacy path and records no publication.
        if (readBundleGeneratedSet(bundle)?.has(REVIEW_RISK_PLAN_NAME) === true) {
            fail(
                `missing review risk plan at ${join(bundle, REVIEW_RISK_PLAN_NAME)}; the bundle manifest records generating it`
            );
        }
        return undefined;
    }
    const dossierPath = join(roundBundle ?? bundle, REVIEW_DOSSIER_NAME);
    const dossierRead = readBundleFile(port, dossierPath);
    if (!dossierRead.present) {
        if (expectedGeneral) {
            fail('general replay requires the original dossier');
        }
        return undefined;
    }
    const dossier = parseNativeReviewDossier(dossierRead.value);
    if (expectedGeneral && dossier.format !== 'dossier-v2') {
        fail('general replay requires the original v2 dossier');
    }
    assertGeneralDossierContext(dossier, number, head, bundle);
    const recorded = publishedReviewId(dossier);
    if (recorded === undefined) {
        return undefined;
    }
    if (dossier.pr !== number || dossier.headSha !== head) {
        fail(
            `review dossier records pr ${dossier.pr} head ${dossier.headSha}, not pull request ${number} head ${head}; refusing to replay it`
        );
    }
    if (port.remoteReview === undefined) {
        fail(`review publication ${recorded} is recorded but the port has no review inspector to replay it`);
    }
    const rendered = { ...document, body: renderReviewDocumentBody(document) };
    const remote = port.remoteReview(number, recorded);
    if (remote === undefined || !recordedReviewStands(remote, rendered, head, actorNodeId, recoveryLiveHead)) {
        fail(
            `recorded review publication ${recorded} does not stand live and exact for head ${head}; refusing to post a duplicate`
        );
    }
    const bound = new Set(publishedFindings(dossier).map((finding) => finding.findingId));
    const unbound = acceptedFindings(dossier).filter((finding) => !bound.has(finding.findingId));
    if (unbound.length > 0) {
        fail(
            `recorded review publication ${recorded} lacks public comment bindings for: ${unbound
                .map((finding) => finding.findingId)
                .join(', ')}`
        );
    }
    return recorded;
}

function assertCompleteReviewerIdentityForBinding(state: ReviewState, reviewId: number): void {
    if (
        state.latestReviewerCommitOid === null ||
        state.latestReviewerCommitOid === undefined ||
        (state.latestReviewerStateOnHead === 'APPROVED' && state.latestReviewerReviewDatabaseId === null)
    ) {
        fail(`review ${reviewId} has incomplete reviewer approval identity; retry when the live state is complete`);
    }
}

function assertExpectedGeneralFormat(
    dossier: ReturnType<typeof parseNativeReviewDossier>,
    expectedGeneral: boolean
): void {
    if (expectedGeneral && dossier.format !== 'dossier-v2') {
        fail('general review requires the original v2 dossier after publication');
    }
}

function requiresPublicationBinding(
    bundle: string,
    roundBundle: string | undefined,
    port: PublishReviewPort,
    expectedGeneral: boolean
): boolean {
    if (expectedGeneral) {
        return true;
    }
    if (
        readBundleFile(port, join(bundle, REVIEW_RISK_PLAN_NAME)).present !== true &&
        !isGeneralDossier(bundle, roundBundle, port)
    ) {
        if (readBundleGeneratedSet(bundle)?.has(REVIEW_RISK_PLAN_NAME) === true) {
            fail(
                `missing review risk plan at ${join(bundle, REVIEW_RISK_PLAN_NAME)}; the bundle manifest records generating it`
            );
        }
        return false;
    }
    return true;
}

function supplementalApprovalCanAuthorize(
    number: number,
    head: string,
    reviewId: number,
    bundle: string,
    port: PublishReviewPort
): boolean {
    if (port.supplementalApprovalContext === undefined) {
        fail('supplemental approval requires a complete final context reader');
    }
    const context = port.supplementalApprovalContext(number, head, bundle);
    if (context.kind === 'historical') {
        return false;
    }
    assertCompleteReviewerIdentityForBinding(context.review, reviewId);
    if (
        context.review.latestReviewerStateOnHead !== 'APPROVED' ||
        context.review.latestReviewerReviewDatabaseId !== reviewId ||
        context.review.latestReviewerCommitOid !== head ||
        context.review.unresolvedThreads !== 0
    ) {
        return false;
    }
    if (context.mergeable !== 'MERGEABLE') {
        fail(
            `supplemental approval binding requires live MERGEABLE before authorization; observed ${context.mergeable}`
        );
    }
    return true;
}

function approvalCanAuthorize(
    number: number,
    head: string,
    reviewId: number,
    bundle: string,
    port: PublishReviewPort,
    roundBundle?: string
): boolean {
    if (roundBundle !== undefined) {
        return supplementalApprovalCanAuthorize(number, head, reviewId, bundle, port);
    }
    if (port.reviewState === undefined) {
        fail(
            `review ${reviewId} approved a plan-carrying bundle but the port has no review-state reader to bind its delivery authorization`
        );
    }
    const state = port.reviewState(number, head);
    assertCompleteReviewerIdentityForBinding(state, reviewId);
    const current = port.pullRequest(number);
    return (
        current.state === 'OPEN' &&
        current.head === head &&
        state.latestReviewerStateOnHead === 'APPROVED' &&
        state.latestReviewerReviewDatabaseId === reviewId &&
        state.unresolvedThreads === 0
    );
}

/**
 * Appends the landed publication's public ids to the head's dossier (#3375, spec #3367 AC-004):
 * one `review-published` and one `finding-published` per posted comment, matched to the review
 * document positionally by review-time line, side, and composed body with a non-empty descriptive
 * path. An APPROVE for a plan-carrying
 * bundle then appends one `delivery-authorized` event in the same write, binding the just-posted
 * reviewer review to the dossier digest when that review remains the latest independent approval
 * on the head and no review threads remain unresolved — the reviewer publication is the delivery
 * authorization (#4584). The record was persisted before the POST; this binding is the record's
 * only post-write step, and it re-validates the whole chain before persisting. Legacy bundles carry
 * no dossier and bind nothing.
 */
export function recordPublicationBindings(
    number: number,
    head: string,
    document: ReviewDocument,
    reviewId: number,
    port: PublishReviewPort,
    authorizeDelivery = true,
    roundBundle?: string,
    expectedGeneral = false
): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (!requiresPublicationBinding(bundle, roundBundle, port, expectedGeneral)) {
        return;
    }
    const dossierPath = join(roundBundle ?? bundle, REVIEW_DOSSIER_NAME);
    const dossierRead = readBundleFile(port, dossierPath);
    if (!dossierRead.present) {
        fail(
            `missing ${expectedGeneral ? 'general ' : ''}review dossier at ${dossierPath} after review ${reviewId} posted`
        );
    }
    const dossier = parseNativeReviewDossier(dossierRead.value);
    assertExpectedGeneralFormat(dossier, expectedGeneral);
    assertGeneralDossierContext(dossier, number, head, bundle);
    if (publishedReviewId(dossier) !== undefined) {
        fail(
            `review dossier already binds publication ${publishedReviewId(dossier)}; refusing to rebind to ${reviewId}`
        );
    }
    if (port.reviewComments === undefined) {
        fail(`review ${reviewId} posted but the port has no review-comment reader to bind its public ids`);
    }
    const posted = port.reviewComments(number, reviewId);
    if (posted.length !== document.comments.length) {
        fail(
            `review ${reviewId} carries ${posted.length} public comments, not the document's ${document.comments.length}`
        );
    }
    const bindings = posted.map((comment, index) => {
        if (!publishedCommentMatchesDocument(comment, document.comments[index])) {
            fail(
                `review ${reviewId} comment ${index} (${comment.path}:${comment.line}:${comment.side}) does not match the document`
            );
        }
        return { kind: 'finding-published' as const, findingId: `comment-${index}`, reviewId, commentId: comment.id };
    });
    let bound = appendNativeReviewDossierEvents(dossier, [{ kind: 'review-published', reviewId }, ...bindings]);
    if (document.event === 'APPROVE' && authorizeDelivery) {
        if (approvalCanAuthorize(number, head, reviewId, bundle, port, roundBundle)) {
            bound = appendNativeReviewDossierEvents(bound, [
                {
                    kind: 'delivery-authorized',
                    reviewId,
                    approvalReviewId: reviewId,
                    unresolvedThreads: 0,
                    evidenceManifestDigest: nativeAuthorizedEvidenceDigest(bound),
                    intent: 'deliver',
                },
            ]);
        }
    }
    if (port.writeBundleText === undefined) {
        fail(`review publication cannot write ${dossierPath}: the port has no bundle writer`);
    }
    port.writeBundleText(dossierPath, serializeNativeReviewDossier(bound));
}

/**
 * Acceptance-time accounting gate (#3375, spec #3367 AC-004): the orchestrator may not accept a
 * head whose dossier records the review round incompletely. When the bundle carries a risk plan,
 * the dossier must exist, must name the landed publication, and must bind every accepted finding
 * to exactly one public comment; parsing the record re-validates its whole chain. A legacy bundle
 * prepared before dossiers existed carries neither file and is accepted exactly as before.
 */
export function assertAcceptanceDossierAccounting(number: number, head: string, port: PublishReviewPort): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (readBundleFile(port, join(bundle, REVIEW_RISK_PLAN_NAME)).present !== true) {
        if (readBundleGeneratedSet(bundle)?.has(REVIEW_RISK_PLAN_NAME) === true) {
            fail(
                `missing review risk plan at ${join(bundle, REVIEW_RISK_PLAN_NAME)}; the bundle manifest records generating it`
            );
        }
        return;
    }
    const dossierPath = join(bundle, REVIEW_DOSSIER_NAME);
    const dossierRead = readBundleFile(port, dossierPath);
    if (!dossierRead.present) {
        fail(`acceptance requires the head's review dossier at ${dossierPath}; the bundle carries a risk plan`);
    }
    const dossier = parseReviewDossier(dossierRead.value);
    const reviewId = publishedReviewId(dossier);
    if (reviewId === undefined) {
        fail(`acceptance requires the dossier to record its review publication; ${dossierPath} binds none`);
    }
    const bound = new Set(publishedFindings(dossier).map((finding) => finding.findingId));
    const unbound = acceptedFindings(dossier).filter((finding) => !bound.has(finding.findingId));
    if (unbound.length > 0) {
        fail(
            `acceptance requires every accepted finding to bind one public comment; unbound: ${unbound
                .map((finding) => finding.findingId)
                .join(', ')}`
        );
    }
}

/**
 * Whether the bundle carries its risk plan, failing when the manifest records generating one that
 * is absent. The three outcomes — plan present, legacy bundle, refusal — are the only ones every
 * gate in this module distinguishes.
 */
function bundleRiskPlanPresent(port: PublishReviewPort, bundle: string): boolean {
    const planPath = join(bundle, REVIEW_RISK_PLAN_NAME);
    if (readBundleFile(port, planPath).present) {
        return true;
    }
    if (readBundleGeneratedSet(bundle)?.has(REVIEW_RISK_PLAN_NAME) === true) {
        fail(`missing review risk plan at ${planPath}; the bundle manifest records generating it`);
    }
    return false;
}

function readBundleDossier(
    port: PublishReviewPort,
    bundle: string,
    label: string
): ReturnType<typeof parseReviewDossier> {
    const dossierPath = join(bundle, REVIEW_DOSSIER_NAME);
    const dossierRead = readBundleFile(port, dossierPath);
    if (!dossierRead.present) {
        fail(`${label} requires the head's review dossier at ${dossierPath}; the bundle carries a risk plan`);
    }
    return parseReviewDossier(dossierRead.value);
}

/**
 * Acceptance authorization gate (#3376, spec #3367 AC-005): a plan-carrying bundle's acceptance
 * must declare the authorization block, and every field must match the durable record and the
 * observed live state — the reviewer App's recorded publication id, the observed unresolved-thread
 * count, and the dossier's own evidence-manifest digest. A dossier already carrying the
 * authorization refuses a duplicate. A legacy bundle carries no evidence manifest to bind, so it
 * must not declare the block and is accepted exactly as before.
 */
export function assertAcceptanceAuthorization(
    number: number,
    head: string,
    authorization: DeliveryAuthorization | undefined,
    observedUnresolvedThreads: number,
    port: PublishReviewPort
): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (!bundleRiskPlanPresent(port, bundle)) {
        if (authorization !== undefined) {
            fail(`acceptance authorization cannot bind: the legacy bundle at ${bundle} carries no evidence manifest`);
        }
        return;
    }
    if (authorization === undefined) {
        fail(
            'acceptance of a plan-carrying bundle requires an authorization block: intent, approvalReviewId, unresolvedThreads, evidenceManifestDigest'
        );
    }
    const dossier = readBundleDossier(port, bundle, 'acceptance authorization');
    const approvalId = publishedReviewId(dossier);
    if (approvalId === undefined) {
        fail('acceptance authorization requires the dossier to record its review publication; it binds none');
    }
    if (authorization.approvalReviewId !== approvalId) {
        fail(
            `acceptance authorization approvalReviewId ${authorization.approvalReviewId} does not match the dossier's recorded publication ${approvalId}`
        );
    }
    if (authorization.unresolvedThreads !== observedUnresolvedThreads) {
        fail(
            `acceptance authorization unresolvedThreads ${authorization.unresolvedThreads} does not match the observed ${observedUnresolvedThreads}`
        );
    }
    if (authorization.evidenceManifestDigest !== dossier.dossierDigest) {
        fail(
            `acceptance authorization evidenceManifestDigest does not match the dossier's digest ${dossier.dossierDigest}`
        );
    }
    const existing = deliveryAuthorization(dossier);
    if (existing !== undefined) {
        fail(
            `review dossier already records delivery authorization ${existing.reviewId}; refusing a duplicate authorization`
        );
    }
}

/**
 * Appends the landed acceptance's delivery authorization to the head's dossier (#3376, spec #3367
 * AC-005), re-validating the whole chain before persisting — the same post-write binding pattern
 * as the reviewer publication. Legacy bundles carry no dossier and record nothing.
 */
export function recordAcceptanceAuthorization(
    number: number,
    head: string,
    authorization: DeliveryAuthorization | undefined,
    reviewId: number,
    port: PublishReviewPort
): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    if (!bundleRiskPlanPresent(port, bundle)) {
        return;
    }
    if (authorization === undefined) {
        fail(`acceptance ${reviewId} posted but carries no authorization block to record`);
    }
    const dossier = readBundleDossier(port, bundle, 'delivery authorization recording');
    const existing = deliveryAuthorization(dossier);
    if (existing !== undefined) {
        fail(
            `review dossier already records delivery authorization ${existing.reviewId}; refusing to rebind to ${reviewId}`
        );
    }
    const bound = appendReviewDossierEvents(dossier, [
        {
            kind: 'delivery-authorized',
            reviewId,
            approvalReviewId: authorization.approvalReviewId,
            evidenceManifestDigest: authorization.evidenceManifestDigest,
            unresolvedThreads: authorization.unresolvedThreads,
            intent: 'deliver',
        },
    ]);
    if (port.writeBundleText === undefined) {
        fail(`acceptance cannot write ${join(bundle, REVIEW_DOSSIER_NAME)}: the port has no bundle writer`);
    }
    port.writeBundleText(join(bundle, REVIEW_DOSSIER_NAME), serializeReviewDossier(bound));
}
