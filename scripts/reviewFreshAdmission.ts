import { join } from 'node:path';

import { ORCHESTRATOR_USER_NODE_ID } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';
import { assertFreshAfterApprovalSessions } from './reviewAfterApproval.ts';
import { assertReviewerModelDiversity, type AuthorshipLabel } from './reviewerModelDiversity.ts';
import { REVIEW_RISK_PLAN_NAME } from './reviewPublicationBinding.ts';
import { warnReviewRoundPublicationEscalation } from './reviewPublicationEscalation.ts';

import type { PublishReviewPort } from './publishReview.ts';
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
