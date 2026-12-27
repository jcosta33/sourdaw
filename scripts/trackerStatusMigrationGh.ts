import { activeClaimTokens, readSettledTimeline, type Gh } from './claimTrackerIssue.ts';
import { REQUIRED_REPOSITORY, parseJson } from './githubAppIdentity.ts';
import { readIssueNativeState, setIssueStatus, type IssueNativeState } from './issueStatus.ts';
import { fail } from './prContract.ts';
import {
    RETIRED_STATUS_LABELS,
    buildTrackerStatusMigrationPlan,
    classifyTrackerStatusIssue,
    conflictAppliedPostcondition,
    isClearedLegacyLabelOnlyRow,
    isReadyConflictCandidate,
    legacyClearedPostcondition,
    ordinaryAppliedPostcondition,
    readyConflictCandidates,
    sameLabelSet,
    sameTrackerMigrationWrites,
    trackerMigrationRequiredPlainLabels,
    type TrackerMigrationClass,
    type TrackerMigrationPlan,
    type TrackerMigrationRow,
    type TrackerMigrationWrite,
} from './trackerStatusMigration.ts';

export const OPEN_ISSUE_LIST_LIMIT = 1000;
export const REPOSITORY_LABEL_LIST_LIMIT = 200;

export function openIssueListArgs(): string[] {
    return [
        'issue',
        'list',
        '--repo',
        REQUIRED_REPOSITORY,
        '--state',
        'open',
        '--limit',
        String(OPEN_ISSUE_LIST_LIMIT),
        '--json',
        'number',
    ];
}

export function closedIssueCountArgs(): string[] {
    const query = encodeURIComponent(`repo:${REQUIRED_REPOSITORY} is:issue is:closed`);
    return ['api', `search/issues?q=${query}&per_page=1`];
}

export function labelListArgs(): string[] {
    return [
        'label',
        'list',
        '--repo',
        REQUIRED_REPOSITORY,
        '--limit',
        String(REPOSITORY_LABEL_LIST_LIMIT),
        '--json',
        'name',
    ];
}

export function labelDeleteArgs(label: string): string[] {
    return ['label', 'delete', label, '--repo', REQUIRED_REPOSITORY, '--yes'];
}

export function issueAddLabelsArgs(number: number, labels: readonly string[]): string[] {
    if (labels.length === 0) {
        fail(`issue #${number} has no label to add`);
    }
    return [
        'issue',
        'edit',
        String(number),
        '--repo',
        REQUIRED_REPOSITORY,
        ...labels.flatMap((label) => ['--add-label', label]),
    ];
}

function readOpenIssueNumbers(gh: Gh): number[] {
    const value = parseJson<unknown>(gh(openIssueListArgs()), 'open issue list');
    if (!Array.isArray(value)) {
        return fail('open issue list returned malformed data');
    }
    if (value.length >= OPEN_ISSUE_LIST_LIMIT) {
        return fail(
            `open issue list reached its ${OPEN_ISSUE_LIST_LIMIT}-issue limit; refusing a possibly truncated plan`
        );
    }
    const numbers = value.map((entry) => {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            return fail('open issue list returned malformed data');
        }
        const number = (entry as { number?: unknown }).number;
        if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
            return fail('open issue list returned malformed data');
        }
        return number;
    });
    return [...new Set(numbers)].sort((left, right) => left - right);
}

function readClosedIssueCount(gh: Gh): number {
    const value = parseJson<unknown>(gh(closedIssueCountArgs()), 'closed issue count');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return fail('closed issue count returned malformed data');
    }
    const total = (value as { total_count?: unknown }).total_count;
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) {
        return fail('closed issue count returned malformed data');
    }
    return total;
}

export function readTrackerStatusMigrationPlan(gh: Gh): TrackerMigrationPlan {
    const numbers = readOpenIssueNumbers(gh);
    const closedCount = readClosedIssueCount(gh);
    const rows: TrackerMigrationRow[] = [];
    let closedAfterListing = 0;
    for (const number of numbers) {
        const state = readIssueNativeState(number, gh);
        if (state.state !== 'OPEN') {
            closedAfterListing += 1;
            continue;
        }
        const activeClaims = activeClaimTokens(readSettledTimeline(number, gh)).length;
        rows.push(
            classifyTrackerStatusIssue({
                number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            })
        );
    }
    return buildTrackerStatusMigrationPlan(rows, closedCount + closedAfterListing);
}

export type TrackerMigrationAppliedRow = {
    number: number;
    class: TrackerMigrationClass;
    writes: TrackerMigrationWrite[];
};

export type TrackerMigrationChangedRow = {
    number: number;
    plannedClass: TrackerMigrationClass;
    currentClass: TrackerMigrationClass;
    detail?: string;
};

export type TrackerMigrationFailedRow = {
    number: number;
    error: string;
    writes: TrackerMigrationWrite[];
};

export type TrackerMigrationApplyResult = {
    applied: TrackerMigrationAppliedRow[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    after: TrackerMigrationPlan;
};

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function verifyAppliedRow(row: TrackerMigrationRow, after: IssueNativeState): void {
    if (after.state !== 'OPEN') {
        fail(`issue #${row.number} is ${after.state} after applying; expected OPEN`);
    }
    if (row.target !== null) {
        if (after.status.kind !== 'workflow' || after.status.name !== row.target) {
            let observed: string;
            if (after.status.kind === 'workflow') {
                observed = after.status.name;
            } else if (after.status.kind === 'unset') {
                observed = 'unset';
            } else {
                observed = `unrecognized:${after.status.name}`;
            }
            fail(`issue #${row.number} native status read back as ${observed}; expected ${row.target}`);
        }
    }
    for (const write of row.writes) {
        if (write.kind === 'add-label' && !after.labels.includes(write.label)) {
            fail(`issue #${row.number} is missing plain label "${write.label}" after applying`);
        }
    }
}

/**
 * Applies only `set-status` and `add-label` rows. Every row is re-read first; anything that no
 * longer matches the planned pre-state is skipped and reported. Held and conflict rows are never
 * read for writing, and no label or project is ever removed here.
 */
export function applyTrackerStatusMigration(
    plan: TrackerMigrationPlan,
    gh: Gh,
    log: (message: string) => void,
    only?: number
): TrackerMigrationApplyResult {
    const applied: TrackerMigrationAppliedRow[] = [];
    const changed: TrackerMigrationChangedRow[] = [];
    const failed: TrackerMigrationFailedRow[] = [];
    for (const row of plan.rows) {
        if (row.writes.length === 0 || (only !== undefined && row.number !== only)) {
            continue;
        }
        let state: IssueNativeState;
        let current: TrackerMigrationRow;
        try {
            state = readIssueNativeState(row.number, gh);
            if (state.state !== 'OPEN') {
                changed.push({
                    number: row.number,
                    plannedClass: row.class,
                    currentClass: row.class,
                    detail: `issue is ${state.state}`,
                });
                continue;
            }
            const activeClaims = activeClaimTokens(readSettledTimeline(row.number, gh)).length;
            current = classifyTrackerStatusIssue({
                number: row.number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            });
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes: row.writes });
            continue;
        }
        if (
            current.class !== row.class ||
            !sameTrackerMigrationWrites(current.writes, row.writes) ||
            !sameLabelSet(current.labels, row.labels) ||
            current.nativeStatus !== row.nativeStatus ||
            current.nativeStatusKind !== row.nativeStatusKind
        ) {
            changed.push({
                number: row.number,
                plannedClass: row.class,
                currentClass: current.class,
                detail: current.detail ?? 'issue state changed since the plan',
            });
            continue;
        }
        try {
            const setStatus = current.writes.find((write) => write.kind === 'set-status');
            if (setStatus !== undefined) {
                if (current.target === null) {
                    fail(`issue #${row.number} has no target native status`);
                }
                setIssueStatus(gh, state, setStatus.status);
            }
            const labelsToAdd = current.writes.flatMap((write) => (write.kind === 'add-label' ? [write.label] : []));
            if (labelsToAdd.length > 0) {
                gh(issueAddLabelsArgs(row.number, labelsToAdd));
            }
            verifyAppliedRow(current, readIssueNativeState(row.number, gh));
            applied.push({ number: row.number, class: row.class, writes: row.writes });
            log(`issue #${row.number}: applied ${row.class}`);
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes: row.writes });
        }
    }
    const after = readTrackerStatusMigrationPlan(gh);
    const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
    const beforeByNumber = new Map(plan.rows.map((row) => [row.number, row]));
    for (const entry of applied) {
        const failure = ordinaryAppliedPostcondition(beforeByNumber.get(entry.number), afterByNumber.get(entry.number));
        if (failure !== null) {
            failed.push({ number: entry.number, error: failure, writes: entry.writes });
        }
    }
    return { applied, changed, failed, after };
}

export type TrackerMigrationConflictApplyResult = {
    applied: TrackerMigrationAppliedRow[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    after: TrackerMigrationPlan;
};

/**
 * The separately approved second batch: resolve only conflict-native rows whose native status is
 * Backlog and whose only status label is status:ready by setting native Todo. Every row is re-read
 * and must still match its planned pre-state before the write.
 */
export function applyReadyConflictResolutions(
    plan: TrackerMigrationPlan,
    gh: Gh,
    log: (message: string) => void,
    only?: number
): TrackerMigrationConflictApplyResult {
    const candidates = readyConflictCandidates(plan).filter((row) => only === undefined || row.number === only);
    const applied: TrackerMigrationAppliedRow[] = [];
    const changed: TrackerMigrationChangedRow[] = [];
    const failed: TrackerMigrationFailedRow[] = [];
    if (candidates.length === 0) {
        return { applied, changed, failed, after: plan };
    }
    for (const row of candidates) {
        let state: IssueNativeState;
        let current: TrackerMigrationRow;
        try {
            state = readIssueNativeState(row.number, gh);
            if (state.state !== 'OPEN') {
                changed.push({
                    number: row.number,
                    plannedClass: row.class,
                    currentClass: row.class,
                    detail: `issue is ${state.state}`,
                });
                continue;
            }
            const activeClaims = activeClaimTokens(readSettledTimeline(row.number, gh)).length;
            current = classifyTrackerStatusIssue({
                number: row.number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            });
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes: [] });
            continue;
        }
        if (
            !isReadyConflictCandidate(current) ||
            !sameLabelSet(current.labels, row.labels) ||
            current.nativeStatus !== row.nativeStatus ||
            current.nativeStatusKind !== row.nativeStatusKind
        ) {
            changed.push({
                number: row.number,
                plannedClass: row.class,
                currentClass: current.class,
                detail: current.detail ?? 'issue state changed since the plan',
            });
            continue;
        }
        const writes: TrackerMigrationWrite[] = [{ kind: 'set-status', status: 'Todo' }];
        try {
            setIssueStatus(gh, state, 'Todo');
            verifyAppliedRow(current, readIssueNativeState(row.number, gh));
            applied.push({ number: row.number, class: 'conflict-native', writes });
            log(`issue #${row.number}: applied conflict-native -> Todo`);
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes });
        }
    }
    const after = readTrackerStatusMigrationPlan(gh);
    const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
    for (const entry of applied) {
        const failure = conflictAppliedPostcondition(afterByNumber.get(entry.number));
        if (failure !== null) {
            failed.push({ number: entry.number, error: failure, writes: entry.writes });
        }
    }
    return { applied, changed, failed, after };
}

export type TrackerMigrationPreparedLegacy = {
    targets: Array<{ row: TrackerMigrationRow; state: IssueNativeState }>;
    alreadyCleared: number[];
};

/**
 * Validates an operator allowlist against the plan and a fresh read. Every listed issue must
 * either still be legacy-label-only-active or already be cleared (no-change native Backlog with
 * the stale label). Any other shape refuses the whole allowlist before any write.
 */
export function prepareLegacyAllowlist(
    plan: TrackerMigrationPlan,
    allowlist: readonly number[],
    gh: Gh
): TrackerMigrationPreparedLegacy {
    const byNumber = new Map(plan.rows.map((row) => [row.number, row]));
    const blockers: string[] = [];
    const planned: TrackerMigrationRow[] = [];
    for (const number of allowlist) {
        const row = byNumber.get(number);
        if (row === undefined) {
            blockers.push(`#${number} is not an open issue in the plan`);
            continue;
        }
        if (row.class !== 'legacy-label-only-active' && !isClearedLegacyLabelOnlyRow(row)) {
            blockers.push(`#${number} is ${row.class} (native ${row.nativeStatus}), not legacy-label-only-active`);
            continue;
        }
        planned.push(row);
    }
    if (blockers.length > 0) {
        return fail(`legacy allowlist refused: ${blockers.join('; ')}`);
    }
    const targets: Array<{ row: TrackerMigrationRow; state: IssueNativeState }> = [];
    const alreadyCleared: number[] = [];
    for (const row of planned) {
        let state: IssueNativeState;
        let current: TrackerMigrationRow;
        try {
            state = readIssueNativeState(row.number, gh);
            if (state.state !== 'OPEN') {
                blockers.push(`#${row.number} is ${state.state}`);
                continue;
            }
            const activeClaims = activeClaimTokens(readSettledTimeline(row.number, gh)).length;
            current = classifyTrackerStatusIssue({
                number: row.number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            });
        } catch (error) {
            return fail(`legacy allowlist refused for #${row.number}: ${errorMessage(error)}`);
        }
        if (current.class === 'legacy-label-only-active') {
            targets.push({ row: current, state });
            continue;
        }
        if (isClearedLegacyLabelOnlyRow(current)) {
            alreadyCleared.push(row.number);
            continue;
        }
        blockers.push(`#${row.number} is now ${current.class} (native ${current.nativeStatus})`);
    }
    if (blockers.length > 0) {
        return fail(`legacy allowlist refused: ${blockers.join('; ')}`);
    }
    targets.sort((left, right) => left.row.number - right.row.number);
    alreadyCleared.sort((left, right) => left - right);
    return { targets, alreadyCleared };
}

export type TrackerMigrationLegacyApplyResult = {
    applied: TrackerMigrationAppliedRow[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    alreadyCleared: number[];
    after: TrackerMigrationPlan;
};

/** Sets Backlog for the preflighted legacy allowlist rows: no claim comment and no label change. */
export function applyPreparedLegacyAllowlist(
    prepared: TrackerMigrationPreparedLegacy,
    gh: Gh,
    log: (message: string) => void
): TrackerMigrationLegacyApplyResult {
    const applied: TrackerMigrationAppliedRow[] = [];
    const changed: TrackerMigrationChangedRow[] = [];
    const failed: TrackerMigrationFailedRow[] = [];
    for (const { row: preparedRow } of prepared.targets) {
        const writes: TrackerMigrationWrite[] = [{ kind: 'set-status', status: 'Backlog' }];
        let state: IssueNativeState;
        let current: TrackerMigrationRow;
        try {
            state = readIssueNativeState(preparedRow.number, gh);
            if (state.state !== 'OPEN') {
                changed.push({
                    number: preparedRow.number,
                    plannedClass: preparedRow.class,
                    currentClass: preparedRow.class,
                    detail: `issue is ${state.state}`,
                });
                continue;
            }
            const activeClaims = activeClaimTokens(readSettledTimeline(preparedRow.number, gh)).length;
            current = classifyTrackerStatusIssue({
                number: preparedRow.number,
                labels: state.labels,
                status: state.status,
                activeClaimTokens: activeClaims,
            });
        } catch (error) {
            failed.push({ number: preparedRow.number, error: errorMessage(error), writes });
            continue;
        }
        if (current.class !== 'legacy-label-only-active' || !sameLabelSet(current.labels, preparedRow.labels)) {
            changed.push({
                number: preparedRow.number,
                plannedClass: preparedRow.class,
                currentClass: current.class,
                detail: current.detail ?? 'issue state changed after prepare',
            });
            continue;
        }
        try {
            setIssueStatus(gh, state, 'Backlog');
            const afterState = readIssueNativeState(preparedRow.number, gh);
            if (afterState.state !== 'OPEN') {
                fail(`issue #${preparedRow.number} is ${afterState.state} after clearing; expected OPEN`);
            }
            if (afterState.status.kind !== 'workflow' || afterState.status.name !== 'Backlog') {
                fail(`issue #${preparedRow.number} native status did not read back as Backlog`);
            }
            if (!sameLabelSet(afterState.labels, state.labels)) {
                fail(`issue #${preparedRow.number} labels changed while clearing the legacy label-only row`);
            }
            applied.push({ number: preparedRow.number, class: 'legacy-label-only-active', writes });
            log(`issue #${preparedRow.number}: applied legacy label-only clear -> Backlog`);
        } catch (error) {
            failed.push({ number: preparedRow.number, error: errorMessage(error), writes });
        }
    }
    const after = readTrackerStatusMigrationPlan(gh);
    const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
    const plannedByNumber = new Map(prepared.targets.map((target) => [target.row.number, target.row]));
    for (const entry of applied) {
        const failure = legacyClearedPostcondition(plannedByNumber.get(entry.number), afterByNumber.get(entry.number));
        if (failure !== null) {
            failed.push({ number: entry.number, error: failure, writes: entry.writes });
        }
    }
    return {
        applied,
        changed,
        failed,
        alreadyCleared: prepared.alreadyCleared,
        after,
    };
}

export type TrackerMigrationRetireResult = {
    blocked: false;
    labels: readonly string[];
    deleted: string[];
    alreadyMissing: string[];
    verified: true;
};

export type TrackerMigrationRetireBlocked = {
    blocked: true;
    blockers: string[];
};

export function readRepositoryLabelNames(gh: Gh): Set<string> {
    const rows = parseJson<unknown>(gh(labelListArgs()), 'repository label list');
    if (!Array.isArray(rows)) {
        return fail('repository label list returned malformed data');
    }
    if (rows.length >= REPOSITORY_LABEL_LIST_LIMIT) {
        return fail(
            `repository label list reached its ${REPOSITORY_LABEL_LIST_LIMIT}-label limit; refusing a possibly truncated label set`
        );
    }
    const names = new Set<string>();
    for (const row of rows) {
        if (typeof row !== 'object' || row === null || Array.isArray(row)) {
            return fail('repository label list returned malformed data');
        }
        const name = (row as { name?: unknown }).name;
        if (typeof name !== 'string' || name.length === 0) {
            return fail('repository label list returned malformed data');
        }
        names.add(name);
    }
    return names;
}

/** Refuses before any apply write unless every plain label the plan would add exists live. */
export function assertRequiredPlainLabels(plan: TrackerMigrationPlan, gh: Gh): void {
    const requiredLabels = trackerMigrationRequiredPlainLabels(plan);
    if (requiredLabels.length === 0) {
        return;
    }
    const knownLabels = readRepositoryLabelNames(gh);
    const missingLabels = requiredLabels.filter((label) => !knownLabels.has(label));
    if (missingLabels.length > 0) {
        fail(`missing required plain label(s): ${missingLabels.join(', ')}`);
    }
}

/** Deletes exactly the four retired labels and verifies they are gone. A missing label is done. */
export function retireTrackerStatusLabels(gh: Gh, log: (message: string) => void): TrackerMigrationRetireResult {
    const before = readRepositoryLabelNames(gh);
    const deleted: string[] = [];
    const alreadyMissing: string[] = [];
    for (const label of RETIRED_STATUS_LABELS) {
        if (!before.has(label)) {
            alreadyMissing.push(label);
            continue;
        }
        try {
            gh(labelDeleteArgs(label));
            deleted.push(label);
            log(`retired label ${label}`);
        } catch (error) {
            if (/not found|404|could not resolve/i.test(errorMessage(error))) {
                alreadyMissing.push(label);
                continue;
            }
            throw error;
        }
    }
    const after = readRepositoryLabelNames(gh);
    const remaining = RETIRED_STATUS_LABELS.filter((label) => after.has(label));
    if (remaining.length > 0) {
        fail(`retired status labels remained after deletion: ${remaining.join(', ')}`);
    }
    return {
        blocked: false,
        labels: RETIRED_STATUS_LABELS,
        deleted,
        alreadyMissing,
        verified: true,
    };
}
