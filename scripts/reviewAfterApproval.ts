import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { REVIEWER_BOT_NODE_ID, type GhSession } from './githubAppIdentity.ts';
import { requiredHostedInstant, successfulHealthCompletedAt } from './healthGateProvenance.ts';
import { fail } from './prContract.ts';
import { reviewPublicationPayload, reviewPublicationPayloadDigest } from './publishReview.ts';
import { currentMutationOwnerFence } from './pullRequestMutationLock.ts';
import { renderReviewDocumentBody } from './reviewApprovalFormat.ts';
import { afterApprovalRoundPath, reviewBundlePath } from './reviewBundleLocator.ts';
import { parseReviewDocument, type ReviewDocument } from './reviewDocumentParser.ts';
import { deliveryAuthorization, publishedReviewId } from './reviewDossierViews.ts';
import { nativeAuthorizedEvidenceDigest, parseNativeReviewDossier } from './reviewGeneralDossier.ts';
import { recordedPublicationReplay } from './reviewPublicationBinding.ts';
import {
    exactOrDismissedCopy,
    recordedReviewStands,
    type RecoveryInspection,
    type RemotePublishedReview,
} from './reviewPublicationRemoteInspection.ts';

import type {
    PreparedReviewPublication,
    PublishReviewCoordinatorDependencies,
    PublishReviewPort,
} from './publishReview.ts';

export { afterApprovalRoundPath } from './reviewBundleLocator.ts';

type PriorApprovalOptions = {
    requireLatest?: boolean;
    recoveryLiveHead?: string;
    rootOnly?: boolean;
};

type AuthenticatedApproval = {
    id: number;
    document: ReviewDocument;
    remote: RemotePublishedReview;
};

function assertApprovalRecord(
    dossier: ReturnType<typeof parseNativeReviewDossier>,
    number: number,
    head: string,
    approvalId: number
): void {
    const authorization = deliveryAuthorization(dossier);
    if (
        dossier.pr !== number ||
        dossier.headSha !== head ||
        publishedReviewId(dossier) !== approvalId ||
        authorization?.reviewId !== approvalId ||
        authorization.approvalReviewId !== approvalId ||
        (dossier.format === 'dossier-v2' &&
            authorization.evidenceManifestDigest !== nativeAuthorizedEvidenceDigest(dossier))
    ) {
        fail('after-approval requires the exact dossier-bound approval and authorization for this head');
    }
}

function authenticateApproval(
    number: number,
    head: string,
    approvalId: number,
    bundle: string,
    port: PublishReviewPort,
    recoveryLiveHead?: string,
    rootApprovalId?: number
): AuthenticatedApproval {
    const root = reviewBundlePath(port.primaryRoot(), number, head);
    const dossier = parseNativeReviewDossier(port.readReviewJson(join(bundle, 'dossier.json')));
    assertApprovalRecord(dossier, number, head, approvalId);
    let document = parseReviewDocument(port.readReviewJson(join(bundle, 'review.json')));
    if (rootApprovalId !== undefined) {
        if (dossier.format !== 'dossier-v2' || approvalId <= rootApprovalId) {
            fail('after-approval requires a generated supplemental approval');
        }
        document = afterApprovalDocument(document, rootApprovalId, 'APPROVE');
    }
    const remote = port.remoteReview?.(number, approvalId);
    if (
        remote === undefined ||
        remote.id !== approvalId ||
        document.event !== 'APPROVE' ||
        (dossier.format === 'dossier-v2' && !isDeepStrictEqual(document.evidence?.claims, dossier.evidence)) ||
        recordedPublicationReplay(
            number,
            head,
            document,
            REVIEWER_BOT_NODE_ID,
            { ...port, remoteReview: (_number, id) => (id === approvalId ? remote : undefined) },
            recoveryLiveHead,
            bundle === root ? undefined : bundle,
            dossier.format === 'dossier-v2'
        ) !== approvalId
    ) {
        fail('after-approval requires the exact recorded reviewer approval to stand live');
    }
    return { id: approvalId, document, remote };
}

/** Authenticate the preserved root and, when selected, its generated replacement approval. */
export function assertPriorApproval(
    number: number,
    head: string,
    approvalId: number,
    port: PublishReviewPort,
    options: PriorApprovalOptions = {}
): [AuthenticatedApproval, ...AuthenticatedApproval[]] {
    const { requireLatest = true, recoveryLiveHead, rootOnly = false } = options;
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const dossier = parseNativeReviewDossier(port.readReviewJson(join(bundle, 'dossier.json')));
    const rootId = publishedReviewId(dossier) ?? fail('after-approval requires a dossier-bound root approval');
    const approvals: [AuthenticatedApproval, ...AuthenticatedApproval[]] = [
        authenticateApproval(number, head, rootId, bundle, port, recoveryLiveHead),
    ];
    if (approvalId !== rootId) {
        if (rootOnly) {
            fail('reapprove requires the original dossier-bound early approval');
        }
        if (dossier.format !== 'dossier-v2') {
            fail('after-approval requires the exact dossier-bound approval and authorization for this head');
        }
        approvals.push(
            authenticateApproval(
                number,
                head,
                approvalId,
                afterApprovalRoundPath(bundle, rootId),
                port,
                recoveryLiveHead,
                rootId
            )
        );
    }
    if (requireLatest) {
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
    return approvals;
}

export function assertAfterApprovalDocument(document: ReviewDocument): void {
    if (document.event !== 'REQUEST_CHANGES' || document.comments.length === 0) {
        fail('after-approval requires REQUEST_CHANGES with inline comments');
    }
}

/** Remove only the unique authenticated approval ancestors from recovery candidates. */
export function excludePriorApproval(
    number: number,
    head: string,
    approvalId: number,
    inspection: RecoveryInspection,
    port: PublishReviewPort
): RecoveryInspection {
    const approvals = assertPriorApproval(number, head, approvalId, port, {
        requireLatest: false,
        recoveryLiveHead: inspection.head,
    });
    for (const approval of approvals) {
        const document = { ...approval.document, body: renderReviewDocumentBody(approval.document) };
        const unauthorizedAncestor = (inspection.otherActorReviews ?? []).some((review) =>
            exactOrDismissedCopy(review, document, head, review.actorNodeId)
        );
        if (unauthorizedAncestor) {
            fail('after-approval recovery found an unauthorized approval ancestor copy');
        }
        const matches = inspection.reviews.filter((review) => review.id === approval.id);
        if (
            matches.length !== 1 ||
            !recordedReviewStands(
                matches[0]!,
                { ...approval.document, body: renderReviewDocumentBody(approval.document) },
                head,
                REVIEWER_BOT_NODE_ID,
                inspection.head
            )
        ) {
            fail('after-approval recovery cannot prove a unique authenticated approval ancestor');
        }
    }
    const ancestorIds = new Set(approvals.map((approval) => approval.id));
    return { ...inspection, reviews: inspection.reviews.filter((review) => !ancestorIds.has(review.id)) };
}

export function afterApprovalDocument(
    document: ReviewDocument,
    approvalId: number,
    event: ReviewDocument['event'] = 'REQUEST_CHANGES'
): ReviewDocument {
    if (event === 'REQUEST_CHANGES') {
        assertAfterApprovalDocument(document);
        return { ...document, body: `${document.body} Prior reviewer approval: ${approvalId}.` };
    }
    if (document.event !== 'APPROVE') {
        fail('reapprove requires a fresh APPROVE document');
    }
    return { ...document, body: `${document.body} Reapproves prior early reviewer approval: ${approvalId}.` };
}

export function assertApprovalHealth(
    number: number,
    head: string,
    port: PublishReviewPort,
    priorApprovalId?: number,
    options: { requirePriorLatest?: boolean } = {}
): void {
    if (port.approvalHealth === undefined) {
        fail('fresh APPROVE requires complete hosted Health gates evidence');
    }
    const completedAt = successfulHealthCompletedAt(number, head, port.approvalHealth(number, head));
    if (priorApprovalId !== undefined) {
        const ancestors = assertPriorApproval(number, head, priorApprovalId, port, {
            requireLatest: options.requirePriorLatest ?? true,
            rootOnly: true,
        });
        const prior = ancestors[0];
        const submittedAt = requiredHostedInstant(prior.remote.submittedAt, 'prior approval submission');
        if (submittedAt >= completedAt) {
            fail('reapprove requires the original approval to strictly precede successful Health gates completion');
        }
    }
}

export function parsePublishReviewArgs(
    args: string[],
    command: 'review:publish' | 'review:accept' = 'review:publish'
): { number?: number; help: boolean; afterApprovalId?: number; reapproveId?: number } {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const value = Number(args[0]);
    const flag = args[1];
    let afterApprovalId: number | undefined;
    if (args.length === 3 && (flag === '--after-approval' || flag === '--reapprove')) {
        afterApprovalId = Number(args[2]);
    }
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
    if (flag === '--reapprove') {
        return { number: value, help: false, reapproveId: afterApprovalId };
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

function readAfterApprovalDigest(
    number: number,
    head: string,
    approvalId: number,
    port: PublishReviewPort,
    event: ReviewDocument['event']
): string {
    const round = afterApprovalRoundPath(reviewBundlePath(port.primaryRoot(), number, head), approvalId);
    const document = parseReviewDocument(port.readReviewJson(join(round, 'review.json')));
    const body = renderReviewDocumentBody(afterApprovalDocument(document, approvalId, event));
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
    event?: ReviewDocument['event'];
    primaryRoot: string;
    session: GhSession;
    port: PublishReviewPort;
    dependencies: PublishReviewCoordinatorDependencies;
    prepare: (
        number: number,
        port: PublishReviewPort,
        actorNodeId: string,
        afterApprovalId: number,
        event?: ReviewDocument['event']
    ) => PreparedReviewPublication;
}): Promise<void> {
    const { number, approvalId, primaryRoot, session, port, dependencies, prepare } = input;
    const event = input.event ?? 'REQUEST_CHANGES';
    const head = port.pullRequest(number).head;
    const digest = readAfterApprovalDigest(number, head, approvalId, port, event);
    await dependencies.serializeMutation(
        primaryRoot,
        number,
        (boundary) => {
            const lockedPort = dependencies.reviewPort(session, primaryRoot, boundary.markRemoteMutationAttempt);
            const lockedDigest = readAfterApprovalDigest(number, head, approvalId, lockedPort, event);
            if (lockedPort.pullRequest(number).head !== head || lockedDigest !== digest) {
                fail('after-approval input changed before acquiring the publication fence');
            }
            const prepared = prepare(number, lockedPort, REVIEWER_BOT_NODE_ID, approvalId, event);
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
