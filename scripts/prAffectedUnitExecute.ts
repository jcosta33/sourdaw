/**
 * Executes the affected-unit plan produced by `prAffectedUnitPlan.ts`.
 *
 * The sealed plan manifest is untrusted input: this module re-validates its version, digest,
 * checkout identity, outcome and selection before any runner call. Only an `affected` outcome
 * launches tests, with absolute selected spec paths as argv after Vitest's programmatic collection
 * confirms the collected specs exactly equal the sealed selection. `not-applicable` runs nothing
 * and exits 0; `full` runs nothing and exits 0 with an explicit Nightly-coverage notice; `error`
 * and rejected manifests fail closed without launching a full suite.
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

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

export const AFFECTED_UNIT_EXECUTION_TITLE = 'Affected unit tests';
export const AFFECTED_UNIT_MAX_WORKERS = 2;
export const AFFECTED_UNIT_RUNNER_TIMEOUT_MS = 14 * 60 * 1000;

const REQUIRED_JOB_NOTE =
    '**Required PR check:** this job is in `validation-gate`/Gate, so a failed selected run fails the Gate. A passing selected run makes no full-suite or coverage claim; the complete unit suite is covered by Nightly.';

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
            detail: 'selected unit specs passed with exit status 0',
        };
    }
    return {
        succeeded: false,
        exitCode: result.status,
        detail: `selected unit specs failed with exit status ${result.status}`,
    };
}

function runSelectedSpecs(
    root: string,
    absoluteSpecs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
    runner: AffectedUnitRunner
): AffectedUnitRunnerResult {
    const runnerEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...env,
        VITEST_MAX_WORKERS: String(AFFECTED_UNIT_MAX_WORKERS),
    };
    const args = ['test:run', ...absoluteSpecs, `--maxWorkers=${AFFECTED_UNIT_MAX_WORKERS}`];
    const options: AffectedUnitRunnerOptions = {
        cwd: root,
        stdio: 'inherit',
        env: runnerEnv,
        timeout: AFFECTED_UNIT_RUNNER_TIMEOUT_MS,
        shell: false,
    };
    try {
        return runner('pnpm', args, options);
    } catch (error) {
        return {
            status: null,
            signal: null,
            error: error instanceof Error ? error : new Error(String(error)),
        };
    }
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
    const summary = finishSummary([
        ...summaryStart('not applicable'),
        '- **Outcome:** `not-applicable`',
        '- **Tests run:** none',
        '- **Result:** no v1 `src/**` unit input changed. The step exits 0 without running tests; this is not a passing test result and no full-suite or coverage claim is made.',
        ...planIdentityLines(plan),
        '',
    ]);
    return {
        exitCode: 0,
        status: 'not-applicable',
        summary,
        annotations: [
            renderAnnotation('notice', 'No v1 src unit input changed; not-applicable. No unit tests were run.'),
        ],
    };
}

function fullResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Full-unit selection required. No affected-only subset can be bounded, so this required job runs no unit tests here; the complete unit suite is covered by Nightly.'
            : `Full-unit selection required (${detail}). No affected-only subset can be bounded, so this required job runs no unit tests here; the complete unit suite is covered by Nightly.`;
    const summary = finishSummary([
        ...summaryStart('full-unit selection required (Nightly coverage)'),
        '- **Outcome:** `full`',
        '- **Tests run:** none',
        '- **Result:** the plan requires a full-suite fallback, so no affected-only subset is claimed. This required job succeeds explicitly without running unit tests here; the complete unit suite is covered by Nightly.',
        ...planIdentityLines(plan),
        ...reasonSection(plan.reasons),
        '',
    ]);
    return {
        exitCode: 0,
        status: 'full',
        summary,
        annotations: [renderAnnotation('notice', annotationMessage)],
    };
}

function errorOutcomeResult(plan: ValidatedAffectedUnitPlan): AffectedUnitExecutionResult {
    const detail = reasonsText(plan.reasons);
    const annotationMessage =
        detail === ''
            ? 'Plan reported an error. Fail closed: no unit tests were run and no full suite was launched.'
            : `Plan reported an error (${detail}). Fail closed: no unit tests were run and no full suite was launched.`;
    const summary = finishSummary([
        ...summaryStart('plan error (fail closed)'),
        '- **Outcome:** `error`',
        '- **Tests run:** none',
        '- **Result:** the plan reported an error. The execution step fails closed: no unit tests were run and no full suite was launched.',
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

function affectedResult(
    plan: ValidatedAffectedUnitPlan,
    absoluteSpecs: readonly string[],
    analysis: RunnerAnalysis
): AffectedUnitExecutionResult {
    const passed = analysis.succeeded;
    const summary = finishSummary([
        ...summaryStart(passed ? 'selected specs passed' : 'selected specs failed'),
        '- **Outcome:** `affected`',
        `- **Tests run:** ${absoluteSpecs.length} selected v1 unit specs from the sealed plan`,
        `- **Workers:** ${AFFECTED_UNIT_MAX_WORKERS} (runner argument and VITEST_MAX_WORKERS)`,
        `- **Runner result:** ${analysis.detail}`,
        `- **Exit code:** ${analysis.exitCode}`,
        ...planIdentityLines(plan),
        passed
            ? '- **Result:** the selected unit specs passed (exit status 0). This is a selected run, not a full-suite result, and makes no coverage claim.'
            : '- **Result:** the selected unit tests failed or could not run. This required job fails and fails the Gate; no full suite ran and no coverage claim is made.',
        '',
    ]);
    const annotationMessage = passed
        ? `Selected ${absoluteSpecs.length} affected unit specs passed (exit status 0). This selected run makes no full-suite or coverage claim; the complete unit suite is covered by Nightly.`
        : `Selected affected unit tests failed: ${analysis.detail}. This required job fails the Gate; no full suite ran and no coverage claim is made.`;
    return {
        exitCode: analysis.exitCode,
        status: passed ? 'success' : 'failure',
        summary,
        annotations: [renderAnnotation(passed ? 'notice' : 'error', annotationMessage)],
    };
}

/** Validate the sealed plan and execute only an affected selection. */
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

    let absoluteSpecs: string[];
    try {
        absoluteSpecs = resolveSelectedSpecPaths(root, plan.selectedSpecs);
    } catch (error) {
        return rejectionResult(error);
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
        assertCollectedSpecsMatchSelection(plan.selectedSpecs, collectedSpecs);
    } catch (error) {
        return rejectionResult(error);
    }

    const runnerResult = runSelectedSpecs(root, absoluteSpecs, env, runner);
    return affectedResult(plan, absoluteSpecs, analyzeRunnerResult(runnerResult));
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
