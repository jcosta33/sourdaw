import { join } from 'node:path';

import { REVIEWER_BOT_NODE_ID, type GhSession } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import { reviewBundlePath } from './prepareReview.ts';
import { reviewPublicationPayload, reviewPublicationPayloadDigest } from './publishReview.ts';
import { currentMutationOwnerFence } from './pullRequestMutationLock.ts';
import { renderReviewDocumentBody } from './reviewApprovalFormat.ts';
import { parseReviewDocument, type ReviewDocument } from './reviewDocumentParser.ts';
import { deliveryAuthorization, publishedReviewId } from './reviewDossierViews.ts';
import { parseNativeReviewDossier } from './reviewGeneralDossier.ts';
import { recordedPublicationReplay } from './reviewPublicationBinding.ts';
import { recordedReviewStands, type RecoveryInspection } from './reviewPublicationRemoteInspection.ts';

import type {
    PreparedReviewPublication,
    PublishReviewCoordinatorDependencies,
    PublishReviewPort,
} from './publishReview.ts';

export function afterApprovalRoundPath(bundle: string, approvalId: number): string {
    if (!Number.isSafeInteger(approvalId) || approvalId <= 0) {
        fail('after-approval requires a positive exact review id');
    }
    return join(bundle, 'after-approval', String(approvalId));
}

/** Authenticate the original approval and its authorization before admitting a new finding. */
export function assertPriorApproval(
    number: number,
    head: string,
    approvalId: number,
    port: PublishReviewPort,
    requireLatest = true,
    recoveryLiveHead?: string
): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const dossier = parseNativeReviewDossier(port.readReviewJson(join(bundle, 'dossier.json')));
    const authorization = deliveryAuthorization(dossier);
    if (
        dossier.pr !== number ||
        dossier.headSha !== head ||
        publishedReviewId(dossier) !== approvalId ||
        authorization?.reviewId !== approvalId ||
        authorization.approvalReviewId !== approvalId
    ) {
        fail('after-approval requires the exact dossier-bound approval and authorization for this head');
    }
    const prior = parseReviewDocument(port.readReviewJson(join(bundle, 'review.json')));
    if (
        prior.event !== 'APPROVE' ||
        recordedPublicationReplay(
            number,
            head,
            prior,
            REVIEWER_BOT_NODE_ID,
            port,
            recoveryLiveHead,
            undefined,
            dossier.format === 'dossier-v2'
        ) !== approvalId
    ) {
        fail('after-approval requires the exact recorded reviewer approval to stand live');
    }
    if (!requireLatest) {
        return;
    }
    if (port.reviewState === undefined) {
        fail('after-approval requires a complete review-state reader');
    }
    const state = port.reviewState(number, head);
    if (
        state.latestReviewerStateOnHead !== 'APPROVED' ||
        state.latestReviewerReviewDatabaseId !== approvalId ||
        state.latestReviewerCommitOid !== head
    ) {
        fail('after-approval requires the specified approval to be the latest reviewer review on this head');
    }
}

export function assertAfterApprovalDocument(document: ReviewDocument): void {
    if (document.event !== 'REQUEST_CHANGES' || document.comments.length === 0) {
        fail('after-approval requires REQUEST_CHANGES with inline comments');
    }
}

/** Remove only the independently authenticated approval from recovery candidates. */
export function excludePriorApproval(
    number: number,
    head: string,
    approvalId: number,
    inspection: RecoveryInspection,
    port: PublishReviewPort
): RecoveryInspection {
    assertPriorApproval(number, head, approvalId, port, false, inspection.head);
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const document = parseReviewDocument(port.readReviewJson(join(bundle, 'review.json')));
    const matches = inspection.reviews.filter((review) => review.id === approvalId);
    if (
        matches.length !== 1 ||
        !recordedReviewStands(
            matches[0]!,
            { ...document, body: renderReviewDocumentBody(document) },
            head,
            REVIEWER_BOT_NODE_ID,
            inspection.head
        )
    ) {
        fail('after-approval recovery cannot prove the original approval candidate');
    }
    return { ...inspection, reviews: inspection.reviews.filter((review) => review.id !== approvalId) };
}

export function afterApprovalDocument(document: ReviewDocument, approvalId: number): ReviewDocument {
    assertAfterApprovalDocument(document);
    return { ...document, body: `${document.body} Prior reviewer approval: ${approvalId}.` };
}

export function parsePublishReviewArgs(
    args: string[],
    command: 'review:publish' | 'review:accept' = 'review:publish'
): { number?: number; help: boolean; afterApprovalId?: number } {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const value = Number(args[0]);
    const afterApprovalId = args.length === 3 && args[1] === '--after-approval' ? Number(args[2]) : undefined;
    if (
        !Number.isSafeInteger(value) ||
        value <= 0 ||
        (args.length !== 1 &&
            (command !== 'review:publish' ||
                afterApprovalId === undefined ||
                !/^[1-9][0-9]*$/u.test(args[2] ?? '') ||
                !Number.isSafeInteger(afterApprovalId)))
    ) {
        fail(`usage: pnpm ${command} <pr-number>`);
    }
    if (afterApprovalId === undefined) {
        return { number: value, help: false };
    }
    return { number: value, help: false, afterApprovalId };
}

/** Where both rounds carry receipts, a follow-up cannot reuse an earlier session. */
export function assertFreshAfterApprovalSessions(
    number: number,
    head: string,
    document: ReviewDocument,
    port: PublishReviewPort
): void {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const prior = parseReviewDocument(port.readReviewJson(join(bundle, 'review.json')));
    const priorIds = new Set(
        (prior.draws ?? []).flatMap((draw) => (draw.session === undefined ? [] : [draw.session.id]))
    );
    if ((document.draws ?? []).some((draw) => draw.session !== undefined && priorIds.has(draw.session.id))) {
        fail('after-approval review cannot reuse a prior round session receipt');
    }
}

export function afterApprovalRoundFor(
    primaryRoot: string,
    number: number,
    head: string,
    approvalId: number | undefined
): string | undefined {
    if (approvalId === undefined) {
        return undefined;
    }
    return afterApprovalRoundPath(reviewBundlePath(primaryRoot, number, head), approvalId);
}

function readAfterApprovalDigest(number: number, head: string, approvalId: number, port: PublishReviewPort): string {
    const round = afterApprovalRoundPath(reviewBundlePath(port.primaryRoot(), number, head), approvalId);
    const document = parseReviewDocument(port.readReviewJson(join(round, 'review.json')));
    const body = renderReviewDocumentBody(afterApprovalDocument(document, approvalId));
    let base: string | undefined;
    if (port.generalReviewPolicy !== undefined) {
        base = port.liveReviewMergeBase?.(number, head) ?? fail('general review policy requires a live merge base');
    }
    const generalBase = base !== undefined && port.generalReviewPolicy?.(base) === true ? base : undefined;
    return reviewPublicationPayloadDigest(
        reviewPublicationPayload({ commitId: head, event: document.event, body, comments: document.comments }),
        generalBase
    );
}

export async function coordinateAfterApproval(input: {
    number: number;
    approvalId: number;
    primaryRoot: string;
    session: GhSession;
    port: PublishReviewPort;
    dependencies: PublishReviewCoordinatorDependencies;
    prepare: (
        number: number,
        port: PublishReviewPort,
        actorNodeId: string,
        afterApprovalId: number
    ) => PreparedReviewPublication;
}): Promise<void> {
    const { number, approvalId, primaryRoot, session, port, dependencies, prepare } = input;
    const head = port.pullRequest(number).head;
    const digest = readAfterApprovalDigest(number, head, approvalId, port);
    await dependencies.serializeMutation(
        primaryRoot,
        number,
        (boundary) => {
            const lockedPort = dependencies.reviewPort(
                session,
                primaryRoot,
                boundary.markRemoteMutationAttempt,
                boundary.markDefinitiveNoMutationHttpStatus
            );
            const lockedDigest = readAfterApprovalDigest(number, head, approvalId, lockedPort);
            if (lockedPort.pullRequest(number).head !== head || lockedDigest !== digest) {
                fail('after-approval input changed before acquiring the publication fence');
            }
            const prepared = prepare(number, lockedPort, REVIEWER_BOT_NODE_ID, approvalId);
            if (prepared.head !== head || prepared.payloadDigest !== digest) {
                fail('after-approval input changed before acquiring the publication fence');
            }
            return Promise.resolve(dependencies.publish(number, prepared, lockedPort, boundary));
        },
        {
            reviewPublication: {
                expectedHead: head,
                payloadDigest: digest,
                reviewerActorNodeId: REVIEWER_BOT_NODE_ID,
                afterApprovalId: approvalId,
                ownerFence: currentMutationOwnerFence,
            },
        }
    );
}
