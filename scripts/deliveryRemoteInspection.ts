import { isRecord, type RestCapture } from './deliverGithubRest.ts';
import {
    type MissingReceiptIncident,
    type RecoveryIncident,
    type RejectedMergeIncident,
} from './deliveryLockLegacyIncidents.ts';
import { parseDeliveryReceipt } from './deliveryReceipt.ts';
import {
    authorWorkflowWriteRequired,
    isHistoricalMergerActor,
    isAuthorBotNodeId,
    parseJson,
    REQUIRED_BASE_BRANCH,
    spawnCapture,
    type GhSession,
} from './githubAppIdentity.ts';
import { fail, PR_STATE } from './prContract.ts';

import type { DeliveryPort, PullRequestSnapshot } from './deliverPullRequest.ts';
import type { PullRequestRemoteMutationBoundary } from './pullRequestMutationLock.ts';

export type DeliveryPair = ReturnType<typeof readLiveDeliveryTarget>;
type DeliveryClassification =
    { kind: 'open'; pair: DeliveryPair; workflow: boolean } | { kind: 'recovery'; workflow: false };

class DeliveryClassificationDrift extends Error {
    readonly pair: DeliveryPair | undefined;

    constructor(number: number, pair?: DeliveryPair) {
        super(`PR #${number} delivery target changed authority`);
        this.pair = pair;
    }
}

/** How a delivery reports each remote write it starts, and how each one was resolved. */
export type DeliveryWriteMarkers = Required<
    Pick<
        PullRequestRemoteMutationBoundary,
        'markRemoteMutationAttempt' | 'markRemoteMutationKnownAbsent' | 'markRemoteMutationSettled'
    >
>;

export async function retryDeliveryClassification<Value>(
    operation: (writes: DeliveryWriteMarkers, observedPair?: DeliveryPair) => Promise<Value>,
    boundary: PullRequestRemoteMutationBoundary,
    number: number
): Promise<Value> {
    const state = { unanswered: 0 };
    const resolveOne = () => {
        if (state.unanswered === 0) {
            fail(`PR #${number} delivery cannot resolve a write that was not attempted`);
        }
        state.unanswered -= 1;
    };
    const writes: DeliveryWriteMarkers = {
        markRemoteMutationAttempt: () => {
            state.unanswered += 1;
            boundary.markRemoteMutationAttempt();
        },
        markRemoteMutationKnownAbsent: () => {
            resolveOne();
            boundary.markRemoteMutationKnownAbsent?.();
        },
        markRemoteMutationSettled: () => {
            resolveOne();
            boundary.markRemoteMutationSettled?.();
        },
    };
    let observedPair: DeliveryPair | undefined;
    let lastDrift: DeliveryClassificationDrift | undefined;
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return await operation(writes, observedPair);
        } catch (error) {
            if (!(error instanceof DeliveryClassificationDrift)) {
                throw error;
            }
            if (state.unanswered > 0) {
                throw new Error(
                    `${error.message}; inspect pnpm deliver --recover-lock ${number} --owner ${boundary.ownerOid}`,
                    { cause: error }
                );
            }
            lastDrift = error;
            observedPair = error.pair;
        }
    }
    throw new Error(
        `PR #${number} delivery target moved again; wait for a stable current state before rerunning pnpm deliver`,
        { cause: lastDrift }
    );
}

export function classifyDeliveryTarget(
    primaryRoot: string,
    snapshot: PullRequestSnapshot,
    observedPair?: DeliveryPair
): DeliveryClassification {
    if (snapshot.state !== PR_STATE.OPEN) {
        return { kind: 'recovery', workflow: false };
    }
    const main = observedPair?.head === snapshot.headRefOid ? observedPair.main : snapshot.baseRefOid;
    const pair = { head: snapshot.headRefOid, main };
    return { kind: 'open', pair, workflow: authorWorkflowWriteRequired(primaryRoot, main, pair.head) };
}

export function observeDeliveryPair(number: number, head: string, port: DeliveryPort): DeliveryPair {
    const target = port.liveDeliveryTarget(number);
    if (target.head !== head) {
        fail(`PR #${number} live delivery target does not match the approved head and base`);
    }
    return target;
}

export function classifiedDeliveryPort(
    number: number,
    primaryRoot: string,
    classified: DeliveryClassification,
    port: DeliveryPort
): DeliveryPort {
    const assertHead = (head: string) => {
        if (classified.kind !== 'open' || head !== classified.pair.head) {
            throw new DeliveryClassificationDrift(number);
        }
    };
    let provedPair = classified.kind === 'open' ? classified.pair : undefined;
    return {
        ...port,
        pullRequest: (requestedNumber) => {
            const snapshot = port.pullRequest(requestedNumber);
            if (requestedNumber === number) {
                if (snapshot.state === PR_STATE.OPEN) {
                    assertHead(snapshot.headRefOid);
                } else if (
                    snapshot.state === PR_STATE.MERGED &&
                    classified.kind === 'open' &&
                    classified.workflow &&
                    snapshot.headRefOid !== classified.pair.head
                ) {
                    throw new DeliveryClassificationDrift(number);
                }
            }
            return snapshot;
        },
        liveDeliveryTarget: (requestedNumber) => {
            const pair = port.liveDeliveryTarget(requestedNumber);
            assertHead(pair.head);
            return pair;
        },
        lintLedgerCrossing: (pair) => {
            assertHead(pair.head);
            if (provedPair?.head !== pair.head || provedPair.main !== pair.main) {
                if (authorWorkflowWriteRequired(primaryRoot, pair.main, pair.head) !== classified.workflow) {
                    throw new DeliveryClassificationDrift(number, pair);
                }
                provedPair = { head: pair.head, main: pair.main };
            }
            return port.lintLedgerCrossing(pair);
        },
    };
}

export type RejectedMergeRecoveryRemoteState = {
    state: string;
    head: string;
    receipt: {
        id: number;
        body: string;
        authorNodeId: string;
        createdAt: string;
        updatedAt: string;
    };
};

export type IssueCommentObservation = {
    id: number;
    authorNodeId: string;
    body: string;
};

export type MissingReceiptRecoveryRemoteState = {
    state: string;
    head: string;
    merged: boolean;
    comments: IssueCommentObservation[];
};

export type DeliveryLockRecoveryRemoteState = RejectedMergeRecoveryRemoteState | MissingReceiptRecoveryRemoteState;

/** What a journaled recovery observes twice, and requires unchanged, before it clears a lock. */
export type JournaledRecoveryRemoteState = {
    state: string;
    head: string;
    merged: boolean;
    mergedByActorNodeId?: string;
    receipts: IssueCommentObservation[];
};

function record(value: unknown, label: string): Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        fail(`delivery lock recovery could not read ${label}`);
    }
    return Object.fromEntries(Object.entries(value));
}

function text(value: unknown, label: string): string {
    if (typeof value !== 'string' || value === '') {
        fail(`delivery lock recovery could not read ${label}`);
    }
    return value;
}

function numericId(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        fail(`delivery lock recovery could not read ${label}`);
    }
    return value;
}

function mergedState(value: unknown): boolean {
    if (typeof value !== 'boolean') {
        fail('delivery lock recovery could not read pull-request merged state');
    }
    return value;
}

function readPullRequestRecord(repository: string, session: GhSession, primaryRoot: string, number: number) {
    const pullRequest = record(
        parseJson<unknown>(
            spawnCapture('gh', ['api', `repos/${repository}/pulls/${number}`], {
                cwd: primaryRoot,
                env: session.env,
            }),
            'delivery lock recovery pull-request state'
        ),
        'pull-request state'
    );
    return { pullRequest, head: record(pullRequest.head, 'pull-request head') };
}

function readRejectedMergeRemoteState(
    repository: string,
    session: GhSession,
    primaryRoot: string,
    incident: RejectedMergeIncident
): RejectedMergeRecoveryRemoteState {
    const { pullRequest, head } = readPullRequestRecord(repository, session, primaryRoot, incident.number);
    const comment = record(
        parseJson<unknown>(
            spawnCapture('gh', ['api', `repos/${repository}/issues/comments/${incident.receiptId}`], {
                cwd: primaryRoot,
                env: session.env,
            }),
            'delivery lock recovery delivery receipt'
        ),
        'delivery receipt'
    );
    const author = record(comment.user, 'delivery receipt author');
    return {
        state: text(pullRequest.state, 'pull-request state'),
        head: text(head.sha, 'pull-request head'),
        receipt: {
            id: numericId(comment.id, 'delivery receipt id'),
            body: text(comment.body, 'delivery receipt body'),
            authorNodeId: text(author.node_id, 'delivery receipt author'),
            createdAt: text(comment.created_at, 'delivery receipt created time'),
            updatedAt: text(comment.updated_at, 'delivery receipt updated time'),
        },
    };
}

function readIssueCommentObservation(value: unknown): IssueCommentObservation {
    const comment = record(value, 'issue comment');
    const author = record(comment.user, 'issue comment author');
    return {
        id: numericId(comment.id, 'issue comment id'),
        authorNodeId: text(author.node_id, 'issue comment author'),
        body: text(comment.body, 'issue comment body'),
    };
}

// REST issue comments come back in ascending comment-ID order; pagination and flattening
// keep that order so the two stability reads compare the same observation sequence.
function readIssueComments(
    repository: string,
    session: GhSession,
    primaryRoot: string,
    number: number
): IssueCommentObservation[] {
    const pages = parseJson<unknown>(
        spawnCapture(
            'gh',
            ['api', '--paginate', '--slurp', `repos/${repository}/issues/${number}/comments?per_page=100`],
            { cwd: primaryRoot, env: session.env }
        ),
        'delivery lock recovery issue comments'
    );
    if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) {
        fail('delivery lock recovery could not read issue comments');
    }
    return pages.flat().map(readIssueCommentObservation);
}

function readMissingReceiptRemoteState(
    repository: string,
    session: GhSession,
    primaryRoot: string,
    incident: MissingReceiptIncident
): MissingReceiptRecoveryRemoteState {
    const { pullRequest, head } = readPullRequestRecord(repository, session, primaryRoot, incident.number);
    return {
        state: text(pullRequest.state, 'pull-request state'),
        head: text(head.sha, 'pull-request head'),
        merged: mergedState(pullRequest.merged),
        comments: readIssueComments(repository, session, primaryRoot, incident.number),
    };
}

function readMergedByActorNodeId(pullRequest: Record<string, unknown>): string | undefined {
    const mergedBy = pullRequest.merged_by;
    if (mergedBy === null || mergedBy === undefined) {
        return undefined;
    }
    const actor = record(mergedBy, 'pull-request merge actor');
    const id = text(actor.node_id, 'pull-request merge actor');
    const actorType = text(actor.type, 'pull-request merge actor type');
    if (!isHistoricalMergerActor(id, actorType)) {
        fail('pull-request merge actor is not the author App or orchestrator user');
    }
    return id;
}

export function defaultJournaledRemoteState(
    repository: string,
    session: GhSession,
    primaryRoot: string,
    number: number
): JournaledRecoveryRemoteState {
    const { pullRequest, head } = readPullRequestRecord(repository, session, primaryRoot, number);
    const mergedByActorNodeId = readMergedByActorNodeId(pullRequest);
    return {
        state: text(pullRequest.state, 'pull-request state'),
        head: text(head.sha, 'pull-request head'),
        merged: mergedState(pullRequest.merged),
        ...(mergedByActorNodeId === undefined ? {} : { mergedByActorNodeId }),
        receipts: readIssueComments(repository, session, primaryRoot, number).filter(
            (comment) => isAuthorBotNodeId(comment.authorNodeId) && parseDeliveryReceipt(comment.body) !== undefined
        ),
    };
}

export function defaultRemoteState(
    repository: string,
    session: GhSession,
    primaryRoot: string,
    incident: RecoveryIncident
): DeliveryLockRecoveryRemoteState {
    if (incident.kind === 'rejected-merge') {
        return readRejectedMergeRemoteState(repository, session, primaryRoot, incident);
    }
    return readMissingReceiptRemoteState(repository, session, primaryRoot, incident);
}

function sameRejectedMergeRemoteState(
    left: RejectedMergeRecoveryRemoteState,
    right: RejectedMergeRecoveryRemoteState
): boolean {
    return (
        left.state === right.state &&
        left.head === right.head &&
        left.receipt.id === right.receipt.id &&
        left.receipt.body === right.receipt.body &&
        left.receipt.authorNodeId === right.receipt.authorNodeId &&
        left.receipt.createdAt === right.receipt.createdAt &&
        left.receipt.updatedAt === right.receipt.updatedAt
    );
}

function sameIssueCommentObservation(
    left: IssueCommentObservation,
    right: IssueCommentObservation | undefined
): boolean {
    return (
        right !== undefined &&
        left.id === right.id &&
        left.authorNodeId === right.authorNodeId &&
        left.body === right.body
    );
}

function sameMissingReceiptRemoteState(
    left: MissingReceiptRecoveryRemoteState,
    right: MissingReceiptRecoveryRemoteState
): boolean {
    return (
        left.state === right.state &&
        left.head === right.head &&
        left.merged === right.merged &&
        left.comments.length === right.comments.length &&
        left.comments.every((comment, index) => sameIssueCommentObservation(comment, right.comments[index]))
    );
}

export function sameRemoteState(
    left: DeliveryLockRecoveryRemoteState,
    right: DeliveryLockRecoveryRemoteState
): boolean {
    if ('receipt' in left && 'receipt' in right) {
        return sameRejectedMergeRemoteState(left, right);
    }
    if ('merged' in left && 'merged' in right) {
        return sameMissingReceiptRemoteState(left, right);
    }
    return false;
}

export function sameJournaledRemoteState(
    left: JournaledRecoveryRemoteState,
    right: JournaledRecoveryRemoteState
): boolean {
    return (
        left.state === right.state &&
        left.head === right.head &&
        left.merged === right.merged &&
        left.mergedByActorNodeId === right.mergedByActorNodeId &&
        left.receipts.length === right.receipts.length &&
        left.receipts.every((receipt, index) => sameIssueCommentObservation(receipt, right.receipts[index]))
    );
}

export function readLiveDeliveryTarget(
    number: number,
    { owner, name }: { owner: string; name: string },
    shell: RestCapture
) {
    const query =
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){state isDraft headRefOid baseRefName baseRef{name target{oid}}}}}';
    const response = parseJson<unknown>(
        shell.capture('gh', [
            'api',
            'graphql',
            '-f',
            `query=${query}`,
            '-f',
            `owner=${owner}`,
            '-f',
            `name=${name}`,
            '-F',
            `number=${number}`,
        ]),
        'live delivery target'
    );
    if (!isRecord(response) || !isRecord(response.data) || !isRecord(response.data.repository)) {
        fail('live delivery target is unreadable');
    }
    const pr = response.data.repository.pullRequest;
    if (
        !isRecord(pr) ||
        !isRecord(pr.baseRef) ||
        !isRecord(pr.baseRef.target) ||
        typeof pr.headRefOid !== 'string' ||
        typeof pr.baseRef.target.oid !== 'string' ||
        !/^[0-9a-f]{40}$/u.test(pr.headRefOid)
    ) {
        fail('live delivery target is unreadable');
    }
    if (
        pr.state !== PR_STATE.OPEN ||
        pr.isDraft !== false ||
        pr.baseRefName !== REQUIRED_BASE_BRANCH ||
        pr.baseRef.name !== REQUIRED_BASE_BRANCH ||
        !/^[0-9a-f]{40}$/u.test(pr.baseRef.target.oid)
    ) {
        fail(`PR #${number} live delivery target does not match the approved head and base`);
    }
    return { head: pr.headRefOid, main: pr.baseRef.target.oid };
}
