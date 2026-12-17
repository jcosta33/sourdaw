import { expect, it, vi } from 'vitest';

import { runHandbackTrackerIssueCli } from '../handbackTrackerIssue.ts';

import type { HandbackPort } from '../trackerIssueHandback.ts';

const args = ['42', '--pr', '43', '--claim', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '--status', 'ready'];
it('binds and authenticates before entering the lease and refuses a closed issue without writes', async () => {
    const sequence: string[] = [];
    const write = vi.fn();
    const port: HandbackPort = {
        writerActor: 'operator',
        withLease: (run) => {
            sequence.push('lease');
            run();
        },
        readState: () => ({ open: false, statusLabels: [], events: [], boards: [] }),
        verifyDelivery: () => {
            throw new Error('unexpected proof');
        },
        assertNoSuccessor: () => {},
        readIntent: () => null,
        writeIntent: write,
        swapStatusLabels: write,
        moveBoardStatus: write,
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
                expect(request.issue).toBe(42);
                return port;
            },
        })
    ).rejects.toThrow(/closed/);
    expect(sequence).toEqual(['bind', 'auth', 'lease', 'dispose']);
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
