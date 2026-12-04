/**
 * The shape of `ledger-measurement.yml`, the measurement `pnpm deliver` admits for a lint-ledger
 * crossing. Its run executes pull-request code, so it must stay dispatch-only on its pair branch at
 * a commit main contains, read-only, secret-free and cache-write-free; and it must stay off the
 * required check, so no pull-request gate may wait on it or read it.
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

const STEP_ORDER = [
    'Require the pair branch',
    'Checkout the measured main',
    'Require the measured commit on main',
    'Set up pnpm',
    'Set up Node',
    'Merge the head into the measured main',
    'Install dependencies',
    ...MEASUREMENT_COMMANDS.map(([name]) => name),
] as const;

/** One `if ...; then` guard: its refusing branch must end the step on its own `exit 1`. */
type Guard = { readonly condition: string; readonly label: string };

/** Exact executable lines, at the top level of the step, and the guards that must refuse in it. */
type GuardedStep = { readonly name: string; readonly lines: readonly string[]; readonly guards: readonly Guard[] };

const GUARDED_STEPS: readonly GuardedStep[] = [
    {
        name: 'Require the pair branch',
        lines: ['expected="refs/heads/ledger-measurement/${HEAD_INPUT}/${GITHUB_SHA}"'],
        guards: [
            {
                condition: `if ! printf '%s' "$HEAD_INPUT" | grep -Eqx '[0-9a-f]{40}'; then`,
                label: 'head verification',
            },
            { condition: 'if [ "$GITHUB_REF" != "$expected" ]; then', label: 'pair-branch refusal' },
        ],
    },
    {
        name: 'Require the measured commit on main',
        lines: ['git fetch --no-tags origin refs/heads/main'],
        guards: [
            {
                condition: 'if ! git merge-base --is-ancestor "$GITHUB_SHA" FETCH_HEAD; then',
                label: 'main ancestry verification',
            },
        ],
    },
    {
        name: 'Merge the head into the measured main',
        lines: [
            'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
            'git fetch --no-tags origin "$HEAD_INPUT"',
            `test "$(git rev-parse --verify --end-of-options 'FETCH_HEAD^{commit}')" = "$HEAD_INPUT"`,
            // checkSizeBaselineShrinks.ts measures against origin/main, which must stay the measured commit.
            'git update-ref refs/remotes/origin/main "$GITHUB_SHA"',
            'git -c user.name=ledger-measurement -c user.email=ledger-measurement@users.noreply.github.com ' +
                'merge --no-ff --no-edit "$HEAD_INPUT"',
        ],
        guards: [],
    },
];

/** A failure-swallowing suffix or toggle anywhere in a guarded step voids `set -e`. */
const SWALLOWS_FAILURE = /(\|\|\s*(true|:)\s*$)|(;\s*true\s*$)|(^set\s+\+[a-z]*e)/u;

/** Lines that open or close a compound command; a line inside one may never run. */
const OPENS_BLOCK = /(; then|; do|\{|^\(|^case .* in)$/u;
const CLOSES_BLOCK = /^(fi|done|\}|\)|esac)$/u;

/**
 * A run script as the shell executes it: backslash continuations joined, whitespace collapsed, and
 * blank and comment lines dropped, each line paired with how many compound commands enclose it.
 */
function executableLines(run: string): Array<{ text: string; depth: number }> {
    const joined = run.replaceAll(/\\\n\s*/gu, ' ');
    const lines: Array<{ text: string; depth: number }> = [];
    let depth = 0;
    for (const raw of joined.split('\n')) {
        const text = raw.trim().replaceAll(/\s+/gu, ' ');
        if (text === '' || text.startsWith('#')) {
            continue;
        }
        if (CLOSES_BLOCK.test(text)) {
            depth -= 1;
        }
        lines.push({ text, depth });
        if (OPENS_BLOCK.test(text)) {
            depth += 1;
        }
    }
    return lines;
}

function assertGuardedStep(label: string, run: string, spec: GuardedStep): void {
    const lines = executableLines(run);
    if (lines[0]?.text !== 'set -euo pipefail') {
        throw new Error(`${label} must begin with set -euo pipefail`);
    }
    const swallowing = lines.find((line) => SWALLOWS_FAILURE.test(line.text));
    if (swallowing !== undefined) {
        throw new Error(`${label} must not swallow a failure: ${swallowing.text}`);
    }
    const early = lines.find((line) => line.depth === 0 && /^(exit|return)( 0)?$/u.test(line.text));
    if (early !== undefined) {
        throw new Error(`${label} must not end before its checks: ${early.text}`);
    }
    for (const required of spec.lines) {
        if (!lines.some((line) => line.depth === 0 && line.text === required)) {
            throw new Error(`${label} must run ${required} as a top-level line`);
        }
    }
    for (const guard of spec.guards) {
        const start = lines.findIndex((line) => line.text === guard.condition);
        const end = lines.findIndex((line, index) => index > start && line.depth === 0 && line.text === 'fi');
        const branch = start === -1 || end === -1 ? [] : lines.slice(start + 1, end);
        if (
            !branch.some((line) => line.depth === 1 && line.text === 'exit 1') ||
            branch.some((line) => line.text === 'else' || line.text.startsWith('elif '))
        ) {
            throw new Error(`${label} ${guard.label} must refuse with its own exit 1: ${guard.condition}`);
        }
    }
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
    const named = list.filter(
        (step) => !(typeof step.uses === 'string' && step.uses.startsWith('actions/cache/restore@'))
    );
    if (
        !sameJson(
            named.map((step) => step.name),
            STEP_ORDER
        )
    ) {
        throw new Error(
            `${LEDGER_MEASUREMENT_WORKFLOW_FILE} steps must stay ${STEP_ORDER.join(', ')} in order, ` +
                'with only cache restores between them'
        );
    }
    for (const spec of GUARDED_STEPS) {
        const run = list.find((step) => step.name === spec.name)?.run;
        assertGuardedStep(
            `${LEDGER_MEASUREMENT_WORKFLOW_FILE} step ${spec.name}`,
            typeof run === 'string' ? run : '',
            spec
        );
    }
    const checkout = list.find((step) => step.name === 'Checkout the measured main');
    if (
        typeof checkout?.uses !== 'string' ||
        !checkout.uses.startsWith('actions/checkout@') ||
        !sameJson(checkout.with, { ref: '${{ github.sha }}', 'fetch-depth': 0, 'persist-credentials': false })
    ) {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must check out the measured main without credentials`);
    }
    for (const [name, command] of MEASUREMENT_COMMANDS) {
        if (list.find((step) => step.name === name)?.run !== command) {
            throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} step ${name} must run exactly ${command}`);
        }
    }
}

/**
 * The pnpm composite every ledger-measurement run calls. It must set Node up with the package-manager
 * cache off and write no cache in any of its steps, so a measurement of pull-request code saves
 * nothing a later run restores.
 */
export function assertSetupPnpmActionCacheFree(action: unknown): void {
    const parsed = record(action, 'setup-pnpm action');
    const runs = record(parsed.runs, 'setup-pnpm action runs');
    if (runs.using !== 'composite' || !Array.isArray(runs.steps)) {
        throw new Error('setup-pnpm action must stay a composite action');
    }
    const list = runs.steps.map((step: unknown) => record(step, 'setup-pnpm action step'));
    const setupNode = list.filter(
        (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/setup-node@')
    );
    if (
        setupNode.length !== 1 ||
        record(setupNode[0]?.with ?? {}, 'setup-node inputs')['package-manager-cache'] !== false
    ) {
        throw new Error('setup-pnpm action must set Node up once with package-manager-cache: false');
    }
    const writer = list.find(writesCache);
    if (writer !== undefined) {
        throw new Error(`setup-pnpm action step ${String(writer.uses ?? writer.name)} must not write a cache`);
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
