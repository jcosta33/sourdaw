import { join } from 'node:path';

import { ORCHESTRATOR_USER_NODE_ID } from './githubAppIdentity.ts';
import { fail, PR_STATE } from './prContract.ts';
import { assertFreshAfterApprovalSessions } from './reviewAfterApproval.ts';
import { assertReviewerModelDiversity, type AuthorshipLabel } from './reviewerModelDiversity.ts';
import { REVIEW_RISK_PLAN_NAME } from './reviewPublicationBinding.ts';
import { warnReviewRoundPublicationEscalation } from './reviewPublicationEscalation.ts';

import type { PreparedReviewPublication, PublishReviewPort } from './publishReview.ts';
import type { ReviewDocument } from './reviewDocumentParser.ts';

export function assertFreshReviewAdmission(input: {
    number: number;
    head: string;
    bundle: string;
    roundBundle?: string;
    document: ReviewDocument;
    port: PublishReviewPort;
    actorNodeId: string;
    afterApprovalId?: number;
    general: boolean;
    replaysRecordedPublication: boolean;
    labels: readonly AuthorshipLabel[];
}): void {
    const {
        number,
        head,
        bundle,
        roundBundle,
        document,
        port,
        actorNodeId,
        afterApprovalId,
        general,
        replaysRecordedPublication,
        labels,
    } = input;
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID && !replaysRecordedPublication) {
        if (afterApprovalId !== undefined && !general) {
            assertFreshAfterApprovalSessions(number, head, document, port);
        }
        if (!general && !port.bundleFileExists(join(bundle, REVIEW_RISK_PLAN_NAME))) {
            assertReviewerModelDiversity({ actorNodeId, authorLabels: labels, document });
        }
        warnReviewRoundPublicationEscalation({ number, head, bundle, port, roundBundle });
    }
}

export function selectGeneralReviewContext(
    number: number,
    head: string,
    port: PublishReviewPort
): {
    selectionBase: string | undefined;
    general: boolean;
    generalBaseRefName: string | undefined;
} {
    if (port.generalReviewPolicy === undefined) {
        return { selectionBase: undefined, general: false, generalBaseRefName: undefined };
    }
    const selectionBase =
        port.liveReviewMergeBase?.(number, head) ?? fail('general review policy requires a live merge base');
    const general = port.generalReviewPolicy(selectionBase);
    if (!general) {
        return { selectionBase, general, generalBaseRefName: undefined };
    }
    const generalBaseRefName =
        port.liveReviewBaseRefName?.(number, head) ?? fail('general review requires a live base branch');
    return { selectionBase, general, generalBaseRefName };
}

export function assertPostedReviewIdentity(
    posted: ReturnType<PublishReviewPort['postReview']>,
    actorNodeId: string,
    prepared: PreparedReviewPublication
): void {
    if (posted.actorNodeId !== actorNodeId) {
        fail(`review was posted by actor ${posted.actorNodeId} (${posted.login}), not ${actorNodeId}`);
    }
    if (
        actorNodeId === ORCHESTRATOR_USER_NODE_ID &&
        (posted.actorType !== 'User' || posted.commitId !== prepared.head)
    ) {
        fail('orchestrator acceptance response does not match the User actor and prepared head');
    }
    if (
        (prepared.afterApprovalId !== undefined || prepared.generalBase !== undefined) &&
        posted.commitId !== prepared.head
    ) {
        fail(
            prepared.afterApprovalId === undefined
                ? 'review response does not match the prepared head'
                : 'after-approval review response does not match the prepared head'
        );
    }
}

export function assertPreparedReviewContext(
    number: number,
    prepared: PreparedReviewPublication,
    port: PublishReviewPort
): void {
    const pullRequest = port.pullRequest(number);
    if (pullRequest.state !== PR_STATE.OPEN) {
        fail(`pull request is ${pullRequest.state}; refusing to post a review`);
    }
    if (pullRequest.head !== prepared.head) {
        fail('pull-request head moved; refusing to post a stale review');
    }
    if (
        prepared.generalBaseRefName !== undefined &&
        port.liveReviewBaseRefName?.(number, prepared.head) !== prepared.generalBaseRefName
    ) {
        fail('review base branch moved; refusing to post a stale review');
    }
    if (prepared.blindSessionBase !== undefined) {
        if (
            port.liveReviewMergeBase === undefined ||
            port.liveReviewMergeBase(number, prepared.head) !== prepared.blindSessionBase
        ) {
            fail('review governing merge base moved; refusing to post a stale review');
        }
    }
}
