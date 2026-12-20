import { describe, expect, it, vi } from 'vitest';

import { ORCHESTRATOR_USER_NODE_ID } from '../githubAppIdentity.ts';
import { claimCommentBody, type Gh, type TimelineEntry } from '../claimTrackerIssue.ts';
import {
    runMigrateTrackerStatusCli,
    parseMigrateStatusArgs,
    type MigrateStatusCliDeps,
} from '../migrateTrackerStatus.ts';
import { RETIRED_STATUS_LABELS } from '../trackerStatusMigration.ts';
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

type WorldIssue = {
    number: number;
    state: 'OPEN' | 'CLOSED';
    labels: string[];
    native: WorldNative | null;
    timeline: TimelineEntry[];
};

function issue(
    number: number,
    labels: string[],
    native: WorldNative | null,
    timeline: TimelineEntry[] = []
): WorldIssue {
    return { number, state: 'OPEN', labels, native, timeline };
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
    return JSON.parse(output) as Record<string, any>;
}

function countsOf(plan: Record<string, any>): Record<string, number> {
    return plan.counts as Record<string, number>;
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
            issue(7, ['status:active'], { kind: 'workflow', name: 'Backlog' }),
            issue(8, ['status:ready'], { kind: 'unrecognized', name: 'Draft' }),
            issue(9, ['status:ready', 'status:tracking'], null),
            issue(10, [], { kind: 'workflow', name: 'In review' }),
            issue(11, ['status:tracking', 'tracking'], { kind: 'workflow', name: 'Backlog' }),
        ],
        ['bug', 'tracking', ...RETIRED_STATUS_LABELS],
        42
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

    it('refuses to retire labels while held classes remain, without deleting anything', async () => {
        const world = new FakeWorld(
            [
                issue(1, [], { kind: 'workflow', name: 'Todo' }),
                issue(2, ['status:active'], { kind: 'workflow', name: 'Backlog' }),
            ],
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

    it('deletes exactly the four retired labels on a clean plan, verifies, and treats a repeated run as done', async () => {
        const world = new FakeWorld(
            [
                issue(1, [], { kind: 'workflow', name: 'Todo' }),
                issue(2, ['tracking'], { kind: 'workflow', name: 'Backlog' }),
            ],
            ['bug', 'tracking', ...RETIRED_STATUS_LABELS]
        );
        const wire = makeDeps(world);
        await expect(runMigrateTrackerStatusCli(['--retire-labels', '--json'], wire.deps)).resolves.toBe(0);
        const report = reportOf(wire.output());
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

    it('answers help without launcher environment or credentials and parses flags strictly', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        try {
            await expect(runMigrateTrackerStatusCli(['--help'])).resolves.toBe(0);
            const lines = log.mock.calls.map((call) => call.join(' ')).join('\n');
            expect(lines).toContain('issue:migrate-status [--apply] [--retire-labels] [--json]');
        } finally {
            log.mockRestore();
        }
        expect(parseMigrateStatusArgs([])).toEqual({
            help: false,
            apply: false,
            retireLabels: false,
            json: false,
        });
        expect(parseMigrateStatusArgs(['--apply', '--retire-labels', '--json'])).toEqual({
            help: false,
            apply: true,
            retireLabels: true,
            json: true,
        });
        expect(() => parseMigrateStatusArgs(['--apply', '--apply'])).toThrow(/duplicate option: --apply/);
        expect(() => parseMigrateStatusArgs(['--retire-labels', '--retire-labels'])).toThrow(
            /duplicate option: --retire-labels/
        );
        expect(() => parseMigrateStatusArgs(['--json', '--json'])).toThrow(/duplicate option: --json/);
        expect(() => parseMigrateStatusArgs(['--help', '--apply'])).toThrow(/--help takes no other arguments/);
        expect(() => parseMigrateStatusArgs(['--force'])).toThrow(/unknown option: --force/);
    });
});
