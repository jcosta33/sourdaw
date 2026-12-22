import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity.ts';
import { supersessionCommentBody } from '../prContract.ts';
import {
    mergedTimestamp,
    proveSupersession,
    readPullRequestComments,
    readPullRequestReopenedAt,
    readReplacementPullRequest,
    restPullRequestState,
    type IssueComment,
    type ReplacementPullRequest,
    type SupersessionReader,
} from '../supersessionReceipt.ts';

function receipt(replacement = 99, overrides: Partial<IssueComment> = {}): IssueComment {
    return {
        body: supersessionCommentBody(replacement),
        authorNodeId: AUTHOR_BOT_NODE_ID,
        authorLogin: 'author[bot]',
        authorType: 'Bot',
        createdAt: '2026-08-15T00:00:00Z',
        ...overrides,
    };
}

function reader(input: {
    comments?: IssueComment[];
    reopenedAt?: string[];
    replacement?: Partial<ReplacementPullRequest>;
}): SupersessionReader {
    return {
        comments: () => input.comments ?? [receipt()],
        reopenedAt: () => input.reopenedAt ?? [],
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
    it('proves a pull request carrying one author-bot receipt whose replacement merged into main', () => {
        expect(proveSupersession(42, reader({}))).toEqual({ number: 99, mergedAt: '2026-08-16T00:00:00Z' });
    });

    it('refuses a pull request with no comments at all', () => {
        expect(proveSupersession(42, reader({ comments: [] }))).toBe('PR #42 is closed without a supersession receipt');
    });

    it.each([
        ['a user account', { authorType: 'User' }],
        ['a bot with another node id', { authorType: 'Bot', authorNodeId: REVIEWER_BOT_NODE_ID }],
        ['an account with no node id', { authorNodeId: null }],
    ])('does not count the canonical text posted by %s', (_label, overrides) => {
        expect(proveSupersession(42, reader({ comments: [receipt(99, overrides)] }))).toBe(
            'PR #42 is closed without a supersession receipt'
        );
    });

    it.each(['Superseded by #99', 'superseded by #99.', 'Superseded by #99. thanks', 'Superseded by #099.'])(
        'does not count the author-bot lookalike %j',
        (body) => {
            expect(proveSupersession(42, reader({ comments: [receipt(99, { body })] }))).toBe(
                'PR #42 is closed without a supersession receipt'
            );
        }
    );

    it('refuses two canonical author-bot receipts', () => {
        expect(proveSupersession(42, reader({ comments: [receipt(99), receipt(98)] }))).toBe(
            'PR #42 is closed without a supersession receipt'
        );
    });

    it('counts only the receipt when unrelated author-bot chatter sits beside it', () => {
        const chatter = receipt(99, { body: 'Merged cleanly.' });
        expect(proveSupersession(42, reader({ comments: [chatter, receipt(99)] }))).toEqual({
            number: 99,
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('refuses a receipt naming the pull request itself', () => {
        expect(proveSupersession(42, reader({ comments: [receipt(42)] }))).toBe(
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
        expect(proveSupersession(42, reader({ replacement }))).toBe(
            'PR #42 was superseded by #99, which is not merged'
        );
    });

    it('refuses a replacement whose number does not match the receipt', () => {
        expect(proveSupersession(42, reader({ replacement: { number: 100 } }))).toBe(
            'PR #42 was superseded by #99, which is not merged'
        );
    });

    it('refuses a replacement merged into a base other than main', () => {
        expect(proveSupersession(42, reader({ replacement: { baseRefName: 'fix/parent' } }))).toBe(
            'PR #99 is not proven merged into main'
        );
    });

    it('refuses a pull request reopened at or after its receipt', () => {
        expect(proveSupersession(42, reader({ reopenedAt: ['2026-08-15T00:00:00Z'] }))).toBe(
            'PR #42 was reopened after its supersession receipt'
        );
    });

    it('accepts a pull request reopened only before its receipt', () => {
        expect(proveSupersession(42, reader({ reopenedAt: ['2026-08-14T23:59:59Z'] }))).toEqual({
            number: 99,
            mergedAt: '2026-08-16T00:00:00Z',
        });
    });

    it('refuses an unreadable reopen timestamp', () => {
        expect(proveSupersession(42, reader({ reopenedAt: [''] }))).toBe(
            'PR #42 reopen history has an unreadable timestamp'
        );
    });

    it('refuses a receipt with no readable timestamp', () => {
        expect(proveSupersession(42, reader({ comments: [receipt(99, { createdAt: null })] }))).toBe(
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
        expect(() => proveSupersession(42, failing)).toThrow('API unavailable');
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

    it('keeps only reopen events and marks an unreadable time as empty', () => {
        const events = readPullRequestReopenedAt(
            () =>
                JSON.stringify([
                    [
                        { event: 'closed', created_at: '2026-08-15T00:00:00Z' },
                        { event: 'reopened', created_at: '2026-08-16T00:00:00Z' },
                        { event: 'reopened' },
                    ],
                ]),
            'jcosta33/sourdaw',
            42
        );
        expect(events).toEqual(['2026-08-16T00:00:00Z', '']);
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
