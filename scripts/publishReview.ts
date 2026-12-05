#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    REQUIRED_REPOSITORY,
    REVIEWER_BOT_NODE_ID,
    ORCHESTRATOR_USER_NODE_ID,
    assertRequiredRepository,
    authenticateRole,
    githubAuthorizationGitEnv,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnCaptureBytes,
    type GhSession,
} from './githubAppIdentity.ts';
import { composeReviewCommentBody, fail, PR_STATE, TRUSTED_ORIGIN_COMMIT_ENV } from './prContract.ts';
import { reviewBundlePath, type ReviewBundleContext } from './prepareReview.ts';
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
import {
    readPullRequestReviewState,
    assertIndependentReviewerApproval,
    type ReviewState,
} from './pullRequestReviewState.ts';
import {
    readPublicReviewComments,
    readPublicReviews,
    type PublicReview,
    type PublicReviewComment,
} from './reconstructReviewRounds.ts';
import {
    assertSameApprovalContext,
    publicationApprovalContext,
    readLiveApprovalContext,
    readLiveReviewComparison,
    readLiveReviewMergeBase,
    readPublicationPullRequest,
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
import { assertReviewerModelDiversity, type AuthorshipLabel } from './reviewerModelDiversity.ts';
import {
    REVIEW_RISK_PLAN_NAME,
    assertAcceptanceAuthorization,
    assertAcceptanceDossierAccounting,
    assertReviewRoundPublicationAdmitted,
    bundleReplaysRecordedPublication,
    prepareReviewDossierPublication,
    recordAcceptanceAuthorization,
    recordedPublicationReplay,
    recordPublicationBindings,
} from './reviewPublicationBinding.ts';
import {
    readRemoteReview,
    readReviewComments,
    type PublishedReviewComment,
    type RemotePublishedReview,
} from './reviewPublicationRemoteInspection.ts';
import { assertPublicReviewTextSafe } from './reviewStructuralAdmission.ts';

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
    sameModelBlindSessionsPolicy?: (base: string) => boolean;
    reviewState?: (number: number, expectedHead: string) => ReviewState;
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
     * The pull request's whole public review history and review comments, needed to count reviewer
     * request-changes rounds for the round freeze (ADR 0054).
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
        markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'],
        markDefinitiveNoMutationHttpStatus: PullRequestReviewPublicationMutationBoundary['markDefinitiveNoMutationHttpStatus']
    ) => PublishReviewPort;
    publish: (
        number: number,
        prepared: PreparedReviewPublication,
        port: PublishReviewPort,
        boundary: PullRequestReviewPublicationMutationBoundary
    ) => number;
};

export function parsePublishReviewArgs(
    args: string[],
    command: 'review:publish' | 'review:accept' = 'review:publish'
): { number?: number; help: boolean } {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true };
    }
    const value = Number(args[0]);
    if (!Number.isSafeInteger(value) || value <= 0 || args.length !== 1) {
        fail(`usage: pnpm ${command} <pr-number>`);
    }
    return { number: value, help: false };
}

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

export function reviewPublicationPayloadDigest(payload: string): string {
    return createHash('sha256').update(payload).digest('hex');
}

export type PreparedReviewPublication = {
    head: string;
    document: ReviewDocument;
    payloadDigest: string;
    approvalContext?: ReviewBundleContext;
    blindSessionBase?: string;
};

function prepareReviewPublication(
    number: number,
    port: PublishReviewPort,
    actorNodeId = REVIEWER_BOT_NODE_ID
): PreparedReviewPublication {
    const pullRequest = port.pullRequest(number);
    const head = pullRequest.head;
    const bundle = reviewBundlePath(port.primaryRoot(), number, head);
    const documentName = actorNodeId === ORCHESTRATOR_USER_NODE_ID ? 'acceptance.json' : 'review.json';
    let parsed: unknown;
    try {
        parsed = port.readReviewJson(join(bundle, documentName));
    } catch {
        fail(`missing ${documentName} at ${join(bundle, documentName)}`);
    }
    const document =
        actorNodeId === ORCHESTRATOR_USER_NODE_ID ? parseAcceptanceDocument(parsed) : parseReviewDocument(parsed);
    assertPublicationEvidence(document, head);
    // Reviewer diversity and the round freeze bound fresh posts; a recorded replay posts nothing. The
    // freeze precedes approval context and comment preflight so a frozen pull request is named even
    // when the manifest cannot be read (#4754).
    const replaysRecordedPublication = bundleReplaysRecordedPublication(bundle, port);
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID && !replaysRecordedPublication) {
        if (!port.bundleFileExists(join(bundle, REVIEW_RISK_PLAN_NAME))) {
            assertReviewerModelDiversity({ actorNodeId, authorLabels: pullRequest.labels ?? [], document });
        }
        assertReviewRoundPublicationAdmitted({ number, head, bundle, port });
    }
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
    let blindSessionBase: string | undefined;
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID) {
        prepareReviewDossierPublication({
            number,
            head,
            createdAt: pullRequest.createdAt,
            bundle,
            document,
            port,
            freshAdmission: replaysRecordedPublication
                ? undefined
                : (base) => {
                      assertReviewerModelDiversity({
                          actorNodeId,
                          authorLabels: pullRequest.labels ?? [],
                          document,
                          blindSessions: () => {
                              if (base !== undefined && port.sameModelBlindSessionsPolicy?.(base) === true) {
                                  if (document.event === 'APPROVE' && approvalContext?.baseSha !== base) {
                                      fail('approval context does not match the verified governing merge base');
                                  }
                                  if (document.event === 'REQUEST_CHANGES') blindSessionBase = base;
                                  return { head };
                              }
                              return undefined;
                          },
                      });
                  },
        });
    }
    return {
        head,
        document,
        approvalContext,
        blindSessionBase,
        payloadDigest: reviewPublicationPayloadDigest(
            reviewPublicationPayload({
                commitId: head,
                event: document.event,
                body: renderReviewDocumentBody(document),
                comments: document.comments,
            })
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
    const pullRequest = port.pullRequest(number);
    if (pullRequest.state !== PR_STATE.OPEN) {
        fail(`pull request is ${pullRequest.state}; refusing to post a review`);
    }
    if (pullRequest.head !== prepared.head) {
        fail('pull-request head moved; refusing to post a stale review');
    }
    if (prepared.blindSessionBase !== undefined) {
        if (
            port.liveReviewMergeBase === undefined ||
            port.liveReviewMergeBase(number, prepared.head) !== prepared.blindSessionBase
        ) {
            fail('review governing merge base moved; refusing to post a stale review');
        }
    }
    const document =
        actorNodeId === ORCHESTRATOR_USER_NODE_ID
            ? parseAcceptanceDocument(prepared.document)
            : parseReviewDocument(prepared.document);
    if (actorNodeId === ORCHESTRATOR_USER_NODE_ID) {
        assertAcceptancePreconditions(number, prepared.head, document, port);
    }
    assertPublicationEvidence(document, pullRequest.head);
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
        })
    );
    if (payloadDigest !== prepared.payloadDigest) {
        fail('review-publication payload does not match the prepared digest');
    }
    // A dossier that already records its publication replays it: the exact same review stands
    // live, so this run reports its id instead of posting a duplicate.
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID) {
        const replayed = recordedPublicationReplay(number, prepared.head, document, actorNodeId, port);
        if (replayed !== undefined) {
            port.log(String(replayed));
            return replayed;
        }
    }
    boundary?.journalReviewPublication({
        expectedHead: prepared.head,
        payloadDigest: prepared.payloadDigest,
        reviewerActorNodeId: actorNodeId,
    });
    const posted = port.postReview({
        number,
        commitId: prepared.head,
        event: document.event,
        body,
        comments: document.comments,
    });
    if (posted.actorNodeId !== actorNodeId) {
        fail(`review was posted by actor ${posted.actorNodeId} (${posted.login}), not ${actorNodeId}`);
    }
    if (
        actorNodeId === ORCHESTRATOR_USER_NODE_ID &&
        (posted.actorType !== 'User' || posted.commitId !== prepared.head)
    ) {
        fail('orchestrator acceptance response does not match the User actor and prepared head');
    }
    if (actorNodeId !== ORCHESTRATOR_USER_NODE_ID) {
        recordPublicationBindings(number, prepared.head, document, posted.id, port);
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

export function shellPort(
    session: GhSession,
    cwd: string = process.cwd(),
    capture: typeof spawnCapture = spawnCapture,
    markRemoteMutationAttempt: PullRequestRemoteMutationBoundary['markRemoteMutationAttempt'] = () => undefined,
    markDefinitiveNoMutationHttpStatus: PullRequestReviewPublicationMutationBoundary['markDefinitiveNoMutationHttpStatus'] = () =>
        undefined,
    captureBytes: typeof spawnCaptureBytes = spawnCaptureBytes
): PublishReviewPort {
    const primaryRoot = resolvePrimaryRoot(
        (command, args, directory) => capture(command, args, { cwd: directory }),
        cwd
    );
    const gh = (args: string[], input?: string) => capture('gh', args, { cwd: primaryRoot, env: session.env, input });
    return {
        primaryRoot: () => primaryRoot,
        pullRequest: (number) => readPublicationPullRequest(number, gh),
        reviewState: (number, head) => readPullRequestReviewState(number, head, REQUIRED_REPOSITORY, gh),
        readReviewJson: (path) => JSON.parse(readFileSync(path, 'utf8')) as unknown,
        bundleFileExists: (path) => existsSync(path),
        readBundleDiff: (path) => readFileSync(path),
        writeBundleText: (path, contents) => writeFileSync(path, contents),
        assertApprovalContext: (number, head, bundle) =>
            readLiveApprovalContext(primaryRoot, number, head, bundle, session, capture),
        liveReviewComparison: (number, head) =>
            readLiveReviewComparison(primaryRoot, number, head, session, capture, captureBytes),
        liveReviewMergeBase: (number, head) => readLiveReviewMergeBase(primaryRoot, number, head, session, capture),
        sameModelBlindSessionsPolicy: (base) => {
            const pin = process.env[TRUSTED_ORIGIN_COMMIT_ENV];
            if (!/^[0-9a-f]{40,64}$/u.test(base) || pin === undefined || !/^[0-9a-f]{40,64}$/u.test(pin)) return false;
            const env = githubAuthorizationGitEnv();
            let ancestor: string;
            try {
                ancestor = capture('git', ['merge-base', '--all', base, pin], { cwd: primaryRoot, env });
            } catch {
                return false;
            }
            if (!/^[0-9a-f]{40,64}$/u.test(ancestor)) return false;
            const marked = (sha: string) =>
                capture('git', ['show', `${sha}:AGENTS.md`], { cwd: primaryRoot, env })
                    .split(/\r?\n/u)
                    .includes('<!-- sourdaw-review-same-model-blind-sessions-v1 -->');
            return marked(ancestor) && (ancestor === base || marked(base));
        },
        postReview: ({ number, commitId, event, body, comments }) => {
            const input = reviewPublicationPayload({ commitId, event, body, comments });
            markRemoteMutationAttempt();
            let created: string;
            try {
                created = gh(
                    ['api', '--method', 'POST', `repos/${REQUIRED_REPOSITORY}/pulls/${number}/reviews`, '--input', '-'],
                    input
                );
            } catch (error) {
                // GitHub validates a review creation before persisting it, so its 422 answer
                // proves the POST created nothing. Journal that proof into the lock owner so
                // exact-owner recovery can tell this failure apart from an indeterminate one.
                if (error instanceof Error && /\bHTTP 422\b/u.test(error.message)) {
                    markDefinitiveNoMutationHttpStatus(422);
                }
                throw error;
            }
            const response = parseJson<{
                id: number;
                state?: string;
                user?: { node_id?: string; login?: string; type?: string };
                commit_id?: string;
            }>(created, 'create review');
            if (!Number.isSafeInteger(response.id) || response.id <= 0) {
                fail('create review returned an unreadable id');
            }
            const expectedState = EXPECTED_REVIEW_STATE[event];
            if (response.state !== expectedState) {
                fail(
                    `review ${response.id} requested ${event} but GitHub recorded ${response.state ?? 'no state'}; refusing to report success`
                );
            }
            return {
                id: response.id,
                actorNodeId: response.user?.node_id ?? '',
                login: response.user?.login ?? '',
                actorType: response.user?.type,
                commitId: response.commit_id,
            };
        },
        reviewComments: (number, reviewId) => readReviewComments(gh, number, reviewId),
        remoteReview: (number, reviewId) => readRemoteReview(gh, number, reviewId),
        publicReviews: (number) => readPublicReviews(gh, number),
        publicReviewComments: (number) => readPublicReviewComments(gh, number),
        log: (message) => {
            console.log(message);
        },
    };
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
        reviewPort: (session, primaryRoot, markRemoteMutationAttempt, markDefinitiveNoMutationHttpStatus) =>
            shellPort(
                session,
                primaryRoot,
                spawnCapture,
                markRemoteMutationAttempt,
                markDefinitiveNoMutationHttpStatus
            ),
        publish: publishPreparedReview,
    };
}

async function coordinateReviewPublication(
    number: number,
    dependencies: PublishReviewCoordinatorDependencies,
    actorNodeId: string
): Promise<void> {
    const primaryRoot = dependencies.primaryRoot();
    try {
        const auth = await dependencies.authenticateReviewer(primaryRoot);
        try {
            if (auth.minted.actorNodeId !== actorNodeId) {
                fail(`authenticated actor ${auth.minted.actorNodeId} is not ${actorNodeId}`);
            }
            assertRequiredRepository(dependencies.repositoryName(auth.session, primaryRoot));
            const preflightPort = dependencies.reviewPort(
                auth.session,
                primaryRoot,
                () => undefined,
                () => undefined
            );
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
                                dependencies.reviewPort(
                                    auth.session,
                                    primaryRoot,
                                    boundary.markRemoteMutationAttempt,
                                    boundary.markDefinitiveNoMutationHttpStatus
                                ),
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
    dependencies: PublishReviewCoordinatorDependencies = defaultPublishReviewCoordinatorDependencies()
): Promise<void> {
    return coordinateReviewPublication(number, dependencies, REVIEWER_BOT_NODE_ID);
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
        console.log('Usage: pnpm review:publish <pr-number>');
        return 0;
    }
    if (parsed.number === undefined) {
        fail('usage: pnpm review:publish <pr-number>');
    }
    await coordinatePublishReview(parsed.number, dependencies);
    return 0;
}
