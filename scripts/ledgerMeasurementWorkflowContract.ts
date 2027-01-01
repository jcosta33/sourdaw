/**
 * The contract for the ledger measurement workflow, the measurement `pnpm deliver` admits for a
 * lint-ledger crossing. Its run executes pull-request code, so it must stay dispatch-only on its
 * pair branch at a commit main contains, read-only, secret-free and cache-write-free; and it must
 * stay off the required check, so no pull-request gate may wait on it or read it.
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

/** The steps after the merge, each of which runs ledger enforcers on the merged tree. */
type LedgerEnforcingStep = 'Lint' | 'Size baseline only shrinks' | 'Validate the dependency graph';

/**
 * Where a file that names a lint ledger, or imports a module that reads one, stands against the
 * measurement:
 * - `spec`: reads a live ledger and runs in the `Ledger consistency specs` step;
 * - `step`: a script that reads a live ledger and runs in the named step;
 * - `partial`: reads a subset; the named step enforces the complete ledger;
 * - `helper`: a test helper that reads a live ledger and is reached only through listed specs;
 * - `excluded`: opens no ledger of the merged tree, for the stated reason.
 * Every file that names a lint ledger, or imports a module that reads one, must be classified here
 * so the measurement selects the right specs and enforcers.
 */
export type LedgerReader =
    | { readonly kind: 'spec' }
    | { readonly kind: 'step'; readonly step: LedgerEnforcingStep }
    | { readonly kind: 'partial'; readonly step: LedgerEnforcingStep }
    | { readonly kind: 'helper' }
    | { readonly kind: 'excluded'; readonly reason: string };

const PATHS_AS_DATA = 'names ledger paths as data; opens no ledger';

export const LEDGER_READERS: Readonly<Record<string, LedgerReader>> = {
    'scripts/__tests__/lintSizeBaseline.spec.ts': { kind: 'spec' },
    'scripts/__tests__/oxlintPluginMigration.spec.ts': { kind: 'spec' },
    'scripts/__tests__/eslintWarnLevels.spec.ts': { kind: 'spec' },
    'scripts/__tests__/oxlintWarnLevels.spec.ts': { kind: 'spec' },
    'scripts/__tests__/eslintConfig.spec.ts': { kind: 'spec' },
    'scripts/__tests__/lintQualityIntegration.spec.ts': { kind: 'spec' },
    'scripts/__tests__/lintProductGuardrails.spec.ts': { kind: 'spec' },
    'scripts/__tests__/lintLedgerCrossing.spec.ts': { kind: 'spec' },
    'scripts/__tests__/runLint.spec.ts': { kind: 'spec' },
    'scripts/__tests__/quantumMeasurementCalibration.spec.ts': { kind: 'spec' },
    'scripts/oxlintCraft/__tests__/craftBaseline.spec.ts': { kind: 'spec' },
    'eslint.config.mjs': { kind: 'step', step: 'Lint' },
    'scripts/runLint.ts': { kind: 'step', step: 'Lint' },
    'scripts/lintQualityBudget.ts': { kind: 'step', step: 'Lint' },
    'scripts/lintSizeCeilings.ts': { kind: 'step', step: 'Size baseline only shrinks' },
    'scripts/rustSizeCeilings.ts': { kind: 'step', step: 'Size baseline only shrinks' },
    'scripts/__tests__/rustSizeCeilings.spec.ts': {
        kind: 'excluded',
        reason: 'exercises Rust size-ceiling functions over fixture repositories; live ledger is checked by lintSizeBaseline.spec.ts and checkSizeBaselineShrinks.ts',
    },
    'scripts/__tests__/lintNativeExceptionGrowth.spec.ts': {
        kind: 'excluded',
        reason: 'uses constructed fixture configs only',
    },
    'scripts/lintNativeExceptionGrowth.ts': { kind: 'step', step: 'Size baseline only shrinks' },
    'scripts/checkSizeBaselineShrinks.ts': { kind: 'step', step: 'Size baseline only shrinks' },
    'scripts/check-dependency-boundaries.mjs': { kind: 'step', step: 'Validate the dependency graph' },
    'scripts/boundaries/dependency-warning-census.mjs': {
        kind: 'excluded',
        reason: 'defines the census path and row parsing/text helpers but opens no ledger; the boundary step opens it',
    },
    'scripts/__tests__/helpers/lintMigratedRules.ts': { kind: 'helper' },
    'scripts/__tests__/helpers/lintStockAlternatives.ts': { kind: 'helper' },
    'scripts/__tests__/helpers/lintOctalSyntax.ts': { kind: 'helper' },
    'scripts/__tests__/helpers/lintImportOrderParity.ts': { kind: 'helper' },
    'scripts/__tests__/lintQualityBudget.spec.ts': {
        kind: 'excluded',
        reason: 'parses budgets it builds in memory; opens none of the merged tree',
    },
    'scripts/__tests__/check-dependency-boundaries.spec.ts': {
        kind: 'excluded',
        reason: "runs the boundary gate's pure functions over fixture repositories; opens no baseline",
    },
    'scripts/__tests__/dependency-warning-census.spec.ts': {
        kind: 'excluded',
        reason: 'exercises pure classifier/gate functions over fixtures and opens no repository ledger',
    },
    'scripts/__tests__/moduleDependencyDirection.spec.ts': {
        kind: 'excluded',
        reason: 'runs boundary scanners and dependency cruises against temporary fixtures without opening a merged-tree ledger',
    },
    'scripts/__tests__/resourceGuardLintRecovery.spec.ts': {
        kind: 'excluded',
        reason: 'writes temporary oxlint config fixtures to test guard lint recovery; opens no repository ledger',
    },
    'scripts/__tests__/reportPeakHeap.spec.ts': {
        kind: 'excluded',
        reason: "imports runLint.ts's environment builder only; opens no ledger",
    },
    'scripts/prChangedFilePreflight.ts': {
        kind: 'partial',
        step: 'Lint',
    },
    'scripts/prLintScope.ts': {
        kind: 'excluded',
        reason: 'ledger-measurement.yml runs pnpm lint:full and checkSizeBaselineShrinks.ts directly, not prLintScope.ts',
    },
    'scripts/__tests__/prChangedFilePreflight.spec.ts': {
        kind: 'excluded',
        reason: 'exercises fixture ledgers only, not the merged-tree quality budget',
    },
    'scripts/__tests__/prValidationScope.spec.ts': { kind: 'excluded', reason: PATHS_AS_DATA },
    'scripts/__tests__/deliverPullRequest.spec.ts': { kind: 'excluded', reason: PATHS_AS_DATA },
    'scripts/__tests__/healthGatesWorkflow.spec.ts': { kind: 'excluded', reason: PATHS_AS_DATA },
    'scripts/lintLedgerCrossing.ts': {
        kind: 'excluded',
        reason: "deliver's admission itself: reads ledgers from git objects to find a crossing, not a check a merge can break",
    },
};

/** The specs that read a live ledger, run on the merged tree; derived from `LEDGER_READERS`. */
export const LEDGER_CONSISTENCY_SPECS: readonly string[] = Object.entries(LEDGER_READERS)
    .filter(([, reader]) => reader.kind === 'spec')
    .map(([path]) => path);

export const GATE_WORKFLOW_FILES = ['health-gates.yml', 'validation.yml'] as const;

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
    'Lint',
    'Size baseline only shrinks',
    'Validate the dependency graph',
    'Ledger consistency specs',
] as const;

/**
 * Every step that runs a command, pinned to its whole `run:` body and its whole `env`. A shell can
 * stop a guard from running through constructs no line matcher models — a heredoc, a function that
 * is never called, an `if false`, an `eval`, a sourced `BASH_ENV` — so the contract compares the
 * text the runner executes, byte for byte after trailing whitespace, and nothing else is allowed.
 */
const PINNED_STEPS: ReadonlyArray<{ readonly name: string; readonly env?: UnknownRecord; readonly run: string }> = [
    {
        name: 'Require the pair branch',
        env: { HEAD_INPUT: '${{ inputs.head }}' },
        run: [
            'set -euo pipefail',
            `if ! printf '%s' "$HEAD_INPUT" | grep -Eqx '[0-9a-f]{40}'; then`,
            '  echo "head must be a full lower-case 40-hex commit SHA" >&2',
            '  exit 1',
            'fi',
            'expected="refs/heads/ledger-measurement/${HEAD_INPUT}/${GITHUB_SHA}"',
            'if [ "$GITHUB_REF" != "$expected" ]; then',
            '  echo "ledger measurement runs only on $expected, not $GITHUB_REF" >&2',
            '  exit 1',
            'fi',
        ].join('\n'),
    },
    {
        name: 'Require the measured commit on main',
        run: [
            'set -euo pipefail',
            'git fetch --no-tags origin refs/heads/main',
            'if ! git merge-base --is-ancestor "$GITHUB_SHA" FETCH_HEAD; then',
            '  echo "measured commit $GITHUB_SHA is not on main" >&2',
            '  exit 1',
            'fi',
        ].join('\n'),
    },
    {
        name: 'Merge the head into the measured main',
        env: { HEAD_INPUT: '${{ inputs.head }}' },
        run: [
            'set -euo pipefail',
            'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
            'git fetch --no-tags origin "$HEAD_INPUT"',
            `test "$(git rev-parse --verify --end-of-options 'FETCH_HEAD^{commit}')" = "$HEAD_INPUT"`,
            '# The size-baseline comparison reads origin/main, so pin it to the measured commit.',
            'git update-ref refs/remotes/origin/main "$GITHUB_SHA"',
            'git -c user.name=ledger-measurement -c user.email=ledger-measurement@users.noreply.github.com \\',
            '  merge --no-ff --no-edit "$HEAD_INPUT"',
        ].join('\n'),
    },
    { name: 'Install dependencies', run: 'pnpm install --frozen-lockfile' },
    {
        name: 'Lint',
        env: { SOURDAW_LINT_CONCURRENCY: 'off', SOURDAW_LINT_THREADS: '0' },
        run: 'pnpm lint:full',
    },
    { name: 'Size baseline only shrinks', run: 'node scripts/checkSizeBaselineShrinks.ts' },
    { name: 'Validate the dependency graph', run: 'pnpm deps:validate' },
    {
        name: 'Ledger consistency specs',
        run: `pnpm test:run ${LEDGER_CONSISTENCY_SPECS.join(' ')} --maxWorkers=2`,
    },
];

/** The body the runner executes, with trailing whitespace on each line and at the end dropped. */
function normalizedRun(run: unknown): string | undefined {
    return typeof run === 'string' ? run.replaceAll(/[ \t]+$/gmu, '').trimEnd() : undefined;
}

function assertPinnedStep(step: UnknownRecord | undefined, pin: (typeof PINNED_STEPS)[number]): void {
    const label = `${LEDGER_MEASUREMENT_WORKFLOW_FILE} step ${pin.name}`;
    if (step === undefined) {
        throw new Error(`${label} is missing`);
    }
    const keys = Object.keys(step).sort().join(',');
    if (keys !== (pin.env === undefined ? 'name,run' : 'env,name,run')) {
        throw new Error(`${label} must carry only name, run${pin.env === undefined ? '' : ' and env'}`);
    }
    if (!sameJson(step.env, pin.env)) {
        throw new Error(`${label} must keep its pinned env exactly`);
    }
    if (normalizedRun(step.run) !== pin.run) {
        throw new Error(`${label} must run exactly its pinned body`);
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
    for (const pin of PINNED_STEPS) {
        assertPinnedStep(
            list.find((step) => step.name === pin.name),
            pin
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

/** No workflow- or job-level `env` or `defaults`: either could change the shell every pinned body runs in. */
function assertNoAmbientShell(workflow: UnknownRecord, job: UnknownRecord): void {
    if (Object.keys(workflow).sort().join(',') !== 'concurrency,jobs,name,on,permissions,run-name') {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} must carry no workflow-level env or defaults`);
    }
    if (Object.keys(job).sort().join(',') !== 'name,runs-on,steps,timeout-minutes') {
        throw new Error(`${LEDGER_MEASUREMENT_WORKFLOW_FILE} job measure must carry no env or defaults`);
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
    assertNoAmbientShell(parsed, job);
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
