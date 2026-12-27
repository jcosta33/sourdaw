import { AUTHOR_BOT_NODE_ID, REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY } from './githubAppIdentity.ts';
import {
    fail,
    isLaneBranch,
    PR_STATE,
    type GuardFailureReceipt,
    type LaneAdoption,
    type LaneAdoptionIntent,
} from './prContract.ts';

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;

export type BranchPullRequestReadiness = {
    number: number;
    id: string;
    state: 'open' | 'closed';
    merged: boolean;
    isDraft: boolean;
    authorNodeId: string;
    authorType: string;
    authorLogin: string;
    headRefName: string;
    headSha: string;
    baseRefName: string;
};

export type MarkedPullRequestReady = {
    id: string;
    number: number;
    state: string;
    isDraft: boolean;
    headRefName: string;
    headRefOid: string;
    baseRefName: string;
};

type RemoteTipRead = { kind: 'present'; sha: string } | { kind: 'absent' } | { kind: 'unreadable' };

type ObjectStoreRewriteState = {
    graftsFile: string | undefined;
    replaceRefs: number;
};

export type ReadyTransitionPort = {
    guardFailure: (laneName: string) => GuardFailureReceipt | undefined;
    dirty: (lane: string) => boolean;
    headSha: (lane: string) => string;
    baseSha: () => string;
    objectStoreRewrites: (lane: string) => ObjectStoreRewriteState;
    stackBase?: (
        lane: string,
        branch: string,
        head: string,
        main: string
    ) => { branch: string; head: string; parentNumber: number; parentState: string; parentHead: string } | undefined;
    aheadBehind: (lane: string, baseSha: string, headSha: string) => { ahead: number; behind: number };
    remoteBranchSha: (branch: string) => RemoteTipRead;
    readBranchPullRequests?: (branch: string) => BranchPullRequestReadiness[];
    adoptionRecord?: (branch: string) => LaneAdoption | undefined;
    adoptionIntent?: (branch: string) => LaneAdoptionIntent | undefined;
    markPullRequestReady?: (pullRequestId: string, number: number) => MarkedPullRequestReady;
    log: (message: string) => void;
};

export type ReadyTransitionInput = {
    lane: { path: string; branch: string };
    headSha: string;
    baseSha: string;
    laneName: string;
    port: ReadyTransitionPort;
    dirtyFailureMessage: string;
    objectStoreRewritesMessage: (branch: string, rewrites: ObjectStoreRewriteState) => string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value === '') {
        fail(`invalid ${label}`);
    }
    return value;
}

function positiveSafeInt(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
        fail(`invalid ${label}`);
    }
    return value;
}

export function branchPullRequestsArgs(repository: string, branch: string): string[] {
    const owner = nonEmptyString(repository.split('/')[0], 'repository owner');
    return [
        'api',
        '--paginate',
        '--slurp',
        `repos/${repository}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}&per_page=100`,
    ];
}

function parseMatchingBranchPullRequestRow(
    row: Record<string, unknown>,
    head: Record<string, unknown>,
    base: Record<string, unknown>,
    headRef: string
): BranchPullRequestReadiness {
    if ((row.state !== 'open' && row.state !== 'closed') || typeof row.draft !== 'boolean') {
        fail('branch pull-request row has invalid state or draft flag');
    }
    if (row.merged_at !== null && typeof row.merged_at !== 'string') {
        fail('branch pull-request row has invalid merged_at');
    }
    if (!isPlainRecord(row.user) || typeof row.user.login !== 'string') {
        fail('branch pull-request row has invalid author');
    }
    if (typeof head.sha !== 'string' || !FULL_SHA_PATTERN.test(head.sha)) {
        fail('branch pull-request row has invalid head sha');
    }
    return {
        number: positiveSafeInt(row.number, 'branch pull-request number'),
        id: nonEmptyString(row.node_id, 'branch pull-request node_id'),
        state: row.state,
        merged: row.merged_at !== null,
        isDraft: row.draft,
        authorNodeId: nonEmptyString(row.user.node_id, 'branch pull-request author node_id'),
        authorType: nonEmptyString(row.user.type, 'branch pull-request author type'),
        authorLogin: row.user.login,
        headRefName: headRef,
        headSha: head.sha,
        baseRefName: nonEmptyString(base.ref, 'branch pull-request base ref'),
    };
}

export function parseBranchPullRequests(
    pages: unknown,
    repository: string,
    branch: string
): BranchPullRequestReadiness[] {
    if (!Array.isArray(pages) || pages.length === 0 || pages.some((page) => !Array.isArray(page))) {
        fail('branch pull-request query returned incomplete pages');
    }
    const matches: BranchPullRequestReadiness[] = [];
    for (const row of pages.flat() as unknown[]) {
        if (!isPlainRecord(row) || !isPlainRecord(row.head) || typeof row.head.ref !== 'string') {
            fail('branch pull-request query returned a malformed row');
        }
        const { head, base } = row;
        if (head.ref !== branch || head.repo === null) {
            continue;
        }
        if (
            !isPlainRecord(head.repo) ||
            typeof head.repo.full_name !== 'string' ||
            !isPlainRecord(base) ||
            !isPlainRecord(base.repo) ||
            typeof base.repo.full_name !== 'string'
        ) {
            fail('branch pull-request row has invalid repository metadata');
        }
        if (head.repo.full_name !== repository || base.repo.full_name !== repository) {
            continue;
        }
        matches.push(parseMatchingBranchPullRequestRow(row, head, base, head.ref));
    }
    return matches;
}

export function selectOwnedReadyTarget(
    rows: readonly BranchPullRequestReadiness[],
    expected: { branch: string; headSha: string; baseBranch: string; authorNodeId: string }
): BranchPullRequestReadiness {
    const open = rows.filter((row) => row.state === 'open' && !row.merged);
    if (open.length > 1) {
        fail(`branch ${expected.branch} has more than one open pull request`);
    }
    if (open.length === 0) {
        const latest = rows[0];
        if (latest !== undefined) {
            const status = latest.merged ? 'merged' : 'closed';
            fail(
                `pull request #${latest.number} for ${expected.branch} is ${status}; cannot mark a ${status} pull request ready`
            );
        }
        fail(`no open pull request exists for ${expected.branch}; publish the lane first`);
    }
    const pr = open[0]!;
    if (pr.authorType !== 'Bot' || pr.authorNodeId !== expected.authorNodeId) {
        fail(
            `pull request #${pr.number} is authored by ${pr.authorLogin || 'unknown'} (${pr.authorType}:${pr.authorNodeId}), not the required author App (${expected.authorNodeId})`
        );
    }
    if (pr.headSha !== expected.headSha) {
        fail(
            `pull request #${pr.number} head ${pr.headSha} differs from ${expected.branch} HEAD ${expected.headSha}; synchronize or publish the lane before marking it ready`
        );
    }
    if (pr.baseRefName !== expected.baseBranch) {
        fail(`pull request #${pr.number} base ${pr.baseRefName} does not match expected base ${expected.baseBranch}`);
    }
    return pr;
}

export const MARK_PULL_REQUEST_READY_MUTATION =
    'mutation($pullRequestId:ID!){markPullRequestReadyForReview(input:{pullRequestId:$pullRequestId}){pullRequest{id number state isDraft headRefName headRefOid baseRefName}}}';

export function markPullRequestReadyArgs(pullRequestId: string): string[] {
    return [
        'api',
        'graphql',
        '-f',
        `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
        '-f',
        `pullRequestId=${pullRequestId}`,
    ];
}

export function parseMarkedPullRequestReady(envelope: unknown): MarkedPullRequestReady {
    if (
        !isPlainRecord(envelope) ||
        !isPlainRecord(envelope.data) ||
        !isPlainRecord(envelope.data.markPullRequestReadyForReview) ||
        !isPlainRecord(envelope.data.markPullRequestReadyForReview.pullRequest)
    ) {
        fail('markPullRequestReadyForReview returned a malformed response');
    }
    const pr = envelope.data.markPullRequestReadyForReview.pullRequest;
    if (typeof pr.isDraft !== 'boolean' || typeof pr.headRefOid !== 'string' || !FULL_SHA_PATTERN.test(pr.headRefOid)) {
        fail('markPullRequestReadyForReview returned invalid pull-request fields');
    }
    return {
        id: nonEmptyString(pr.id, 'marked pull-request id'),
        number: positiveSafeInt(pr.number, 'marked pull-request number'),
        state: nonEmptyString(pr.state, 'marked pull-request state'),
        isDraft: pr.isDraft,
        headRefName: nonEmptyString(pr.headRefName, 'marked pull-request headRefName'),
        headRefOid: pr.headRefOid,
        baseRefName: nonEmptyString(pr.baseRefName, 'marked pull-request baseRefName'),
    };
}

export function assertMarkedPullRequestReady(
    actual: MarkedPullRequestReady,
    expected: { id: string; number: number; branch: string; headSha: string; baseBranch: string }
): void {
    if (
        actual.id !== expected.id ||
        actual.number !== expected.number ||
        actual.state !== PR_STATE.OPEN ||
        actual.isDraft !== false ||
        actual.headRefName !== expected.branch ||
        actual.headRefOid !== expected.headSha ||
        actual.baseRefName !== expected.baseBranch
    ) {
        fail(`pull request #${expected.number} ready transition drifted from expected state`);
    }
}

function assertReadyAdoptionCustody(input: ReadyTransitionInput, pr: BranchPullRequestReadiness): void {
    const { lane, headSha, port } = input;
    if (!isLaneBranch(lane.branch)) {
        return;
    }
    const adoption = port.adoptionRecord?.(lane.branch);
    const adoptionIntent = port.adoptionIntent?.(lane.branch);
    if (adoption === undefined && adoptionIntent !== undefined) {
        fail('orphaned adoption publication intent');
    }
    if (adoption === undefined) {
        return;
    }
    const custodyMismatch =
        adoption.lanePath !== lane.path ||
        adoption.pullRequest.branch !== lane.branch ||
        adoption.pullRequest.repository !== REQUIRED_REPOSITORY ||
        adoption.pullRequest.authorId !== AUTHOR_BOT_NODE_ID ||
        adoption.pullRequest.number !== pr.number ||
        adoption.pullRequest.id !== pr.id ||
        adoption.pullRequest.base !== pr.baseRefName;
    let headMismatch = headSha !== adoption.pullRequest.head;
    if (adoptionIntent !== undefined) {
        headMismatch =
            adoptionIntent.nonce !== adoption.nonce ||
            adoptionIntent.oldHead !== adoption.pullRequest.head ||
            adoptionIntent.head !== headSha;
    }
    if (custodyMismatch || headMismatch) {
        fail('adopted pull request custody does not match the ready target');
    }
}

function assertReadyPreconditions(input: ReadyTransitionInput): {
    stack: ReturnType<NonNullable<ReadyTransitionPort['stackBase']>>;
    expectedBase: string;
} {
    const { lane, headSha, baseSha, laneName, port } = input;
    const guardFailure = port.guardFailure(laneName);
    if (guardFailure !== undefined) {
        fail(
            `refusing ready: lane ${lane.branch} has an unresolved guard-failure receipt ` +
                `(${guardFailure.reason} at ${guardFailure.headSha.slice(0, 9)} during '${guardFailure.command} ${guardFailure.args.join(' ')}'): ` +
                `prove it resolved under pnpm guard or run 'pnpm guard --recover' before marking ready`
        );
    }
    if (port.dirty(lane.path)) {
        fail(`${lane.branch} ${input.dirtyFailureMessage}`);
    }
    const rewrites = port.objectStoreRewrites(lane.path);
    if (rewrites.graftsFile !== undefined || rewrites.replaceRefs > 0) {
        fail(input.objectStoreRewritesMessage(lane.branch, rewrites));
    }
    const stack = port.stackBase?.(lane.path, lane.branch, headSha, baseSha);
    const comparisonHead = stack?.head ?? baseSha;
    const expectedBase = stack?.branch ?? REQUIRED_BASE_BRANCH;
    if (port.aheadBehind(lane.path, comparisonHead, headSha).ahead < 1) {
        fail(`lane must be ahead of ${stack === undefined ? 'origin/main' : stack.branch}`);
    }
    const remoteRead = port.remoteBranchSha(lane.branch);
    if (remoteRead.kind === 'unreadable') {
        fail(`cannot read the remote heads for ${lane.branch}: the remote listing was unreadable`);
    }
    if (remoteRead.kind === 'absent') {
        fail(`remote branch ${lane.branch} does not exist; publish the lane first`);
    }
    if (remoteRead.sha !== headSha) {
        fail(
            `remote head ${remoteRead.sha} differs from local lane HEAD ${headSha}; synchronize or publish the lane before marking it ready`
        );
    }
    return { stack, expectedBase };
}

export function executePullRequestReadyTransition(input: ReadyTransitionInput): number {
    const { lane, headSha, baseSha, port } = input;
    const { readBranchPullRequests, markPullRequestReady } = port;
    if (readBranchPullRequests === undefined || markPullRequestReady === undefined) {
        fail('ready transition requires branch pull-request read and ready-mutation ports');
    }
    port.log(`checking ready state for ${lane.path} on ${lane.branch}`);
    const { stack, expectedBase } = assertReadyPreconditions(input);
    const pr = selectOwnedReadyTarget(readBranchPullRequests(lane.branch), {
        branch: lane.branch,
        headSha,
        baseBranch: expectedBase,
        authorNodeId: AUTHOR_BOT_NODE_ID,
    });
    assertReadyAdoptionCustody(input, pr);
    if (!pr.isDraft) {
        port.log(`pull request #${pr.number} is already ready for review at ${headSha}`);
        port.log(String(pr.number));
        return pr.number;
    }
    if (port.headSha(lane.path) !== headSha || port.dirty(lane.path)) {
        fail(`${lane.branch} changed before marking pull request #${pr.number} ready`);
    }
    if (port.baseSha() !== baseSha) {
        fail('origin/main changed after its permission-scoped token was minted');
    }
    if (JSON.stringify(port.stackBase?.(lane.path, lane.branch, headSha, baseSha)) !== JSON.stringify(stack)) {
        fail('stack parent changed before marking pull request ready; reconcile and retry');
    }
    const marked = markPullRequestReady(pr.id, pr.number);
    assertMarkedPullRequestReady(marked, {
        id: pr.id,
        number: pr.number,
        branch: lane.branch,
        headSha,
        baseBranch: expectedBase,
    });
    port.log(`pull request #${pr.number} marked ready for review at ${headSha}`);
    port.log(String(pr.number));
    return pr.number;
}
