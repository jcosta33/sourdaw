import { REQUIRED_REPOSITORY, isAuthorBotNodeId } from '../githubAppIdentity.ts';
import { fail, PR_STATE, supersessionCommentBody } from '../prContract.ts';
import {
    isDecimalId,
    type AddedIssueCommentReceipt,
    type IssueComment,
    type PullRequestCloseReceipt,
    type SupersedePullRequestPort,
    type SupersededPullRequest,
} from '../supersedePullRequestGh.ts';

import { type MarkerSpec, type MarkerPair, type ProofMarker } from './contracts.ts';
import { isAuthorBotActor } from './validators.ts';

export const RECEIPT_LABEL = 'supersession comment marker';

export const LINEAGE_LABEL = 'finding lineage marker';

export const LINEAGE_MARKER = 'sourdaw-lineage-v1';

export const SUPERSESSION_RECEIPT_PREFIX = 'Superseded by #';

export function proofMarker(comment: IssueComment, label: string): ProofMarker {
    if (
        comment.id === '' ||
        !isDecimalId(comment.fullDatabaseId) ||
        !isAuthorBotActor(comment.authorNodeId, comment.authorType)
    ) {
        fail(`${label} is not an exact author-bot marker`);
    }
    return {
        id: comment.id,
        fullDatabaseId: comment.fullDatabaseId,
        body: comment.body,
        authorNodeId: comment.authorNodeId,
        authorType: comment.authorType,
    };
}

export function expectedReceiptBody(
    pullRequest: SupersededPullRequest,
    replacementNumber: number,
    expectedHead: string
): string {
    const bound = supersessionCommentBody(replacementNumber, expectedHead);
    if (pullRequest.state !== PR_STATE.CLOSED) {
        return bound;
    }
    const legacy = supersessionCommentBody(replacementNumber);
    const authorComments = pullRequest.comments.filter((comment) =>
        isAuthorBotActor(comment.authorNodeId, comment.authorType)
    );
    const hasLegacy = authorComments.some((comment) => comment.body === legacy);
    const hasBound = authorComments.some((comment) => comment.body === bound);
    return hasLegacy && !hasBound ? legacy : bound;
}

export function hasExpectedComment(comments: IssueComment[], id: string, body: string): boolean {
    return comments.some(
        (comment) =>
            comment.id === id && comment.body === body && isAuthorBotActor(comment.authorNodeId, comment.authorType)
    );
}

/**
 * Every author-bot comment this transaction owns, held to an exact marker body. A comment by
 * the author bot carrying anything else is not a marker this command wrote, so the transaction
 * refuses rather than reading it as a duplicate to delete.
 */
export function validatedCommentMarkers(comments: IssueComment[], markers: readonly MarkerSpec[]): IssueComment[] {
    const bodies = new Set(markers.map((marker) => marker.body));
    const owned = comments.filter((comment) => isAuthorBotNodeId(comment.authorNodeId));
    for (const comment of owned) {
        if (
            !isDecimalId(comment.fullDatabaseId) ||
            !bodies.has(comment.body) ||
            !isAuthorBotActor(comment.authorNodeId, comment.authorType)
        ) {
            fail('owned supersession marker is not an exact author-bot receipt');
        }
    }
    return owned.sort(compareMarkers);
}

function compareMarkers(left: IssueComment, right: IssueComment): number {
    // The smallest decimal fullDatabaseId, then node ID, is the canonical concurrent marker.
    const difference = BigInt(left.fullDatabaseId) - BigInt(right.fullDatabaseId);
    if (difference === 0n) {
        return left.id.localeCompare(right.id);
    }
    return difference < 0n ? -1 : 1;
}

function markerComments(comments: IssueComment[], spec: MarkerSpec, markers: readonly MarkerSpec[]): IssueComment[] {
    return validatedCommentMarkers(comments, markers).filter((comment) => comment.body === spec.body);
}

function requireOneCommentMarker(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[],
    number: number
): IssueComment {
    const matches = markerComments(comments, spec, markers);
    const [marker] = matches;
    if (marker === undefined || matches.length !== 1) {
        fail(`PR #${number} does not have exactly one valid ${spec.label}`);
    }
    return marker;
}

export function requireOneOrMoreCommentMarker(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[],
    number: number
): IssueComment {
    const [marker] = markerComments(comments, spec, markers);
    if (marker === undefined) {
        fail(`PR #${number} has no valid ${spec.label}`);
    }
    return marker;
}

export function convergeCommentMarkers(
    number: number,
    spec: MarkerSpec,
    value: SupersededPullRequest,
    markers: readonly MarkerSpec[],
    port: SupersedePullRequestPort,
    assertLocalProof?: () => void
): void {
    const canonical = requireOneOrMoreCommentMarker(value.comments, spec, markers, number);
    for (const marker of markerComments(value.comments, spec, markers)) {
        if (marker.id !== canonical.id) {
            assertLocalProof?.();
            port.deleteComment(marker.id);
        }
    }
}

export function findReusableComment(
    comments: IssueComment[],
    spec: MarkerSpec,
    markers: readonly MarkerSpec[]
): IssueComment | undefined {
    return markerComments(comments, spec, markers)[0];
}

export function assertFinalSupersession(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: MarkerPair,
    markerIds: readonly string[],
    closeReceipt: PullRequestCloseReceipt
): void {
    if (value.number !== number || value.repository !== REQUIRED_REPOSITORY || value.head !== head) {
        fail('pull-request head moved after mutation; compensating');
    }
    if (value.base !== base) {
        fail('pull-request base changed after mutation; compensating');
    }
    if (value.state !== PR_STATE.CLOSED || value.closedAt !== closeReceipt.closedAt) {
        fail(`PR #${number} was closed by another actor`);
    }
    if (!hasExpectedComment(value.comments, markerIds[0]!, markers[0].body)) {
        fail(`supersession comment receipt ${String(markerIds[0])} is not present on PR #${number}`);
    }
    if (!hasExpectedComment(value.comments, markerIds[1]!, markers[1].body)) {
        fail(`finding lineage marker ${String(markerIds[1])} is not present on PR #${number}`);
    }
    for (const [index, marker] of markers.entries()) {
        if (requireOneCommentMarker(value.comments, marker, markers, number).id !== markerIds[index]) {
            fail(`PR #${number} ${marker.label} identity changed after closure`);
        }
    }
}

export function assertCompletedSupersession(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: MarkerPair
): void {
    assertCompletedClosureWithMarkers(value, number, head, base, markers);
}

export function assertCompletedClosureWithMarkers(
    value: SupersededPullRequest,
    number: number,
    head: string,
    base: string,
    markers: readonly MarkerSpec[]
): void {
    if (
        value.number !== number ||
        value.repository !== REQUIRED_REPOSITORY ||
        value.head !== head ||
        value.base !== base ||
        value.state !== PR_STATE.CLOSED
    ) {
        fail(`PR #${number} is not the expected completed supersession`);
    }
    closureMarkerIds(value, number, markers);
}

export function closureMarkerIds(
    value: Pick<SupersededPullRequest, 'comments'>,
    number: number,
    markers: readonly MarkerSpec[]
): string[] {
    return markers.map((marker) => requireOneCommentMarker(value.comments, marker, markers, number).id);
}

export function assertCommentReceipt(value: AddedIssueCommentReceipt, expectedClientMutationId: string): string {
    if (
        typeof value.id !== 'string' ||
        value.id === '' ||
        !isDecimalId(value.fullDatabaseId) ||
        !isAuthorBotActor(value.authorNodeId, value.authorType) ||
        value.clientMutationId !== expectedClientMutationId
    ) {
        fail('add supersession comment returned an invalid result');
    }
    return value.id;
}

export function assertCommentBody(value: IssueComment, expectedBody: string): void {
    if (value.body !== expectedBody) {
        fail('add supersession comment returned an invalid result');
    }
}
