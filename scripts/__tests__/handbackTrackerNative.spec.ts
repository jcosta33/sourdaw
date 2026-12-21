import { describe, expect, it } from 'vitest';

import { claimCommentBody, releasedClaimBody, type Gh, type TimelineEntry } from '../claimTrackerIssue.ts';
import { ORCHESTRATOR_USER_NODE_ID } from '../githubAppIdentity.ts';
import { parseHandbackArgs } from '../handbackTrackerIssue.ts';
import { readHandbackState } from '../handbackTrackerState.ts';
import { issueStatusQueryArgs } from '../issueStatus.ts';

const claim = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherClaim = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const request = { issue: 42, pullRequest: 43, claim, disposition: 'ready' } as const;

type StatusRow = { id: string; name: string; category: { key: string; state: string } };
const LIVE_STATUSES: StatusRow[] = [
    { id: 'live_status_backlog', name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } },
    { id: 'live_status_todo', name: 'Todo', category: { key: 'planned', state: 'OPEN' } },
    { id: 'live_status_in_progress', name: 'In progress', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_in_review', name: 'In review', category: { key: 'started', state: 'OPEN' } },
    { id: 'live_status_done', name: 'Done', category: { key: 'completed', state: 'CLOSED' } },
];
function statusNamed(name: string): StatusRow | null {
    return LIVE_STATUSES.find((status) => status.name === name) ?? null;
}

function nativeResponse(options: { state?: string; status?: StatusRow | null; labels?: string[] } = {}): string {
    const labels = options.labels ?? ['bug'];
    return JSON.stringify({
        data: {
            repository: {
                planningStatuses: { totalCount: LIVE_STATUSES.length, nodes: LIVE_STATUSES },
                issue: {
                    id: 'I_native_issue_42',
                    state: options.state ?? 'OPEN',
                    status: options.status === undefined ? statusNamed('In progress') : options.status,
                    labels: { totalCount: labels.length, nodes: labels.map((name) => ({ name })) },
                },
            },
        },
    });
}

function claimEntry(id: number, token: string, version: 'v1' | 'v2' = 'v2', body?: string): TimelineEntry {
    return {
        event: 'commented',
        id,
        body: body ?? claimCommentBody(token, version),
        user: { node_id: ORCHESTRATOR_USER_NODE_ID },
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
    };
}

function releasedEntry(id: number, token: string, version: 'v1' | 'v2' = 'v2'): TimelineEntry {
    return {
        ...claimEntry(id, token, version),
        body: releasedClaimBody({ token, version }),
        updated_at: '2026-01-01T01:00:00Z',
    };
}

function lifecycle(id: number, event: string, label?: string): TimelineEntry {
    const entry: TimelineEntry = { id, event, actor: { node_id: ORCHESTRATOR_USER_NODE_ID } };
    if (label !== undefined) {
        entry.label = { name: label };
    }
    return entry;
}

function ghFor(entries: TimelineEntry[], native: string = nativeResponse()) {
    const calls: string[][] = [];
    const gh: Gh = (args) => {
        calls.push(args);
        if (args[0] === 'api' && args[1] === 'graphql') {
            return native;
        }
        if (args[0] === 'api' && args[1] === '--paginate') {
            return JSON.stringify([entries]);
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
    return { gh, calls };
}

describe('native handback reader', () => {
    it('reads the adapter native state and current-epoch operator claim comments', () => {
        const entries: TimelineEntry[] = [
            claimEntry(10, otherClaim),
            { ...claimEntry(11, otherClaim), body: 'not a claim comment' },
            { ...claimEntry(12, otherClaim), user: { node_id: 'someone-else' } },
            claimEntry(20, claim),
        ];
        const { gh, calls } = ghFor(entries);

        const state = readHandbackState(request, gh);

        expect(state).toEqual({
            open: true,
            native: {
                issueId: 'I_native_issue_42',
                state: 'OPEN',
                status: { kind: 'workflow', name: 'In progress', id: 'live_status_in_progress' },
                labels: ['bug'],
                workflowStatusIds: {
                    Backlog: 'live_status_backlog',
                    Todo: 'live_status_todo',
                    'In progress': 'live_status_in_progress',
                    'In review': 'live_status_in_review',
                },
            },
            claims: [
                {
                    commentId: 10,
                    token: otherClaim,
                    version: 'v2',
                    released: false,
                    createdAt: '2026-01-01T00:00:00Z',
                },
                {
                    commentId: 20,
                    token: claim,
                    version: 'v2',
                    released: false,
                    createdAt: '2026-01-01T00:00:00Z',
                },
            ],
        });
        expect(calls[0]).toEqual(issueStatusQueryArgs(42));
        expect(calls).toHaveLength(3);
        expect(calls.flat().join(' ')).not.toMatch(/projectItems|fieldValueByName|project\b/);
    });

    it('keeps a released claim visible in the current epoch with its released flag', () => {
        const { gh } = ghFor([releasedEntry(20, claim)]);

        const state = readHandbackState(request, gh);

        expect(state.claims).toEqual([
            {
                commentId: 20,
                token: claim,
                version: 'v2',
                released: true,
                createdAt: '2026-01-01T00:00:00Z',
            },
        ]);
    });

    it('returns the v2 claim after a legacy status:active label removal while dropping a v1 claim', () => {
        const v2 = readHandbackState(
            request,
            ghFor([claimEntry(10, otherClaim, 'v2'), lifecycle(5, 'unlabeled', 'status:active')]).gh
        );
        expect(v2.claims.map((entry) => entry.commentId)).toEqual([10]);

        const v1 = readHandbackState(
            request,
            ghFor([claimEntry(10, otherClaim, 'v1'), lifecycle(5, 'unlabeled', 'status:active')]).gh
        );
        expect(v1.claims).toEqual([]);
    });

    it('drops every claim before the latest close or reopen', () => {
        const state = readHandbackState(
            request,
            ghFor([claimEntry(10, otherClaim), lifecycle(5, 'closed'), lifecycle(6, 'reopened'), claimEntry(20, claim)])
                .gh
        );

        expect(state.claims.map((entry) => entry.commentId)).toEqual([20]);
    });

    it('refuses duplicate claim comment ids', () => {
        const entry = claimEntry(10, claim);
        expect(() => readHandbackState(request, ghFor([entry, entry]).gh)).toThrow(/duplicate/);
    });

    it('refuses duplicate lifecycle event ids and invalid event ids', () => {
        const closed = lifecycle(5, 'closed');
        expect(() => readHandbackState(request, ghFor([closed, closed]).gh)).toThrow(/duplicate/);
        expect(() => readHandbackState(request, ghFor([lifecycle(0, 'closed')]).gh)).toThrow(/invalid event ID/);
        expect(() => readHandbackState(request, ghFor([claimEntry(0, claim)]).gh)).toThrow(/invalid event ID/);
    });

    it('refuses malformed lifecycle labels and actors', () => {
        expect(() =>
            readHandbackState(request, ghFor([{ id: 5, event: 'labeled', label: null, actor: null }]).gh)
        ).toThrow(/malformed data/);
        expect(() => readHandbackState(request, ghFor([{ id: 5, event: 'closed', actor: null }]).gh)).toThrow(
            /malformed data/
        );
    });

    it('refuses an edited active claim or an invalid claim time', () => {
        expect(() =>
            readHandbackState(request, ghFor([{ ...claimEntry(10, claim), updated_at: '2026-01-02T00:00:00Z' }]).gh)
        ).toThrow(/edited/);
        expect(() =>
            readHandbackState(request, ghFor([{ ...claimEntry(10, claim), created_at: 'not-a-date' }]).gh)
        ).toThrow(/edited or has invalid time/);
    });

    it('treats an edited or forged malformed claim body as no active claim', () => {
        const forged = claimEntry(10, claim, 'v2', `${claimCommentBody(claim)}\nextra text`);
        const state = readHandbackState(request, ghFor([forged]).gh);

        expect(state.claims).toEqual([]);
    });

    it('refuses an incomplete native status response', () => {
        const incomplete = JSON.stringify({
            data: {
                repository: {
                    planningStatuses: { totalCount: 1, nodes: [LIVE_STATUSES[0]] },
                    issue: { id: 'I', state: 'OPEN', status: null, labels: { totalCount: 0, nodes: [] } },
                },
            },
        });
        expect(() => readHandbackState(request, ghFor([], incomplete).gh)).toThrow(/planning statuses/);
    });

    it('parses only the full explicit CLI request', () => {
        expect(parseHandbackArgs(['42', '--pr', '43', '--claim', claim, '--status', 'ready'])).toEqual(request);
        expect(() => parseHandbackArgs(['42', '--pr', '43', '--claim', claim, '--status', 'done'])).toThrow();
    });
});
