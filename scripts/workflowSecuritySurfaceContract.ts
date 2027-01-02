/**
 * The credential and authority surface of every registered workflow, shared by
 * both health-gate harnesses: which jobs may hold a job-level token grant,
 * which may read which secrets, which may name a deployment environment, which
 * checkouts must not persist the job token, which action refs are immutable,
 * and the one job that may be named `Gate`. Each property is its own pin, so a deliberate edit to one changes one
 * pin and a review reads that pin's diff.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { HEALTH_GATE_WORKFLOW_FILES } from './healthGateWorkflowContract.ts';
import { workflowJobCheckName } from './pullRequestGateWorkflowContract.ts';

type JobPins<Value> = Readonly<Record<string, Readonly<Record<string, Value>>>>;

const CODEQL_PERMISSIONS = { contents: 'read', 'security-events': 'write', actions: 'read' } as const;

// A job-level `permissions` block reshapes one leg's token away from the
// workflow-level pin: `contents: write` on a validation leg would hand every
// pull request a token that can push. Every job in every registered file
// inherits the workflow-level grant except these, each pinned exactly: the
// nightly CodeQL SARIF upload and the nightly failure reporter.
export const JOB_PERMISSION_PINS: JobPins<Readonly<Record<string, string>>> = {
    'nightly.yml': {
        codeql: CODEQL_PERMISSIONS,
        'nightly-report': { actions: 'read', contents: 'read', issues: 'write' },
    },
    'nightly-evidence-report.yml': {
        validate: { actions: 'read', contents: 'read', 'security-events': 'read' },
        publish: { contents: 'read', issues: 'write' },
    },
};

// The only jobs that may read a secret or the job token, each pinned to the
// exact names it reads.
// A secret anywhere else — workflow, job, or step `env`, an action input, a
// condition, or `secrets: inherit` into a reusable workflow — hands a credential
// to code that never needed one, and on a pull-request trigger to the head's code.
export const SECRET_REFERENCE_PINS: JobPins<readonly string[]> = {
    'nightly-evidence-report.yml': { validate: ['GITHUB_TOKEN'], publish: ['GITHUB_TOKEN'] },
    'nightly.yml': {
        'deploy-web': ['GITHUB_TOKEN', 'VERCEL_ORG_ID', 'VERCEL_PROJECT_ID', 'VERCEL_TOKEN'],
        'nightly-report': ['GITHUB_TOKEN'],
    },
};

// A deployment environment unlocks that environment's own secrets and
// protection rules, so only the production deploy may name one.
export const JOB_ENVIRONMENT_PINS: JobPins<string> = {
    'nightly.yml': { 'deploy-web': 'Production' },
};

// Checkouts that must not leave the job token in the cloned repository's git
// config, where every later step — including the head's own scripts — can read
// it. Dropping the key restores the action's default, which persists it.
export const CREDENTIALLESS_CHECKOUTS: JobPins<readonly string[]> = {
    'nightly-evidence-report.yml': {
        validate: ['Checkout trusted default-branch reporter'],
        publish: ['Checkout trusted default-branch repository context'],
    },
    'health-gates.yml': {
        preflight: ['Checkout'],
        scope: ['Checkout'],
    },
    'guest-kernel-cache.yml': { seed: ['Checkout'] },
    'ledger-measurement.yml': { measure: ['Checkout the measured main'] },
    'soak.yml': { soak: ['Checkout'] },
    'nightly.yml': {
        unit: ['Checkout'],
        'unit-coverage': ['Checkout'],
        'unit-failure-summary': ['Checkout'],
        'native-linux': ['Checkout'],
        'native-windows-crate': ['Checkout'],
        'guard-storage-macos': ['Checkout'],
        secrets: ['Checkout trusted scanner', 'Checkout scan target'],
        'deploy-web': ['Checkout the validated revision'],
        'nightly-report': ['Checkout'],
    },
    'validation.yml': {
        'affected-unit-plan': ['Checkout', 'Retry stalled checkout'],
        'affected-unit': ['Checkout', 'Retry stalled checkout'],
        boundaries: ['Checkout', 'Retry stalled checkout'],
        'native-linux': ['Checkout', 'Retry stalled checkout'],
        'pr-secrets': [
            'Checkout trusted scanner',
            'Retry stalled trusted scanner checkout',
            'Checkout scan target',
            'Retry stalled scan target checkout',
        ],
    },
};

// `Gate` is the one required context, and GitHub satisfies it with the newest
// check run of that name, so exactly one job may carry it. A job whose `name`
// is absent or empty has its check run named after its id.
export const REQUIRED_CHECK_NAME = 'Gate';
export const REQUIRED_CHECK_OWNER = { workflow: 'health-gates.yml', job: 'gate' } as const;

// GitHub evaluates expressions in a job's `name`, so `${{ 'Ga' }}te` mints a
// check named Gate that no literal comparison sees. These are the only job
// names that may carry an expression, each pinned exactly; every one opens with
// a literal prefix, so no matrix value or output can evaluate it to Gate.
export const JOB_NAME_EXPRESSION_PINS: JobPins<string> = {
    'nightly.yml': {
        unit: 'Unit suite ${{ matrix.shard }}/8',
        e2e: 'End-to-end ${{ matrix.shard }}/12',
    },
    'validation.yml': {
        'affected-unit': 'Affected unit tests ${{ matrix.shard }}/${{ needs.affected-unit-plan.outputs.shardCount }}',
    },
};

type WorkflowRecord = Readonly<Record<string, unknown>>;

function workflowRecord(value: unknown, label: string): WorkflowRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return Object.fromEntries(Object.entries(value));
}

function sameJson(actual: unknown, expected: unknown): boolean {
    return JSON.stringify(actual) === JSON.stringify(expected);
}

function findWrappedExpressionEnd(value: string, bodyStart: number): number {
    let index = bodyStart;
    let inSingleQuote = false;

    while (index < value.length) {
        const char = value[index];
        if (inSingleQuote) {
            if (char === "'" && value[index + 1] === "'") {
                index += 2;
                continue;
            }
            if (char === "'") {
                inSingleQuote = false;
            }
            index += 1;
            continue;
        }
        if (char === "'") {
            inSingleQuote = true;
            index += 1;
            continue;
        }
        if (char === '}' && value[index + 1] === '}') {
            return index;
        }
        index += 1;
    }

    return -1;
}

function extractWrappedExpressions(value: string): string[] {
    const expressions: string[] = [];
    let cursor = 0;

    while (cursor < value.length) {
        const open = value.indexOf('${{', cursor);
        if (open === -1) {
            break;
        }

        const bodyStart = open + 3;
        const end = findWrappedExpressionEnd(value, bodyStart);
        if (end === -1) {
            expressions.push(value.slice(bodyStart));
            break;
        }

        expressions.push(value.slice(bodyStart, end));
        cursor = end + 2;
    }

    return expressions;
}

// Every expression a value carries: each `${{ … }}` in a string, and a whole
// `if` condition, which GitHub evaluates as an expression without the wrapper.
function expressionsIn(value: unknown, key = ''): string[] {
    if (typeof value === 'string') {
        const wrapped = extractWrappedExpressions(value);
        return key === 'if' ? [value, ...wrapped] : wrapped;
    }
    if (Array.isArray(value)) {
        return value.flatMap((entry) => expressionsIn(entry));
    }
    if (value !== null && typeof value === 'object') {
        return Object.entries(value).flatMap(([entryKey, entry]) => expressionsIn(entry, entryKey));
    }
    return [];
}

// The `github` context carries the job token, so any reference to it other
// than a named field is a whole-context read. `github.token` is that token,
// which `secrets.GITHUB_TOKEN` also names.
function githubContextRead(field: string | undefined): string | undefined {
    if (field === undefined) {
        return '*';
    }
    return field.toLowerCase() === 'token' ? 'GITHUB_TOKEN' : undefined;
}

// The secret names a value reads, matched case-insensitively as GitHub matches
// contexts. Reading either context whole (`toJSON(secrets)`, `secrets[name]`,
// `${{ github }}`, `github.*`, `format('{0}', github)`) is reported as `*`,
// which no pin admits.
function secretNamesIn(value: unknown): string[] {
    const names = expressionsIn(value).flatMap((expression) => [
        ...Array.from(
            expression.matchAll(/\bsecrets\b(\s*\.\s*([A-Za-z_][A-Za-z0-9_]*))?/gi),
            (match) => match[2]?.toUpperCase() ?? '*'
        ),
        ...Array.from(expression.matchAll(/(?<![\w.-])github\b(?:\s*\.\s*([A-Za-z_][A-Za-z0-9_-]*))?/gi), (match) =>
            githubContextRead(match[1])
        ).filter((name) => name !== undefined),
    ]);
    return [...new Set(names)].sort();
}

function jobsOf(file: string, workflow: unknown): Array<readonly [string, WorkflowRecord]> {
    const jobs = workflowRecord(workflowRecord(workflow, file).jobs, `${file} jobs`);
    return Object.entries(jobs).map(([jobId, job]) => [jobId, workflowRecord(job, `${file} job ${jobId}`)] as const);
}

function registeredWorkflows(workflows: Readonly<Record<string, unknown>>): Array<readonly [string, unknown]> {
    return HEALTH_GATE_WORKFLOW_FILES.map((file) => {
        if (workflows[file] === undefined) {
            throw new Error(`${file} is missing from the workflows under assertion`);
        }
        return [file, workflows[file]] as const;
    });
}

export function assertJobLevelPermissions(workflows: Readonly<Record<string, unknown>>): void {
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        for (const [jobId, job] of jobsOf(file, workflow)) {
            const pinned = JOB_PERMISSION_PINS[file]?.[jobId];
            if (pinned === undefined && job.permissions !== undefined) {
                throw new Error(`${file} job ${jobId} must inherit the workflow-level permissions`);
            }
            if (pinned !== undefined && !sameJson(job.permissions, pinned)) {
                throw new Error(`${file} job ${jobId} must keep exactly its pinned permissions`);
            }
        }
    }
}

export function assertSecretReferences(workflows: Readonly<Record<string, unknown>>): void {
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        const outsideJobs = Object.entries(workflowRecord(workflow, file)).filter(([key]) => key !== 'jobs');
        if (secretNamesIn(outsideJobs).length > 0) {
            throw new Error(`${file} must not read a secret outside a pinned job`);
        }
        for (const [jobId, job] of jobsOf(file, workflow)) {
            if (job.secrets !== undefined) {
                throw new Error(`${file} job ${jobId} must not pass secrets to a reusable workflow`);
            }
            const expected = SECRET_REFERENCE_PINS[file]?.[jobId] ?? [];
            if (!sameJson(secretNamesIn(job), [...expected].sort())) {
                throw new Error(
                    `${file} job ${jobId} must read exactly its pinned secrets: ${expected.join(', ') || 'none'}`
                );
            }
        }
    }
}

// A job names its environment as a string or as a mapping with a `name`.
function environmentName(environment: unknown): unknown {
    if (environment !== null && typeof environment === 'object' && !Array.isArray(environment)) {
        return workflowRecord(environment, 'environment').name;
    }
    return environment;
}

export function assertJobEnvironments(workflows: Readonly<Record<string, unknown>>): void {
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        for (const [jobId, job] of jobsOf(file, workflow)) {
            const expected = JOB_ENVIRONMENT_PINS[file]?.[jobId];
            if (environmentName(job.environment) === expected) {
                continue;
            }
            if (expected === undefined) {
                throw new Error(`${file} job ${jobId} must not name a deployment environment`);
            }
            throw new Error(`${file} job ${jobId} must keep its pinned ${expected} environment`);
        }
    }
}

function stepsOf(file: string, jobId: string, job: WorkflowRecord | undefined): WorkflowRecord[] {
    if (!Array.isArray(job?.steps)) {
        return [];
    }
    return job.steps.map((entry: unknown) => workflowRecord(entry, `${file} job ${jobId} step`));
}

function isCredentiallessCheckout(step: WorkflowRecord | undefined): boolean {
    if (typeof step?.uses !== 'string' || !step.uses.startsWith('actions/checkout@')) {
        return false;
    }
    return step.with !== undefined && workflowRecord(step.with, 'checkout inputs')['persist-credentials'] === false;
}

export function assertCredentiallessCheckouts(workflows: Readonly<Record<string, unknown>>): void {
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        const jobs = new Map(jobsOf(file, workflow));
        for (const [jobId, stepNames] of Object.entries(CREDENTIALLESS_CHECKOUTS[file] ?? {})) {
            const steps = stepsOf(file, jobId, jobs.get(jobId));
            for (const stepName of stepNames) {
                const matching = steps.filter((step) => step.name === stepName);
                if (matching.length === 0 || matching.some((step) => !isCredentiallessCheckout(step))) {
                    throw new Error(
                        `${file} job ${jobId} step ${stepName} must check out with persist-credentials: false`
                    );
                }
            }
            for (const step of steps) {
                if (
                    typeof step.uses === 'string' &&
                    step.uses.startsWith('actions/checkout@') &&
                    !isCredentiallessCheckout(step)
                ) {
                    const label = typeof step.name === 'string' && step.name !== '' ? step.name : step.uses;
                    throw new Error(
                        `${file} job ${jobId} step ${label} must check out with persist-credentials: false`
                    );
                }
            }
        }
    }
}

export function assertRequiredCheckNameExclusive(workflows: Readonly<Record<string, unknown>>): void {
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        for (const [jobId, job] of jobsOf(file, workflow)) {
            const pinnedExpression = JOB_NAME_EXPRESSION_PINS[file]?.[jobId];
            if (typeof job.name === 'string' && job.name.includes('${{') && job.name !== pinnedExpression) {
                throw new Error(`${file} job ${jobId} must not compute its check name from an expression`);
            }
            const owner = file === REQUIRED_CHECK_OWNER.workflow && jobId === REQUIRED_CHECK_OWNER.job;
            if (!owner && workflowJobCheckName(jobId, job) === REQUIRED_CHECK_NAME) {
                throw new Error(
                    `${file} job ${jobId} must not be named ${REQUIRED_CHECK_NAME}; only the ${REQUIRED_CHECK_OWNER.workflow} ${REQUIRED_CHECK_OWNER.job} job may mint that check`
                );
            }
        }
    }
}

// A `uses` ref runs whatever it names at run time, and a tag or branch can move
// under the workflow to code nobody reviewed. Only a full commit SHA, or a path
// inside this repository, pins what runs.
const PINNED_ACTION_REF = /^[^\s@]+@[0-9a-f]{40}$/;

const DEFAULT_REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

type WorkflowSecuritySurfaceOptions = {
    repoRoot?: string;
};

function isInsideCanonicalRoot(candidate: string, canonicalRepoRoot: string): boolean {
    return candidate === canonicalRepoRoot || candidate.startsWith(`${canonicalRepoRoot}${sep}`);
}

// A local action must stay inside this repository without parent traversal
// segments, and every committed symlink segment must resolve inside the root.
export function isRepositoryLocalRef(ref: string, canonicalRepoRoot = realpathSync(DEFAULT_REPO_ROOT)): boolean {
    if (ref.includes('\\') || ref.includes('\0') || !ref.startsWith('./')) {
        return false;
    }

    const segments = ref.split('/');
    if (segments.includes('..')) {
        return false;
    }

    let currentPath = canonicalRepoRoot;
    for (const segment of segments) {
        if (segment === '' || segment === '.') {
            continue;
        }

        currentPath = join(currentPath, segment);
        let stats: ReturnType<typeof lstatSync>;
        try {
            stats = lstatSync(currentPath);
        } catch (error) {
            if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
                return true;
            }
            return false;
        }

        if (stats.isSymbolicLink()) {
            let resolved: string;
            try {
                resolved = realpathSync(currentPath);
            } catch {
                return false;
            }
            if (!isInsideCanonicalRoot(resolved, canonicalRepoRoot)) {
                return false;
            }
            currentPath = resolved;
        }
    }

    return true;
}

function isPinnedActionRef(ref: unknown, canonicalRepoRoot: string): boolean {
    return typeof ref === 'string' && (isRepositoryLocalRef(ref, canonicalRepoRoot) || PINNED_ACTION_REF.test(ref));
}

export function assertPinnedActions(
    workflows: Readonly<Record<string, unknown>>,
    options?: WorkflowSecuritySurfaceOptions
): void {
    const canonicalRepoRoot = realpathSync(options?.repoRoot ?? DEFAULT_REPO_ROOT);
    for (const [file, workflow] of registeredWorkflows(workflows)) {
        for (const [jobId, job] of jobsOf(file, workflow)) {
            const refs = [job.uses, ...stepsOf(file, jobId, job).map((step) => step.uses)];
            for (const ref of refs.filter((candidate) => candidate !== undefined)) {
                if (!isPinnedActionRef(ref, canonicalRepoRoot)) {
                    throw new Error(
                        `${file} job ${jobId} must pin ${JSON.stringify(ref)} to a full commit SHA or a ./ path inside the repository`
                    );
                }
            }
        }
    }
}

// The credential and authority surface of every registered workflow, named
// property by property so a deliberate edit to one changes one pin.
export function assertWorkflowSecuritySurface(
    workflows: Readonly<Record<string, unknown>>,
    options?: WorkflowSecuritySurfaceOptions
): void {
    assertJobLevelPermissions(workflows);
    assertSecretReferences(workflows);
    assertJobEnvironments(workflows);
    assertCredentiallessCheckouts(workflows);
    assertPinnedActions(workflows, options);
    assertRequiredCheckNameExclusive(workflows);
}
