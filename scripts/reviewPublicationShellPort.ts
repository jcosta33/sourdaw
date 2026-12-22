import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import {
    REQUIRED_REPOSITORY,
    parseJson,
    resolvePrimaryRoot,
    spawnCapture,
    spawnCaptureBytes,
    type GhSession,
} from './githubAppIdentity.ts';
import { fail, TRUSTED_ORIGIN_COMMIT_ENV } from './prContract.ts';
import { EXPECTED_REVIEW_STATE, reviewPublicationPayload, type PublishReviewPort } from './publishReview.ts';
import { readPullRequestReviewState } from './pullRequestReviewState.ts';
import { readPublicReviewComments, readPublicReviews } from './reconstructReviewRounds.ts';
import {
    readLiveApprovalContext,
    readLiveReviewComparison,
    readLiveReviewBaseRefName,
    readLiveReviewMergeBase,
    readPublicationPullRequest,
    readSameModelBlindSessionsPolicy,
} from './reviewApprovalContext.ts';
import { readGeneralReviewPolicy } from './reviewPolicyMarker.ts';
import { readRemoteReview, readReviewComments } from './reviewPublicationRemoteInspection.ts';

import type {
    PullRequestRemoteMutationBoundary,
    PullRequestReviewPublicationMutationBoundary,
} from './pullRequestMutationLock.ts';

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
            readLiveApprovalContext(primaryRoot, number, head, bundle, session, capture, captureBytes),
        liveReviewComparison: (number, head) =>
            readLiveReviewComparison(primaryRoot, number, head, session, capture, captureBytes),
        liveReviewMergeBase: (number, head) =>
            readLiveReviewMergeBase(primaryRoot, number, head, session, capture, captureBytes),
        liveReviewBaseRefName: (number, head) => readLiveReviewBaseRefName(primaryRoot, number, head, session, capture),
        sameModelBlindSessionsPolicy: (base) => readSameModelBlindSessionsPolicy(primaryRoot, base, capture),
        generalReviewPolicy: (base) =>
            readGeneralReviewPolicy(primaryRoot, base, process.env[TRUSTED_ORIGIN_COMMIT_ENV] ?? '', capture),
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
