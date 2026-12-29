import { isHistoricalMergerActor, parseJson } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import {
    type DeliveryReceiptComment,
    type DeliveryReceiptProof,
    type HeadCheckRun,
    type PullRequestSnapshot,
    type ShellRunner,
} from './contracts.ts';
import { SETTLED_CHECK_STATUS } from './gate-validation.ts';

type RepositoryMergeSettings = {
    allow_merge_commit?: unknown;
    allow_rebase_merge?: unknown;
    allow_squash_merge?: unknown;
    delete_branch_on_merge?: unknown;
};

type RepositoryMergePolicy = {
    method: 'squash';
    deletesMergedBranches: boolean;
};

export function repositoryMergePolicy(repository: string, shell: ShellRunner): RepositoryMergePolicy {
    let settings: RepositoryMergeSettings;
    try {
        settings = parseJson<RepositoryMergeSettings>(
            shell.capture('gh', ['api', `repos/${repository}`]),
            'repository merge settings'
        );
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`cannot determine repository merge settings: ${detail}`, { cause: error });
    }
    if (
        typeof settings.allow_merge_commit !== 'boolean' ||
        typeof settings.allow_squash_merge !== 'boolean' ||
        typeof settings.allow_rebase_merge !== 'boolean' ||
        typeof settings.delete_branch_on_merge !== 'boolean'
    ) {
        throw new TypeError('cannot prove repository merge settings');
    }
    if (!settings.allow_squash_merge) {
        throw new Error('squash merge is not enabled for this repository');
    }
    return { method: 'squash', deletesMergedBranches: settings.delete_branch_on_merge };
}

export type RollupPage = {
    totalCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: unknown[];
};

type RawRollupContexts = {
    totalCount?: unknown;
    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
    nodes?: unknown;
};

type RawRollupEntry = {
    id?: unknown;
    __typename?: unknown;
    name?: unknown;
    status?: unknown;
    conclusion?: unknown;
    startedAt?: unknown;
    context?: unknown;
    state?: unknown;
    createdAt?: unknown;
};

type RollupNode = {
    id: string;
    checkRun: HeadCheckRun;
};

type DeliveryReceiptProofResponse = {
    data?: {
        repository?: {
            pullRequest?: {
                comments?: {
                    totalCount?: unknown;
                    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
                    nodes?: Array<{ id?: unknown; lastEditedAt?: unknown } | null> | null;
                } | null;
            } | null;
        };
    };
};

type DeliveryReceiptProofPage = {
    totalCount: number;
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    nodes: Array<{ id: string; lastEditedAt: string | undefined }>;
};

const UNSETTLED_STATUS_CONTEXT_STATES = new Set(['PENDING', 'EXPECTED']);

const ROLLUP_PAGE_SIZE = 100;

export const ROLLUP_QUERY = `query($owner:String!,$name:String!,$oid:GitObjectID!,$cursor:String){
  repository(owner:$owner,name:$name){
    object(oid:$oid){
      ... on Commit{
        statusCheckRollup{
          contexts(first:${ROLLUP_PAGE_SIZE},after:$cursor){
            totalCount
            pageInfo{hasNextPage endCursor}
            nodes{
              __typename
              ... on CheckRun{id name status conclusion startedAt}
              ... on StatusContext{id context state createdAt}
            }
          }
        }
      }
    }
  }
}`;

/**
 * `gh pr view --json statusCheckRollup` asks GitHub for the first hundred contexts and reports
 * neither a total nor a cursor, so a head that outgrew one page arrives silently truncated. Every
 * conclusion this gate draws from the rollup — a tolerated cancellation as much as a refusal — would
 * then rest on evidence that may simply be absent, and each further review event adds a whole run's
 * worth of contexts, so heads cross that line in the ordinary course of a long review. The rollup is
 * read through GraphQL instead, pinned to the first page's declared total, paged through every page
 * GitHub offers, and refused unless the terminal page accounts for that exact unique node count.
 * A partial or self-contradictory list is never merged over.
 */
export function readHeadCheckRuns(
    pullRequestNumber: number,
    readPage: (cursor: string | null) => RollupPage
): HeadCheckRun[] {
    const runs: HeadCheckRun[] = [];
    const seenNodeIds = new Set<string>();
    const emittedCursors = new Set<string>();
    let page = readPage(null);
    let cursor: string | null = null;
    const expectedTotalCount = page.totalCount;
    while (true) {
        if (page.totalCount !== expectedTotalCount) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: rollup totalCount drifted`);
        }
        for (const entry of page.nodes) {
            const node = toRollupNode(entry, pullRequestNumber);
            if (seenNodeIds.has(node.id)) {
                fail(
                    `cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: rollup repeated a node`
                );
            }
            seenNodeIds.add(node.id);
            runs.push(node.checkRun);
        }
        if (runs.length > expectedTotalCount) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: got ${runs.length}`);
        }
        if (!page.pageInfo.hasNextPage) {
            break;
        }
        if (page.pageInfo.endCursor === null || page.pageInfo.endCursor === cursor) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: cursor did not advance`);
        }
        if (emittedCursors.has(page.pageInfo.endCursor)) {
            fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: cursor did not advance`);
        }
        emittedCursors.add(page.pageInfo.endCursor);
        cursor = page.pageInfo.endCursor;
        page = readPage(cursor);
    }
    if (runs.length !== expectedTotalCount) {
        fail(`cannot read all ${expectedTotalCount} checks on PR #${pullRequestNumber}: got ${runs.length}`);
    }
    return runs;
}

export function parseRollupPage(response: string, pullRequestNumber: number): RollupPage {
    const contexts = parseJson<{
        data?: { repository?: { object?: { statusCheckRollup?: { contexts?: RawRollupContexts } | null } | null } };
    }>(response, `PR #${pullRequestNumber} checks`).data?.repository?.object?.statusCheckRollup?.contexts;
    if (
        contexts === undefined ||
        typeof contexts.totalCount !== 'number' ||
        typeof contexts.pageInfo?.hasNextPage !== 'boolean' ||
        !Array.isArray(contexts.nodes)
    ) {
        fail(`cannot read the checks on PR #${pullRequestNumber}`);
    }
    return {
        totalCount: contexts.totalCount,
        pageInfo: {
            hasNextPage: contexts.pageInfo.hasNextPage,
            endCursor: typeof contexts.pageInfo.endCursor === 'string' ? contexts.pageInfo.endCursor : null,
        },
        nodes: contexts.nodes,
    };
}

/**
 * The rollup is a union. GitHub Actions reports a `CheckRun` carrying a status and a conclusion,
 * while an external integration reports a `StatusContext` whose single state carries both. Reading
 * only the `CheckRun` arm would drop a failing status context out of the evidence entirely, so an
 * entry that matches neither arm refuses rather than being skipped.
 */
function toRollupNode(value: unknown, pullRequestNumber: number): RollupNode {
    const entry = (value === null || typeof value !== 'object' ? {} : value) as RawRollupEntry;
    if (
        typeof entry.id === 'string' &&
        entry.__typename === 'CheckRun' &&
        typeof entry.name === 'string' &&
        typeof entry.status === 'string'
    ) {
        return {
            id: entry.id,
            checkRun: {
                name: entry.name,
                status: entry.status,
                conclusion: typeof entry.conclusion === 'string' && entry.conclusion !== '' ? entry.conclusion : null,
                startedAt: reportedTimestamp(entry.startedAt),
            },
        };
    }
    if (
        typeof entry.id === 'string' &&
        entry.__typename === 'StatusContext' &&
        typeof entry.context === 'string' &&
        typeof entry.state === 'string'
    ) {
        // A status context carries no start of its own; its creation is when the reporting integration
        // first spoke about this commit, which is the same ordering evidence for the same purpose.
        return {
            id: entry.id,
            checkRun: toStatusContextCheckRun(entry.context, entry.state, reportedTimestamp(entry.createdAt)),
        };
    }
    return fail(`cannot read a check on PR #${pullRequestNumber}`);
}

function reportedTimestamp(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null;
}

function toStatusContextCheckRun(name: string, state: string, startedAt: string | null): HeadCheckRun {
    if (UNSETTLED_STATUS_CONTEXT_STATES.has(state)) {
        return { name, status: state, conclusion: null, startedAt };
    }
    return { name, status: SETTLED_CHECK_STATUS, conclusion: state, startedAt };
}

export function toDeliveryReceiptComment(value: unknown): DeliveryReceiptComment {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        fail('invalid delivery receipt comment');
    }
    const comment = value as {
        node_id?: unknown;
        body?: unknown;
        user?: { node_id?: unknown; login?: unknown; type?: unknown } | null;
        created_at?: unknown;
        updated_at?: unknown;
    };
    if (
        typeof comment.node_id !== 'string' ||
        typeof comment.body !== 'string' ||
        typeof comment.created_at !== 'string' ||
        typeof comment.updated_at !== 'string'
    ) {
        fail('invalid delivery receipt comment');
    }
    return {
        id: comment.node_id,
        body: comment.body,
        authorNodeId: typeof comment.user?.node_id === 'string' ? comment.user.node_id : null,
        authorLogin: typeof comment.user?.login === 'string' ? comment.user.login : null,
        authorType: typeof comment.user?.type === 'string' ? comment.user.type : null,
        createdAt: comment.created_at,
        updatedAt: comment.updated_at,
    };
}

export function toPullRequestSnapshot(value: string, number: number): PullRequestSnapshot {
    const parsed = parseJson<
        Omit<PullRequestSnapshot, 'mergedByActorNodeId'> & {
            mergedBy?: { is_bot?: unknown; login?: unknown } | null;
        }
    >(value, `PR #${number}`);
    const { mergedBy: _mergedBy, ...snapshot } = parsed;
    return {
        ...snapshot,
        mergedByActorNodeId: null,
    };
}

export function readMergedByActorNodeId(
    number: number,
    repository: { owner: string; name: string },
    shell: Pick<ShellRunner, 'capture'>
): string {
    const query =
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergedBy{__typename ... on Bot{id} ... on User{id}}}}}';
    const response = parseJson<{
        data?: {
            repository?: {
                pullRequest?: {
                    mergedBy?: { __typename?: unknown; id?: unknown } | null;
                };
            };
        };
    }>(
        shell.capture('gh', [
            'api',
            'graphql',
            '-f',
            `query=${query}`,
            '-f',
            `owner=${repository.owner}`,
            '-f',
            `name=${repository.name}`,
            '-F',
            `number=${number}`,
        ]),
        `PR #${number} merger query`
    );
    const mergedBy = response.data?.repository?.pullRequest?.mergedBy;
    if (
        typeof mergedBy?.id !== 'string' ||
        typeof mergedBy.__typename !== 'string' ||
        !isHistoricalMergerActor(mergedBy.id, mergedBy.__typename)
    ) {
        fail(`PR #${number} merger cannot be verified`);
    }
    return mergedBy.id;
}

export function readDeliveryReceiptProofFromGithub(
    number: number,
    repository: { owner: string; name: string },
    shell: Pick<ShellRunner, 'capture'>
): DeliveryReceiptProof {
    const query = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){repository(owner:$owner,name:$name){pullRequest(number:$number){comments(first:${ROLLUP_PAGE_SIZE},after:$cursor,orderBy:{field:UPDATED_AT,direction:ASC}){totalCount pageInfo{hasNextPage endCursor} nodes{id lastEditedAt}}}}}`;
    const readPage = (cursor: string | null) => {
        const args = [
            'api',
            'graphql',
            '-f',
            `query=${query}`,
            '-f',
            `owner=${repository.owner}`,
            '-f',
            `name=${repository.name}`,
            '-F',
            `number=${number}`,
        ];
        if (cursor !== null) {
            args.push('-f', `cursor=${cursor}`);
        }
        const response = parseJson<DeliveryReceiptProofResponse>(
            shell.capture('gh', args),
            `PR #${number} delivery receipt proof`
        );
        const comments = response.data?.repository?.pullRequest?.comments;
        if (
            typeof comments?.totalCount !== 'number' ||
            typeof comments.pageInfo?.hasNextPage !== 'boolean' ||
            !Array.isArray(comments.nodes)
        ) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        return {
            totalCount: comments.totalCount,
            pageInfo: {
                hasNextPage: comments.pageInfo.hasNextPage,
                endCursor: typeof comments.pageInfo.endCursor === 'string' ? comments.pageInfo.endCursor : null,
            },
            nodes: comments.nodes.map((comment) => {
                if (comment === null || typeof comment.id !== 'string') {
                    fail(`cannot inspect delivery receipts for PR #${number}`);
                }
                if (
                    comment.lastEditedAt !== undefined &&
                    comment.lastEditedAt !== null &&
                    typeof comment.lastEditedAt !== 'string'
                ) {
                    fail(`cannot inspect delivery receipts for PR #${number}`);
                }
                return {
                    id: comment.id,
                    lastEditedAt: typeof comment.lastEditedAt === 'string' ? comment.lastEditedAt : undefined,
                };
            }),
        };
    };
    return collectDeliveryReceiptProofPages(number, readPage);
}

function collectDeliveryReceiptProofPages(
    number: number,
    readPage: (cursor: string | null) => DeliveryReceiptProofPage
): DeliveryReceiptProof {
    let page = readPage(null);
    const expectedTotalCount = page.totalCount;
    const commentIds: string[] = [];
    const editedCommentIds: string[] = [];
    const seenCommentIds = new Set<string>();
    const emittedCursors = new Set<string>();
    let cursor: string | null = null;
    while (true) {
        if (page.totalCount !== expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        let pageContributed = 0;
        for (const node of page.nodes) {
            if (seenCommentIds.has(node.id)) {
                fail(`cannot inspect delivery receipts for PR #${number}`);
            }
            seenCommentIds.add(node.id);
            commentIds.push(node.id);
            if (node.lastEditedAt !== undefined) {
                editedCommentIds.push(node.id);
            }
            pageContributed += 1;
        }
        if (commentIds.length > expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (!page.pageInfo.hasNextPage) {
            break;
        }
        if (cursor !== null && pageContributed === 0) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (page.pageInfo.endCursor === null || page.pageInfo.endCursor === cursor) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (commentIds.length >= expectedTotalCount) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        if (emittedCursors.has(page.pageInfo.endCursor)) {
            fail(`cannot inspect delivery receipts for PR #${number}`);
        }
        emittedCursors.add(page.pageInfo.endCursor);
        cursor = page.pageInfo.endCursor;
        page = readPage(cursor);
    }
    if (commentIds.length !== expectedTotalCount) {
        fail(`cannot inspect delivery receipts for PR #${number}`);
    }
    return {
        totalCount: expectedTotalCount,
        latestCommentId: commentIds.at(-1),
        commentIds,
        editedCommentIds,
    };
}
