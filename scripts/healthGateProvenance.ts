import {
    GITHUB_ACTIONS_APP_NODE_ID,
    isNullableString,
    isPositiveInteger,
    isRecord,
    readCountedRestItems,
    readPaginatedRestPages,
    type RestCapture,
} from './deliverGithubRest.ts';
import { parseJson } from './githubAppIdentity.ts';
import { fail } from './prContract.ts';

const REQUIRED_CHECK_NAME = 'Gate';
const HEALTH_GATES_WORKFLOW_PATH = '.github/workflows/health-gates.yml';

/**
 * The REST facts that say which `Gate` satisfies the ruleset. The ruleset requires the context by
 * name with no integration pin, so any app's check run or a commit status named `Gate` would count.
 * Statuses and conclusions are GitHub's lower-case REST values.
 */
export type GateProvenanceFacts = {
    commitStatusContexts: string[];
    gateCheckRuns: Array<{
        id: number;
        status: string;
        conclusion: string | null;
        appNodeId: string | null;
        checkSuiteId: number | null;
    }>;
    /** The required-check workflow's `pull_request` runs for the head, each with every attempt it made. */
    workflowRuns: Array<{
        id: number;
        path: string;
        headSha: string;
        checkSuiteId: number;
        runAttempt: number;
        status?: string;
        conclusion?: string | null;
        attempts: Array<{
            attempt: number;
            conclusion: string | null;
            jobs: Array<{ id: number; name: string; conclusion: string | null; completedAt?: string }>;
        }>;
    }>;
};

/**
 * The required-check workflow's `scope` job, which a draft run skips by design. A draft run's `Gate` fails
 * without having judged anything, so only a failed attempt whose scope job did not skip is a verdict.
 */
const DRAFT_SKIPPED_SCOPE_JOB_NAME = 'Plan required checks';
/**
 * A job verdict that stands even when its attempt was later cancelled (a convert-to-draft cancels the
 * run in progress). `Gate` is judged by the attempt conclusion instead: under `always()` a cancelled
 * run's `Gate` fails derivatively, without any job having failed.
 */
const REAL_JOB_FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out']);

/**
 * Positively identifies the `Gate` delivery relies on: no commit status may claim the name, every
 * `Gate` check run must be a GitHub Actions job in a required-check workflow `pull_request` run for this
 * exact head, and the newest of them must be the succeeded `Gate` job of the newest run's latest
 * attempt. Check-run ids are allocated in increasing order, so the highest id is the newest run.
 *
 * A real `Gate` failure on the head is never retired by a later success: a rerun to green is the
 * flake the repository rules forbid laundering, and the remedy is a new push. A draft run's failure
 * and a superseded run's cancellation are not verdicts and stay tolerated.
 */
export function validateGateProvenance(
    pullRequest: { number: number; headRefOid: string },
    facts: GateProvenanceFacts
): void {
    const head = pullRequest.headRefOid;
    const label = `PR #${pullRequest.number} Gate on ${head}`;
    if (facts.commitStatusContexts.includes(REQUIRED_CHECK_NAME)) {
        fail(
            `${label} has a commit status named ${REQUIRED_CHECK_NAME}; only the health-gates Gate job may satisfy it`
        );
    }
    const runs = facts.workflowRuns.filter((run) => run.path === HEALTH_GATES_WORKFLOW_PATH && run.headSha === head);
    if (runs.length === 0) {
        fail(`${label} has no health-gates pull_request run`);
    }
    const suites = new Set(runs.map((run) => run.checkSuiteId));
    const foreign = facts.gateCheckRuns.find(
        (run) =>
            run.appNodeId !== GITHUB_ACTIONS_APP_NODE_ID || run.checkSuiteId === null || !suites.has(run.checkSuiteId)
    );
    if (foreign !== undefined) {
        fail(`${label}: check run ${foreign.id} named ${REQUIRED_CHECK_NAME} is not the health-gates Gate job`);
    }
    for (const run of runs) {
        assertNoRealGateFailure(label, run);
    }
    assertNewestGateIsNewestRunGateJob(label, runs, facts.gateCheckRuns);
}

function assertNoRealGateFailure(label: string, run: GateProvenanceFacts['workflowRuns'][number]): void {
    const numbers = run.attempts.map((attempt) => attempt.attempt).sort((left, right) => left - right);
    if (numbers.length !== run.runAttempt || numbers.some((attempt, index) => attempt !== index + 1)) {
        fail(`${label}: the attempts of health-gates run ${run.id} are incomplete`);
    }
    for (const attempt of run.attempts) {
        const scope = attempt.jobs.find((job) => job.name === DRAFT_SKIPPED_SCOPE_JOB_NAME);
        if (scope?.conclusion === 'skipped') {
            continue;
        }
        const failedJob = attempt.jobs.find(
            (job) => job.name !== REQUIRED_CHECK_NAME && REAL_JOB_FAILURE_CONCLUSIONS.has(job.conclusion ?? '')
        );
        if (attempt.conclusion === 'failure' || failedJob !== undefined) {
            fail(
                `${label}: attempt ${attempt.attempt} of health-gates run ${run.id} failed, and a later success ` +
                    `never retires a real Gate failure; push a new commit`
            );
        }
    }
}

function assertNewestGateIsNewestRunGateJob(
    label: string,
    runs: GateProvenanceFacts['workflowRuns'],
    gateCheckRuns: GateProvenanceFacts['gateCheckRuns']
): void {
    const newestGate = gateCheckRuns.reduce<GateProvenanceFacts['gateCheckRuns'][number] | undefined>(
        (newest, run) => (newest === undefined || run.id > newest.id ? run : newest),
        undefined
    );
    if (newestGate === undefined) {
        fail(`${label}: no ${REQUIRED_CHECK_NAME} check run reported`);
    }
    if (newestGate.status !== 'completed' || newestGate.conclusion !== 'success') {
        fail(
            `${label}: the newest ${REQUIRED_CHECK_NAME} check run ${newestGate.id} is ` +
                `${newestGate.status === 'completed' ? (newestGate.conclusion ?? 'unconcluded') : newestGate.status}`
        );
    }
    const newestRun = runs.reduce((newest, run) => (run.id > newest.id ? run : newest));
    const latestAttempt = newestRun.attempts.find((attempt) => attempt.attempt === newestRun.runAttempt);
    const gateJobs = latestAttempt?.jobs.filter((job) => job.name === REQUIRED_CHECK_NAME) ?? [];
    const gateJob = gateJobs.length === 1 ? gateJobs[0] : undefined;
    if (gateJob === undefined) {
        fail(`${label}: the latest attempt of health-gates run ${newestRun.id} has no single Gate job`);
    }
    if (gateJob.id !== newestGate.id) {
        fail(
            `${label}: the newest ${REQUIRED_CHECK_NAME} check run ${newestGate.id} is not the Gate job ` +
                `${gateJob.id} of the latest attempt of health-gates run ${newestRun.id}`
        );
    }
}

export function successfulHealthCompletedAt(number: number, head: string, facts: GateProvenanceFacts): number {
    validateGateProvenance({ number, headRefOid: head }, facts);
    const runs = facts.workflowRuns.filter((run) => run.path === HEALTH_GATES_WORKFLOW_PATH && run.headSha === head);
    const newest = runs.reduce((latest, run) => (run.id > latest.id ? run : latest));
    if (newest.status !== 'completed' || newest.conclusion !== 'success') {
        fail(`PR #${number} requires the whole exact-head Health gates workflow to complete successfully`);
    }
    const latestAttempt = newest.attempts.find((attempt) => attempt.attempt === newest.runAttempt);
    const latestGates = latestAttempt?.jobs.filter((job) => job.name === REQUIRED_CHECK_NAME) ?? [];
    if (
        latestAttempt?.conclusion !== 'success' ||
        latestGates.length !== 1 ||
        latestGates[0]?.conclusion !== 'success'
    ) {
        fail(`PR #${number} latest Health gates attempt does not confirm the successful workflow listing`);
    }
    const completed: number[] = [];
    for (const run of runs) {
        for (const attempt of run.attempts) {
            if (attempt.conclusion !== 'success') {
                continue;
            }
            const gates = attempt.jobs.filter((job) => job.name === REQUIRED_CHECK_NAME);
            const gate = gates.length === 1 ? gates[0] : undefined;
            if (gate?.conclusion !== 'success') {
                fail(`PR #${number} successful Health gates evidence is inconsistent`);
            }
            completed.push(requiredHostedInstant(gate.completedAt, 'successful Health gates Gate completion'));
        }
    }
    if (completed.length === 0) {
        fail(`PR #${number} successful Health gates history is missing`);
    }
    return Math.min(...completed);
}

export function requiredHostedInstant(value: unknown, label: string): number {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) {
        fail(`${label} timestamp is missing or malformed`);
    }
    const instant = Date.parse(value);
    if (!Number.isFinite(instant) || new Date(instant).toISOString().slice(0, 19) !== value.slice(0, 19)) {
        fail(`${label} timestamp is missing or malformed`);
    }
    return instant;
}

export function readGateProvenance(
    repository: string,
    number: number,
    head: string,
    shell: RestCapture
): GateProvenanceFacts {
    const label = `PR #${number} Gate provenance on ${head}`;
    const commit = `repos/${repository}/commits/${encodeURIComponent(head)}`;
    const commitStatusContexts = readPaginatedRestPages(
        shell,
        `${commit}/statuses?per_page=100`,
        `${label} commit statuses`
    ).flatMap((page) => {
        if (!Array.isArray(page) || !page.every((status) => isRecord(status) && typeof status.context === 'string')) {
            fail(`${label} commit statuses are unreadable`);
        }
        return page.map((status: { context: string }) => status.context);
    });
    const gateCheckRuns = readCountedRestItems(
        shell,
        `${commit}/check-runs?check_name=${REQUIRED_CHECK_NAME}&filter=all&per_page=100`,
        'check_runs',
        `${label} check runs`
    ).map((run) => {
        const app = run.app;
        const suite = run.check_suite;
        if (
            !isPositiveInteger(run.id) ||
            run.name !== REQUIRED_CHECK_NAME ||
            typeof run.status !== 'string' ||
            !isNullableString(run.conclusion) ||
            (app !== null && !isRecord(app)) ||
            (suite !== null && !isRecord(suite))
        ) {
            fail(`${label} check runs are unreadable`);
        }
        const appNodeId = app?.node_id;
        const checkSuiteId = suite?.id;
        return {
            id: run.id,
            status: run.status,
            conclusion: run.conclusion,
            appNodeId: typeof appNodeId === 'string' ? appNodeId : null,
            checkSuiteId: isPositiveInteger(checkSuiteId) ? checkSuiteId : null,
        };
    });
    const listedRuns = readCountedRestItems(
        shell,
        `repos/${repository}/actions/runs?head_sha=${encodeURIComponent(head)}&event=pull_request&per_page=100`,
        'workflow_runs',
        `${label} workflow runs`
    ).map((run) => {
        if (
            !isPositiveInteger(run.id) ||
            typeof run.path !== 'string' ||
            typeof run.head_sha !== 'string' ||
            !isPositiveInteger(run.check_suite_id) ||
            !isPositiveInteger(run.run_attempt)
        ) {
            fail(`${label} workflow runs are unreadable`);
        }
        return {
            id: run.id,
            path: run.path,
            headSha: run.head_sha,
            checkSuiteId: run.check_suite_id,
            runAttempt: run.run_attempt,
            status: typeof run.status === 'string' ? run.status : undefined,
            conclusion: isNullableString(run.conclusion) ? run.conclusion : undefined,
        };
    });
    const healthGatesRuns = listedRuns.filter((run) => run.path === HEALTH_GATES_WORKFLOW_PATH && run.headSha === head);
    const workflowRuns = healthGatesRuns.map((run) => ({
        ...run,
        attempts: readWorkflowRunAttempts(repository, run, label, shell),
    }));
    return { commitStatusContexts, gateCheckRuns, workflowRuns };
}

function readWorkflowRunAttempts(
    repository: string,
    run: { id: number; runAttempt: number },
    label: string,
    shell: RestCapture
): GateProvenanceFacts['workflowRuns'][number]['attempts'] {
    return Array.from({ length: run.runAttempt }, (_unused, index) => {
        const attempt = index + 1;
        const path = `repos/${repository}/actions/runs/${run.id}/attempts/${attempt}`;
        const attemptLabel = `${label} run ${run.id} attempt ${attempt}`;
        const summary = parseJson<unknown>(shell.capture('gh', ['api', path]), attemptLabel);
        if (
            !isRecord(summary) ||
            summary.id !== run.id ||
            summary.run_attempt !== attempt ||
            !isNullableString(summary.conclusion)
        ) {
            fail(`${attemptLabel} is unreadable`);
        }
        const jobs = readCountedRestItems(shell, `${path}/jobs?per_page=100`, 'jobs', `${attemptLabel} jobs`).map(
            (job) => {
                if (!isPositiveInteger(job.id) || typeof job.name !== 'string' || !isNullableString(job.conclusion)) {
                    fail(`${attemptLabel} jobs are unreadable`);
                }
                return {
                    id: job.id,
                    name: job.name,
                    conclusion: job.conclusion,
                    completedAt: typeof job.completed_at === 'string' ? job.completed_at : undefined,
                };
            }
        );
        return { attempt, conclusion: summary.conclusion, jobs };
    });
}
