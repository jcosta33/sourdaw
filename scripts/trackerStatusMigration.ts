import type { IssueNativeStatus, WorkflowStatusName } from './issueStatus.ts';

/** The four workflow labels retired in favour of the native issue status. */
export const RETIRED_STATUS_LABELS = [
    'status:ready',
    'status:active',
    'status:tracking',
    'status:needs-evidence',
] as const;

export const TRACKER_MIGRATION_CLASSES = [
    'set-status',
    'add-label',
    'no-change',
    'conflict-native',
    'conflict-labels',
    'active-claim',
    'legacy-label-only-active',
    'unrecognized-native',
] as const;

export type TrackerMigrationClass = (typeof TRACKER_MIGRATION_CLASSES)[number];

export type TrackerMigrationWrite =
    { kind: 'set-status'; status: WorkflowStatusName } | { kind: 'add-label'; label: 'tracking' | 'needs-evidence' };

export type TrackerMigrationRow = {
    number: number;
    class: TrackerMigrationClass;
    target: WorkflowStatusName | null;
    writes: TrackerMigrationWrite[];
    labels: string[];
    nativeStatus: string;
    nativeStatusKind: IssueNativeStatus['kind'];
    activeClaimTokens: number;
    detail?: string;
};

export type TrackerMigrationPlan = {
    rows: TrackerMigrationRow[];
    counts: Record<TrackerMigrationClass, number>;
    openIssues: number;
    closedIssues: number;
    pendingWrites: number;
    writeCount: number;
    ambiguousActiveClaims: number;
};

export type TrackerIssueClassificationInput = {
    number: number;
    labels: readonly string[];
    status: IssueNativeStatus;
    activeClaimTokens: number;
};

type StatusLabelRule = {
    target: WorkflowStatusName;
    plainLabel?: 'tracking' | 'needs-evidence';
};

const STATUS_LABEL_RULES: Readonly<Record<string, StatusLabelRule>> = {
    'status:ready': { target: 'Todo' },
    'status:tracking': { target: 'Backlog', plainLabel: 'tracking' },
    'status:needs-evidence': { target: 'Backlog', plainLabel: 'needs-evidence' },
};

const CONFLICT_CLASSES: readonly TrackerMigrationClass[] = [
    'conflict-native',
    'conflict-labels',
    'active-claim',
    'legacy-label-only-active',
    'unrecognized-native',
];

function nativeStatusName(status: IssueNativeStatus): string {
    if (status.kind === 'unset') {
        return 'unset';
    }
    return status.name;
}

function row(
    input: TrackerIssueClassificationInput,
    values: Omit<TrackerMigrationRow, 'number' | 'labels' | 'nativeStatus' | 'nativeStatusKind' | 'activeClaimTokens'>
): TrackerMigrationRow {
    return {
        number: input.number,
        labels: [...input.labels],
        nativeStatus: nativeStatusName(input.status),
        nativeStatusKind: input.status.kind,
        activeClaimTokens: input.activeClaimTokens,
        ...values,
    };
}

function addLabelWrite(plainLabel: 'tracking' | 'needs-evidence'): TrackerMigrationWrite {
    return { kind: 'add-label', label: plainLabel };
}

/**
 * Classifies one open issue from its native status, labels and current-epoch active claim count.
 * The order matters: an active claim is held regardless of its label or native status; an
 * unrecognized native status is always its own held class; a lone stale status:active label is
 * only the legacy-label-only-active class while the native status is unset. Once a recognized
 * native workflow status exists, it is authoritative and the old label is a no-change row. The
 * remaining rows derive one unambiguous target from exactly one known status label.
 */
export function classifyTrackerStatusIssue(input: TrackerIssueClassificationInput): TrackerMigrationRow {
    const statusLabels = input.labels.filter((label) => label.startsWith('status:'));
    if (input.activeClaimTokens > 0) {
        const detail =
            input.activeClaimTokens > 1
                ? `ambiguous: ${input.activeClaimTokens} current-epoch active claim tokens`
                : 'held: one current-epoch active claim token';
        return row(input, { class: 'active-claim', target: null, writes: [], detail });
    }
    if (input.status.kind === 'unrecognized') {
        return row(input, {
            class: 'unrecognized-native',
            target: null,
            writes: [],
            detail: `unrecognized native status "${input.status.name}" is never normalized`,
        });
    }
    if (statusLabels.length > 1) {
        return row(input, {
            class: 'conflict-labels',
            target: null,
            writes: [],
            detail: `multiple status labels: ${statusLabels.join(', ')}`,
        });
    }
    if (statusLabels.length === 1 && statusLabels[0] === 'status:active') {
        if (input.status.kind === 'workflow') {
            return row(input, {
                class: 'no-change',
                target: input.status.name,
                writes: [],
                detail: 'stale status:active label; the native workflow status is authoritative',
            });
        }
        return row(input, {
            class: 'legacy-label-only-active',
            target: null,
            writes: [],
            detail: 'status:active label without a current-epoch claim token and without a native status',
        });
    }
    if (statusLabels.length === 0) {
        if (input.status.kind === 'workflow') {
            return row(input, {
                class: 'no-change',
                target: input.status.name,
                writes: [],
                detail: 'no status label with a recognized native workflow status',
            });
        }
        return row(input, {
            class: 'conflict-labels',
            target: null,
            writes: [],
            detail: 'no status label and no native workflow status; cannot derive a target',
        });
    }
    const statusLabel = statusLabels[0];
    if (statusLabel === undefined) {
        return row(input, {
            class: 'conflict-labels',
            target: null,
            writes: [],
            detail: 'no status label and no native workflow status; cannot derive a target',
        });
    }
    const rule = Object.hasOwn(STATUS_LABEL_RULES, statusLabel) ? STATUS_LABEL_RULES[statusLabel] : undefined;
    if (rule === undefined) {
        return row(input, {
            class: 'conflict-labels',
            target: null,
            writes: [],
            detail: `unknown status label: ${statusLabel}`,
        });
    }
    const needsPlainLabel = rule.plainLabel !== undefined && !input.labels.includes(rule.plainLabel);
    if (input.status.kind === 'unset') {
        const writes: TrackerMigrationWrite[] = [{ kind: 'set-status', status: rule.target }];
        if (needsPlainLabel && rule.plainLabel !== undefined) {
            writes.push(addLabelWrite(rule.plainLabel));
        }
        return row(input, { class: 'set-status', target: rule.target, writes });
    }
    if (input.status.name === rule.target) {
        if (needsPlainLabel && rule.plainLabel !== undefined) {
            return row(input, {
                class: 'add-label',
                target: rule.target,
                writes: [addLabelWrite(rule.plainLabel)],
            });
        }
        return row(input, { class: 'no-change', target: rule.target, writes: [] });
    }
    return row(input, {
        class: 'conflict-native',
        target: rule.target,
        writes: [],
        detail: `native status "${nativeStatusName(input.status)}" is not the permitted target "${rule.target}" for ${statusLabel}`,
    });
}

export function buildTrackerStatusMigrationPlan(
    rows: readonly TrackerMigrationRow[],
    closedIssues: number
): TrackerMigrationPlan {
    const sorted = [...rows].sort((left, right) => left.number - right.number);
    const counts = Object.fromEntries(TRACKER_MIGRATION_CLASSES.map((migrationClass) => [migrationClass, 0])) as Record<
        TrackerMigrationClass,
        number
    >;
    for (const row of sorted) {
        counts[row.class] += 1;
    }
    return {
        rows: sorted,
        counts,
        openIssues: sorted.length,
        closedIssues,
        pendingWrites: sorted.filter((row) => row.writes.length > 0).length,
        writeCount: sorted.reduce((total, row) => total + row.writes.length, 0),
        ambiguousActiveClaims: sorted.filter((row) => row.class === 'active-claim' && row.activeClaimTokens > 1).length,
    };
}

export function trackerMigrationPlanSummaryLines(plan: TrackerMigrationPlan): string[] {
    return [
        `open issues: ${plan.openIssues}; closed issues excluded: ${plan.closedIssues}`,
        ...TRACKER_MIGRATION_CLASSES.map((migrationClass) => `${migrationClass}: ${plan.counts[migrationClass]}`),
        `pending writes: ${plan.pendingWrites} issue(s), ${plan.writeCount} write(s)`,
        `ambiguous active claims: ${plan.ambiguousActiveClaims}`,
    ];
}

/** A clean plan has every open issue already no-change with a recognized native workflow status. */
export function trackerStatusRetirementBlockers(plan: TrackerMigrationPlan): string[] {
    const blockers: string[] = [];
    if (plan.pendingWrites > 0) {
        blockers.push(`${plan.pendingWrites} issue(s) still have pending writes`);
    }
    for (const migrationClass of CONFLICT_CLASSES) {
        const count = plan.counts[migrationClass];
        if (count > 0) {
            blockers.push(`${migrationClass}: ${count}`);
        }
    }
    return blockers;
}

export function sameTrackerMigrationWrites(
    left: readonly TrackerMigrationWrite[],
    right: readonly TrackerMigrationWrite[]
): boolean {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function sameLabelSet(left: readonly string[], right: readonly string[]): boolean {
    const a = [...new Set(left)].sort();
    const b = [...new Set(right)].sort();
    return a.length === b.length && a.every((label, index) => label === b[index]);
}

/** The plain repository labels required by the plan's add-label writes. */
export function trackerMigrationRequiredPlainLabels(plan: TrackerMigrationPlan): string[] {
    const labels = new Set<string>();
    for (const row of plan.rows) {
        for (const write of row.writes) {
            if (write.kind === 'add-label') {
                labels.add(write.label);
            }
        }
    }
    return [...labels].sort();
}

/**
 * The lead's separately approved second batch: a conflict-native row whose native status is
 * Backlog, whose only status label is status:ready, and whose label-derived target is Todo.
 * No other conflict shape is eligible.
 */
export function isReadyConflictCandidate(row: TrackerMigrationRow): boolean {
    if (row.class !== 'conflict-native' || row.nativeStatusKind !== 'workflow' || row.target !== 'Todo') {
        return false;
    }
    if (row.nativeStatus !== 'Backlog') {
        return false;
    }
    const statusLabels = row.labels.filter((label) => label.startsWith('status:'));
    return statusLabels.length === 1 && statusLabels[0] === 'status:ready';
}

export function readyConflictCandidates(plan: TrackerMigrationPlan): TrackerMigrationRow[] {
    return plan.rows.filter(isReadyConflictCandidate);
}

/**
 * A legacy-label-only-active row the allowlist has already cleared: the native status is Backlog
 * and the only remaining status label, if any, is the stale status:active label. This is what an
 * idempotent replay of the same allowlist observes.
 */
export function isClearedLegacyLabelOnlyRow(row: TrackerMigrationRow): boolean {
    if (row.class !== 'no-change' || row.nativeStatusKind !== 'workflow' || row.nativeStatus !== 'Backlog') {
        return false;
    }
    if (row.activeClaimTokens !== 0) {
        return false;
    }
    const statusLabels = row.labels.filter((label) => label.startsWith('status:'));
    return statusLabels.length === 0 || (statusLabels.length === 1 && statusLabels[0] === 'status:active');
}

function expectedPlainLabelsForAppliedRow(row: TrackerMigrationRow): string[] {
    if (row.labels.includes('status:tracking')) {
        return ['tracking'];
    }
    if (row.labels.includes('status:needs-evidence')) {
        return ['needs-evidence'];
    }
    return [];
}

/** Verifies an applied ordinary row against its target, expected plain labels and no-change class. */
export function ordinaryAppliedPostcondition(
    planned: TrackerMigrationRow | undefined,
    after: TrackerMigrationRow | undefined
): string | null {
    if (after === undefined) {
        return 'post-apply verification observed no row; expected no-change';
    }
    if (after.class !== 'no-change') {
        return `post-apply verification observed ${after.class}; expected no-change`;
    }
    if (planned === undefined) {
        return 'post-apply verification has no planned row to compare';
    }
    if (planned.target === null) {
        return `issue #${planned.number} has no planned native-status target`;
    }
    if (after.nativeStatusKind !== 'workflow' || after.nativeStatus !== planned.target) {
        return `post-apply verification observed native status ${after.nativeStatus}; expected ${planned.target}`;
    }
    const missing = expectedPlainLabelsForAppliedRow(planned).filter((label) => !after.labels.includes(label));
    if (missing.length > 0) {
        return `post-apply verification is missing plain label(s) ${missing.join(', ')}; expected ${planned.labels.join(', ')}`;
    }
    return null;
}

/** Verifies a conflict-resolved row is no-change and still carries its Todo target. */
export function conflictAppliedPostcondition(after: TrackerMigrationRow | undefined): string | null {
    if (after === undefined) {
        return 'post-apply verification observed no row; expected no-change';
    }
    if (after.class !== 'no-change') {
        return `post-apply verification observed ${after.class}; expected no-change`;
    }
    if (after.nativeStatusKind !== 'workflow' || after.nativeStatus !== 'Todo') {
        return `post-apply verification observed native status ${after.nativeStatus}; expected Todo`;
    }
    return null;
}

/** Verifies a legacy-cleared row is Backlog with the same pre-clear label set and stale-label shape. */
export function legacyClearedPostcondition(
    planned: TrackerMigrationRow | undefined,
    after: TrackerMigrationRow | undefined
): string | null {
    if (after === undefined) {
        return 'post-apply verification observed no row; expected a cleared legacy label-only row';
    }
    if (after.class !== 'no-change') {
        return `post-apply verification observed ${after.class}; expected no-change`;
    }
    if (after.nativeStatusKind !== 'workflow' || after.nativeStatus !== 'Backlog') {
        return `post-apply verification observed native status ${after.nativeStatus}; expected Backlog`;
    }
    if (!isClearedLegacyLabelOnlyRow(after)) {
        return 'post-apply verification observed an unexpected status label shape; expected a cleared legacy label-only row';
    }
    if (planned === undefined) {
        return 'post-apply verification has no planned legacy row to compare';
    }
    if (!sameLabelSet(after.labels, planned.labels)) {
        return 'post-apply verification observed changed labels; expected the pre-clear label set';
    }
    return null;
}
