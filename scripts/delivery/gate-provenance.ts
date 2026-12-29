import {
    isNullableString,
    isPositiveInteger,
    isRecord,
    readCountedRestItems,
    readPaginatedRestPages,
} from '../deliverGithubRest.ts';
import { parseJson } from '../githubAppIdentity.ts';
import { fail } from '../prContract.ts';

import { type GateProvenanceFacts, type ShellRunner } from './contracts.ts';
import { HEALTH_GATES_WORKFLOW_PATH } from './gate-required-checks.ts';
import { REQUIRED_CHECK_NAME } from './gate-validation.ts';

type BranchRulesetRule = {
    type: string;
    parameters?: {
        required_status_checks?: Array<{ context: string }>;
    };
};

/**
 * A live read of the rule GitHub itself merges against, as opposed to `readGateRequiredCheckNames`,
 * which derives a name from the pinned workflow for the required-CI path's own, unrelated purpose.
 * This one exists only to name what a `BLOCKED` head is waiting on, and the caller's own "found
 * nothing" outcome — every required check already succeeded, so the block is something else — is
 * only true when the ruleset itself explicitly says so. A missing or malformed
 * `required_status_checks` rule has not said that; it is a failed read, and must land in the caller's
 * could-not-be-listed branch rather than being mistaken for an explicit, empty requirement.
 *
 * `rules/branches/main` aggregates every ruleset that applies to the branch, not one: more than one
 * can carry its own `required_status_checks` rule, and the merge is blocked on the union of what any
 * of them require. Keeping only the first, as `find` would, silently drops a second rule's contexts —
 * and dropping only the rules that failed to parse, keeping the rest, has the same failure shape:
 * the union comes back short of one rule's contexts and reads as complete. The union is trustworthy
 * only when every matching rule parsed, so one unparsed rule fails the whole read.
 */
export function readRequiredStatusCheckContexts(repository: string, shell: ShellRunner): string[] {
    const rules = parseJson<BranchRulesetRule[]>(
        shell.capture('gh', ['api', `repos/${repository}/rules/branches/main`]),
        `branch ruleset for ${repository}`
    );
    const requiredStatusCheckRules = rules.filter((rule) => rule.type === 'required_status_checks');
    if (requiredStatusCheckRules.length === 0) {
        fail(`branch ruleset for ${repository} carries no required_status_checks rule with a parameters array`);
    }
    const requiredStatusCheckArrays = requiredStatusCheckRules
        .map((rule) => rule.parameters?.required_status_checks)
        .filter((contexts): contexts is Array<{ context: string }> => contexts !== undefined);
    if (requiredStatusCheckArrays.length !== requiredStatusCheckRules.length) {
        fail(`branch ruleset for ${repository} carries a required_status_checks rule with no parameters array`);
    }
    return [...new Set(requiredStatusCheckArrays.flat().map((check) => check.context))];
}

export function readGateProvenance(
    repository: string,
    number: number,
    head: string,
    shell: Pick<ShellRunner, 'capture'>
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
    shell: Pick<ShellRunner, 'capture'>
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
                return { id: job.id, name: job.name, conclusion: job.conclusion };
            }
        );
        return { attempt, conclusion: summary.conclusion, jobs };
    });
}
