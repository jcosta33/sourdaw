import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { claimCommentBody, type Gh, type TimelineEntry } from '../claimTrackerIssue.ts';
import { ORCHESTRATOR_USER_NODE_ID } from '../githubAppIdentity.ts';
import {
    runMigrateTrackerStatusCli,
    runTrackerStatusMigration,
    parseLegacyAllowlist,
    type MigrateStatusCliDeps,
} from '../migrateTrackerStatus.ts';
import { parseMigrateStatusArgs } from '../migrateTrackerStatusArgs.ts';
import { RETIRED_STATUS_LABELS } from '../trackerStatusMigration.ts';
import {
    applyPreparedLegacyAllowlist,
    OPEN_ISSUE_LIST_LIMIT,
    prepareLegacyAllowlist,
    readTrackerStatusMigrationPlan,
    REPOSITORY_LABEL_LIST_LIMIT,
} from '../trackerStatusMigrationGh.ts';

import type { WorkflowStatusName } from '../issueStatus.ts';

const TOKEN = '22222222-2222-4222-8222-222222222222';

type StatusRow = { id: string; name: WorkflowStatusName; category: { key: string; state: string } };

const STATUS_ROWS: StatusRow[] = [
    { id: 'ID_BACKLOG', name: 'Backlog', category: { key: 'backlog', state: 'OPEN' } },
    { id: 'ID_TODO', name: 'Todo', category: { key: 'planned', state: 'OPEN' } },
    { id: 'ID_PROGRESS', name: 'In progress', category: { key: 'started', state: 'OPEN' } },
    { id: 'ID_REVIEW', name: 'In review', category: { key: 'started', state: 'OPEN' } },
];

type WorldNative = { kind: 'workflow'; name: WorkflowStatusName } | { kind: 'unrecognized'; name: string };

type WorldLinkedPullRequest = { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean };

type WorldIssue = {
    number: number;
    state: 'OPEN' | 'CLOSED';
    labels: string[];
    native: WorldNative | null;
    timeline: TimelineEntry[];
    linkedPullRequests: WorldLinkedPullRequest[];
};

function issue(
    number: number,
    labels: string[],
    native: WorldNative | null,
    timeline: TimelineEntry[] = [],
    linkedPullRequests: WorldLinkedPullRequest[] = []
): WorldIssue {
    return { number, state: 'OPEN', labels, native, timeline, linkedPullRequests };
}

function activeClaimTimeline(): TimelineEntry[] {
    return [
        {
            event: 'commented',
            id: 900 + 1,
            body: claimCommentBody(TOKEN, 'v2'),
            user: { node_id: ORCHESTRATOR_USER_NODE_ID },
        },
    ];
}

function statusPayload(native: WorldNative | null): unknown {
    if (native === null) {
        return null;
    }
    if (native.kind === 'workflow') {
        return STATUS_ROWS.find((row) => row.name === native.name);
    }
    return {
        id: 'ID_UNRECOGNIZED_UNKNOWN',
        name: native.name,
        category: { key: 'custom', state: 'OPEN' },
    };
}

class FakeWorld {
    constructor(
        public issues: WorldIssue[],
        public repoLabels: string[],
        public closedCount = 0
    ) {}

    readonly calls: string[][] = [];
    readonly writes: string[][] = [];

    readonly gh: Gh = (args) => {
        this.calls.push(args);
        if (args[0] === 'issue' && args[1] === 'list') {
            if (!args.includes('jcosta33/sourdaw') || !args.includes('open')) {
                throw new Error(`unexpected issue list args: ${args.join(' ')}`);
            }
            return JSON.stringify(
                this.issues.filter((entry) => entry.state === 'OPEN').map((entry) => ({ number: entry.number }))
            );
        }
        if (args[0] === 'api' && args[1]?.startsWith('search/issues?')) {
            return JSON.stringify({ total_count: this.closedCount });
        }
        if (args[0] === 'api' && args[1] === '--paginate') {
            const match = /\/issues\/(\d+)\/timeline/.exec(args.find((arg) => arg.includes('/timeline')) ?? '');
            const number = Number(match?.[1]);
            const found = this.issues.find((entry) => entry.number === number);
            if (found === undefined) {
                throw new Error(`unknown issue timeline: ${args.join(' ')}`);
            }
            return JSON.stringify([found.timeline]);
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
            return this.graphql(args);
        }
        if (args[0] === 'issue' && args[1] === 'edit') {
            return this.issueEdit(args);
        }
        if (args[0] === 'label' && args[1] === 'list') {
            if (args[args.indexOf('--repo') + 1] !== 'jcosta33/sourdaw') {
                throw new Error(`unexpected label list args: ${args.join(' ')}`);
            }
            return JSON.stringify(this.repoLabels.map((name) => ({ name })));
        }
        if (args[0] === 'label' && args[1] === 'delete') {
            return this.labelDelete(args);
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    private graphql(args: string[]): string {
        const query = args.find((arg) => arg.startsWith('query=')) ?? '';
        if (query.includes('issues(states:[OPEN],first:')) {
            return this.resumeMetadata(args);
        }
        if (query.includes('setIssueStatus')) {
            this.writes.push(args);
            const issueId = args.find((arg) => arg.startsWith('issueId='))?.slice('issueId='.length);
            const statusId = args.find((arg) => arg.startsWith('statusId='))?.slice('statusId='.length);
            const number = Number(issueId?.replace(/^I_/, ''));
            const found = this.issues.find((entry) => entry.number === number);
            const row = STATUS_ROWS.find((entry) => entry.id === statusId);
            if (found === undefined || row === undefined) {
                throw new Error(`unknown mutation target: ${args.join(' ')}`);
            }
            found.native = { kind: 'workflow', name: row.name };
            return JSON.stringify({
                data: {
                    setIssueStatus: {
                        issue: {
                            id: issueId,
                            state: found.state,
                            status: statusPayload(found.native),
                        },
                    },
                },
            });
        }
        const number = Number(args.find((arg) => arg.startsWith('number='))?.slice('number='.length));
        const found = this.issues.find((entry) => entry.number === number);
        if (found === undefined) {
            throw new Error(`unknown issue read: ${args.join(' ')}`);
        }
        if (query.includes('willCloseTarget')) {
            const nodes = found.linkedPullRequests.map((pullRequest) => ({
                willCloseTarget: true,
                source: { __typename: 'PullRequest', ...pullRequest },
            }));
            return JSON.stringify({
                data: {
                    repository: {
                        issue: {
                            timelineItems: {
                                totalCount: nodes.length,
                                pageInfo: { hasNextPage: false },
                                nodes,
                            },
                        },
                    },
                },
            });
        }
        const labelNodes = found.labels.map((name) => ({ name }));
        return JSON.stringify({
            data: {
                repository: {
                    planningStatuses: {
                        totalCount: STATUS_ROWS.length,
                        nodes: STATUS_ROWS,
                    },
                    issue: {
                        id: `I_${number}`,
                        state: found.state,
                        status: statusPayload(found.native),
                        labels: { totalCount: labelNodes.length, nodes: labelNodes },
                    },
                },
            },
        });
    }

    private resumeMetadata(args: string[]): string {
        const first = Number(args.find((arg) => arg.startsWith('first='))?.slice('first='.length));
        if (!Number.isSafeInteger(first) || first <= 0) {
            throw new Error(`invalid resume metadata first: ${args.join(' ')}`);
        }
        const after = args.find((arg) => arg.startsWith('after='))?.slice('after='.length);
        const open = this.issues.filter((entry) => entry.state === 'OPEN').sort((a, b) => a.number - b.number);
        let start = 0;
        if (after !== undefined) {
            const index = open.findIndex((entry) => String(entry.number) === after);
            if (index < 0) {
                throw new Error(`unknown resume metadata cursor: ${after}`);
            }
            start = index + 1;
        }
        const page = open.slice(start, start + first);
        const endCursor = page.length === 0 ? null : String(page[page.length - 1]?.number);
        return JSON.stringify({
            data: {
                repository: {
                    issues: {
                        totalCount: open.length,
                        pageInfo: { hasNextPage: start + first < open.length, endCursor },
                        nodes: page.map((entry) => ({
                            number: entry.number,
                            state: entry.state,
                            status: statusPayload(entry.native),
                            labels: {
                                totalCount: entry.labels.length,
                                nodes: entry.labels.map((name) => ({ name })),
                            },
                        })),
                    },
                },
            },
        });
    }

    private issueEdit(args: string[]): string {
        this.writes.push(args);
        const number = Number(args[2]);
        if (args[3] !== '--repo' || args[4] !== 'jcosta33/sourdaw') {
            throw new Error(`issue edit must name the repository explicitly: ${args.join(' ')}`);
        }
        const found = this.issues.find((entry) => entry.number === number);
        if (found === undefined) {
            throw new Error(`unknown issue edit target: ${args.join(' ')}`);
        }
        for (let index = 5; index < args.length; index += 1) {
            if (args[index] !== '--add-label') {
                throw new Error(`unexpected issue edit option: ${args.join(' ')}`);
            }
            const label = args[index + 1];
            if (label === undefined) {
                throw new Error(`missing label: ${args.join(' ')}`);
            }
            if (!found.labels.includes(label)) {
                found.labels.push(label);
            }
            index += 1;
        }
        return '';
    }

    private labelDelete(args: string[]): string {
        this.writes.push(args);
        const label = args[2];
        if (label === undefined || !this.repoLabels.includes(label)) {
            throw new Error(`gh label delete failed: HTTP 404 not found (${label ?? ''})`);
        }
        this.repoLabels = this.repoLabels.filter((name) => name !== label);
        for (const entry of this.issues) {
            entry.labels = entry.labels.filter((name) => name !== label);
        }
        return '';
    }
}

function makeDeps(world: { gh: Gh }, overrideGh: Gh = world.gh) {
    let bind = 0;
    let lease = 0;
    let authenticate = 0;
    let dispose = 0;
    const logs: string[] = [];
    let output = '';
    const deps: MigrateStatusCliDeps = {
        authenticate: () => {
            authenticate += 1;
            return {
                session: {
                    env: {},
                    dispose: () => {
                        dispose += 1;
                    },
                },
            };
        },
        bindLauncher: () => {
            bind += 1;
        },
        createGh: () => overrideGh,
        log: (message) => {
            logs.push(message);
        },
        writeStdout: (text) => {
            output += text;
        },
        withLease: (operation) => {
            lease += 1;
            return operation();
        },
    };
    return {
        deps,
        logs,
        output: () => output,
        counts: () => ({ bind, lease, authenticate, dispose }),
    };
}

function reportOf(output: string): Record<string, any> {
    return JSON.parse(output);
}

function countsOf(plan: Record<string, any>): Record<string, number> {
    return plan.counts as Record<string, number>;
}

function tempAllowlist(contents: string): { path: string; cleanup: () => void } {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-migrate-allowlist-'));
    const path = join(directory, 'allowlist.json');
    writeFileSync(path, contents);
    return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

function mixedWorld(): FakeWorld {
    return new FakeWorld(
        [
            issue(1, ['status:ready', 'bug'], null),
            issue(2, ['status:tracking', 'bug'], null),
            issue(3, ['status:needs-evidence'], { kind: 'workflow', name: 'Backlog' }),
            issue(4, ['status:ready'], { kind: 'workflow', name: 'Todo' }),
            issue(5, ['status:tracking'], { kind: 'workflow', name: 'Todo' }),
            issue(6, ['status:active'], { kind: 'workflow', name: 'In progress' }, activeClaimTimeline()),
            issue(7, ['status:active'], null),
            issue(8, ['status:ready'], { kind: 'unrecognized', name: 'Draft' }),
            issue(9, ['status:ready', 'status:tracking'], null),
            issue(10, [], { kind: 'workflow', name: 'In review' }),
            issue(11, ['status:tracking', 'tracking'], { kind: 'workflow', name: 'Backlog' }),
        ],
        ['bug', 'tracking', 'needs-evidence', ...RETIRED_STATUS_LABELS],
        42
    );
}

function activeClaimWorld(): FakeWorld {
    return new FakeWorld(
        [
            issue(1, ['status:active'], null, activeClaimTimeline(), [{ number: 101, state: 'OPEN', isDraft: false }]),
            issue(2, ['status:active'], null, activeClaimTimeline(), [{ number: 202, state: 'OPEN', isDraft: true }]),
            issue(3, ['status:active'], { kind: 'workflow', name: 'Backlog' }, activeClaimTimeline(), [
                { number: 103, state: 'OPEN', isDraft: false },
            ]),
            issue(4, ['status:active'], { kind: 'workflow', name: 'In review' }, activeClaimTimeline()),
            issue(5, ['status:active'], { kind: 'workflow', name: 'In progress' }, activeClaimTimeline()),
            issue(6, ['status:active'], { kind: 'workflow', name: 'Backlog' }, activeClaimTimeline()),
            issue(7, ['status:ready'], null),
        ],
        ['bug', ...RETIRED_STATUS_LABELS]
    );
}

function isStatusReadFor(args: string[], number: number): boolean {
    if (args[0] !== 'api' || args[1] !== 'graphql') {
        return false;
    }
    const query = args.find((arg) => arg.startsWith('query=')) ?? '';
    return query.includes('planningStatuses') && args.includes(`number=${number}`);
}

describe('issue:migrate-status CLI', () => {
    it('defaults to a read-only JSON dry run that reports every class without writing', async () => {
        const world = mixedWorld();
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--json'], wire.deps)).resolves.toBe(0);
        expect(world.writes).toEqual([]);
        expect(wire.counts()).toEqual({ bind: 0, lease: 0, authenticate: 1, dispose: 1 });
        const report = reportOf(wire.output());
        expect(report.mode).toBe('dry-run');
        expect(report.command).toBe('issue:migrate-status');
        expect(report.openIssues).toBe(11);
        expect(report.closedIssues).toBe(42);
        expect(report.pendingWrites).toBe(3);
        expect(report.writeCount).toBe(4);
        expect(report.ambiguousActiveClaims).toBe(0);
        expect(countsOf(report)).toEqual({
            'set-status': 2,
            'add-label': 1,
            'no-change': 3,
            'conflict-native': 1,
            'conflict-labels': 1,
            'active-claim': 1,
            'legacy-label-only-active': 1,
            'unrecognized-native': 1,
        });
        const rows: Array<{ number: number; class: string; target: string | null; writes: unknown[] }> = report.rows;
        expect(rows.find((row) => row.number === 1)).toMatchObject({
            class: 'set-status',
            target: 'Todo',
            writes: [{ kind: 'set-status', status: 'Todo' }],
        });
        expect(rows.find((row) => row.number === 2)).toMatchObject({
            class: 'set-status',
            target: 'Backlog',
            writes: [
                { kind: 'set-status', status: 'Backlog' },
                { kind: 'add-label', label: 'tracking' },
            ],
        });
        expect(rows.find((row) => row.number === 8)?.class).toBe('unrecognized-native');
        expect(rows.find((row) => row.number === 6)?.class).toBe('active-claim');
        expect(rows.find((row) => row.number === 7)?.class).toBe('legacy-label-only-active');
    });

    it('prints the class counts in the default human dry-run summary', async () => {
        const world = mixedWorld();
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli([], wire.deps)).resolves.toBe(0);
        expect(world.writes).toEqual([]);
        const text = wire.logs.join('\n');
        expect(text).toContain('dry-run');
        expect(text).toContain('open issues: 11; closed issues excluded: 42');
        expect(text).toContain('set-status: 2');
        expect(text).toContain('active-claim: 1');
        expect(text).toContain('legacy-label-only-active: 1');
        expect(text).toContain('pending writes: 3 issue(s), 4 write(s)');
        expect(wire.output()).toBe('');
    });

    it('applies only actionable rows, reads back each change, and leaves held and conflict rows untouched', async () => {
        const world = mixedWorld();
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], wire.deps)).resolves.toBe(0);
        expect(wire.counts()).toEqual({ bind: 1, lease: 1, authenticate: 1, dispose: 1 });

        const report = reportOf(wire.output());
        expect(report.mode).toBe('apply');
        expect(report.apply.applied.map((row: { number: number }) => row.number)).toEqual([1, 2, 3]);
        expect(report.apply.changed).toEqual([]);
        expect(report.apply.failed).toEqual([]);
        expect(report.before.pendingWrites).toBe(3);
        expect(report.after.pendingWrites).toBe(0);
        expect(report.after.writeCount).toBe(0);
        for (const number of [1, 2, 3]) {
            expect(report.after.rows.find((row: { number: number }) => row.number === number).class).toBe('no-change');
        }
        for (const number of [4, 5, 6, 7, 8, 9, 10, 11]) {
            const after = report.after.rows.find((row: { number: number }) => row.number === number);
            expect(after.class).toBe(report.before.rows.find((row: { number: number }) => row.number === number).class);
        }
        expect(world.issues.find((entry) => entry.number === 1)?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.issues.find((entry) => entry.number === 2)?.native).toEqual({
            kind: 'workflow',
            name: 'Backlog',
        });
        expect(world.issues.find((entry) => entry.number === 2)?.labels).toEqual([
            'status:tracking',
            'bug',
            'tracking',
        ]);
        expect(world.issues.find((entry) => entry.number === 3)?.labels).toEqual([
            'status:needs-evidence',
            'needs-evidence',
        ]);
        expect(world.issues.find((entry) => entry.number === 5)?.native).toEqual({
            kind: 'workflow',
            name: 'Todo',
        });
        expect(world.issues.find((entry) => entry.number === 8)?.native).toEqual({
            kind: 'unrecognized',
            name: 'Draft',
        });
        expect(world.issues.find((entry) => entry.number === 6)?.labels).toEqual(['status:active']);
        expect(world.issues.find((entry) => entry.number === 7)?.labels).toEqual(['status:active']);
        expect(world.writes.some((args) => args[0] === 'label' && args[1] === 'delete')).toBe(false);
        expect(world.writes.some((args) => args.includes('--remove-label'))).toBe(false);
        expect(world.writes.some((args) => args.some((arg) => arg.includes('project')))).toBe(false);
    });

    it('refuses apply before any write when required plain labels are missing, naming all of them', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:tracking'], null),
                issue(2, ['status:needs-evidence'], { kind: 'workflow', name: 'Backlog' }),
            ],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const wire = makeDeps(world);

        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], wire.deps)).rejects.toThrow(
            /missing required plain label\(s\): needs-evidence, tracking/
        );

        expect(world.writes).toEqual([]);
        expect(world.repoLabels).toEqual(['bug', ...RETIRED_STATUS_LABELS]);
        expect(world.calls.some((args) => args[0] === 'label' && args[1] === 'list')).toBe(true);
    });

    it('refuses missing plain labels before conflict, legacy, and retirement writes can proceed', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:tracking'], null),
                issue(2, ['status:ready'], { kind: 'workflow', name: 'Backlog' }),
                issue(3, ['status:active'], null),
            ],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const temporary = tempAllowlist('[3]');
        try {
            const wire = makeDeps(world);
            await expect(
                runMigrateTrackerStatusCli(
                    [
                        '--apply',
                        '--resolve-ready-conflicts',
                        '--legacy-allowlist',
                        temporary.path,
                        '--retire-labels',
                        '--json',
                    ],
                    wire.deps
                )
            ).rejects.toThrow(/missing required plain label\(s\): tracking/);
            expect(world.writes).toEqual([]);
            expect(world.repoLabels).toEqual(['bug', ...RETIRED_STATUS_LABELS]);
        } finally {
            temporary.cleanup();
        }
    });

    it('is idempotent: a second apply performs zero writes', async () => {
        const world = mixedWorld();
        const first = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], first.deps)).resolves.toBe(0);
        const writesAfterFirst = world.writes.length;
        const second = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], second.deps)).resolves.toBe(0);
        const report = reportOf(second.output());
        expect(report.before.pendingWrites).toBe(0);
        expect(report.apply.applied).toEqual([]);
        expect(report.apply.changed).toEqual([]);
        expect(report.apply.failed).toEqual([]);
        expect(world.writes).toHaveLength(writesAfterFirst);
    });

    it('skips an issue whose state changed after the plan was read, with no write', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], null)], [...RETIRED_STATUS_LABELS]);
        let statusReads = 0;
        const gh: Gh = (args) => {
            if (isStatusReadFor(args, 1)) {
                statusReads += 1;
                if (statusReads === 2) {
                    world.issues[0]?.labels.push('status:tracking');
                }
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], wire.deps)).resolves.toBe(1);
        expect(world.writes).toEqual([]);
        const report = reportOf(wire.output());
        expect(report.apply.applied).toEqual([]);
        expect(report.apply.changed).toHaveLength(1);
        expect(report.apply.changed[0]).toMatchObject({
            number: 1,
            plannedClass: 'set-status',
            currentClass: 'conflict-labels',
        });
        expect(report.after.rows[0]).toMatchObject({ number: 1, class: 'conflict-labels' });
    });

    it('fails when an applied row drifts to another recognized native status before the final replan', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], null)], ['bug', ...RETIRED_STATUS_LABELS]);
        let statusReads = 0;
        const gh: Gh = (args) => {
            if (isStatusReadFor(args, 1)) {
                statusReads += 1;
                if (statusReads === 4) {
                    const entry = world.issues[0];
                    if (entry === undefined) {
                        throw new Error('missing issue #1');
                    }
                    entry.native = { kind: 'workflow', name: 'In progress' };
                    entry.labels = [];
                }
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], wire.deps)).resolves.toBe(1);
        const report = reportOf(wire.output());
        expect(report.apply.applied.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.apply.failed).toHaveLength(1);
        expect(report.apply.failed[0]).toMatchObject({ number: 1 });
        expect(report.apply.failed[0].error).toContain('expected Todo');
        expect(report.after.pendingWrites).toBe(0);
        expect(report.after.rows[0]).toMatchObject({
            number: 1,
            class: 'no-change',
            nativeStatus: 'In progress',
        });
    });

    it('refuses to retire labels while held classes remain, without deleting anything', async () => {
        const world = new FakeWorld(
            [issue(1, [], { kind: 'workflow', name: 'Todo' }), issue(2, ['status:active'], null)],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], wire.deps)).resolves.toBe(1);
        expect(world.writes).toEqual([]);
        const report = reportOf(wire.output());
        expect(report.retire.blocked).toBe(true);
        expect(report.retire.blockers).toContain('legacy-label-only-active: 1');
        expect(world.repoLabels).toEqual(['bug', ...RETIRED_STATUS_LABELS]);
    });

    it('refuses to retire labels while pending writes remain, without deleting anything', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], null)], [...RETIRED_STATUS_LABELS]);
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], wire.deps)).resolves.toBe(1);
        expect(world.writes).toEqual([]);
        const report = reportOf(wire.output());
        expect(report.retire.blocked).toBe(true);
        expect(report.retire.blockers.join('\n')).toContain('pending writes');
    });

    it('refuses retirement when an apply batch has changed rows even if the replan is clear', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], null)], ['bug', ...RETIRED_STATUS_LABELS]);
        let statusReads = 0;
        const gh: Gh = (args) => {
            if (isStatusReadFor(args, 1)) {
                statusReads += 1;
                if (statusReads === 2) {
                    const entry = world.issues[0];
                    if (entry === undefined) {
                        throw new Error('missing issue #1');
                    }
                    entry.native = { kind: 'workflow', name: 'Backlog' };
                    entry.labels = [];
                }
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(runMigrateTrackerStatusCli(['--apply', '--retire-labels', '--json'], wire.deps)).resolves.toBe(1);
        const report = reportOf(wire.output());
        expect(report.apply.changed).toHaveLength(1);
        expect(report.retire).toMatchObject({ blocked: true });
        expect(report.retire.blockers.join('\n')).toContain('apply batch has failed or changed rows');
        expect(world.writes.some((args) => args[0] === 'label' && args[1] === 'delete')).toBe(false);
        expect(world.repoLabels).toEqual(['bug', ...RETIRED_STATUS_LABELS]);
    });

    it('deletes exactly the four retired labels on a clean plan, verifies, and treats a repeated run as done', async () => {
        const world = new FakeWorld(
            [
                issue(1, [], { kind: 'workflow', name: 'Todo' }),
                issue(2, ['tracking'], { kind: 'workflow', name: 'Backlog' }),
                issue(3, ['status:active'], { kind: 'workflow', name: 'Backlog' }),
            ],
            ['bug', 'tracking', ...RETIRED_STATUS_LABELS]
        );
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], wire.deps)).resolves.toBe(0);
        const report = reportOf(wire.output());
        expect(report.before.counts['legacy-label-only-active']).toBe(0);
        expect(report.before.counts['no-change']).toBe(3);
        expect(report.retire).toMatchObject({ blocked: false, verified: true });
        expect(report.retire.deleted).toEqual([...RETIRED_STATUS_LABELS]);
        expect(report.retire.alreadyMissing).toEqual([]);
        expect(world.repoLabels).toEqual(['bug', 'tracking']);
        const deletes = world.writes.filter((args) => args[0] === 'label' && args[1] === 'delete');
        expect(deletes).toEqual(
            RETIRED_STATUS_LABELS.map((label) => ['label', 'delete', label, '--repo', 'jcosta33/sourdaw', '--yes'])
        );
        expect(world.writes.some((args) => args[0] === 'issue')).toBe(false);

        const second = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], second.deps)).resolves.toBe(0);
        const repeat = reportOf(second.output());
        expect(repeat.retire.deleted).toEqual([]);
        expect(repeat.retire.alreadyMissing).toEqual([...RETIRED_STATUS_LABELS]);
        expect(world.writes.filter((args) => args[0] === 'label' && args[1] === 'delete')).toHaveLength(4);
    });

    it('applies and then retires when --apply --retire-labels leaves a clean plan', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], null)], [...RETIRED_STATUS_LABELS]);
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--retire-labels', '--json'], wire.deps)).resolves.toBe(0);
        const report = reportOf(wire.output());
        expect(report.mode).toBe('apply+retire-labels');
        expect(report.apply.applied.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.retire.blocked).toBe(false);
        expect(report.retire.verified).toBe(true);
        expect(world.issues[0]?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.repoLabels).toEqual([]);
        expect(world.issues[0]?.labels).toEqual([]);
    });

    it('fails malformed input before any write', async () => {
        const world = new FakeWorld([], [], 0);
        const wire = makeDeps(world, (args) =>
            args[0] === 'issue' && args[1] === 'list' ? 'not json' : world.gh(args)
        );
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], wire.deps)).rejects.toThrow(/open issue list/);
        expect(world.writes).toEqual([]);
    });

    it('rejects unknown options before authentication or any write', async () => {
        const world = new FakeWorld([], [], 0);
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--project', 'Roadmap'], wire.deps)).rejects.toThrow(
            /unknown option: --project/
        );
        expect(wire.counts().authenticate).toBe(0);
        expect(world.writes).toEqual([]);
    });

    it('reports ready-conflict candidates only when asked, and never writes without --apply', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:ready'], { kind: 'workflow', name: 'Backlog' }),
                issue(2, ['status:ready'], { kind: 'workflow', name: 'In progress' }),
            ],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const baseline = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--json'], baseline.deps)).resolves.toBe(0);
        const baselineReport = reportOf(baseline.output());
        expect(baselineReport.counts['conflict-native']).toBe(2);
        expect(baselineReport).not.toHaveProperty('conflictCandidates');
        expect(world.writes).toEqual([]);

        const candidates = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--resolve-ready-conflicts', '--json'], candidates.deps)
        ).resolves.toBe(0);
        expect(world.writes).toEqual([]);
        expect(candidates.counts()).toEqual({ bind: 0, lease: 0, authenticate: 1, dispose: 1 });
        const report = reportOf(candidates.output());
        expect(report.conflictCandidates.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.counts['conflict-native']).toBe(2);
        expect(report).not.toHaveProperty('conflictApplied');

        const human = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--resolve-ready-conflicts'], human.deps)).resolves.toBe(0);
        expect(human.logs.join('\n')).toContain('ready-conflict candidates (no writes): 1');
        expect(human.logs.join('\n')).toContain('#1');
        expect(world.writes).toEqual([]);
    });

    it('resolves only Backlog + lone status:ready conflict rows after an explicit flag, idempotently', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:ready'], { kind: 'workflow', name: 'Backlog' }),
                issue(2, ['status:ready'], { kind: 'workflow', name: 'In progress' }),
            ],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const plain = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--json'], plain.deps)).resolves.toBe(0);
        expect(world.writes).toEqual([]);
        expect(reportOf(plain.output())).not.toHaveProperty('conflictApplied');
        expect(world.issues[0]?.native).toEqual({ kind: 'workflow', name: 'Backlog' });

        const flagged = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-ready-conflicts', '--json'], flagged.deps)
        ).resolves.toBe(0);
        expect(world.issues[0]?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.issues[1]?.native).toEqual({ kind: 'workflow', name: 'In progress' });
        expect(world.writes).toHaveLength(1);
        const report = reportOf(flagged.output());
        expect(report.conflictCandidates.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.conflictApplied.resolved).toBe(1);
        expect(report.conflictApplied.applied.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.conflictApplied.changed).toEqual([]);
        expect(report.conflictApplied.failed).toEqual([]);
        expect(report.after.counts['conflict-native']).toBe(1);
        expect(report.after.counts['no-change']).toBe(1);
        expect(report.after.pendingWrites).toBe(0);

        const repeat = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-ready-conflicts', '--json'], repeat.deps)
        ).resolves.toBe(0);
        const repeatReport = reportOf(repeat.output());
        expect(repeatReport.conflictCandidates).toEqual([]);
        expect(repeatReport.conflictApplied.resolved).toBe(0);
        expect(repeatReport.conflictApplied.applied).toEqual([]);
        expect(world.writes).toHaveLength(1);
        expect(world.issues[0]?.native).toEqual({ kind: 'workflow', name: 'Todo' });
    });

    it('skips a ready-conflict candidate whose pre-state changed before the conflict write', async () => {
        const world = new FakeWorld([issue(1, ['status:ready'], { kind: 'workflow', name: 'Backlog' })], []);
        let statusReads = 0;
        const gh: Gh = (args) => {
            if (isStatusReadFor(args, 1)) {
                statusReads += 1;
                if (statusReads === 3) {
                    world.issues[0]?.labels.push('status:tracking');
                }
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-ready-conflicts', '--json'], wire.deps)
        ).resolves.toBe(1);
        expect(world.writes).toEqual([]);
        const report = reportOf(wire.output());
        expect(report.conflictApplied.applied).toEqual([]);
        expect(report.conflictApplied.changed).toHaveLength(1);
        expect(report.conflictApplied.changed[0]).toMatchObject({
            number: 1,
            plannedClass: 'conflict-native',
            currentClass: 'conflict-labels',
        });
        expect(report.after.rows[0]).toMatchObject({ number: 1, class: 'conflict-labels' });
    });

    it('reports and applies only the opt-in active-claim status repairs', async () => {
        const world = activeClaimWorld();
        const dry = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--resolve-active-claims', '--json'], dry.deps)).resolves.toBe(0);
        expect(world.writes).toEqual([]);
        const dryReport = reportOf(dry.output());
        expect(dryReport.mode).toBe('dry-run');
        expect(
            dryReport.activeClaimCandidates.map((candidate: any) => [
                candidate.row.number,
                candidate.target,
                candidate.linkedReadyPullRequests,
            ])
        ).toEqual([
            [1, 'In review', [101]],
            [2, 'In progress', []],
            [3, 'In review', [103]],
            [6, 'In progress', []],
        ]);
        expect(dryReport).not.toHaveProperty('activeClaimApplied');
        expect(dryReport.counts['active-claim']).toBe(6);

        const wire = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--json'], wire.deps)
        ).resolves.toBe(0);
        expect(world.writes).toHaveLength(4);
        expect(world.issues[0]?.labels).toEqual(['status:active']);
        expect(world.issues[0]?.timeline).toHaveLength(1);
        expect(world.issues.map((entry) => (entry.native?.kind === 'workflow' ? entry.native.name : null))).toEqual([
            'In review',
            'In progress',
            'In review',
            'In review',
            'In progress',
            'In progress',
            null,
        ]);
        const report = reportOf(wire.output());
        expect(report.mode).toBe('apply-active-claims');
        expect(report.activeClaimApplied.resolved).toBe(4);
        expect(report.activeClaimApplied.applied.map((row: { number: number }) => row.number)).toEqual([1, 2, 3, 6]);
        expect(report.activeClaimApplied.changed).toEqual([]);
        expect(report.activeClaimApplied.failed).toEqual([]);
        expect(report.after.rows.find((row: { number: number }) => row.number === 2)).toMatchObject({
            class: 'active-claim',
            nativeStatus: 'In progress',
        });

        const repeat = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--json'], repeat.deps)
        ).resolves.toBe(0);
        const repeatReport = reportOf(repeat.output());
        expect(repeatReport.activeClaimCandidates).toEqual([]);
        expect(repeatReport.activeClaimApplied.resolved).toBe(0);
        expect(world.writes).toHaveLength(4);
    });

    it('limits the active-claim batch to one eligible repair with --only', async () => {
        const world = activeClaimWorld();
        const wire = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--only', '2', '--json'], wire.deps)
        ).resolves.toBe(0);
        expect(world.writes).toHaveLength(1);
        expect(world.issues[1]?.native).toEqual({ kind: 'workflow', name: 'In progress' });
        expect(world.issues[0]?.native).toBeNull();
        expect(world.issues[2]?.native).toEqual({ kind: 'workflow', name: 'Backlog' });
        const report = reportOf(wire.output());
        expect(report.only).toBe(2);
        expect(report.activeClaimCandidates).toHaveLength(4);
        expect(report.activeClaimApplied.applied.map((row: { number: number }) => row.number)).toEqual([2]);

        const refused = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--only', '4', '--json'], refused.deps)
        ).rejects.toThrow(/not an eligible active-claim status repair/);
        expect(world.writes).toHaveLength(1);
    });

    it('narrows ordinary and conflict applies only from an accepted eligible class', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:ready'], null),
                issue(2, ['status:ready'], null),
                issue(3, ['status:ready'], { kind: 'workflow', name: 'Backlog' }),
                issue(4, ['status:active'], null),
            ],
            [...RETIRED_STATUS_LABELS]
        );
        const unacceptedConflict = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--only', '3', '--json'], unacceptedConflict.deps)
        ).rejects.toThrow(/not eligible for this apply batch/);
        const legacy = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--only', '4', '--json'], legacy.deps)).rejects.toThrow(
            /not eligible for this apply batch/
        );
        expect(world.writes).toEqual([]);

        const ordinary = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--apply', '--only', '1', '--json'], ordinary.deps)).resolves.toBe(0);
        expect(world.issues[0]?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.issues[1]?.native).toBeNull();
        expect(world.writes).toHaveLength(1);

        const conflict = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-ready-conflicts', '--only', '3', '--json'], conflict.deps)
        ).resolves.toBe(0);
        expect(world.issues[2]?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.issues[1]?.native).toBeNull();
        expect(world.issues[3]?.native).toBeNull();
        expect(world.writes).toHaveLength(2);
    });

    it('skips an active-claim repair when the linked-PR target changes after the plan', async () => {
        const world = activeClaimWorld();
        let linkedPullRequestReads = 0;
        const gh: Gh = (args) => {
            const query = args.find((arg) => arg.startsWith('query=')) ?? '';
            const isLinkedPullRequestRead =
                args[0] === 'api' && args[1] === 'graphql' && query.includes('willCloseTarget');
            const result = world.gh(args);
            if (isLinkedPullRequestRead) {
                linkedPullRequestReads += 1;
                if (linkedPullRequestReads === 2) {
                    world.issues[1]?.linkedPullRequests.push({ number: 555, state: 'OPEN', isDraft: false });
                }
            }
            return result;
        };
        const wire = makeDeps(world, gh);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--json'], wire.deps)
        ).resolves.toBe(1);
        const report = reportOf(wire.output());
        expect(report.activeClaimApplied.changed).toHaveLength(1);
        expect(report.activeClaimApplied.changed[0]).toMatchObject({ number: 2, currentClass: 'active-claim' });
        expect(report.activeClaimApplied.changed[0].detail).toMatch(/linked pull request state changed/);
        expect(world.issues[1]?.native).toBeNull();
        expect(world.writes).toHaveLength(3);
    });

    it('refuses the active-claim batch on an unexpected state or ambiguous claim token', async () => {
        const unexpected = new FakeWorld(
            [issue(1, ['status:active'], { kind: 'workflow', name: 'Todo' }, activeClaimTimeline())],
            [...RETIRED_STATUS_LABELS]
        );
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--json'], makeDeps(unexpected).deps)
        ).rejects.toThrow(/unexpected native status Todo/);
        expect(unexpected.writes).toEqual([]);

        const secondToken = '33333333-3333-4333-8333-333333333333';
        const ambiguous = new FakeWorld(
            [
                issue(1, ['status:active'], null, [
                    ...activeClaimTimeline(),
                    {
                        event: 'commented',
                        id: 902,
                        body: claimCommentBody(secondToken, 'v2'),
                        user: { node_id: ORCHESTRATOR_USER_NODE_ID },
                    },
                ]),
            ],
            [...RETIRED_STATUS_LABELS]
        );
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resolve-active-claims', '--json'], makeDeps(ambiguous).deps)
        ).rejects.toThrow(/ambiguous current-epoch active claim/);
        expect(ambiguous.writes).toEqual([]);
    });

    it('refuses a legacy allowlist without --apply and validates its JSON strictly', async () => {
        const world = new FakeWorld([issue(1, ['status:active'], null)], []);
        await expect(
            runMigrateTrackerStatusCli(['--legacy-allowlist', '/tmp/not-used.json'], makeDeps(world).deps)
        ).rejects.toThrow(/--legacy-allowlist requires --apply/);
        expect(parseLegacyAllowlist('[3, 1]')).toEqual([1, 3]);
        expect(parseLegacyAllowlist('[1]')).toEqual([1]);
        for (const bad of ['', 'not json', '{}', '[]', '[0]', '[-1]', '[1.5]', '["1"]', '[1,1]', 'null']) {
            expect(() => parseLegacyAllowlist(bad), bad).toThrow(/legacy allowlist/);
        }
        expect(world.writes).toEqual([]);
    });

    it('refuses a malformed legacy allowlist file before auth, lease, or any write', async () => {
        for (const contents of ['not json', '{}', '[]', '[0]', '[1,1]']) {
            const temporary = tempAllowlist(contents);
            try {
                const world = new FakeWorld([issue(1, ['status:active'], null)], []);
                const wire = makeDeps(world);
                await expect(
                    runMigrateTrackerStatusCli(['--apply', '--legacy-allowlist', temporary.path, '--json'], wire.deps)
                ).rejects.toThrow(/legacy allowlist/);
                expect(wire.counts()).toEqual({ bind: 0, lease: 0, authenticate: 0, dispose: 0 });
                expect(world.writes).toEqual([]);
            } finally {
                temporary.cleanup();
            }
        }
    });

    it('refuses the whole allowlist before any write when a listed issue is not legacy-label-only-active', async () => {
        const world = new FakeWorld([issue(1, ['status:active'], null), issue(2, ['status:ready'], null)], []);
        const temporary = tempAllowlist('[1, 2]');
        try {
            const wire = makeDeps(world);
            await expect(
                runMigrateTrackerStatusCli(['--apply', '--legacy-allowlist', temporary.path, '--json'], wire.deps)
            ).rejects.toThrow(/legacy allowlist refused: #2 is set-status/);
            expect(world.writes).toEqual([]);
            expect(world.issues[1]?.native).toBeNull();
        } finally {
            temporary.cleanup();
        }
        const missing = tempAllowlist('[1, 999]');
        try {
            const wire = makeDeps(new FakeWorld([issue(1, ['status:active'], null)], []));
            await expect(
                runMigrateTrackerStatusCli(['--apply', '--legacy-allowlist', missing.path, '--json'], wire.deps)
            ).rejects.toThrow(/legacy allowlist refused: #999 is not an open issue/);
        } finally {
            missing.cleanup();
        }
    });

    it('clears only the explicitly allowlisted legacy rows to Backlog with no label or comment change, then replays idempotently', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:active'], null),
                issue(2, ['status:active', 'priority:P1'], null),
                issue(3, ['status:active'], null),
            ],
            ['bug', ...RETIRED_STATUS_LABELS]
        );
        const temporary = tempAllowlist('[2, 1]');
        try {
            const wire = makeDeps(world);
            await expect(
                runMigrateTrackerStatusCli(['--apply', '--legacy-allowlist', temporary.path, '--json'], wire.deps)
            ).resolves.toBe(0);
            const report = reportOf(wire.output());
            expect(report.legacyAllowlist).toMatchObject({ allowlist: [1, 2], alreadyCleared: [] });
            expect(report.legacyAllowlist.applied.map((row: { number: number }) => row.number)).toEqual([1, 2]);
            expect(report.legacyAllowlist.applied[0].writes).toEqual([{ kind: 'set-status', status: 'Backlog' }]);
            expect(world.issues.map((entry) => entry.native)).toEqual([
                { kind: 'workflow', name: 'Backlog' },
                { kind: 'workflow', name: 'Backlog' },
                null,
            ]);
            expect(world.issues[0]?.labels).toEqual(['status:active']);
            expect(world.issues[1]?.labels).toEqual(['status:active', 'priority:P1']);
            expect(world.writes).toHaveLength(2);
            expect(
                world.writes.every(
                    (args) =>
                        args[0] === 'api' && args[1] === 'graphql' && args.some((arg) => arg.includes('setIssueStatus'))
                )
            ).toBe(true);
            expect(world.writes.some((args) => args[0] === 'issue' || args[0] === 'label')).toBe(false);
            expect(report.before.counts['legacy-label-only-active']).toBe(3);
            expect(report.after.counts['legacy-label-only-active']).toBe(1);
            expect(report.after.counts['no-change']).toBe(2);
            expect(report.after.rows.find((row: { number: number }) => row.number === 3).class).toBe(
                'legacy-label-only-active'
            );

            const beforeReplayWrites = world.writes.length;
            const replay = makeDeps(world);
            await expect(
                runMigrateTrackerStatusCli(['--apply', '--legacy-allowlist', temporary.path, '--json'], replay.deps)
            ).resolves.toBe(0);
            const replayReport = reportOf(replay.output());
            expect(replayReport.legacyAllowlist.applied).toEqual([]);
            expect(replayReport.legacyAllowlist.alreadyCleared).toEqual([1, 2]);
            expect(world.writes).toHaveLength(beforeReplayWrites);
            expect(world.issues[2]?.native).toBeNull();
        } finally {
            temporary.cleanup();
        }
    });

    it('refuses an open issue list at the limit before classifying any issue', async () => {
        const world = new FakeWorld([], []);
        const listed = Array.from({ length: OPEN_ISSUE_LIST_LIMIT }, (_, index) => ({ number: index + 1 }));
        const gh: Gh = (args) => {
            if (args[0] === 'issue' && args[1] === 'list') {
                return JSON.stringify(listed);
            }
            throw new Error(`unexpected gh call after a full list: ${args.join(' ')}`);
        };
        const wire = makeDeps(world, gh);
        await expect(runMigrateTrackerStatusCli(['--json'], wire.deps)).rejects.toThrow(
            /open issue list reached its 1000-issue limit/
        );
        expect(world.writes).toEqual([]);
    });

    it('refuses a repository label list at the limit before deleting labels', async () => {
        const labels = Array.from({ length: REPOSITORY_LABEL_LIST_LIMIT }, (_, index) => `label-${index}`);
        const world = new FakeWorld([], labels);
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], wire.deps)).rejects.toThrow(
            /repository label list reached its 200-label limit/
        );
        expect(world.writes).toEqual([]);
        expect(world.repoLabels).toHaveLength(REPOSITORY_LABEL_LIST_LIMIT);
    });

    it('re-reads each prepared legacy target before writing and skips drift without a status write', () => {
        const setup = (mutate: (world: FakeWorld) => void) => {
            const world = new FakeWorld([issue(1, ['status:active'], null)], []);
            const plan = readTrackerStatusMigrationPlan(world.gh);
            const prepared = prepareLegacyAllowlist(plan, [1], world.gh);
            mutate(world);
            return { world, result: applyPreparedLegacyAllowlist(prepared, world.gh, () => undefined) };
        };
        const nativeDrift = setup((world) => {
            const entry = world.issues[0];
            if (entry === undefined) {
                throw new Error('missing issue #1');
            }
            entry.native = { kind: 'workflow', name: 'In progress' };
        });
        expect(nativeDrift.result.applied).toEqual([]);
        expect(nativeDrift.result.changed).toHaveLength(1);
        expect(nativeDrift.result.changed[0]).toMatchObject({
            number: 1,
            plannedClass: 'legacy-label-only-active',
            currentClass: 'no-change',
        });
        expect(nativeDrift.world.writes).toEqual([]);

        const activeClaim = setup((world) => {
            const entry = world.issues[0];
            if (entry === undefined) {
                throw new Error('missing issue #1');
            }
            entry.timeline = activeClaimTimeline();
        });
        expect(activeClaim.result.applied).toEqual([]);
        expect(activeClaim.result.changed).toHaveLength(1);
        expect(activeClaim.result.changed[0]).toMatchObject({
            number: 1,
            plannedClass: 'legacy-label-only-active',
            currentClass: 'active-claim',
        });
        expect(activeClaim.world.writes).toEqual([]);

        const labelDrift = setup((world) => {
            world.issues[0]?.labels.push('bug');
        });
        expect(labelDrift.result.applied).toEqual([]);
        expect(labelDrift.result.changed).toHaveLength(1);
        expect(labelDrift.result.changed[0]).toMatchObject({
            number: 1,
            plannedClass: 'legacy-label-only-active',
            currentClass: 'legacy-label-only-active',
        });
        expect(labelDrift.world.writes).toEqual([]);
    });

    it('resume-apply ordinary applies only the limited structural candidates without a full plan reread', async () => {
        const world = mixedWorld();
        const wire = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '2', '--json'], wire.deps)
        ).resolves.toBe(0);
        const report = reportOf(wire.output());
        expect(report).toMatchObject({
            command: 'issue:migrate-status',
            mode: 'resume-apply',
            scope: 'ordinary',
            limit: 2,
            openIssues: 11,
            candidateCount: 3,
            examined: 2,
            changed: [],
            failed: [],
            stopped: null,
        });
        expect(report.applied.map((row: { number: number }) => row.number)).toEqual([1, 2]);
        expect(world.writes).toHaveLength(3);
        expect(world.issues.find((entry) => entry.number === 3)?.native).toEqual({
            kind: 'workflow',
            name: 'Backlog',
        });
        expect(world.issues.find((entry) => entry.number === 3)?.labels).not.toContain('needs-evidence');
        expect(wire.counts()).toEqual({ bind: 1, lease: 1, authenticate: 1, dispose: 1 });
        expect(world.calls.some((args) => args[0] === 'issue' && args[1] === 'list')).toBe(false);
        expect(world.calls.filter((args) => args[0] === 'api' && args[1] === '--paginate')).toHaveLength(8);
        const stateNumbers = world.calls
            .filter(
                (args) =>
                    args[0] === 'api' &&
                    args[1] === 'graphql' &&
                    (args.find((arg) => arg.startsWith('query=')) ?? '').includes('planningStatuses') &&
                    args.some((arg) => arg.startsWith('number='))
            )
            .map((args) => Number(args.find((arg) => arg.startsWith('number='))?.slice('number='.length)));
        expect(new Set(stateNumbers)).toEqual(new Set([1, 2]));

        const second = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '2', '--json'], second.deps)
        ).resolves.toBe(0);
        const secondReport = reportOf(second.output());
        expect(secondReport).toMatchObject({ candidateCount: 1, examined: 1, changed: [], failed: [], stopped: null });
        expect(secondReport.applied.map((row: { number: number }) => row.number)).toEqual([3]);
        expect(world.issues.find((entry) => entry.number === 3)?.labels).toContain('needs-evidence');
        expect(world.writes).toHaveLength(4);

        const third = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '2', '--json'], third.deps)
        ).resolves.toBe(0);
        const thirdReport = reportOf(third.output());
        expect(thirdReport).toMatchObject({ candidateCount: 0, examined: 0, applied: [], changed: [], failed: [] });
        expect(world.writes).toHaveLength(4);
    });

    it('stops on the first rate-limit response and reports the current candidate as unconfirmed', async () => {
        const world = mixedWorld();
        let throttled = false;
        let callsAfterThrottle = 0;
        const gh: Gh = (args) => {
            if (throttled) {
                callsAfterThrottle += 1;
            }
            if (
                !throttled &&
                args[0] === 'api' &&
                args[1] === '--paginate' &&
                (args.find((arg) => arg.includes('/timeline')) ?? '').includes('/issues/2/')
            ) {
                throttled = true;
                throw new Error('gh: API rate limit exceeded for user ID 1. HTTP 403');
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '3', '--json'], wire.deps)
        ).resolves.toBe(1);
        const report = reportOf(wire.output());
        expect(report.applied.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.changed).toEqual([]);
        expect(report.failed).toEqual([]);
        expect(report.stopped).toMatchObject({ number: 2, phase: 'recheck' });
        expect(callsAfterThrottle).toBe(0);
        expect(world.writes).toHaveLength(1);
        expect(world.issues.find((entry) => entry.number === 2)?.native).toBeNull();
        expect(world.issues.find((entry) => entry.number === 3)?.labels).not.toContain('needs-evidence');
    });

    it('treats a throttled write as unconfirmed and resumes without rewriting the row', async () => {
        const world = mixedWorld();
        let throttled = false;
        const gh: Gh = (args) => {
            if (
                !throttled &&
                args[0] === 'api' &&
                args[1] === 'graphql' &&
                (args.find((arg) => arg.startsWith('query=')) ?? '').includes('setIssueStatus') &&
                args.includes('issueId=I_2')
            ) {
                world.gh(args);
                throttled = true;
                throw new Error('gh: API rate limit exceeded for user ID 1. HTTP 429');
            }
            return world.gh(args);
        };
        const wire = makeDeps(world, gh);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '3', '--json'], wire.deps)
        ).resolves.toBe(1);
        const report = reportOf(wire.output());
        expect(report.applied.map((row: { number: number }) => row.number)).toEqual([1]);
        expect(report.failed).toEqual([]);
        expect(report.stopped).toMatchObject({ number: 2, phase: 'write' });
        expect(report.stopped.writes).toEqual([
            { kind: 'set-status', status: 'Backlog' },
            { kind: 'add-label', label: 'tracking' },
        ]);
        expect(world.issues.find((entry) => entry.number === 2)?.native).toEqual({
            kind: 'workflow',
            name: 'Backlog',
        });
        expect(world.issues.find((entry) => entry.number === 2)?.labels).not.toContain('tracking');
        expect(world.writes).toHaveLength(2);

        const resume = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '1', '--json'], resume.deps)
        ).resolves.toBe(0);
        const resumeReport = reportOf(resume.output());
        expect(resumeReport.applied).toEqual([
            {
                number: 2,
                class: 'add-label',
                writes: [{ kind: 'add-label', label: 'tracking' }],
            },
        ]);
        expect(world.issues.find((entry) => entry.number === 2)?.labels).toContain('tracking');
        expect(
            world.writes.filter(
                (args) =>
                    (args.find((arg) => arg.startsWith('query=')) ?? '').includes('setIssueStatus') &&
                    args.includes('issueId=I_2')
            )
        ).toHaveLength(1);
    });

    it('resume-apply conflicts requires the explicit option and applies only ready conflict candidates', async () => {
        const world = new FakeWorld(
            [
                issue(1, ['status:ready'], { kind: 'workflow', name: 'Backlog' }),
                issue(2, ['status:ready'], null),
                issue(3, ['status:ready'], { kind: 'workflow', name: 'In progress' }),
                issue(4, ['status:ready', 'status:tracking'], { kind: 'workflow', name: 'Backlog' }),
                issue(5, ['status:ready'], { kind: 'workflow', name: 'Backlog' }, activeClaimTimeline()),
            ],
            [...RETIRED_STATUS_LABELS]
        );
        const refused = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(
                ['--apply', '--resume-apply', 'conflicts', '--limit', '10', '--json'],
                refused.deps
            )
        ).rejects.toThrow(/requires --resolve-ready-conflicts/);
        expect(world.writes).toEqual([]);

        const wire = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(
                ['--apply', '--resolve-ready-conflicts', '--resume-apply', 'conflicts', '--limit', '10', '--json'],
                wire.deps
            )
        ).resolves.toBe(0);
        const report = reportOf(wire.output());
        expect(report).toMatchObject({ scope: 'conflicts', candidateCount: 2, examined: 2, failed: [], stopped: null });
        expect(report.applied).toEqual([
            { number: 1, class: 'conflict-native', writes: [{ kind: 'set-status', status: 'Todo' }] },
        ]);
        expect(report.changed).toHaveLength(1);
        expect(report.changed[0]).toMatchObject({ number: 5, currentClass: 'active-claim' });
        expect(world.issues.find((entry) => entry.number === 1)?.native).toEqual({ kind: 'workflow', name: 'Todo' });
        expect(world.issues.find((entry) => entry.number === 2)?.native).toBeNull();
        expect(world.issues.find((entry) => entry.number === 3)?.native).toEqual({
            kind: 'workflow',
            name: 'In progress',
        });
        expect(world.writes).toHaveLength(1);
    });

    it('resume-apply reads every metadata page but reads timelines only for structural candidates', async () => {
        const entries: WorldIssue[] = [];
        for (let number = 1; number <= 100; number += 1) {
            entries.push(issue(number, ['status:tracking', 'tracking'], { kind: 'workflow', name: 'Backlog' }));
        }
        entries.push(issue(101, ['status:ready'], null));
        const world = new FakeWorld(entries, [...RETIRED_STATUS_LABELS, 'tracking', 'needs-evidence']);
        const wire = makeDeps(world);
        await expect(
            runMigrateTrackerStatusCli(['--apply', '--resume-apply', 'ordinary', '--limit', '1', '--json'], wire.deps)
        ).resolves.toBe(0);
        const report = reportOf(wire.output());
        expect(report).toMatchObject({ openIssues: 101, candidateCount: 1, examined: 1 });
        expect(report.applied.map((row: { number: number }) => row.number)).toEqual([101]);
        const metadataCalls = world.calls.filter(
            (args) =>
                args[0] === 'api' &&
                args[1] === 'graphql' &&
                (args.find((arg) => arg.startsWith('query=')) ?? '').includes('issues(states:[OPEN]')
        );
        expect(metadataCalls).toHaveLength(2);
        expect(metadataCalls[1]).toContain('after=100');
        expect(world.calls.filter((args) => args[0] === 'api' && args[1] === '--paginate')).toHaveLength(4);
    });

    it('resume-apply refuses missing plain labels before any write and names the missing labels', async () => {
        for (const missing of ['tracking', 'needs-evidence']) {
            const world = mixedWorld();
            world.repoLabels = world.repoLabels.filter((label) => label !== missing);
            const wire = makeDeps(world);
            await expect(
                runMigrateTrackerStatusCli(
                    ['--apply', '--resume-apply', 'ordinary', '--limit', '3', '--json'],
                    wire.deps
                )
            ).rejects.toThrow(new RegExp(`missing required plain label\\(s\\): ${missing}`));
            expect(world.writes).toEqual([]);
            expect(wire.output()).toBe('');
        }
        const world = mixedWorld();
        expect(() =>
            runTrackerStatusMigration(
                { apply: false, retireLabels: false, json: false, resumeApply: 'ordinary', limit: 1 },
                world.gh,
                () => undefined,
                () => undefined
            )
        ).toThrow(/--resume-apply requires --apply/);
        expect(world.calls).toEqual([]);
    });

    it('answers help without launcher environment or credentials and parses flags strictly', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await expect(runMigrateTrackerStatusCli(['--help'])).resolves.toBe(0);
            const lines = log.mock.calls.map((call) => call.join(' ')).join('\n');
            expect(lines).toContain(
                'issue:migrate-status [--apply] [--resolve-active-claims] [--only <issue>] [--resolve-ready-conflicts] [--legacy-allowlist <path>] [--retire-labels] [--resume-apply ordinary|conflicts] [--limit <n>] [--json]'
            );
            expect(lines).toContain('--resume-apply ordinary|conflicts');
            expect(lines).toContain('--limit <n>');
        } finally {
            log.mockRestore();
        }
        expect(parseMigrateStatusArgs([])).toEqual({
            help: false,
            apply: false,
            retireLabels: false,
            json: false,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
        });
        expect(parseMigrateStatusArgs(['--apply', '--retire-labels', '--json'])).toEqual({
            help: false,
            apply: true,
            retireLabels: true,
            json: true,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
        });
        expect(parseMigrateStatusArgs(['--apply', '--legacy-allowlist', ' /tmp/issues.json '])).toEqual({
            help: false,
            apply: true,
            retireLabels: false,
            json: false,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
            legacyAllowlist: '/tmp/issues.json',
        });
        expect(parseMigrateStatusArgs(['--apply', '--only', ' 12 '])).toEqual({
            help: false,
            apply: true,
            retireLabels: false,
            json: false,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
            only: 12,
        });
        expect(parseMigrateStatusArgs(['--resolve-active-claims', '--json'])).toEqual({
            help: false,
            apply: false,
            retireLabels: false,
            json: true,
            resolveActiveClaims: true,
            resolveReadyConflicts: false,
        });
        expect(() => parseMigrateStatusArgs(['--apply', '--apply'])).toThrow(/duplicate option: --apply/);
        expect(() => parseMigrateStatusArgs(['--retire-labels', '--retire-labels'])).toThrow(
            /duplicate option: --retire-labels/
        );
        expect(() => parseMigrateStatusArgs(['--json', '--json'])).toThrow(/duplicate option: --json/);
        expect(() => parseMigrateStatusArgs(['--help', '--apply'])).toThrow(/--help takes no other arguments/);
        expect(() => parseMigrateStatusArgs(['--force'])).toThrow(/unknown option: --force/);
        expect(() => parseMigrateStatusArgs(['--only', '12'])).toThrow(/--only requires --apply/);
        expect(() => parseMigrateStatusArgs(['--apply', '--only', '0'])).toThrow(/positive issue number/);
        expect(() => parseMigrateStatusArgs(['--apply', '--only', 'abc'])).toThrow(/positive issue number/);
        expect(() => parseMigrateStatusArgs(['--apply', '--only', '1', '--only', '2'])).toThrow(
            /duplicate option: --only/
        );
        expect(() => parseMigrateStatusArgs(['--apply', '--only', '1', '--retire-labels'])).toThrow(
            /--only cannot be combined/
        );
        for (const other of [
            ['--resolve-ready-conflicts'],
            ['--apply', '--legacy-allowlist', '/tmp/issues.json'],
            ['--retire-labels'],
        ]) {
            expect(() => parseMigrateStatusArgs(['--resolve-active-claims', ...other])).toThrow(/active-claim batch/);
        }
        expect(parseMigrateStatusArgs(['--apply', '--resume-apply', ' ordinary ', '--limit', ' 25 '])).toEqual({
            help: false,
            apply: true,
            retireLabels: false,
            json: false,
            resolveActiveClaims: false,
            resolveReadyConflicts: false,
            resumeApply: 'ordinary',
            limit: 25,
        });
        expect(
            parseMigrateStatusArgs([
                '--apply',
                '--resolve-ready-conflicts',
                '--resume-apply',
                'conflicts',
                '--limit',
                '5',
                '--json',
            ])
        ).toEqual({
            help: false,
            apply: true,
            retireLabels: false,
            json: true,
            resolveActiveClaims: false,
            resolveReadyConflicts: true,
            resumeApply: 'conflicts',
            limit: 5,
        });
        expect(() => parseMigrateStatusArgs(['--resume-apply', 'ordinary', '--limit', '5'])).toThrow(
            /--resume-apply requires --apply/
        );
        expect(() => parseMigrateStatusArgs(['--apply', '--resume-apply', 'ordinary'])).toThrow(
            /--resume-apply requires --limit/
        );
        expect(() => parseMigrateStatusArgs(['--apply', '--limit', '5'])).toThrow(/--limit requires --resume-apply/);
        expect(() => parseMigrateStatusArgs(['--apply', '--resume-apply', 'all', '--limit', '5'])).toThrow(
            /must be ordinary or conflicts/
        );
        expect(() => parseMigrateStatusArgs(['--apply', '--resume-apply', 'conflicts', '--limit', '5'])).toThrow(
            /requires --resolve-ready-conflicts/
        );
        expect(() =>
            parseMigrateStatusArgs([
                '--apply',
                '--resolve-ready-conflicts',
                '--resume-apply',
                'ordinary',
                '--limit',
                '5',
            ])
        ).toThrow(/cannot be combined with --resolve-ready-conflicts/);
        expect(() => parseMigrateStatusArgs(['--apply', '--resume-apply', 'ordinary', '--limit', '0'])).toThrow(
            /positive integer/
        );
        expect(() =>
            parseMigrateStatusArgs(['--apply', '--resume-apply', 'ordinary', '--limit', '5', '--only', '1'])
        ).toThrow(/cannot be combined/);
        expect(() =>
            parseMigrateStatusArgs(['--apply', '--resume-apply', 'ordinary', '--limit', '5', '--limit', '6'])
        ).toThrow(/duplicate option: --limit/);
    });
});
