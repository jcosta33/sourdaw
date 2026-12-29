#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { join } from 'node:path';

import {
    REVIEWER_BOT_NODE_ID,
    ORCHESTRATOR_USER_NODE_ID,
    assertRequiredRepository,
    authenticateRole,
    resolvePrimaryRoot,
    spawnCapture,
    type GhSession,
} from './githubAppIdentity.ts';
import { composeReviewCommentBody, fail } from './prContract.ts';
import { readReviewBundleContext, reviewBundlePath, type ReviewBundleContext } from './prepareReview.ts';
import {
    type PullRequestRemoteMutationBoundary,
    type PullRequestReviewPublicationMutationBoundary,
    type PullRequestReviewPublicationMutationSerialization,
    currentMutationOwnerFence,
    isReviewPublicationPullRequestMutationLockOwner,
    pullRequestMutationLockRef,
    readPullRequestMutationLockOid,
    readPullRequestMutationLockOwner,
    withPullRequestReviewPublicationMutationLock,
} from './pullRequestMutationLock.ts';
import { assertIndependentReviewerApproval, type ReviewState } from './pullRequestReviewState.ts';
import { type PublicReview, type PublicReviewComment } from './reconstructReviewRounds.ts';
import {
    afterApprovalDocument,
    assertApprovalHealth,
    coordinateAfterApproval,
    afterApprovalRoundPath,
    afterApprovalRoundFor,
    assertPriorApproval,
    parsePublishReviewArgs,
} from './reviewAfterApproval.ts';
import {
    assertSameApprovalContext,
    publicationApprovalContext,
    prepareReviewerPolicyDossier,
    type LiveReviewComparison,
} from './reviewApprovalContext.ts';
import { renderReviewDocumentBody } from './reviewApprovalFormat.ts';
import { assertReviewCommentLinesInBundleDiff } from './reviewCommentDiffPreflight.ts';
import {
    assertPublicationEvidence,
    parseAcceptanceDocument,
    parseReviewDocument,
    type AcceptanceDocument,
    type ReviewComment,
    type ReviewDocument,
    type ReviewEvent,
} from './reviewDocumentParser.ts';
import {
    assertFreshReviewAdmission,
    assertPreparedReviewContext,
    assertPostedReviewIdentity,
    selectGeneralReviewContext,
} from './reviewFreshAdmission.ts';
import { assertGeneralReviewDocumentShape } from './reviewGeneralPublication.ts';
import {
    REVIEW_RISK_PLAN_NAME,
    assertAcceptanceAuthorization,
    assertAcceptanceDossierAccounting,
    bundleReplaysRecordedPublication,
    recordAcceptanceAuthorization,
    recordedPublicationReplay,
    recordPublicationBindings,
} from './reviewPublicationBinding.ts';
import { type PublishedReviewComment, type RemotePublishedReview } from './reviewPublicationRemoteInspection.ts';
import { shellPort } from './reviewPublicationShellPort.ts';
import { assertPublicReviewTextSafe } from './reviewStructuralAdmission.ts';

import type { GateProvenanceFacts } from './healthGateProvenance.ts';
import type { AuthorshipLabel } from './reviewerModelDiversity.ts';

export { shellPort } from './reviewPublicationShellPort.ts';
export { parsePublishReviewArgs } from './reviewAfterApproval.ts';

export type { PublishedReviewComment } from './reviewPublicationRemoteInspection.ts';

export { renderReviewDocumentBody } from './reviewApprovalFormat.ts';
export {
    parseAcceptanceDocument,
    parseReviewDocument,
    type ApprovalEvidence,
    type ReviewComment,
    type ReviewDocument,
    type ReviewEvent,
} from './reviewDocumentParser.ts';

/**
 * GitHub's review-creation request and the review it hands back use two different vocabularies:
 * the request says `APPROVE` / `REQUEST_CHANGES` / `COMMENT`, the response says `APPROVED` /
 * `CHANGES_REQUESTED` / `COMMENTED`. GitHub can also silently coerce the requested event — most
 * observed when the PR closed or merged between bundle prep and posting — and return 200 with a
 * review whose recorded state does not match what was asked for. Map the two vocabularies
 * explicitly rather than by string coincidence, so a coercion is never mistaken for success.
 */
export const EXPECTED_REVIEW_STATE: Record<ReviewEvent, string> = {
    APPROVE: 'APPROVED',
    REQUEST_CHANGES: 'CHANGES_REQUESTED',
};

export type PublishReviewPort = {
    primaryRoot: () => string;
    pullRequest: (number: number) => {
        state: string;
        head: string;
        mergeable?: string;
        labels?: AuthorshipLabel[];
        /** GitHub's `createdAt`; a plan-less bundle publishes only for a pull request opened before plans existed. */
        createdAt?: string;
    };
    readReviewJson: (path: string) => unknown;
    bundleFileExists: (path: string) => boolean;
    readBundleDiff: (path: string) => string | Buffer;
    writeBundleText?: (path: string, contents: string) => void;
    assertApprovalContext?: (number: number, head: string, bundle: string) => ReviewBundleContext;
    /**
     * The live merge base, patch and numstat for the head, read from git objects. A fresh
     * plan-carrying publication binds its plan and `diff.patch` to them before any remote write.
     */
    liveReviewComparison?: (number: number, head: string) => LiveReviewComparison;
    liveReviewMergeBase?: (number: number, head: string) => string;
    liveReviewBaseRefName?: (number: number, head: string) => string;
    sameModelBlindSessionsPolicy?: (base: string) => boolean;
    generalReviewPolicy?: (base: string) => boolean;
    reviewState?: (number: number, expectedHead: string) => ReviewState;
    approvalHealth?: (number: number, head: string) => GateProvenanceFacts;
    postReview: (input: {
        number: number;
        commitId: string;
        event: ReviewEvent;
        body: string;
        comments: ReviewComment[];
    }) => { id: number; actorNodeId: string; login: string; actorType?: string; commitId?: string };
    /**
     * The public comments one posted review carries, with their database ids, in creation order
     * (#3375, spec #3367 AC-004). Needed only when a bundle dossier awaits its publication binding.
     */
    reviewComments?: (number: number, reviewId: number) => PublishedReviewComment[];
    /**
     * One already-posted review by id, or undefined when no such review stands. Needed only when a
     * bundle dossier records a publication and the run must replay it instead of re-posting.
     */
    remoteReview?: (number: number, reviewId: number) => RemotePublishedReview | undefined;
    /**
     * The pull request's whole public review history and review comments, read to count reviewer
     * request-changes rounds for the advisory escalation warning (ADR 0070).
     */
    publicReviews?: (number: number) => PublicReview[];
    publicReviewComments?: (number: number) => PublicReviewComment[];
    log: (message: string) => void;
};

export type PublishReviewAuthentication = {
    minted: { actorNodeId: string };
    session: GhSession;
};

export type PublishReviewCoordinatorDependencies = {
    primaryRoot: () => string;
    serializeMutation: PullRequestReviewPublicationMutationSerialization;
    authenticateReviewer: (primaryRoot: string) => Promise<PublishReviewAuthentication>;
    repositoryName: (session: GhSession, primaryRoot: string) => string;
    reviewPort: (
        session: GhSession,
        primaryRoot: string,
        markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt']
    ) => PublishReviewPort;
    publish: (
        number: number,
        prepared: PreparedReviewPublication,
        port: PublishReviewPort,
        boundary: PullRequestReviewPublicationMutationBoundary
    ) => number;
};

export function reviewPublicationPayload(input: {
    commitId: string;
    event: ReviewEvent;
    body: string;
    comments: ReviewComment[];
}): string {
    return JSON.stringify({
        commit_id: input.commitId,
        event: input.event,
        body: input.body,
        comments: input.comments.map((comment) => ({
            path: comment.path,
            line: comment.line,
            side: comment.side,
            body: composeReviewCommentBody(comment),
        })),
    });
}

export function reviewPublicationPayloadDigest(payload: string, generalBase?: string): string {
    const framed = generalBase === undefined ? payload : JSON.stringify(['general-v1', generalBase, payload]);
    const digest = createHash('sha256').update(framed).digest('hex');
    if (generalBase !== undefined) {
        return `general-v1:${digest}`;
    }
    return digest;
}

export type PreparedReviewPublication = {
    head: string;
    document: ReviewDocument;
    payloadDigest: string;
    approvalContext?: ReviewBundleContext;
    blindSessionBase?: string;
    generalBase?: string;
    generalBaseRefName?: string;
    afterApprovalId?: number;
};

function readPublicationDocument(
    number: number,
    head: string,
    port: PublishReviewPort,
    actorNodeId: string,
    afterApprovalId?: number,
    general = false,
    event: ReviewEvent = 'REQUEST_CHANGES'
) {
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const roundBundle = afterApprovalId === undefined ? undefined : afterApprovalRoundPath(bundle, afterApprovalId);
    if (!general && roundBundle !== undefined && !port.bundleFileExists(join(bundle, REVIEW_RISK_PLAN_NAME))) {
        fail('after-approval requires the pinned review risk plan');
    }
    const documentName = actorNodeId === ORCHESTRATOR_USER_NODE_ID ? 'acceptance.json' : 'review.json';
    let parsed: unknown;
    try {
        parsed = port.readReviewJson(join(roundBundle ?? bundle, documentName));
    } catch {
        fail(`missing ${documentName} at ${join(roundBundle ?? bundle, documentName)}`);
    }
    if (general) {
        assertGeneralReviewDocumentShape(parsed);
    }
    let document =
        actorNodeId === ORCHESTRATOR_USER_NODE_ID ? parseAcceptanceDocument(parsed) : parseReviewDocument(parsed);
    if (afterApprovalId !== undefined) {
        document = afterApprovalDocument(document, afterApprovalId, event);
    }
    return { bundle, roundBundle, document };
}

function prepareReviewPublication(
    number: number,
    port: PublishReviewPort,
    actorNodeId = REVIEWER_BOT_NODE_ID,
    afterApprovalId?: number,
    event: ReviewEvent = 'REQUEST_CHANGES'
): PreparedReviewPublication {
    const pullRequest = port.pullRequest(number);
    const head = pullRequest.head;
    const { selectionBase, general, generalBaseRefName } = selectGeneralReviewContext(number, head, port);
    const { bundle, roundBundle, document } = readPublicationDocument(
        number,
        head,
        port,
        actorNodeId,
        afterApprovalId,
        general,
        event
    );
    if (afterApprovalId !== undefined && event === 'APPROVE' && pullRequest.mergeable !== 'MERGEABLE') {
        fail('reapprove requires a structurally mergeable pull request');
    }
    if (afterApprovalId !== undefined && event === 'APPROVE' && !general) {
        fail('reapprove requires the general-v1 review policy');
    }
    assertPublicationEvidence(document, head);
    // Reviewer diversity bounds a fresh post. The review-round escalation warning is advisory and
    // never blocks. A recorded replay posts nothing and skips the warning. The warning precedes
    // approval context and comment preflight so an escalated pull request is named even when the
    // manifest cannot be read (#4754).
    const replaysRecordedPublication = bundleReplaysRecordedPublication(bundle, port, roundBundle);
    assertFreshReviewAdmission({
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
        labels: pullRequest.labels ?? [],
    });
    if (actorNodeId === ORCHESTRATOR_USER_NODE_ID || !replaysRecordedPublication) {
        assertPublicReviewTextSafe(document);
    }
    // The approval context and the comment preflight run before the dossier publication, and the
    // order matters: a refusal here must not have written the canonical dossier.
    const approvalContext = publicationApprovalContext(number, head, document, port);
    assertReviewCommentLinesInBundleDiff(document.comments, port.readBundleDiff(join(bundle, 'diff.patch')).toString());
    // A fresh reviewer APPROVE over unresolved review threads can never authorize its head, and the
    // persisted publication then replays forever without an authorization, stranding the head until
    // a new commit and a full fresh round (#5436). Refused here, on the preflight route every
    // publication takes, before the dossier is written; replays and the orchestrator acceptance
    // route (which carries its own thread gate) stay ungated.
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID && !replaysRecordedPublication && document.event === 'APPROVE') {
        assertApprovalWithoutOpenThreads(number, head, port);
    }
    if (afterApprovalId !== undefined) {
        assertPriorApproval(number, head, afterApprovalId, port, {
            requireLatest: !replaysRecordedPublication,
            rootOnly: document.event === 'APPROVE',
        });
    }
    const blindSessionBase = prepareReviewerPolicyDossier({
        number,
        head,
        createdAt: pullRequest.createdAt,
        labels: pullRequest.labels ?? [],
        bundle,
        document,
        port,
        actorNodeId,
        approvalContext,
        replaysRecordedPublication,
        roundBundle,
        general,
        generalBase: general ? selectionBase : undefined,
        generalBaseRefName,
    });
    return {
        head,
        document,
        afterApprovalId,
        approvalContext,
        generalBase: general ? selectionBase : undefined,
        generalBaseRefName,
        blindSessionBase: afterApprovalId === undefined ? blindSessionBase : readReviewBundleContext(bundle).baseSha,
        payloadDigest: reviewPublicationPayloadDigest(
            reviewPublicationPayload({
                commitId: head,
                event: document.event,
                body: renderReviewDocumentBody(document),
                comments: document.comments,
            }),
            general ? selectionBase : undefined
        ),
    };
}

function publishPreparedReviewForActor(
    actorNodeId: string,
    number: number,
    prepared: PreparedReviewPublication,
    port: PublishReviewPort,
    boundary?: PullRequestReviewPublicationMutationBoundary
): number {
    assertPreparedReviewContext(number, prepared, port);
    const roundBundle = afterApprovalRoundFor(port.primaryRoot(), number, prepared.head, prepared.afterApprovalId);
    const document =
        actorNodeId === ORCHESTRATOR_USER_NODE_ID
            ? parseAcceptanceDocument(prepared.document)
            : parseReviewDocument(prepared.document);
    if (actorNodeId === ORCHESTRATOR_USER_NODE_ID) {
        assertAcceptancePreconditions(number, prepared.head, document, port);
    }
    assertPublicationEvidence(document, prepared.head);
    const context = publicationApprovalContext(number, prepared.head, document, port);
    if (context !== undefined) {
        assertSameApprovalContext(prepared.approvalContext, context);
    }
    const body = renderReviewDocumentBody(document);
    const payloadDigest = reviewPublicationPayloadDigest(
        reviewPublicationPayload({
            commitId: prepared.head,
            event: document.event,
            body,
            comments: document.comments,
        }),
        prepared.generalBase
    );
    if (payloadDigest !== prepared.payloadDigest) {
        fail('review-publication payload does not match the prepared digest');
    }
    // A follow-up replay still binds the original approval, even though the later review is now latest.
    if (prepared.afterApprovalId !== undefined) {
        assertPriorApproval(number, prepared.head, prepared.afterApprovalId, port, {
            requireLatest: false,
            rootOnly: document.event === 'APPROVE',
        });
    }
    // A dossier that already records its publication replays it: the exact same review stands
    // live, so this run reports its id instead of posting a duplicate.
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID) {
        const replayed = recordedPublicationReplay(
            number,
            prepared.head,
            document,
            actorNodeId,
            port,
            undefined,
            roundBundle,
            prepared.generalBase !== undefined
        );
        if (replayed !== undefined) {
            port.log(String(replayed));
            return replayed;
        }
    }
    if (prepared.afterApprovalId !== undefined) {
        assertPriorApproval(number, prepared.head, prepared.afterApprovalId, port);
    }
    if (
        prepared.afterApprovalId !== undefined &&
        document.event === 'APPROVE' &&
        port.pullRequest(number).mergeable !== 'MERGEABLE'
    ) {
        fail('reapprove requires a structurally mergeable pull request');
    }
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID && document.event === 'APPROVE' && prepared.generalBase !== undefined) {
        assertApprovalHealth(number, prepared.head, port, prepared.afterApprovalId);
        const refreshedContext =
            publicationApprovalContext(number, prepared.head, document, port) ?? fail('fresh APPROVE lost its context');
        assertSameApprovalContext(prepared.approvalContext, refreshedContext);
        if (prepared.afterApprovalId !== undefined) {
            assertPriorApproval(number, prepared.head, prepared.afterApprovalId, port, { rootOnly: true });
            if (port.pullRequest(number).mergeable !== 'MERGEABLE') {
                fail('reapprove requires a structurally mergeable pull request');
            }
        }
        assertApprovalWithoutOpenThreads(number, prepared.head, port);
        assertPreparedReviewContext(number, prepared, port);
    }
    const journal: Parameters<PullRequestReviewPublicationMutationBoundary['journalReviewPublication']>[0] = {
        expectedHead: prepared.head,
        payloadDigest: prepared.payloadDigest,
        reviewerActorNodeId: actorNodeId,
    };
    if (prepared.afterApprovalId !== undefined) {
        journal.afterApprovalId = prepared.afterApprovalId;
    }
    boundary?.journalReviewPublication(journal);
    const posted = port.postReview({
        number,
        commitId: prepared.head,
        event: document.event,
        body,
        comments: document.comments,
    });
    assertPostedReviewIdentity(posted, actorNodeId, prepared);
    if (prepared.afterApprovalId !== undefined && document.event === 'APPROVE') {
        assertPreparedReviewContext(number, prepared, port);
    }
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID) {
        recordPublicationBindings(
            number,
            prepared.head,
            document,
            posted.id,
            port,
            true,
            roundBundle,
            prepared.generalBase !== undefined
        );
    } else {
        recordAcceptanceAuthorization(number, prepared.head, document.authorization, posted.id, port);
    }
    port.log(String(posted.id));
    return posted.id;
}

function assertAcceptancePreconditions(
    number: number,
    head: string,
    document: AcceptanceDocument,
    port: PublishReviewPort
): void {
    if (port.reviewState === undefined) {
        fail('orchestrator acceptance requires a complete independent review-state reader');
    }
    const state = port.reviewState(number, head);
    assertIndependentReviewerApproval(number, state);
    assertAcceptanceDossierAccounting(number, head, port);
    assertAcceptanceAuthorization(number, head, document.authorization, state.unresolvedThreads, port);
}

/**
 * A reviewer APPROVE is the delivery authorization (#4584), and the authorization binds only when
 * no review threads remain unresolved — an approval posted over open threads can never authorize
 * its head, and the persisted publication then replays forever without one, stranding the head
 * until a new commit and a full fresh round (#5436). Refuse before any remote write, naming the
 * open threads; resolve them and publish again.
 */
function assertApprovalWithoutOpenThreads(number: number, head: string, port: PublishReviewPort): void {
    if (port.reviewState === undefined) {
        fail(`an approval of pull request ${String(number)} requires a review-state reader to prove no open threads`);
    }
    const state = port.reviewState(number, head);
    if (state.unresolvedThreads > 0) {
        fail(
            `pull request ${String(number)} head ${head.slice(0, 9)} has ${String(state.unresolvedThreads)} unresolved review thread(s); an approval cannot authorize delivery over open threads — resolve them and publish again`
        );
    }
}

export function publishPreparedReview(
    number: number,
    prepared: PreparedReviewPublication,
    port: PublishReviewPort,
    boundary?: PullRequestReviewPublicationMutationBoundary
): number {
    return publishPreparedReviewForActor(REVIEWER_BOT_NODE_ID, number, prepared, port, boundary);
}

export function publishPreparedAcceptance(
    number: number,
    prepared: PreparedReviewPublication,
    port: PublishReviewPort,
    boundary?: PullRequestReviewPublicationMutationBoundary
): number {
    return publishPreparedReviewForActor(ORCHESTRATOR_USER_NODE_ID, number, prepared, port, boundary);
}

export function publishReview(
    number: number,
    port: PublishReviewPort,
    boundary?: PullRequestReviewPublicationMutationBoundary
): number {
    // The open-thread approval gate lives in prepareReviewPublication, on the route every
    // publication takes (#5436); this wrapper only pairs prepare with the reviewer post.
    const prepared = prepareReviewPublication(number, port);
    return publishPreparedReview(number, prepared, port, boundary);
}

export function defaultPublishReviewCoordinatorDependencies(): PublishReviewCoordinatorDependencies {
    return {
        primaryRoot: () => resolvePrimaryRoot(),
        serializeMutation: withPullRequestReviewPublicationMutationLock,
        authenticateReviewer: (primaryRoot) => authenticateRole({ primaryRoot, role: 'reviewer' }),
        repositoryName: (session, primaryRoot) =>
            spawnCapture('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
                env: session.env,
                cwd: primaryRoot,
            }),
        reviewPort: (session, primaryRoot, markRemoteMutationAttempt) =>
            shellPort(session, primaryRoot, spawnCapture, markRemoteMutationAttempt),
        publish: publishPreparedReview,
    };
}

async function coordinateReviewPublication(
    number: number,
    dependencies: PublishReviewCoordinatorDependencies,
    actorNodeId: string,
    afterApprovalId?: number,
    event: ReviewEvent = 'REQUEST_CHANGES'
): Promise<void> {
    const primaryRoot = dependencies.primaryRoot();
    try {
        const auth = await dependencies.authenticateReviewer(primaryRoot);
        try {
            if (auth.minted.actorNodeId !== actorNodeId) {
                fail(`authenticated actor ${auth.minted.actorNodeId} is not ${actorNodeId}`);
            }
            assertRequiredRepository(dependencies.repositoryName(auth.session, primaryRoot));
            const preflightPort = dependencies.reviewPort(auth.session, primaryRoot, () => undefined);
            if (afterApprovalId !== undefined) {
                await coordinateAfterApproval({
                    number,
                    approvalId: afterApprovalId,
                    event,
                    primaryRoot,
                    session: auth.session,
                    port: preflightPort,
                    dependencies,
                    prepare: prepareReviewPublication,
                });
                return;
            }
            const prepared = prepareReviewPublication(number, preflightPort, actorNodeId);
            if (actorNodeId === ORCHESTRATOR_USER_NODE_ID) {
                assertAcceptancePreconditions(
                    number,
                    prepared.head,
                    parseAcceptanceDocument(prepared.document),
                    preflightPort
                );
            }
            await dependencies.serializeMutation(
                primaryRoot,
                number,
                (boundary) =>
                    new Promise((resolve) => {
                        resolve(
                            dependencies.publish(
                                number,
                                prepared,
                                dependencies.reviewPort(auth.session, primaryRoot, boundary.markRemoteMutationAttempt),
                                boundary
                            )
                        );
                    }),
                {
                    reviewPublication: {
                        expectedHead: prepared.head,
                        payloadDigest: prepared.payloadDigest,
                        reviewerActorNodeId: auth.minted.actorNodeId,
                        ownerFence: currentMutationOwnerFence,
                    },
                }
            );
        } finally {
            auth.session.dispose();
        }
    } catch (error) {
        const recovery = retainedReviewPublicationRecoveryCommand(primaryRoot, number);
        if (recovery === undefined) {
            throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`${message}; retained exact review-publication owner: ${recovery}`, { cause: error });
    }
}

export async function coordinatePublishReview(
    number: number,
    dependencies: PublishReviewCoordinatorDependencies = defaultPublishReviewCoordinatorDependencies(),
    afterApprovalId?: number,
    event: ReviewEvent = 'REQUEST_CHANGES'
): Promise<void> {
    return coordinateReviewPublication(number, dependencies, REVIEWER_BOT_NODE_ID, afterApprovalId, event);
}

export type AcceptReviewCoordinatorDependencies = Omit<PublishReviewCoordinatorDependencies, 'authenticateReviewer'> & {
    authenticateOrchestrator: () => Promise<PublishReviewAuthentication>;
};

export async function coordinateOrchestratorAcceptance(
    number: number,
    dependencies: AcceptReviewCoordinatorDependencies
): Promise<void> {
    const { authenticateOrchestrator: authenticate, ...shared } = dependencies;
    return coordinateReviewPublication(
        number,
        { ...shared, authenticateReviewer: authenticate },
        ORCHESTRATOR_USER_NODE_ID
    );
}

function retainedReviewPublicationRecoveryCommand(primaryRoot: string, number: number): string | undefined {
    try {
        const ownerOid = readPullRequestMutationLockOid(primaryRoot, pullRequestMutationLockRef(number), number);
        if (ownerOid === undefined) {
            return undefined;
        }
        const owner = readPullRequestMutationLockOwner(primaryRoot, ownerOid, number);
        if (!isReviewPublicationPullRequestMutationLockOwner(owner)) {
            return undefined;
        }
        return `pnpm review:publish:recover ${number} --owner ${ownerOid}`;
    } catch {
        return undefined;
    }
}

export async function runPublishReviewCli(
    args: string[],
    dependencies?: PublishReviewCoordinatorDependencies
): Promise<number> {
    const parsed = parsePublishReviewArgs(args);
    if (parsed.help) {
        console.log('Usage: pnpm review:publish <pr-number> [--after-approval <review-id> | --reapprove <review-id>]');
        return 0;
    }
    if (parsed.number === undefined) {
        fail('usage: pnpm review:publish <pr-number>');
    }
    await coordinatePublishReview(
        parsed.number,
        dependencies,
        parsed.reapproveId ?? parsed.afterApprovalId,
        parsed.reapproveId === undefined ? 'REQUEST_CHANGES' : 'APPROVE'
    );
    return 0;
}
