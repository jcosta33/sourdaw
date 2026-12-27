#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { trustedClaimRuntime, type ClaimAuthentication, type Gh } from './claimTrackerIssue.ts';
import {
    assertTrustedExecutingBlob,
    authenticateOrchestratorSession,
    githubAuthorizationGitEnv,
    originMainBlob,
    spawnCapture,
} from './githubAppIdentity.ts';
import { MIGRATE_STATUS_USAGE, parseMigrateStatusArgs, type MigrateStatusArgs } from './migrateTrackerStatusArgs.ts';
import { fail } from './prContract.ts';
import { withRepositoryTrackerMutationLease } from './reconcileTrackerIssue.ts';
import { runActiveClaimBatch } from './trackerActiveClaimMigration.ts';
import {
    conflictAppliedPostcondition,
    isReadyConflictCandidate,
    legacyClearedPostcondition,
    ordinaryAppliedPostcondition,
    readyConflictCandidates,
    trackerMigrationPlanSummaryLines,
    trackerStatusRetirementBlockers,
    type TrackerMigrationPlan,
    type TrackerMigrationRow,
} from './trackerStatusMigration.ts';
import {
    applyPreparedLegacyAllowlist,
    applyReadyConflictResolutions,
    applyTrackerStatusMigration,
    assertRequiredPlainLabels,
    prepareLegacyAllowlist,
    readTrackerStatusMigrationPlan,
    retireTrackerStatusLabels,
    type TrackerMigrationAppliedRow,
    type TrackerMigrationApplyResult,
    type TrackerMigrationChangedRow,
    type TrackerMigrationConflictApplyResult,
    type TrackerMigrationFailedRow,
    type TrackerMigrationRetireBlocked,
    type TrackerMigrationRetireResult,
} from './trackerStatusMigrationGh.ts';
import { runResumeApply } from './trackerStatusResumeApply.ts';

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

export type MigrateStatusRunOptions = {
    apply: boolean;
    retireLabels: boolean;
    json: boolean;
    resolveActiveClaims?: boolean;
    resolveReadyConflicts?: boolean;
    legacyAllowlist?: readonly number[];
    only?: number;
    resumeApply?: 'ordinary' | 'conflicts';
    limit?: number;
};

type LegacyAllowlistReport = {
    allowlist: number[];
    applied: TrackerMigrationAppliedRow[];
    changed: TrackerMigrationChangedRow[];
    failed: TrackerMigrationFailedRow[];
    alreadyCleared: number[];
};

type RetireOutcome = {
    retire?: TrackerMigrationRetireResult | TrackerMigrationRetireBlocked;
    exitCode: number;
};

type ApplyRunOutcome = {
    options: MigrateStatusRunOptions;
    before: TrackerMigrationPlan;
    result: TrackerMigrationApplyResult;
    after: TrackerMigrationPlan;
    resolveReadyConflicts: boolean;
    plannedConflictCandidates: TrackerMigrationRow[] | undefined;
    conflictResult: TrackerMigrationConflictApplyResult | undefined;
    legacyAllowlistReport: LegacyAllowlistReport | undefined;
    retire: TrackerMigrationRetireResult | TrackerMigrationRetireBlocked | undefined;
};

function emitJson(writeStdout: (text: string) => void, report: unknown): void {
    writeStdout(`${JSON.stringify(report, null, 2)}\n`);
}

function logPlanSummary(human: (message: string) => void, plan: TrackerMigrationPlan, prefix = ''): void {
    for (const line of trackerMigrationPlanSummaryLines(plan)) {
        human(`${prefix}${line}`);
    }
}

function logConflictCandidates(human: (message: string) => void, candidates: readonly TrackerMigrationRow[]): void {
    human(`ready-conflict candidates (no writes): ${candidates.length}`);
    if (candidates.length > 0) {
        human(`  candidates: ${candidates.map((row) => `#${row.number}`).join(', ')}`);
    }
}

function dryRun(
    options: MigrateStatusRunOptions,
    before: TrackerMigrationPlan,
    candidates: TrackerMigrationRow[] | undefined,
    human: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    human('issue:migrate-status: dry-run (read-only)');
    logPlanSummary(human, before);
    if (candidates !== undefined) {
        logConflictCandidates(human, candidates);
    }
    if (options.json) {
        const report: Record<string, unknown> = {
            command: 'issue:migrate-status',
            mode: 'dry-run',
            ...before,
        };
        if (candidates !== undefined) {
            report.conflictCandidates = candidates;
        }
        emitJson(writeStdout, report);
    }
    return 0;
}

function retireOnly(
    options: MigrateStatusRunOptions,
    before: TrackerMigrationPlan,
    candidates: TrackerMigrationRow[] | undefined,
    gh: Gh,
    human: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    const blockers = trackerStatusRetirementBlockers(before);
    const conflictFields = candidates === undefined ? {} : { conflictCandidates: candidates };
    if (blockers.length > 0) {
        human(`refusing to retire status labels: ${blockers.join('; ')}`);
        logPlanSummary(human, before);
        if (options.json) {
            emitJson(writeStdout, {
                command: 'issue:migrate-status',
                mode: 'retire-labels',
                before,
                retire: { blocked: true, blockers },
                ...conflictFields,
            });
        }
        return 1;
    }
    const retire = retireTrackerStatusLabels(gh, human);
    if (options.json) {
        emitJson(writeStdout, {
            command: 'issue:migrate-status',
            mode: 'retire-labels',
            before,
            retire,
            ...conflictFields,
        });
    }
    return 0;
}

type BuiltLegacyAllowlist = {
    report: LegacyAllowlistReport;
    plannedRows: ReadonlyMap<number, TrackerMigrationRow>;
};

function buildLegacyAllowlistReport(
    before: TrackerMigrationPlan,
    allowlist: readonly number[],
    gh: Gh,
    human: (message: string) => void
): BuiltLegacyAllowlist {
    const prepared = prepareLegacyAllowlist(before, allowlist, gh);
    const plannedRows = new Map(prepared.targets.map((target) => [target.row.number, target.row]));
    const report: LegacyAllowlistReport = {
        allowlist: [...allowlist],
        applied: [],
        changed: [],
        failed: [],
        alreadyCleared: prepared.alreadyCleared,
    };
    if (prepared.targets.length > 0) {
        const legacy = applyPreparedLegacyAllowlist(prepared, gh, human);
        report.applied = legacy.applied;
        report.changed = legacy.changed;
        report.failed = legacy.failed;
    }
    return { report, plannedRows };
}

type FinalVerification = {
    before: TrackerMigrationPlan;
    after: TrackerMigrationPlan;
    result: TrackerMigrationApplyResult;
    conflictResult: TrackerMigrationConflictApplyResult | undefined;
    legacyReport: LegacyAllowlistReport | undefined;
    legacyPlannedRows: ReadonlyMap<number, TrackerMigrationRow> | undefined;
};

function pushPostconditionFailure(
    failed: TrackerMigrationFailedRow[],
    entry: TrackerMigrationAppliedRow,
    failure: string | null
): void {
    if (failure === null || failed.some((existing) => existing.number === entry.number)) {
        return;
    }
    failed.push({ number: entry.number, error: failure, writes: entry.writes });
}

function verifyFinalAppliedRows(input: FinalVerification): void {
    const beforeByNumber = new Map(input.before.rows.map((row) => [row.number, row]));
    const afterByNumber = new Map(input.after.rows.map((row) => [row.number, row]));
    for (const entry of input.result.applied) {
        pushPostconditionFailure(
            input.result.failed,
            entry,
            ordinaryAppliedPostcondition(beforeByNumber.get(entry.number), afterByNumber.get(entry.number))
        );
    }
    if (input.conflictResult !== undefined) {
        for (const entry of input.conflictResult.applied) {
            pushPostconditionFailure(
                input.conflictResult.failed,
                entry,
                conflictAppliedPostcondition(afterByNumber.get(entry.number))
            );
        }
    }
    if (input.legacyReport !== undefined) {
        for (const entry of input.legacyReport.applied) {
            pushPostconditionFailure(
                input.legacyReport.failed,
                entry,
                legacyClearedPostcondition(input.legacyPlannedRows?.get(entry.number), afterByNumber.get(entry.number))
            );
        }
    }
}

function retireAfterApply(
    enabled: boolean,
    after: TrackerMigrationPlan,
    batchFailed: boolean,
    gh: Gh,
    human: (message: string) => void
): RetireOutcome {
    if (!enabled) {
        return { exitCode: 0 };
    }
    const blockers = trackerStatusRetirementBlockers(after);
    if (batchFailed) {
        blockers.push('apply batch has failed or changed rows');
    }
    if (blockers.length > 0) {
        human(`refusing to retire status labels: ${blockers.join('; ')}`);
        return { retire: { blocked: true, blockers }, exitCode: 1 };
    }
    return { retire: retireTrackerStatusLabels(gh, human), exitCode: 0 };
}

function applyBatchFailed(
    result: TrackerMigrationApplyResult,
    legacy: LegacyAllowlistReport | undefined,
    conflict: TrackerMigrationConflictApplyResult | undefined
): boolean {
    if (result.failed.length > 0 || result.changed.length > 0) {
        return true;
    }
    if (legacy !== undefined && (legacy.failed.length > 0 || legacy.changed.length > 0)) {
        return true;
    }
    if (conflict !== undefined && (conflict.failed.length > 0 || conflict.changed.length > 0)) {
        return true;
    }
    return false;
}

function logApplyOutcome(human: (message: string) => void, outcome: ApplyRunOutcome): void {
    logPlanSummary(human, outcome.after, '  ');
    human(
        `applied: ${outcome.result.applied.length}; changed before write: ${outcome.result.changed.length}; failed: ${outcome.result.failed.length}`
    );
    if (outcome.legacyAllowlistReport !== undefined) {
        const legacy = outcome.legacyAllowlistReport;
        human(
            `legacy allowlist: applied ${legacy.applied.length}; already cleared ${legacy.alreadyCleared.length}; changed ${legacy.changed.length}; failed ${legacy.failed.length}`
        );
    }
    if (outcome.resolveReadyConflicts) {
        human(
            `ready-conflict candidates: ${outcome.plannedConflictCandidates?.length ?? 0}; resolved: ${
                outcome.conflictResult?.applied.length ?? 0
            }; changed: ${outcome.conflictResult?.changed.length ?? 0}; failed: ${outcome.conflictResult?.failed.length ?? 0}`
        );
    }
}

function buildApplyReport(outcome: ApplyRunOutcome): Record<string, unknown> {
    const report: Record<string, unknown> = {
        command: 'issue:migrate-status',
        mode: outcome.options.retireLabels ? 'apply+retire-labels' : 'apply',
        before: outcome.before,
        apply: {
            applied: outcome.result.applied,
            changed: outcome.result.changed,
            failed: outcome.result.failed,
        },
        after: outcome.after,
    };
    if (outcome.legacyAllowlistReport !== undefined) {
        report.legacyAllowlist = outcome.legacyAllowlistReport;
    }
    if (outcome.resolveReadyConflicts) {
        report.conflictCandidates = outcome.plannedConflictCandidates ?? [];
        report.conflictApplied = {
            resolved: outcome.conflictResult?.applied.length ?? 0,
            applied: outcome.conflictResult?.applied ?? [],
            changed: outcome.conflictResult?.changed ?? [],
            failed: outcome.conflictResult?.failed ?? [],
        };
    }
    if (outcome.retire !== undefined) {
        report.retire = outcome.retire;
    }
    return report;
}

function applyRun(
    options: MigrateStatusRunOptions,
    before: TrackerMigrationPlan,
    candidates: TrackerMigrationRow[] | undefined,
    resolveReadyConflicts: boolean,
    gh: Gh,
    human: (message: string) => void,
    writeStdout: (text: string) => void
): number {
    human('issue:migrate-status: apply');
    human('before:');
    logPlanSummary(human, before, '  ');

    assertRequiredPlainLabels(before, gh);

    let legacyAllowlist: BuiltLegacyAllowlist | undefined;
    if (options.legacyAllowlist !== undefined) {
        legacyAllowlist = buildLegacyAllowlistReport(before, options.legacyAllowlist, gh, human);
    }
    const legacyAllowlistReport = legacyAllowlist?.report;
    const result = applyTrackerStatusMigration(before, gh, human, options.only);
    let after = result.after;
    let conflictResult: TrackerMigrationConflictApplyResult | undefined;
    if (resolveReadyConflicts) {
        conflictResult = applyReadyConflictResolutions(after, gh, human, options.only);
        after = conflictResult.after;
    }
    verifyFinalAppliedRows({
        before,
        after,
        result,
        conflictResult,
        legacyReport: legacyAllowlistReport,
        legacyPlannedRows: legacyAllowlist?.plannedRows,
    });
    const batchFailed = applyBatchFailed(result, legacyAllowlistReport, conflictResult);
    const retireOutcome = retireAfterApply(options.retireLabels, after, batchFailed, gh, human);
    const outcome: ApplyRunOutcome = {
        options,
        before,
        result,
        after,
        resolveReadyConflicts,
        plannedConflictCandidates: candidates,
        conflictResult,
        legacyAllowlistReport,
        retire: retireOutcome.retire,
    };
    logApplyOutcome(human, outcome);
    if (options.json) {
        emitJson(writeStdout, buildApplyReport(outcome));
    }
    return batchFailed || retireOutcome.exitCode !== 0 ? 1 : 0;
}

function assertOnlyEligibleForApply(before: TrackerMigrationPlan, options: MigrateStatusRunOptions): void {
    if (options.only === undefined) {
        return;
    }
    const row = before.rows.find((candidate) => candidate.number === options.only);
    if (row === undefined) {
        fail(`--only issue #${options.only} is not an open issue in the migration plan`);
    }
    const ordinary = row.writes.length > 0;
    const conflict = options.resolveReadyConflicts === true && isReadyConflictCandidate(row);
    if (!ordinary && !conflict) {
        fail(`--only issue #${options.only} is not eligible for this apply batch (class ${row.class})`);
    }
}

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
    if (options.resumeApply !== undefined) {
        return runResumeApply(options, gh, human, writeStdout);
    }
    const before = readTrackerStatusMigrationPlan(gh);
    if (options.resolveActiveClaims === true) {
        if (resolveReadyConflicts || options.legacyAllowlist !== undefined || options.retireLabels) {
            fail(
                '--resolve-active-claims selects only the active-claim batch and cannot be combined with another batch'
            );
        }
        return runActiveClaimBatch(options, before, gh, human, writeStdout);
    }
    const candidates = resolveReadyConflicts ? readyConflictCandidates(before) : undefined;
    if (options.only !== undefined && !options.apply) {
        fail('--only requires --apply');
    }
    if (!options.apply) {
        if (options.retireLabels) {
            return retireOnly(options, before, candidates, gh, human, writeStdout);
        }
        return dryRun(options, before, candidates, human, writeStdout);
    }
    assertOnlyEligibleForApply(before, options);
    return applyRun(options, before, candidates, resolveReadyConflicts, gh, human, writeStdout);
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
            '--resolve-active-claims reports or (with --apply) repairs only the active-claim batch: set-status for current-epoch single-token claims whose native state is unset or Backlog; In review only with an open ready linked PR.'
        );
        console.log(
            '--only <issue> (with --apply) narrows an already eligible batch to that issue; it never makes an ineligible class or target eligible.'
        );
        console.log(
            '--resolve-ready-conflicts reports or (with --apply) resolves only Backlog conflict rows whose only status label is status:ready to Todo.'
        );
        console.log(
            '--legacy-allowlist <path> (only with --apply) sets Backlog for listed legacy-label-only-active issues without claim comments or label changes; all entries must be valid or the whole batch is refused.'
        );
        console.log(
            '--resume-apply ordinary|conflicts (with --apply and --limit) reads only structurally eligible candidate metadata, re-checks each candidate before writing, and verifies only rows it applied.'
        );
        console.log(
            '--limit <n> caps how many resume-apply candidates one invocation examines; a rate-limit stop emits a partial JSON report.'
        );
        return 0;
    }
    const runOptions: MigrateStatusRunOptions = {
        apply: parsed.apply,
        retireLabels: parsed.retireLabels,
        json: parsed.json,
        resolveActiveClaims: parsed.resolveActiveClaims,
        resolveReadyConflicts: parsed.resolveReadyConflicts,
    };
    if (parsed.legacyAllowlist !== undefined) {
        runOptions.legacyAllowlist = readLegacyAllowlist(parsed.legacyAllowlist);
    }
    if (parsed.only !== undefined) {
        runOptions.only = parsed.only;
    }
    if (parsed.resumeApply !== undefined) {
        runOptions.resumeApply = parsed.resumeApply;
    }
    if (parsed.limit !== undefined) {
        runOptions.limit = parsed.limit;
    }
    const wired = deps ?? realMigrateStatusCliDeps(parsed);
    if (parsed.apply || parsed.retireLabels) {
        wired.bindLauncher();
    }
    const auth = wired.authenticate();
    try {
        const gh = wired.createGh(auth.session);
        const operation = () => runTrackerStatusMigration(runOptions, gh, wired.log, wired.writeStdout);
        if (parsed.apply || parsed.retireLabels) {
            return wired.withLease(operation);
        }
        return operation();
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
