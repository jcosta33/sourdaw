import { describe, expect, it } from 'vitest';

import { activeClaimTokens, claimCommentBody, releasedClaimBody, type TimelineEntry } from '../claimTrackerIssue.ts';
import { ORCHESTRATOR_USER_NODE_ID } from '../githubAppIdentity.ts';
import {
    RETIRED_STATUS_LABELS,
    TRACKER_MIGRATION_CLASSES,
    buildTrackerStatusMigrationPlan,
    classifyTrackerStatusIssue,
    isClearedLegacyLabelOnlyRow,
    isReadyConflictCandidate,
    readyConflictCandidates,
    trackerStatusRetirementBlockers,
    type TrackerMigrationClass,
    type TrackerMigrationRow,
} from '../trackerStatusMigration.ts';

import type { IssueNativeStatus, WorkflowStatusName } from '../issueStatus.ts';

const TOKEN = '11111111-1111-4111-8111-111111111111';

function workflow(name: WorkflowStatusName): IssueNativeStatus {
    return { kind: 'workflow', name, id: `ID_${name.replace(' ', '_')}` };
}

function classify(labels: string[], status: IssueNativeStatus, activeClaimTokens = 0): TrackerMigrationRow {
    return classifyTrackerStatusIssue({ number: 12, labels, status, activeClaimTokens });
}

const UNRECOGNIZED: IssueNativeStatus = { kind: 'unrecognized', name: 'Draft', id: 'ID_DRAFT' };

describe('classifyTrackerStatusIssue', () => {
    it('sets ready to Todo without adding a plain label', () => {
        const row = classify(['bug', 'status:ready'], { kind: 'unset' });
        expect(row.class).toBe('set-status');
        expect(row.target).toBe('Todo');
        expect(row.writes).toEqual([{ kind: 'set-status', status: 'Todo' }]);
    });

    it('sets tracking and needs-evidence to Backlog and adds the required plain label', () => {
        expect(classify(['status:tracking'], { kind: 'unset' }).writes).toEqual([
            { kind: 'set-status', status: 'Backlog' },
            { kind: 'add-label', label: 'tracking' },
        ]);
        expect(classify(['status:needs-evidence'], { kind: 'unset' }).writes).toEqual([
            { kind: 'set-status', status: 'Backlog' },
            { kind: 'add-label', label: 'needs-evidence' },
        ]);
        expect(classify(['status:tracking', 'tracking'], { kind: 'unset' }).writes).toEqual([
            { kind: 'set-status', status: 'Backlog' },
        ]);
    });

    it('adds only the missing plain label when the native status already equals the target', () => {
        const row = classify(['status:tracking'], workflow('Backlog'));
        expect(row.class).toBe('add-label');
        expect(row.target).toBe('Backlog');
        expect(row.writes).toEqual([{ kind: 'add-label', label: 'tracking' }]);
        expect(classify(['status:tracking', 'tracking'], workflow('Backlog')).class).toBe('no-change');
        expect(classify(['status:needs-evidence'], workflow('Backlog')).writes).toEqual([
            { kind: 'add-label', label: 'needs-evidence' },
        ]);
    });

    it('reports no-change for matching native status and for recognized status with no status label', () => {
        expect(classify(['status:ready'], workflow('Todo')).class).toBe('no-change');
        expect(classify(['status:ready'], workflow('Todo')).writes).toEqual([]);
        expect(classify([], workflow('Todo')).class).toBe('no-change');
        expect(classify([], workflow('In progress')).class).toBe('no-change');
        expect(classify([], workflow('In review')).class).toBe('no-change');
        expect(classify(['bug'], workflow('Backlog')).class).toBe('no-change');
    });

    it('flags a recognized native status that is not the permitted target', () => {
        for (const [label, native] of [
            ['status:ready', 'Backlog'],
            ['status:ready', 'In progress'],
            ['status:tracking', 'Todo'],
            ['status:needs-evidence', 'In review'],
        ] as const) {
            const row = classify([label], workflow(native));
            expect(row.class, `${label} with ${native}`).toBe('conflict-native');
            expect(row.writes).toEqual([]);
        }
    });

    it('flags multiple, unknown and missing status labels', () => {
        expect(classify(['status:ready', 'status:tracking'], { kind: 'unset' }).class).toBe('conflict-labels');
        expect(classify(['status:something-new'], { kind: 'unset' }).class).toBe('conflict-labels');
        expect(classify([], { kind: 'unset' }).class).toBe('conflict-labels');
        expect(classify(['status:ready', 'status:tracking'], workflow('Todo')).writes).toEqual([]);
    });

    it('holds every active claim, including multiple ambiguous tokens and a recognized In review status', () => {
        expect(classify(['status:ready'], { kind: 'unset' }, 1).class).toBe('active-claim');
        expect(classify(['status:active'], workflow('In review'), 1).class).toBe('active-claim');
        const ambiguous = classify(['status:active'], workflow('In progress'), 2);
        expect(ambiguous.class).toBe('active-claim');
        expect(ambiguous.activeClaimTokens).toBe(2);
        expect(ambiguous.detail).toContain('ambiguous');
        expect(ambiguous.writes).toEqual([]);
        expect(ambiguous.target).toBeNull();
    });

    it('holds status:active with no token as legacy only while the native status is unset', () => {
        const legacy = classify(['status:active'], { kind: 'unset' });
        expect(legacy.class).toBe('legacy-label-only-active');
        expect(legacy.writes).toEqual([]);
        expect(classify(['status:active'], workflow('In progress'), 1).class).toBe('active-claim');
    });

    it('treats a stale status:active label with a recognized native status as authoritative no-change', () => {
        for (const name of ['Backlog', 'Todo', 'In progress', 'In review'] as const) {
            const row = classify(['status:active'], workflow(name));
            expect(row.class, name).toBe('no-change');
            expect(row.target, name).toBe(name);
            expect(row.writes).toEqual([]);
        }
        // A release/handback leaves the stale status:active label behind together with the plain label.
        const handedBack = classify(['status:active', 'tracking'], workflow('Backlog'));
        expect(handedBack.class).toBe('no-change');
        expect(handedBack.target).toBe('Backlog');
        expect(isClearedLegacyLabelOnlyRow(handedBack)).toBe(true);
    });

    it('never normalizes an unrecognized native status, even with a legacy status:active label', () => {
        const row = classify(['status:ready'], UNRECOGNIZED);
        expect(row.class).toBe('unrecognized-native');
        expect(row.target).toBeNull();
        expect(row.writes).toEqual([]);
        expect(row.nativeStatus).toBe('Draft');
        expect(classify([], UNRECOGNIZED).class).toBe('unrecognized-native');
        const legacyLabelUnrecognized = classify(['status:active'], UNRECOGNIZED);
        expect(legacyLabelUnrecognized.class).toBe('unrecognized-native');
        expect(legacyLabelUnrecognized.writes).toEqual([]);
    });

    it('selects only Backlog + lone status:ready conflict-native rows for the opt-in batch', () => {
        const candidate = classify(['status:ready', 'bug'], workflow('Backlog'));
        expect(candidate.class).toBe('conflict-native');
        expect(isReadyConflictCandidate(candidate)).toBe(true);
        const plan = buildTrackerStatusMigrationPlan(
            [
                candidate,
                classify(['status:ready'], workflow('In progress')),
                classify(['status:tracking'], workflow('Backlog')),
                classify(['status:ready', 'status:tracking'], workflow('Backlog')),
                classify(['status:ready'], workflow('Todo')),
                classify(['status:ready'], { kind: 'unset' }),
            ],
            0
        );
        expect(readyConflictCandidates(plan).map((row) => row.class)).toEqual(['conflict-native']);
        expect(readyConflictCandidates(plan)[0]?.target).toBe('Todo');
        expect(readyConflictCandidates(plan)[0]?.number).toBe(12);
    });
});

describe('current-epoch claim boundaries', () => {
    function comment(id: number, token: string, version: 'v1' | 'v2' = 'v2'): TimelineEntry {
        return {
            event: 'commented',
            id,
            body: claimCommentBody(token, version),
            user: { node_id: ORCHESTRATOR_USER_NODE_ID },
        };
    }
    const unlabeledActive: TimelineEntry = { event: 'unlabeled', label: { name: 'status:active' } };

    it('keeps a v2 claim active across the legacy status:active unlabel event', () => {
        const entries = [comment(1, TOKEN, 'v2'), unlabeledActive];
        expect(activeClaimTokens(entries)).toHaveLength(1);
        expect(classify(['status:active'], workflow('In progress'), activeClaimTokens(entries).length).class).toBe(
            'active-claim'
        );
    });

    it('ends a v1 claim at the legacy status:active unlabel event', () => {
        const entries = [comment(1, TOKEN, 'v1'), unlabeledActive];
        expect(activeClaimTokens(entries)).toHaveLength(0);
        expect(classify(['status:active'], { kind: 'unset' }, activeClaimTokens(entries).length).class).toBe(
            'legacy-label-only-active'
        );
        expect(classify(['status:active'], workflow('In progress'), activeClaimTokens(entries).length).class).toBe(
            'no-change'
        );
    });

    it.each(['v1', 'v2'] as const)('resets a %s claim at a close/reopen lifecycle boundary', (version) => {
        const entries: TimelineEntry[] = [comment(1, TOKEN, version), { event: 'closed' }, { event: 'reopened' }];
        expect(activeClaimTokens(entries)).toHaveLength(0);
    });

    it.each(['v1', 'v2'] as const)('excludes a released %s claim comment', (version) => {
        const entries: TimelineEntry[] = [
            {
                event: 'commented',
                id: 1,
                body: releasedClaimBody({ token: TOKEN, version }),
                user: { node_id: ORCHESTRATOR_USER_NODE_ID },
            },
        ];
        expect(activeClaimTokens(entries)).toHaveLength(0);
    });
});

describe('buildTrackerStatusMigrationPlan', () => {
    it('counts every class and reports pending writes and ambiguous active claims', () => {
        const rows: TrackerMigrationRow[] = [
            classify(['status:ready'], { kind: 'unset' }),
            classify(['status:tracking'], workflow('Backlog')),
            classify([], workflow('Todo')),
            classify(['status:ready'], workflow('Backlog')),
            classify(['status:ready', 'status:tracking'], { kind: 'unset' }),
            classify(['status:active'], workflow('In progress'), 2),
            classify(['status:active'], { kind: 'unset' }),
            classify([], UNRECOGNIZED),
        ];
        const plan = buildTrackerStatusMigrationPlan(rows, 17);
        expect(Object.keys(plan.counts).sort()).toEqual([...TRACKER_MIGRATION_CLASSES].sort());
        for (const migrationClass of TRACKER_MIGRATION_CLASSES) {
            expect(plan.counts[migrationClass]).toBe(1);
        }
        expect(plan.openIssues).toBe(8);
        expect(plan.closedIssues).toBe(17);
        expect(plan.pendingWrites).toBe(2);
        expect(plan.writeCount).toBe(2);
        expect(plan.ambiguousActiveClaims).toBe(1);
    });

    it('blocks retirement until every open issue is no-change', () => {
        const cases: Array<[TrackerMigrationClass, TrackerMigrationRow]> = [
            ['set-status', classify(['status:ready'], { kind: 'unset' })],
            ['add-label', classify(['status:tracking'], workflow('Backlog'))],
            ['conflict-native', classify(['status:ready'], workflow('Backlog'))],
            ['conflict-labels', classify([], { kind: 'unset' })],
            ['active-claim', classify(['status:active'], workflow('In progress'), 1)],
            ['legacy-label-only-active', classify(['status:active'], { kind: 'unset' })],
            ['unrecognized-native', classify([], UNRECOGNIZED)],
        ];
        for (const [migrationClass, row] of cases) {
            const blockers = trackerStatusRetirementBlockers(buildTrackerStatusMigrationPlan([row], 0));
            expect(blockers.length, migrationClass).toBeGreaterThan(0);
        }
        const clean = buildTrackerStatusMigrationPlan([classify([], workflow('Todo'))], 0);
        expect(trackerStatusRetirementBlockers(clean)).toEqual([]);
        expect(RETIRED_STATUS_LABELS).toEqual([
            'status:ready',
            'status:active',
            'status:tracking',
            'status:needs-evidence',
        ]);
    });
});
