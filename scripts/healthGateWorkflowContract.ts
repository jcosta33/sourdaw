/**
 * The structural pins of the registered workflows, shared by both health-gate
 * harnesses — the vitest spec and the shell harness — so the two can never
 * drift apart, and by the record script that blesses a deliberate edit.
 *
 * Three review rounds each surfaced one new unpinned workflow-key dimension —
 * job and step `if`/`continue-on-error` at summary positions, then at every
 * position, then matrix shard lists, job-level permissions, and step presence
 * — because every pin enumerated the keys it read and read nothing else. The
 * recorded snapshot closes that class: it is the whole parsed file, so any
 * edit to any key — pinned or never yet named — fails the harness until the
 * record is regenerated and the diff reviewed. The named inventories beside
 * it give the headline vectors precise failure messages: the shard lists each
 * suite must fan out across and every job's ordered step names here, and every
 * file's credential and action surface in `workflowSecuritySurfaceContract.ts`.
 *
 * The snapshot pins the registered files' CONTENTS; GitHub runs whatever the
 * directory holds, and a required check is satisfied by the newest run of its
 * name — a `skipped` conclusion included. An unregistered workflow the parse never
 * reads could therefore mint a passing `Gate` over a red head, so the sorted
 * *.yml/*.yaml directory listing is pinned beside the contents under
 * `workflowFileInventory`.
 *
 * The same parse feeds both harnesses and the record script, so the pin can
 * never diverge from the files by parser drift: a deliberate workflow edit is
 * recorded with `pnpm test:health-gates:record` and reviewed as a JSON diff.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parseDocument } from 'yaml';

import { LEDGER_MEASUREMENT_STEPS } from './ledgerMeasurementWorkflowContract.ts';

export const HEALTH_GATE_WORKFLOW_FILES = [
    'health-gates.yml',
    'heavy-gates.yml',
    'validation.yml',
    'nightly.yml',
    'nightly-evidence-report.yml',
    'quantum-measurements.yml',
    'wasm-artifacts.yml',
    'cargo-dependency-seed.yml',
    'desktop-package-smoke.yml',
    'ledger-measurement.yml',
] as const;

export const WORKFLOW_SNAPSHOT_PATH = 'scripts/__tests__/fixtures/health-gate-workflows.snapshot.json';

export const WORKFLOW_FILE_INVENTORY_KEY = 'workflowFileInventory';

// The full nightly train and required unit suite retain their fixed shards.
// The pull-request browser matrix is generated from a validated affected plan.
export const UNIT_SHARDS = [1, 2, 3, 4] as const;
export const E2E_SHARDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export const SHARD_MATRIX_JOBS: ReadonlyArray<readonly [string, string, readonly number[]]> = [
    ['validation.yml', 'unit', UNIT_SHARDS],
    ['nightly.yml', 'unit', UNIT_SHARDS],
    ['nightly.yml', 'e2e', E2E_SHARDS],
    ['nightly.yml', 'e2e-coverage', E2E_SHARDS],
];

const NODE_SETUP_ACTIONS = ['Checkout', 'Set up pnpm', 'Set up Node'] as const;
const SETUP_NODE = [...NODE_SETUP_ACTIONS, 'Install dependencies'] as const;
const SETUP_PNPM_NODE = ['Checkout', 'Enable Corepack', 'Set up pnpm', 'Set up Node', 'Install dependencies'] as const;
// Ahead of dependency installation so the browser runtime proof still opens the run.
const KOKORO_FIXTURE_STEPS = ['Restore Kokoro fixtures', 'Prefetch Kokoro fixtures'] as const;
const BROWSER_SETUP = [...NODE_SETUP_ACTIONS, ...KOKORO_FIXTURE_STEPS, 'Install dependencies'] as const;
const SHARDED_BROWSER_STEPS = [
    ...BROWSER_SETUP,
    'Verify preinstalled browser runtime',
    'Run shard',
    'Report shard failure',
    'Upload blob report',
] as const;
// The required and nightly unit shards both run in a fresh unprivileged account,
// which installs the pinned Chromium the real-render specs launch.
const ISOLATED_UNIT_STEPS = [
    'Checkout',
    'Prepare unit tool directory',
    'Set up pnpm',
    'Set up Node',
    'Prepare isolated unit account',
    'Install dependencies',
    'Install Chromium',
    'Run shard',
    'Report shard failure',
] as const;
const WEBGPU_ADMISSION_STEPS = [...SETUP_PNPM_NODE, 'Install Chromium', 'Run Browser AI WebGPU admission'] as const;
const NATIVE_MACOS_STEPS = [
    'Checkout',
    'Install the pinned Rust toolchain',
    'Cache cargo build',
    'Cache the cargo registry index',
    'Test the audio crates',
    'Lint the native crate',
    'Test the native crate',
] as const;
// The seed and the required Linux native leg run the same ordered steps, so
// the seed archives exactly the dependency graph the leg consumes offline.
const NATIVE_LINUX_STEPS = [
    'Checkout',
    'Install ALSA development headers',
    'Restore pinned Rust toolchain',
    'Install the pinned Rust toolchain',
    'Cache cargo build',
    'Cache Cargo dependencies',
    'Lint the native crate',
    'Test the native crate',
] as const;
// The seed and the required Windows native-crate leg run the same ordered
// steps, for the reason the Linux pair above records.
const NATIVE_WINDOWS_CRATE_STEPS = [
    'Checkout',
    'Install the pinned Rust toolchain',
    'Cache cargo build',
    'Cache Cargo dependencies',
    'Lint the native crate',
    'Test the native crate',
] as const;
const STATIC_SUITE_STEPS = [
    'Artifact freshness',
    'App types',
    'Test types',
    'Script types',
    'End-to-end types',
    'Desktop shell types',
    'Format',
    'Command argument schemas',
    'Release inventory',
    'Test collection scope',
    'Barrel mock coverage',
    'Device write boundary census',
    'Release proof',
    'Agent delivery scripts',
    'Health gate infrastructure',
] as const;
const VALIDATION_STATIC_SUITE_STEPS = [
    STATIC_SUITE_STEPS[0],
    'Hosted installer systemd proof',
    'Campaign fixture freshness',
    'Size baseline only shrinks',
    ...STATIC_SUITE_STEPS.slice(1),
    'List surviving processes',
] as const;
const NIGHTLY_STATIC_SUITE_STEPS = STATIC_SUITE_STEPS;

// Every job in every gate workflow, pinned to its exact ordered step names —
// or `null` for a reusable-workflow caller that must never grow steps. A
// deleted proof step leaves its job green while the proof never runs, and an
// added one runs unpinned; both directions refuse the drift.
export const STEP_INVENTORY: Readonly<Record<string, Readonly<Record<string, readonly string[] | null>>>> = {
    'desktop-package-smoke.yml': {
        packages: [
            'Checkout the package source revision',
            'Set up pnpm',
            'Set up Node',
            'Install the pinned Rust toolchain',
            'Install Linux audio and display prerequisites',
            'Install dependencies',
            'Install the real CLAP fixture',
            'Build the desktop packages',
            'Launch the macOS DMG or installed Windows package and scan the fixture',
            'Launch the extracted macOS ZIP and scan the fixture',
            'Launch the AppImage payload under Xvfb and scan the fixture',
            'Upload package smoke receipts',
        ],
    },
    'ledger-measurement.yml': { measure: LEDGER_MEASUREMENT_STEPS },
    'nightly-evidence-report.yml': {
        validate: [
            'Checkout trusted default-branch reporter',
            'Set up Node',
            'Validate independent run, artifact, jobs and CodeQL analysis',
        ],
        publish: ['Checkout trusted default-branch repository context', 'Open or update nightly failure issue'],
    },
    'cargo-dependency-seed.yml': {
        rust: [
            'Checkout',
            'Install ALSA development headers',
            'Restore pinned Rust toolchain',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Cache Cargo dependencies',
            'Rust workspace health gates',
        ],
        'native-macos': NATIVE_MACOS_STEPS,
        'native-linux': NATIVE_LINUX_STEPS,
        'native-windows-crate': NATIVE_WINDOWS_CRATE_STEPS,
    },
    'quantum-measurements.yml': {
        measure: [
            'Checkout source head',
            'Set up pnpm',
            'Set up Node',
            'Install dependencies',
            'Install Google Chrome',
            'Verify committed WASM artifacts',
            'Verify exact clean source',
            'Run full browser measurement',
            'Render measurement table',
            'Verify generated table',
            'Verify measurement admission',
            'Assemble qualified artifact',
            'Upload qualified artifact',
        ],
    },
    'wasm-artifacts.yml': {
        'build-artifacts': [
            'Checkout workflow control',
            'Checkout source head',
            'Set up pnpm',
            'Set up Node',
            'Install helper dependencies',
            'Select affected packages',
            'Install pinned generation toolchain',
            'Build and qualify complete artifact',
            'Upload qualified artifact',
        ],
    },
    'health-gates.yml': {
        scope: [...SETUP_PNPM_NODE, 'Fetch coverage map', 'Plan affected checks', 'Upload scope manifest'],
        'e2e-build': [...SETUP_NODE, 'Build shared E2E app', 'Upload shared E2E build'],
        validation: null,
        affected: null,
        codeql: ['Checkout', 'Initialise CodeQL', 'Analyse'],
        gate: ['Require selected checks to succeed'],
    },
    'validation.yml': {
        decide: ['Filter changed paths', 'Retry changed-paths filter after a transient API failure', 'Resolve scope'],
        static: [...SETUP_NODE, ...VALIDATION_STATIC_SUITE_STEPS],
        lint: [...SETUP_NODE, 'Lint'],
        boundaries: [...SETUP_NODE, 'Validate the dependency graph'],
        unit: [...ISOLATED_UNIT_STEPS, 'Upload unit coverage shard'],
        'unit-coverage': [
            ...SETUP_NODE,
            'Download unit coverage shards',
            'Enforce PR coverage',
            'Upload unit coverage report',
        ],
        'tooling-unit': [...SETUP_NODE, 'Run script suite'],
        smoke: [...SETUP_NODE, 'Verify preinstalled browser runtime', 'Run offline smoke set'],
        build: [...SETUP_NODE, 'Build'],
        rust: [
            ...NODE_SETUP_ACTIONS,
            'Install ALSA development headers',
            'Restore pinned Rust toolchain',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Cache Cargo dependencies',
            'Install server dependencies',
            'Server and Rust workspace health gates',
        ],
        'native-macos': [
            ...NATIVE_MACOS_STEPS,
            'Set up Node for native mutation proof',
            'Verify native transport mutation sensitivity',
            'Upload native transport mutation evidence',
        ],
        'native-windows': [
            'Checkout',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Cache the cargo registry index',
            'Lint the Windows audio crates',
            'Test the audio crates',
            'Test scanning canonical Windows paths',
        ],
        'native-linux': [
            ...NATIVE_LINUX_STEPS,
            'Fetch a generic kernel with the ALSA sequencer',
            'Enable KVM for the sequencer guest',
            'Test the ALSA sequencer paths under the generic kernel',
        ],
        'native-windows-crate': NATIVE_WINDOWS_CRATE_STEPS,
        'native-parity': [
            'Checkout',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Cache the cargo registry index',
            'Set up pnpm',
            'Set up Node',
            'Install dependencies',
            'Build the native addon',
            'Require the built addon the parity specs probe for',
            'Run the addon parity specs',
        ],
        'dependency-review': ['Review dependency changes'],
        'pr-secrets': [
            'Checkout trusted scanner',
            'Checkout scan target',
            'Fetch immutable base SHA',
            'Install trusted Gitleaks',
            'Validate PR merge diff secret scanner',
            'Scan pull request diff for secrets',
        ],
        'validation-gate': ['Require selected validation jobs to succeed'],
    },
    'heavy-gates.yml': {
        e2e: [...BROWSER_SETUP, 'Download shared E2E build', ...SHARDED_BROWSER_STEPS.slice(BROWSER_SETUP.length)],
        'e2e-report': [...SETUP_PNPM_NODE, 'Download blob reports', 'Merge into one report', 'Upload report'],
        'browser-ai-webgpu': [...WEBGPU_ADMISSION_STEPS, 'Upload Browser AI WebGPU diagnostics'],
        'heavy-gate': ['Require selected browser jobs to succeed'],
    },
    'nightly.yml': {
        decide: ['Resolve scope'],
        static: [...SETUP_PNPM_NODE, ...NIGHTLY_STATIC_SUITE_STEPS],
        lint: [...SETUP_PNPM_NODE, 'Lint'],
        boundaries: [...SETUP_PNPM_NODE, 'Validate the dependency graph'],
        unit: ISOLATED_UNIT_STEPS,
        build: [...SETUP_PNPM_NODE, 'Build'],
        rust: [
            'Checkout',
            'Install ALSA development headers',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Rust workspace health gates',
        ],
        'collab-server': [
            'Checkout',
            'Install Node',
            'Set up Node',
            'Install server dependencies',
            'Collaboration server health gates',
        ],
        'native-macos': [
            'Checkout',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Test the audio crates',
            'Test the native crate',
        ],
        'native-windows': [
            'Checkout',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Test the audio crates',
        ],
        e2e: SHARDED_BROWSER_STEPS,
        'browser-ai-webgpu': [...SETUP_PNPM_NODE, 'Install Chromium', 'Run Browser AI WebGPU admission'],
        'desktop-measure': [
            'Checkout',
            'Enable Corepack',
            'Set up pnpm',
            'Set up Node',
            'Install the pinned Rust toolchain',
            'Cache cargo build',
            'Install dependencies',
            'Install a virtual audio output device',
            'Select the virtual device as the output',
            'Install the harness plugin',
            'Build the packaged desktop app',
            'Capture the Fermenter build receipt',
            'Measure the packaged app',
            'Prove the agent workspace in the packaged app',
            'Upload the measurement record',
            'Upload the agent workspace proof record',
            'Prove Fermenter in the packaged app',
            'Upload the Fermenter proof record',
            'Prove premium editor mounts in the packaged app',
            'Upload the premium editor proof record',
            'Prove premium editor workspace in the packaged app',
            'Upload the premium editor workspace proof record',
            'Observe Grand Boule output audition in the packaged app',
            'Upload the Grand Boule output audition record',
            'Compare the Grand Boule BlackHole capture buffer',
            'Upload the Grand Boule buffer comparison record',
            'Observe Crumbs Sampler in the packaged app',
            'Upload the Crumbs Sampler record',
        ],
        'e2e-report': [...SETUP_PNPM_NODE, 'Download blob reports', 'Merge into one report', 'Upload report'],
        'e2e-coverage': [
            ...BROWSER_SETUP,
            'Verify preinstalled browser runtime',
            'Run shard with coverage',
            'Upload coverage records',
        ],
        'e2e-coverage-map': [
            ...SETUP_PNPM_NODE,
            'Download coverage records',
            'Build the coverage map',
            'Upload the coverage map',
        ],
        codeql: ['Checkout', 'Initialise CodeQL', 'Analyse'],
        secrets: [
            'Checkout trusted scanner',
            'Checkout scan target',
            'Validate secret scanner positive control',
            'Scan history for secrets',
        ],
        'deploy-web': [
            'Require a validated revision of main',
            'Report the missing deployment credential',
            'Checkout the validated revision',
            'Enable Corepack',
            'Set up pnpm',
            'Set up Node',
            'Resolve the current production revision',
            'Report why nothing was deployed',
            'Install dependencies',
            'Link the Vercel CLI to the production project',
            'Build the validated revision',
            'Deploy the prebuilt revision',
            'Resolve the aliases of the deployment',
            'Assert cross-origin isolation on the deployment',
        ],
        'nightly-report': ['Checkout', 'Open or update the nightly failure issue'],
    },
};

// Every step condition in the registered workflows, keyed by file, job, and step
// name. A step condition is legitimate only when it is one of these exact,
// individually pinned exceptions — the shard-failure reporters, the blob
// uploads that must outlive their shard, and the deploy legs already pinned
// beside the job that owns them. An `if` anywhere else retires a proof by
// flipping the condition while every other pin stays green.
export type ConditionalStepPin = Readonly<{
    workflow: string;
    job: string;
    step: string;
    condition: string;
}>;

const SHARD_FAIL = "${{ !cancelled() && steps.run_shard.outcome == 'failure' }}";
const BLOB_UPLOAD = '${{ !cancelled() }}';
const ALWAYS = 'always()';
const ALWAYS_EXPRESSION = '${{ always() }}';
const WASM_SELECT = "steps.plan.outputs.selected == 'true'";
const DEPLOY_CRED = "env.DEPLOY_CREDENTIAL_PRESENT == 'true'";
const DEPLOY_RUN = `${DEPLOY_CRED} && steps.production.outputs.deploy == 'true'`;
const DEPLOY_SKIP = `${DEPLOY_CRED} && steps.production.outputs.deploy != 'true'`;
const DEPLOY_NO_CRED = "env.DEPLOY_CREDENTIAL_PRESENT != 'true'";
const PRODUCT_SCOPE = "needs.decide.outputs.tooling != 'true'";

const FERMENTER_ADMISSION =
    "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && steps.build-packaged-app.outcome == 'success' }}";
const FERMENTER_UPLOAD_ADMISSION =
    "${{ !cancelled() && (steps.prove-fermenter.outcome == 'success' || steps.prove-fermenter.outcome == 'failure') }}";

function pin(workflow: string, job: string, step: string, condition: string): ConditionalStepPin {
    return { workflow, job, step, condition };
}

export const CONDITIONAL_STEP_ALLOWLIST: readonly ConditionalStepPin[] = [
    ...[
        'Install Linux audio and display prerequisites',
        'Launch the AppImage payload under Xvfb and scan the fixture',
    ].map((step) => pin('desktop-package-smoke.yml', 'packages', step, "runner.os == 'Linux'")),
    pin(
        'desktop-package-smoke.yml',
        'packages',
        'Launch the macOS DMG or installed Windows package and scan the fixture',
        "runner.os != 'Linux'"
    ),
    pin(
        'desktop-package-smoke.yml',
        'packages',
        'Launch the extracted macOS ZIP and scan the fixture',
        "${{ !cancelled() && runner.os == 'macOS' && steps.build-packages.outcome == 'success' }}"
    ),
    pin(
        'desktop-package-smoke.yml',
        'packages',
        'Upload package smoke receipts',
        "${{ !cancelled() && steps.build-packages.outcome == 'success' }}"
    ),
    pin('validation.yml', 'native-macos', 'Upload native transport mutation evidence', ALWAYS_EXPRESSION),
    pin('validation.yml', 'static', 'List surviving processes', ALWAYS_EXPRESSION),
    pin('health-gates.yml', 'gate', 'Require selected checks to succeed', ALWAYS_EXPRESSION),
    pin('validation.yml', 'validation-gate', 'Require selected validation jobs to succeed', ALWAYS_EXPRESSION),
    pin('heavy-gates.yml', 'heavy-gate', 'Require selected browser jobs to succeed', ALWAYS_EXPRESSION),
    ...['Install pinned generation toolchain', 'Build and qualify complete artifact', 'Upload qualified artifact'].map(
        (step) => pin('wasm-artifacts.yml', 'build-artifacts', step, WASM_SELECT)
    ),
    pin(
        'validation.yml',
        'decide',
        'Retry changed-paths filter after a transient API failure',
        "steps.filter.outcome == 'failure'"
    ),
    pin('validation.yml', 'unit', 'Report shard failure', SHARD_FAIL),
    pin(
        'validation.yml',
        'unit-coverage',
        'Upload unit coverage report',
        "${{ !cancelled() && steps.enforce.outcome != 'skipped' }}"
    ),
    ...[
        'App types',
        'Test types',
        'End-to-end types',
        'Desktop shell types',
        'Command argument schemas',
        'Test collection scope',
        'Barrel mock coverage',
        'Device write boundary census',
    ].map((step) => pin('validation.yml', 'static', step, PRODUCT_SCOPE)),
    pin('heavy-gates.yml', 'e2e', 'Report shard failure', SHARD_FAIL),
    pin('heavy-gates.yml', 'e2e', 'Upload blob report', BLOB_UPLOAD),
    pin('heavy-gates.yml', 'browser-ai-webgpu', 'Upload Browser AI WebGPU diagnostics', ALWAYS_EXPRESSION),
    pin('nightly.yml', 'unit', 'Report shard failure', SHARD_FAIL),
    pin('nightly.yml', 'desktop-measure', 'Prove premium editor workspace in the packaged app', FERMENTER_ADMISSION),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Upload the premium editor workspace proof record',
        "${{ !cancelled() && (steps.prove-editor-workspace.outcome == 'success' || steps.prove-editor-workspace.outcome == 'failure') }}"
    ),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Observe Grand Boule output audition in the packaged app',
        FERMENTER_ADMISSION
    ),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Upload the Grand Boule output audition record',
        "${{ !cancelled() && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}"
    ),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Compare the Grand Boule BlackHole capture buffer',
        "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && github.run_attempt == '1' && steps.build-packaged-app.outcome == 'success' && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}"
    ),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Upload the Grand Boule buffer comparison record',
        "${{ !cancelled() && steps.compare-grand-boule-buffer.outcome == 'success' }}"
    ),
    pin('nightly.yml', 'desktop-measure', 'Observe Crumbs Sampler in the packaged app', FERMENTER_ADMISSION),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Upload the Crumbs Sampler record',
        "${{ !cancelled() && (steps.prove-crumbs-sampler.outcome == 'success' || steps.prove-crumbs-sampler.outcome == 'failure') }}"
    ),
    pin('nightly.yml', 'desktop-measure', 'Capture the Fermenter build receipt', FERMENTER_ADMISSION),
    pin('nightly.yml', 'desktop-measure', 'Prove Fermenter in the packaged app', FERMENTER_ADMISSION),
    pin('nightly.yml', 'desktop-measure', 'Upload the Fermenter proof record', FERMENTER_UPLOAD_ADMISSION),
    pin('nightly.yml', 'desktop-measure', 'Prove premium editor mounts in the packaged app', FERMENTER_ADMISSION),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Upload the premium editor proof record',
        "${{ !cancelled() && (steps.prove-premium-editors.outcome == 'success' || steps.prove-premium-editors.outcome == 'failure') }}"
    ),
    pin('nightly.yml', 'desktop-measure', 'Upload the measurement record', ALWAYS),
    pin(
        'nightly.yml',
        'desktop-measure',
        'Prove the agent workspace in the packaged app',
        "always() && steps.build-packaged-app.outcome == 'success'"
    ),
    pin('nightly.yml', 'desktop-measure', 'Upload the agent workspace proof record', ALWAYS),
    pin('nightly.yml', 'e2e', 'Report shard failure', SHARD_FAIL),
    pin('nightly.yml', 'e2e', 'Upload blob report', BLOB_UPLOAD),
    pin('nightly.yml', 'deploy-web', 'Report the missing deployment credential', DEPLOY_NO_CRED),
    ...[
        'Checkout the validated revision',
        'Enable Corepack',
        'Set up pnpm',
        'Set up Node',
        'Resolve the current production revision',
    ].map((step) => pin('nightly.yml', 'deploy-web', step, DEPLOY_CRED)),
    pin('nightly.yml', 'deploy-web', 'Report why nothing was deployed', DEPLOY_SKIP),
    ...[
        'Install dependencies',
        'Link the Vercel CLI to the production project',
        'Build the validated revision',
        'Deploy the prebuilt revision',
        'Resolve the aliases of the deployment',
        'Assert cross-origin isolation on the deployment',
    ].map((step) => pin('nightly.yml', 'deploy-web', step, DEPLOY_RUN)),
];

export type WorkflowSnapshot = Record<string, unknown>;

export function parseHealthGateWorkflows(repositoryRoot: string): WorkflowSnapshot {
    const snapshot: WorkflowSnapshot = {};
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const document = parseDocument(readFileSync(join(repositoryRoot, '.github/workflows', file), 'utf8'));
        if (document.errors.length > 0) {
            throw new Error(`${file} is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
        }
        snapshot[file] = document.toJS();
    }
    return snapshot;
}

export function readRecordedWorkflowSnapshot(repositoryRoot: string): WorkflowSnapshot {
    const parsed: unknown = JSON.parse(readFileSync(join(repositoryRoot, WORKFLOW_SNAPSHOT_PATH), 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new TypeError(`${WORKFLOW_SNAPSHOT_PATH} must be a mapping of workflow file to parsed workflow`);
    }
    return parsed as WorkflowSnapshot;
}

// GitHub runs every *.yml/*.yaml file in the directory, so the file SET is a
// dimension a fixed-file parse never reads: an unpinned workflow can mint a
// Gate check no pin reads, and a deleted one leaves the record pointing at a
// gate that no longer exists. Both directions refuse the drift, naming the
// file.
export function listWorkflowFiles(repositoryRoot: string): string[] {
    return readdirSync(join(repositoryRoot, '.github/workflows'))
        .filter((entry) => entry.endsWith('.yml') || entry.endsWith('.yaml'))
        .sort();
}

export function assertWorkflowFileInventory(recorded: WorkflowSnapshot, repositoryRoot: string): void {
    const pinned: unknown = recorded[WORKFLOW_FILE_INVENTORY_KEY];
    if (!Array.isArray(pinned) || pinned.some((entry) => typeof entry !== 'string')) {
        throw new TypeError(
            `${WORKFLOW_SNAPSHOT_PATH} must record ${WORKFLOW_FILE_INVENTORY_KEY} as a list of workflow file names`
        );
    }
    const pinnedFiles = pinned as string[];
    const liveFiles = listWorkflowFiles(repositoryRoot);
    for (const file of liveFiles) {
        if (!pinnedFiles.includes(file)) {
            throw new Error(
                `${file} is not in the recorded workflow file inventory: an unpinned workflow can mint a Gate check no pin reads. ` +
                    'If it is deliberate, regenerate the pin with `pnpm test:health-gates:record` and review the snapshot diff'
            );
        }
    }
    for (const file of pinnedFiles) {
        if (!liveFiles.includes(file)) {
            throw new Error(
                `${file} is pinned in the recorded workflow file inventory but missing from .github/workflows. ` +
                    'If the removal is deliberate, regenerate the pin with `pnpm test:health-gates:record` and review the snapshot diff'
            );
        }
    }
}

function firstDifference(recorded: unknown, fresh: unknown, path: string): string | undefined {
    if (recorded === null || fresh === null || typeof recorded !== 'object' || typeof fresh !== 'object') {
        return Object.is(recorded, fresh) ? undefined : path;
    }
    if (Array.isArray(recorded) || Array.isArray(fresh)) {
        if (!Array.isArray(recorded) || !Array.isArray(fresh) || recorded.length !== fresh.length) {
            return path;
        }
        for (let index = 0; index < recorded.length; index += 1) {
            const difference = firstDifference(recorded[index], fresh[index], `${path}.${index}`);
            if (difference !== undefined) {
                return difference;
            }
        }
        return undefined;
    }
    const recordedRecord = recorded as Record<string, unknown>;
    const freshRecord = fresh as Record<string, unknown>;
    const recordedKeys = Object.keys(recordedRecord);
    const freshKeys = Object.keys(freshRecord);
    if (recordedKeys.length !== freshKeys.length || recordedKeys.some((key, index) => key !== freshKeys[index])) {
        return path;
    }
    for (const key of recordedKeys) {
        const difference = firstDifference(recordedRecord[key], freshRecord[key], `${path}.${key}`);
        if (difference !== undefined) {
            return difference;
        }
    }
    return undefined;
}

export function assertWorkflowSnapshotMatch(recorded: WorkflowSnapshot, fresh: WorkflowSnapshot): void {
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const difference = firstDifference(recorded[file], fresh[file], file);
        if (difference !== undefined) {
            throw new Error(
                `${file} drifted from the recorded workflow snapshot at ${difference}. ` +
                    'If this workflow edit is deliberate, regenerate the pin with `pnpm test:health-gates:record` ' +
                    'and review the snapshot diff'
            );
        }
    }
}
