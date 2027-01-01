import { expect, it, vi } from 'vitest';

import { assertNoHandbackSuccessor } from '../handbackTrackerAdmission.ts';
import { runHandbackTrackerIssueCli } from '../handbackTrackerIssue.ts';

import type { Gh } from '../claimTrackerIssue.ts';
import type { IssueNativeState } from '../issueStatus.ts';
import type { HandbackPort, HandbackProof, HandbackRequest, HandbackState } from '../trackerIssueHandback.ts';

const args = ['42', '--pr', '43', '--claim', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '--status', 'ready'];
const closedIssue: IssueNativeState = {
    issueId: 'I_issue_42',
    state: 'CLOSED',
    status: { kind: 'unset' },
    labels: [],
    workflowStatusIds: { Backlog: 'b', Todo: 't', 'In progress': 'p', 'In review': 'r' },
};

it('binds and authenticates before entering the lease and refuses a closed issue without writes', async () => {
    const sequence: string[] = [];
    const write = vi.fn();
    const port: HandbackPort = {
        withLease: (run) => {
            sequence.push('lease');
            run();
        },
        readState: () => ({ open: false, native: closedIssue, claims: [] }),
        verifyDelivery: () => {
            throw new Error('unexpected proof');
        },
        assertNoSuccessor: () => {},
        readIntent: () => null,
        writeIntent: write,
        readCompletion: () => null,
        writeCompletion: write,
        plainLabelExists: () => true,
        releaseClaim: write,
        setNativeStatus: write,
        addPlainLabel: write,
        log: () => {},
    };
    await expect(
        runHandbackTrackerIssueCli(args, {
            bind: () => {
                sequence.push('bind');
            },
            authenticate: () => {
                sequence.push('auth');
                return {
                    env: {},
                    dispose: () => {
                        sequence.push('dispose');
                    },
                };
            },
            port: (request) => {
                sequence.push('port');
                expect(request.issue).toBe(42);
                return port;
            },
        })
    ).rejects.toThrow(/closed/);
    expect(sequence).toEqual(['bind', 'auth', 'port', 'lease', 'dispose']);
    expect(write).not.toHaveBeenCalled();
});
it('refuses a failed binding before authentication', async () => {
    const authenticate = vi.fn();
    await expect(
        runHandbackTrackerIssueCli(args, {
            bind: () => {
                throw new Error('untrusted');
            },
            authenticate,
            port: () => {
                throw new Error('unexpected');
            },
        })
    ).rejects.toThrow('untrusted');
    expect(authenticate).not.toHaveBeenCalled();
});

it('refuses a delivered worktree through the normal CLI without tracker mutations', async () => {
    const request: HandbackRequest = {
        issue: 42,
        pullRequest: 43,
        claim: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        disposition: 'ready',
    };
    const head = 'a'.repeat(40);
    const branch = 'fix/42/finished';
    const proof: HandbackProof = { receiptId: 'receipt-43', head, branch };
    const claim = {
        commentId: 7,
        token: request.claim,
        version: 'v2' as const,
        released: false,
        createdAt: '2026-01-01T00:00:00Z',
    };
    const state: HandbackState = {
        open: true,
        native: {
            issueId: 'I_issue_42',
            state: 'OPEN',
            status: { kind: 'workflow', name: 'In progress', id: 'p' },
            labels: [],
            workflowStatusIds: { Backlog: 'b', Todo: 't', 'In progress': 'p', 'In review': 'r' },
        },
        claims: [claim],
    };
    const worktree = `worktree /lane\0HEAD ${head}\0branch refs/heads/${branch}\0\0`;
    const refInventory = `refs/heads/${branch}\t${head}\n`;
    const queryValue = (args: string[]) => args.find((arg) => arg.startsWith('query=')) ?? '';
    const gh: Gh = (args) => {
        const query = queryValue(args);
        if (args.includes('graphql') && query.includes('originHeads:ref')) {
            const prefixes = Array.from(query.matchAll(/(r\d+):refs/g), (match) => match[1]);
            return JSON.stringify({
                data: {
                    repository: {
                        originHeads: { name: branch, prefix: 'refs/heads/', target: { oid: head } },
                        ...Object.fromEntries(prefixes.map((prefix) => [prefix, { totalCount: 0, nodes: [] }])),
                    },
                },
            });
        }
        if (args.includes('graphql')) {
            throw new Error(`unexpected GraphQL fixture query: ${query}`);
        }
        throw new Error(`unexpected GitHub fixture call: ${args.join(' ')}`);
    };
    const writeIntent = vi.fn();
    const writeCompletion = vi.fn();
    const releaseClaim = vi.fn();
    const setNativeStatus = vi.fn();
    const addPlainLabel = vi.fn();
    const port: HandbackPort = {
        withLease: (run) => run(),
        readState: () => state,
        verifyDelivery: () => proof,
        assertNoSuccessor: (candidate) =>
            assertNoHandbackSuccessor(
                request,
                candidate,
                gh,
                () => worktree,
                () => refInventory
            ),
        readIntent: () => null,
        writeIntent,
        readCompletion: () => null,
        writeCompletion,
        plainLabelExists: () => true,
        releaseClaim,
        setNativeStatus,
        addPlainLabel,
        log: () => {},
    };

    await expect(
        runHandbackTrackerIssueCli(args, {
            bind: () => {},
            authenticate: () => ({ env: {}, dispose: () => {} }),
            port: () => port,
        })
    ).rejects.toThrow(/pnpm lane:cleanup --status from the protected primary checkout/);
    expect(writeIntent).not.toHaveBeenCalled();
    expect(writeCompletion).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(setNativeStatus).not.toHaveBeenCalled();
    expect(addPlainLabel).not.toHaveBeenCalled();
});
