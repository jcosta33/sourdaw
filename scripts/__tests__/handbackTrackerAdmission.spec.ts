import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { composeDeliveryReceipt } from '../deliveryReceipt.ts';
import { AUTHOR_BOT_NODE_ID } from '../githubAppIdentity.ts';
import {
    assertNoHandbackSuccessor as assertNativeSuccessor,
    verifyHandbackDelivery,
} from '../handbackTrackerAdmission.ts';

const request = { issue: 7, pullRequest: 8, claim: 'token', disposition: 'ready' } as const;
const claim = {
    commentId: 1,
    token: 'token',
    version: 'v2',
    released: false,
    createdAt: '2026-01-01T00:00:00Z',
} as const;
const head = 'a'.repeat(40);
const branch = 'fix/7/finished';
const body = '### 📌 Related issues & additional notes\nRelated #7';
const receipt = composeDeliveryReceipt({
    pullRequest: 8,
    head,
    bodySha256: createHash('sha256').update(body).digest('hex'),
});
const proof = { receiptId: '1', head, branch };
const inventory = (ref = 'main', sha = 'b'.repeat(40)) => `worktree /lane\0HEAD ${sha}\0branch refs/heads/${ref}\0\0`;
const refs = () => `refs/heads/${branch}\t${head}\n`;
function assertNoHandbackSuccessor(
    request: Parameters<typeof assertNativeSuccessor>[0],
    proof: Parameters<typeof assertNativeSuccessor>[1],
    gh: Parameters<typeof assertNativeSuccessor>[2],
    worktrees: () => string
): void {
    assertNativeSuccessor(request, proof, gh, worktrees, refs);
}
function deliveryGh(args: string[]): string {
    const endpoint = args.at(-1);
    if (endpoint === 'repos/jcosta33/sourdaw/pulls/8') {
        return JSON.stringify({
            number: 8,
            state: 'closed',
            merged: true,
            head: { repo: { full_name: 'jcosta33/sourdaw' }, ref: branch, sha: head },
            base: { repo: { full_name: 'jcosta33/sourdaw' }, ref: 'main' },
            body,
            created_at: '2026-01-01T00:01:00Z',
            merged_at: '2026-01-01T00:03:00Z',
            merged_by: { node_id: AUTHOR_BOT_NODE_ID },
        });
    }
    if (endpoint === 'repos/jcosta33/sourdaw/issues/8') {
        return JSON.stringify({ comments: 1 });
    }
    if (endpoint === 'repos/jcosta33/sourdaw/issues/8/comments?per_page=100') {
        return JSON.stringify([
            [
                {
                    id: 1,
                    body: receipt,
                    user: { node_id: AUTHOR_BOT_NODE_ID },
                    created_at: '2026-01-01T00:02:00Z',
                    updated_at: '2026-01-01T00:02:00Z',
                },
            ],
        ]);
    }
    throw new Error(`unexpected endpoint ${endpoint ?? '<missing>'}`);
}
function remoteRepository() {
    return {
        originHeads: null,
        ...Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`r${index}`, { totalCount: 0, nodes: [] }])),
    };
}
function isRemoteQuery(args: string[]): boolean {
    return args.some((arg) => arg.includes('originHeads:ref'));
}
function openGh(pulls: unknown, count: number, linkedPrs: unknown = 0, linkedBranches: unknown = 0) {
    return (args: string[]) => {
        if (isRemoteQuery(args)) {
            return JSON.stringify({ data: { repository: remoteRepository() } });
        }
        if (args.includes('graphql')) {
            return JSON.stringify({
                data: {
                    repository: {
                        pullRequests: { totalCount: count },
                        issue: {
                            closedByPullRequestsReferences: { totalCount: linkedPrs },
                            linkedBranches: { totalCount: linkedBranches },
                        },
                    },
                },
            });
        }
        return JSON.stringify(pulls);
    };
}
describe('handback admission', () => {
    it('accepts immutable native merged related receipt', () => {
        expect(verifyHandbackDelivery(request, claim, deliveryGh)).toEqual(proof);
    });
    it.each([
        inventory(branch, head),
        inventory('fix/other', head),
        inventory(branch, 'c'.repeat(40)),
        `worktree /lane\0HEAD ${head}\0detached\0\0`,
    ])('refuses a surviving delivered worktree', (worktree) => {
        let error: unknown;
        try {
            assertNoHandbackSuccessor(request, proof, openGh([[]], 0), () => worktree);
        } catch (error_) {
            error = error_;
        }
        expect(error).toBeInstanceOf(Error);
        const message = error instanceof Error ? error.message : '';
        expect(message).toContain('handback delivered worktree requires native cleanup');
        expect(message).toContain('pnpm lane:cleanup --status from the protected primary checkout');
        expect(message).toContain('preserve the lane and claim');
        expect(message).toContain('ask the lane owner to reconcile the reported blocker');
        expect(message).toContain('replay the same handback only after native cleanup succeeds');
    });
    it('accepts detached records with normal optional metadata', () => {
        const detached = `worktree /other\0HEAD ${'c'.repeat(40)}\0detached\0locked reason\0prunable reason\0\0`;
        expect(() =>
            assertNoHandbackSuccessor(request, proof, openGh([[]], 0), () => inventory() + detached)
        ).not.toThrow();
    });
    it.each([
        ['missing branch or detached marker', `worktree /other\0HEAD ${head}\0\0`],
        ['empty path', `worktree \0HEAD ${head}\0detached\0\0`],
        ['relative path', `worktree other\0HEAD ${head}\0detached\0\0`],
        ['duplicate path', `worktree /lane\0HEAD ${head}\0detached\0\0`],
        ['invalid object id', `worktree /other\0HEAD nothex\0detached\0\0`],
        ['invalid object id length', `worktree /other\0HEAD ${'a'.repeat(41)}\0detached\0\0`],
        ['mixed markers', `worktree /other\0HEAD ${head}\0detached\0branch refs/heads/fix/other\0\0`],
        ['empty branch', `worktree /other\0HEAD ${head}\0branch refs/heads/\0\0`],
        ['unknown marker', `worktree /other\0HEAD ${head}\0detached\0unexpected\0\0`],
    ])('rejects malformed worktree: %s', (_name, malformed) => {
        expect(() =>
            assertNoHandbackSuccessor(request, proof, openGh([[]], 0), () => inventory() + malformed)
        ).toThrow();
    });
    it('compares only relevant open PR fields across settled reads', () => {
        let reads = 0;
        const gh = (args: string[]) => {
            if (isRemoteQuery(args)) {
                return JSON.stringify({ data: { repository: remoteRepository() } });
            }
            if (args.includes('graphql')) {
                return JSON.stringify({
                    data: {
                        repository: {
                            pullRequests: { totalCount: 1 },
                            issue: {
                                closedByPullRequestsReferences: { totalCount: 0 },
                                linkedBranches: { totalCount: 0 },
                            },
                        },
                    },
                });
            }
            reads++;
            return JSON.stringify([[{ number: 9, head: { ref: 'fix/other' }, body: null, reactions: reads }]]);
        };
        expect(() => assertNoHandbackSuccessor(request, proof, gh, () => inventory())).not.toThrow();
    });
    it('refuses malformed bodies and duplicate open PR IDs', () => {
        const item = { number: 9, head: { ref: 'fix/other' }, body: null };
        expect(() =>
            assertNoHandbackSuccessor(request, proof, openGh([[{ ...item, body: 3 }]], 1), () => inventory())
        ).toThrow(/malformed/);
        expect(() => assertNoHandbackSuccessor(request, proof, openGh([[item, item]], 2), () => inventory())).toThrow(
            /malformed/
        );
    });
    it('refuses native successor links even when the open PR has a neutral branch and body', () => {
        const pulls = [[{ number: 9, head: { ref: 'fix/other' }, body: null }]];
        expect(() => assertNoHandbackSuccessor(request, proof, openGh(pulls, 1, 1), () => inventory())).toThrow(
            /successor links/
        );
    });
    it.each([
        [0, 1],
        [null, 0],
        [0, null],
        ['0', 0],
        [0, '0'],
    ])('refuses native link counts %s, %s', (prs, branches) => {
        expect(() =>
            assertNoHandbackSuccessor(request, proof, openGh([[]], 0, prs, branches), () => inventory())
        ).toThrow(/successor links/);
    });
    it('accepts exact remote delivered ref and permits its prefix entry', () => {
        const remote = {
            ...remoteRepository(),
            originHeads: { name: branch, prefix: 'refs/heads/', target: { oid: head } },
            r1: { totalCount: 1, nodes: [{ name: 'finished', prefix: 'refs/heads/fix/7/', target: { oid: head } }] },
        };
        const base = openGh([[]], 0);
        const gh = (args: string[]) => {
            if (isRemoteQuery(args)) {
                return JSON.stringify({ data: { repository: remote } });
            }
            return base(args);
        };
        expect(() => assertNoHandbackSuccessor(request, proof, gh, () => inventory())).not.toThrow();
    });
    it.each([
        { originHeads: { name: branch, prefix: 'refs/heads/', target: { oid: 'b'.repeat(40) } } },
        { r1: { totalCount: 1, nodes: [{ name: 'parked', prefix: 'refs/heads/fix/7/', target: { oid: head } }] } },
        { r1: { totalCount: 2, nodes: [] } },
        { r1: { totalCount: 1, nodes: [{ name: 'finished', prefix: 'wrong', target: { oid: head } }] } },
        { r1: { totalCount: null, nodes: [] } },
    ])('refuses moved, successor or malformed remote refs', (patch) => {
        const base = openGh([[]], 0);
        const gh = (args: string[]) => {
            if (isRemoteQuery(args)) {
                return JSON.stringify({ data: { repository: { ...remoteRepository(), ...patch } } });
            }
            return base(args);
        };
        expect(() => assertNoHandbackSuccessor(request, proof, gh, () => inventory())).toThrow(/remote ref/);
    });
    it('refuses a remote successor appearing on the next settled read', () => {
        const base = openGh([[]], 0);
        let reads = 0;
        const gh = (args: string[]) => {
            if (!isRemoteQuery(args)) {
                return base(args);
            }
            reads += 1;
            const repository = remoteRepository();
            if (reads > 1) {
                return JSON.stringify({
                    data: {
                        repository: {
                            ...repository,
                            r1: {
                                totalCount: 1,
                                nodes: [{ name: 'parked', prefix: 'refs/heads/fix/7/', target: { oid: head } }],
                            },
                        },
                    },
                });
            }
            return JSON.stringify({ data: { repository } });
        };
        expect(() => assertNoHandbackSuccessor(request, proof, gh, () => inventory())).toThrow(/remote ref/);
    });
    it('allows the exact delivered local ref', () => {
        expect(() => assertNativeSuccessor(request, proof, openGh([[]], 0), () => inventory(), refs)).not.toThrow();
    });
    it.each([`refs/heads/fix/7/parked\t${head}\n`, `refs/heads/${branch}\t${'b'.repeat(40)}\n`])(
        'refuses a parked or moved successor ref',
        (value) => {
            expect(() =>
                assertNativeSuccessor(
                    request,
                    proof,
                    openGh([[]], 0),
                    () => inventory(),
                    () => value
                )
            ).toThrow(/successor local ref/);
        }
    );
    it.each(['', 'refs/heads/fix/7/a\tnot-an-oid\n', `refs/heads/${branch}\t${head}`, `${refs()}${refs()}`])(
        'refuses malformed local refs',
        (value) => {
            expect(() =>
                assertNativeSuccessor(
                    request,
                    proof,
                    openGh([[]], 0),
                    () => inventory(),
                    () => value
                )
            ).toThrow(/local ref inventory malformed/);
        }
    );
    it('refuses a successor worktree', () => {
        expect(() =>
            assertNoHandbackSuccessor(request, proof, openGh([[]], 0), () => inventory('fix/7/next', 'b'.repeat(40)))
        ).toThrow(/successor worktree/);
    });
    it.each(['Related #7', 'See https://github.com/jcosta33/sourdaw/issues/7'])(
        'refuses an open PR referencing the issue: %s',
        (body) => {
            const pulls = [[{ number: 9, head: { ref: 'fix/other' }, body }]];
            expect(() => assertNoHandbackSuccessor(request, proof, openGh(pulls, 1), () => inventory())).toThrow(
                /successor PR/
            );
        }
    );
    it('refuses incomplete and malformed open PR inventories', () => {
        expect(() => assertNoHandbackSuccessor(request, proof, openGh([[]], 1), () => inventory())).toThrow(
            /incomplete/
        );
        expect(() => assertNoHandbackSuccessor(request, proof, openGh([{}], 0), () => inventory())).toThrow(
            /pagination/
        );
    });
});
