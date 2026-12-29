import { GITHUB_ACTIONS_APP_NODE_ID } from '../deliverGithubRest.ts';
import { assertConventionalSubject, fail, PR_STATE } from '../prContract.ts';

import {
    type CheckEvidencePort,
    type DeliveryPort,
    type GateProvenanceFacts,
    type HeadCheckRun,
    type PullRequestSnapshot,
} from './contracts.ts';
import { HEALTH_GATES_WORKFLOW_PATH } from './gate-required-checks.ts';

export const REQUIRED_CHECK_NAME = 'Gate';
export const SETTLED_CHECK_STATUS = 'COMPLETED';
export const SUPERSEDED_CONCLUSION = 'CANCELLED';
export const PASSING_CONCLUSION = 'SUCCESS';
const SKIPPED_CONCLUSION = 'SKIPPED';
const FAILED_CONCLUSION = 'FAILURE';
/**
 * `SKIPPED` is a designed outcome: the workflow's path filters skip whole legs, and `Gate` is built
 * to pass on a skipped dependency. Nothing in it is designed to conclude `NEUTRAL`, which reports a
 * check that ran and reached no verdict — the same undecided state a cancellation with no success
 * beside it is refused for. An irreversible merge does not step over it.
 */
const NON_BLOCKING_CONCLUSIONS = new Set([PASSING_CONCLUSION, SKIPPED_CONCLUSION]);
/**
 * A conclusion that says nothing about this commit. A cancelled attempt was killed before it decided
 * and a skipped one never executed, so neither is a later word on the name it reports under. Not
 * blocking and having decided are different properties, and `SKIPPED` is the conclusion that is
 * non-blocking without being a verdict — which is exactly why the two sets are written apart.
 */
const NON_VERDICT_CONCLUSIONS = new Set([SUPERSEDED_CONCLUSION, SKIPPED_CONCLUSION]);
const CHECKS_PENDING_MERGE_STATE = 'UNSTABLE';
/**
 * The one merge state GitHub's own ruleset enforcement refuses to merge under, whatever CI admission
 * mode this delivery is running in. Every other `mergeStateStatus` value is a report, not a refusal:
 * advisory admission tolerates it and lets the merge attempt stand or fail on its own. `BLOCKED`
 * alone means the merge endpoint would answer 405 no matter what this script does next, so admitting
 * it here would only spend a receipt comment and a merge attempt on a result already decided.
 */
const BLOCKED_MERGE_STATE = 'BLOCKED';
const STRUCTURAL_MERGEABILITY_REFRESH_LIMIT = 1;

export type CiAdmissionMode = 'advisory' | 'required';

export const ACTIVE_CI_ADMISSION_MODE: CiAdmissionMode = 'advisory';

export function validatePullRequest(
    pullRequest: PullRequestSnapshot,
    checks: CheckEvidencePort,
    ciAdmissionMode: CiAdmissionMode
): void {
    if (pullRequest.state !== PR_STATE.OPEN) {
        fail(`PR #${pullRequest.number} is ${pullRequest.state.toLowerCase()}`);
    }
    if (pullRequest.isDraft) {
        fail(`PR #${pullRequest.number} is still a draft`);
    }
    assertConventionalSubject(pullRequest.title, `PR #${pullRequest.number} title`);
    validateCiAdmission(pullRequest, checks, ciAdmissionMode);
    if (pullRequest.reviewDecision === 'CHANGES_REQUESTED') {
        fail(`PR #${pullRequest.number} has requested changes`);
    }
}

function validateCiAdmission(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort, mode: CiAdmissionMode): void {
    if (mode === 'advisory') {
        validateAdvisoryMergeGate(pullRequest, checks);
    } else {
        validateRequiredCiAdmission(pullRequest, checks);
    }
    validateGateProvenance(pullRequest, checks.gateProvenance(pullRequest.number, pullRequest.headRefOid));
}

/**
 * The health-gates.yml `scope` job, which a draft run skips by design. A draft run's `Gate` fails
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
 * Positively identifies the `Gate` deliver relies on: no commit status may claim the name, every
 * `Gate` check run must be a GitHub Actions job in a health-gates.yml `pull_request` run for this
 * exact head, and the newest of them must be the succeeded `Gate` job of the newest run's latest
 * attempt. Check-run ids are allocated in increasing order, so the highest id is the newest run.
 *
 * A real `Gate` failure on the head is never retired by a later success: a rerun to green is the
 * flake the repository rules forbid laundering, and the remedy is a new push. A draft run's failure
 * and a superseded run's cancellation are not verdicts and stay tolerated.
 */
function validateGateProvenance(pullRequest: PullRequestSnapshot, facts: GateProvenanceFacts): void {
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

/**
 * Advisory admission otherwise ignores `mergeStateStatus` entirely, but `BLOCKED` is GitHub's own
 * ruleset refusing the merge before this script ever calls it: attempting it anyway spends a receipt
 * comment and a merge call on a 405 the ruleset already decided, and both of those calls mark the
 * remote mutation boundary, which is what strands the per-PR lock. Refusing here, before either call,
 * lets the lock release normally. The named checks are read best-effort, purely to make the refusal
 * legible, and the three outcomes say different things: a failed read cannot name anything; an
 * unsatisfied set names what is still pending or failing; an empty set means every required check
 * the ruleset names is satisfied on its newest attempt, so the block is something else the ruleset
 * also enforces — an unresolved review thread, the review decision, or another rule entirely — and
 * saying "could not be listed" there would be false, not just uninformative.
 */
function validateAdvisoryMergeGate(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    if (pullRequest.mergeStateStatus !== BLOCKED_MERGE_STATE) {
        return;
    }
    const requiredContexts = unsatisfiedAdvisoryRequiredContexts(pullRequest, checks);
    if (requiredContexts.status === 'unavailable') {
        fail(`PR #${pullRequest.number} merge state is BLOCKED and the required checks could not be listed`);
    }
    const unsatisfied = requiredContexts.contexts;
    if (unsatisfied.length === 0) {
        fail(
            `PR #${pullRequest.number} merge state is BLOCKED although every required check succeeded; ` +
                `the block is an unresolved review thread, the review decision, or another ruleset rule`
        );
    }
    fail(`PR #${pullRequest.number} merge state is BLOCKED on required check(s): ${unsatisfied.join(', ')}`);
}

/**
 * The names GitHub's live ruleset requires, filtered to the ones the head's own check runs do not
 * yet show as satisfied. Both the ruleset read and the check-run read are network calls that can
 * fail independently of the `BLOCKED` verdict itself, and either failure reports `unavailable`
 * rather than losing the refusal to an unrelated exception.
 */
type AdvisoryRequiredContexts = { status: 'listed'; contexts: string[] } | { status: 'unavailable' };

function unsatisfiedAdvisoryRequiredContexts(
    pullRequest: Pick<PullRequestSnapshot, 'number' | 'headRefOid'>,
    checks: CheckEvidencePort
): AdvisoryRequiredContexts {
    try {
        const requiredContexts = checks.requiredStatusCheckContexts();
        const checkRuns = checks.headCheckRuns(pullRequest.number, pullRequest.headRefOid);
        return {
            status: 'listed',
            contexts: requiredContexts.filter((context) => !isSatisfiedRequiredContext(context, checkRuns)),
        };
    } catch {
        return { status: 'unavailable' };
    }
}

/**
 * GitHub evaluates the newest run of a required name, so any satisfying attempt under the name
 * cannot satisfy the context: an older one must not cover a newer red one. The context is satisfied
 * only when some settled success or skip provably started after every other attempt of the name — a
 * newer failure then leaves it unsatisfied, an attempt still in flight leaves it pending, and an
 * attempt GitHub reports no start for supersedes nothing, the same conservatism as `startedAfter`.
 * A `skipped` conclusion satisfies a required check by GitHub's own rule; this repository's
 * topology no longer mints a skipped `Gate`, so the skip arm is latent but faithful.
 */
function isSatisfiedRequiredContext(context: string, checkRuns: HeadCheckRun[]): boolean {
    const attempts = checkRuns.filter((run) => run.name === context);
    const satisfying = attempts.filter(
        (run) =>
            run.status === SETTLED_CHECK_STATUS &&
            (run.conclusion === PASSING_CONCLUSION || run.conclusion === SKIPPED_CONCLUSION)
    );
    if (satisfying.length === 0) {
        return false;
    }
    return attempts.every(
        (attempt) => satisfying.includes(attempt) || satisfying.some((satisfied) => startedAfter(satisfied, attempt))
    );
}

/**
 * Push and approved-review runs still report on the same pull-request head, and GitHub can keep the
 * aggregate `UNSTABLE` when cancelled check runs remain on that head beside later successes on the
 * same commit. Tolerating that state means proving the head green here instead of trusting the
 * aggregate: no check name's newest attempt failed, nothing is still running, the one required check
 * succeeded, every cancelled name also succeeded, and every name the gate needs reported at least
 * once. Every other status still refuses, because it reports something other than checks.
 */
function validateRequiredCiAdmission(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    if (pullRequest.mergeStateStatus === 'CLEAN') {
        return;
    }
    if (pullRequest.mergeStateStatus !== CHECKS_PENDING_MERGE_STATE) {
        fail(`PR #${pullRequest.number} merge state is ${pullRequest.mergeStateStatus}`);
    }
    validateSupersededChecks(pullRequest, checks);
}

export function validateStructuralMergeability(pullRequest: PullRequestSnapshot): void {
    if (pullRequest.mergeable === 'MERGEABLE') {
        return;
    }
    if (pullRequest.mergeable === 'CONFLICTING') {
        fail(`PR #${pullRequest.number} has conflicting changes`);
    }
    if (pullRequest.mergeable === 'UNKNOWN') {
        fail(
            `PR #${pullRequest.number} structural mergeability remained UNKNOWN after ` +
                `${STRUCTURAL_MERGEABILITY_REFRESH_LIMIT} refresh`
        );
    }
    fail(`PR #${pullRequest.number} has invalid structural mergeability ${String(pullRequest.mergeable)}`);
}

export function refreshStructuralMergeability(
    initial: PullRequestSnapshot,
    port: Pick<DeliveryPort, 'pullRequest'>,
    observe?: (pullRequest: PullRequestSnapshot) => void
): PullRequestSnapshot {
    let pullRequest = initial;
    observe?.(pullRequest);
    if (pullRequest.state === PR_STATE.MERGED || pullRequest.state === PR_STATE.CLOSED) {
        return pullRequest;
    }
    for (
        let refreshes = 0;
        pullRequest.state === PR_STATE.OPEN &&
        pullRequest.mergeable === 'UNKNOWN' &&
        refreshes < STRUCTURAL_MERGEABILITY_REFRESH_LIMIT;
        refreshes += 1
    ) {
        const refreshed = port.pullRequest(initial.number);
        observe?.(refreshed);
        if (refreshed.state === PR_STATE.MERGED || refreshed.state === PR_STATE.CLOSED) {
            return refreshed;
        }
        validateStablePullRequest(initial, refreshed);
        pullRequest = refreshed;
    }
    return pullRequest;
}

export function resolveStructuralMergeability(
    initial: PullRequestSnapshot,
    port: Pick<DeliveryPort, 'pullRequest'>
): PullRequestSnapshot {
    const pullRequest = refreshStructuralMergeability(initial, port);
    if (pullRequest.state === PR_STATE.MERGED || pullRequest.state === PR_STATE.CLOSED) {
        return pullRequest;
    }
    validateStructuralMergeability(pullRequest);
    return pullRequest;
}

function validateSupersededChecks(pullRequest: PullRequestSnapshot, checks: CheckEvidencePort): void {
    const state = `PR #${pullRequest.number} merge state is ${pullRequest.mergeStateStatus}`;
    const checkRuns = checks.headCheckRuns(pullRequest.number, pullRequest.headRefOid);
    const failed = unretiredFailedCheckRun(checkRuns);
    if (failed !== undefined) {
        fail(`${state} and check ${failed.name} concluded ${failed.conclusion ?? 'nothing'}`);
    }
    const unsettled = checkRuns.find((check) => check.status !== SETTLED_CHECK_STATUS);
    if (unsettled !== undefined) {
        fail(`${state} and check ${unsettled.name} is still ${unsettled.status}`);
    }
    if (!checkRuns.some(isSuccessfulRequiredCheck)) {
        fail(`${state} and no ${REQUIRED_CHECK_NAME} check succeeded on ${pullRequest.headRefOid}`);
    }
    const requiredNames = checks.gateRequiredCheckNames();
    const skipAliases = checks.gateRequiredSkipAliases();
    const undecided = undecidedCancelledCheckName(checkRuns, requiredNames, skipAliases);
    if (undecided !== undefined) {
        fail(`${state} and check ${undecided} was cancelled and never succeeded on ${pullRequest.headRefOid}`);
    }
    const absent = absentRequiredCheckName(checkRuns, requiredNames, skipAliases);
    if (absent !== undefined) {
        fail(`${state} and required check ${absent} never reported on ${pullRequest.headRefOid}`);
    }
}

/**
 * A rerun of one job on the same commit reports under the same check name, so a name can carry
 * several attempts and only the newest of them is this head's verdict. Push and approved-review runs
 * produce exactly that: a job that failed on a runner-setup step under the push run is re-executed
 * green by the review run, and counting the retired attempt refuses a head every attempt of which
 * has since been decided.
 *
 * Recency is read from `startedAt`, the moment GitHub began the attempt. It is the field that orders
 * attempts by when they were launched, which is what "superseded" means: the rerun is launched after
 * the attempt it replaces, however long either takes to finish. `completedAt` orders that same pair
 * backwards whenever a slow first attempt outlives a fast rerun, and a node id encodes no promise
 * about time at all.
 */
function unretiredFailedCheckRun(checkRuns: HeadCheckRun[]): HeadCheckRun | undefined {
    return checkRuns
        .filter(isFailedCheckRun)
        .find((failed) => !checkRuns.some((candidate) => retiresAttempt(candidate, failed)));
}

/**
 * Only a later attempt that itself reached a verdict retires an earlier one. A non-verdict
 * conclusion and a still-running rerun decide nothing, so reading either as the newer word would
 * drop a real failure out of the evidence — the one direction this rule must never move.
 * health-gates.yml no longer subscribes to `pull_request_review`, and the validation workflow's
 * review run happens only on approved reviews, so a non-approved review event mints only
 * skipped check runs on the head — no green verdict, and a skip never retires a failure here;
 * a skipped later attempt from any other path would still be the same shape. Were a
 * skip allowed to retire, it would stamp a fresh non-verdict over a genuine failing execution and
 * the head would merge.
 *
 * Attempts GitHub reports no start for, and attempts that share a start, order nothing and so retire
 * nothing: absent or ambiguous recency leaves the failure standing rather than guessing it away.
 *
 * A `FAILURE` is never retired at all. It is a real verdict on this commit, and a green rerun over it
 * is the retry-to-green the repository forbids treating as clean; the remedy is a new push.
 */
function retiresAttempt(candidate: HeadCheckRun, attempt: HeadCheckRun): boolean {
    return (
        attempt.conclusion !== FAILED_CONCLUSION &&
        candidate.name === attempt.name &&
        candidate.status === SETTLED_CHECK_STATUS &&
        !NON_VERDICT_CONCLUSIONS.has(candidate.conclusion ?? '') &&
        startedAfter(candidate, attempt)
    );
}

function startedAfter(candidate: HeadCheckRun, attempt: HeadCheckRun): boolean {
    const candidateStart = Date.parse(candidate.startedAt ?? '');
    const attemptStart = Date.parse(attempt.startedAt ?? '');
    return Number.isFinite(candidateStart) && Number.isFinite(attemptStart) && candidateStart > attemptStart;
}

/**
 * A skip never retires a failure — that stays `retiresAttempt`'s rule alone, unreached from here. It
 * can only speak for a cancellation, and only as the newest attempt under that name: one that started
 * strictly after the cancellation it stands beside, per the same `startedAfter` recency test
 * `retiresAttempt` uses. A skip GitHub reports no start for, or one that started at or before the
 * cancellation, cannot prove it is the later word and so decides nothing.
 *
 * A scope-skipped matrix job is the one shape whose skip carries a different name than the
 * cancellation it retires: GitHub labels a skipped matrix job's single check run with the declared
 * name still carrying its `${{ matrix … }}` expression, not with the per-combination names running
 * shards report under (observed live on this repository's own heads). `skipAliases` maps each
 * resolved matrix name to that raw template name so the skip can still prove recency — only for
 * skips; a template name never satisfies a required check as a success.
 */
function skippedAfter(
    candidate: HeadCheckRun,
    attempt: HeadCheckRun,
    skipAliases: ReadonlyMap<string, string>
): boolean {
    const alias = skipAliases.get(attempt.name);
    return (
        (candidate.name === attempt.name || (alias !== undefined && candidate.name === alias)) &&
        candidate.status === SETTLED_CHECK_STATUS &&
        candidate.conclusion === SKIPPED_CONCLUSION &&
        startedAfter(candidate, attempt)
    );
}

/**
 * A cancelled run is the only tolerated corpse. Anything else that settled without a passing
 * conclusion — an unrecognized one included — is a real result the merge must not step over.
 */
function isFailedCheckRun(check: HeadCheckRun): boolean {
    return (
        check.status === SETTLED_CHECK_STATUS &&
        check.conclusion !== SUPERSEDED_CONCLUSION &&
        !NON_BLOCKING_CONCLUSIONS.has(check.conclusion ?? '')
    );
}

/**
 * Tolerating a cancellation rests on some later attempt under the same name having decided the
 * check on this head. `validateSupersededChecks` requires a `Gate` SUCCESS on the head before this
 * rule ever runs: `gate`'s own step fails unless every job it needs, `decide` included, reports
 * success or skipped, so a `Gate` SUCCESS proves `decide` succeeded in that run and every gating
 * leg without a scope `if` ran and already sits in `passed`. A `decide` that failed on an earlier
 * run is retired by the later `decide` success and does reach this rule together with the
 * dependency skips it produced; that is harmless, because the `Gate`-success run's scope skip is
 * newer than any cancellation of the same leg. For a leg the workflow scope-gates on `decide`'s
 * output, a fixed head's changed-file set only shrinks as the merge base advances, so a scope
 * output flips `true` to `false` and never back — which is why a later `SKIPPED` under
 * a cancelled name is the decision of record rather than an absence of one.
 *
 * A cancellation itself says nothing: it was killed before it could report the leg's own verdict.
 * Only a skip that is itself the newer attempt speaks for it, which `skippedAfter` proves the same
 * way `retiresAttempt` proves a later success. A skip with no recorded start, or one that started at
 * or before the cancellation, cannot prove it is the later word, so it decides nothing and the
 * cancelled name stays undecided.
 *
 * Only a check whose verdict gates the merge is evidence: a cancelled name outside `Gate`'s needs
 * decides nothing the merge waits on. The gating set is whatever `Gate` needs, read from the workflow
 * rather than restated here.
 */
function undecidedCancelledCheckName(
    checks: HeadCheckRun[],
    required: ReadonlySet<string>,
    skipAliases: ReadonlyMap<string, string>
): string | undefined {
    const passed = new Set(
        checks.filter((check) => check.conclusion === PASSING_CONCLUSION).map((check) => check.name)
    );
    return checks.find(
        (check) =>
            check.conclusion === SUPERSEDED_CONCLUSION &&
            required.has(check.name) &&
            !passed.has(check.name) &&
            !checks.some((candidate) => skippedAfter(candidate, check, skipAliases))
    )?.name;
}

/**
 * GitHub reports a check run for every job a run executes, and a job its scope `if` or path filter
 * excludes still reports — as a skip. A required name with no run on this head at all is therefore
 * no decision in either direction: the job never ran here (a matrix shard that was never scheduled),
 * or the name this workflow reader derived matches nothing GitHub reported. Both leave the merge
 * with no verdict for a name the gate needs, which is a coverage gap rather than a pass.
 *
 * A scope-skipped matrix job is the one report that carries a different name than the required ones:
 * GitHub labels its single check run with the raw template name, so the alias — the same map
 * `skippedAfter` consults — is what makes that run count as the report for every shard it stands
 * for. Without it, a head whose matrix leg was skipped outright would refuse on shard names that
 * were decided, not absent.
 */
function absentRequiredCheckName(
    checks: HeadCheckRun[],
    required: ReadonlySet<string>,
    skipAliases: ReadonlyMap<string, string>
): string | undefined {
    const reported = new Set(checks.map((check) => check.name));
    return [...required].find((name) => {
        const alias = skipAliases.get(name);
        return !reported.has(name) && (alias === undefined || !reported.has(alias));
    });
}

function isSuccessfulRequiredCheck(check: HeadCheckRun): boolean {
    return check.name === REQUIRED_CHECK_NAME && check.conclusion === PASSING_CONCLUSION;
}

export function validateStablePullRequest(before: PullRequestSnapshot, after: PullRequestSnapshot): void {
    const fields: Array<keyof PullRequestSnapshot> = ['headRefOid', 'headRefName', 'baseRefName', 'title', 'body'];
    for (const field of fields) {
        if (before[field] !== after[field]) {
            fail(`PR #${before.number} ${field} changed during delivery`);
        }
    }
}
