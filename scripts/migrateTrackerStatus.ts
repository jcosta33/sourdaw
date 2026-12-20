#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
    REQUIRED_REPOSITORY,
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    parseJson,
    spawnCapture,
} from './githubAppIdentity.ts';
import {
    activeClaimTokens,
    readSettledTimeline,
    trustedClaimRuntime,
    type ClaimAuthentication,
    type Gh,
} from './claimTrackerIssue.ts';
import { readIssueNativeState, setIssueStatus, type IssueNativeState } from './issueStatus.ts';
import { fail } from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';
import {
    RETIRED_STATUS_LABELS,
    TRACKER_MIGRATION_CLASSES,
    buildTrackerStatusMigrationPlan,
    classifyTrackerStatusIssue,
    isClearedLegacyLabelOnlyRow,
    isReadyConflictCandidate,
    readyConflictCandidates,
    sameLabelSet,
    sameTrackerMigrationWrites,
    trackerStatusRetirementBlockers,
    type TrackerMigrationClass,
    type TrackerMigrationPlan,
    type TrackerMigrationRow,
    type TrackerMigrationWrite,
} from './trackerStatusMigration.ts';

export const MIGRATE_STATUS_USAGE =
    'usage: pnpm issue:migrate-status [--apply] [--resolve-ready-conflicts] [--legacy-allowlist <path>] [--retire-labels] [--json]';

export type MigrateStatusArgs = {
    help: boolean;
    apply: boolean;
    retireLabels: boolean;
    json: boolean;
    resolveReadyConflicts: boolean;
    legacyAllowlist?: string;
};

export function parseMigrateStatusArgs(args: string[]): MigrateStatusArgs {
    if (args[0] === '--help') {
        if (args.length !== 1) {
            fail('--help takes no other arguments');
        }
        return { help: true, apply: false, retireLabels: false, json: false, resolveReadyConflicts: false };
    }
    let apply = false;
    let retireLabels = false;
    let json = false;
    let resolveReadyConflicts = false;
    let legacyAllowlist: string | undefined;
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--apply') {
            if (apply) {
                fail('duplicate option: --apply');
            }
            apply = true;
            continue;
        }
        if (arg === '--retire-labels') {
            if (retireLabels) {
                fail('duplicate option: --retire-labels');
            }
            retireLabels = true;
            continue;
        }
        if (arg === '--json') {
            if (json) {
                fail('duplicate option: --json');
            }
            json = true;
            continue;
        }
        if (arg === '--resolve-ready-conflicts') {
            if (resolveReadyConflicts) {
                fail('duplicate option: --resolve-ready-conflicts');
            }
            resolveReadyConflicts = true;
            continue;
        }
        if (arg === '--legacy-allowlist') {
            if (legacyAllowlist !== undefined) {
                fail('duplicate option: --legacy-allowlist');
            }
            const value = args[index + 1];
            if (value === undefined || value.startsWith('--')) {
                fail('missing value for --legacy-allowlist');
            }
            if (value.trim() === '') {
                fail('--legacy-allowlist is empty');
            }
            legacyAllowlist = value.trim();
            index += 1;
            continue;
        }
        fail(`unknown option: ${arg}\n${MIGRATE_STATUS_USAGE}`);
    }
    if (legacyAllowlist !== undefined && !apply) {
        fail('--legacy-allowlist requires --apply');
    }
    return {
        help: false,
        apply,
        retireLabels,
        json,
        resolveReadyConflicts,
        ...(legacyAllowlist === undefined ? {} : { legacyAllowlist }),
    };
}

/** Parses the operator-confirmed allowlist: a non-empty JSON array of unique positive issue numbers. */
export function parseLegacyAllowlist(source: string): number[] {
    let value: unknown;
    try {
        value = JSON.parse(source) as unknown;
    } catch {
        return fail('legacy allowlist is not valid JSON');
    }
    if (!Array.isArray(value) || value.length === 0) {
        return fail('legacy allowlist must be a non-empty JSON array of positive issue numbers');
    }
    const numbers = value.map((entry) => {
        if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0) {
            return fail('legacy allowlist must contain only positive issue numbers');
        }
        return entry;
    });
    if (new Set(numbers).size !== numbers.length) {
        return fail('legacy allowlist contains duplicate issue numbers');
    }
    return numbers.sort((left, right) => left - right);
}

export function readLegacyAllowlist(path: string): number[] {
    let source: string;
    try {
        source = readFileSync(path, 'utf8');
    } catch (error) {
        return fail(`cannot read legacy allowlist ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return parseLegacyAllowlist(source);
}

export function openIssueListArgs(): string[] {
    return ['issue', 'list', '--repo', REQUIRED_REPOSITORY, '--state', 'open', '--limit', '1000', '--json', 'number'];
}

export function closedIssueCountArgs(): string[] {
    const query = encodeURIComponent(`repo:${REQUIRED_REPOSITORY} is:issue is:closed`);
    return ['api', `search/issues?q=${query}&per_page=1`];
}

export function labelListArgs(): string[] {
    return ['label', 'list', '--repo', REQUIRED_REPOSITORY, '--limit', '200', '--json', 'name'];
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

function verifyAppliedRow(row: TrackerMigrationRow, after: IssueNativeState): void {
    if (after.state !== 'OPEN') {
        fail(`issue #${row.number} is ${after.state} after applying; expected OPEN`);
    }
    if (row.target !== null) {
        if (after.status.kind !== 'workflow' || after.status.name !== row.target) {
            const observed =
                after.status.kind === 'workflow'
                    ? after.status.name
                    : after.status.kind === 'unset'
                      ? 'unset'
                      : `unrecognized:${after.status.name}`;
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
    log: (message: string) => void
): TrackerMigrationApplyResult {
    const applied: TrackerMigrationAppliedRow[] = [];
    const changed: TrackerMigrationChangedRow[] = [];
    const failed: TrackerMigrationFailedRow[] = [];
    for (const row of plan.rows) {
        if (row.writes.length === 0) {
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
    for (const entry of applied) {
        const afterRow = afterByNumber.get(entry.number);
        if (afterRow === undefined || afterRow.class !== 'no-change') {
            failed.push({
                number: entry.number,
                error: `post-apply verification observed ${
                    afterRow === undefined ? 'no row' : afterRow.class
                }; expected no-change`,
                writes: entry.writes,
            });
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
    log: (message: string) => void
): TrackerMigrationConflictApplyResult {
    const candidates = readyConflictCandidates(plan);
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
        const afterRow = afterByNumber.get(entry.number);
        if (afterRow === undefined || afterRow.class !== 'no-change') {
            failed.push({
                number: entry.number,
                error: `post-apply verification observed ${
                    afterRow === undefined ? 'no row' : afterRow.class
                }; expected no-change`,
                writes: entry.writes,
            });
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
    for (const { row, state } of prepared.targets) {
        const writes: TrackerMigrationWrite[] = [{ kind: 'set-status', status: 'Backlog' }];
        try {
            setIssueStatus(gh, state, 'Backlog');
            const afterState = readIssueNativeState(row.number, gh);
            if (afterState.state !== 'OPEN') {
                fail(`issue #${row.number} is ${afterState.state} after clearing; expected OPEN`);
            }
            if (afterState.status.kind !== 'workflow' || afterState.status.name !== 'Backlog') {
                fail(`issue #${row.number} native status did not read back as Backlog`);
            }
            if (!sameLabelSet(afterState.labels, state.labels)) {
                fail(`issue #${row.number} labels changed while clearing the legacy label-only row`);
            }
            applied.push({ number: row.number, class: 'legacy-label-only-active', writes });
            log(`issue #${row.number}: applied legacy label-only clear -> Backlog`);
        } catch (error) {
            failed.push({ number: row.number, error: errorMessage(error), writes });
        }
    }
    const after = readTrackerStatusMigrationPlan(gh);
    const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
    for (const entry of applied) {
        const afterRow = afterByNumber.get(entry.number);
        if (afterRow === undefined || !isClearedLegacyLabelOnlyRow(afterRow)) {
            failed.push({
                number: entry.number,
                error: `post-apply verification observed ${
                    afterRow === undefined ? 'no row' : afterRow.class
                }; expected a cleared legacy label-only row`,
                writes: entry.writes,
            });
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

function readRepositoryLabelNames(gh: Gh): Set<string> {
    const rows = parseJson<unknown>(gh(labelListArgs()), 'repository label list');
    if (!Array.isArray(rows)) {
        return fail('repository label list returned malformed data');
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

function planSummaryLines(plan: TrackerMigrationPlan): string[] {
    return [
        `open issues: ${plan.openIssues}; closed issues excluded: ${plan.closedIssues}`,
        ...TRACKER_MIGRATION_CLASSES.map((migrationClass) => `${migrationClass}: ${plan.counts[migrationClass]}`),
        `pending writes: ${plan.pendingWrites} issue(s), ${plan.writeCount} write(s)`,
        `ambiguous active claims: ${plan.ambiguousActiveClaims}`,
    ];
}

export type MigrateStatusRunOptions = {
    apply: boolean;
    retireLabels: boolean;
    json: boolean;
    resolveReadyConflicts?: boolean;
    legacyAllowlist?: readonly number[];
};

export function runTrackerStatusMigration(
    options: MigrateStatusRunOptions,
    gh: Gh,
    log: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    const human = options.json ? () => undefined : log;
    const resolveReadyConflicts = options.resolveReadyConflicts === true;
    if (options.legacyAllowlist !== undefined && !options.apply) {
        fail('--legacy-allowlist requires --apply');
    }
    const before = readTrackerStatusMigrationPlan(gh);
    const plannedConflictCandidates = resolveReadyConflicts ? readyConflictCandidates(before) : undefined;

    if (!options.apply && !options.retireLabels) {
        human('issue:migrate-status: dry-run (read-only)');
        for (const line of planSummaryLines(before)) {
            human(line);
        }
        if (plannedConflictCandidates !== undefined) {
            human(`ready-conflict candidates (no writes): ${plannedConflictCandidates.length}`);
            if (plannedConflictCandidates.length > 0) {
                human(`  candidates: ${plannedConflictCandidates.map((row) => `#${row.number}`).join(', ')}`);
            }
        }
        if (options.json) {
            writeStdout(
                `${JSON.stringify(
                    {
                        command: 'issue:migrate-status',
                        mode: 'dry-run',
                        ...before,
                        ...(plannedConflictCandidates === undefined
                            ? {}
                            : { conflictCandidates: plannedConflictCandidates }),
                    },
                    null,
                    2
                )}\n`
            );
        }
        return 0;
    }

    if (!options.apply) {
        const blockers = trackerStatusRetirementBlockers(before);
        const conflictBits =
            plannedConflictCandidates === undefined ? {} : { conflictCandidates: plannedConflictCandidates };
        if (blockers.length > 0) {
            human(`refusing to retire status labels: ${blockers.join('; ')}`);
            for (const line of planSummaryLines(before)) {
                human(line);
            }
            if (options.json) {
                writeStdout(
                    `${JSON.stringify(
                        {
                            command: 'issue:migrate-status',
                            mode: 'retire-labels',
                            before,
                            retire: { blocked: true, blockers },
                            ...conflictBits,
                        },
                        null,
                        2
                    )}\n`
                );
            }
            return 1;
        }
        const retire = retireTrackerStatusLabels(gh, human);
        if (options.json) {
            writeStdout(
                `${JSON.stringify(
                    { command: 'issue:migrate-status', mode: 'retire-labels', before, retire, ...conflictBits },
                    null,
                    2
                )}\n`
            );
        }
        return 0;
    }

    human('issue:migrate-status: apply');
    human('before:');
    for (const line of planSummaryLines(before)) {
        human(`  ${line}`);
    }

    let legacyAllowlistReport:
        | {
              allowlist: number[];
              applied: TrackerMigrationAppliedRow[];
              changed: TrackerMigrationChangedRow[];
              failed: TrackerMigrationFailedRow[];
              alreadyCleared: number[];
          }
        | undefined;
    if (options.legacyAllowlist !== undefined) {
        const prepared = prepareLegacyAllowlist(before, options.legacyAllowlist, gh);
        if (prepared.targets.length === 0) {
            legacyAllowlistReport = {
                allowlist: [...options.legacyAllowlist],
                applied: [],
                changed: [],
                failed: [],
                alreadyCleared: prepared.alreadyCleared,
            };
        } else {
            const legacy = applyPreparedLegacyAllowlist(prepared, gh, human);
            legacyAllowlistReport = {
                allowlist: [...options.legacyAllowlist],
                applied: legacy.applied,
                changed: legacy.changed,
                failed: legacy.failed,
                alreadyCleared: legacy.alreadyCleared,
            };
        }
    }

    const result = applyTrackerStatusMigration(before, gh, human);
    let after = result.after;
    let conflictResult: TrackerMigrationConflictApplyResult | undefined;
    if (resolveReadyConflicts) {
        conflictResult = applyReadyConflictResolutions(after, gh, human);
        after = conflictResult.after;
    }

    if (legacyAllowlistReport !== undefined && legacyAllowlistReport.applied.length > 0) {
        const afterByNumber = new Map(after.rows.map((row) => [row.number, row]));
        for (const entry of legacyAllowlistReport.applied) {
            const afterRow = afterByNumber.get(entry.number);
            if (afterRow === undefined || !isClearedLegacyLabelOnlyRow(afterRow)) {
                legacyAllowlistReport.failed.push({
                    number: entry.number,
                    error: `post-apply verification observed ${
                        afterRow === undefined ? 'no row' : afterRow.class
                    }; expected a cleared legacy label-only row`,
                    writes: entry.writes,
                });
            }
        }
    }

    let exitCode = result.failed.length > 0 || result.changed.length > 0 ? 1 : 0;
    if (
        legacyAllowlistReport !== undefined &&
        (legacyAllowlistReport.failed.length > 0 || legacyAllowlistReport.changed.length > 0)
    ) {
        exitCode = 1;
    }
    if (conflictResult !== undefined && (conflictResult.failed.length > 0 || conflictResult.changed.length > 0)) {
        exitCode = 1;
    }

    let retire: TrackerMigrationRetireResult | TrackerMigrationRetireBlocked | undefined;
    if (options.retireLabels) {
        const blockers = trackerStatusRetirementBlockers(after);
        if (blockers.length > 0) {
            human(`refusing to retire status labels: ${blockers.join('; ')}`);
            retire = { blocked: true, blockers };
            exitCode = 1;
        } else {
            retire = retireTrackerStatusLabels(gh, human);
        }
    }

    human('after:');
    for (const line of planSummaryLines(after)) {
        human(`  ${line}`);
    }
    human(
        `applied: ${result.applied.length}; changed before write: ${result.changed.length}; failed: ${result.failed.length}`
    );
    if (legacyAllowlistReport !== undefined) {
        human(
            `legacy allowlist: applied ${legacyAllowlistReport.applied.length}; already cleared ${legacyAllowlistReport.alreadyCleared.length}; changed ${legacyAllowlistReport.changed.length}; failed ${legacyAllowlistReport.failed.length}`
        );
    }
    if (resolveReadyConflicts) {
        human(
            `ready-conflict candidates: ${plannedConflictCandidates?.length ?? 0}; resolved: ${
                conflictResult?.applied.length ?? 0
            }; changed: ${conflictResult?.changed.length ?? 0}; failed: ${conflictResult?.failed.length ?? 0}`
        );
    }
    const report: Record<string, unknown> = {
        command: 'issue:migrate-status',
        mode: options.retireLabels ? 'apply+retire-labels' : 'apply',
        before,
        apply: { applied: result.applied, changed: result.changed, failed: result.failed },
        ...(legacyAllowlistReport === undefined ? {} : { legacyAllowlist: legacyAllowlistReport }),
        ...(resolveReadyConflicts
            ? {
                  conflictCandidates: plannedConflictCandidates ?? [],
                  conflictApplied: {
                      resolved: conflictResult?.applied.length ?? 0,
                      applied: conflictResult?.applied ?? [],
                      changed: conflictResult?.changed ?? [],
                      failed: conflictResult?.failed ?? [],
                  },
              }
            : {}),
        after,
        ...(retire === undefined ? {} : { retire }),
    };
    if (options.json) {
        writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    }
    return exitCode;
}

export function assertTrustedMigrateStatusLauncherBinding(input: {
    resolvedCwd: string;
    resolvedPrimaryRoot: string;
    executingFile: string;
    executingSource: string;
    originSource: string | undefined;
}): void {
    if (input.resolvedCwd !== input.resolvedPrimaryRoot) {
        fail('issue:migrate-status must be launched from the protected primary checkout');
    }
    assertTrustedExecutingBlob(
        'scripts/migrateTrackerStatus.ts',
        input.executingFile,
        input.originSource,
        input.executingSource
    );
}

export type MigrateStatusCliDeps = {
    authenticate: () => ClaimAuthentication;
    bindLauncher: () => void;
    createGh: (session: ClaimAuthentication['session']) => Gh;
    log: (message: string) => void;
    writeStdout: (text: string) => void;
    withLease: <Value>(operation: () => Value) => Value;
};

function realMigrateStatusCliDeps(parsed: MigrateStatusArgs): MigrateStatusCliDeps {
    const mutating = parsed.apply || parsed.retireLabels;
    if (!mutating) {
        return {
            authenticate: () => authenticateOrchestratorSession(),
            bindLauncher: () => undefined,
            createGh: (session) => (ghArgs) => spawnCapture('gh', ghArgs, { cwd: process.cwd(), env: session.env }),
            log: (message) => console.log(message),
            writeStdout: (text) => {
                process.stdout.write(text);
            },
            withLease: (operation) => operation(),
        };
    }
    const runtime = trustedClaimRuntime(process.env, 'issue:migrate-status');
    const executingFile = fileURLToPath(import.meta.url);
    return {
        authenticate: () => authenticateOrchestratorSession(),
        bindLauncher: () =>
            assertTrustedMigrateStatusLauncherBinding({
                resolvedCwd: realpathSync(process.cwd()),
                resolvedPrimaryRoot: realpathSync(runtime.primaryRoot),
                executingFile,
                executingSource: readFileSync(executingFile, 'utf8'),
                originSource: originMainBlob(
                    'scripts/migrateTrackerStatus.ts',
                    process.cwd(),
                    githubAuthorizationGitEnv(),
                    runtime.gitPath,
                    runtime.originCommit
                ),
            }),
        createGh: (session) => (ghArgs) => spawnCapture('gh', ghArgs, { cwd: runtime.primaryRoot, env: session.env }),
        log: (message) => console.log(message),
        writeStdout: (text) => {
            process.stdout.write(text);
        },
        withLease: (operation) => withRepositoryTrackerMutationLease(runtime.primaryRoot, operation),
    };
}

export function runMigrateTrackerStatusCli(args: string[], deps?: MigrateStatusCliDeps): Promise<number> {
    // The executor runs synchronously, so a refusal still rejects rather than throws.
    return new Promise((resolve) => {
        resolve(migrateTrackerStatusFromCli(args, deps));
    });
}

function migrateTrackerStatusFromCli(args: string[], deps?: MigrateStatusCliDeps): number {
    const parsed = parseMigrateStatusArgs(args);
    if (parsed.help) {
        console.log(`Usage: ${MIGRATE_STATUS_USAGE.slice('usage: '.length)}`);
        console.log('Reads every open issue and prints the native-status migration plan without writing.');
        console.log('--apply writes only unambiguous set-status/add-label rows; --retire-labels deletes');
        console.log('the four retired status labels once the plan is clean; --json prints machine-readable JSON.');
        console.log(
            '--resolve-ready-conflicts reports or (with --apply) resolves only Backlog conflict rows whose only status label is status:ready to Todo.'
        );
        console.log(
            '--legacy-allowlist <path> (only with --apply) sets Backlog for listed legacy-label-only-active issues without claim comments or label changes; all entries must be valid or the whole batch is refused.'
        );
        return 0;
    }
    const runOptions: MigrateStatusRunOptions = {
        apply: parsed.apply,
        retireLabels: parsed.retireLabels,
        json: parsed.json,
        resolveReadyConflicts: parsed.resolveReadyConflicts,
        ...(parsed.legacyAllowlist === undefined
            ? {}
            : { legacyAllowlist: readLegacyAllowlist(parsed.legacyAllowlist) }),
    };
    const wired = deps ?? realMigrateStatusCliDeps(parsed);
    if (parsed.apply || parsed.retireLabels) {
        wired.bindLauncher();
    }
    const auth = wired.authenticate();
    try {
        const gh = wired.createGh(auth.session);
        const operation = () => runTrackerStatusMigration(runOptions, gh, wired.log, wired.writeStdout);
        return parsed.apply || parsed.retireLabels ? wired.withLease(operation) : operation();
    } finally {
        auth.session.dispose();
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    void runMigrateTrackerStatusCli(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error: unknown) => {
            console.error(error instanceof Error ? error.message : error);
            process.exit(1);
        }
    );
}
