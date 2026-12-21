import { describe, expect, it } from 'vitest';

import { claimCommentBody, releasedClaimBody, type Gh, type TimelineEntry } from '../claimTrackerIssue.ts';
import {
    assertTrustedReleaseLauncherBinding,
    parseReleaseArgs,
    releaseTrackerIssue,
    runReleaseTrackerIssueCli,
    type ReleaseCliDeps,
} from '../releaseTrackerIssue.ts';

const ISSUE = 7;
const ISSUE_ID = 'I_release_issue';
const OPERATOR_NODE_ID = 'MDQ6VXNlcjg5NzgyNzA=';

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

function fixtureToken(digit: string): string {
    return [8, 4, 4, 4, 12].map((length) => digit.repeat(length)).join('-');
}

const TOKEN_A = fixtureToken('a');
const TOKEN_B = fixtureToken('b');

function commentUrl(id: number): string {
    return `https://github.com/jcosta33/sourdaw/issues/${ISSUE}#issuecomment-${id}`;
}

function claimEntry(id: number, token: string, version: 'v1' | 'v2' = 'v2'): TimelineEntry {
    return {
        event: 'commented',
        id,
        body: claimCommentBody(token, version),
        html_url: commentUrl(id),
        user: { node_id: OPERATOR_NODE_ID },
    };
}

function releasedEntry(id: number, token: string, version: 'v1' | 'v2' = 'v2'): TimelineEntry {
    return { ...claimEntry(id, token, version), body: releasedClaimBody({ token, version }) };
}

function noteEntry(id: number, body: string = 'Progress note.'): TimelineEntry {
    return { event: 'commented', id, body, html_url: commentUrl(id), user: { node_id: OPERATOR_NODE_ID } };
}

function isStatusRead(args: string[]): boolean {
    return args[0] === 'api' && args[1] === 'graphql' && (args[3] ?? '').startsWith('query=query(');
}

function isStatusMutation(args: string[]): boolean {
    return args[0] === 'api' && args[1] === 'graphql' && (args[3] ?? '').startsWith('query=mutation(');
}

function isPatch(args: string[]): boolean {
    return args[0] === 'api' && args[1] === '-X' && args[2] === 'PATCH';
}

function callsWith(calls: string[][], test: (args: string[]) => boolean): string[][] {
    return calls.filter(test);
}

type ReleaseIssueOptions = {
    state?: 'OPEN' | 'CLOSED';
    status?: unknown;
    timeline?: TimelineEntry[];
    failPatch?: (args: string[]) => string | undefined;
    ignorePatch?: boolean;
    failStatusMutation?: (args: string[]) => string | undefined;
    readResponse?: (readNumber: number, response: string) => string;
};

function fakeReleaseIssue(options: ReleaseIssueOptions = {}) {
    const currentState = options.state ?? 'OPEN';
    let currentStatus: unknown = options.status === undefined ? statusNamed('In progress') : options.status;
    let timeline: TimelineEntry[] = [];
    if (options.timeline !== undefined) {
        timeline = [...options.timeline];
    }
    let nativeReads = 0;

    function nativeResponse(): string {
        return JSON.stringify({
            data: {
                repository: {
                    planningStatuses: { totalCount: LIVE_STATUSES.length, nodes: LIVE_STATUSES },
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
            const destination = LIVE_STATUSES.find((node) => node.id === statusId);
            currentStatus = destination ?? null;
            return JSON.stringify({
                data: {
                    setIssueStatus: {
                        issue: { id: ISSUE_ID, state: currentState, status: destination },
                    },
                },
            });
        }
        if (isPatch(args)) {
            const failure = options.failPatch?.(args);
            if (failure !== undefined) {
                throw new Error(failure);
            }
            const id = Number(args[3]?.split('/').at(-1));
            const body = (args.find((arg) => arg.startsWith('body=')) ?? 'body=').slice('body='.length);
            if (options.ignorePatch !== true) {
                timeline = timeline.map((entry) =>
                    entry.event === 'commented' && entry.id === id ? { ...entry, body } : entry
                );
            }
            return JSON.stringify({ id, body });
        }
        if (args[0] === 'api' && args[1] === '--paginate') {
            return JSON.stringify([timeline]);
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    return {
        gh,
        calls,
        timeline: () => timeline,
        status: () => currentStatus,
        setStatus: (status: unknown) => {
            currentStatus = status;
        },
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

describe('release tracker issue', () => {
    it('edits only the exact active claim comment, verifies it, then sets and reads back Todo', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [noteEntry(10, 'Original note.'), claimEntry(5000, TOKEN_A, 'v2'), releasedEntry(4000, TOKEN_B)],
        });
        const logs: string[] = [];

        releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, (message) => logs.push(message));

        expect(isStatusRead(issue.calls[0] ?? [])).toBe(true);
        expect(callsWith(issue.calls, isPatch)).toEqual([
            [
                'api',
                '-X',
                'PATCH',
                'repos/jcosta33/sourdaw/issues/comments/5000',
                '-f',
                `body=${releasedClaimBody({ token: TOKEN_A, version: 'v2' })}`,
            ],
        ]);
        expect(isStatusMutation(issue.calls[6] ?? [])).toBe(true);
        expect(issue.calls[6]?.[3]).not.toContain('live_status_todo');
        expect(issue.calls[6]).toContain('statusId=live_status_todo');
        expect(isStatusRead(issue.calls[7] ?? [])).toBe(true);
        expect(logs).toEqual(['issue #7: released claim comment 5000; native status Todo']);
        expect(issue.status()).toEqual(statusNamed('Todo'));
        expect(issue.timeline().map((entry) => [entry.id, entry.body])).toEqual([
            [10, 'Original note.'],
            [5000, releasedClaimBody({ token: TOKEN_A, version: 'v2' })],
            [4000, releasedClaimBody({ token: TOKEN_B, version: 'v2' })],
        ]);
        expect(issue.calls.some((call) => call[0] === 'issue' || call[0] === 'project')).toBe(false);
        expect(issue.calls.some((call) => call[1] === '-X' && call[2] === 'DELETE')).toBe(false);
    });

    it('releases a legacy v1 claim comment with a v1 claim line plus its matching release line', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v1')],
        });

        releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);

        expect(callsWith(issue.calls, isPatch)[0]?.[5]).toBe(
            `body=${releasedClaimBody({ token: TOKEN_A, version: 'v1' })}`
        );
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('skips the status write when the issue is already Todo but still releases the comment', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Todo'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });

        releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);

        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('allows release from a null or inconsistent recognized status and sets Todo', () => {
        for (const status of [null, statusNamed('Backlog'), statusNamed('In review')]) {
            const issue = fakeReleaseIssue({
                status,
                timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            });

            releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);

            expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
            expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(1);
            expect(issue.status()).toEqual(statusNamed('Todo'));
        }
    });

    it('refuses a closed issue without editing anything', () => {
        const issue = fakeReleaseIssue({
            state: 'CLOSED',
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'issue #7 is closed; release does not edit a closed issue'
        );
        expect(issue.calls).toHaveLength(1);
        expect(isStatusRead(issue.calls[0] ?? [])).toBe(true);
        expect(issue.timeline()).toEqual([claimEntry(5000, TOKEN_A, 'v2')]);
    });

    it('refuses an unrecognized native status instead of treating it as unset', () => {
        const issue = fakeReleaseIssue({
            status: { id: 'draft_id', name: 'Draft', category: { key: 'draft', state: 'OPEN' } },
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'issue #7 native status "Draft" is not a recognized workflow status; refusing to release'
        );
        expect(issue.calls).toHaveLength(1);
        expect(isStatusRead(issue.calls[0] ?? [])).toBe(true);
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.timeline()).toEqual([claimEntry(5000, TOKEN_A, 'v2')]);
    });

    it('refuses when there is no active claim comment for the token', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [noteEntry(10)],
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            `issue #7 has no active claim comment for ${TOKEN_A}; nothing was changed`
        );
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('In progress'));
    });

    it('refuses when the single active claim carries a different token', () => {
        const issue = fakeReleaseIssue({ timeline: [claimEntry(5000, TOKEN_B, 'v2')] });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            /issue #7 has an active claim comment for a different token; nothing was changed; use its token with --claim/
        );
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
    });

    it('refuses when more than one claim comment is active, even if one matches the token', () => {
        const issue = fakeReleaseIssue({
            timeline: [claimEntry(5000, TOKEN_A, 'v2'), claimEntry(5001, TOKEN_B, 'v2')],
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'issue #7 has 2 active claim comments; refusing to release until exactly one remains'
        );
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.timeline()).toHaveLength(2);
    });

    it('refuses to release a closed-epoch legacy claim that the label boundary or lifecycle reset', () => {
        const resetTimeline: TimelineEntry[] = [
            claimEntry(5000, TOKEN_A, 'v1'),
            { event: 'unlabeled', label: { name: 'status:active' } },
        ];
        const issue = fakeReleaseIssue({ timeline: resetTimeline });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            /has no active claim comment/
        );
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
    });

    it('refuses when the first write fails, leaving native status untouched', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            failPatch: () => 'HTTP 503',
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow('HTTP 503');
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('In progress'));
        expect(issue.timeline()[0]?.body).toBe(claimCommentBody(TOKEN_A, 'v2'));
    });

    it('does not set Todo when the post-edit timeline never shows the exact comment as released', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In review'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            ignorePatch: true,
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'claim comment 5000 was not observed as released after its edit; native status was not changed'
        );
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('In review'));
    });

    it('does not set Todo when another claim comment is still active after the release edit', () => {
        const appended = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });
        const originalGh = appended.gh;
        const withAppend: Gh = (args) => {
            const result = originalGh(args);
            if (isPatch(args)) {
                appended.timeline().push(claimEntry(6000, TOKEN_B, 'v2'));
            }
            return result;
        };

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, withAppend, () => undefined)).toThrow(
            'active claim comments remained after releasing comment 5000; native status was not changed'
        );
        expect(callsWith(appended.calls, isStatusMutation)).toEqual([]);
        expect(appended.status()).toEqual(statusNamed('In progress'));
    });

    it('keeps the released comment and names the replay command when the status write fails', () => {
        let fail = true;
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            failStatusMutation: () => (fail ? 'HTTP 502' : undefined),
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            `issue #7 claim comment 5000 is released, but native status "Todo" was not confirmed (HTTP 502); ` +
                `rerun pnpm issue:release 7 --claim ${TOKEN_A}`
        );
        expect(issue.timeline()[0]?.body).toBe(releasedClaimBody({ token: TOKEN_A, version: 'v2' }));
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);

        fail = false;
        releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);

        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(2);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('names manual repair instead of a rerun when a Backlog claim is released and the Todo write fails', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Backlog'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            failStatusMutation: () => 'HTTP 502',
        });
        let error: unknown;
        try {
            releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);
        } catch (error_) {
            error = error_;
        }
        const message = error instanceof Error ? error.message : String(error);

        expect(message).toBe(
            'issue #7 claim comment 5000 is released while native status remains Backlog; ' +
                'the Todo write was not confirmed (HTTP 502); a released-claim Backlog state ' +
                'is treated like a handback outcome and rerun refuses; repair the native status with ' +
                'operator or migration action'
        );
        expect(message).not.toContain('pnpm issue:release');
        expect(issue.timeline()[0]?.body).toBe(releasedClaimBody({ token: TOKEN_A, version: 'v2' }));
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(1);
        expect(issue.status()).toEqual(statusNamed('Backlog'));

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'issue #7 claim comment is already released and native status is Backlog; ' +
                'that is a handback outcome and release does not move it'
        );
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(1);
    });

    it('directs manual repair when a released claim reads back Backlog instead of Todo', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            readResponse: (read, response) =>
                read === 2 ? alterIssue(response, (row) => (row.status = statusNamed('Backlog'))) : response,
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            new RegExp(
                'issue #7 claim comment 5000 is released while native status is Backlog; ' +
                    'the Todo write was not confirmed \\(native status read back as "Backlog"; expected "Todo"\\); ' +
                    'a released-claim Backlog state is treated like a handback outcome and rerun refuses; ' +
                    'repair the native status with operator or migration action'
            )
        );
        expect(issue.timeline()[0]?.body).toBe(releasedClaimBody({ token: TOKEN_A, version: 'v2' }));
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
    });

    it('directs manual repair when a Backlog claim reads back Backlog after a valid Todo mutation', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Backlog'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            readResponse: (read, response) =>
                read === 2 ? alterIssue(response, (row) => (row.status = statusNamed('Backlog'))) : response,
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            new RegExp(
                'issue #7 claim comment 5000 is released while native status is Backlog; ' +
                    'the Todo write was not confirmed \\(native status read back as "Backlog"; expected "Todo"\\); ' +
                    'a released-claim Backlog state is treated like a handback outcome and rerun refuses; ' +
                    'repair the native status with operator or migration action'
            )
        );
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
    });

    it('names a rerun when a Backlog claim writes Todo but its readback throws', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Backlog'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });
        const baseGh = issue.gh;
        let statusReads = 0;
        const readbackFails: Gh = (args) => {
            if (isStatusRead(args)) {
                statusReads += 1;
                if (statusReads === 2) {
                    throw new Error('HTTP 502 reading the status back');
                }
            }
            return baseGh(args);
        };
        let error: unknown;
        try {
            releaseTrackerIssue(ISSUE, TOKEN_A, readbackFails, () => undefined);
        } catch (error_) {
            error = error_;
        }
        const message = error instanceof Error ? error.message : String(error);

        expect(message).toBe(
            'issue #7 claim comment 5000 is released, but native status "Todo" was not confirmed ' +
                `(HTTP 502 reading the status back); rerun pnpm issue:release 7 --claim ${TOKEN_A}`
        );
        expect(message).not.toContain('remains Backlog');
        expect(issue.status()).toEqual(statusNamed('Todo'));
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
        expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(1);

        const logs: string[] = [];
        releaseTrackerIssue(ISSUE, TOKEN_A, readbackFails, (line) => logs.push(line));
        expect(logs).toEqual(['issue #7: released claim comment 5000; native status Todo']);
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
    });

    it('names a rerun when a Backlog claim reads back a non-Backlog non-Todo status', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Backlog'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
            readResponse: (read, response) =>
                read === 2 ? alterIssue(response, (row) => (row.status = statusNamed('In progress'))) : response,
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            new RegExp(
                'issue #7 claim comment 5000 is released, but native status "Todo" was not confirmed ' +
                    '\\(native status read back as "In progress"; expected "Todo"\\); ' +
                    `rerun pnpm issue:release 7 --claim ${TOKEN_A}`
            )
        );
        expect(callsWith(issue.calls, isPatch)).toHaveLength(1);
    });

    it('replays a released claim comment without re-editing it when the status is already Todo', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Todo'),
            timeline: [releasedEntry(5000, TOKEN_A, 'v2')],
        });
        const logs: string[] = [];

        releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, (message) => logs.push(message));

        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(logs).toEqual(['issue #7: released claim comment 5000; native status Todo']);
    });

    for (const [name, status] of [
        ['In progress', statusNamed('In progress')],
        ['In review', statusNamed('In review')],
        ['null', null],
    ] as const) {
        it(`replays a released claim comment from ${name} status without editing it again`, () => {
            const issue = fakeReleaseIssue({
                status,
                timeline: [releasedEntry(5000, TOKEN_A, 'v2')],
            });

            releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined);

            expect(callsWith(issue.calls, isPatch)).toEqual([]);
            expect(callsWith(issue.calls, isStatusMutation)).toHaveLength(1);
            expect(issue.status()).toEqual(statusNamed('Todo'));
        });
    }

    it('refuses a replay whose released claim is already Backlog (a handback outcome)', () => {
        const issue = fakeReleaseIssue({
            status: statusNamed('Backlog'),
            timeline: [releasedEntry(5000, TOKEN_A, 'v2')],
        });

        expect(() => releaseTrackerIssue(ISSUE, TOKEN_A, issue.gh, () => undefined)).toThrow(
            'issue #7 claim comment is already released and native status is Backlog; ' +
                'that is a handback outcome and release does not move it'
        );
        expect(callsWith(issue.calls, isPatch)).toEqual([]);
        expect(callsWith(issue.calls, isStatusMutation)).toEqual([]);
        expect(issue.status()).toEqual(statusNamed('Backlog'));
    });

    it('refuses an invalid claim token before reading anything', () => {
        const issue = fakeReleaseIssue();

        expect(() => releaseTrackerIssue(ISSUE, 'not-a-uuid', issue.gh, () => undefined)).toThrow(
            /invalid claim token/
        );
        expect(issue.calls).toEqual([]);
    });
});

describe('release arguments', () => {
    it('takes exactly one issue number and --claim with a UUID', () => {
        expect(parseReleaseArgs([String(ISSUE), '--claim', TOKEN_A])).toEqual({
            help: false,
            issue: ISSUE,
            claim: TOKEN_A,
        });
        expect(parseReleaseArgs(['--help'])).toEqual({ help: true });
        expect(() => parseReleaseArgs([])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs(['--help', '7'])).toThrow(/--help takes no other arguments/);
        expect(() => parseReleaseArgs(['7'])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs(['7', '--claim'])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs(['7', '--claim', 'not-a-uuid'])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs(['--claim', TOKEN_A, '7'])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs([String(ISSUE), '--claim', TOKEN_A, 'extra'])).toThrow(
            /usage: pnpm issue:release/
        );
        expect(() => parseReleaseArgs(['0', '--claim', TOKEN_A])).toThrow(/usage: pnpm issue:release/);
        expect(() => parseReleaseArgs(['abc', '--claim', TOKEN_A])).toThrow(/usage: pnpm issue:release/);
    });
});

describe('release trusted launcher binding', () => {
    const binding = {
        resolvedCwd: '/repo',
        resolvedPrimaryRoot: '/repo',
        executingFile: '/snapshot/scripts/releaseTrackerIssue.ts',
        executingSource: 'source',
        originSource: 'source' as string | undefined,
    };

    it('admits the primary root with the pinned source', () => {
        expect(() => assertTrustedReleaseLauncherBinding(binding)).not.toThrow();
        expect(() => assertTrustedReleaseLauncherBinding({ ...binding, originSource: undefined })).toThrow(
            'scripts/releaseTrackerIssue.ts has no blob on origin/main; refusing to run an unverifiable copy'
        );
    });

    it('refuses a lane worktree even with fully forged launcher env', () => {
        expect(() =>
            assertTrustedReleaseLauncherBinding({ ...binding, resolvedCwd: '/repo/.agents/worktrees/agent-1-x' })
        ).toThrow(/must be launched from the protected primary checkout/);
    });

    it('refuses an executing source that diverges from the pinned origin blob', () => {
        expect(() => assertTrustedReleaseLauncherBinding({ ...binding, executingSource: 'mutated' })).toThrow(
            /does not match origin\/main; refusing to run a mutated copy/
        );
    });
});

describe('release cli wiring', () => {
    type ClaimSession = { env: NodeJS.ProcessEnv; dispose: () => void };

    function recordingDeps(order: string[], gh: Gh) {
        const createGhSessions: ClaimSession[] = [];
        const authSession: ClaimSession = { env: {}, dispose: () => order.push('dispose') };
        const deps: ReleaseCliDeps = {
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
        const issue = fakeReleaseIssue({
            status: statusNamed('In progress'),
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });
        const { deps, createGhSessions, authSession } = recordingDeps(order, issue.gh);

        await expect(runReleaseTrackerIssueCli([String(ISSUE), '--claim', TOKEN_A], deps)).resolves.toBe(0);

        expect(order).toEqual([
            'bind',
            'authenticate',
            'lease acquired',
            ...Array.from({ length: 8 }, () => 'gh'),
            'lease released',
            'dispose',
        ]);
        expect(createGhSessions).toHaveLength(1);
        expect(createGhSessions[0]).toBe(authSession);
        expect(issue.status()).toEqual(statusNamed('Todo'));
    });

    it('disposes the session even when the release refuses after authentication', async () => {
        const order: string[] = [];
        const issue = fakeReleaseIssue({
            state: 'CLOSED',
            timeline: [claimEntry(5000, TOKEN_A, 'v2')],
        });
        const { deps } = recordingDeps(order, issue.gh);

        await expect(runReleaseTrackerIssueCli([String(ISSUE), '--claim', TOKEN_A], deps)).rejects.toThrow(
            /is closed; release does not edit a closed issue/
        );

        expect(order).toEqual(['bind', 'authenticate', 'lease acquired', 'gh', 'lease released', 'dispose']);
    });

    it('refuses before binding or authentication when the arguments are not exact', async () => {
        const order: string[] = [];
        const { deps } = recordingDeps(order, () => {
            throw new Error('gh must not be called');
        });

        await expect(runReleaseTrackerIssueCli(['7'], deps)).rejects.toThrow(/usage: pnpm issue:release/);
        expect(order).toEqual([]);
    });

    it('answers --help without the launcher environment', async () => {
        const order: string[] = [];
        const { deps } = recordingDeps(order, () => {
            throw new Error('gh must not be called');
        });

        await expect(runReleaseTrackerIssueCli(['--help'], deps)).resolves.toBe(0);
        expect(order).toEqual([]);
    });
});
