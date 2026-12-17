import { isAbsolute } from 'node:path';

import { REQUIRED_REPOSITORY, parseGraphqlResponse, parseJson } from './githubAppIdentity.ts';
import { assertHandbackDeliveryProof } from './handbackDeliveryProof.ts';
import { fail, parseLaneBranch } from './prContract.ts';

import type { Gh } from './claimTrackerIssue.ts';
import type { HandbackClaimEvent, HandbackProof, HandbackRequest } from './trackerIssueHandback.ts';

type Row = Record<string, unknown>;
function row(value: unknown): Row {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail('handback admission returned malformed data');
    }
    return value as Row;
}
function text(value: unknown): string {
    if (typeof value !== 'string' || !value) {
        return fail('handback admission returned missing text');
    }
    return value;
}
function pages(value: unknown): Row[] {
    if (!Array.isArray(value) || !value.every(Array.isArray)) {
        return fail('handback admission pagination malformed');
    }
    return value.flat().map(row);
}
function stable<T>(read: () => T): T {
    let previous = read();
    for (let i = 0; i < 3; i += 1) {
        const current = read();
        if (JSON.stringify(previous) === JSON.stringify(current)) {
            return current;
        }
        previous = current;
    }
    return fail('handback admission did not settle');
}
function get(gh: Gh, endpoint: string): Row {
    return row(parseJson<unknown>(gh(['api', endpoint]), 'handback admission'));
}
function paged(gh: Gh, endpoint: string): Row[] {
    return pages(parseJson<unknown>(gh(['api', '--paginate', '--slurp', endpoint]), 'handback admission pages'));
}

export function verifyHandbackDelivery(request: HandbackRequest, claim: HandbackClaimEvent, gh: Gh): HandbackProof {
    const root = `repos/${REQUIRED_REPOSITORY}`;
    const evidence = stable(() => {
        const pr = get(gh, `${root}/pulls/${request.pullRequest}`);
        const issue = get(gh, `${root}/issues/${request.pullRequest}`);
        const comments = paged(gh, `${root}/issues/${request.pullRequest}/comments?per_page=100`);
        if (!Number.isSafeInteger(issue.comments) || issue.comments !== comments.length) {
            return fail('handback PR comment inventory incomplete');
        }
        const ids = comments.map((comment) => comment.id);
        if (
            ids.some((id) => typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) ||
            new Set(ids).size !== ids.length
        ) {
            return fail('handback PR comment IDs malformed');
        }
        return { pr, comments };
    });
    const pr = evidence.pr;
    if (pr.number !== request.pullRequest || pr.state !== 'closed' || pr.merged !== true) {
        return fail('handback PR is not the requested merged PR');
    }
    const head = row(pr.head);
    const base = row(pr.base);
    const receiptId = assertHandbackDeliveryProof({
        issue: request.issue,
        pullRequest: request.pullRequest,
        state: 'MERGED',
        repository: text(row(base.repo).full_name),
        headRepository: text(row(head.repo).full_name),
        base: text(base.ref),
        head: text(head.sha),
        body: text(pr.body),
        createdAt: text(pr.created_at),
        mergedAt: text(pr.merged_at),
        mergerNodeId: text(row(pr.merged_by).node_id),
        claimCreatedAt: claim.createdAt,
        receipts: evidence.comments.map((comment) => ({
            id: String(comment.id),
            body: typeof comment.body === 'string' ? comment.body : '',
            authorNodeId: text(row(comment.user).node_id),
            createdAt: text(comment.created_at),
            updatedAt: text(comment.updated_at),
        })),
    });
    return { receiptId, head: text(head.sha), branch: text(head.ref) };
}

function readWorktreeRecord(record: string): { path: string; head: string; branch: string | undefined } {
    const fields = record.split('\0');
    const paths = fields.filter((field) => field.startsWith('worktree '));
    const heads = fields.filter((field) => field.startsWith('HEAD '));
    const branches = fields.filter((field) => field.startsWith('branch '));
    const detached = fields.filter((field) => field === 'detached');
    const locked = fields.filter((field) => field === 'locked' || field.startsWith('locked '));
    const prunable = fields.filter((field) => field === 'prunable' || field.startsWith('prunable '));
    if (
        paths.length !== 1 ||
        heads.length !== 1 ||
        branches.length + detached.length !== 1 ||
        locked.length > 1 ||
        prunable.length > 1 ||
        fields.length !==
            paths.length + heads.length + branches.length + detached.length + locked.length + prunable.length
    ) {
        return fail('handback worktree record malformed');
    }
    const path = paths[0]?.slice('worktree '.length);
    if (!path || !isAbsolute(path)) {
        return fail('handback worktree path malformed');
    }
    const head = heads[0]?.slice(5);
    if (!head || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) {
        return fail('handback worktree head malformed');
    }
    const ref = branches[0];
    if (ref === undefined) {
        return { path, head, branch: undefined };
    }
    if (!ref.startsWith('branch refs/heads/')) {
        return fail('handback worktree branch malformed');
    }
    const branch = ref.slice('branch refs/heads/'.length);
    if (!branch) {
        return fail('handback worktree branch malformed');
    }
    return { path, head, branch };
}

function assertNoSuccessorWorktree(
    request: HandbackRequest,
    proof: HandbackProof,
    worktreeInventory: () => string
): void {
    const inventory = stable(worktreeInventory);
    if (!inventory.endsWith('\0\0')) {
        return fail('handback worktree inventory malformed');
    }
    const records = inventory.split('\0\0').filter(Boolean);
    if (records.length === 0) {
        return fail('handback worktree inventory empty');
    }
    const seenPaths = new Set<string>();
    for (const record of records) {
        const { path, head, branch } = readWorktreeRecord(record);
        if (seenPaths.has(path)) {
            return fail('handback worktree path malformed');
        }
        seenPaths.add(path);
        if (branch === undefined) {
            continue;
        }
        if (branch === proof.branch && head === proof.head) {
            continue;
        }
        if (parseLaneBranch(branch)?.issue === request.issue || branch.includes(`/${request.issue}/`)) {
            return fail('handback successor worktree exists');
        }
    }
}

function assertNoSuccessorPullRequest(request: HandbackRequest, gh: Gh): void {
    const pulls = stable(() => {
        const [owner, name] = REQUIRED_REPOSITORY.split('/');
        if (!owner || !name) {
            return fail('handback repository malformed');
        }
        const query =
            'query($owner:String!,$name:String!,$issue:Int!){repository(owner:$owner,name:$name){pullRequests(states:OPEN){totalCount} issue(number:$issue){closedByPullRequestsReferences(first:1,includeClosedPrs:false){totalCount} linkedBranches(first:1){totalCount}}}}';
        const envelope = row(
            parseGraphqlResponse(
                gh([
                    'api',
                    'graphql',
                    '-f',
                    `query=${query}`,
                    '-f',
                    `owner=${owner}`,
                    '-f',
                    `name=${name}`,
                    '-F',
                    `issue=${request.issue}`,
                ]),
                'handback open PR count'
            )
        );
        const repository = row(row(envelope.data).repository);
        const issue = row(repository.issue);
        if (row(issue.closedByPullRequestsReferences).totalCount !== 0 || row(issue.linkedBranches).totalCount !== 0) {
            return fail('handback issue has native successor links or incomplete link inventory');
        }
        const count = row(repository.pullRequests).totalCount;
        const result = paged(gh, `repos/${REQUIRED_REPOSITORY}/pulls?state=open&per_page=100`);
        if (!Number.isSafeInteger(count) || count !== result.length) {
            return fail('handback open PR inventory incomplete');
        }
        return result.map((pr) => {
            if (
                typeof pr.number !== 'number' ||
                !Number.isSafeInteger(pr.number) ||
                pr.number <= 0 ||
                (pr.body !== null && typeof pr.body !== 'string')
            ) {
                return fail('handback open PR inventory malformed');
            }
            return { number: pr.number, branch: text(row(pr.head).ref), body: pr.body ?? '' };
        });
    });
    const seen = new Set<number>();
    const issueReference = new RegExp(`(?:^|[^0-9])#${request.issue}(?![0-9])`, 'i');
    const issueUrl = new RegExp(`/issues/${request.issue}(?![0-9])`, 'i');
    for (const pr of pulls) {
        if (seen.has(pr.number)) {
            return fail('handback open PR inventory malformed');
        }
        seen.add(pr.number);
        const branch = pr.branch;
        const body = pr.body;
        if (
            parseLaneBranch(branch)?.issue === request.issue ||
            branch.includes(`/${request.issue}/`) ||
            issueReference.test(body) ||
            issueUrl.test(body)
        ) {
            return fail('handback successor PR exists');
        }
    }
}

function assertNoSuccessorRef(request: HandbackRequest, proof: HandbackProof, refInventory: () => string): void {
    const inventory = stable(refInventory);
    if (!inventory || !inventory.endsWith('\n')) {
        return fail('handback local ref inventory malformed');
    }
    const seen = new Set<string>();
    for (const line of inventory.slice(0, -1).split('\n')) {
        const match = /^refs\/heads\/([^\s]+)\t([0-9a-f]{40}|[0-9a-f]{64})$/.exec(line);
        if (!match?.[1] || !match[2] || seen.has(match[1])) {
            return fail('handback local ref inventory malformed');
        }
        const branch = match[1];
        seen.add(branch);
        if (branch === proof.branch && match[2] === proof.head) {
            continue;
        }
        if (
            branch === proof.branch ||
            parseLaneBranch(branch)?.issue === request.issue ||
            branch.includes(`/${request.issue}/`)
        ) {
            return fail('handback successor local ref exists');
        }
    }
}

/** Refuse competing worktrees and open pull requests tied to this issue. */
export function assertNoHandbackSuccessor(
    request: HandbackRequest,
    proof: HandbackProof,
    gh: Gh,
    worktreeInventory: () => string,
    refInventory: () => string
): void {
    assertNoSuccessorRef(request, proof, refInventory);
    assertNoSuccessorWorktree(request, proof, worktreeInventory);
    assertNoSuccessorPullRequest(request, gh);
}
