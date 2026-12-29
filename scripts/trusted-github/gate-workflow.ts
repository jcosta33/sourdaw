/**
 * Pinned gate-workflow summarising. The parser is injected by the primary-resident launcher; this
 * module is copied into the trusted snapshot and must never import `yaml` or any other package.
 */

export const HEALTH_GATES_WORKFLOW_PATH = '.github/workflows/health-gates.yml';

/**
 * What the health-gates workflow says about one job, carried to the gate unresolved. A `name` is
 * whatever the workflow declares — absent, null, a string, or something that is not a name at all —
 * because deciding what a declaration means is the gate's rule to apply, not the launcher's.
 * `strategy` crosses for the same reason: a matrix name inside a called workflow is only derivable
 * from the matrix values the workflow declares, and substituting them is the gate's rule too.
 */
export type TrustedWorkflowJob = { name?: unknown; needs?: unknown; uses?: unknown; strategy?: unknown };

/**
 * A workflow a gated job calls, read at the same pinned commit and carried the same way: its declared
 * `name` and its jobs, unresolved. GitHub reports a called workflow's jobs as one check per inner job
 * named `<caller job name> / <inner job name>`, so the gate cannot derive the gating set without it.
 */
export type TrustedCalledWorkflow =
    { name?: unknown; jobs: Record<string, TrustedWorkflowJob> } | { unreadable: string };

export type TrustedGateWorkflow =
    | { jobs: Record<string, TrustedWorkflowJob>; called: Record<string, TrustedCalledWorkflow> }
    | { unreadable: string };

export type GateWorkflowYamlParser = (source: string) => unknown | Promise<unknown>;

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * The parse the gate cannot perform for itself. A real YAML parser is the point: a line-oriented
 * reader diverges from it on continuation, key spelling, comment separators, block scalars, anchors,
 * aliases, tags and field indentation, and each divergence silently yields a check name GitHub never
 * reports — which matches nothing, and tolerates the cancellation it was meant to catch.
 */
export async function summarizeGateWorkflow(
    source: string,
    parse: GateWorkflowYamlParser,
    readCalled?: (usesPath: string) => string
): Promise<TrustedGateWorkflow> {
    let workflow: unknown;
    try {
        workflow = await parse(source);
    } catch (error) {
        return { unreadable: `it is not valid YAML: ${errorDetail(error)}` };
    }
    const jobs = isRecord(workflow) ? workflow.jobs : undefined;
    if (!isRecord(jobs)) {
        return { unreadable: 'it declares no jobs mapping' };
    }
    const summary = summarizeJobs(jobs);
    const called: Record<string, TrustedCalledWorkflow> = Object.create(null) as Record<string, TrustedCalledWorkflow>;
    if (readCalled !== undefined) {
        for (const job of Object.values(summary)) {
            // Only a local call can be read at the pinned commit. Anything else stays uncarried, and
            // deriving what that means stays the gate's rule exactly as an unreadable file does.
            if (typeof job.uses !== 'string' || !job.uses.startsWith('./') || job.uses in called) {
                continue;
            }
            called[job.uses] = await summarizeCalledWorkflow(job.uses, readCalled, parse);
        }
    }
    return { jobs: summary, called };
}

/**
 * A called workflow crosses with the same fidelity as the caller: nothing resolved, nothing
 * filtered. A file that cannot be read or parsed crosses as the reason, so the refusal is worded
 * and owned by the gate rather than thrown here.
 */
async function summarizeCalledWorkflow(
    usesPath: string,
    readCalled: (usesPath: string) => string,
    parse: GateWorkflowYamlParser
): Promise<TrustedCalledWorkflow> {
    let source: string;
    try {
        source = readCalled(usesPath);
    } catch (error) {
        return { unreadable: `it cannot be read at the pinned commit: ${errorDetail(error)}` };
    }
    let workflow: unknown;
    try {
        workflow = await parse(source);
    } catch (error) {
        return { unreadable: `it is not valid YAML: ${errorDetail(error)}` };
    }
    if (!isRecord(workflow) || !isRecord(workflow.jobs)) {
        return { unreadable: 'it declares no jobs mapping' };
    }
    return { name: carriedName(workflow.name), jobs: summarizeJobs(workflow.jobs) };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function summarizeJobs(jobs: Record<string, unknown>): Record<string, TrustedWorkflowJob> {
    // A job id is workflow-controlled text, and GitHub accepts `__proto__` as one. Assigning that
    // key on an object literal moves the prototype instead of creating an own property, and
    // `JSON.stringify` then drops the job from the summary entirely — so the gate never sees a job
    // the workflow declares. A prototype-free map has no such key to hit.
    const summary: Record<string, TrustedWorkflowJob> = Object.create(null) as Record<string, TrustedWorkflowJob>;
    for (const [jobId, job] of Object.entries(jobs)) {
        if (isRecord(job)) {
            summary[jobId] = {
                name: carriedName(job.name),
                needs: job.needs,
                uses: job.uses,
                strategy: job.strategy,
            };
        } else {
            summary[jobId] = {};
        }
    }
    return summary;
}

/** What a name that is not text crosses as, chosen so no `JSON.stringify` can turn it back into text. */
const NON_TEXT_NAME = { notText: true };

/**
 * The summary crosses to the gate as JSON, which carries less than YAML produces: `Infinity` and
 * `NaN` — what `.inf` and `.nan` parse to — are written as `null`, and a timestamp is written as a
 * quoted string. Either way the gate stops seeing a name that is not text: `null` reads as "declares
 * no name" and answers with the job id, and a quoted timestamp reads as a name GitHub never reports.
 * Both erase the refusal such a declaration is owed, so anything but a string crosses as a value
 * that is not text on either side of the boundary. Deciding what that means stays the gate's rule.
 */
function carriedName(name: unknown): unknown {
    if (name === undefined || name === null || typeof name === 'string') {
        return name;
    }
    return NON_TEXT_NAME;
}
