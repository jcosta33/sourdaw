import { describe, expect, it } from 'vitest';

import {
    activeClaimTokens,
    assertTrustedClaimLauncherBinding,
    claimCommentBody,
    claimTokenBody,
    claimTrackerIssue,
    currentEpochClaimComments,
    isValidClaimToken,
    operatorClaimComments,
    parseClaimArgs,
    parseClaimComment,
    releaseCommentLine,
    releasedClaimBody,
    runClaimTrackerIssueCli,
    trustedClaimRuntime,
    type ClaimCliDeps,
    type Gh,
    type TimelineEntry,
} from '../claimTrackerIssue.ts';

const ISSUE = 7;
const ISSUE_ID = 'I_claim_issue';
const OPERATOR_NODE_ID = 'MDQ6VXNlcjg5NzgyNzA=';
/** Another account's legacy GraphQL node id, the base64 of `04:User` and its database id. */
const FOREIGN_NODE_ID = Buffer.from('04:User1').toString('base64');

type StatusNode = { id: string; name: string; category: { key: string; state: string } };

const LIVE_STATUSES: StatusNode[] = [
    { id: 'live_status_backlog', name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } },
    { id: 'live_status_todo', name: 'Todo', category: { key: 'planned', state: 'OPEN' } },
    { id: 'live_status_in_progress', name: 'In progress', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_in_review', name: 'In review', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_done', name: 'Done', category: { key: 'completed', state: 'CLOSED' } },
];

function statusNamed(name: string): StatusNode | undefined {
    return LIVE_STATUSES.find((status) => status.name === name);
}

/** A claim token in the UUID shape the claim comment carries, one hex digit repeated per group. */
function fixtureToken(digit: string): string {
    return [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join('-');
}

const TOKEN_A = fixtureToken('a');
const TOKEN_B = fixtureToken('b');
const TOKEN_STALE = fixtureToken('c');

/** The page size the claim requests, so fixtures can place entries on either side of a page boundary. */
const TIMELINE_PAGE_SIZE = 100;

function commentUrl(id: number): string {
    return `https://github.com/jcosta33/sourdaw/issues/${ISSUE}#issuecomment-${id}`;
}

/** Ordinary operator comments that are not claim tokens, numbered from 1. */
function noteComments(count: number): TimelineEntry[] {
    return Array.from({ length: count }, (_, index) => ({
        event: 'commented',
        id: index + 1,
        body: `Progress note ${index + 1}.`,
        user: { node_id: OPERATOR_NODE_ID },
    }));
}

function claimEntry(
    id: number,
    token: string,
    version: 'v1' | 'v2' = 'v2',
    nodeId: string = OPERATOR_NODE_ID
): TimelineEntry {
    return {
        event: 'commented',
        id,
        body: claimCommentBody(token, version),
        html_url: commentUrl(id),
        user: { node_id: nodeId },
    };
}

function releasedEntry(id: number, token: string, version: 'v1' | 'v2' = 'v2'): TimelineEntry {
    return { ...claimEntry(id, token, version), body: releasedClaimBody({ token, version }) };
}

function isStatusRead(args: string[]): boolean {
    return args[0] === 'api' && args[1] === 'graphql' && (args[3] ?? '').startsWith('query=query(');
}

function isStatusMutation(args: string[]): boolean {
    return args[0] === 'api' && args[1] === 'graphql' && (args[3] ?? '').startsWith('query=mutation(');
}

function mutationCalls(calls: string[][]): string[][] {
    return calls.filter(isStatusMutation);
}

function callsWith(calls: string[][], head: string[]): string[][] {
    return calls.filter((call) => head.every((token, index) => call[index] === token));
}

function claimComments(timeline: TimelineEntry[]): TimelineEntry[] {
    return timeline.filter((entry) => entry.event === 'commented');
}

function isStatusNode(value: unknown): value is StatusNode {
    return typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'string';
}

type ClaimIssueOptions = {
    state?: 'OPEN' | 'CLOSED';
    status?: unknown;
    planningNodes?: unknown[];
    planningTotalCount?: number;
    timeline?: TimelineEntry[];
    commentIds?: number[];
    hideClaimComments?: boolean;
    hideCommentIds?: number[];
    /** Runs after each timeline page is served, standing in for a write between two page fetches. */
    afterTimelinePage?: (page: number, timeline: TimelineEntry[]) => TimelineEntry[] | undefined;
    failStatusMutation?: (args: string[]) => string | undefined;
    readResponse?: (readNumber: number, response: string) => string;
    mutationResponse?: (response: string, args: string[]) => string;
};

/**
 * One shared fake issue that any number of claimers address, each through its own recorded `gh`.
 * The native status mutation, claim comments and their deletions all land on the shared state the
 * adapter reads back, so two claims interleaved through it observe each other as two real claimers
 * would. No label or project call is answered: those paths are gone.
 */
function fakeIssue(options: ClaimIssueOptions = {}) {
    let currentState = options.state ?? 'OPEN';
    let currentStatus: unknown = options.status === undefined ? statusNamed('Todo') : options.status;
    let timeline: TimelineEntry[] = [];
    if (options.timeline !== undefined) {
        timeline = [...options.timeline];
    }
    const planningNodes = options.planningNodes ?? LIVE_STATUSES;
    const planningTotalCount = options.planningTotalCount ?? planningNodes.length;
    const preassignedIds = options.commentIds ?? [];
    let postedComments = 0;
    let nativeReads = 0;

    function nativeResponse(): string {
        return JSON.stringify({
            data: {
                repository: {
                    planningStatuses: { totalCount: planningTotalCount, nodes: planningNodes },
                    issue: {
                        id: ISSUE_ID,
                        state: currentState,
                        status: currentStatus,
                        labels: { totalCount: 1, nodes: [{ name: 'bug' }] },
                    },
                },
            },
        });
    }

    /**
     * Pages are positional like GitHub's `page`/`per_page` timeline: each page is cut from the
     * timeline as it stands when that page is fetched, so a deletion between two fetches shifts
     * later entries onto a page already read.
     */
    function timelinePages(): TimelineEntry[][] {
        const pages: TimelineEntry[][] = [];
        for (let page = 0; ; page += 1) {
            const visible = timeline.filter((entry) => {
                if (entry.event !== 'commented') {
                    return true;
                }
                if (options.hideClaimComments === true) {
                    return false;
                }
                return typeof entry.id !== 'number' || options.hideCommentIds?.includes(entry.id) !== true;
            });
            const entries = visible.slice(page * TIMELINE_PAGE_SIZE, (page + 1) * TIMELINE_PAGE_SIZE);
            pages.push(entries);
            timeline = options.afterTimelinePage?.(page, timeline) ?? timeline;
            if (entries.length < TIMELINE_PAGE_SIZE) {
                return pages;
            }
        }
    }

    function claimer() {
        const calls: string[][] = [];
        const gh: Gh = (args) => {
            calls.push(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                const response = nativeResponse();
                return options.readResponse?.(nativeReads, response) ?? response;
            }
            if (isStatusMutation(args)) {
                const failure = options.failStatusMutation?.(args);
                if (failure !== undefined) {
                    throw new Error(failure);
                }
                const statusId = args.find((arg) => arg.startsWith('statusId='))?.slice('statusId='.length);
                const destination = planningNodes.find((node) => isStatusNode(node) && node.id === statusId);
                currentStatus = destination ?? null;
                const response = JSON.stringify({
                    data: {
                        setIssueStatus: {
                            issue: { id: ISSUE_ID, state: currentState, status: destination },
                        },
                    },
                });
                return options.mutationResponse?.(response, args) ?? response;
            }
            if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
                const id = preassignedIds[postedComments] ?? 5000 + postedComments;
                postedComments += 1;
                const body = (args.find((arg) => arg.startsWith('body=')) ?? 'body=').slice('body='.length);
                timeline = [
                    ...timeline,
                    {
                        event: 'commented',
                        id,
                        body,
                        html_url: commentUrl(id),
                        user: { node_id: OPERATOR_NODE_ID },
                    },
                ];
                return JSON.stringify({ id, body });
            }
            if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
                const id = Number(args[3]?.split('/').at(-1));
                timeline = timeline.filter((entry) => !(entry.event === 'commented' && entry.id === id));
                return '';
            }
            if (args[0] === 'api' && args[1] === '--paginate') {
                return JSON.stringify(timelinePages());
            }
            throw new Error(`unexpected gh call: ${args.join(' ')}`);
        };
        return { gh, calls };
    }

    return {
        claimer,
        timeline: () => timeline,
        status: () => currentStatus,
        nativeStateResponse: () => nativeResponse(),
        setState: (state: 'OPEN' | 'CLOSED') => {
            currentState = state;
        },
        setStatus: (status: unknown) => {
            currentStatus = status;
        },
    };
}

function withStaleFirstNativeRead(gh: Gh, staleResponse: string): Gh {
    let reads = 0;
    return (args) => {
        if (isStatusRead(args)) {
            reads += 1;
            if (reads === 1) {
                return staleResponse;
            }
        }
        return gh(args);
    };
}

function alterIssue(response: string, mutate: (issue: Record<string, unknown>) => void): string {
    const parsed: unknown = JSON.parse(response);
    if (!isRecord(parsed) || !isRecord(parsed.data) || !isRecord(parsed.data.repository)) {
        throw new Error('alterIssue expected a repository issue response');
    }
    if (!isRecord(parsed.data.repository.issue)) {
        throw new Error('alterIssue expected a repository issue object');
    }
    mutate(parsed.data.repository.issue);
    return JSON.stringify(parsed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('claim comment grammar', () => {
    it('parses exact v1 and v2 claim lines and the exact same-token release line', () => {
        expect(parseClaimComment(claimCommentBody(TOKEN_A, 'v1'))).toEqual({
            token: TOKEN_A,
            version: 'v1',
            released: false,
        });
        expect(parseClaimComment(claimCommentBody(TOKEN_A, 'v2'))).toEqual({
            token: TOKEN_A,
            version: 'v2',
            released: false,
        });
        expect(parseClaimComment(releasedClaimBody({ token: TOKEN_A, version: 'v1' }))).toEqual({
            token: TOKEN_A,
            version: 'v1',
            released: true,
        });
        expect(parseClaimComment(releasedClaimBody({ token: TOKEN_A, version: 'v2' }))).toEqual({
            token: TOKEN_A,
            version: 'v2',
            released: true,
        });
        expect(claimTokenBody(TOKEN_A)).toBe(`Claimed by pnpm issue:claim (sourdaw-claim:v2:${TOKEN_A}).`);
        expect(claimCommentBody(TOKEN_A, 'v1')).toBe(`Claimed by pnpm issue:claim (sourdaw-claim:v1:${TOKEN_A}).`);
        expect(releaseCommentLine(TOKEN_A)).toBe(`Released by pnpm issue:release (sourdaw-release:v1:${TOKEN_A}).`);
        expect(releasedClaimBody({ token: TOKEN_A, version: 'v2' })).toBe(
            `Claimed by pnpm issue:claim (sourdaw-claim:v2:${TOKEN_A}).\n` +
                `Released by pnpm issue:release (sourdaw-release:v1:${TOKEN_A}).`
        );
    });

    it('refuses a release line for another token, stray text, extra lines and unknown versions', () => {
        const claim = claimCommentBody(TOKEN_A, 'v2');
        expect(parseClaimComment(`${claim}\n${releaseCommentLine(TOKEN_B)}`)).toBeUndefined();
        expect(parseClaimComment(`${claim}\n${releaseCommentLine(TOKEN_A)}\nextra`)).toBeUndefined();
        expect(parseClaimComment(`${claim}\n`)).toBeUndefined();
        expect(parseClaimComment(`${claim.replace('\n', '')}\r\n${releaseCommentLine(TOKEN_A)}`)).toBeUndefined();
        expect(parseClaimComment(` ${claim}`)).toBeUndefined();
        expect(parseClaimComment(`See ${claim}`)).toBeUndefined();
        expect(parseClaimComment(`${claim} Released by hand.`)).toBeUndefined();
        expect(parseClaimComment(releaseCommentLine(TOKEN_A))).toBeUndefined();
        expect(parseClaimComment(`Claimed by pnpm issue:claim (sourdaw-claim:v3:${TOKEN_A}).`)).toBeUndefined();
        expect(parseClaimComment('Claimed by pnpm issue:claim (sourdaw-claim:v2:not-a-uuid).')).toBeUndefined();
        expect(parseClaimComment('')).toBeUndefined();
    });

    it('validates claim token UUIDs when building and recognizing claims', () => {
        expect(isValidClaimToken(TOKEN_A)).toBe(true);
        expect(isValidClaimToken('not-a-uuid')).toBe(false);
        expect(isValidClaimToken('AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA')).toBe(false);
        expect(() => claimTokenBody('not-a-uuid')).toThrow(/invalid claim token/);
        expect(() => releaseCommentLine('not-a-uuid')).toThrow(/invalid claim token/);
        expect(() => releasedClaimBody({ token: 'not-a-uuid', version: 'v2' })).toThrow(/invalid claim token/);
    });

    it('counts only operator-authored whole-body claims and keeps released comments out of the election', () => {
        const entries: TimelineEntry[] = [
            claimEntry(10, TOKEN_STALE, 'v2', FOREIGN_NODE_ID),
            { ...claimEntry(11, TOKEN_STALE), body: `See ${claimCommentBody(TOKEN_STALE, 'v2')}` },
            { ...claimEntry(12, TOKEN_STALE), body: `${claimCommentBody(TOKEN_STALE, 'v2')} Released by hand.` },
            { ...noteComments(1)[0], id: 13 },
            claimEntry(14, TOKEN_STALE, 'v2'),
            releasedEntry(15, TOKEN_A, 'v2'),
            releasedEntry(16, TOKEN_B, 'v1'),
        ];

        expect(activeClaimTokens(entries).map((claim) => [claim.commentId, claim.token])).toEqual([[14, TOKEN_STALE]]);
        expect(operatorClaimComments(entries).map((claim) => [claim.commentId, claim.released])).toEqual([
            [14, false],
            [15, true],
            [16, true],
        ]);
        expect(currentEpochClaimComments(entries).map((claim) => [claim.commentId, claim.released])).toEqual([
            [14, false],
            [15, true],
            [16, true],
        ]);
    });

    it('resets v1 claims at the legacy status:active unlabel but leaves v2 claims active', () => {
        const legacyLabel = { event: 'unlabeled', label: { name: 'status:active' } };
        expect(
            activeClaimTokens([claimEntry(10, TOKEN_STALE, 'v1'), legacyLabel]).map((claim) => claim.commentId)
        ).toEqual([]);
        expect(
            activeClaimTokens([claimEntry(10, TOKEN_STALE, 'v2'), legacyLabel]).map((claim) => claim.commentId)
        ).toEqual([10]);
        expect(currentEpochClaimComments([claimEntry(10, TOKEN_STALE, 'v1'), legacyLabel])).toEqual([]);
        expect(
            currentEpochClaimComments([claimEntry(10, TOKEN_STALE, 'v2'), legacyLabel]).map((claim) => claim.commentId)
        ).toEqual([10]);
    });

    it('resets v1 and v2 claims at the latest close or reopen by any actor', () => {
        const lifecycle: TimelineEntry[] = [
            { event: 'closed', actor: { node_id: FOREIGN_NODE_ID } },
            { event: 'reopened', actor: { node_id: FOREIGN_NODE_ID } },
        ];
        expect(
            activeClaimTokens([claimEntry(10, TOKEN_STALE, 'v1'), ...lifecycle]).map((claim) => claim.commentId)
        ).toEqual([]);
        expect(
            activeClaimTokens([claimEntry(10, TOKEN_STALE, 'v2'), ...lifecycle]).map((claim) => claim.commentId)
        ).toEqual([]);
        expect(
            activeClaimTokens([claimEntry(10, TOKEN_STALE, 'v2'), ...lifecycle, claimEntry(11, TOKEN_A, 'v1')]).map(
                (claim) => claim.commentId
            )
        ).toEqual([11]);
    });

    it('sorts the active list by comment id regardless of timeline order', () => {
        const entries = [claimEntry(20, TOKEN_B, 'v2'), claimEntry(10, TOKEN_A, 'v2')];
        expect(activeClaimTokens(entries).map((claim) => claim.commentId)).toEqual([10, 20]);
        expect(operatorClaimComments(entries).map((claim) => claim.commentId)).toEqual([10, 20]);
    });
});

describe('claim tracker issue', () => {
    it('posts one v2 claim after the native read, settles the timeline, then sets and verifies In progress', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        const logs: string[] = [];

        claimTrackerIssue(ISSUE, gh, (message) => logs.push(message), TOKEN_A);

        expect(isStatusRead(calls[0] ?? [])).toBe(true);
        expect(calls[1]).toEqual([
            'api',
            '-X',
            'POST',
            `repos/jcosta33/sourdaw/issues/${ISSUE}/comments`,
            '-f',
            `body=Claimed by pnpm issue:claim (sourdaw-claim:v2:${TOKEN_A}).`,
        ]);
        expect(calls[2]).toEqual([
            'api',
            '--paginate',
            '--slurp',
            `repos/jcosta33/sourdaw/issues/${ISSUE}/timeline?per_page=100`,
        ]);
        expect(calls[3]).toEqual(calls[2]);
        expect(isStatusRead(calls[4] ?? [])).toBe(true);
        expect(calls[5]).toEqual(calls[2]);
        expect(calls[6]).toEqual(calls[2]);
        expect(mutationCalls(calls)).toHaveLength(1);
        expect(mutationCalls(calls)[0]).toEqual([
            'api',
            'graphql',
            '-f',
            expect.stringContaining('setIssueStatus(input:{issueId:$issueId,statusId:$statusId})'),
            '-F',
            `issueId=${ISSUE_ID}`,
            '-F',
            'statusId=live_status_in_progress',
        ]);
        expect(isStatusRead(calls[8] ?? [])).toBe(true);
        expect(calls[9]).toEqual(calls[2]);
        expect(calls[10]).toEqual(calls[2]);
        expect(calls[7]?.[3]).not.toContain('live_status_in_progress');
        expect(issue.status()).toEqual(statusNamed('In progress'));
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
        expect(logs).toEqual([`issue #7: claim comment 5000 won; native status set to In progress`]);
        expect(calls.some((call) => call[0] === 'issue' || call[0] === 'project')).toBe(false);
    });

    it('reports an initial native read failure without posting or updating', () => {
        const issue = fakeIssue();
        const base = issue.claimer();
        const calls: string[][] = [];
        const gh: Gh = (args) => {
            calls.push(args);
            if (isStatusRead(args)) {
                throw new Error('HTTP 403: token cannot access issue');
            }
            return base.gh(args);
        };

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 initial native read failed: HTTP 403: token cannot access issue; ' +
                'this invocation did not post a claim comment or update native status; ' +
                'retry pnpm issue:claim 7 only after verifying access and custody'
        );
        expect(calls).toHaveLength(1);
        expect(isStatusRead(calls[0] ?? [])).toBe(true);
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.timeline()).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    const notClaimable: { name: string; status: unknown; refusal: RegExp }[] = [
        { name: 'no native status', status: null, refusal: /has no native status; only Todo can be claimed/ },
        {
            name: 'Backlog',
            status: statusNamed('Backlog'),
            refusal: /native status is "Backlog"; only Todo can be claimed/,
        },
        {
            name: 'In progress',
            status: statusNamed('In progress'),
            refusal: /native status is "In progress"; only Todo can be claimed/,
        },
        {
            name: 'In review',
            status: statusNamed('In review'),
            refusal: /native status is "In review"; only Todo can be claimed/,
        },
        {
            name: 'unknown Draft',
            status: { id: 'draft_id', name: 'Draft', category: { key: 'draft', state: 'OPEN' } },
            refusal: /native status "Draft" is not a recognized workflow status; only Todo can be claimed/,
        },
    ];

    for (const row of notClaimable) {
        it(`refuses ${row.name} before posting a comment or changing status`, () => {
            const issue = fakeIssue({ status: row.status });
            const { gh, calls } = issue.claimer();

            expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(row.refusal);

            expect(calls).toHaveLength(1);
            expect(isStatusRead(calls[0] ?? [])).toBe(true);
            expect(issue.timeline()).toEqual([]);
            expect(mutationCalls(calls)).toEqual([]);
            expect(issue.status()).toEqual(row.status);
        });
    }

    it('refuses a closed issue before any write', () => {
        const issue = fakeIssue({ state: 'CLOSED' });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 is closed; reopen it or choose open work before claiming'
        );
        expect(calls).toHaveLength(1);
        expect(isStatusRead(calls[0] ?? [])).toBe(true);
        expect(issue.timeline()).toEqual([]);
    });

    it('refuses a recognized status name with a mismatched live category before any write', () => {
        const issue = fakeIssue({
            status: { ...statusNamed('Todo'), category: { key: 'started', state: 'OPEN' } },
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue status "Todo" carries category OPEN/started, expected OPEN/planned'
        );
        expect(calls).toHaveLength(1);
        expect(issue.timeline()).toEqual([]);
    });

    it('refuses a missing required live planning status before any write', () => {
        const issue = fakeIssue({
            planningNodes: LIVE_STATUSES.filter((status) => status.name !== 'Todo'),
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'planning statuses must contain exactly one "Todo" status, found 0'
        );
        expect(calls).toHaveLength(1);
        expect(issue.timeline()).toEqual([]);
    });

    it('withdraws its comment and never writes a status when the post-win recheck is no longer OPEN Todo', () => {
        const issue = fakeIssue({
            readResponse: (read, response) =>
                read === 2 ? alterIssue(response, (row) => (row.state = 'CLOSED')) : response,
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 is closed; reopen it or choose open work before claiming'
        );
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.timeline()).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('withdraws its comment when the post-win recheck sees another native status', () => {
        const issue = fakeIssue({
            readResponse: (read, response) =>
                read === 2 ? alterIssue(response, (row) => (row.status = statusNamed('Backlog'))) : response,
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 native status is "Backlog"; only Todo can be claimed'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.timeline()).toEqual([]);
    });

    it('withdraws only its own comment and writes no status when a close/reopen resets the win before the recheck', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        let nativeReads = 0;
        const raceGh: Gh = (args) => {
            const response = gh(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                if (nativeReads === 2) {
                    issue.timeline().push({ event: 'closed' }, { event: 'reopened' });
                }
            }
            return response;
        };

        expect(() => claimTrackerIssue(ISSUE, raceGh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 claim comment was not observed on the timeline; ' +
                'this claim withdrew its comment and set no native status'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(claimComments(issue.timeline())).toEqual([]);
    });

    it('withdraws only its own v1 claim comment when a legacy status:active unlabel lands before the recheck', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        let nativeReads = 0;
        const raceGh: Gh = (args) => {
            if (args[0] === 'api' && args[1] === '-X' && args[2] === 'POST') {
                const bodyIndex = args.findIndex((arg) => arg.startsWith('body='));
                const bodyArg = args[bodyIndex];
                if (bodyArg === undefined) {
                    throw new Error('claim comment POST carried no body');
                }
                const v1Args = [...args];
                v1Args[bodyIndex] = bodyArg.replace('sourdaw-claim:v2:', 'sourdaw-claim:v1:');
                return gh(v1Args);
            }
            const response = gh(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                if (nativeReads === 2) {
                    issue.timeline().push({ event: 'unlabeled', label: { name: 'status:active' } });
                }
            }
            return response;
        };

        expect(() => claimTrackerIssue(ISSUE, raceGh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 claim comment was not observed on the timeline; ' +
                'this claim withdrew its comment and set no native status'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(claimComments(issue.timeline())).toEqual([]);
    });

    it('withdraws only its own comment when the exact winning comment is released before the recheck', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        let nativeReads = 0;
        const raceGh: Gh = (args) => {
            const response = gh(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                if (nativeReads === 2) {
                    const own = issue.timeline().find((entry) => entry.event === 'commented' && entry.id === 5000);
                    if (own === undefined) {
                        throw new Error('winning claim comment not found for release race');
                    }
                    own.body = releasedClaimBody({ token: TOKEN_A, version: 'v2' });
                }
            }
            return response;
        };

        expect(() => claimTrackerIssue(ISSUE, raceGh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 claim comment was not observed on the timeline; ' +
                'this claim withdrew its comment and set no native status'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(claimComments(issue.timeline())).toEqual([]);
    });

    it('fails without logging success when the claim epoch resets after the In progress readback', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        let nativeReads = 0;
        const raceGh: Gh = (args) => {
            const response = gh(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                if (nativeReads === 3) {
                    issue.timeline().push({ event: 'closed' }, { event: 'reopened' });
                }
            }
            return response;
        };
        const logs: string[] = [];

        expect(() => claimTrackerIssue(ISSUE, raceGh, (message) => logs.push(message), TOKEN_A)).toThrow(
            'issue #7 native status is "In progress" after the write, but claim comment 5000 is no longer ' +
                'the sole active claim (no active claim comments remain); ' +
                'the claim epoch was reset during the claim and manual repair is required'
        );
        expect(logs).toEqual([]);
        expect(mutationCalls(calls)).toHaveLength(1);
        expect(issue.status()).toEqual(statusNamed('In progress'));
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
    });

    it('fails without logging success when another claim becomes active after the In progress readback', () => {
        const issue = fakeIssue();
        const { gh, calls } = issue.claimer();
        let nativeReads = 0;
        const raceGh: Gh = (args) => {
            const response = gh(args);
            if (isStatusRead(args)) {
                nativeReads += 1;
                if (nativeReads === 3) {
                    issue.timeline().push(claimEntry(6000, TOKEN_B, 'v2'));
                }
            }
            return response;
        };
        const logs: string[] = [];

        expect(() => claimTrackerIssue(ISSUE, raceGh, (message) => logs.push(message), TOKEN_A)).toThrow(
            new RegExp(
                'issue #7 native status is "In progress" after the write, but claim comment 5000 is no longer ' +
                    'the sole active claim \\(active claims: .*#issuecomment-5000, .*#issuecomment-6000\\); ' +
                    'the claim epoch was reset during the claim and manual repair is required'
            )
        );
        expect(logs).toEqual([]);
        expect(mutationCalls(calls)).toHaveLength(1);
        expect(issue.status()).toEqual(statusNamed('In progress'));
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000, 6000]);
    });

    it('keeps the winning comment and names issue:release when the status write fails', () => {
        const issue = fakeIssue({ failStatusMutation: () => 'HTTP 502' });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            `issue #7 is claimed: claim comment 5000 stays on the issue, but native status "In progress" ` +
                `was not confirmed (HTTP 502); recover with pnpm issue:release 7 --claim ${TOKEN_A}`
        );
        expect(callsWith(calls, ['api', '-X', 'DELETE'])).toEqual([]);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('keeps the winning comment and names issue:release when the post-write readback is not In progress', () => {
        const issue = fakeIssue({
            readResponse: (read, response) =>
                read === 3 ? alterIssue(response, (row) => (row.status = null)) : response,
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            new RegExp(
                `issue #7 is claimed: claim comment 5000 stays on the issue, but native status "In progress" ` +
                    `was not confirmed \\(issue #7 native status read back as no native status; ` +
                    `expected "In progress"\\); recover with pnpm issue:release 7 --claim ${TOKEN_A}`
            )
        );
        expect(callsWith(calls, ['api', '-X', 'DELETE'])).toEqual([]);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
    });

    it('keeps the winning comment when the mutation payload names another issue', () => {
        const issue = fakeIssue({
            mutationResponse: (response) => response.replace(ISSUE_ID, 'I_other_claim_issue'),
        });
        const { gh } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            /native status update returned issue id I_other_claim_issue; expected I_claim_issue/
        );
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
    });

    it('ignores a v1 claim comment before status:active was last removed', () => {
        const issue = fakeIssue({
            timeline: [
                claimEntry(10, TOKEN_STALE, 'v1'),
                { event: 'labeled', label: { name: 'status:active' } },
                { event: 'unlabeled', label: { name: 'status:active' } },
            ],
        });
        const { gh, calls } = issue.claimer();

        claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A);

        expect(mutationCalls(calls)).toHaveLength(1);
        expect(callsWith(calls, ['api', '-X', 'DELETE'])).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('still refuses behind a v2 claim comment after a legacy status:active unlabel', () => {
        const issue = fakeIssue({
            timeline: [claimEntry(10, TOKEN_STALE, 'v2'), { event: 'unlabeled', label: { name: 'status:active' } }],
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            `issue #7 was claimed concurrently by ${commentUrl(10)}; ` +
                'this claim withdrew its comment and set no native status'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(callsWith(calls, ['api', '-X', 'DELETE'])).toEqual([
            ['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000'],
        ]);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([10]);
    });

    it('resets both v1 and v2 claims at a close/reopen boundary by any actor', () => {
        const issue = fakeIssue({
            timeline: [
                claimEntry(10, TOKEN_STALE, 'v1'),
                claimEntry(11, fixtureToken('d'), 'v2'),
                { event: 'closed', actor: { node_id: FOREIGN_NODE_ID } },
                { event: 'reopened', actor: { node_id: FOREIGN_NODE_ID } },
            ],
        });
        const { gh } = issue.claimer();

        claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A);

        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('ignores a released claim comment and earlier claims by other accounts or quoted bodies', () => {
        const issue = fakeIssue({
            timeline: [
                releasedEntry(10, TOKEN_STALE, 'v2'),
                claimEntry(11, TOKEN_STALE, 'v2', FOREIGN_NODE_ID),
                {
                    ...claimEntry(12, TOKEN_STALE, 'v2'),
                    body: `See ${claimCommentBody(TOKEN_STALE, 'v2')}`,
                },
                {
                    ...claimEntry(13, TOKEN_STALE, 'v2'),
                    body: `${claimCommentBody(TOKEN_STALE, 'v2')} Released by hand.`,
                },
            ],
        });
        const { gh } = issue.claimer();

        claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A);

        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('refuses behind an earlier operator claim in the current epoch and withdraws its own', () => {
        const issue = fakeIssue({ timeline: [claimEntry(10, TOKEN_STALE, 'v2')] });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            `issue #7 was claimed concurrently by ${commentUrl(10)}; ` +
                'this claim withdrew its comment and set no native status'
        );
        expect(mutationCalls(calls)).toEqual([]);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([10]);
    });
});

describe('concurrent claims', () => {
    it('lets only the settled-timeline winner set the status and leaves the loser on Todo', () => {
        const issue = fakeIssue();
        const first = issue.claimer();
        const second = issue.claimer();
        const staleTodo = issue.nativeStateResponse();

        claimTrackerIssue(ISSUE, first.gh, () => undefined, TOKEN_A);
        expect(() =>
            claimTrackerIssue(ISSUE, withStaleFirstNativeRead(second.gh, staleTodo), () => undefined, TOKEN_B)
        ).toThrow(
            `issue #7 was claimed concurrently by ${commentUrl(5000)}; ` +
                'this claim withdrew its comment and set no native status'
        );

        expect(mutationCalls(first.calls)).toHaveLength(1);
        expect(mutationCalls(second.calls)).toEqual([]);
        expect(second.calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5001']);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('elects one claim when a lower comment id becomes visible after a higher one was read alone', () => {
        const issue = fakeIssue({ commentIds: [5001, 5000] });
        const first = issue.claimer();
        const second = issue.claimer();
        const staleTodo = issue.nativeStateResponse();

        claimTrackerIssue(ISSUE, first.gh, () => undefined, TOKEN_A);
        expect(() =>
            claimTrackerIssue(ISSUE, withStaleFirstNativeRead(second.gh, staleTodo), () => undefined, TOKEN_B)
        ).toThrow(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5001; /
        );

        expect(mutationCalls(first.calls)).toHaveLength(1);
        expect(mutationCalls(second.calls)).toEqual([]);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5001]);
    });

    it('refuses the later claim when a comment on an already-read timeline page is deleted before the next page is read', () => {
        let deleteBetweenPages = false;
        const issue = fakeIssue({
            timeline: noteComments(TIMELINE_PAGE_SIZE - 2),
            afterTimelinePage: (page, timeline) => {
                if (!deleteBetweenPages || page !== 0) {
                    return undefined;
                }
                deleteBetweenPages = false;
                return timeline.filter((entry) => entry.id !== 5);
            },
        });
        const first = issue.claimer();
        const second = issue.claimer();
        const staleTodo = issue.nativeStateResponse();

        claimTrackerIssue(ISSUE, first.gh, () => undefined, TOKEN_A);
        deleteBetweenPages = true;
        expect(() =>
            claimTrackerIssue(ISSUE, withStaleFirstNativeRead(second.gh, staleTodo), () => undefined, TOKEN_B)
        ).toThrow(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5000; /
        );

        expect(deleteBetweenPages).toBe(false);
        expect(mutationCalls(first.calls)).toHaveLength(1);
        expect(mutationCalls(second.calls)).toEqual([]);
        expect(second.calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5001']);
        expect(claimComments(issue.timeline()).filter((entry) => entry.id === 5000 || entry.id === 5001)).toHaveLength(
            1
        );
    });

    it('refuses the later claim when deletions during two consecutive reads hide the same rival token from both', () => {
        let armed = false;
        let read = 0;
        const issue = fakeIssue({
            timeline: noteComments(2 * TIMELINE_PAGE_SIZE - 2),
            afterTimelinePage: (page, timeline) => {
                if (!armed) {
                    return undefined;
                }
                read += page === 0 ? 1 : 0;
                if (read === 1 && page === 1) {
                    return timeline.filter((entry) => entry.id !== 1);
                }
                if (read === 2 && page === 0) {
                    return timeline.filter((entry) => typeof entry.id !== 'number' || entry.id < 2 || entry.id > 101);
                }
                return undefined;
            },
        });
        const first = issue.claimer();
        const second = issue.claimer();
        const staleTodo = issue.nativeStateResponse();

        claimTrackerIssue(ISSUE, first.gh, () => undefined, TOKEN_A);
        armed = true;
        expect(() =>
            claimTrackerIssue(ISSUE, withStaleFirstNativeRead(second.gh, staleTodo), () => undefined, TOKEN_B)
        ).toThrow(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5000; /
        );

        expect(read).toBeGreaterThanOrEqual(2);
        expect(mutationCalls(first.calls)).toHaveLength(1);
        expect(mutationCalls(second.calls)).toEqual([]);
    });

    it('refuses and withdraws when no two consecutive timeline reads agree', () => {
        const issue = fakeIssue({
            timeline: noteComments(TIMELINE_PAGE_SIZE - 2),
            afterTimelinePage: (page, timeline) => (page === 0 ? timeline.slice(1) : undefined),
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 timeline changed between every two consecutive reads of 4; no native status was changed'
        );
        expect(callsWith(calls, ['api', '--paginate'])).toHaveLength(4);
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('refuses both claims and writes no status when each reads the timeline holding both tokens', () => {
        const issue = fakeIssue();
        const inner = issue.claimer();
        const outer = issue.claimer();
        let outerView: string | undefined;
        let innerError: unknown;
        const innerGh: Gh = (args) => {
            if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
                outerView = outer.gh([
                    'api',
                    '--paginate',
                    '--slurp',
                    `repos/jcosta33/sourdaw/issues/${ISSUE}/timeline?per_page=100`,
                ]);
            }
            return inner.gh(args);
        };
        const outerGh: Gh = (args) => {
            if (args[0] === 'api' && args[1] === '--paginate' && outerView === undefined) {
                try {
                    claimTrackerIssue(ISSUE, innerGh, () => undefined, TOKEN_B);
                } catch (error) {
                    innerError = error;
                }
            }
            return args[0] === 'api' && args[1] === '--paginate' ? (outerView ?? outer.gh(args)) : outer.gh(args);
        };

        expect(() => claimTrackerIssue(ISSUE, outerGh, () => undefined, TOKEN_A)).toThrow(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5001; /
        );

        expect(String(innerError)).toMatch(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5000; /
        );
        expect(mutationCalls(inner.calls)).toEqual([]);
        expect(mutationCalls(outer.calls)).toEqual([]);
        expect(claimComments(issue.timeline())).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('lets the claim that posted first win when it runs entirely inside the other claim', () => {
        const issue = fakeIssue();
        const inner = issue.claimer();
        const outer = issue.claimer();
        let ranInner = false;
        let innerError: unknown;
        const outerGh: Gh = (args) => {
            if (isStatusRead(args) && !ranInner) {
                ranInner = true;
                const response = outer.gh(args);
                try {
                    claimTrackerIssue(ISSUE, inner.gh, () => undefined, TOKEN_B);
                } catch (error) {
                    innerError = error;
                }
                return response;
            }
            return outer.gh(args);
        };

        expect(() => claimTrackerIssue(ISSUE, outerGh, () => undefined, TOKEN_A)).toThrow(
            /issue #7 was claimed concurrently by https:\/\/github\.com\/jcosta33\/sourdaw\/issues\/7#issuecomment-5000; /
        );

        expect(innerError).toBeUndefined();
        expect(mutationCalls(inner.calls)).toHaveLength(1);
        expect(mutationCalls(outer.calls)).toEqual([]);
        expect(outer.calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5001']);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([5000]);
        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('withdraws its comment and writes no status when its own token is not on the timeline', () => {
        const issue = fakeIssue({ hideClaimComments: true });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            'issue #7 claim comment was not observed on the timeline; ' +
                'this claim withdrew its comment and set no native status'
        );
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(mutationCalls(calls)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('names the other active claim comments when its own token is missing from the timeline', () => {
        const issue = fakeIssue({
            timeline: [claimEntry(10, TOKEN_STALE, 'v2')],
            hideCommentIds: [5000],
        });
        const { gh, calls } = issue.claimer();

        expect(() => claimTrackerIssue(ISSUE, gh, () => undefined, TOKEN_A)).toThrow(
            `issue #7 claim comment was not observed on the timeline; ` +
                `this claim withdrew its comment and set no native status; other active claims: ${commentUrl(10)}`
        );
        expect(calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);
        expect(claimComments(issue.timeline()).map((entry) => entry.id)).toEqual([10]);
    });

    it('withdraws its comment when the timeline read fails, and reports a failed withdrawal too', () => {
        const issue = fakeIssue();
        const base = issue.claimer();
        const timelineFails: Gh = (args) => {
            if (args[0] === 'api' && args[1] === '--paginate') {
                throw new Error('HTTP 502');
            }
            return base.gh(args);
        };

        expect(() => claimTrackerIssue(ISSUE, timelineFails, () => undefined, TOKEN_A)).toThrow('HTTP 502');
        expect(base.calls).toContainEqual(['api', '-X', 'DELETE', 'repos/jcosta33/sourdaw/issues/comments/5000']);

        const second = fakeIssue();
        const secondBase = second.claimer();
        const withdrawalFails: Gh = (args) => {
            if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
                throw new Error('HTTP 403');
            }
            if (args[0] === 'api' && args[1] === '--paginate') {
                throw new Error('HTTP 502');
            }
            return secondBase.gh(args);
        };
        expect(() => claimTrackerIssue(ISSUE, withdrawalFails, () => undefined, TOKEN_A)).toThrow(
            'HTTP 502; withdrawing claim comment 5000 also failed: HTTP 403'
        );
    });

    it('refuses a malformed timeline instead of deciding the claim', () => {
        const issue = fakeIssue();
        const base = issue.claimer();
        const malformed: Gh = (args) =>
            args[0] === 'api' && args[1] === '--paginate' ? JSON.stringify({ message: 'nope' }) : base.gh(args);

        expect(() => claimTrackerIssue(ISSUE, malformed, () => undefined, TOKEN_A)).toThrow(
            'issue #7 timeline returned malformed data'
        );
        expect(mutationCalls(base.calls)).toEqual([]);
        expect(claimComments(issue.timeline())).toEqual([]);
    });
});

describe('claim arguments', () => {
    it('takes exactly one issue number', () => {
        expect(parseClaimArgs(['4342'])).toEqual({ help: false, issue: 4342 });
        expect(parseClaimArgs(['--help'])).toEqual({ help: true });
        expect(() => parseClaimArgs([])).toThrow(/usage: pnpm issue:claim/);
        expect(() => parseClaimArgs(['--help', '4342'])).toThrow(/--help takes no other arguments/);
        expect(() => parseClaimArgs(['abc'])).toThrow(/usage: pnpm issue:claim/);
        expect(() => parseClaimArgs(['4342', 'extra'])).toThrow(/usage: pnpm issue:claim/);
    });
});

describe('claim trusted runtime', () => {
    it('refuses to run outside the protected primary launcher', () => {
        expect(() => trustedClaimRuntime({})).toThrow(/protected primary checkout launcher/);
        expect(() =>
            trustedClaimRuntime({
                SOURDAW_TRUSTED_PRIMARY_ROOT: '/repo',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
                SOURDAW_TRUSTED_GH_PATH: '/usr/local/bin/gh',
            })
        ).toThrow(/protected primary checkout launcher/);
        expect(
            trustedClaimRuntime({
                SOURDAW_TRUSTED_PRIMARY_ROOT: '/repo',
                SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
                SOURDAW_TRUSTED_GH_PATH: '/usr/local/bin/gh',
                SOURDAW_TRUSTED_ORIGIN_COMMIT: 'a'.repeat(40),
            })
        ).toEqual({
            primaryRoot: '/repo',
            gitPath: '/usr/bin/git',
            ghPath: '/usr/local/bin/gh',
            originCommit: 'a'.repeat(40),
        });
    });

    it('names the requested command in the launcher refusal', () => {
        expect(() => trustedClaimRuntime({}, 'issue:release')).toThrow(
            /issue:release must run through the protected primary checkout launcher/
        );
        expect(() => trustedClaimRuntime({}, 'issue:handback')).toThrow(
            /issue:handback must run through the protected primary checkout launcher/
        );
    });
});

describe('claim launcher binding', () => {
    const binding = {
        resolvedCwd: '/repo',
        resolvedPrimaryRoot: '/repo',
        executingFile: '/snapshot/scripts/claimTrackerIssue.ts',
        executingSource: 'source',
        originSource: 'source' as string | undefined,
    };

    it('admits the primary root with the pinned source', () => {
        expect(() => assertTrustedClaimLauncherBinding(binding)).not.toThrow();
        expect(() => assertTrustedClaimLauncherBinding({ ...binding, originSource: undefined })).toThrow(
            'scripts/claimTrackerIssue.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
    });

    it('refuses a lane worktree even with fully forged launcher env', () => {
        expect(() =>
            assertTrustedClaimLauncherBinding({ ...binding, resolvedCwd: '/repo/.agents/worktrees/agent-1-x' })
        ).toThrow(/must be launched from the protected primary checkout/);
    });

    it('refuses an executing source that diverges from the pinned origin blob', () => {
        expect(() => assertTrustedClaimLauncherBinding({ ...binding, executingSource: 'mutated' })).toThrow(
            /does not match origin\/main; refusing to run a mutated copy/
        );
    });
});

describe('claim cli wiring', () => {
    type ClaimSession = { env: NodeJS.ProcessEnv; dispose: () => void };

    function recordingDeps(order: string[], gh: Gh) {
        const createGhSessions: ClaimSession[] = [];
        const authSession: ClaimSession = { env: {}, dispose: () => order.push('dispose') };
        const deps: ClaimCliDeps = {
            bindLauncher: () => order.push('bind'),
            withLease: (operation) => {
                order.push('lease acquired');
                try {
                    operation();
                } finally {
                    order.push('lease released');
                }
            },
            authenticate: () => {
                order.push('authenticate');
                return { session: authSession };
            },
            createGh: (session) => {
                createGhSessions.push(session);
                return (args) => {
                    order.push('gh');
                    return gh(args);
                };
            },
            log: () => undefined,
        };
        return { deps, createGhSessions, authSession };
    }

    it('binds the launcher, then authenticates, then hands gh the authenticated session, disposing it last', async () => {
        const order: string[] = [];
        const issue = fakeIssue();
        const { gh } = issue.claimer();
        const { deps, createGhSessions, authSession } = recordingDeps(order, gh);

        await expect(runClaimTrackerIssueCli(['7'], deps)).resolves.toBe(0);

        expect(order).toEqual([
            'bind',
            'authenticate',
            'lease acquired',
            ...Array.from({ length: 11 }, () => 'gh'),
            'lease released',
            'dispose',
        ]);
        expect(createGhSessions).toHaveLength(1);
        expect(createGhSessions[0]).toBe(authSession);
        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('disposes the session even when the claim refuses after authentication', async () => {
        const order: string[] = [];
        const issue = fakeIssue({ status: statusNamed('Backlog') });
        const { gh } = issue.claimer();
        const { deps } = recordingDeps(order, gh);

        await expect(runClaimTrackerIssueCli(['7'], deps)).rejects.toThrow(/only Todo can be claimed/);

        expect(order).toEqual(['bind', 'authenticate', 'lease acquired', 'gh', 'lease released', 'dispose']);
    });

    it('refuses before binding or authentication when the argument is not one issue number', async () => {
        const order: string[] = [];
        const { deps } = recordingDeps(order, () => {
            throw new Error('gh must not be called');
        });

        await expect(runClaimTrackerIssueCli(['nonsense'], deps)).rejects.toThrow(/usage: pnpm issue:claim/);
        expect(order).toEqual([]);
    });

    it('answers --help without the launcher environment', async () => {
        const order: string[] = [];
        const { deps } = recordingDeps(order, () => {
            throw new Error('gh must not be called');
        });

        await expect(runClaimTrackerIssueCli(['--help'], deps)).resolves.toBe(0);
        expect(order).toEqual([]);
    });
});
