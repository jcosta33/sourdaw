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
 * The order matters: an active claim is held regardless of its label or native status; a
 * status:active label with no live claim is its own held legacy class; an unrecognized native
 * status is never normalized. The remaining rows derive one unambiguous target from exactly one
 * known status label.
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
    if (input.labels.includes('status:active')) {
        return row(input, {
            class: 'legacy-label-only-active',
            target: null,
            writes: [],
            detail: 'status:active label without a current-epoch claim token',
        });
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
    if (input.status.kind === 'workflow' && input.status.name === rule.target) {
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
