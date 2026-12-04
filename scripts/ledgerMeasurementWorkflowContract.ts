/**
 * The shape of `ledger-measurement.yml`, the measurement `pnpm deliver` admits for a lint-ledger
 * crossing. Its run executes pull-request code in main's scope, so it must stay dispatch-only on
 * main, read-only, secret-free and cache-write-free; and it must stay off the required check, so
 * no pull-request gate may wait on it or read it.
 */

import {
    LEDGER_MEASUREMENT_JOB_NAME,
    LEDGER_MEASUREMENT_RUN_NAME_PREFIX,
    LEDGER_MEASUREMENT_WORKFLOW_PATH,
} from './lintLedgerCrossing.ts';

type UnknownRecord = Record<string, unknown>;

export { LEDGER_MEASUREMENT_JOB_NAME };
/** The file `deliver` looks for runs of, so the contract and the admission cannot name different files. */
export const LEDGER_MEASUREMENT_WORKFLOW_FILE = LEDGER_MEASUREMENT_WORKFLOW_PATH.slice('.github/workflows/'.length);

const RUN_NAME = `${LEDGER_MEASUREMENT_RUN_NAME_PREFIX}\${{ inputs.head }}`;
const CONCURRENCY = { group: 'ledger-measurement-${{ inputs.head }}', 'cancel-in-progress': true };

/**
 * The specs that pin one live ledger to another. `lintQualityBudget.spec.ts` and `runLint.spec.ts`
 * are left out: they judge fixtures, never the merged tree's ledgers.
 */
export const LEDGER_CONSISTENCY_SPECS = [
    'scripts/__tests__/lintSizeBaseline.spec.ts',
    'scripts/__tests__/oxlintPluginMigration.spec.ts',
    'scripts/__tests__/eslintWarnLevels.spec.ts',
] as const;

const MEASUREMENT_COMMANDS: ReadonlyArray<readonly [string, string]> = [
    ['Lint', 'pnpm lint:full'],
    ['Size baseline only shrinks', 'node scripts/checkSizeBaselineShrinks.ts'],
    ['Validate the dependency graph', 'pnpm deps:validate'],
    ['Ledger consistency specs', `pnpm test:run ${LEDGER_CONSISTENCY_SPECS.join(' ')} --maxWorkers=2`],
];

/** Workflows whose jobs decide the required `Gate`; none of them may wait on or read the measurement. */
export const GATE_WORKFLOW_FILES = ['health-gates.yml', 'validation.yml', 'heavy-gates.yml'] as const;

function record(value: unknown, label: string): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as UnknownRecord;
}

function sameJson(actual: unknown, expected: unknown): boolean {
    return JSON.stringify(actual) === JSON.stringify(expected);
}

function steps(job: UnknownRecord): UnknownRecord[] {
    if (!Array.isArray(job.steps)) {
        throw new TypeError(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} job measure must list steps`);
    }
    return job.steps.map((step: unknown) => record(step, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} step`));
}

function assertTrigger(workflow: UnknownRecord): void {
    const on = record(workflow.on, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} on`);
    const dispatch = record(on.workflow_dispatch, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} workflow_dispatch`);
    const inputs = record(dispatch.inputs, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} inputs`);
    const head = record(inputs.head, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} head input`);
    if (
        Object.keys(on).join(',') !== 'workflow_dispatch' ||
        Object.keys(inputs).join(',') !== 'head' ||
        head.required !== true ||
        head.type !== 'string'
    ) {
        throw new Error(
            `${LEDGER_MEASUREMENT_WORKFLOW_FILE} must answer workflow_dispatch alone with one required head`
        );
    }
    if (workflow['run-name'] !== RUN_NAME) {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} run-name must stay exactly ${RUN_NAME}`);
    }
    if (!sameJson(workflow.concurrency, CONCURRENCY)) {
        throw new Error(
            `${LEDGER_MEASUREMENT_WORKFLOW_FILE} must serialize runs of one head and cancel superseded ones`
        );
    }
}

function assertAuthority(workflow: UnknownRecord, job: UnknownRecord): void {
    if (!sameJson(workflow.permissions, { contents: 'read' }) || job.permissions !== undefined) {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must hold contents: read and nothing else`);
    }
}

/** True when a step writes a cache: `actions/cache` (which saves after the job), any save action, or a setup cache. */
function writesCache(step: UnknownRecord): boolean {
    const uses = typeof step.uses === 'string' ? step.uses : '';
    const inputs = step.with === undefined ? {} : record(step.with, 'step inputs');
    if (uses.startsWith('actions/cache@') || uses.startsWith('actions/cache/save@')) {
        return true;
    }
    if (uses.startsWith('actions/setup-node@')) {
        return inputs.cache !== undefined || inputs['package-manager-cache'] !== false;
    }
    return Object.keys(inputs).some((key) => /cache/iu.test(key) && key !== 'package-manager-cache');
}

function assertSteps(job: UnknownRecord): void {
    const list = steps(job);
    for (const step of list) {
        const label = `${LEDGER_MEASUREMENT_WORKFLOW_FILE} step ${String(step.name)}`;
        if (step.if !== undefined || step['continue-on-error'] !== undefined) {
            throw new Error(`${label} must run unconditionally and fail its job`);
        }
        if (writesCache(step)) {
            throw new Error(`${label} must not write a cache; only actions/cache/restore may touch one`);
        }
    }
    const first = list[0];
    const firstRun = typeof first?.run === 'string' ? first.run : '';
    if (!firstRun.includes('"$GITHUB_REF" != refs/heads/main') || !firstRun.includes('exit 1')) {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must fail its first step off refs/heads/main`);
    }
    const checkout = list.find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'));
    if (!sameJson(checkout?.with, { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false })) {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must check out the measured main without credentials`);
    }
    const merge = list.find((step) => step.name === 'Merge the head into the measured main');
    const mergeRun = typeof merge?.run === 'string' ? merge.run : '';
    for (const clause of [
        'git fetch --no-tags origin "$HEAD_INPUT"',
        `test "$(git rev-parse --verify --end-of-options 'FETCH_HEAD^{commit}')" = "$HEAD_INPUT"`,
        'git update-ref refs/remotes/origin/main "$GITHUB_SHA"',
        'merge --no-ff --no-edit "$HEAD_INPUT"',
    ]) {
        if (!mergeRun.includes(clause)) {
            throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} merge step must keep ${clause}`);
        }
    }
    for (const [name, command] of MEASUREMENT_COMMANDS) {
        if (list.find((step) => step.name === name)?.run !== command) {
            throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} step ${name} must run exactly ${command}`);
        }
    }
}

export function assertLedgerMeasurementWorkflow(workflow: unknown): void {
    const parsed = record(workflow, LEDGER_MEASUREMENT_WORKFLOW_FILE);
    assertTrigger(parsed);
    const jobs = record(parsed.jobs, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} jobs`);
    if (Object.keys(jobs).join(',') !== 'measure') {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must hold the one measure job`);
    }
    const job = record(jobs.measure, `${LEDGER_MEASUREMENT_WORKFLOW_FILE} job measure`);
    if (job.name !== LEDGER_MEASUREMENT_JOB_NAME || job.if !== undefined || job['continue-on-error'] !== undefined) {
        throw new Error(
            `${LEDGER_MEASUREMENT_WORKFLOW_FILE} job must stay ${LEDGER_MEASUREMENT_JOB_NAME}, unconditional`
        );
    }
    assertAuthority(parsed, job);
    assertSteps(job);
}

/** No gate workflow may call, wait on, or name the measurement, so it can never decide `Gate`. */
export function assertLedgerMeasurementOutsideGate(workflows: Readonly<Record<string, unknown>>): void {
    for (const file of GATE_WORKFLOW_FILES) {
        const text = JSON.stringify(workflows[file] ?? fail(`${file} is missing`));
        if (text.includes(LEDGER_MEASUREMENT_WORKFLOW_FILE) || text.includes(LEDGER_MEASUREMENT_JOB_NAME)) {
            throw new Error(`${file} must not call, wait on or read ${LEDGER_MEASUREMENT_WORKFLOW_FILE}`);
        }
    }
}

function fail(message: string): never {
    throw new Error(message);
}
