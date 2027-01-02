/**
 * Executes the affected-unit plan produced by the planner.
 *
 * The sealed plan manifest is untrusted input: this module re-validates its version, digest,
 * checkout identity, outcome, selection and affected count before any runner call. Only
 * `affected` and `partial` outcomes launch tests, with absolute selected spec paths as argv
 * after Vitest's programmatic collection confirms the collected specs exactly equal the sealed
 * selection. `not-applicable`, `full` and `error` run nothing and fail closed; none is a
 * passing affected-unit result. `full` requires the complete unit suite, which Nightly owns.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isIsolatedAccountUnitSpec } from './isolatedUnitSpecs.ts';
import {
    AffectedUnitExecutionError,
    assertCollectedSpecsMatchSelection,
    collectAffectedUnitSpecsWithVitest,
    errorDetail,
    readPlanManifest,
    resolveSelectedSpecPaths,
    validatePlan,
    type AffectedUnitSpecCollector,
    type ValidatedAffectedUnitPlan,
    type ValidatedPlanReason,
} from './prAffectedUnitExecutionPlan.ts';
import { resolveShardSelection, type ShardSelection } from './prAffectedUnitShards.ts';

export const AFFECTED_UNIT_EXECUTION_TITLE = 'Affected unit tests';
export const AFFECTED_UNIT_MAX_WORKERS = 2;
export const AFFECTED_UNIT_RUNNER_TIMEOUT_MS = 25 * 60 * 1000;

const REQUIRED_JOB_NOTE =
    '**Required PR check:** this job is in `validation-gate`/Gate. Only `affected` and `partial` plans run unit tests; a failed selected or partial run fails the Gate. `not-applicable`, `full` and `error` run no tests, fail closed, and are not a passing affected-unit result. A passing selected or partial run makes no full-suite or coverage claim; the complete unit suite is covered by Nightly.';

export { AffectedUnitExecutionError };
export type { AffectedUnitSpecCollector };

export type AffectedUnitRunnerResult = {
    status: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
};

export type AffectedUnitRunnerOptions = {
    cwd: string;
    stdio: 'inherit';
    env: NodeJS.ProcessEnv;
    timeout: number;
    shell: false;
};

export type AffectedUnitRunner = (
    command: string,
    args: readonly string[],
    options: AffectedUnitRunnerOptions
) => AffectedUnitRunnerResult;

export const spawnSyncAffectedUnitRunner: AffectedUnitRunner = (command, args, options) => {
    const result = spawnSync(command, args, options);
    const runnerResult: AffectedUnitRunnerResult = {
        status: result.status,
        signal: result.signal,
    };
    if (result.error !== undefined) {
        runnerResult.error = result.error;
    }
    return runnerResult;
};

export type AffectedUnitExecutionStatus = 'success' | 'failure' | 'not-applicable' | 'full' | 'error';

export type AffectedUnitExecutionResult = {
    exitCode: number;
    status: AffectedUnitExecutionStatus;
    summary: string;
    annotations: string[];
};

type RunnerAnalysis = {
    succeeded: boolean;
    exitCode: number;
    detail: string;
};

function oneLine(text: string): string {
    return text.replaceAll(/\s+/gu, ' ').trim();
}

function workflowCommandData(text: string): string {
    return text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function renderAnnotation(level: 'notice' | 'warning' | 'error', message: string): string {
    return `::${level} title=${AFFECTED_UNIT_EXECUTION_TITLE}::${workflowCommandData(oneLine(message))}`;
}

function errorCodeOf(error: Error): string | undefined {
    if ('code' in error) {
        const code: unknown = error.code;
        if (typeof code === 'string') {
            return code;
        }
    }
    return undefined;
}

function formatRunnerError(error: Error): string {
    const code = errorCodeOf(error);
    if (code !== undefined && code !== '' && !error.message.includes(code) && !error.message.startsWith(code)) {
        return `${code}: ${error.message}`;
    }
    return error.message;
}

function analyzeRunnerResult(result: AffectedUnitRunnerResult): RunnerAnalysis {
    if (result.error !== undefined) {
        if (errorCodeOf(result.error) === 'ETIMEDOUT') {
            return {
                succeeded: false,
                exitCode: 1,
                detail: `runner timed out after ${AFFECTED_UNIT_RUNNER_TIMEOUT_MS} ms`,
            };
        }
        return {
            succeeded: false,
            exitCode: 1,
            detail: `runner could not complete: ${formatRunnerError(result.error)}`,
        };
    }
    if (result.signal !== null) {
        return {
            succeeded: false,
            exitCode: 1,
            detail: `runner terminated by signal ${result.signal}`,
        };
    }
    if (result.status === null) {
        return {
            succeeded: false,
            exitCode: 1,
            detail: 'runner exited without an exit status',
        };
    }
    if (result.status === 0) {
        return {
            succeeded: true,
            exitCode: 0,
            detail: 'runner exited with status 0',
        };
    }
    return {
        succeeded: false,
        exitCode: result.status,
        detail: `selected unit specs failed with exit status ${result.status}`,
    };
}

function invokeRunner(
    command: string,
    args: readonly string[],
    root: string,
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner
): AffectedUnitRunnerResult {
    const runnerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...env,
        VITEST_MAX_WORKERS: String(AFFECTED_UNIT_MAX_WORKERS),
    };
    const options: AffectedUnitRunnerOptions = {
        cwd: root,
        stdio: 'inherit',
        env: runnerEnv,
        timeout: AFFECTED_UNIT_RUNNER_TIMEOUT_MS,
        shell: false,
    };
    try {
        return runner(command, args, options);
    } catch (error) {
        return {
            status: null,
            signal: null,
            error: error instanceof Error ? error : new Error(String(error)),
        };
    }
}

function runSelectedSpecs(
    root: string,
    absoluteSpecs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner
): AffectedUnitRunnerResult {
    const args = ['test:run', ...absoluteSpecs, `--maxWorkers=${AFFECTED_UNIT_MAX_WORKERS}`];
    return invokeRunner('pnpm', args, root, env, runner);
}

function runIsolatedSpecs(
    root: string,
    isolatedContext: string,
    specs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner
): AffectedUnitRunnerResult {
    const args = [
        resolve(root, 'scripts/runIsolatedUnitShard.ts'),
        'affected-specs',
        '--context',
        isolatedContext,
        '--specs',
        specs.join(','),
    ];
    return invokeRunner(process.execPath, args, root, env, runner);
}

function summaryStart(headingLabel: string): string[] {
    return [`## ${AFFECTED_UNIT_EXECUTION_TITLE} — ${headingLabel}`, '', REQUIRED_JOB_NOTE, ''];
}

function finishSummary(lines: readonly string[]): string {
    return `${lines.join('\n')}\n`;
}

function planIdentityLines(plan: ValidatedAffectedUnitPlan): string[] {
    return [`- **Base:** \`${plan.base}\``, `- **Head:** \`${plan.head}\``, `- **Checkout:** \`${plan.checkout}\``];
}

function reasonLine(reason: ValidatedPlanReason): string {
    const path = reason.path === undefined ? '' : ` \`${reason.path}\``;
    const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
    return `- \`${reason.code}\`${path}${detail}`;
}

function reasonSection(reasons: readonly ValidatedPlanReason[]): string[] {
    if (reasons.length === 0) {
        return [];
    }
    const lines = ['', '### Plan reasons', ''];
    for (const reason of reasons) {
        lines.push(reasonLine(reason));
    }
    return lines;
}

function reasonsText(reasons: readonly ValidatedPlanReason[]): string {
    return reasons
        .map((reason) => {
            const path = reason.path === undefined ? '' : ` ${reason.path}`;
            const detail = reason.detail === undefined ? '' : ` — ${oneLine(reason.detail)}`;
            return `${reason.code}${path}${detail}`;
        })
        .join(', ');
}

function rejectionResult(error: unknown): AffectedUnitExecutionResult {
    let failure: AffectedUnitExecutionError;
    if (error instanceof AffectedUnitExecutionError) {
        failure = error;
    } else {
        failure = new AffectedUnitExecutionError('internal-error', errorDetail(error));
    }
    const summary = finishSummary([
        ...summaryStart('plan rejected (fail closed)'),
        '- **Status:** plan validation failed',
        '- **Tests run:** none',
        '- **Result:** the sealed plan was not accepted. The execution step fails closed: no unit tests were run and no full suite was launched.',
        `- **Error:** \`${failure.code}\` — ${oneLine(failure.message)}`,
        '',
    ]);
    return {
        exitCode: 1,
        status: 'error',
        summary,
        annotations: [
            renderAnnotation(
                'error',
                `Plan rejected (${failure.code}): ${failure.message}. Fail closed: no unit tests were run and no full suite was launched.`
            ),
        ],
    };
}

function notApplicableResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'not-applicable: no v1 unit coverage was selected for these changes and no unit tests were run. This is not a passing test result or affected success; Nightly owns the complete unit suite. The gate must record not-applicable.'
            : `not-applicable (${detail}): no v1 unit coverage was selected for these changes and no unit tests were run. This is not a passing test result or affected success; Nightly owns the complete unit suite. The gate must record not-applicable.`;
    const summary = finishSummary([
        ...summaryStart('not applicable (no test result; fail closed)'),
        '- **Outcome:** `not-applicable`',
        '- **Tests run:** none',
        '- **Result:** no v1 unit test coverage was selected for these changes. The execution step exits non-zero and is not a passing test result or affected success; the gate must record not-applicable. The plan reasons distinguish documentation or other outside-v1 changes from changed inputs with no covering v1 unit spec. Nightly owns the complete unit suite.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 1,
        status: 'not-applicable',
        summary,
        annotations: [renderAnnotation('error', annotationMessage)],
    };
}

function fullResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Full-unit selection required. This bounded job runs no unit tests and is not a passing affected-unit result; the gate must record it as full, not affected success. Nightly owns the complete unit suite.'
            : `Full-unit selection required (${detail}). This bounded job runs no unit tests and is not a passing affected-unit result; the gate must record it as full, not affected success. Nightly owns the complete unit suite.`;
    const summary = finishSummary([
        ...summaryStart('full-suite validation required (fail closed; Nightly coverage)'),
        '- **Outcome:** `full`',
        '- **Tests run:** none',
        '- **Result:** full-suite validation is required. This bounded job runs no unit tests and is not a passing affected-unit result or affected success; the gate must record it as full, not affected success. The complete unit suite is covered by Nightly.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 1,
        status: 'full',
        summary,
        annotations: [renderAnnotation('error', annotationMessage)],
    };
}

function errorOutcomeResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Plan reported an error. Fail closed: no unit tests were run and no full suite was launched. This is not a passing affected-unit result.'
            : `Plan reported an error (${detail}). Fail closed: no unit tests were run and no full suite was launched. This is not a passing affected-unit result.`;
    const summary = finishSummary([
        ...summaryStart('plan error (fail closed)'),
        '- **Outcome:** `error`',
        '- **Tests run:** none',
        '- **Result:** the plan reported an error. The execution step fails closed: no unit tests were run and no full suite was launched. This is not a passing affected-unit result.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 1,
        status: 'error',
        summary,
        annotations: [renderAnnotation('error', annotationMessage)],
    };
}

function selectedResult(
    plan: ValidatedAffectedUnitPlan,
    affectedCount: number,
    shardSelection: ShardSelection,
    absoluteSpecs: readonly string[],
    analysis: RunnerAnalysis
): AffectedUnitExecutionResult {
    const passed = analysis.succeeded;
    const partial = plan.outcome === 'partial';
    const omittedCount = affectedCount - plan.selectedCount;
    const shardLabel = `Shard ${shardSelection.shardIndex}/${shardSelection.shardCount}`;

    let heading = passed ? 'selected specs passed' : 'selected specs failed';
    if (partial) {
        heading = passed ? 'PARTIAL selected specs passed' : 'PARTIAL selected specs failed';
    }

    const summaryLines: string[] = [
        ...summaryStart(heading),
        `- **Outcome:** \`${plan.outcome}\``,
        `- **Shard:** ${shardLabel}`,
        `- **Tests run:** ${absoluteSpecs.length} specs in this shard (${plan.selectedCount} selected v1 unit specs from the sealed plan)`,
    ];
    if (partial) {
        summaryLines.push(`- **Complete affected set:** ${affectedCount} v1 unit specs`);
        summaryLines.push(`- **Omitted affected specs:** ${omittedCount} (not run in this job)`);
    }
    summaryLines.push(
        `- **Workers:** ${AFFECTED_UNIT_MAX_WORKERS} (runner argument and VITEST_MAX_WORKERS)`,
        `- **Runner result:** ${analysis.detail}`,
        `- **Exit code:** ${analysis.exitCode}`,
        ...planIdentityLines(plan)
    );

    let resultLine = passed
        ? `- **Result:** ${shardLabel}: the selected unit specs passed (exit status 0). This is a selected run, not a full-suite result, and makes no coverage claim.`
        : `- **Result:** ${shardLabel}: the selected unit tests failed or could not run. This required job fails and fails the Gate; no full suite ran and no coverage claim is made.`;
    if (partial) {
        resultLine = passed
            ? `- **Result:** PARTIAL (${shardLabel}): ${plan.selectedCount} of ${affectedCount} affected unit specs passed (exit status 0); ${omittedCount} affected specs were not run here. Nightly retains completeness. This is not a full-suite result and makes no coverage claim.`
            : `- **Result:** PARTIAL (${shardLabel}): the selected affected unit tests failed or could not run. This required job fails and fails the Gate; ${omittedCount} affected specs were not run here and Nightly retains completeness. No full suite ran and no coverage claim is made.`;
    }
    summaryLines.push(resultLine, '');
    const summary = finishSummary(summaryLines);

    let annotationMessage = passed
        ? `Selected ${plan.selectedCount} affected unit specs passed (${shardLabel}: ${absoluteSpecs.length} specs, exit status 0). This selected run makes no full-suite or coverage claim; the complete unit suite is covered by Nightly.`
        : `Selected affected unit tests failed on ${shardLabel}: ${analysis.detail}. This required job fails the Gate; no full suite ran and no coverage claim is made.`;
    if (partial) {
        annotationMessage = passed
            ? `PARTIAL: ${plan.selectedCount} of ${affectedCount} affected unit specs passed (${shardLabel}: ${absoluteSpecs.length} specs, exit status 0); ${omittedCount} omitted. Omitted affected specs are not run here; Nightly owns the complete unit suite. No full-suite or coverage claim is made.`
            : `PARTIAL: ran ${absoluteSpecs.length} of ${affectedCount} affected unit specs on ${shardLabel}; the selected tests failed: ${analysis.detail}. ${omittedCount} omitted; this required job fails the Gate. Nightly owns the complete unit suite.`;
    }
    return {
        exitCode: analysis.exitCode,
        status: passed ? 'success' : 'failure',
        summary,
        annotations: [renderAnnotation(passed ? 'notice' : 'error', annotationMessage)],
    };
}

/** Validate the sealed plan and execute only the requested shard of an affected or partial selection. */
export async function executeAffectedUnitPlan(
    root: string,
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner = spawnSyncAffectedUnitRunner,
    collector: AffectedUnitSpecCollector = collectAffectedUnitSpecsWithVitest
): Promise<AffectedUnitExecutionResult> {
    let plan: ValidatedAffectedUnitPlan;
    try {
        plan = validatePlan(readPlanManifest(root), root, env);
    } catch (error) {
        return rejectionResult(error);
    }

    if (plan.outcome === 'not-applicable') {
        return notApplicableResult(plan);
    }
    if (plan.outcome === 'full') {
        return fullResult(plan);
    }
    if (plan.outcome === 'error') {
        return errorOutcomeResult(plan);
    }

    const affectedCount = plan.affectedCount;
    if (affectedCount === null) {
        return rejectionResult(
            new AffectedUnitExecutionError(
                'plan-affected-count-invalid',
                `outcome ${plan.outcome} requires affectedCount`
            )
        );
    }

    let shardSelection: ShardSelection;
    try {
        shardSelection = resolveShardSelection(
            plan.shards,
            env.AFFECTED_UNIT_SHARD,
            (code, message) => new AffectedUnitExecutionError(code, message)
        );
    } catch (error) {
        return rejectionResult(error);
    }

    let absoluteSpecs: string[];
    try {
        absoluteSpecs = resolveSelectedSpecPaths(root, shardSelection.specs);
    } catch (error) {
        return rejectionResult(error);
    }

    const needsIsolation = shardSelection.specs.some(isIsolatedAccountUnitSpec);
    const trimmedContext = env.AFFECTED_UNIT_ISOLATED_CONTEXT?.trim();
    const isolatedContext = trimmedContext !== undefined && trimmedContext !== '' ? trimmedContext : undefined;
    if (needsIsolation && isolatedContext === undefined && env.GITHUB_ACTIONS === 'true' && env.RUNNER_OS === 'Linux') {
        return rejectionResult(
            new AffectedUnitExecutionError(
                'isolated-account-required',
                'selected shard contains isolated guard specs that require AFFECTED_UNIT_ISOLATED_CONTEXT on hosted Linux'
            )
        );
    }

    if (isolatedContext !== undefined) {
        const runnerResult = runIsolatedSpecs(root, isolatedContext, shardSelection.specs, env, runner);
        return selectedResult(plan, affectedCount, shardSelection, absoluteSpecs, analyzeRunnerResult(runnerResult));
    }

    let collectedSpecs: readonly string[];
    try {
        collectedSpecs = await collector(root, absoluteSpecs);
    } catch (error) {
        return rejectionResult(
            new AffectedUnitExecutionError(
                'spec-collection-failed',
                `could not collect selected specs with Vitest: ${errorDetail(error)}`
            )
        );
    }
    try {
        assertCollectedSpecsMatchSelection(shardSelection.specs, collectedSpecs);
    } catch (error) {
        return rejectionResult(error);
    }

    const runnerResult = runSelectedSpecs(root, absoluteSpecs, env, runner);
    return selectedResult(plan, affectedCount, shardSelection, absoluteSpecs, analyzeRunnerResult(runnerResult));
}

async function main(): Promise<void> {
    const result = await executeAffectedUnitPlan(process.cwd(), process.env);
    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.summary);
    }
    for (const annotation of result.annotations) {
        console.log(annotation);
    }
    console.log(result.summary);
    process.exitCode = result.exitCode;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    try {
        await main();
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    }
}
