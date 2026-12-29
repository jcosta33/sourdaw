import { createHash } from 'node:crypto';

import {
    GRAND_BOULE_MEASUREMENT_SOURCE_DIRECTORIES,
    GRAND_BOULE_MEASUREMENT_SOURCE_FILES,
} from '../crates/daw-dsp/benches/wasm/measurementCensus.mjs';

import { wasmFreshnessTriggerPaths } from './hostedWasmWorkflowContract.ts';

type UnknownRecord = Record<string, unknown>;

export const HOSTED_QUANTUM_MEASUREMENT_WORKFLOW_FILE = 'quantum-measurements.yml';

const HARNESS_PATHS = [
    'crates/daw-dsp/benches/quantum-cost-table.json',
    'crates/daw-dsp/benches/quantum-cost-table.md',
    'crates/daw-dsp/benches/wasm/index.html',
    'crates/daw-dsp/benches/wasm/measurementCensus.d.mts',
    'crates/daw-dsp/benches/wasm/measurementCensus.mjs',
    'crates/daw-dsp/benches/wasm/renderTable.d.mts',
    'crates/daw-dsp/benches/wasm/renderTable.mjs',
    'crates/daw-dsp/benches/wasm/run.mjs',
    'crates/daw-dsp/benches/wasm/server.mjs',
    'crates/daw-dsp/benches/wasm/tickClock.js',
] as const;

const RUNTIME_PATHS = [
    'public/wasm/daw-dsp/daw_dsp_bg.wasm',
    'public/wasm/proof-chamber/proof_chamber_bg.wasm',
    'public/wasm/scoring/scoring_bg.wasm',
    'public/wasm/manifest.json',
    'src/modules/AudioEngine/wasm/daw_dsp.js',
    'src/modules/AudioEngine/wasm/proof_chamber.js',
    'src/modules/AudioEngine/wasm/scoring.js',
] as const;

const WORKFLOW_CONTRACT_PATHS = [
    '.github/workflows/quantum-measurements.yml',
    'package.json',
    'pnpm-lock.yaml',
    'scripts/aptWithoutMicrosoftFeed.sh',
    'scripts/checkReleaseInventory.ts',
    'scripts/release-inventory/contracts.ts',
    'scripts/release-inventory/ddsp.ts',
    'scripts/release-inventory/distribution-contracts.ts',
    'scripts/release-inventory/grand-boule-measurement.ts',
    'scripts/release-inventory/grand-boule-release.ts',
    'scripts/release-inventory/grand-boule.ts',
    'scripts/release-inventory/inventory.ts',
    'scripts/release-inventory/owner-icon-decoding.ts',
    'scripts/release-inventory/owner-visual-assets.ts',
    'scripts/release-inventory/repository-read.ts',
    'scripts/release-inventory/repository-snapshot.ts',
    'scripts/release-inventory/source-analysis.ts',
    'scripts/release-inventory/surfaces.ts',
    'scripts/release-inventory/wasm.ts',
    'scripts/healthGateWorkflowContract.ts',
    'scripts/hostedQuantumMeasurementWorkflowContract.ts',
    'scripts/recordHealthGateWorkflowSnapshot.ts',
    'scripts/test-health-gate-scripts.sh',
    'scripts/__tests__/healthGatesWorkflow.spec.ts',
    'scripts/__tests__/hostedQuantumMeasurementWorkflowContract.spec.ts',
    'scripts/__tests__/fixtures/health-gate-workflows.snapshot.json',
] as const;

export const HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS = Array.from(
    new Set([
        ...GRAND_BOULE_MEASUREMENT_SOURCE_FILES,
        ...GRAND_BOULE_MEASUREMENT_SOURCE_DIRECTORIES.map((path) => `${path}/**`),
        ...HARNESS_PATHS,
        ...RUNTIME_PATHS,
        ...WORKFLOW_CONTRACT_PATHS,
        ...wasmFreshnessTriggerPaths(),
    ])
).sort();

const EXPECTED_STEP_NAMES = [
    'Checkout workflow control',
    'Checkout WASM freshness control',
    'Checkout source head',
    'Set up pnpm',
    'Set up Node',
    'Install dependencies',
    'Install Google Chrome',
    'Verify committed WASM artifacts',
    'Verify exact clean source',
    'Resolve pinned WASM toolchain',
    'Restore pinned Rust toolchain',
    'Install the pinned Rust toolchain',
    'Add the WASM compilation target',
    'Install pinned wasm-pack',
    'Verify WASM artifact freshness',
    'Run full browser measurement',
    'Render measurement table',
    'Verify generated table',
    'Verify measurement admission',
    'Assemble qualified artifact',
    'Upload qualified artifact',
] as const;

const COMMAND_DIGESTS = {
    sourceAdmission: '3c0c24939d839589f5baa9e4bf4a01c99d8d633b9d9d23f4f711b786cd76ba49',
    measurement: '913b063f795ccfafb4da32276097196fbc169c26ad71c712fd41e37efaf4fe92',
    // The admission step carries the Grand Boule gate only. The whole-engine
    // capability gate stays on the recorded reference-machine table, enforced
    // by `pnpm test:release-inventory` in the nightly train and the release
    // proof (ADR 0038); this
    // workflow measures on a shared hosted runner whose fresh numbers cannot
    // host that comparison (issue #4076: ~250% of budget on every run since
    // 2026-09-09 versus 84-88% recorded).
    admission: '2c38b515189aa00511017d87d0ff4b7d11c00121e774bc6d0c4bb6b75a029455',
    assembly: '5bded47b1e78876ed27bd63d81a47a8a6576ca5f4658ef6ef82d32c069343ea3',
} as const;

function record(value: unknown, label: string): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as UnknownRecord;
}

function array(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array`);
    }
    return value;
}

function requireEqual(actual: unknown, expected: unknown, label: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(`Hosted quantum measurement workflow must retain ${label}`);
    }
}

function requireRunDigest(step: UnknownRecord, digest: string, label: string): void {
    const run = step.run;
    if (typeof run !== 'string' || createHash('sha256').update(run).digest('hex') !== digest) {
        throw new Error(`Hosted quantum measurement workflow must retain ${label}`);
    }
}

function assertStepIsBlocking(step: UnknownRecord): void {
    for (const key of ['if', 'continue-on-error']) {
        if (step[key] !== undefined) {
            throw new Error(`Hosted quantum measurement step ${String(step.name)} must be unconditional and blocking`);
        }
    }
}

// Playwright installs the Chrome channel as root: apt-get update, a curl
// download of the .deb, then apt-get install. A timeout owned by the runner
// user cannot signal that sudo'd tree, so the whole install runs in an owned
// root cgroup with one manager deadline. The install is forced because sudo's env_reset drops
// CI, and without CI or --force Playwright skips a channel the runner image
// already ships, leaving the image's older Chrome in place.
const CHROME_INSTALL_CAP_MINUTES = 5;
// The install script's apt runs read the runner's sources without the image's
// standalone Microsoft product feed, whose 403 fails `apt-get update` (#5359).
const APT_FEED_FILTER = 'bash scripts/aptWithoutMicrosoftFeed.sh';
const CHROME_INSTALL_COMMAND = `sudo env "PATH=$PATH" ${APT_FEED_FILTER} --deadline ${CHROME_INSTALL_CAP_MINUTES}m -- node_modules/.bin/playwright install --force chrome`;
const CHROME_INSTALL_RUN = `${CHROME_INSTALL_COMMAND}\n`;
// The step and job hold one manager deadline plus its drain allowance and the
// longest observed time of every other step.
const CHROME_INSTALL_WORST_CASE_SECONDS = CHROME_INSTALL_CAP_MINUTES * 60 + 15;
const CHROME_INSTALL_STEP_MINUTES = 20;
// Longest observed time of every step except the Chrome install, from 52
// successful runs between 2026-09-29 and 2026-10-09.
const NON_INSTALL_SECONDS = 423;
// The source-freshness admission runs the same rebuild-and-compare work as the
// standalone validation job, whose ceiling is 45 minutes. That work joins this
// job's Chrome and measurement budget, so the declared limit must include both.
const WASM_FRESHNESS_WORST_CASE_SECONDS = 45 * 60;
// The derived minimum is a floor only; the declared limit is also a ceiling, so
// raising the job toward GitHub's 360-minute default is a deliberate edit here
// and not a silent workflow change.
const MEASUREMENT_JOB_MINUTES = 60;

function assertBoundedChromeInstall(install: UnknownRecord): void {
    const run = install.run;
    if (typeof run !== 'string') {
        throw new TypeError('Hosted quantum measurement workflow must run one Chrome transaction');
    }
    if (!run.includes('playwright install --force chrome')) {
        throw new Error(
            'Hosted quantum measurement workflow must retain the forced Google Chrome install, since sudo drops CI and the runner image already ships Chrome'
        );
    }
    if (
        !run.includes(
            `${APT_FEED_FILTER} --deadline ${CHROME_INSTALL_CAP_MINUTES}m -- node_modules/.bin/playwright install --force chrome`
        )
    ) {
        throw new Error(
            'Hosted quantum measurement workflow must run the Google Chrome install through the Microsoft apt feed filter'
        );
    }
    if (!run.includes(CHROME_INSTALL_COMMAND)) {
        throw new Error(
            'Hosted quantum measurement workflow must retain the Google Chrome install under one root-side deadline'
        );
    }
    requireEqual(run, CHROME_INSTALL_RUN, 'the complete single Google Chrome transaction');
    const stepMinutes = install['timeout-minutes'];
    if (stepMinutes !== CHROME_INSTALL_STEP_MINUTES || stepMinutes * 60 <= CHROME_INSTALL_WORST_CASE_SECONDS) {
        throw new Error(
            `Hosted quantum measurement workflow must retain a ${CHROME_INSTALL_STEP_MINUTES} minute Google Chrome install step limit above its one timed-out transaction`
        );
    }
}

function assertMeasurementJobLimit(limit: unknown): void {
    const requiredMinutes = Math.ceil(
        (CHROME_INSTALL_WORST_CASE_SECONDS + NON_INSTALL_SECONDS + WASM_FRESHNESS_WORST_CASE_SECONDS) / 60
    );
    if (typeof limit !== 'number' || limit < requiredMinutes) {
        throw new Error(
            'Hosted quantum measurement workflow must have a job limit that holds one bounded Google Chrome transaction and its other steps'
        );
    }
    if (limit !== MEASUREMENT_JOB_MINUTES) {
        throw new Error(
            `Hosted quantum measurement workflow must keep its job limit at exactly ${MEASUREMENT_JOB_MINUTES} minutes`
        );
    }
}

function requireWorkingDirectory(step: UnknownRecord, expected: 'source' | undefined): void {
    const description =
        expected === undefined
            ? `no working-directory on ${String(step.name)}`
            : `working-directory: ${expected} on ${String(step.name)}`;
    requireEqual(step['working-directory'], expected, description);
}

function assertCheckout(named: (name: string) => UnknownRecord): void {
    const control = named('Checkout workflow control');
    requireWorkingDirectory(control, undefined);
    requireEqual(
        control.uses,
        'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
        'the pinned workflow control checkout action'
    );
    requireEqual(
        control.with,
        {
            ref: '${{ github.event.pull_request.base.sha }}',
            path: 'control',
            'fetch-depth': 1,
            'persist-credentials': false,
            'sparse-checkout': '/.github/actions/setup-pnpm/**\n/scripts/setupPnpm.ts\n',
            'sparse-checkout-cone-mode': false,
        },
        'the credentialless sparse base-branch workflow control checkout'
    );
    const freshness = named('Checkout WASM freshness control');
    requireWorkingDirectory(freshness, undefined);
    requireEqual(
        freshness.uses,
        'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
        'the pinned freshness control checkout action'
    );
    requireEqual(
        freshness.with,
        {
            ref: '${{ github.workflow_sha }}',
            path: 'freshness-control',
            'fetch-depth': 1,
            'persist-credentials': false,
            'sparse-checkout':
                '/scripts/wasmFreshness.ts\n/scripts/hostedWasmArtifacts.ts\n/scripts/hostedWasmSourceContext.ts\n/scripts/hostedWasmZip.ts\n/scripts/wasm-artifacts.ts\n/scripts/wasmToolchainPins.ts\n/scripts/workspaceManifestFingerprint.ts\n',
            'sparse-checkout-cone-mode': false,
        },
        'the credentialless sparse immutable workflow freshness checkout'
    );
    const checkout = named('Checkout source head');
    requireWorkingDirectory(checkout, undefined);
    requireEqual(
        checkout.uses,
        'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
        'the pinned checkout action'
    );
    requireEqual(
        checkout.with,
        {
            ref: '${{ github.event.pull_request.head.sha }}',
            path: 'source',
            'fetch-depth': 0,
            'persist-credentials': false,
        },
        'the credentialless exact PR head checkout into source with full history'
    );
}

function assertSetup(named: (name: string) => UnknownRecord): void {
    const pnpm = named('Set up pnpm');
    requireWorkingDirectory(pnpm, undefined);
    requireEqual(
        pnpm.uses,
        './control/.github/actions/setup-pnpm',
        'the verified native pnpm action from base control'
    );
    requireEqual(
        pnpm.with,
        { package_json_file: 'source/package.json' },
        'the source pnpm manifest selection for base control'
    );
    const node = named('Set up Node');
    requireWorkingDirectory(node, undefined);
    requireEqual(node.uses, 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1', 'the pinned Node action');
    requireEqual(record(node.with, 'Node setup')['node-version'], '26.15.1', 'Node 26.15.1');
    const install = named('Install dependencies');
    requireWorkingDirectory(install, 'source');
    requireEqual(
        install.run,
        'pnpm install --frozen-lockfile --ignore-scripts',
        'the frozen dependency installation without lifecycle scripts'
    );
    const chrome = named('Install Google Chrome');
    requireWorkingDirectory(chrome, 'source');
    assertBoundedChromeInstall(chrome);
}

function assertSourceAdmission(named: (name: string) => UnknownRecord): void {
    const source = named('Verify exact clean source');
    requireWorkingDirectory(source, 'source');
    requireEqual(source.shell, 'bash', 'the bash source verifier');
    requireRunDigest(source, COMMAND_DIGESTS.sourceAdmission, 'canonical exact-head and clean-tree admission');
    const wasm = named('Verify committed WASM artifacts');
    requireWorkingDirectory(wasm, 'source');
    requireEqual(wasm.run, 'pnpm wasm:verify', 'WASM artifact integrity verification, distinct from freshness');
}

function assertWasmFreshnessAdmission(named: (name: string) => UnknownRecord): void {
    const pins = named('Resolve pinned WASM toolchain');
    requireWorkingDirectory(pins, 'source');
    requireEqual(pins.id, 'wasm-pins', 'the pinned WASM toolchain outputs');
    requireEqual(pins.shell, 'bash', 'the bash WASM freshness pins');
    requireRunDigest(
        pins,
        '0f767d73a91c9c075a513e8957e7b14c4ef33c2b0cd7e9ddea9f55195e5b4ada',
        'the exact WASM freshness pins selector'
    );

    const restore = named('Restore pinned Rust toolchain');
    requireWorkingDirectory(restore, undefined);
    requireEqual(restore.id, 'pinned-toolchain', 'the pinned Rust toolchain restore outputs');
    requireEqual(
        restore.uses,
        'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
        'the pinned Rust toolchain cache restore action'
    );
    requireEqual(
        restore.with,
        {
            path: '~/.rustup/toolchains',
            key: "pinned-rust-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('source/rust-toolchain.toml') }}",
        },
        'the pinned Rust toolchain cache key for the source checkout'
    );

    const install = named('Install the pinned Rust toolchain');
    requireWorkingDirectory(install, 'source');
    requireEqual(
        install.run,
        'bash scripts/ensurePinnedRustToolchain.sh "${{ steps.pinned-toolchain.outputs.cache-hit }}"',
        'the pinned Rust toolchain installation for WASM freshness'
    );

    const addTarget = named('Add the WASM compilation target');
    requireWorkingDirectory(addTarget, 'source');
    requireEqual(
        addTarget.env,
        { RUST_TOOLCHAIN: '${{ steps.wasm-pins.outputs.rust-toolchain }}' },
        'the pinned Rust toolchain selection for the WASM compilation target'
    );
    requireEqual(
        addTarget.run,
        'rustup target add wasm32-unknown-unknown --toolchain "$RUST_TOOLCHAIN"',
        'the WASM compilation target'
    );

    const wasmPack = named('Install pinned wasm-pack');
    requireWorkingDirectory(wasmPack, 'source');
    requireEqual(
        wasmPack.env,
        { WASM_PACK_VERSION: '${{ steps.wasm-pins.outputs.wasm-pack }}' },
        'the pinned wasm-pack version'
    );
    requireEqual(
        wasmPack.run,
        'cargo install wasm-pack --version "$WASM_PACK_VERSION" --locked',
        'the pinned wasm-pack installation'
    );

    const check = named('Verify WASM artifact freshness');
    requireWorkingDirectory(check, 'source');
    requireEqual(check.shell, 'bash', 'the bash WASM freshness check');
    requireRunDigest(
        check,
        '6f1d3deb85741537c337e5e3fae02763895017799bab30f0dae3dbff6db90df1',
        'the exact WASM freshness check selector'
    );
    const expectedEnv = {
        BASE_SHA: '${{ github.event.pull_request.base.sha }}',
        HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
        WORKFLOW_SHA: '${{ github.workflow_sha }}',
    };
    requireEqual(pins.env, expectedEnv, 'the exact revisions for WASM toolchain lookup');
    requireEqual(check.env, expectedEnv, 'the exact revisions for WASM freshness admission');
}

function assertMeasurement(named: (name: string) => UnknownRecord): void {
    const measurement = named('Run full browser measurement');
    requireWorkingDirectory(measurement, 'source');
    requireEqual(measurement.shell, 'bash', 'the bash measurement runner');
    requireRunDigest(
        measurement,
        COMMAND_DIGESTS.measurement,
        'the full default measurement with fail-fast raw logging'
    );
    const render = named('Render measurement table');
    requireWorkingDirectory(render, 'source');
    requireEqual(render.run, 'node crates/daw-dsp/benches/wasm/renderTable.mjs', 'the complete table renderer');
    const verifyTable = named('Verify generated table');
    requireWorkingDirectory(verifyTable, 'source');
    requireEqual(
        verifyTable.run,
        'node crates/daw-dsp/benches/wasm/renderTable.mjs --check',
        'the rendered-table check'
    );
    const admission = named('Verify measurement admission');
    requireWorkingDirectory(admission, 'source');
    requireRunDigest(admission, COMMAND_DIGESTS.admission, 'the Grand Boule measurement admission gate');
}

function assertArtifact(named: (name: string) => UnknownRecord): void {
    const assembly = named('Assemble qualified artifact');
    requireWorkingDirectory(assembly, 'source');
    requireEqual(
        assembly.env,
        { ARTIFACT_DIRECTORY: '${{ runner.temp }}/qualified-quantum-measurement' },
        'the runner-private artifact directory'
    );
    requireRunDigest(
        assembly,
        COMMAND_DIGESTS.assembly,
        'the exact bounded data members, identity receipt, and content hashes'
    );
    const upload = named('Upload qualified artifact');
    requireWorkingDirectory(upload, undefined);
    requireEqual(
        upload.uses,
        'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
        'the pinned artifact uploader'
    );
    requireEqual(
        upload.with,
        {
            name: 'quantum-measurement-${{ github.event.pull_request.head.sha }}-${{ github.run_id }}-${{ github.run_attempt }}',
            path: '${{ runner.temp }}/qualified-quantum-measurement',
            'if-no-files-found': 'error',
            'retention-days': 1,
        },
        'the exact-head, run-bound qualified artifact upload'
    );
}

export function assertHostedQuantumMeasurementWorkflow(value: unknown): void {
    const workflow = record(value, 'Hosted quantum measurement workflow');
    const trigger = {
        pull_request: {
            branches: ['main'],
            types: ['opened', 'synchronize', 'reopened'],
            paths: HOSTED_QUANTUM_MEASUREMENT_TRIGGER_PATHS,
        },
    };
    const actualTrigger = structuredClone(record(workflow.on, 'workflow trigger'));
    const pullRequest = record(actualTrigger.pull_request, 'pull-request trigger');
    pullRequest.paths = array(pullRequest.paths, 'pull-request paths').map(String).sort();
    requireEqual(actualTrigger, trigger, 'the automatic source-complete pull-request trigger');
    requireEqual(workflow.permissions, { contents: 'read' }, 'read-only contents permission');
    requireEqual(
        workflow.concurrency,
        { group: 'quantum-measurements-${{ github.event.pull_request.number }}', 'cancel-in-progress': true },
        'per-pull-request cancellation of superseded runs'
    );

    const jobs = record(workflow.jobs, 'workflow jobs');
    requireEqual(Object.keys(jobs), ['measure'], 'one standalone producer job');
    const job = record(jobs.measure, 'measurement job');
    requireEqual(job.name, 'Measure browser audio quanta', 'a distinct non-Gate check name');
    requireEqual(job['runs-on'], 'ubuntu-latest', 'the standard Ubuntu runner');
    assertMeasurementJobLimit(job['timeout-minutes']);
    for (const key of ['permissions', 'if', 'continue-on-error', 'environment', 'uses', 'secrets']) {
        requireEqual(job[key], undefined, `no job-level ${key}`);
    }
    requireEqual(
        job.env,
        {
            MEASUREMENT_REPOSITORY: '${{ github.repository }}',
            MEASUREMENT_PR: '${{ github.event.pull_request.number }}',
            MEASUREMENT_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
            MEASUREMENT_RUN_ID: '${{ github.run_id }}',
            MEASUREMENT_RUN_ATTEMPT: '${{ github.run_attempt }}',
        },
        'the repository, pull request, head, run, and attempt identity'
    );
    const steps = array(job.steps, 'measurement steps').map((step) => record(step, 'measurement step'));
    requireEqual(
        steps.map((step) => step.name),
        EXPECTED_STEP_NAMES,
        'the complete ordered measurement and qualification steps'
    );
    for (const step of steps) {
        assertStepIsBlocking(step);
    }
    const named = (name: string): UnknownRecord => {
        const step = steps.find((candidate) => candidate.name === name);
        if (step === undefined) {
            throw new Error(`Missing hosted quantum measurement step ${name}`);
        }
        return step;
    };
    assertCheckout(named);
    assertSetup(named);
    assertSourceAdmission(named);
    assertWasmFreshnessAdmission(named);
    assertMeasurement(named);
    assertArtifact(named);
}
