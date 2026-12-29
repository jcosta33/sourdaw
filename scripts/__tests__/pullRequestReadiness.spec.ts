import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, REQUIRED_BASE_BRANCH, REQUIRED_REPOSITORY } from '../githubAppIdentity.ts';
import { writeGuardFailureReceipt } from '../guardFailureReceipt.ts';
import {
    assertMarkedPullRequestReady,
    branchPullRequestsArgs,
    executePullRequestReadyTransition,
    MARK_PULL_REQUEST_READY_MUTATION,
    markPullRequestReadyArgs,
    parseBranchPullRequests,
    parseMarkedPullRequestReady,
    selectOwnedReadyTarget,
    type BranchPullRequestReadiness,
    type MarkedPullRequestReady,
    type ReadyTransitionPort,
} from '../pullRequestReadiness.ts';

import type { LaneAdoption, LaneAdoptionIntent } from '../prContract.ts';

const HEAD_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const BASE_SHA = 'c'.repeat(40);
const BRANCH = 'fix/5491/ready';
const PR_ID = 'PR_kwDOExample123';
const OTHER_BOT = 'BOT_kgDOOther999';

function rawRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        number: 42,
        node_id: PR_ID,
        state: 'open',
        draft: true,
        merged_at: null,
        user: { node_id: AUTHOR_BOT_NODE_ID, type: 'Bot', login: 'hplovecraft208[bot]' },
        head: { ref: BRANCH, sha: HEAD_SHA, repo: { full_name: REQUIRED_REPOSITORY } },
        base: { ref: REQUIRED_BASE_BRANCH, repo: { full_name: REQUIRED_REPOSITORY } },
        ...overrides,
    };
}

function readyRow(overrides: Partial<BranchPullRequestReadiness> = {}): BranchPullRequestReadiness {
    return {
        number: 42,
        id: PR_ID,
        state: 'open',
        merged: false,
        isDraft: true,
        authorNodeId: AUTHOR_BOT_NODE_ID,
        authorType: 'Bot',
        authorLogin: 'hplovecraft208[bot]',
        headRefName: BRANCH,
        headSha: HEAD_SHA,
        baseRefName: REQUIRED_BASE_BRANCH,
        ...overrides,
    };
}

function markedPr(overrides: Partial<MarkedPullRequestReady> = {}): MarkedPullRequestReady {
    return {
        id: PR_ID,
        number: 42,
        state: 'OPEN',
        isDraft: false,
        headRefName: BRANCH,
        headRefOid: HEAD_SHA,
        baseRefName: REQUIRED_BASE_BRANCH,
        ...overrides,
    };
}

function makeAdoption(overrides: Partial<LaneAdoption> = {}): LaneAdoption {
    return {
        version: 1,
        kind: 'present-pr-custody',
        pullRequest: {
            number: 42,
            id: PR_ID,
            repository: REQUIRED_REPOSITORY,
            authorId: AUTHOR_BOT_NODE_ID,
            branch: BRANCH,
            base: REQUIRED_BASE_BRANCH,
            head: OTHER_SHA,
        },
        lanePath: '/repo/.agents/worktrees/fix-5491-ready',
        model: 'glm-5.3',
        sourceCommit: BASE_SHA,
        nonce: '11111111-1111-4111-8111-111111111111',
        createdAt: '2026-12-25T00:00:00.000Z',
        ...overrides,
    };
}

function makePort(overrides: Partial<ReadyTransitionPort> = {}) {
    const logs: string[] = [];
    const mutated: Array<{ id: string; number: number }> = [];
    const port: ReadyTransitionPort = {
        dirty: () => false,
        headSha: () => HEAD_SHA,
        baseSha: () => BASE_SHA,
        objectStoreRewrites: () => ({ graftsFile: undefined, replaceRefs: 0 }),
        aheadBehind: () => ({ ahead: 1, behind: 0 }),
        remoteBranchSha: () => ({ kind: 'present', sha: HEAD_SHA }),
        readBranchPullRequests: () => [readyRow()],
        markPullRequestReady: (id, number) => {
            mutated.push({ id, number });
            return markedPr({ id, number });
        },
        log: (message) => logs.push(message),
        ...overrides,
    };
    return { port, logs, mutated };
}

function runTransition(port: ReadyTransitionPort) {
    return executePullRequestReadyTransition({
        lane: { path: '/repo/.agents/worktrees/fix-5491-ready', branch: BRANCH },
        headSha: HEAD_SHA,
        baseSha: BASE_SHA,
        port,
        dirtyFailureMessage: 'has uncommitted changes',
        objectStoreRewritesMessage: (branch, rewrites) =>
            `rewrites on ${branch}: grafts=${rewrites.graftsFile ?? 'none'} replace=${rewrites.replaceRefs}`,
    });
}

describe('branchPullRequestsArgs and parseBranchPullRequests', () => {
    it('builds paginated REST args with encoded owner:branch head filter', () => {
        expect(branchPullRequestsArgs(REQUIRED_REPOSITORY, 'fix/5491/with space')).toEqual([
            'api',
            '--paginate',
            '--slurp',
            `repos/${REQUIRED_REPOSITORY}/pulls?state=all&head=${encodeURIComponent('jcosta33:fix/5491/with space')}&per_page=100`,
        ]);
        expect(() => branchPullRequestsArgs('/sourdaw', BRANCH)).toThrow(/invalid repository owner/);
    });

    it('flattens pages and filters strictly to same-repo exact branch matches', () => {
        const crossHead = rawRow({
            number: 1,
            head: { ref: BRANCH, sha: HEAD_SHA, repo: { full_name: 'fork/sourdaw' } },
        });
        const crossBase = rawRow({
            number: 2,
            base: { ref: REQUIRED_BASE_BRANCH, repo: { full_name: 'fork/sourdaw' } },
        });
        const deletedFork = rawRow({
            number: 3,
            head: { ref: BRANCH, sha: HEAD_SHA, repo: null },
        });
        const otherRef = rawRow({
            number: 4,
            head: { ref: `${BRANCH}-other`, sha: HEAD_SHA, repo: { full_name: REQUIRED_REPOSITORY } },
        });
        const matchedOpen = rawRow({ number: 42, draft: true });
        const matchedMerged = rawRow({ number: 41, state: 'closed', draft: false, merged_at: '2026-12-01T00:00:00Z' });

        expect(
            parseBranchPullRequests(
                [
                    [crossHead, crossBase, deletedFork],
                    [otherRef, matchedOpen, matchedMerged],
                ],
                REQUIRED_REPOSITORY,
                BRANCH
            )
        ).toEqual([
            readyRow({ number: 42, isDraft: true }),
            readyRow({ number: 41, state: 'closed', merged: true, isDraft: false }),
        ]);
    });

    it.each([
        ['non-array pages', {}],
        ['empty pages', []],
        ['non-array page element', [{}]],
        ['non-object row', [[null]]],
        ['missing head ref', [[{ head: {} }]]],
        ['malformed head.repo object on match', [[rawRow({ head: { ref: BRANCH, sha: HEAD_SHA, repo: {} } })]]],
        ['malformed head.repo scalar on match', [[rawRow({ head: { ref: BRANCH, sha: HEAD_SHA, repo: 123 } })]]],
        ['malformed base object on match', [[rawRow({ base: null })]]],
        ['malformed base.repo on match', [[rawRow({ base: { ref: REQUIRED_BASE_BRANCH, repo: {} } })]]],
        ['invalid state on match', [[rawRow({ state: 'merged' })]]],
        ['non-boolean draft on match', [[rawRow({ draft: 'yes' })]]],
        ['invalid merged_at on match', [[rawRow({ merged_at: 123 })]]],
        ['missing author object on match', [[rawRow({ user: null })]]],
        ['non-string author login on match', [[rawRow({ user: { node_id: AUTHOR_BOT_NODE_ID, type: 'Bot' } })]]],
        [
            'short head sha on match',
            [[rawRow({ head: { ref: BRANCH, sha: 'abc', repo: { full_name: REQUIRED_REPOSITORY } } })]],
        ],
        ['non-positive pr number on match', [[rawRow({ number: 0 })]]],
        ['empty node_id on match', [[rawRow({ node_id: '' })]]],
        ['empty base ref on match', [[rawRow({ base: { ref: '', repo: { full_name: REQUIRED_REPOSITORY } } })]]],
    ])('fails closed on %s', (_label, pages) => {
        expect(() => parseBranchPullRequests(pages, REQUIRED_REPOSITORY, BRANCH)).toThrow();
    });
});

describe('selectOwnedReadyTarget', () => {
    const expected = {
        branch: BRANCH,
        headSha: HEAD_SHA,
        baseBranch: REQUIRED_BASE_BRANCH,
        authorNodeId: AUTHOR_BOT_NODE_ID,
    };

    it('returns the single open owned draft or already-ready pull request', () => {
        expect(selectOwnedReadyTarget([readyRow({ isDraft: true })], expected).isDraft).toBe(true);
        expect(selectOwnedReadyTarget([readyRow({ isDraft: false })], expected).isDraft).toBe(false);
    });

    it('ignores older closed/merged PRs when one open owned PR exists', () => {
        const rows = [readyRow({ number: 42, isDraft: true }), readyRow({ number: 40, state: 'closed', merged: true })];
        expect(selectOwnedReadyTarget(rows, expected).number).toBe(42);
    });

    it('refuses multiple open, missing, closed, merged, foreign, non-bot, moved-head, and wrong-base PRs', () => {
        expect(() => selectOwnedReadyTarget([readyRow({ number: 1 }), readyRow({ number: 2 })], expected)).toThrow(
            /more than one open pull request/
        );
        expect(() => selectOwnedReadyTarget([], expected)).toThrow(
            /no open pull request exists.*publish the lane first/
        );
        expect(() =>
            selectOwnedReadyTarget([readyRow({ number: 10, state: 'closed', merged: false })], expected)
        ).toThrow(/#10.*closed/);
        expect(() =>
            selectOwnedReadyTarget([readyRow({ number: 11, state: 'closed', merged: true })], expected)
        ).toThrow(/#11.*merged/);
        expect(() =>
            selectOwnedReadyTarget([readyRow({ authorNodeId: OTHER_BOT, authorLogin: 'other-bot' })], expected)
        ).toThrow(/#42.*other-bot \(Bot:BOT_kgDOOther999\).*BOT_kgDOEv71mA/);
        expect(() => selectOwnedReadyTarget([readyRow({ authorType: 'User', authorLogin: '' })], expected)).toThrow(
            /unknown \(User:BOT_kgDOEv71mA\)/
        );
        expect(() => selectOwnedReadyTarget([readyRow({ headSha: OTHER_SHA })], expected)).toThrow(
            new RegExp(`#42.*${OTHER_SHA}.*${BRANCH}.*${HEAD_SHA}`)
        );
        expect(() => selectOwnedReadyTarget([readyRow({ baseRefName: 'feat/other' })], expected)).toThrow(
            /#42 base feat\/other does not match expected base main/
        );
    });
});

describe('GraphQL ready mutation helpers', () => {
    it('builds exact markPullRequestReadyForReview args', () => {
        expect(markPullRequestReadyArgs(PR_ID)).toEqual([
            'api',
            'graphql',
            '-f',
            `query=${MARK_PULL_REQUEST_READY_MUTATION}`,
            '-f',
            `pullRequestId=${PR_ID}`,
        ]);
    });

    it('parses valid response and rejects malformed envelopes', () => {
        expect(
            parseMarkedPullRequestReady({ data: { markPullRequestReadyForReview: { pullRequest: markedPr() } } })
        ).toEqual(markedPr());
        expect(() => parseMarkedPullRequestReady({})).toThrow(/malformed/);
        expect(() =>
            parseMarkedPullRequestReady({
                data: { markPullRequestReadyForReview: { pullRequest: { ...markedPr(), headRefOid: 'short' } } },
            })
        ).toThrow(/invalid/);
    });

    it('asserts every expected field after mutation', () => {
        const expected = { id: PR_ID, number: 42, branch: BRANCH, headSha: HEAD_SHA, baseBranch: REQUIRED_BASE_BRANCH };
        expect(() => assertMarkedPullRequestReady(markedPr(), expected)).not.toThrow();
        for (const drift of [
            { id: 'PR_other' },
            { number: 99 },
            { state: 'CLOSED' },
            { isDraft: true },
            { headRefName: 'other' },
            { headRefOid: OTHER_SHA },
            { baseRefName: 'other' },
        ]) {
            expect(() => assertMarkedPullRequestReady(markedPr(drift), expected)).toThrow(/drifted/);
        }
    });
});

describe('executePullRequestReadyTransition', () => {
    it('transitions a draft PR once and replays idempotently when already ready', () => {
        const draft = makePort();
        expect(runTransition(draft.port)).toBe(42);
        expect(draft.mutated).toEqual([{ id: PR_ID, number: 42 }]);
        expect(draft.logs.at(-2)).toContain('marked ready for review');
        expect(draft.logs.at(-1)).toBe('42');

        const alreadyReady = makePort({ readBranchPullRequests: () => [readyRow({ isDraft: false })] });
        expect(runTransition(alreadyReady.port)).toBe(42);
        expect(alreadyReady.mutated).toEqual([]);
        expect(alreadyReady.logs.at(-2)).toContain('already ready for review');
    });

    it('transitions a draft PR despite an unresolved historical guard-failure receipt', () => {
        const root = mkdtempSync(join(tmpdir(), 'sourdaw-ready-guard-'));
        try {
            writeGuardFailureReceipt(root, {
                version: 1,
                lane: 'fix-5491-ready',
                branch: BRANCH,
                headSha: HEAD_SHA,
                failedAt: '2026-12-25T00:00:00Z',
                reason: 'memory',
                command: 'pnpm',
                args: ['test:run'],
                profile: 'focused',
                peakRssBytes: 100,
                maxRssBytes: 50,
                durationMs: 1000,
            });
            const draft = makePort();
            expect(
                executePullRequestReadyTransition({
                    lane: { path: join(root, '.agents', 'worktrees', 'fix-5491-ready'), branch: BRANCH },
                    headSha: HEAD_SHA,
                    baseSha: BASE_SHA,
                    port: draft.port,
                    dirtyFailureMessage: 'has uncommitted changes',
                    objectStoreRewritesMessage: () => 'rewrites',
                })
            ).toBe(42);
            expect(draft.mutated).toEqual([{ id: PR_ID, number: 42 }]);
            expect(existsSync(join(root, '.agents', 'guard-failures', 'fix-5491-ready.json'))).toBe(true);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it('refuses missing ports, dirty lane, rewrites, non-ahead, and remote mismatches', () => {
        expect(() => runTransition(makePort({ readBranchPullRequests: undefined }).port)).toThrow(/requires branch/);
        expect(() => runTransition(makePort({ markPullRequestReady: undefined }).port)).toThrow(/requires branch/);

        expect(() => runTransition(makePort({ dirty: () => true }).port)).toThrow(/uncommitted changes/);
        expect(() =>
            runTransition(makePort({ objectStoreRewrites: () => ({ graftsFile: '/g', replaceRefs: 0 }) }).port)
        ).toThrow(/grafts=\/g/);
        expect(() =>
            runTransition(makePort({ objectStoreRewrites: () => ({ graftsFile: undefined, replaceRefs: 1 }) }).port)
        ).toThrow(/replace=1/);
        expect(() => runTransition(makePort({ aheadBehind: () => ({ ahead: 0, behind: 0 }) }).port)).toThrow(/ahead/);
        expect(() => runTransition(makePort({ remoteBranchSha: () => ({ kind: 'unreadable' }) }).port)).toThrow(
            /unreadable/
        );
        expect(() => runTransition(makePort({ remoteBranchSha: () => ({ kind: 'absent' }) }).port)).toThrow(
            /publish the lane first/
        );
        expect(() =>
            runTransition(makePort({ remoteBranchSha: () => ({ kind: 'present', sha: OTHER_SHA }) }).port)
        ).toThrow(/differs from local lane HEAD/);
    });

    it('enforces adoption custody and pre-/post-mutation drift checks', () => {
        const intent: LaneAdoptionIntent = {
            version: 1,
            kind: 'present-pr-publication',
            nonce: makeAdoption().nonce,
            oldHead: OTHER_SHA,
            head: HEAD_SHA,
        };
        expect(
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption(),
                    adoptionIntent: () => intent,
                }).port
            )
        ).toBe(42);
        expect(() =>
            runTransition(makePort({ adoptionRecord: () => undefined, adoptionIntent: () => intent }).port)
        ).toThrow(/orphaned/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption({ lanePath: '/other/lane' }),
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () =>
                        makeAdoption({ pullRequest: { ...makeAdoption().pullRequest, base: 'feat/other' } }),
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption(),
                    adoptionIntent: () => ({ ...intent, head: OTHER_SHA }),
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(
            runTransition(
                makePort({
                    adoptionRecord: () =>
                        makeAdoption({ pullRequest: { ...makeAdoption().pullRequest, head: HEAD_SHA } }),
                    adoptionIntent: () => undefined,
                }).port
            )
        ).toBe(42);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption(),
                    adoptionIntent: () => undefined,
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption(),
                    adoptionIntent: () => ({ ...intent, nonce: '22222222-2222-4222-8222-222222222222' }),
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () => makeAdoption(),
                    adoptionIntent: () => ({ ...intent, oldHead: HEAD_SHA }),
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () =>
                        makeAdoption({ pullRequest: { ...makeAdoption().pullRequest, repository: 'other/repo' } }),
                    adoptionIntent: () => intent,
                }).port
            )
        ).toThrow(/custody does not match/);
        expect(() =>
            runTransition(
                makePort({
                    adoptionRecord: () =>
                        makeAdoption({ pullRequest: { ...makeAdoption().pullRequest, authorId: OTHER_BOT } }),
                    adoptionIntent: () => intent,
                }).port
            )
        ).toThrow(/custody does not match/);
        const legacyPort = makePort({
            readBranchPullRequests: () => [readyRow({ headRefName: 'hotfix/legacy-branch' })],
            markPullRequestReady: (id, number) => markedPr({ id, number, headRefName: 'hotfix/legacy-branch' }),
            adoptionRecord: () => {
                throw new Error('invalid adopted branch');
            },
            adoptionIntent: () => {
                throw new Error('invalid adopted branch');
            },
        });
        expect(
            executePullRequestReadyTransition({
                lane: { path: '/repo/.agents/worktrees/legacy', branch: 'hotfix/legacy-branch' },
                headSha: HEAD_SHA,
                baseSha: BASE_SHA,
                port: legacyPort.port,
                dirtyFailureMessage: 'has uncommitted changes',
                objectStoreRewritesMessage: (branch, rewrites) =>
                    `rewrites on ${branch}: grafts=${rewrites.graftsFile ?? 'none'} replace=${rewrites.replaceRefs}`,
            })
        ).toBe(42);

        let headReads = 0;
        expect(() =>
            runTransition(makePort({ headSha: () => (++headReads === 1 ? OTHER_SHA : HEAD_SHA) }).port)
        ).toThrow(/changed before marking/);
        let dirtyReads = 0;
        expect(() => runTransition(makePort({ dirty: () => ++dirtyReads > 1 }).port)).toThrow(/changed before marking/);
        expect(() => runTransition(makePort({ baseSha: () => OTHER_SHA }).port)).toThrow(/origin\/main changed/);
        expect(() =>
            runTransition(
                makePort({
                    aheadBehind: () => ({ ahead: 0, behind: 1 }),
                    readBranchPullRequests: () => [readyRow({ baseRefName: 'feat/parent' })],
                    stackBase: () => ({
                        branch: 'feat/parent',
                        head: BASE_SHA,
                        parentNumber: 9,
                        parentState: 'OPEN',
                        parentHead: BASE_SHA,
                    }),
                }).port
            )
        ).toThrow(/lane must be ahead of feat\/parent/);
        let stackReads = 0;
        expect(() =>
            runTransition(
                makePort({
                    readBranchPullRequests: () => [readyRow({ baseRefName: 'feat/parent' })],
                    stackBase: () => ({
                        branch: 'feat/parent',
                        head: ++stackReads === 1 ? BASE_SHA : OTHER_SHA,
                        parentNumber: 9,
                        parentState: 'OPEN',
                        parentHead: BASE_SHA,
                    }),
                }).port
            )
        ).toThrow(/stack parent changed/);
        let appearedReads = 0;
        expect(() =>
            runTransition(
                makePort({
                    stackBase: () => {
                        appearedReads += 1;
                        if (appearedReads === 1) {
                            return undefined;
                        }
                        return {
                            branch: 'feat/parent',
                            head: BASE_SHA,
                            parentNumber: 9,
                            parentState: 'OPEN',
                            parentHead: BASE_SHA,
                        };
                    },
                }).port
            )
        ).toThrow(/stack parent changed/);
        expect(() => runTransition(makePort({ markPullRequestReady: () => markedPr({ isDraft: true }) }).port)).toThrow(
            /drifted/
        );
    });
});
