import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity.ts';
import { supersessionCommentBody } from '../prContract.ts';
import {
    mergedTimestamp,
    proveSupersession,
    readPullRequestComments,
    readPullRequestStateEvents,
    readReplacementPullRequest,
    restPullRequestState,
    type IssueComment,
    type PullRequestStateEvent,
    type ReplacementPullRequest,
    type SupersessionReader,
} from '../supersessionReceipt.ts';

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);

function receipt(replacement = 99, overrides: Partial<IssueComment> = {}, head?: string): IssueComment {
    return {
        body: supersessionCommentBody(replacement, head),
        authorNodeId: AUTHOR_BOT_NODE_ID,
        authorLogin: 'author[bot]',
        authorType: 'Bot',
        createdAt: '2026-08-15T00:00:00Z',
        ...overrides,
    };
}

function stateEvent(
    event: 'closed' | 'reopened',
    overrides: Partial<PullRequestStateEvent> = {}
): PullRequestStateEvent {
    return {
        event,
        createdAt: '2026-08-15T00:00:00Z',
        actorNodeId: AUTHOR_BOT_NODE_ID,
        actorLogin: 'author[bot]',
        actorType: 'Bot',
        ...overrides,
    };
}

function reader(input: {
    comments?: IssueComment[];
    stateEvents?: PullRequestStateEvent[];
    replacement?: Partial<ReplacementPullRequest>;
}): SupersessionReader {
    return {
        comments: () => input.comments ?? [receipt(99, {}, HEAD)],
        stateEvents: () => input.stateEvents ?? [stateEvent('closed')],
        replacement: (number) => ({
            number,
            state: 'MERGED',
            baseRefName: 'main',
            mergedAt: '2026-08-16T00:00:00Z',
            ...input.replacement,
        }),
    };
}

describe('proveSupersession', () => {
    it('proves a pull request carrying one head-bound author-bot receipt closed by the author App', () => {
        expect(proveSupersession(42, HEAD, reader({}))).toEqual({ number: 99, mergedAt: '2026-08-16T00:00:00Z' });
    });

    it('still accepts a historical unbound receipt closed by the author App with no later reopen', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99)] }))).toEqual({
            number: 99,
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('refuses a head-bound receipt bound to a different head', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99, {}, OTHER_HEAD)] }))).toBe(
            `PR #42 supersession receipt is bound to head ${OTHER_HEAD}, not ${HEAD}`
        );
    });

    it('refuses a pull request with no comments at all', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [] }))).toBe(
            'PR #42 is closed without a supersession receipt'
        );
    });

    it.each([
        ['a user account', { authorType: 'User' }],
        ['a bot with another node id', { authorType: 'Bot', authorNodeId: REVIEWER_BOT_NODE_ID }],
        ['an account with no node id', { authorNodeId: null }],
    ])('does not count the canonical text posted by %s', (_label, overrides) => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99, overrides)] }))).toBe(
            'PR #42 is closed without a supersession receipt'
        );
    });

    it.each(['Superseded by #99', 'superseded by #99.', 'Superseded by #99. thanks', 'Superseded by #099.'])(
        'does not count the author-bot lookalike %j',
        (body) => {
            expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99, { body })] }))).toBe(
                'PR #42 is closed without a supersession receipt'
            );
        }
    );

    it('refuses two canonical author-bot receipts', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99), receipt(98)] }))).toBe(
            'PR #42 is closed without a supersession receipt'
        );
    });

    it('counts only the receipt when unrelated author-bot chatter sits beside it', () => {
        const chatter = receipt(99, { body: 'Merged cleanly.' });
        expect(proveSupersession(42, HEAD, reader({ comments: [chatter, receipt(99, {}, HEAD)] }))).toEqual({
            number: 99,
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('refuses a receipt naming the pull request itself', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(42, {}, HEAD)] }))).toBe(
            'PR #42 names itself as its replacement'
        );
    });

    it.each([
        ['open', { state: 'OPEN', mergedAt: null }],
        ['closed unmerged', { state: 'CLOSED', mergedAt: null }],
        ['merged without a readable timestamp', { state: 'MERGED', mergedAt: null }],
        ['open yet carrying a merge time', { state: 'OPEN', mergedAt: '2026-08-16T00:00:00Z' }],
        ['closed yet carrying a merge time', { state: 'CLOSED', mergedAt: '2026-08-16T00:00:00Z' }],
    ])('refuses a replacement that is %s', (_label, replacement) => {
        expect(proveSupersession(42, HEAD, reader({ replacement }))).toBe(
            'PR #42 was superseded by #99, which is not merged'
        );
    });

    it('refuses a replacement whose number does not match the receipt', () => {
        expect(proveSupersession(42, HEAD, reader({ replacement: { number: 100 } }))).toBe(
            'PR #42 was superseded by #99, which is not merged'
        );
    });

    it('refuses a replacement merged into a base other than main', () => {
        expect(proveSupersession(42, HEAD, reader({ replacement: { baseRefName: 'fix/parent' } }))).toBe(
            'PR #99 is not proven merged into main'
        );
    });

    it('refuses a pull request reopened at or after its receipt', () => {
        expect(
            proveSupersession(42, HEAD, reader({ stateEvents: [stateEvent('reopened'), stateEvent('closed')] }))
        ).toBe('PR #42 was reopened after its supersession receipt');
    });

    it('accepts a pull request reopened only before its receipt and closed by the author App at the receipt', () => {
        expect(
            proveSupersession(
                42,
                HEAD,
                reader({
                    stateEvents: [
                        stateEvent('reopened', { createdAt: '2026-08-14T23:59:59Z' }),
                        stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' }),
                    ],
                })
            )
        ).toEqual({
            number: 99,
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('refuses an unreadable reopen timestamp', () => {
        expect(
            proveSupersession(
                42,
                HEAD,
                reader({ stateEvents: [stateEvent('reopened', { createdAt: '' }), stateEvent('closed')] })
            )
        ).toBe('PR #42 reopen history has an unreadable timestamp');
    });

    it.each([
        ['no close event at all', [], 'PR #42 was not closed after its supersession receipt'],
        [
            'a close only before the receipt',
            [stateEvent('closed', { createdAt: '2026-08-14T23:59:59Z' })],
            'PR #42 was not closed after its supersession receipt',
        ],
        [
            'an unreadable close timestamp',
            [stateEvent('closed', { createdAt: null })],
            'PR #42 close history has an unreadable timestamp',
        ],
        [
            'a close by a human user',
            [stateEvent('closed', { actorType: 'User', actorNodeId: 'U_human', actorLogin: 'human' })],
            'PR #42 was not closed by the author App after its supersession receipt',
        ],
        [
            'a close with the author node id but non-Bot actor type',
            [stateEvent('closed', { actorType: 'User', actorNodeId: AUTHOR_BOT_NODE_ID })],
            'PR #42 was not closed by the author App after its supersession receipt',
        ],
        [
            'a close by a foreign bot',
            [stateEvent('closed', { actorType: 'Bot', actorNodeId: REVIEWER_BOT_NODE_ID, actorLogin: 'other[bot]' })],
            'PR #42 was not closed by the author App after its supersession receipt',
        ],
        [
            'duplicate close events at or after the receipt',
            [
                stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' }),
                stateEvent('closed', { createdAt: '2026-08-15T00:00:01Z' }),
            ],
            'PR #42 was not closed by the author App after its supersession receipt',
        ],
    ])('refuses %s', (_label, stateEvents, expected) => {
        expect(proveSupersession(42, HEAD, reader({ stateEvents }))).toBe(expected);
    });

    it('refuses a receipt with no readable timestamp', () => {
        expect(proveSupersession(42, HEAD, reader({ comments: [receipt(99, { createdAt: null }, HEAD)] }))).toBe(
            'PR #42 supersession receipt has no readable timestamp'
        );
    });

    it('lets a reader failure propagate instead of reading it as proof or as a refusal', () => {
        const failing: SupersessionReader = {
            ...reader({}),
            comments: () => {
                throw new Error('API unavailable');
            },
        };
        expect(() => proveSupersession(42, HEAD, failing)).toThrow('API unavailable');
    });
});

describe('mergedTimestamp and restPullRequestState', () => {
    it('rejects a nonexistent calendar day', () => {
        expect(mergedTimestamp('2026-02-30T00:00:00Z')).toBeNull();
    });

    it('reads a closed REST pull request with a merge time as merged', () => {
        expect(restPullRequestState('closed', '2026-08-16T00:00:00Z')).toBe('MERGED');
    });

    it('does not trust a merged REST state without a readable merge time', () => {
        expect(restPullRequestState('merged', null)).toBe('UNKNOWN');
    });
});

describe('REST readers', () => {
    it('reads every comment page with its author identity and time', () => {
        const calls: string[][] = [];
        const comments = readPullRequestComments(
            (args) => {
                calls.push(args);
                return JSON.stringify([
                    [
                        {
                            body: 'a',
                            created_at: '2026-08-15T00:00:00Z',
                            user: { node_id: 'n', login: 'l', type: 'Bot' },
                        },
                    ],
                    [{ body: 'b', user: null }],
                ]);
            },
            'jcosta33/sourdaw',
            42
        );
        expect(calls[0]).toContain('repos/jcosta33/sourdaw/issues/42/comments?per_page=100');
        expect(comments).toEqual([
            {
                body: 'a',
                authorNodeId: 'n',
                authorLogin: 'l',
                authorType: 'Bot',
                createdAt: '2026-08-15T00:00:00Z',
            },
            { body: 'b', authorNodeId: null, authorLogin: null, authorType: null, createdAt: null },
        ]);
    });

    it('keeps only closed and reopen events with their actor identity and nullable timestamp', () => {
        const calls: string[][] = [];
        const events = readPullRequestStateEvents(
            (args) => {
                calls.push(args);
                return JSON.stringify([
                    [
                        {
                            event: 'closed',
                            created_at: '2026-08-15T00:00:00Z',
                            actor: { node_id: AUTHOR_BOT_NODE_ID, login: 'author[bot]', type: 'Bot' },
                        },
                        { event: 'head_ref_force_pushed', created_at: '2026-08-15T00:00:01Z' },
                        { event: 'reopened', created_at: '2026-08-16T00:00:00Z', actor: null },
                        { event: 'reopened' },
                    ],
                ]);
            },
            'jcosta33/sourdaw',
            42
        );
        expect(calls[0]).toContain('repos/jcosta33/sourdaw/issues/42/events?per_page=100');
        expect(events).toEqual([
            {
                event: 'closed',
                createdAt: '2026-08-15T00:00:00Z',
                actorNodeId: AUTHOR_BOT_NODE_ID,
                actorLogin: 'author[bot]',
                actorType: 'Bot',
            },
            {
                event: 'reopened',
                createdAt: '2026-08-16T00:00:00Z',
                actorNodeId: null,
                actorLogin: null,
                actorType: null,
            },
            {
                event: 'reopened',
                createdAt: null,
                actorNodeId: null,
                actorLogin: null,
                actorType: null,
            },
        ]);
    });

    it('reads a replacement as merged only with a merge time and keeps its base', () => {
        const pullRequest = readReplacementPullRequest(
            () =>
                JSON.stringify({
                    number: 99,
                    state: 'closed',
                    base: { ref: 'main' },
                    merged_at: '2026-08-16T00:00:00Z',
                }),
            'jcosta33/sourdaw',
            99
        );
        expect(pullRequest).toEqual({
            number: 99,
            state: 'MERGED',
            baseRefName: 'main',
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('names the query when the answer is not JSON', () => {
        expect(() => readReplacementPullRequest(() => 'nope', 'jcosta33/sourdaw', 99)).toThrow(
            'PR #99 query returned invalid JSON'
        );
    });
});
