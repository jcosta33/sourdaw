import { isRecord } from '../deliverGithubRest.ts';
import { fail, TRUSTED_GATE_WORKFLOW_ENV } from '../prContract.ts';

import {
    EXPRESSION_OPENER,
    type MatrixCombination,
    matrixCombinations,
    substituteMatrixValues,
} from './gate-matrix.ts';

export const HEALTH_GATES_WORKFLOW_PATH = '.github/workflows/health-gates.yml';
const GATE_JOB_ID = 'gate';

/** One job as the workflow declares it. Every value is unresolved, because resolving one is a rule. */
type WorkflowJob = { name?: unknown; needs?: unknown; uses?: unknown; strategy?: unknown };
type WorkflowJobs = Record<string, WorkflowJob>;

/**
 * A workflow a gated job calls, carried by the launcher read at the pinned commit. GitHub reports
 * its jobs as one check per inner job named `<caller job name> / <inner job name>`, which is what
 * makes the validation lane's legs derivable at all.
 */
type CalledWorkflow = { name?: unknown; jobs: WorkflowJobs } | { unreadable: string };
type CalledWorkflows = Record<string, CalledWorkflow>;

function failUnreadableWorkflow(reason: string): never {
    return fail(`cannot read ${HEALTH_GATES_WORKFLOW_PATH} to determine which checks gate the merge: ${reason}`);
}

/**
 * The launcher parses the workflow with a real YAML parser and hands the result over as JSON; this
 * side decides what that result means. Splitting it that way is what lets every shape a line-oriented
 * reader used to trip over — a continued scalar, a quoted or spaced key, a tab before a comment, a
 * block scalar, an anchor, an alias, a tag, a field at any indent — resolve to exactly the name
 * GitHub reports, while every rule that can refuse an irreversible merge stays here, in the closure
 * pinned to `origin/main`.
 *
 * The snapshot holds nothing but `scripts/`, so `JSON.parse` is the only parser reachable here.
 */
export function gateRequiredCheckNames(serialized: string): ReadonlySet<string> {
    const { jobs, called } = workflowSummary(serialized);
    const gate = jobs[GATE_JOB_ID];
    if (gate === undefined) {
        fail(
            `${HEALTH_GATES_WORKFLOW_PATH} declares no ${GATE_JOB_ID} job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const names = new Set<string>();
    const jobByReportedName = new Map<string, string>();
    for (const jobId of gateNeeds(gate.needs)) {
        for (const name of requiredCheckNames(jobId, jobs, called)) {
            refuseCollidingCheckName(jobByReportedName, name, jobId);
            jobByReportedName.set(name, jobId);
            names.add(name);
        }
    }
    return names;
}

/**
 * GitHub reports one check per name on a head, so two gated jobs rendering one name leave the two
 * verdicts indistinguishable in the rollup: the name carries whichever attempt landed last, and one
 * job's success answers for the other job's cancellation. The `Set` this read returns would
 * silently keep a single entry, so the read refuses instead — naming both jobs, or the one job
 * twice when a reusable call renders two of its inner jobs under one name.
 */
function refuseCollidingCheckName(jobByReportedName: ReadonlyMap<string, string>, name: string, jobId: string): void {
    const firstJobId = jobByReportedName.get(name);
    if (firstJobId === undefined) {
        return;
    }
    if (firstJobId === jobId) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} reports the check name ${name} more than once, ` +
                `which GitHub reports as one check name this gate cannot tell apart`
        );
    }
    fail(
        `the ${firstJobId} and ${jobId} jobs in ${HEALTH_GATES_WORKFLOW_PATH} both report the check name ` +
            `${name}, which GitHub reports as one check name this gate cannot tell apart`
    );
}

/**
 * The raw template name a scope-skipped matrix run reports under, for every resolved matrix name in
 * the gating set — the alias `skippedAfter` consults to prove a skip's recency and
 * `absentRequiredCheckName` consults to read a skipped matrix run as the report for its shards;
 * never a required name itself.
 */
export function gateRequiredSkipAliases(serialized: string): ReadonlyMap<string, string> {
    const { jobs, called } = workflowSummary(serialized);
    const gate = jobs[GATE_JOB_ID];
    if (gate === undefined) {
        fail(
            `${HEALTH_GATES_WORKFLOW_PATH} declares no ${GATE_JOB_ID} job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const skipAliases = new Map<string, string>();
    for (const jobId of gateNeeds(gate.needs)) {
        requiredCheckNames(jobId, jobs, called, skipAliases);
    }
    return skipAliases;
}

function workflowSummary(serialized: string): { jobs: WorkflowJobs; called: CalledWorkflows } {
    let summary: unknown;
    try {
        summary = JSON.parse(serialized);
    } catch (error) {
        failUnreadableWorkflow(
            `${TRUSTED_GATE_WORKFLOW_ENV} is not JSON: ${error instanceof Error ? error.message : ''}`
        );
    }
    if (!isRecord(summary)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} is not a workflow summary`);
    }
    if (typeof summary.unreadable === 'string') {
        failUnreadableWorkflow(summary.unreadable);
    }
    if (!isRecord(summary.jobs)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} carries no jobs mapping`);
    }
    return { jobs: declaredJobs(summary.jobs, ''), called: calledWorkflows(summary.called) };
}

function declaredJobs(jobs: Record<string, unknown>, ownerSuffix: string): WorkflowJobs {
    // Every job id here is workflow-controlled text, so a plain object literal would let one resolve
    // against `Object.prototype`: `__proto__` moves the prototype rather than becoming an own key,
    // and `toString` or `constructor` answers a lookup no job declares. A prototype-free map is the
    // only one where "the workflow declares this job" and "this key reads back" are the same claim.
    const declared: WorkflowJobs = Object.create(null) as WorkflowJobs;
    for (const [jobId, job] of Object.entries(jobs)) {
        if (!isRecord(job)) {
            failUnreadableWorkflow(`the ${jobId} job${ownerSuffix} is not a mapping`);
        }
        declared[jobId] = job;
    }
    return declared;
}

/**
 * The called workflows the launcher carried, keyed by the literal `uses` path. A summary written
 * before the lane split carries none, which reads as an empty mapping: every reusable call then
 * refuses for want of the called file rather than for a malformed summary.
 */
function calledWorkflows(carried: unknown): CalledWorkflows {
    const called: CalledWorkflows = Object.create(null) as CalledWorkflows;
    if (carried === undefined) {
        return called;
    }
    if (!isRecord(carried)) {
        failUnreadableWorkflow(`${TRUSTED_GATE_WORKFLOW_ENV} carries a called mapping that is not a mapping`);
    }
    for (const [usesPath, entry] of Object.entries(carried)) {
        if (!isRecord(entry)) {
            failUnreadableWorkflow(`the called workflow ${usesPath} is not a mapping`);
        }
        if (typeof entry.unreadable === 'string') {
            called[usesPath] = { unreadable: entry.unreadable };
            continue;
        }
        if (!isRecord(entry.jobs)) {
            failUnreadableWorkflow(`the called workflow ${usesPath} carries no jobs mapping`);
        }
        called[usesPath] = { name: entry.name, jobs: declaredJobs(entry.jobs, ` in the called workflow ${usesPath}`) };
    }
    return called;
}

/**
 * `needs` is a single job id or a list of them. A gate that needs nothing proves nothing, so it
 * refuses rather than deriving an empty gating set that tolerates every cancellation on the head.
 */
function gateNeeds(declared: unknown): string[] {
    const entries = typeof declared === 'string' ? [declared] : declared;
    if (!Array.isArray(entries) || entries.length === 0) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs no job, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const needs = entries.filter((entry): entry is string => typeof entry === 'string' && entry !== '');
    if (needs.length !== entries.length) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs an entry that is not a job id, ` +
                `so no check can be proven to gate the merge`
        );
    }
    return needs;
}

/**
 * Every name GitHub labels a job's checks with, or a refusal where this gate cannot produce them. A
 * matrix job reports one check per combination with its `name:` substituted, so it contributes one
 * name per combination, expanded exactly — include and exclude honoured — from the declared matrix.
 * A job that calls a reusable workflow resolves through the called file the launcher carried, where
 * the same expansion applies to the called file's own matrices. A name still carrying an expression
 * once the matrix values are substituted matches no check on the head, and so tolerates every real
 * cancellation: it refuses.
 *
 * `skipAliases`, when given, records for every resolved matrix name the raw template name GitHub
 * labels a scope-skipped matrix run with — see `skippedAfter` for why only a skip can carry it.
 */
function requiredCheckNames(
    jobId: string,
    jobs: WorkflowJobs,
    called: CalledWorkflows,
    skipAliases?: Map<string, string>
): string[] {
    const job = jobs[jobId];
    if (job === undefined) {
        fail(
            `the ${GATE_JOB_ID} job in ${HEALTH_GATES_WORKFLOW_PATH} needs ${jobId}, ` +
                `which no job in that workflow defines`
        );
    }
    if (job.uses !== undefined && job.uses !== null) {
        return reusableCheckNames(jobId, job, called, skipAliases);
    }
    const combinations = matrixCombinations(jobId, job.strategy, HEALTH_GATES_WORKFLOW_PATH);
    if (combinations === undefined) {
        return [
            reportedCheckName(
                jobId,
                declaredCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH),
                undefined,
                HEALTH_GATES_WORKFLOW_PATH
            ),
        ];
    }
    const declared = matrixCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH);
    const resolved = distinctCheckNames(
        jobId,
        combinations.map((combination) => reportedCheckName(jobId, declared, combination, HEALTH_GATES_WORKFLOW_PATH)),
        HEALTH_GATES_WORKFLOW_PATH
    );
    for (const name of resolved) {
        skipAliases?.set(name, declared);
    }
    return resolved;
}

/**
 * The checks of a called reusable workflow, one per inner job, named `<caller name> / <inner name>`.
 * Every arm that cannot derive those names refuses rather than deriving a set that matches nothing:
 * a call the launcher did not carry, a called file it could not read, a caller name GitHub would
 * substitute, a nested call, and a called workflow with no jobs all leave the merge with no verdict.
 */
function reusableCheckNames(
    jobId: string,
    job: WorkflowJob,
    called: CalledWorkflows,
    skipAliases?: Map<string, string>
): string[] {
    if (typeof job.uses !== 'string' || job.uses === '') {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} declares a reusable call that is not a workflow path, ` +
                `so no check can be proven to gate the merge`
        );
    }
    const target = called[job.uses];
    if (target === undefined) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} calls ${job.uses}, ` +
                `which the launcher did not carry, so no check can be proven to gate the merge`
        );
    }
    if ('unreadable' in target) {
        fail(`cannot read ${job.uses} to determine which checks gate the merge: ${target.unreadable}`);
    }
    const callerName = declaredCheckName(jobId, job.name, HEALTH_GATES_WORKFLOW_PATH);
    if (callerName.includes(EXPRESSION_OPENER)) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} names its check ${callerName}, ` +
                `which GitHub substitutes before reporting it`
        );
    }
    const innerIds = Object.keys(target.jobs);
    if (innerIds.length === 0) {
        fail(
            `the ${jobId} job in ${HEALTH_GATES_WORKFLOW_PATH} calls ${job.uses}, ` +
                `which declares no jobs, so no check can be proven to gate the merge`
        );
    }
    const names: string[] = [];
    const usesPath = job.uses;
    for (const innerId of innerIds) {
        const inner = target.jobs[innerId];
        if (inner === undefined) {
            failUnreadableWorkflow(`the ${innerId} job in the called workflow ${usesPath} read back as absent`);
        }
        if (inner.uses !== undefined && inner.uses !== null) {
            fail(
                `the ${innerId} job in ${usesPath} calls a nested reusable workflow, ` +
                    `whose check names this gate does not derive`
            );
        }
        const combinations = matrixCombinations(innerId, inner.strategy, usesPath);
        if (combinations === undefined) {
            const innerName = declaredCheckName(innerId, inner.name, usesPath);
            names.push(`${callerName} / ${reportedCheckName(innerId, innerName, undefined, usesPath)}`);
            continue;
        }
        const declared = matrixCheckName(innerId, inner.name, usesPath);
        for (const resolved of distinctCheckNames(
            innerId,
            combinations.map((combination) => reportedCheckName(innerId, declared, combination, usesPath)),
            usesPath
        )) {
            names.push(`${callerName} / ${resolved}`);
            skipAliases?.set(`${callerName} / ${resolved}`, `${callerName} / ${declared}`);
        }
    }
    return names;
}

/**
 * GitHub labels a matrix job that declares no name `<job id> (<value>, <value>)` rather than the
 * bare job id, so the fallback a job without a matrix answers with is a name no check on the head
 * carries. Rendering that parenthesised form would mean reproducing which keys GitHub puts in it and
 * in which order, so this refuses instead.
 */
function matrixCheckName(jobId: string, name: unknown, workflowPath: string): string {
    if (name === undefined || name === null || name === '') {
        fail(
            `the ${jobId} job in ${workflowPath} declares a matrix and no name, ` +
                `so GitHub labels its checks with values this gate does not render`
        );
    }
    return declaredCheckName(jobId, name, workflowPath);
}

/** The declared name with this combination substituted into it, or a refusal for any other expression. */
function reportedCheckName(
    jobId: string,
    declared: string,
    combination: MatrixCombination | undefined,
    workflowPath: string
): string {
    const reported =
        combination === undefined ? declared : substituteMatrixValues(jobId, declared, combination, workflowPath);
    if (reported.includes(EXPRESSION_OPENER)) {
        fail(
            `the ${jobId} job in ${workflowPath} names its check ${declared}, ` +
                `which GitHub substitutes per matrix job before reporting it`
        );
    }
    return reported;
}

/**
 * GitHub reports one check per matrix job, so two combinations sharing a name leave one of them
 * with no check of its own: the other's success answers for both, and its cancellation is invisible.
 * A matrix job whose name references no matrix value has this shape for every combination it runs.
 */
function distinctCheckNames(jobId: string, names: string[], workflowPath: string): string[] {
    const duplicate = names.find((name, index) => names.indexOf(name) !== index);
    if (duplicate !== undefined) {
        fail(
            `the ${jobId} job in ${workflowPath} gives more than one matrix job the check name ` +
                `${duplicate}, which GitHub reports as one check name this gate cannot tell apart`
        );
    }
    return names;
}

/**
 * A job that declares no name is labelled with its job id, which is what GitHub reports for a job
 * that runs no matrix. A matrix job is labelled from its combination instead, and never reaches the
 * fallback here.
 */
function declaredCheckName(jobId: string, name: unknown, workflowPath: string): string {
    if (name === undefined || name === null || name === '') {
        return jobId;
    }
    if (typeof name !== 'string') {
        fail(
            `the ${jobId} job in ${workflowPath} declares a name that is not text, ` +
                `which cannot be the name GitHub reports`
        );
    }
    return name;
}

/**
 * The gating set comes from the launcher, which read the workflow as a git object at the pinned
 * `origin/main` commit — the same commit this closure was snapshotted from. Nothing here reads a
 * lane's copy, a working tree, or a local `HEAD`: a lane's copy is the very thing under review, and
 * neither an uncommitted edit nor an unpulled commit is a pinned input, so either would silently
 * reshape the gate for every delivery, in both directions.
 *
 * Absent, the gate cannot say which checks decide the merge and refuses rather than merging with no
 * verdict — which is also what a `deliver` run outside the protected launcher looks like from here.
 */
export function readGateRequiredCheckNames(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
    const serialized = env[TRUSTED_GATE_WORKFLOW_ENV];
    if (serialized === undefined || serialized === '') {
        fail(
            `deliver must run through the protected primary checkout launcher, which passes ` +
                `${TRUSTED_GATE_WORKFLOW_ENV} from ${HEALTH_GATES_WORKFLOW_PATH} at the pinned origin/main commit`
        );
    }
    return gateRequiredCheckNames(serialized);
}

export function readGateRequiredSkipAliases(env: NodeJS.ProcessEnv = process.env): ReadonlyMap<string, string> {
    const serialized = env[TRUSTED_GATE_WORKFLOW_ENV];
    if (serialized === undefined || serialized === '') {
        fail(
            `deliver must run through the protected primary checkout launcher, which passes ` +
                `${TRUSTED_GATE_WORKFLOW_ENV} from ${HEALTH_GATES_WORKFLOW_PATH} at the pinned origin/main commit`
        );
    }
    return gateRequiredSkipAliases(serialized);
}
