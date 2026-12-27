import { describe, expect, it } from 'vitest';

import { AUTHOR_BOT_NODE_ID, REQUIRED_REPOSITORY, REVIEWER_BOT_NODE_ID } from '../githubAppIdentity.ts';
import {
    MeasurementCompareError,
    branchHoldsRevision,
    isTransientCompareError,
    isUnresolvableRevisionError,
    recordedRevisionsInTables,
    type RemoteBranch,
} from '../measurementRevisionHolders.ts';
import {
    classifyRemoteBranch,
    parsePruneRemoteBranchesArgs,
    pruneRemoteBranches,
    runPruneRemoteBranchesCli,
    trustedPruneRuntime,
    type PruneRemoteBranchesArgs,
    type PruneRemoteBranchesPort,
} from '../pruneRemoteBranches.ts';
import {
    deleteRemoteBranch,
    fetchRetainedPullHead,
    listLiveLedgerMeasurementBranches,
    parsePullRequestListing,
    queryBaseDependents,
    type BranchPullRequest,
    type DeleteOutcome,
    type PullRequestListing,
} from '../pruneRemoteBranchesGithub.ts';

import type { SupersessionEvidencePort } from '../pruneSupersededBranches.ts';
import type { IssueComment, PullRequestStateEvent } from '../supersessionReceipt.ts';

function branch(name: string, tip: string): RemoteBranch {
    return { name, tip };
}
function mergedPr(number: number, headRefOid: string, baseRefName = 'main'): BranchPullRequest {
    return { number, state: 'MERGED', headRefOid, baseRefName };
}
function closedPr(number: number, headRefOid: string): BranchPullRequest {
    return { number, state: 'CLOSED', headRefOid, baseRefName: 'main' };
}
function openPr(number: number, headRefOid: string): BranchPullRequest {
    return { number, state: 'OPEN', headRefOid, baseRefName: 'main' };
}

describe('classifyRemoteBranch', () => {
    it('should classify main as protected even with a merged pull request whose head equals the tip', () => {
        const value = branch('main', 'tip-main');
        expect(classifyRemoteBranch(value, [mergedPr(1, 'tip-main')], true)).toBe('protected');
    });

    it('should classify a branch with any OPEN pull request as open when a MERGED pull request also exists', () => {
        const value = branch('feature', 'tip-feature');
        expect(classifyRemoteBranch(value, [mergedPr(1, 'other-tip'), openPr(2, 'tip-feature')], true)).toBe('open');
    });

    it('should classify a branch with no pull requests as unpublished', () => {
        const value = branch('stray', 'tip-stray');
        expect(classifyRemoteBranch(value, [], true)).toBe('unpublished');
    });

    it('should classify a branch whose tip matches no pull-request head as moved', () => {
        const value = branch('drift', 'tip-now');
        expect(classifyRemoteBranch(value, [mergedPr(1, 'tip-then')], true)).toBe('moved');
    });

    it('should classify a branch whose tip matches a MERGED pull-request head as spent', () => {
        const value = branch('alpha', 'tip-alpha');
        expect(classifyRemoteBranch(value, [mergedPr(1, 'tip-alpha')], true)).toBe('spent');
    });

    it('should keep a branch whose tip matches only a closed-unmerged pull-request head as unmerged', () => {
        const value = branch('beta', 'tip-beta');
        expect(classifyRemoteBranch(value, [closedPr(2, 'tip-beta')], true)).toBe('unmerged');
    });

    it('should keep a branch whose tip was merged only into another base as unmerged', () => {
        const value = branch('child', 'tip-child');
        expect(classifyRemoteBranch(value, [mergedPr(4, 'tip-child', 'fix/parent')], true)).toBe('unmerged');
    });

    it('should keep a branch as unmerged when main merged an older tip and only a closed pull request holds the current one', () => {
        const value = branch('gamma', 'tip-now');
        expect(classifyRemoteBranch(value, [mergedPr(6, 'tip-old'), closedPr(7, 'tip-now')], true)).toBe('unmerged');
    });

    it('should call a branch spent once any pull request merged its exact tip into main', () => {
        const value = branch('child', 'tip-child');
        expect(
            classifyRemoteBranch(
                value,
                [closedPr(3, 'tip-child'), mergedPr(4, 'tip-child', 'fix/parent'), mergedPr(5, 'tip-child')],
                true
            )
        ).toBe('spent');
    });

    it('should classify an incompletely listed branch as unlisted even when a fetched node is OPEN', () => {
        const value = branch('gamma', 'tip-gamma');
        expect(classifyRemoteBranch(value, [openPr(3, 'tip-gamma')], false)).toBe('unlisted');
    });

    it('should classify a branch with exactly ten of ten fetched pull requests as spent, not unlisted', () => {
        const value = branch('delta', 'tip-delta');
        const pullRequests = Array.from({ length: 9 }, (_unused, index) => closedPr(index + 1, `old-tip-${index}`));
        pullRequests.push(mergedPr(10, 'tip-delta'));
        expect(classifyRemoteBranch(value, pullRequests, true)).toBe('spent');
    });
});

describe('parsePullRequestListing', () => {
    it('should mark a listing incomplete when totalCount exceeds the fetched node count', () => {
        const nodes = Array.from({ length: 10 }, (_unused, index) => mergedPr(index + 1, 'tip-busy'));
        const listing = parsePullRequestListing({ nodes, totalCount: 11 }, 'busy');
        expect(listing.complete).toBe(false);
        expect(listing.pullRequests).toHaveLength(10);
    });

    it('should mark a listing complete when totalCount equals the fetched node count', () => {
        const nodes = Array.from({ length: 10 }, (_unused, index) => mergedPr(index + 1, 'tip-busy'));
        const listing = parsePullRequestListing({ nodes, totalCount: 10 }, 'busy');
        expect(listing.complete).toBe(true);
    });

    it('should mark an empty listing complete with zero fetched nodes of zero total', () => {
        const listing = parsePullRequestListing({ nodes: [], totalCount: 0 }, 'stray');
        expect(listing).toEqual({ pullRequests: [], complete: true });
    });

    it('should throw naming the branch when totalCount is missing', () => {
        expect(() => parsePullRequestListing({ nodes: [] }, 'gamma')).toThrow(
            'invalid pull-request total count for gamma'
        );
    });

    it('should throw the missing-alias message when nodes is not an array', () => {
        expect(() => parsePullRequestListing({ totalCount: 0 }, 'delta')).toThrow(
            'missing pull-request alias for delta'
        );
    });
});

describe('queryBaseDependents', () => {
    it('queries open pull requests by base branch with supplied variables and preserves incomplete pagination', () => {
        const calls: string[][] = [];
        const nodes = Array.from({ length: 10 }, (_unused, index) => openPr(index + 1, `child-tip-${index}`));
        const runner = (args: string[]): string => {
            calls.push(args);
            return JSON.stringify({ data: { repository: { b0: { totalCount: 11, nodes } } } });
        };

        expect(queryBaseDependents(['parent/one'], runner).get('parent/one')).toEqual({
            pullRequests: nodes,
            complete: false,
        });
        expect(calls).toHaveLength(1);
        const call = calls[0] ?? [];
        expect(call).toContain('-f');
        expect(call).toContain('n0=parent/one');
        expect(call.join(' ')).toContain('pullRequests(baseRefName:$n0');
        expect(call.join(' ')).toContain('states:[OPEN]');
        expect(call.join(' ')).not.toContain('headRefName');
    });

    it('propagates query errors so the pruning guard can preserve the whole affected batch', () => {
        const runner = (): string => {
            throw new Error('GraphQL unavailable');
        };

        expect(() => queryBaseDependents(['parent'], runner)).toThrow('GraphQL unavailable');
    });
});

describe('parsePruneRemoteBranchesArgs', () => {
    it('accepts repeatable exact branch names and deduplicates them', () => {
        expect(
            parsePruneRemoteBranchesArgs(['--branch', 'fix/one', '--branch', 'fix/two', '--branch', 'fix/one'])
        ).toEqual({ apply: false, help: false, branches: ['fix/one', 'fix/two'] });
    });

    it.each([undefined, '', '--apply', '-bad', '@{-1}', 'bad name', 'fix/*', 'fix/../one', 'fix//one', 'fix/one.lock'])(
        'rejects malformed or missing branch selector %s',
        (value) => {
            const args = value === undefined ? ['--branch'] : ['--branch', value];
            expect(() => parsePruneRemoteBranchesArgs(args)).toThrow('usage: pnpm branch:prune');
        }
    );

    it('should reject an unknown flag', () => {
        expect(() => parsePruneRemoteBranchesArgs(['--bogus'])).toThrow();
    });

    it('should reject a positional argument', () => {
        expect(() => parsePruneRemoteBranchesArgs(['some-branch'])).toThrow();
    });

    it('should reject --limit 0', () => {
        expect(() => parsePruneRemoteBranchesArgs(['--limit', '0'])).toThrow();
    });

    it('should reject --limit abc', () => {
        expect(() => parsePruneRemoteBranchesArgs(['--limit', 'abc'])).toThrow();
    });

    it('should accept --apply --limit 5', () => {
        expect(parsePruneRemoteBranchesArgs(['--apply', '--limit', '5'])).toEqual({
            apply: true,
            limit: 5,
            help: false,
        });
    });
});

type FakePullRequestsResult = BranchPullRequest[] | PullRequestListing;
type FakePortInput = {
    branches: RemoteBranch[];
    pullRequestsFor: (names: string[]) => Map<string, FakePullRequestsResult>;
    baseDependentsFor?: (names: string[]) => Map<string, FakePullRequestsResult>;
    branchTip?: (name: string) => string | undefined;
    deleteBranch?: (name: string) => DeleteOutcome;
    recordedMeasurementRevisions?: () => string[];
    baseBranchTip?: () => RemoteBranch;
    branchHoldsRevision?: (branch: RemoteBranch, revision: string) => boolean;
    openPullRequestHeads?: () => { heads: string[]; complete: boolean };
    liveLedgerMeasurementBranches?: () => string[];
    supersession?: Partial<SupersessionEvidencePort>;
};
function toListing(value: FakePullRequestsResult | undefined): PullRequestListing {
    if (value === undefined) {
        return { pullRequests: [], complete: true };
    }
    return Array.isArray(value) ? { pullRequests: value, complete: true } : value;
}
function fakePort(input: FakePortInput): {
    port: PruneRemoteBranchesPort;
    deleteCalls: string[];
    pullRequestBatchSizes: number[];
    branchTipCalls: string[];
    deletedBranches: RemoteBranch[];
} {
    const deleteCalls: string[] = [];
    const deletedBranches: RemoteBranch[] = [];
    const pullRequestBatchSizes: number[] = [];
    const branchTipCalls: string[] = [];
    const defaultBranchTip = (name: string): string | undefined =>
        input.branches.find((candidate) => candidate.name === name)?.tip;
    const port: PruneRemoteBranchesPort = {
        listBranches: () => input.branches,
        pullRequestsFor: (names) => {
            pullRequestBatchSizes.push(names.length);
            const raw = input.pullRequestsFor(names);
            return new Map(names.map((name) => [name, toListing(raw.get(name))]));
        },
        baseDependentsFor: (names) => {
            const raw = input.baseDependentsFor?.(names) ?? new Map();
            return new Map(names.map((name) => [name, toListing(raw.get(name))]));
        },
        branchTip: (name) => {
            branchTipCalls.push(name);
            return (input.branchTip ?? defaultBranchTip)(name);
        },
        deleteBranch: (deleted) => {
            deleteCalls.push(deleted.name);
            deletedBranches.push(deleted);
            return input.deleteBranch === undefined ? 'deleted' : input.deleteBranch(deleted.name);
        },
        recordedMeasurementRevisions: () => input.recordedMeasurementRevisions?.() ?? [],
        baseBranchTip: () =>
            input.baseBranchTip?.() ??
            input.branches.find((candidate) => candidate.name === 'main') ??
            input.branches[0] ?? { name: 'main', tip: 'tip-main' },
        branchHoldsRevision: (branch, revision) => input.branchHoldsRevision?.(branch, revision) ?? false,
        openPullRequestHeads: () => input.openPullRequestHeads?.() ?? { heads: [], complete: true },
        liveLedgerMeasurementBranches: () => input.liveLedgerMeasurementBranches?.() ?? [],
        supersession: {
            comments: () => [],
            stateEvents: () => [],
            replacement: (number) => ({ number, state: 'OPEN', baseRefName: 'main', mergedAt: null }),
            retainedPullHead: () => undefined,
            ...input.supersession,
        },
    };
    return { port, deleteCalls, pullRequestBatchSizes, branchTipCalls, deletedBranches };
}
function collectingLog(): { log: (message: string) => void; lines: string[] } {
    const lines: string[] = [];
    return { log: (message) => lines.push(message), lines };
}
function mapFor(master: Map<string, BranchPullRequest[]>, names: string[]): Map<string, BranchPullRequest[]> {
    return new Map(names.map((name) => [name, master.get(name) ?? []]));
}
function dryArgs(): PruneRemoteBranchesArgs {
    return { apply: false, help: false };
}
function applyArgs(limit?: number): PruneRemoteBranchesArgs {
    return { apply: true, limit, help: false };
}

const threeSpentBranches = [branch('alpha', 'ta'), branch('beta', 'tb'), branch('gamma', 'tc')];
function threeSpentMaster(): Map<string, BranchPullRequest[]> {
    return new Map([
        ['alpha', [mergedPr(1, 'ta')]],
        ['beta', [mergedPr(2, 'tb')]],
        ['gamma', [mergedPr(3, 'tc')]],
    ]);
}

describe('pruneRemoteBranches', () => {
    it.each([false, true])(
        'narrows the printed plan and deletions to the exact selected branch (apply=%s)',
        (apply) => {
            const master = new Map<string, BranchPullRequest[]>([
                ['fix/one', [mergedPr(1, 'ta')]],
                ['fix/one-more', [mergedPr(2, 'tb')]],
            ]);
            const { port, deleteCalls, pullRequestBatchSizes } = fakePort({
                branches: [branch('fix/one', 'ta'), branch('fix/one-more', 'tb')],
                pullRequestsFor: (names) => mapFor(master, names),
            });
            const { log, lines } = collectingLog();
            const argv = ['--branch', 'fix/one'];
            if (apply) {
                argv.push('--apply');
            }
            const args = parsePruneRemoteBranchesArgs(argv);

            expect(pruneRemoteBranches(args, port, log)).toBe(0);
            expect(deleteCalls).toEqual(apply ? ['fix/one'] : []);
            expect(pullRequestBatchSizes[0]).toBe(2);
            expect(lines).toContain('spent: 1');
            expect(lines).toContain('spent fix/one ta #1:MERGED');
            expect(lines.some((line) => line.includes('fix/one-more'))).toBe(false);
            if (!apply) {
                expect(lines).toContain('dry run: 1 branches would be deleted; pass --apply to delete');
            }
        }
    );

    it('deletes multiple selected branches once each in name order', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log } = collectingLog();
        const args = parsePruneRemoteBranchesArgs([
            '--apply',
            '--branch',
            'gamma',
            '--branch',
            'beta',
            '--branch',
            'gamma',
        ]);

        expect(pruneRemoteBranches(args, port, log)).toBe(0);
        expect(deleteCalls).toEqual(['beta', 'gamma']);
    });

    it.each([false, true])('rejects any unknown selected name before partial deletion (apply=%s)', (apply) => {
        const master = threeSpentMaster();
        const { port, deleteCalls, branchTipCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log, lines } = collectingLog();
        const argv = ['--branch', 'alpha', '--branch', 'typo'];
        if (apply) {
            argv.push('--apply');
        }
        const args = parsePruneRemoteBranchesArgs(argv);

        expect(() => pruneRemoteBranches(args, port, log)).toThrow('unknown remote branch: typo');
        expect(deleteCalls).toEqual([]);
        expect(branchTipCalls).toEqual([]);
        expect(lines).toEqual([]);
    });

    it('applies the limit after narrowing to selected branches', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log, lines } = collectingLog();
        const args = parsePruneRemoteBranchesArgs(['--apply', '--limit', '1', '--branch', 'gamma', '--branch', 'beta']);

        expect(pruneRemoteBranches(args, port, log)).toBe(0);
        expect(deleteCalls).toEqual(['beta']);
        expect(lines).toContain('deleted 1, already gone 0, kept at re-check 0, remaining spent 1');
    });

    it.each(['moved', 'open', 'unlisted', 'dependent', 'revision-holder'])(
        'preserves selected unsafe branches classified as %s',
        (protection) => {
            const revision = '1111111111111111111111111111111111111111';
            let targetListing: FakePullRequestsResult = [mergedPr(1, 'tip-target')];
            if (protection === 'moved') {
                targetListing = [mergedPr(1, 'old-tip')];
            }
            if (protection === 'open') {
                targetListing = [openPr(1, 'tip-target')];
            }
            if (protection === 'unlisted') {
                targetListing = { pullRequests: [mergedPr(1, 'tip-target')], complete: false };
            }
            const { port, deleteCalls } = fakePort({
                branches: [branch('target', 'tip-target'), branch('unselected', 'tip-other')],
                pullRequestsFor: () =>
                    new Map<string, FakePullRequestsResult>([
                        ['target', targetListing],
                        ['unselected', [mergedPr(2, 'tip-other')]],
                    ]),
                baseDependentsFor: () =>
                    new Map([['target', protection === 'dependent' ? [openPr(3, 'tip-child')] : []]]),
                recordedMeasurementRevisions: () => (protection === 'revision-holder' ? [revision] : []),
                branchHoldsRevision: (candidate) => candidate.name === 'target',
            });
            const { log } = collectingLog();

            expect(
                pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', 'target']), port, log)
            ).toBe(0);
            expect(deleteCalls).toEqual([]);
        }
    );

    it('keeps a selected branch whose fresh tip moved even when fresh pull requests match it', () => {
        let reads = 0;
        const { port, deleteCalls, branchTipCalls } = fakePort({
            branches: [branch('target', 'old-tip'), branch('unselected', 'tip-other')],
            pullRequestsFor: (names) => {
                reads += 1;
                const targetTip = reads === 1 ? 'old-tip' : 'new-tip';
                return new Map(
                    names.map((name) => [name, [mergedPr(1, name === 'unselected' ? 'tip-other' : targetTip)]])
                );
            },
            branchTip: () => 'new-tip',
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', 'target']), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(branchTipCalls).toEqual(['target']);
        expect(lines).toContain('kept target: moved at re-check');
    });

    it('retains full revision-holder context when a selected spent branch has an unselected surviving holder', () => {
        const compared: string[] = [];
        const { port, deleteCalls } = fakePort({
            branches: [branch('target', 'tip-target'), branch('survivor', 'tip-survivor')],
            pullRequestsFor: () =>
                new Map([
                    ['target', [mergedPr(1, 'tip-target')]],
                    ['survivor', [openPr(2, 'tip-survivor')]],
                ]),
            recordedMeasurementRevisions: () => ['1111111111111111111111111111111111111111'],
            branchHoldsRevision: (candidate) => {
                compared.push(candidate.name);
                return true;
            },
        });
        const { log } = collectingLog();

        expect(pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', 'target']), port, log)).toBe(0);
        expect(compared).toEqual(['target', 'survivor']);
        expect(deleteCalls).toEqual(['target']);
    });

    describe('measurement comparisons on a named run', () => {
        const revision = '1111111111111111111111111111111111111111';

        function pruneTarget(holds: (name: string) => boolean): { compared: string[]; deleteCalls: string[] } {
            const compared: string[] = [];
            const { port, deleteCalls } = fakePort({
                branches: [
                    branch('abandoned', 'tip-abandoned'),
                    branch('target', 'tip-target'),
                    branch('wip', 'tip-wip'),
                ],
                pullRequestsFor: () =>
                    new Map([
                        ['abandoned', [closedPr(1, 'tip-abandoned')]],
                        ['target', [mergedPr(2, 'tip-target')]],
                        ['wip', [openPr(3, 'tip-wip')]],
                    ]),
                recordedMeasurementRevisions: () => [revision],
                branchHoldsRevision: (candidate) => {
                    compared.push(candidate.name);
                    return holds(candidate.name);
                },
            });
            const { log } = collectingLog();

            expect(
                pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', 'target']), port, log)
            ).toBe(0);
            return { compared, deleteCalls };
        }

        it('compares only the named branch when it does not hold the revision', () => {
            const { compared, deleteCalls } = pruneTarget(() => false);

            expect(compared).toEqual(['target']);
            expect(deleteCalls).toEqual(['target']);
        });

        it('compares every branch once and keeps the named branch when it is the last holder', () => {
            const { compared, deleteCalls } = pruneTarget((name) => name === 'target');

            expect(compared).toEqual(['target', 'abandoned', 'wip']);
            expect(deleteCalls).toEqual([]);
        });

        it('deletes the named branch when an unnamed unmerged branch also holds the revision', () => {
            const { compared, deleteCalls } = pruneTarget((name) => name === 'target' || name === 'abandoned');

            expect(compared).toEqual(['target', 'abandoned', 'wip']);
            expect(deleteCalls).toEqual(['target']);
        });

        it('compares the remaining branches when the named branch cannot be compared', () => {
            const { compared, deleteCalls } = pruneTarget((name) => {
                if (name === 'target') {
                    throw new Error('gh: Not Found (HTTP 404)');
                }
                return name === 'wip';
            });

            expect(compared).toEqual(['target', 'abandoned', 'wip']);
            expect(deleteCalls).toEqual(['target']);
        });
    });

    it('keeps a spent parent branch when a complete plan-time read finds an open base-dependent pull request', () => {
        const target = branch('parent', 'tip-parent');
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['parent', [mergedPr(1, 'tip-parent')]]]),
            baseDependentsFor: () => new Map([['parent', [openPr(2, 'tip-child')]]]),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept parent: open base-dependent pull request #2');
    });

    it('keeps a spent branch when its plan-time base-dependent listing is incomplete', () => {
        const target = branch('parent', 'tip-parent');
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['parent', [mergedPr(1, 'tip-parent')]]]),
            baseDependentsFor: () => new Map([['parent', { pullRequests: [openPr(2, 'tip-child')], complete: false }]]),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept parent: base-dependent pull requests not fully listed');
    });

    it('keeps every candidate in a batch when the plan-time base-dependent query fails', () => {
        const targets = [branch('parent-a', 'tip-a'), branch('parent-b', 'tip-b')];
        const { port, deleteCalls } = fakePort({
            branches: targets,
            pullRequestsFor: () =>
                new Map([
                    ['parent-a', [mergedPr(1, 'tip-a')]],
                    ['parent-b', [mergedPr(2, 'tip-b')]],
                ]),
            baseDependentsFor: () => {
                throw new Error('query failed');
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept parent-a: base-dependent pull requests not fully listed');
        expect(lines).toContain('kept parent-b: base-dependent pull requests not fully listed');
    });

    it('keeps a spent branch when the final base-dependent reread finds a newly opened child', () => {
        const target = branch('parent', 'tip-parent');
        let dependentReads = 0;
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['parent', [mergedPr(1, 'tip-parent')]]]),
            baseDependentsFor: () => {
                dependentReads += 1;
                return new Map([['parent', dependentReads === 1 ? [] : [openPr(3, 'tip-late-child')]]]);
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(dependentReads).toBe(2);
        expect(lines).toContain('kept parent: open base-dependent pull request #3 at re-check');
    });

    it('keeps a spent branch when the final base-dependent reread is incomplete', () => {
        const target = branch('parent', 'tip-parent');
        let dependentReads = 0;
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['parent', [mergedPr(1, 'tip-parent')]]]),
            baseDependentsFor: () => {
                dependentReads += 1;
                return new Map([
                    [
                        'parent',
                        dependentReads === 1 ? [] : { pullRequests: [openPr(3, 'tip-late-child')], complete: false },
                    ],
                ]);
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept parent: base-dependent pull requests not fully listed at re-check');
    });
    it('should make zero deleteBranch calls on a dry run and print the would-delete count', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(dryArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('dry run: 3 branches would be deleted; pass --apply to delete');
    });

    it('should delete only spent branches in name order and print one deleted line each', () => {
        const master = new Map<string, BranchPullRequest[]>([
            ...threeSpentMaster(),
            ['wip', [openPr(4, 'zz')]],
            ['stray', []],
            ['drift', [mergedPr(5, 'old-tip')]],
        ]);
        const branches = [...threeSpentBranches, branch('wip', 'zz'), branch('stray', 'ss'), branch('drift', 'dd')];
        const { port, deleteCalls } = fakePort({ branches, pullRequestsFor: (names) => mapFor(master, names) });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'beta', 'gamma']);
        expect(lines).toContain('deleted alpha (ta, #1 MERGED)');
        expect(lines).toContain('deleted beta (tb, #2 MERGED)');
        expect(lines).toContain('deleted gamma (tc, #3 MERGED)');
    });

    it('should honour --limit, attempting only that many spent branches and reporting the remainder', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(2), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'beta']);
        expect(lines).toContain('deleted 2, already gone 0, kept at re-check 0, remaining spent 1');
    });

    it('should skip a branch whose re-check finds an OPEN pull request, printing a kept line, and delete the others', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => {
                if (names.length === 1 && names[0] === 'beta') {
                    return new Map([['beta', [openPr(9, 'zz')]]]);
                }
                return mapFor(master, names);
            },
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'gamma']);
        expect(lines).toContain('kept beta: open at re-check');
        expect(lines).toContain('deleted 2, already gone 0, kept at re-check 1, remaining spent 0');
    });

    it('should treat already-gone deletions as success in the final counts', () => {
        const master = threeSpentMaster();
        const { port } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
            deleteBranch: (name) => (name === 'beta' ? 'already-gone' : 'deleted'),
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(lines).toContain('already gone beta');
        expect(lines).toContain('deleted 2, already gone 1, kept at re-check 0, remaining spent 0');
    });

    it('should stop at the first thrown deleteBranch error, report the count so far, return 1, and call deleteBranch no further', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
            deleteBranch: (name) => {
                if (name === 'alpha') {
                    throw new Error('gh: boom (HTTP 500)');
                }
                return 'deleted';
            },
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(1);
        expect(deleteCalls).toEqual(['alpha']);
        expect(lines).toContain('stopped after 0 deletions: gh: boom (HTTP 500)');
    });

    it('should call pullRequestsFor in batches of at most 50 names', () => {
        const branches = Array.from({ length: 120 }, (_unused, index) => branch(`branch-${index}`, `tip-${index}`));
        const { port, pullRequestBatchSizes } = fakePort({
            branches,
            pullRequestsFor: (names) => new Map(names.map((name) => [name, []])),
        });
        const { log } = collectingLog();
        pruneRemoteBranches(dryArgs(), port, log);
        expect(pullRequestBatchSizes).toEqual([50, 50, 20]);
    });

    it('should never call branchTip on a dry run', () => {
        const master = threeSpentMaster();
        const { port, branchTipCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log } = collectingLog();
        pruneRemoteBranches(dryArgs(), port, log);
        expect(branchTipCalls).toEqual([]);
    });

    it('should skip a branch whose tip changed at re-check, even though fresh pull requests still match the old tip, and call deleteBranch no further for it', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
            branchTip: (name) =>
                name === 'beta' ? 'new-tip-for-beta' : threeSpentBranches.find((b) => b.name === name)?.tip,
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'gamma']);
        expect(lines).toContain('kept beta: moved at re-check');
        expect(lines).toContain('deleted 2, already gone 0, kept at re-check 1, remaining spent 0');
    });

    it('should count a branch whose ref is gone at re-check as already gone without calling deleteBranch', () => {
        const master = threeSpentMaster();
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(master, names),
            branchTip: (name) => (name === 'beta' ? undefined : threeSpentBranches.find((b) => b.name === name)?.tip),
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'gamma']);
        expect(lines).toContain('already gone beta');
        expect(lines).toContain('deleted 2, already gone 1, kept at re-check 0, remaining spent 0');
    });

    it('should keep a branch whose re-check pull requests already match its moved tip, since classifyRemoteBranch alone cannot see the plan-time tip', () => {
        // The plan classifies this branch as spent at tip-a. By delete time the branch has moved to
        // tip-b, and (unlike the "still say spent for the old tip" case above) the fresh pull-request
        // data has also caught up: it now reports a PR head at tip-b, so classifyRemoteBranch({ tip:
        // tip-b }, freshPullRequests) alone answers 'spent' too. Only comparing freshTip against the
        // plan-time branch.tip catches that the ref moved after the plan was taken, which is exactly
        // what the `|| tipMoved` guard exists to do; deleting `|| tipMoved` makes this test fail.
        const target = branch('rebased', 'tip-a');
        const planPullRequests = [mergedPr(42, 'tip-a')];
        const recheckPullRequests = [mergedPr(42, 'tip-b')];
        let pullRequestCalls = 0;
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: (names) => {
                pullRequestCalls += 1;
                return new Map(
                    names.map((name) => [name, pullRequestCalls === 1 ? planPullRequests : recheckPullRequests])
                );
            },
            branchTip: () => 'tip-b',
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept rebased: moved at re-check');
    });

    it('should keep a branch as unlisted at plan time when its pull-request listing is incomplete, even with ten MERGED nodes at the tip', () => {
        // Ten MERGED nodes at the branch tip look spent to classifyRemoteBranch, but the listing is
        // truncated (an eleventh, unfetched pull request could be OPEN and invisible). The port signals
        // that with complete: false, and classifyRemoteBranch must return 'unlisted' before ever looking
        // at pull-request state, so the branch is kept rather than silently treated as spent.
        const target = branch('busy', 'tip-busy');
        const tenMergedAtTip = Array.from({ length: 10 }, (_unused, index) => mergedPr(index + 1, 'tip-busy'));
        const deleteCalls: string[] = [];
        const port: PruneRemoteBranchesPort = {
            listBranches: () => [target],
            pullRequestsFor: (names) =>
                new Map(names.map((name) => [name, { pullRequests: tenMergedAtTip, complete: false }])),
            baseDependentsFor: (names) => new Map(names.map((name) => [name, { pullRequests: [], complete: true }])),
            branchTip: () => target.tip,
            deleteBranch: ({ name }) => {
                deleteCalls.push(name);
                return 'deleted';
            },
            recordedMeasurementRevisions: () => [],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: () => false,
            openPullRequestHeads: () => expect.fail('no ledger-measurement branch is listed'),
            liveLedgerMeasurementBranches: () => expect.fail('no ledger-measurement branch is listed'),
            supersession: {
                comments: () => expect.fail('supersession is not consulted for an unlisted branch'),
                stateEvents: () => expect.fail('supersession is not consulted for an unlisted branch'),
                replacement: () => expect.fail('supersession is not consulted for an unlisted branch'),
                retainedPullHead: () => expect.fail('supersession is not consulted for an unlisted branch'),
            },
        };
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(dryArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept busy: pull requests not fully listed');
    });

    it('should keep a branch at re-check whose fresh listing is incomplete, even with a merged pull request at the tip', () => {
        // The plan sees a complete listing with a single MERGED pull request at the tip, so the branch
        // is spent. By delete time the branch has ten-plus open pull requests and the re-check only
        // fetches the newest ten, so pullRequestsFor reports complete: false even though the same
        // MERGED pull request is still present in the fetched page. The branch must be kept rather than
        // deleted out from under whatever pull request the re-check could not see.
        const target = branch('busy', 'tip-busy');
        const mergedAtTip = mergedPr(7, 'tip-busy');
        let pullRequestCalls = 0;
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: (names) => {
                pullRequestCalls += 1;
                const listing: FakePullRequestsResult =
                    pullRequestCalls === 1 ? [mergedAtTip] : { pullRequests: [mergedAtTip], complete: false };
                return new Map(names.map((name) => [name, listing]));
            },
        });
        const { log, lines } = collectingLog();
        const code = pruneRemoteBranches(applyArgs(), port, log);
        expect(code).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept busy: unlisted at re-check');
    });

    it('retains the last remote holder of a recorded measurement revision and names both', () => {
        // Deleting this merged branch would make the recorded revision unresolvable, which
        // breaks the required Gate on main for every later pull request (#4364). Without the
        // measurement guard the branch is spent and deleted, so this test fails.
        const target = branch('measured', 'tip-measured');
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => ['1111111111111111111111111111111111111111'],
            branchHoldsRevision: (candidate, revision) =>
                candidate.name === 'measured' && revision === '1111111111111111111111111111111111111111',
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(
            'kept measured: last remote holder of recorded measurement revision 1111111111111111111111111111111111111111'
        );
    });

    it('still prunes an ordinary merged branch that holds no recorded measurement revision', () => {
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured'), branch('ordinary', 'tip-ordinary')],
            pullRequestsFor: () =>
                new Map([
                    ['measured', [mergedPr(1, 'tip-measured')]],
                    ['ordinary', [mergedPr(2, 'tip-ordinary')]],
                ]),
            recordedMeasurementRevisions: () => ['2222222222222222222222222222222222222222'],
            branchHoldsRevision: (candidate) => candidate.name === 'measured',
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['ordinary']);
        expect(lines).toContain('deleted ordinary (tip-ordin, #2 MERGED)');
        expect(lines).toContain(
            'kept measured: last remote holder of recorded measurement revision 2222222222222222222222222222222222222222'
        );
    });

    it('prunes ordinary branches and reports the revision by name when the recorded revision is gone from the remote', () => {
        // A tracked table can record a sourceRevision the remote no longer holds: GitHub answers the
        // comparison with "gh: Not Found (HTTP 404)", which the holder read classifies as a stale
        // table entry rather than an unanswerable comparison. The run must report it once and still
        // prune the merged branches that hold no revision. Without the gone-revision guard the error
        // escapes and this test fails with the thrown error instead of returning 0.
        const goneRevision = '7777777777777777777777777777777777777777';
        const heldRevision = '8888888888888888888888888888888888888888';
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured'), branch('ordinary', 'tip-ordinary')],
            pullRequestsFor: () =>
                new Map([
                    ['measured', [mergedPr(1, 'tip-measured')]],
                    ['ordinary', [mergedPr(2, 'tip-ordinary')]],
                ]),
            recordedMeasurementRevisions: () => [goneRevision, heldRevision],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: (_candidate, revision) => {
                if (revision === goneRevision) {
                    throw new Error('gh: Not Found (HTTP 404)');
                }
                return false;
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['measured', 'ordinary']);
        expect(lines).toContain(`unresolvable measurement revision ${goneRevision}: no remote branch holds it`);
        expect(lines.filter((line) => line.startsWith('unresolvable measurement revision'))).toHaveLength(1);
        expect(lines).toContain('spent ordinary tip-ordin #2:MERGED');
        expect(lines).toContain('deleted 2, already gone 0, kept at re-check 0, remaining spent 0');
    });

    it('keeps the branch that still holds a recorded revision alongside an unresolvable one', () => {
        // The resolver must keep working for the revisions after the gone one, or the branch that is
        // the last remote holder of a live revision gets deleted and breaks the required Gate on main.
        const goneRevision = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1';
        const heldRevision = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2';
        const { port, deleteCalls } = fakePort({
            branches: [branch('holder', 'tip-holder'), branch('other', 'tip-other')],
            pullRequestsFor: () =>
                new Map([
                    ['holder', [mergedPr(1, 'tip-holder')]],
                    ['other', [mergedPr(2, 'tip-other')]],
                ]),
            recordedMeasurementRevisions: () => [goneRevision, heldRevision],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: (candidate, revision) => {
                if (revision === goneRevision) {
                    throw new Error('gh: Not Found (HTTP 404)');
                }
                return candidate.name === 'holder';
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['other']);
        expect(lines).toContain(`kept holder: last remote holder of recorded measurement revision ${heldRevision}`);
    });

    it('refuses the whole run without deleting anything when a revision comparison cannot be answered', () => {
        // Only a comparison GitHub itself confirms gone may be reported and skipped. A rate limit,
        // network failure, or unexpected response shape leaves reachability unknown, and an unknown
        // answer must never be treated as "no branch holds it": a wrong skip deletes the last remote
        // holder of a live measurement revision. The confirmed-gone classification is the only
        // reason to continue, so any other failure escapes pruneRemoteBranches before the plan prints.
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured')],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
            branchHoldsRevision: () => {
                throw new Error('gh: API rate limit exceeded for installation (HTTP 403)');
            },
        });
        const { log, lines } = collectingLog();

        expect(() => pruneRemoteBranches(applyArgs(), port, log)).toThrow(
            'gh: API rate limit exceeded for installation (HTTP 403)'
        );
        expect(deleteCalls).toEqual([]);
        expect(lines).not.toContain(
            'unresolvable measurement revision bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: no remote branch holds it'
        );
        expect(lines.some((line) => line.startsWith('spent: '))).toBe(false);
    });

    it('reports only the gone revision and still refuses an unanswerable comparison reached alongside it', () => {
        // The catch must discriminate on the confirmed-gone comparison, not on "some comparison
        // failed": a first revision the remote confirms gone is reported and skipped, a later
        // unanswerable one must still escape. Replacing the 404 classification with a bare catch
        // would therefore report the second revision as gone and return normally.
        const goneRevision = 'ccccccccccccccccccccccccccccccccccccccc1';
        const unanswerableRevision = 'ccccccccccccccccccccccccccccccccccccccc2';
        const { port, deleteCalls } = fakePort({
            branches: [branch('spent-branch', 'tip-spent')],
            pullRequestsFor: () => new Map([['spent-branch', [mergedPr(1, 'tip-spent')]]]),
            recordedMeasurementRevisions: () => [goneRevision, unanswerableRevision],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: (_candidate, revision) => {
                if (revision === goneRevision) {
                    throw new Error('gh: Not Found (HTTP 404)');
                }
                throw new Error('gh: unexpected end of JSON input');
            },
        });
        const { log, lines } = collectingLog();

        expect(() => pruneRemoteBranches(applyArgs(), port, log)).toThrow('gh: unexpected end of JSON input');
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`unresolvable measurement revision ${goneRevision}: no remote branch holds it`);
        expect(lines).not.toContain(
            `unresolvable measurement revision ${unanswerableRevision}: no remote branch holds it`
        );
    });

    it('retains a later holder when an earlier listed branch cannot be compared', () => {
        // gh answers the same 404 for a vanished branch tip as for a missing revision, so a branch
        // that cannot be compared must mean only "this branch holds nothing". Aborting the scan
        // there would both discard holders already found and abandon the remaining branches, so the
        // resolver would answer no holders and the prune would delete the branch that is the
        // revision's last remote holder. The reference branch is compared successfully, so the
        // revision is provably live and must never be reported as unresolvable.
        const revision = '9999999999999999999999999999999999999999';
        const { port, deleteCalls } = fakePort({
            branches: [
                branch('vanished', 'tip-vanished'),
                branch('measured', 'tip-measured'),
                branch('ordinary', 'tip-ordinary'),
            ],
            pullRequestsFor: () =>
                new Map([
                    ['vanished', [openPr(9, 'tip-elsewhere')]],
                    ['measured', [mergedPr(1, 'tip-measured')]],
                    ['ordinary', [mergedPr(2, 'tip-ordinary')]],
                ]),
            recordedMeasurementRevisions: () => [revision],
            baseBranchTip: () => branch('reference', 'tip-reference'),
            branchHoldsRevision: (candidate) => {
                if (candidate.name === 'vanished') {
                    throw new Error('gh: Not Found (HTTP 404)');
                }
                return candidate.name === 'measured';
            },
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['ordinary']);
        expect(lines).toContain(`kept measured: last remote holder of recorded measurement revision ${revision}`);
        expect(lines.some((line) => line.startsWith('unresolvable measurement revision'))).toBe(false);
    });

    it('does not retain a holder when a surviving branch still holds the recorded revision', () => {
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured'), branch('other', 'tip-other')],
            pullRequestsFor: () =>
                new Map([
                    ['measured', [mergedPr(1, 'tip-measured')]],
                    ['other', [openPr(2, 'tip-other')]],
                ]),
            recordedMeasurementRevisions: () => ['3333333333333333333333333333333333333333'],
            branchHoldsRevision: () => true,
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['measured']);
        expect(lines.some((line) => line.startsWith('kept measured:'))).toBe(false);
    });

    it('does not retain a holder when the recorded revision already reached the protected base branch', () => {
        const { port, deleteCalls } = fakePort({
            branches: [branch('main', 'tip-main'), branch('measured', 'tip-measured')],
            pullRequestsFor: () =>
                new Map([
                    ['main', [mergedPr(1, 'tip-main')]],
                    ['measured', [mergedPr(2, 'tip-measured')]],
                ]),
            recordedMeasurementRevisions: () => ['4444444444444444444444444444444444444444'],
            branchHoldsRevision: (candidate) => candidate.name === 'main' || candidate.name === 'measured',
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['measured']);
        expect(lines.some((line) => line.startsWith('kept measured:'))).toBe(false);
    });

    it('retains every holder when each holder of the recorded revision would itself be deleted', () => {
        const { port, deleteCalls } = fakePort({
            branches: [branch('first', 'tip-first'), branch('second', 'tip-second')],
            pullRequestsFor: () =>
                new Map([
                    ['first', [mergedPr(1, 'tip-first')]],
                    ['second', [mergedPr(2, 'tip-second')]],
                ]),
            recordedMeasurementRevisions: () => ['5555555555555555555555555555555555555555'],
            branchHoldsRevision: () => true,
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(
            'kept first: last remote holder of recorded measurement revision 5555555555555555555555555555555555555555'
        );
        expect(lines).toContain(
            'kept second: last remote holder of recorded measurement revision 5555555555555555555555555555555555555555'
        );
    });

    it('reports a retained measurement holder on a dry run without deleting anything', () => {
        const target = branch('measured', 'tip-measured');
        const { port, deleteCalls } = fakePort({
            branches: [target],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => ['6666666666666666666666666666666666666666'],
            branchHoldsRevision: () => true,
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(dryArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(
            'kept measured: last remote holder of recorded measurement revision 6666666666666666666666666666666666666666'
        );
        expect(lines).toContain('dry run: 0 branches would be deleted; pass --apply to delete');
    });
});

describe('recordedRevisionsInTables', () => {
    it('derives the recorded revisions from the table contents, sorted and deduplicated', () => {
        expect(
            recordedRevisionsInTables([
                JSON.stringify({ sourceRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }),
                JSON.stringify({ sourceRevision: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }),
                JSON.stringify({ sourceRevision: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }),
            ])
        ).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb']);
    });

    it('ignores a table that records no full hexadecimal revision', () => {
        expect(
            recordedRevisionsInTables([
                JSON.stringify({ sourceRevision: 'not-a-revision' }),
                JSON.stringify({ machine: {} }),
            ])
        ).toEqual([]);
    });
});

describe('branchHoldsRevision', () => {
    it('compares the revision against the branch tip on GitHub and accepts ahead or identical', () => {
        const calls: string[][] = [];
        const statuses = ['ahead', 'identical', 'behind', 'diverged'];
        const runner = (args: string[]): string => {
            calls.push(args);
            return statuses[calls.length - 1] ?? '';
        };
        const target = branch('alpha', 'tip-alpha');

        expect(branchHoldsRevision(target, 'revision-sha', runner)).toBe(true);
        expect(branchHoldsRevision(target, 'revision-sha', runner)).toBe(true);
        expect(branchHoldsRevision(target, 'revision-sha', runner)).toBe(false);
        expect(branchHoldsRevision(target, 'revision-sha', runner)).toBe(false);
        expect(calls[0]).toEqual([
            'api',
            `repos/${REQUIRED_REPOSITORY}/compare/revision-sha...tip-alpha`,
            '--jq',
            '.status',
        ]);
    });

    it('propagates a comparison that cannot be answered instead of guessing', () => {
        const runner = (): string => {
            throw new Error('gh: Not Found (HTTP 404)');
        };

        expect(() => branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner)).toThrow(
            'gh: Not Found (HTTP 404)'
        );
    });

    it('propagates an HTTP 404 that carries no resolvable revision, such as a malformed revision name', () => {
        const runner = (): string => {
            throw new Error('gh: Not Found (HTTP 404)');
        };

        expect(() => branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner)).toThrow(
            'gh: Not Found (HTTP 404)'
        );
    });

    it.each<[string, string, string, boolean]>([
        ['gh: unexpected end of JSON input', 'ahead', 'unexpected end of JSON input', true],
        ['gh: Server Error (HTTP 502)', 'identical', 'HTTP 502', true],
        ['read tcp 127.0.0.1: ECONNRESET', 'behind', 'ECONNRESET', false],
    ])(
        'retries transient compare error (%s) and succeeds on retry with %s',
        (errorMessage, retryStatus, _label, expected) => {
            let attempts = 0;
            const sleeps: number[] = [];
            const runner = (): string => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error(errorMessage);
                }
                return retryStatus;
            };

            const result = branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner, {
                retryDelaysMs: [25, 100],
                sleep: (ms) => sleeps.push(ms),
            });

            expect(result).toBe(expected);
            expect(attempts).toBe(2);
            expect(sleeps).toEqual([25]);
        }
    );

    it('recovers after multiple consecutive transient failures within the retry budget', () => {
        let attempts = 0;
        const sleeps: number[] = [];
        const runner = (): string => {
            attempts += 1;
            if (attempts <= 2) {
                throw new Error('gh: unexpected end of JSON input');
            }
            return 'ahead';
        };

        expect(
            branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner, {
                retryDelaysMs: [10, 40],
                sleep: (ms) => sleeps.push(ms),
            })
        ).toBe(true);
        expect(attempts).toBe(3);
        expect(sleeps).toEqual([10, 40]);
    });

    it('fails closed with MeasurementCompareError naming branch, tip, revision, attempts, and cause after exhausting retries', () => {
        const original = new Error('gh: unexpected end of JSON input');
        let attempts = 0;
        const sleeps: number[] = [];
        const runner = (): string => {
            attempts += 1;
            throw original;
        };

        let caught: unknown;
        try {
            branchHoldsRevision(branch('fix/measured', 'abc123tip'), 'deadbeefrev', runner, {
                retryDelaysMs: [15, 60],
                sleep: (ms) => sleeps.push(ms),
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(MeasurementCompareError);
        const err = caught as MeasurementCompareError;
        expect(attempts).toBe(3);
        expect(sleeps).toEqual([15, 60]);
        expect(err.attempts).toBe(3);
        expect(err.branch).toEqual({ name: 'fix/measured', tip: 'abc123tip' });
        expect(err.revision).toBe('deadbeefrev');
        expect(err.cause).toBe(original);
        expect(err.message).toContain('fix/measured');
        expect(err.message).toContain('abc123tip');
        expect(err.message).toContain('deadbeefrev');
        expect(err.message).toContain('3 attempts');
        expect(err.message).toContain('gh: unexpected end of JSON input');
    });

    it('does not retry HTTP 404 and rethrows the original error unchanged', () => {
        const original = new Error('gh: Not Found (HTTP 404)');
        let attempts = 0;
        const sleeps: number[] = [];
        const runner = (): string => {
            attempts += 1;
            throw original;
        };

        let caught: unknown;
        try {
            branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner, {
                retryDelaysMs: [10, 40],
                sleep: (ms) => sleeps.push(ms),
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBe(original);
        expect(attempts).toBe(1);
        expect(sleeps).toEqual([]);
    });

    it('does not retry HTTP 403 rate limit and wraps it in MeasurementCompareError', () => {
        const original = new Error('gh: API rate limit exceeded for installation (HTTP 403)');
        let attempts = 0;
        const sleeps: number[] = [];
        const runner = (): string => {
            attempts += 1;
            throw original;
        };

        let caught: unknown;
        try {
            branchHoldsRevision(branch('alpha', 'tip-alpha'), 'revision-sha', runner, {
                retryDelaysMs: [10, 40],
                sleep: (ms) => sleeps.push(ms),
            });
        } catch (error) {
            caught = error;
        }

        expect(caught).toBeInstanceOf(MeasurementCompareError);
        const err = caught as MeasurementCompareError;
        expect(attempts).toBe(1);
        expect(sleeps).toEqual([]);
        expect(err.attempts).toBe(1);
        expect(err.cause).toBe(original);
        expect(err.message).toContain('alpha');
        expect(err.message).toContain('tip-alpha');
        expect(err.message).toContain('revision-sha');
        expect(err.message).toContain('HTTP 403');
    });

    it('classifies transient vs non-transient compare errors accurately', () => {
        expect(isTransientCompareError(new Error('unexpected end of JSON input'))).toBe(true);
        expect(isTransientCompareError(new Error('unexpected EOF'))).toBe(true);
        expect(isTransientCompareError(new Error('gh: Bad Gateway (HTTP 502)'))).toBe(true);
        expect(isTransientCompareError(new Error('getaddrinfo ENOTFOUND api.github.com'))).toBe(true);
        expect(isTransientCompareError(new Error('socket hang up'))).toBe(true);
        expect(isTransientCompareError(new Error('gh: Not Found (HTTP 404)'))).toBe(false);
        expect(isTransientCompareError(new Error('gh: API rate limit exceeded (HTTP 403)'))).toBe(false);
        expect(isTransientCompareError(new Error('gh: Unauthorized (HTTP 401)'))).toBe(false);
        expect(isTransientCompareError(new Error('gh: Unprocessable Entity (HTTP 422)'))).toBe(false);
        expect(isTransientCompareError('not an error object')).toBe(false);
    });
});

describe('pruneRemoteBranches comparison-failure classification', () => {
    const revision = 'dddddddddddddddddddddddddddddddddddddddd';

    function pruneWithComparisonFailure(failure: (branch: RemoteBranch, revision: string) => boolean): {
        deleteCalls: string[];
        lines: string[];
    } {
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured')],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => [revision],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: failure,
        });
        const { log, lines } = collectingLog();
        expect(() => pruneRemoteBranches(applyArgs(), port, log)).toThrow();
        expect(deleteCalls).toEqual([]);
        expect(lines).not.toContain(`unresolvable measurement revision ${revision}: no remote branch holds it`);
        return { deleteCalls, lines };
    }

    it('refuses the run on a rate limit rather than treating an unknown reachability answer as gone', () => {
        expect(
            pruneWithComparisonFailure(() => {
                throw new Error('gh: API rate limit exceeded for installation (HTTP 403)');
            }).deleteCalls
        ).toEqual([]);
    });

    it('refuses the run on a server fault or a gateway response', () => {
        pruneWithComparisonFailure(() => {
            throw new Error('gh: Server Error (HTTP 502)');
        });
        pruneWithComparisonFailure(() => {
            throw new Error('gh: Bad Gateway (HTTP 504)');
        });
    });

    it('refuses the run on a network failure or an unparsable response', () => {
        pruneWithComparisonFailure(() => {
            throw new Error('getaddrinfo ENOTFOUND api.github.com');
        });
        pruneWithComparisonFailure(() => {
            throw new Error('gh: unexpected end of JSON input');
        });
    });

    it('refuses the run when only the base comparison cannot be answered, so an unproven revision is never skipped', () => {
        // A 404 on every listed branch is not proof on its own: if the independent base comparison
        // fails for any other reason, reachability is unknown and the run must still refuse.
        pruneWithComparisonFailure((candidate) => {
            if (candidate.name === 'main') {
                throw new Error('gh: Server Error (HTTP 502)');
            }
            throw new Error('gh: Not Found (HTTP 404)');
        });
    });

    it('wraps candidate, unnamed, and base compare failures with branch, tip, revision, and cause without deleting', () => {
        const original = new Error('unexpected end of JSON input');
        const cases: Array<{
            label: string;
            branches: RemoteBranch[];
            pullRequests: Map<string, BranchPullRequest[]>;
            expectedBranch: string;
            expectedTip: string;
            failOn: (candidate: RemoteBranch) => boolean;
        }> = [
            {
                label: 'candidate branch',
                branches: [branch('measured', 'tip-measured')],
                pullRequests: new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
                expectedBranch: 'measured',
                expectedTip: 'tip-measured',
                failOn: (candidate) => candidate.name === 'measured',
            },
            {
                label: 'unnamed branch',
                branches: [branch('measured', 'tip-measured'), branch('other', 'tip-other')],
                pullRequests: new Map([
                    ['measured', [mergedPr(1, 'tip-measured')]],
                    ['other', [openPr(2, 'tip-other')]],
                ]),
                expectedBranch: 'other',
                expectedTip: 'tip-other',
                failOn: (candidate) => candidate.name === 'other',
            },
            {
                label: 'base branch',
                branches: [branch('measured', 'tip-measured')],
                pullRequests: new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
                expectedBranch: 'main',
                expectedTip: 'tip-main',
                failOn: (candidate) => candidate.name === 'main',
            },
        ];

        for (const testCase of cases) {
            const { port, deleteCalls } = fakePort({
                branches: testCase.branches,
                pullRequestsFor: () => testCase.pullRequests,
                recordedMeasurementRevisions: () => [revision],
                baseBranchTip: () => branch('main', 'tip-main'),
                branchHoldsRevision: (candidate) => {
                    if (testCase.failOn(candidate)) {
                        throw original;
                    }
                    if (testCase.label === 'base branch') {
                        throw new Error('gh: Not Found (HTTP 404)');
                    }
                    return testCase.label === 'unnamed branch';
                },
            });
            const { log, lines } = collectingLog();
            let caught: unknown;
            try {
                pruneRemoteBranches(applyArgs(), port, log);
            } catch (error) {
                caught = error;
            }
            expect(caught, testCase.label).toBeInstanceOf(MeasurementCompareError);
            const err = caught as MeasurementCompareError;
            expect(err.branch, testCase.label).toEqual({ name: testCase.expectedBranch, tip: testCase.expectedTip });
            expect(err.revision, testCase.label).toBe(revision);
            expect(err.cause, testCase.label).toBe(original);
            expect(err.message, testCase.label).toContain(testCase.expectedBranch);
            expect(err.message, testCase.label).toContain(testCase.expectedTip);
            expect(err.message, testCase.label).toContain(revision);
            expect(err.message, testCase.label).toContain('unexpected end of JSON input');
            expect(deleteCalls, testCase.label).toEqual([]);
            expect(
                lines.some((line) => line.startsWith('spent: ')),
                testCase.label
            ).toBe(false);
        }
    });

    it('does not double-wrap an existing MeasurementCompareError thrown by port.branchHoldsRevision', () => {
        const innerCause = new Error('gh: unexpected end of JSON input');
        const prewrapped = new MeasurementCompareError(branch('measured', 'tip-measured'), revision, innerCause, 3);
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured')],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => [revision],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: () => {
                throw prewrapped;
            },
        });
        const { log, lines } = collectingLog();

        let caught: unknown;
        try {
            pruneRemoteBranches(applyArgs(), port, log);
        } catch (error) {
            caught = error;
        }

        expect(caught).toBe(prewrapped);
        expect((caught as MeasurementCompareError).cause).toBe(innerCause);
        expect((caught as MeasurementCompareError).attempts).toBe(3);
        expect(deleteCalls).toEqual([]);
        expect(lines.some((line) => line.startsWith('spent: '))).toBe(false);
    });

    it('never misclassifies a MeasurementCompareError containing HTTP 404 as an unresolvable revision on candidate or base branch', () => {
        const candidateError = new MeasurementCompareError(
            branch('measured', 'tip-measured'),
            revision,
            'upstream HTTP 404'
        );
        const baseError = new MeasurementCompareError(branch('main', 'tip-main'), revision, 'upstream HTTP 404');

        expect(isUnresolvableRevisionError(candidateError)).toBe(false);
        expect(isUnresolvableRevisionError(baseError)).toBe(false);

        const cases: Array<{ label: string; error: MeasurementCompareError; onBase: boolean }> = [
            { label: 'candidate branch', error: candidateError, onBase: false },
            { label: 'base branch', error: baseError, onBase: true },
        ];

        for (const testCase of cases) {
            const { port, deleteCalls } = fakePort({
                branches: [branch('measured', 'tip-measured')],
                pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
                recordedMeasurementRevisions: () => [revision],
                baseBranchTip: () => branch('main', 'tip-main'),
                branchHoldsRevision: (candidate) => {
                    if (testCase.onBase) {
                        if (candidate.name === 'main') {
                            throw testCase.error;
                        }
                        throw new Error('gh: Not Found (HTTP 404)');
                    }
                    throw testCase.error;
                },
            });
            const { log, lines } = collectingLog();
            let caught: unknown;
            try {
                pruneRemoteBranches(applyArgs(), port, log);
            } catch (error) {
                caught = error;
            }
            expect(caught, testCase.label).toBe(testCase.error);
            expect(deleteCalls, testCase.label).toEqual([]);
            expect(
                lines.some((line) => line.startsWith('unresolvable measurement revision')),
                testCase.label
            ).toBe(false);
        }
    });

    it('refuses the run on an HTTP 404 for a revision that is not full hexadecimal, so a malformed name never reads as gone', () => {
        const { port, deleteCalls } = fakePort({
            branches: [branch('measured', 'tip-measured')],
            pullRequestsFor: () => new Map([['measured', [mergedPr(1, 'tip-measured')]]]),
            recordedMeasurementRevisions: () => ['revision-sha'],
            baseBranchTip: () => branch('main', 'tip-main'),
            branchHoldsRevision: () => {
                throw new Error('gh: Not Found (HTTP 404)');
            },
        });
        const { log, lines } = collectingLog();
        expect(() => pruneRemoteBranches(applyArgs(), port, log)).toThrow('gh: Not Found (HTTP 404)');
        expect(deleteCalls).toEqual([]);
        expect(lines).not.toContain('unresolvable measurement revision revision-sha: no remote branch holds it');
    });
});

describe('deleteRemoteBranch', () => {
    const repositoryId = 'R_kgDOexample';
    const target = branch('feature/my branch', 'c'.repeat(40));
    const updated = JSON.stringify({ data: { updateRefs: { clientMutationId: null } } });

    it('deletes through updateRefs only while the ref still points at the classified tip', () => {
        const calls: string[][] = [];
        const runner = (args: string[]): string => {
            calls.push(args);
            return updated;
        };
        const outcome = deleteRemoteBranch(target, repositoryId, runner, () => {
            throw new Error('a successful delete reads no tip');
        });

        expect(outcome).toBe('deleted');
        expect(calls).toHaveLength(1);
        const call = calls[0] ?? [];
        expect(call.slice(0, 2)).toEqual(['api', 'graphql']);
        const query = call.find((arg) => arg.startsWith('query=')) ?? '';
        expect(query).toContain(
            'updateRefs(input:{repositoryId:$repositoryId,refUpdates:[{name:$name,beforeOid:$beforeOid,afterOid:$afterOid,force:false}]})'
        );
        expect(call).toEqual(
            expect.arrayContaining([
                `repositoryId=${repositoryId}`,
                'name=refs/heads/feature/my branch',
                `beforeOid=${'c'.repeat(40)}`,
                `afterOid=${'0'.repeat(40)}`,
            ])
        );
        expect(call.join(' ')).not.toContain('DELETE');
    });

    it('answers already-gone when the refused update left no ref', () => {
        const runner = (): string => {
            throw new Error('gh: Reference cannot be updated');
        };
        expect(deleteRemoteBranch(target, repositoryId, runner, () => undefined)).toBe('already-gone');
    });

    it('answers moved, not deleted, when the refused update left the ref on another tip', () => {
        const runner = (): string => {
            throw new Error('gh: Reference cannot be updated');
        };
        expect(deleteRemoteBranch(target, repositoryId, runner, () => 'd'.repeat(40))).toBe('moved');
    });

    it('rethrows, naming the branch and keeping the cause, when the ref still holds the tip it refused to delete', () => {
        const original = new Error('gh: Resource not accessible by integration (HTTP 403)');
        const runner = (): string => {
            throw original;
        };
        let caught: unknown;
        try {
            deleteRemoteBranch(target, repositoryId, runner, () => target.tip);
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect((caught as Error).message).toContain('feature/my branch');
        expect((caught as Error).cause).toBe(original);
    });

    it('treats a GraphQL error envelope as a refused update', () => {
        const runner = (): string => JSON.stringify({ data: null, errors: [{ message: 'stale' }] });
        expect(deleteRemoteBranch(target, repositoryId, runner, () => 'd'.repeat(40))).toBe('moved');
    });
});

describe('pruneRemoteBranches retained classes', () => {
    it('reports closed-unmerged and other-base tips as unmerged and never deletes them', () => {
        const master = new Map<string, BranchPullRequest[]>([
            ['closed', [closedPr(1, 'tc')]],
            ['child', [mergedPr(2, 'td', 'fix/parent')]],
            ['landed', [mergedPr(3, 'te')]],
        ]);
        const { port, deleteCalls } = fakePort({
            branches: [branch('closed', 'tc'), branch('child', 'td'), branch('landed', 'te')],
            pullRequestsFor: (names) => mapFor(master, names),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['landed']);
        expect(lines).toContain('unmerged: 2');
        expect(lines).toEqual(expect.arrayContaining(['unmerged:', '  closed', '  child']));
    });

    it('keeps a branch whose ref moved between re-check and delete out of the deleted count', () => {
        const { port, deleteCalls } = fakePort({
            branches: threeSpentBranches,
            pullRequestsFor: (names) => mapFor(threeSpentMaster(), names),
            deleteBranch: (name) => (name === 'beta' ? 'moved' : 'deleted'),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['alpha', 'beta', 'gamma']);
        expect(lines).toContain('kept beta: moved at delete');
        expect(lines).toContain('deleted 2, already gone 0, kept at re-check 1, remaining spent 0');
    });
});

describe('runPruneRemoteBranchesCli launcher binding', () => {
    const launcherEnv = {
        SOURDAW_TRUSTED_PRIMARY_ROOT: '/primary',
        SOURDAW_TRUSTED_ORIGIN_COMMIT: 'a'.repeat(40),
        SOURDAW_TRUSTED_GIT_PATH: '/usr/bin/git',
        SOURDAW_TRUSTED_GH_PATH: '/usr/bin/gh',
    };

    it('accepts the runtime the launcher hands it', () => {
        expect(trustedPruneRuntime(launcherEnv)).toEqual({ primaryRoot: '/primary', originCommit: 'a'.repeat(40) });
    });

    it.each([
        ['no launcher environment', {}],
        ['a relative primary root', { ...launcherEnv, SOURDAW_TRUSTED_PRIMARY_ROOT: 'primary' }],
        ['a non-commit pin', { ...launcherEnv, SOURDAW_TRUSTED_ORIGIN_COMMIT: 'main' }],
        ['an unfrozen git', { ...launcherEnv, SOURDAW_TRUSTED_GIT_PATH: 'git' }],
        ['an unfrozen gh', { ...launcherEnv, SOURDAW_TRUSTED_GH_PATH: undefined }],
    ])('refuses %s before authenticating', async (_label, env) => {
        await expect(runPruneRemoteBranchesCli(['--apply'], env)).rejects.toThrow(
            'branch:prune must run through the protected primary checkout launcher'
        );
    });
});

describe('ledger-measurement branches', () => {
    const HEAD = 'b'.repeat(40);
    const MOVED_HEAD = 'f'.repeat(40);
    const MAIN = 'c'.repeat(40);
    const OLD_MAIN = 'd'.repeat(40);
    const CURRENT = `ledger-measurement/${HEAD}/${MAIN}`;
    const OLD = `ledger-measurement/${HEAD}/${OLD_MAIN}`;

    function ledgerPort(input: {
        branches: RemoteBranch[];
        openHeads?: string[];
        openComplete?: boolean;
        live?: string[][];
    }) {
        const liveReads = input.live?.slice() ?? [[]];
        const queried: string[][] = [];
        const fake = fakePort({
            branches: [branch('main', MAIN), ...input.branches],
            pullRequestsFor: (names) => {
                queried.push(names);
                return new Map();
            },
            openPullRequestHeads: () => ({ heads: input.openHeads ?? [HEAD], complete: input.openComplete ?? true }),
            liveLedgerMeasurementBranches: () => (liveReads.length > 1 ? liveReads.shift() : liveReads[0]) ?? [],
        });
        return { ...fake, queried };
    }

    it('deletes the branch of a head whose pull request closed unmerged', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(CURRENT, MAIN)], openHeads: [] });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([CURRENT]);
        expect(lines).toContain(`stale ${CURRENT}: head ${HEAD} is the head of no open pull request`);
    });

    it('deletes the branch of a head its pull request moved past', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(CURRENT, MAIN)], openHeads: [MOVED_HEAD] });

        expect(pruneRemoteBranches(applyArgs(), port, collectingLog().log)).toBe(0);

        expect(deleteCalls).toEqual([CURRENT]);
    });

    it('deletes the branch of an open head measured on a main that is no longer current', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(OLD, OLD_MAIN), branch(CURRENT, MAIN)] });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([OLD]);
        expect(lines).toContain(`stale ${OLD}: main ${OLD_MAIN} is not current main ${MAIN}`);
        expect(lines).toContain(`kept ${CURRENT}: ledger measurement still current or running`);
    });

    it('keeps a stale branch whose run is queued or in progress', () => {
        const { port, deleteCalls } = ledgerPort({
            branches: [branch(OLD, OLD_MAIN)],
            openHeads: [],
            live: [[OLD]],
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(dryArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${OLD}: ledger measurement still current or running`);
        expect(lines.some((line) => line.startsWith(`stale ${OLD}`))).toBe(false);
    });

    it('keeps a stale branch whose run started between the plan and the delete', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(OLD, OLD_MAIN)], live: [[], [OLD]] });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${OLD}: a ledger measurement started at re-check`);
    });

    it('keeps every measurement branch when open pull requests are not fully listed', () => {
        const { port, deleteCalls } = ledgerPort({
            branches: [branch(OLD, OLD_MAIN)],
            openHeads: [],
            openComplete: false,
        });

        expect(pruneRemoteBranches(applyArgs(), port, collectingLog().log)).toBe(0);

        expect(deleteCalls).toEqual([]);
    });

    it('keeps every measurement branch when a live listing stops short of its total', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(OLD, OLD_MAIN)], openHeads: [] });
        port.liveLedgerMeasurementBranches = () =>
            listLiveLedgerMeasurementBranches(
                () => JSON.stringify([{ total_count: 1001, workflow_runs: [] }]),
                'ledger-measurement.yml'
            );
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('kept 1 ledger-measurement branches: open pull requests or live runs not fully listed');
    });

    it('keeps every measurement branch when live runs cannot be listed', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(OLD, OLD_MAIN)], openHeads: [] });
        port.liveLedgerMeasurementBranches = () => {
            throw new Error('HTTP 502');
        };

        expect(pruneRemoteBranches(applyArgs(), port, collectingLog().log)).toBe(0);

        expect(deleteCalls).toEqual([]);
    });

    it('deletes nothing on a dry run', () => {
        const { port, deleteCalls } = ledgerPort({ branches: [branch(OLD, OLD_MAIN)], openHeads: [] });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(dryArgs(), port, log)).toBe(0);

        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('dry run: 1 stale ledger-measurement branches would be deleted');
    });

    it.each([
        ['a name with a non-commit segment', `ledger-measurement/${HEAD}/notes`],
        ['a short head', `ledger-measurement/${HEAD.slice(1)}/${OLD_MAIN}`],
        ['a nested name', `ledger-measurement/${HEAD}/${OLD_MAIN}/x`],
        ['another prefix', `ledger-measurements/${HEAD}/${OLD_MAIN}`],
    ])('never applies the rule to %s outside the family', (_label, name) => {
        const { port, deleteCalls, queried } = ledgerPort({ branches: [branch(name, OLD_MAIN)], openHeads: [] });

        expect(pruneRemoteBranches(applyArgs(), port, collectingLog().log)).toBe(0);

        expect(deleteCalls).toEqual([]);
        expect(queried.flat()).toContain(name);
    });
});

describe('live ledger-measurement run listing', () => {
    it('reads every not-yet-completed status of the measurement workflow and returns their branches', () => {
        const paths: string[] = [];
        const branches = listLiveLedgerMeasurementBranches((args) => {
            const path = args.at(-1) ?? '';
            paths.push(path);
            const status = /status=([a-z_]+)/u.exec(path)?.[1] ?? '';
            return JSON.stringify([
                { total_count: 1, workflow_runs: [{ head_branch: `ledger-measurement/${status}` }] },
            ]);
        }, 'ledger-measurement.yml');

        expect(paths).toEqual(
            ['requested', 'pending', 'waiting', 'queued', 'in_progress'].map(
                (status) =>
                    `repos/${REQUIRED_REPOSITORY}/actions/workflows/ledger-measurement.yml/runs?status=${status}&per_page=100`
            )
        );
        expect(branches).toContain('ledger-measurement/queued');
        expect(branches).toContain('ledger-measurement/in_progress');
    });

    it('refuses a listing it cannot read', () => {
        expect(() => listLiveLedgerMeasurementBranches(() => JSON.stringify({}), 'ledger-measurement.yml')).toThrow(
            'invalid requested ledger measurement run listing'
        );
    });

    it.each<[string, unknown, string]>([
        [
            'stops short of its total, as at GitHub’s result cap',
            [{ total_count: 1001, workflow_runs: [{ head_branch: 'ledger-measurement/a' }] }],
            'requested ledger measurement run listing is incomplete: 1 of 1001 run(s) read',
        ],
        [
            'changes its total between pages',
            [
                { total_count: 2, workflow_runs: [{ head_branch: 'ledger-measurement/a' }] },
                { total_count: 3, workflow_runs: [{ head_branch: 'ledger-measurement/b' }] },
            ],
            'requested ledger measurement run listing changed while it was read',
        ],
        [
            'carries no total',
            [{ workflow_runs: [{ head_branch: 'ledger-measurement/a' }] }],
            'invalid requested ledger measurement run listing',
        ],
        [
            'holds a run that names no branch',
            [{ total_count: 1, workflow_runs: [{ head_branch: null }] }],
            'invalid requested ledger measurement run listing: a run names no branch',
        ],
    ])('refuses a live listing that %s', (_label, pages, message) => {
        expect(() => listLiveLedgerMeasurementBranches(() => JSON.stringify(pages), 'ledger-measurement.yml')).toThrow(
            message
        );
    });
});

describe('fetchRetainedPullHead', () => {
    const SHA = 'fd36ca3f44dc2642a6821adc08b8688eba53a739';

    it('reads the retained final head over REST', () => {
        const calls: string[][] = [];
        const head = fetchRetainedPullHead(8050, (args) => {
            calls.push(args);
            return SHA;
        });
        expect(head).toBe(SHA);
        expect(calls).toEqual([['api', `repos/${REQUIRED_REPOSITORY}/git/ref/pull/8050/head`, '--jq', '.object.sha']]);
    });

    it('answers undefined when GitHub has no such ref', () => {
        const missing = (): string => {
            throw new Error('gh: Not Found (HTTP 404)');
        };
        expect(fetchRetainedPullHead(8050, missing)).toBeUndefined();
    });

    it('rethrows any failure other than a 404 so the branch is kept as unproven', () => {
        const down = (): string => {
            throw new Error('gh: Bad Gateway (HTTP 502)');
        };
        expect(() => fetchRetainedPullHead(8050, down)).toThrow('HTTP 502');
    });

    it('refuses an answer that is not an object id', () => {
        expect(() => fetchRetainedPullHead(8050, () => 'null')).toThrow('invalid retained head response for #8050');
    });
});

describe('superseded branches', () => {
    const TIP = 'fd36ca3f44dc2642a6821adc08b8688eba53a739';
    const NAME = 'fix/8050/stale';
    const MAIN = branch('main', 'tip-main');

    function receiptComment(replacement = 8552, overrides: Partial<IssueComment> = {}, head?: string): IssueComment {
        return {
            body: head === undefined ? `Superseded by #${replacement}.` : `Superseded by #${replacement} at ${head}.`,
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

    function evidence(overrides: Partial<SupersessionEvidencePort> = {}): Partial<SupersessionEvidencePort> {
        return {
            comments: () => [receiptComment(8552, {}, TIP)],
            stateEvents: () => [stateEvent('closed')],
            replacement: (number) => ({
                number,
                state: 'MERGED',
                baseRefName: 'main',
                mergedAt: '2026-08-16T00:00:00Z',
            }),
            retainedPullHead: () => TIP,
            ...overrides,
        };
    }

    /** Evidence that would prove supersession, naming every read made of it. */
    function recordingEvidence(reads: string[]): Partial<SupersessionEvidencePort> {
        return evidence({
            comments: () => {
                reads.push('comments');
                return [receiptComment(8552, {}, TIP)];
            },
            stateEvents: () => {
                reads.push('stateEvents');
                return [stateEvent('closed')];
            },
            replacement: (number) => {
                reads.push('replacement');
                return { number, state: 'MERGED', baseRefName: 'main', mergedAt: '2026-08-16T00:00:00Z' };
            },
            retainedPullHead: () => {
                reads.push('retainedPullHead');
                return TIP;
            },
        });
    }

    function world(
        supersession: Partial<SupersessionEvidencePort>,
        extra: Partial<FakePortInput> = {},
        pullRequests: BranchPullRequest[] = [closedPr(8050, TIP)]
    ) {
        return fakePort({
            branches: [MAIN, branch(NAME, TIP)],
            pullRequestsFor: (names) => new Map(names.map((name) => [name, name === NAME ? pullRequests : []])),
            supersession,
            ...extra,
        });
    }

    function keptUnproven(lines: string[]): string[] {
        return lines.filter((line) => line.startsWith(`kept ${NAME}: supersession unproven`));
    }

    it('plans the branch of a superseded pull request on a dry run without deleting it', () => {
        const { port, deleteCalls } = world(evidence());
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(dryArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('superseded: 1');
        expect(lines).toContain(`superseded ${NAME} fd36ca3f4 #8050 by #8552`);
        expect(lines).toContain('dry run: 1 branches would be deleted; pass --apply to delete');
    });

    it('deletes it on apply through the guarded delete with exactly the classified name and tip', () => {
        const { port, deletedBranches } = world(evidence());
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deletedBranches).toEqual([{ name: NAME, tip: TIP }]);
        expect(lines).toContain(`deleted ${NAME} (fd36ca3f4, #8050 superseded by #8552)`);
        expect(lines).toContain('deleted 1, already gone 0, kept at re-check 0, remaining spent 0');
    });

    it.each<[string, Partial<SupersessionEvidencePort>]>([
        ['no receipt', { comments: () => [] }],
        ['the canonical text from a user account', { comments: () => [receiptComment(8552, { authorType: 'User' })] }],
        [
            'the canonical text from a bot with another node id',
            { comments: () => [receiptComment(8552, { authorNodeId: REVIEWER_BOT_NODE_ID })] },
        ],
        ['text without the final period', { comments: () => [receiptComment(8552, { body: 'Superseded by #8552' })] }],
        [
            'text with a lowercase first letter',
            { comments: () => [receiptComment(8552, { body: 'superseded by #8552.' })] },
        ],
        [
            'text with trailing words',
            { comments: () => [receiptComment(8552, { body: 'Superseded by #8552. thanks' })] },
        ],
        ['two canonical receipts', { comments: () => [receiptComment(8552), receiptComment(8553)] }],
        [
            'a replacement that is open',
            { replacement: (number) => ({ number, state: 'OPEN', baseRefName: 'main', mergedAt: null }) },
        ],
        [
            'a replacement that is open yet carries a merge time',
            {
                replacement: (number) => ({
                    number,
                    state: 'OPEN',
                    baseRefName: 'main',
                    mergedAt: '2026-08-16T00:00:00Z',
                }),
            },
        ],
        [
            'a replacement closed unmerged',
            { replacement: (number) => ({ number, state: 'CLOSED', baseRefName: 'main', mergedAt: null }) },
        ],
        [
            'a replacement merged into another base',
            {
                replacement: (number) => ({
                    number,
                    state: 'MERGED',
                    baseRefName: 'fix/parent',
                    mergedAt: '2026-08-16T00:00:00Z',
                }),
            },
        ],
        ['a replacement that is the pull request itself', { comments: () => [receiptComment(8050, {}, TIP)] }],
        ['a head-bound receipt for another commit', { comments: () => [receiptComment(8552, {}, 'b'.repeat(40))] }],
        [
            'a close by a human user',
            { stateEvents: () => [stateEvent('closed', { actorType: 'User', actorNodeId: 'U_human' })] },
        ],
        [
            'a close by a foreign bot',
            { stateEvents: () => [stateEvent('closed', { actorNodeId: REVIEWER_BOT_NODE_ID })] },
        ],
        ['no close event at or after the receipt', { stateEvents: () => [] }],
        [
            'a close only before the receipt',
            { stateEvents: () => [stateEvent('closed', { createdAt: '2026-08-14T23:59:59Z' })] },
        ],
        ['an unreadable close time', { stateEvents: () => [stateEvent('closed', { createdAt: null })] }],
        [
            'duplicate close events at or after the receipt',
            {
                stateEvents: () => [
                    stateEvent('closed', { createdAt: '2026-08-15T00:00:00Z' }),
                    stateEvent('closed', { createdAt: '2026-08-15T00:00:01Z' }),
                ],
            },
        ],
        [
            'a reopen after the receipt',
            {
                stateEvents: () => [
                    stateEvent('reopened', { createdAt: '2026-08-15T00:00:01Z' }),
                    stateEvent('closed'),
                ],
            },
        ],
        [
            'an unreadable reopen time',
            { stateEvents: () => [stateEvent('reopened', { createdAt: '' }), stateEvent('closed')] },
        ],
        ['no retained head', { retainedPullHead: () => undefined }],
        ['a retained head at another commit', { retainedPullHead: () => 'a'.repeat(40) }],
    ])('keeps the branch when the proof has %s', (_label, overrides) => {
        const { port, deleteCalls } = world(evidence(overrides));
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain('unmerged: 1');
        expect(lines).toContain('superseded: 0');
        expect(keptUnproven(lines)).toHaveLength(1);
    });

    it('reads no supersession evidence for an unmerged branch the run did not name', () => {
        const otherTip = 'c'.repeat(40);
        const asked: number[] = [];
        const { port, deleteCalls } = fakePort({
            branches: [MAIN, branch(NAME, TIP), branch('fix/other', otherTip)],
            pullRequestsFor: () =>
                new Map([
                    [NAME, [closedPr(8050, TIP)]],
                    ['fix/other', [closedPr(8051, otherTip)]],
                ]),
            supersession: evidence({
                comments: (number) => {
                    asked.push(number);
                    return [receiptComment()];
                },
            }),
        });
        const { log } = collectingLog();

        expect(pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', NAME]), port, log)).toBe(0);
        expect(deleteCalls).toEqual([NAME]);
        expect(asked).toContain(8050);
        expect(asked).not.toContain(8051);
    });

    it('keeps the branch and carries on when an evidence read throws', () => {
        const { port, deleteCalls } = fakePort({
            branches: [MAIN, branch(NAME, TIP), branch('fix/done', 'tip-done')],
            pullRequestsFor: (names) =>
                new Map(names.map((name) => [name, name === NAME ? [closedPr(8050, TIP)] : [mergedPr(7, 'tip-done')]])),
            supersession: evidence({
                comments: () => {
                    throw new Error('rate limited');
                },
            }),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual(['fix/done']);
        expect(lines).toContain(`kept ${NAME}: supersession unproven (rate limited)`);
    });

    it('keeps the branch when only the retained-head read throws', () => {
        const { port, deleteCalls } = world(
            evidence({
                retainedPullHead: () => {
                    throw new Error('HTTP 502');
                },
            })
        );
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: supersession unproven (HTTP 502)`);
    });

    it('does not ask for evidence of a closed pull request that is not on main or of two of them', () => {
        const otherBase: BranchPullRequest = { number: 8050, state: 'CLOSED', headRefOid: TIP, baseRefName: 'fix/p' };
        for (const pullRequests of [[otherBase], [closedPr(8050, TIP), closedPr(8051, TIP)]]) {
            const reads: string[] = [];
            const { port, deleteCalls } = world(recordingEvidence(reads), {}, pullRequests);
            const { log, lines } = collectingLog();

            expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
            expect(reads).toEqual([]);
            expect(deleteCalls).toEqual([]);
            expect(lines).toContain('unmerged: 1');
        }
    });

    it('lets a merged pull request win: the branch is spent and no receipt is read', () => {
        const reads: string[] = [];
        const { port, deletedBranches } = world(recordingEvidence(reads), {}, [
            closedPr(8050, TIP),
            mergedPr(9000, TIP),
        ]);
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(reads).toEqual([]);
        expect(deletedBranches).toEqual([{ name: NAME, tip: TIP }]);
        expect(lines).toContain(`deleted ${NAME} (fd36ca3f4, #9000 MERGED)`);
    });

    it('keeps it at re-check when the branch moved between plan and apply', () => {
        let reads = 0;
        const { port, deleteCalls } = world(evidence(), {
            branchTip: () => (reads++ === 0 ? 'b'.repeat(40) : TIP),
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: moved at re-check`);
    });

    it('keeps it at re-check when the evidence no longer holds at the same tip', () => {
        let reads = 0;
        const { port, deleteCalls } = world(evidence({ retainedPullHead: () => (reads++ === 0 ? TIP : undefined) }));
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: unmerged at re-check`);
    });

    it('keeps it at re-check when the receipt that proved it at plan time is gone', () => {
        let reads = 0;
        const { port, deleteCalls } = world(evidence({ comments: () => (reads++ === 0 ? [receiptComment()] : []) }));
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: unmerged at re-check`);
    });

    it('still accepts a historical unbound receipt closed by the author App with no later reopen', () => {
        const { port, deletedBranches } = world(evidence({ comments: () => [receiptComment(8552)] }));
        const { log } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deletedBranches).toEqual([{ name: NAME, tip: TIP }]);
    });

    it('still proves and deletes the branch when an author-bot lookalike sits beside the one canonical receipt', () => {
        // A lookalike must not be counted, or it would read as a second receipt and keep the branch.
        const lookalike = receiptComment(8552, { body: 'Superseded by #8552' });
        const { port, deletedBranches } = world(evidence({ comments: () => [receiptComment(), lookalike] }));
        const { log } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deletedBranches).toEqual([{ name: NAME, tip: TIP }]);
    });

    it('keeps it when an open pull request is based on it, at plan time and at re-check', () => {
        const planned = world(evidence(), {
            baseDependentsFor: (names) => new Map(names.map((name) => [name, [openPr(9, 'child')]])),
        });
        const { log, lines } = collectingLog();
        expect(pruneRemoteBranches(applyArgs(), planned.port, log)).toBe(0);
        expect(planned.deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: open base-dependent pull request #9`);

        let reads = 0;
        const rechecked = world(evidence(), {
            baseDependentsFor: (names) => {
                const children = reads === 0 ? [] : [openPr(10, 'child')];
                reads += 1;
                return new Map(names.map((name) => [name, children]));
            },
        });
        const second = collectingLog();
        expect(pruneRemoteBranches(applyArgs(), rechecked.port, second.log)).toBe(0);
        expect(rechecked.deleteCalls).toEqual([]);
        expect(second.lines).toContain(`kept ${NAME}: open base-dependent pull request #10 at re-check`);
    });

    it('keeps the last remote holder of a recorded measurement revision even though it is only superseded', () => {
        // The Gate resolves a recorded revision by SHA; deleting its last holder breaks main for everyone.
        const revision = '1111111111111111111111111111111111111111';
        const { port, deleteCalls } = world(evidence(), {
            recordedMeasurementRevisions: () => [revision],
            branchHoldsRevision: (candidate, held) => candidate.name === NAME && held === revision,
        });
        const { log, lines } = collectingLog();

        expect(pruneRemoteBranches(applyArgs(), port, log)).toBe(0);
        expect(deleteCalls).toEqual([]);
        expect(lines).toContain(`kept ${NAME}: last remote holder of recorded measurement revision ${revision}`);
    });

    describe('when two closed branches are the only holders of a recorded revision', () => {
        const revision = '1111111111111111111111111111111111111111';
        const otherTip = 'c'.repeat(40);

        function holderWorld(remote: RemoteBranch[], overrides: Partial<FakePortInput> = {}) {
            return fakePort({
                branches: remote,
                pullRequestsFor: () =>
                    new Map([
                        [NAME, [closedPr(8050, TIP)]],
                        ['fix/other', [closedPr(8051, otherTip)]],
                    ]),
                recordedMeasurementRevisions: () => [revision],
                branchHoldsRevision: (candidate) => candidate.name !== 'main',
                supersession: evidence({
                    comments: () => [receiptComment()],
                    retainedPullHead: (number) => (number === 8050 ? TIP : otherTip),
                }),
                ...overrides,
            });
        }

        function remoteHolders(): RemoteBranch[] {
            return [MAIN, branch(NAME, TIP), branch('fix/other', otherTip)];
        }

        const namedArgs = parsePruneRemoteBranchesArgs(['--apply', '--branch', NAME]);

        it('keeps both when each is named by its own run', () => {
            const remote = remoteHolders();
            function runNamed(name: string, beforeDelete: () => void): void {
                const { port } = holderWorld(remote, {
                    deleteBranch: (deleted) => {
                        beforeDelete();
                        remote.splice(
                            remote.findIndex((candidate) => candidate.name === deleted),
                            1
                        );
                        return 'deleted';
                    },
                });
                pruneRemoteBranches(
                    parsePruneRemoteBranchesArgs(['--apply', '--branch', name]),
                    port,
                    collectingLog().log
                );
            }

            // The nested start is the overlap a regressed guard loses to; a kept branch never starts it.
            runNamed(NAME, () => runNamed('fix/other', () => undefined));
            runNamed('fix/other', () => undefined);

            expect(remote.map((candidate) => candidate.name)).toEqual(['main', NAME, 'fix/other']);
        });

        it('keeps the named branch when the unnamed holder is proven superseded', () => {
            const { port, deleteCalls } = holderWorld(remoteHolders());
            const { log, lines } = collectingLog();

            expect(pruneRemoteBranches(namedArgs, port, log)).toBe(0);
            expect(deleteCalls).toEqual([]);
            expect(lines).toContain(`kept ${NAME}: last remote holder of recorded measurement revision ${revision}`);
        });

        it('deletes the named branch when the unnamed holder closed without a receipt', () => {
            const { port, deleteCalls } = holderWorld(remoteHolders(), {
                supersession: evidence({ comments: (number) => (number === 8050 ? [receiptComment()] : []) }),
            });

            expect(pruneRemoteBranches(namedArgs, port, collectingLog().log)).toBe(0);
            expect(deleteCalls).toEqual([NAME]);
        });

        it('does not count a branch already kept for one revision as a survivor for the next', () => {
            const secondRevision = '2222222222222222222222222222222222222222';
            const tipA = 'a'.repeat(40);
            const tipB = 'b'.repeat(40);
            const tips = new Map([
                [8050, tipA],
                [8051, tipB],
                [8053, otherTip],
            ]);
            const remote = [MAIN, branch('fix/a', tipA), branch('fix/b', tipB), branch('fix/c', otherTip)];
            const { port, deleteCalls } = holderWorld(remote, {
                pullRequestsFor: () =>
                    new Map([
                        ['fix/a', [closedPr(8050, tipA)]],
                        ['fix/b', [closedPr(8051, tipB)]],
                        ['fix/c', [closedPr(8053, otherTip)]],
                    ]),
                recordedMeasurementRevisions: () => [revision, secondRevision],
                branchHoldsRevision: (candidate, held) =>
                    candidate.name === 'fix/a' || candidate.name === (held === revision ? 'fix/b' : 'fix/c'),
                supersession: evidence({ retainedPullHead: (number) => tips.get(number) }),
            });
            const args = parsePruneRemoteBranchesArgs(['--apply', '--branch', 'fix/a', '--branch', 'fix/c']);

            expect(pruneRemoteBranches(args, port, collectingLog().log)).toBe(0);
            expect(deleteCalls).toEqual([]);
        });

        it('reads the evidence of a named unproven holder once', () => {
            const asked: number[] = [];
            const { port } = holderWorld(remoteHolders(), {
                supersession: evidence({
                    comments: (number) => {
                        asked.push(number);
                        return number === 8050 ? [receiptComment(8552, {}, TIP)] : [];
                    },
                }),
            });
            const args = parsePruneRemoteBranchesArgs(['--branch', NAME, '--branch', 'fix/other']);

            expect(pruneRemoteBranches(args, port, collectingLog().log)).toBe(0);
            expect(asked.filter((number) => number === 8051)).toHaveLength(1);
        });

        it.each(['comments', 'stateEvents', 'replacement', 'retainedPullHead'] as const)(
            'keeps both when overlapping runs each fail to read the other superseded holder %s',
            (failingRead) => {
                const remote = remoteHolders();
                const otherName = 'fix/other';
                const prFor = new Map([
                    [NAME, 8050],
                    [otherName, 8051],
                ]);
                const replacementFor = new Map([
                    [8050, 8552],
                    [8051, 8553],
                ]);
                function runNamed(name: string, beforeDelete: () => void): void {
                    const otherPr = name === NAME ? 8051 : 8050;
                    const otherReplacement = name === NAME ? 8553 : 8552;
                    const { port } = holderWorld(remote, {
                        supersession: evidence({
                            comments: (number) => {
                                if (failingRead === 'comments' && number === otherPr) {
                                    throw new Error('rate limited');
                                }
                                return [
                                    receiptComment(
                                        replacementFor.get(number) ?? 8552,
                                        {},
                                        number === 8050 ? TIP : otherTip
                                    ),
                                ];
                            },
                            stateEvents: (number) => {
                                if (failingRead === 'stateEvents' && number === otherPr) {
                                    throw new Error('rate limited');
                                }
                                return [stateEvent('closed')];
                            },
                            replacement: (number) => {
                                if (failingRead === 'replacement' && number === otherReplacement) {
                                    throw new Error('rate limited');
                                }
                                return {
                                    number,
                                    state: 'MERGED',
                                    baseRefName: 'main',
                                    mergedAt: '2026-08-16T00:00:00Z',
                                };
                            },
                            retainedPullHead: (number) => {
                                if (failingRead === 'retainedPullHead' && number === otherPr) {
                                    throw new Error('rate limited');
                                }
                                return number === prFor.get(NAME) ? TIP : otherTip;
                            },
                        }),
                        deleteBranch: (deleted) => {
                            beforeDelete();
                            remote.splice(
                                remote.findIndex((candidate) => candidate.name === deleted),
                                1
                            );
                            return 'deleted';
                        },
                    });
                    const { log, lines } = collectingLog();
                    pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', name]), port, log);
                    expect(lines.some((line) => line.includes('supersession unproven (rate limited)'))).toBe(true);
                    expect(lines).toContain(
                        `kept ${name}: last remote holder of recorded measurement revision ${revision}`
                    );
                }

                runNamed(NAME, () => runNamed(otherName, () => undefined));
                runNamed(otherName, () => undefined);

                expect(remote.map((candidate) => candidate.name)).toEqual(['main', NAME, otherName]);
            }
        );

        it.each(['incomplete', 'throws'] as const)(
            'keeps both when overlapping runs see %s base-dependent listings for the other superseded holder',
            (mode) => {
                const otherName = 'fix/other';
                // Place 50 fillers between the two holders so batch-size-50 throwing hits only the other holder's batch.
                const fillers = Array.from({ length: 50 }, (_, index) =>
                    branch(`fix/filler-${String(index).padStart(2, '0')}`, `tip-filler-${index}`)
                );
                const remote = [MAIN, branch(NAME, TIP), ...fillers, branch(otherName, otherTip)];
                const expectedNames = remote.map((candidate) => candidate.name);
                function runNamed(name: string, beforeDelete: () => void): void {
                    const other = name === NAME ? otherName : NAME;
                    const { port } = holderWorld(remote, {
                        branchHoldsRevision: (candidate) => candidate.name === NAME || candidate.name === otherName,
                        baseDependentsFor: (names) => {
                            if (mode === 'throws' && names.includes(other)) {
                                throw new Error('HTTP 502');
                            }
                            return new Map(
                                names.map((candidate) => [
                                    candidate,
                                    { pullRequests: [], complete: candidate !== other },
                                ])
                            );
                        },
                        deleteBranch: (deleted) => {
                            beforeDelete();
                            remote.splice(
                                remote.findIndex((candidate) => candidate.name === deleted),
                                1
                            );
                            return 'deleted';
                        },
                    });
                    const { log, lines } = collectingLog();
                    pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', name]), port, log);
                    expect(lines).toContain(
                        `kept ${name}: last remote holder of recorded measurement revision ${revision}`
                    );
                    expect(lines).not.toContain(`kept ${name}: base-dependent pull requests not fully listed`);
                }

                runNamed(NAME, () => runNamed(otherName, () => undefined));
                runNamed(otherName, () => undefined);

                expect(remote.map((candidate) => candidate.name)).toEqual(expectedNames);
            }
        );

        it.each(['incomplete', 'throws'] as const)(
            'keeps both when overlapping runs see %s base-dependent listings for the other spent holder',
            (mode) => {
                const otherName = 'fix/other';
                // Place 50 fillers between the two holders so batch-size-50 throwing hits only the other holder's batch.
                const fillers = Array.from({ length: 50 }, (_, index) =>
                    branch(`fix/filler-${String(index).padStart(2, '0')}`, `tip-filler-${index}`)
                );
                const remote = [MAIN, branch(NAME, TIP), ...fillers, branch(otherName, otherTip)];
                const expectedNames = remote.map((candidate) => candidate.name);
                function runNamed(name: string, beforeDelete: () => void): void {
                    const other = name === NAME ? otherName : NAME;
                    const { port } = holderWorld(remote, {
                        branchHoldsRevision: (candidate) => candidate.name === NAME || candidate.name === otherName,
                        pullRequestsFor: (names) =>
                            new Map(
                                names.map((candidate) => {
                                    if (candidate === NAME) {
                                        return [candidate, [mergedPr(8050, TIP)]];
                                    }
                                    if (candidate === otherName) {
                                        return [candidate, [mergedPr(8051, otherTip)]];
                                    }
                                    return [candidate, []];
                                })
                            ),
                        baseDependentsFor: (names) => {
                            if (mode === 'throws' && names.includes(other)) {
                                throw new Error('HTTP 502');
                            }
                            return new Map(
                                names.map((candidate) => [
                                    candidate,
                                    { pullRequests: [], complete: candidate !== other },
                                ])
                            );
                        },
                        deleteBranch: (deleted) => {
                            beforeDelete();
                            remote.splice(
                                remote.findIndex((candidate) => candidate.name === deleted),
                                1
                            );
                            return 'deleted';
                        },
                    });
                    const { log, lines } = collectingLog();
                    pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', name]), port, log);
                    expect(lines).toContain(
                        `kept ${name}: last remote holder of recorded measurement revision ${revision}`
                    );
                    expect(lines).not.toContain(`kept ${name}: base-dependent pull requests not fully listed`);
                }

                runNamed(NAME, () => runNamed(otherName, () => undefined));
                runNamed(otherName, () => undefined);

                expect(remote.map((candidate) => candidate.name)).toEqual(expectedNames);
            }
        );

        it('does not let a selected branch with unreadable supersession evidence count as surviving for another selected holder', () => {
            const { port, deleteCalls } = holderWorld(remoteHolders(), {
                supersession: evidence({
                    comments: (number) => {
                        if (number === 8051) {
                            throw new Error('rate limited');
                        }
                        return [receiptComment()];
                    },
                    retainedPullHead: (number) => (number === 8050 ? TIP : otherTip),
                }),
            });
            const args = parsePruneRemoteBranchesArgs(['--apply', '--branch', NAME, '--branch', 'fix/other']);

            expect(pruneRemoteBranches(args, port, collectingLog().log)).toBe(0);
            expect(deleteCalls).toEqual([]);
        });

        it('deletes the named branch when an open pull request is based on the unnamed superseded holder', () => {
            const { port, deleteCalls } = holderWorld(remoteHolders(), {
                baseDependentsFor: () => new Map([['fix/other', [openPr(9, 'tip-child')]]]),
            });

            expect(pruneRemoteBranches(namedArgs, port, collectingLog().log)).toBe(0);
            expect(deleteCalls).toEqual([NAME]);
        });

        it('refuses the run when only the unnamed branch cannot be compared', () => {
            const { port, deleteCalls } = holderWorld(remoteHolders(), {
                branchHoldsRevision: (candidate) => {
                    if (candidate.name === 'fix/other') {
                        throw new Error('gh: Server Error (HTTP 502)');
                    }
                    return candidate.name === NAME;
                },
            });

            expect(() => pruneRemoteBranches(namedArgs, port, collectingLog().log)).toThrow('HTTP 502');
            expect(deleteCalls).toEqual([]);
        });
    });

    describe('with two superseded branches', () => {
        const tipA = 'a'.repeat(40);
        const tipB = 'b'.repeat(40);
        function twoBranches() {
            return fakePort({
                branches: [MAIN, branch('fix/a', tipA), branch('fix/b', tipB)],
                pullRequestsFor: (names) =>
                    new Map(
                        names.map((name) => {
                            const listing: BranchPullRequest[] = [];
                            if (name === 'fix/a') {
                                listing.push(closedPr(8050, tipA));
                            }
                            if (name === 'fix/b') {
                                listing.push(closedPr(8051, tipB));
                            }
                            return [name, listing];
                        })
                    ),
                supersession: evidence({
                    comments: () => [receiptComment()],
                    retainedPullHead: (number) => (number === 8050 ? tipA : tipB),
                }),
            });
        }

        it('narrows the plan and the deletion to the selected branch', () => {
            const { port, deleteCalls } = twoBranches();
            const { log, lines } = collectingLog();

            expect(pruneRemoteBranches(parsePruneRemoteBranchesArgs(['--apply', '--branch', 'fix/a']), port, log)).toBe(
                0
            );
            expect(deleteCalls).toEqual(['fix/a']);
            expect(lines.some((line) => line.startsWith('superseded fix/b'))).toBe(false);
        });

        it('attempts only as many as the limit, in name order, and reports the remainder', () => {
            const { port, deleteCalls } = twoBranches();
            const { log, lines } = collectingLog();

            expect(pruneRemoteBranches(applyArgs(1), port, log)).toBe(0);
            expect(deleteCalls).toEqual(['fix/a']);
            expect(lines).toContain('deleted 1, already gone 0, kept at re-check 0, remaining spent 1');
        });
    });
});
