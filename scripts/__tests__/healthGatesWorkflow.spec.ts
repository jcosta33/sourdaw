import { spawn, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from 'node:child_process';
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, extname, join, matchesGlob, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';

import {
    getBrowserAiWebGpuHardwareRequirement,
    probeBrowserWebGpuHardwareInPage,
    requireBrowserWebGpuHardware,
} from '../../tests/e2e/browserAiHardware';
import browserAiWebGpuAdmissionConfig from '../../tests/e2e/browserAiWebGpuAdmission.playwright.config';
import { COLD_FIRST_PAINT_TIMEOUT_MS } from '../../tests/e2e/coldFirstPaintBudget';
import { assertDeployWebBuildRun, assertDeployWebJobNoVercelPull } from '../deployWebWorkflowContract';
import {
    assertWorkflowFileInventory,
    assertWorkflowSnapshotMatch,
    CONDITIONAL_STEP_ALLOWLIST,
    type ConditionalStepPin,
    HEALTH_GATE_WORKFLOW_FILES,
    parseHealthGateWorkflows,
    readRecordedWorkflowSnapshot,
    SHARD_MATRIX_JOBS,
    STEP_INVENTORY,
} from '../healthGateWorkflowContract';
import { assertHostedQuantumMeasurementWorkflow } from '../hostedQuantumMeasurementWorkflowContract';
import { assertHostedWasmWorkflow } from '../hostedWasmWorkflowContract';
import {
    assertLedgerMeasurementOutsideGate,
    assertLedgerMeasurementWorkflow,
    assertSetupPnpmActionCacheFree,
    LEDGER_CONSISTENCY_SPECS,
    LEDGER_MEASUREMENT_JOB_NAME,
    LEDGER_READERS,
    type LedgerReader,
} from '../ledgerMeasurementWorkflowContract';
import { LINT_LEDGER_FILES } from '../lintLedgerCrossing';
import { parsePnpmLock } from '../pnpmLock';
import { selectValidationPlan } from '../prValidationScope';
import { assertPullRequestGateWorkflows } from '../pullRequestGateWorkflowContract';
import { assertJobLevelPermissions, assertWorkflowSecuritySurface } from '../workflowSecuritySurfaceContract';

import { hasLiveMember, killGroup, spawnBoundedSync } from './helpers/boundedProcessTree.ts';

/**
 * Ceiling for one child process tree. A guard that hangs fails within this
 * bound with an error naming its command. A spawn-heavy case sets its own
 * timeout to its spawn count times this ceiling (a comment on the case states
 * both), so a loaded machine slows the case without failing it. Tree kill and
 * pipe handling: ./helpers/boundedProcessTree.ts.
 */
const SPAWN_CEILING_MS = 10_000;

function spawnSync(
    command: string,
    args: readonly string[],
    options: SpawnSyncOptionsWithStringEncoding
): SpawnSyncReturns<string> {
    return spawnBoundedSync(command, args, options, SPAWN_CEILING_MS);
}

type UnknownRecord = Record<string, unknown>;
type JobResult = 'cancelled' | 'failure' | 'skipped' | 'success';

const HEAVY_OUTPUT_REFERENCE = '${{ steps.scope.outputs.heavy }}';
const FORCED_SCOPE_OUTPUTS = {
    heavy: 'true',
    rust: 'true',
    server: 'true',
    e2e: 'true',
    web: 'true',
    code: 'true',
};
const SCOPE_OUTPUT_REFERENCES = {
    heavy: '${{ steps.scope.outputs.heavy }}',
    rust: '${{ steps.scope.outputs.rust }}',
    server: '${{ steps.scope.outputs.server }}',
    e2e: '${{ steps.scope.outputs.e2e }}',
    web: '${{ steps.scope.outputs.web }}',
    code: '${{ steps.scope.outputs.code }}',
    tooling: '${{ steps.scope.outputs.tooling }}',
    guard: '${{ steps.scope.outputs.guard }}',
};
const CODE_CONDITION = "needs.decide.outputs.code == 'true'";
// Every Gate member reading a pull request keys off the payload, never the event name.
const PULL_REQUEST_PAYLOAD_CONDITION = 'github.event.pull_request != null';
const INSTALL_DRAIN_SECONDS = 15;
// Every remaining root apt route must retain the signed-source filter.
const APT_FEED_FILTER = 'bash scripts/aptWithoutMicrosoftFeed.sh';
const PLAYWRIGHT_IMAGE_DIGEST = 'sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579';
const BROWSER_RUNTIME_STEP = 'Verify preinstalled browser runtime';
// The ALSA headers are one small apt install, but `apt-get update` is the slow
// part on a slow mirror, so the single transaction carries the same 8 minute
// manager deadline as the browser dependency install.
const ALSA_ATTEMPT_CAP_MINUTES = 8;
const FILTERED_ALSA_INSTALL = `${APT_FEED_FILTER} --deadline 8m -- bash -c 'apt-get update && apt-get install -y libasound2-dev'`;
const ALSA_INSTALL_COMMAND = `sudo env "PATH=$PATH" ${FILTERED_ALSA_INSTALL}`;
const ALSA_INSTALL_WORST_CASE_SECONDS = ALSA_ATTEMPT_CAP_MINUTES * 60 + INSTALL_DRAIN_SECONDS;
const E2E_JOB_MINUTES = 75;
const PULL_REQUEST_CONCURRENCY_GROUP = 'health-gates-${{ github.event.pull_request.number }}';
const PULL_REQUEST_CONCURRENCY_CANCELLATION = true;
// A cancelled upstream job must still reach the required assertion. GitHub
// accepts skipped required checks, so the summary and its sole step use always().
const GATE_CONDITION = '${{ always() }}';
const INTERMEDIATE_GATE_CONDITION = '${{ !cancelled() }}';
const HEALTH_GATES_TRIGGERS = ['pull_request'] as const;
const NIGHTLY_TRIGGERS = ['schedule', 'workflow_dispatch'] as const;
const VALIDATION_TRIGGERS = ['workflow_call'] as const;
const VALIDATION_CALL = './.github/workflows/validation.yml';
const REQUIRED_CHECK_NAME = 'Gate';
const NIGHTLY_CRON = '23 3 * * *';
const NIGHTLY_CONCURRENCY_GROUP = 'nightly-${{ github.run_id }}';
const NIGHTLY_HEAVY_CONDITION = "needs.decide.outputs.heavy == 'true'";
const NIGHTLY_E2E_WIRING = {
    needs: 'decide',
    if: "needs.decide.outputs.heavy == 'true' && needs.decide.outputs.e2e == 'true'",
} as const;
const NIGHTLY_BROWSER_AI_WEBGPU_CONDITION =
    "needs.decide.outputs.heavy == 'true' && needs.decide.outputs.e2e == 'true'";
const NATIVE_PARITY_JOB = 'native-parity';
const NATIVE_PARITY_JOB_NAME = 'Native parity (macOS)';
const NATIVE_PARITY_RUNNER = 'macos-latest';
// Parity breaks from either side of the seam: the Rust renderer the addon
// exposes, or the TypeScript that produces the graph it renders.
const NATIVE_PARITY_CONDITION = "(needs.decide.outputs.rust == 'true' || needs.decide.outputs.web == 'true')";
const NATIVE_PARITY_BUILD_STEP = 'Build the native addon';
const NATIVE_PARITY_ADDON_STEP = 'Require the built addon the parity specs probe for';
const NATIVE_PARITY_RUN_STEP = 'Run the addon parity specs';
const NATIVE_ADDON_BUILD_COMMAND = 'node scripts/buildNativeAddon.ts';
// The single path every addon-loading spec probes with `existsSync` to choose
// between running and skipping. Requiring it after the build is what turns the
// silent hosted skip this leg exists to end into a failure — so the presence
// step is executed below against a tree with and without this file, never read
// for a substring: a body that merely names the path and exits 0 reads exactly
// like a working guard.
const NATIVE_ADDON_ARTIFACT = 'crates/sourdaw-native/sourdaw-native.node';
// What makes a spec addon-loading. Discovered rather than listed: a fourth
// such spec added without this leg would otherwise skip on every hosted run
// forever, and a written list is exactly what nobody updates.
const NATIVE_ADDON_IMPORT = 'NATIVE_ADDON_FILE';
// The cargo registry index cache layer keys its archive per job: the two
// native macOS jobs consult different index entries, so a key shared across
// jobs lets whichever job's post-save ran first fix the archived index for
// both (#5094, #5136). The recorded snapshot re-records in lockstep with the
// workflow it pins, so this scoping is asserted against the parsed workflow
// itself, never against the fixture alone.
const CARGO_INDEX_KEY_PREFIX = 'cargo-index-';
const CACHE_ACTION_USES_PREFIX = 'actions/cache@';
const JOB_SCOPE_EXPRESSION = '${{ github.job }}';
const CARGO_DEPENDENCY_KEY =
    "cargo-deps-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml') }}";
// The native-crate layers key per job: their graph adds the crates only
// sourdaw-native reaches, so the `rust` job's archive under a shared key would
// read as an exact hit while missing them and fail the offline build.
const NATIVE_CRATE_DEPENDENCY_KEY =
    "cargo-deps-v1-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml') }}";
// The validation leg runs the sequencer-bound tests the hosted kernel cannot,
// under a generic kernel in a guest; the seed only builds, so it stops before.
const NATIVE_LINUX_GUEST_TEST_STEP = 'Test the ALSA sequencer paths under the generic kernel';
const NATIVE_LINUX_GUEST_STEPS = [
    'Prepare sequencer guest tools',
    'Install sequencer guest tools',
    'Fetch a generic kernel with the ALSA sequencer',
    'Unpack the verified guest kernel',
    'Enable KVM for the sequencer guest',
    NATIVE_LINUX_GUEST_TEST_STEP,
];
const NATIVE_CRATE_LINT_RUN = 'cargo clippy --package sourdaw-native --all-targets --features napi-addon';
const WINDOWS_AUDIO_CRATE_LINT_RUN =
    'cargo clippy --package daw-engine --package daw-plugin-host --package sourdaw-harness-fx --all-targets --all-features';
const WINDOWS_PLUGIN_HOST_TEST_RUN = 'cargo test --locked --package daw-plugin-host --all-features';
const HOSTED_INSTALLER_SYSTEMD_STEP = 'Hosted installer systemd proof';
const HOSTED_INSTALLER_SYSTEMD_RUN = 'pnpm test:run scripts/__tests__/hostedAptInstall.spec.ts --maxWorkers=2';
const SIZE_BASELINE_BASE_STEP = 'Resolve the Nightly size baseline base';
const SIZE_BASELINE_BASE_STEP_ID = 'size-baseline-base';
const SIZE_BASELINE_BASE_REFERENCE = '${{ steps.size-baseline-base.outputs.base }}';
const SIZE_BASELINE_STEP = 'Size baseline only shrinks';
const SIZE_BASELINE_RUN = 'node scripts/checkSizeBaselineShrinks.ts';
const SIZE_BASELINE_BASE_RUN = [
    'set -euo pipefail',
    'git fetch --no-tags --no-recurse-submodules origin +refs/heads/main:refs/remotes/origin/main',
    'head=$(git rev-parse --verify HEAD^{commit})',
    'base=$(git merge-base HEAD refs/remotes/origin/main)',
    'if [ "$base" = "$head" ]; then',
    "  base=$(git rev-parse --verify --quiet 'HEAD^1^{commit}')",
    'fi',
    'test -n "$base"',
    'test "$base" != "$head"',
    'git merge-base --is-ancestor "$base" HEAD',
    'printf \'base=%s\\n\' "$base" >> "$GITHUB_OUTPUT"',
    '',
].join('\n');
const CARGO_INDEX_KEY =
    "cargo-index-v2-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml') }}";
const CARGO_INDEX_RESTORE = 'cargo-index-v2-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-\n';
const CARGO_DEPENDENCY_PATH = '~/.cargo/registry\n~/.cargo/git\n';
const CARGO_OFFLINE_EXACT = "${{ steps.cargo-deps.outputs.cache-hit == 'true' && 'true' || 'false' }}";
const NATIVE_OFFLINE_EXACT =
    "${{ steps.rust-cache.outputs.cache-hit == 'true' && steps.cargo-index.outputs.cache-hit == 'true' && 'true' || 'false' }}";
const PNPM_SETUP_STEP = 'Set up pnpm';
const NODE_SETUP_STEP = 'Set up Node';
const PULL_REQUEST_EXCLUDED_JOBS = [
    'e2e',
    'e2e-report',
    'browser-ai-webgpu',
    'secrets',
    'deploy-web',
    'nightly-report',
] as const;
const DEPENDENCY_REVIEW_ACTION = 'actions/dependency-review-action@a1d282b36b6f3519aa1f3fc636f609c47dddb294';
const TRUSTED_SCANNER_REF = '${{ github.event.pull_request.base.sha || github.sha }}';
const SCAN_TARGET_REF = '${{ github.event.pull_request.head.sha || github.sha }}';
const TOKEN_REFERENCE = /GITHUB_TOKEN|GH_TOKEN|github\.token|\$\{\{\s*secrets\./i;
const BROWSER_AI_WEBGPU_JOB = 'browser-ai-webgpu';
const BROWSER_AI_WEBGPU_JOB_NAME = 'Browser AI WebGPU admission';
const BROWSER_AI_WEBGPU_RUNNER = 'macos-15';
const BROWSER_AI_WEBGPU_SCRIPT_NAME = 'test:e2e:browser-ai-webgpu-admission';
const BROWSER_AI_WEBGPU_COMMAND = 'pnpm test:e2e:browser-ai-webgpu-admission';
const BROWSER_AI_WEBGPU_GLOBAL_TIMEOUT_MS = 19 * 60_000;
// Four admission tests run serially, each bounded at 180 seconds.
const BROWSER_AI_WEBGPU_TESTS_MS = 4 * 180_000;
// Dev-server start, two browser launches and teardown need this much beyond
// the cold warmup and the tests.
const BROWSER_AI_WEBGPU_RUN_OVERHEAD_MS = 2 * 60_000;
const BROWSER_AI_WEBGPU_PACKAGE_SCRIPT =
    'playwright test --config tests/e2e/browserAiWebGpuAdmission.playwright.config.ts';
// Exact, ordered, and length-checked. This leg is the only runner that reaches
// the admitted side of AI availability — the general matrix has no adapter — so
// a spec missing from this list has no runner that executes its admitted
// assertions, and a dropped entry retires that proof without failing anything.
const BROWSER_AI_WEBGPU_TEST_MATCH = ['browserAiWebGpuAdmission.spec.ts', 'browserAiAdmittedPresentation.spec.ts'];
const BROWSER_AI_WEBGPU_ORIGIN = 'http://localhost:5188';
const BROWSER_AI_WEBGPU_SERVER_COMMAND = 'node scripts/e2eDevServer.ts --browser-ai-admission';
const BROWSER_AI_WEBGPU_GLOBAL_SETUP = './firstPaintWarmup.ts';
const GATE_MEMBERS = ['scope', 'validation'] as const;
// Exact and ordered. `Gate` is a required status check, so a leg dropped from
// this lane stops deciding merges while every check still reads green.
const VALIDATION_JOBS = [
    'decide',
    'static',
    'lint',
    'boundaries',
    'tooling-unit',
    'build',
    'rust',
    'native-macos',
    'native-windows',
    'native-linux',
    'native-windows-crate',
    'guard-storage-macos',
    'dependency-review',
    'pr-secrets',
    'validation-gate',
] as const;
const DEPLOY_WEB_JOB = 'deploy-web';
const DEPLOY_WEB_JOB_NAME = 'Daily web deploy';
// A dispatch runs on whichever ref the person firing it chose, so the branch
// constraint has to live here for every honest path. A dispatched *copy* of
// this workflow carries its own condition; the environment's branch policy is
// what binds that one, and no test in this repository can observe it.
const DEPLOY_WEB_CONDITION =
    "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')";
const DEPLOY_WEB_CONCURRENCY_GROUP = 'deploy-web-production';
const DEPLOY_WEB_GUARD_STEP = 'Require a validated revision of main';
const DEPLOY_WEB_RESOLVE_STEP = 'Resolve the current production revision';
const DEPLOY_WEB_CREDENTIAL_REPORT_STEP = 'Report the missing deployment credential';
const DEPLOY_WEB_SKIP_REPORT_STEP = 'Report why nothing was deployed';
// Arming the leg takes all four, and the fourth is the one a reader forgets.
const DEPLOY_ARMING_PRECONDITIONS = [
    'VERCEL_TOKEN',
    'VERCEL_ORG_ID',
    'VERCEL_PROJECT_ID',
    'deployment branch policy limited to `main`',
] as const;
const DEPLOYMENT_URL_REFERENCE = '${{ steps.deployment.outputs.url }}';
// Standard Protection restricts every generated deployment URL behind Vercel
// Authentication, so the deployment URL redirects to the vercel.com login page
// and only the aliases the deployment took are public. The isolation
// assertion therefore reads the aliases, and the deployment URL is what the
// step that resolves them reads.
const DEPLOYMENT_ALIASES_REFERENCE = '${{ steps.aliases.outputs.aliases }}';
const DEPLOY_WEB_ALIAS_STEP = 'Resolve the aliases of the deployment';
const DEPLOY_WEB_ISOLATION_STEP = 'Assert cross-origin isolation on the deployment';
const DEPLOY_WEB_ISOLATION_SCRIPT = 'scripts/assert-deployment-isolation.sh';
const VERCEL_TOKEN_REFERENCE = '${{ secrets.VERCEL_TOKEN }}';
const VERCEL_ORG_ID_REFERENCE = '${{ secrets.VERCEL_ORG_ID }}';
const VERCEL_PROJECT_ID_REFERENCE = '${{ secrets.VERCEL_PROJECT_ID }}';
const VERCEL_CLI_STEPS = ['Deploy the prebuilt revision'] as const;
const VERCEL_PULL_STEP = 'Pull the production environment';
const VERCEL_LINK_STEP = 'Link the Vercel CLI to the production project';
// Every leg that validates the web artifact. The Rust workspace leg is one
// of them: it is the only test of daw-dsp, daw-wasm-decoder, proof-chamber
// and scoring, which ship in the web bundle as the committed
// `public/wasm/*` packages. The native macOS and Windows legs validate the
// desktop shell instead, which this deployment does not ship, so their
// failures must not freeze it. The collaboration-server leg (#3516) stays
// out for the same reason: the bundle ships nothing from `server/`.
const DEPLOY_WEB_NEEDS = [
    'static',
    'lint',
    'boundaries',
    'unit',
    'unit-coverage',
    'build',
    'rust',
    'e2e',
    'browser-ai-webgpu',
    'codeql',
    'secrets',
] as const;
// Every leg a scheduled run performs, in the workflow's own order. The deploy
// deliberately does not wait for the native legs or the collaboration server
// (DEPLOY_WEB_NEEDS), but the reporter observes the whole train: a native or
// server failure must still file the issue.
const NIGHTLY_REPORT_NEEDS = [
    'static',
    'lint',
    'boundaries',
    'unit',
    'unit-coverage',
    'build',
    'rust',
    'collab-server',
    'native-macos',
    'native-parity',
    'native-windows',
    'native-linux',
    'native-windows-crate',
    'guard-storage-macos',
    'desktop-measure',
    'e2e',
    'e2e-report',
    'browser-ai-webgpu',
    'codeql',
    'secrets',
    DEPLOY_WEB_JOB,
] as const;
const DEPLOY_CREDENTIAL_REFERENCE = "${{ secrets.VERCEL_TOKEN != '' }}";
const DEPLOY_CREDENTIAL_CONDITION = "env.DEPLOY_CREDENTIAL_PRESENT == 'true'";
const DEPLOY_CHANGED_REVISION_CONDITION = `${DEPLOY_CREDENTIAL_CONDITION} && steps.production.outputs.deploy == 'true'`;
// Everything that reads or spends the deployment credential runs on its
// presence alone; the production-revision step decides for everything after
// it, and its `deploy` output is empty when it never ran.
const DEPLOY_CREDENTIAL_GATED_STEPS = [
    'Checkout the validated revision',
    'Enable Corepack',
    PNPM_SETUP_STEP,
    NODE_SETUP_STEP,
    DEPLOY_WEB_RESOLVE_STEP,
] as const;
const DEPLOY_REVISION_GATED_STEPS = [
    'Install dependencies',
    'Link the Vercel CLI to the production project',
    'Build the validated revision',
    'Deploy the prebuilt revision',
    DEPLOY_WEB_ALIAS_STEP,
    DEPLOY_WEB_ISOLATION_STEP,
] as const;
const DEPLOY_ENVIRONMENT = { name: 'Production', url: DEPLOYMENT_URL_REFERENCE } as const;
const VERCEL_CLI_PIN = /^vercel@\d+\.\d+\.\d+$/u;
// A daily web deployment carries no release identity: nothing here may write a
// version, a tag, a GitHub Release or a changelog entry.
const RELEASE_SIDE_EFFECTS = [
    /git tag/u,
    /gh release/u,
    /CHANGELOG/u,
    /npm version/u,
    /pnpm version/u,
    /release:propose/u,
    /release:cut/u,
] as const;
// The Nightly unit suite is the only hosted application unit matrix.
const SUITE_JOB_WIRING: Record<string, Readonly<{ workflow: 'nightly'; needs?: string; if: string }>> = {
    unit: {
        workflow: 'nightly',
        needs: 'decide',
        if: "needs.decide.outputs.web == 'true'",
    },
};
// The four scope conditions no other pin reads. Each is the whole definition
// of when its job may legitimately skip: widening one runs the leg where it
// proves nothing, and narrowing or dropping one retires the proof while every
// other pin stays green.
const BUILD_CONDITION = "(needs.decide.outputs.web == 'true')";
const RUST_CONDITION = "(needs.decide.outputs.rust == 'true' || needs.decide.outputs.server == 'true')";
const NATIVE_MACOS_CONDITION = "(needs.decide.outputs.rust == 'true')";
const NATIVE_WINDOWS_CONDITION = "(needs.decide.outputs.rust == 'true')";
const NATIVE_LINUX_CONDITION = "(needs.decide.outputs.rust == 'true')";
const NATIVE_WINDOWS_CRATE_CONDITION = "(needs.decide.outputs.rust == 'true')";
// The nightly split its combined Rust job along the deploy seam (#3516): the
// crate leg keeps the `rust` scope alone because the crates it tests ship in
// the web bundle, and the collaboration-server leg answers to the `server`
// scope alone because the bundle ships nothing from `server/`. Each gate is
// its own script, so the legs can no longer fail for each other's reasons.
const NIGHTLY_RUST_JOB = 'rust';
const NIGHTLY_RUST_CONDITION = "needs.decide.outputs.rust == 'true'";
const NIGHTLY_RUST_GATE_STEP = 'Rust workspace health gates';
const NIGHTLY_RUST_GATE_COMMAND = 'sh scripts/health-gates-rust.sh';
const COLLAB_SERVER_JOB = 'collab-server';
const COLLAB_SERVER_JOB_NAME = 'Collaboration server';
const COLLAB_SERVER_CONDITION = "needs.decide.outputs.server == 'true'";
const COLLAB_SERVER_GATE_STEP = 'Collaboration server health gates';
const COLLAB_SERVER_GATE_COMMAND = 'sh scripts/health-gates-server.sh';
// The failed shard is already fatal, so these reporters are the one reason a
// step may carry a condition at all; `!cancelled()` replaces the implicit
// `success()` that would skip the annotation over the very failure it names.
const E2E_BLOB_UPLOAD_CONDITION = '${{ !cancelled() }}';
// The decide job's changed-paths filter lists a pull request's files through
// the GitHub REST API without a checkout, and that API intermittently
// answers 500 (#3592). The first attempt may fail softly so the retry step can
// re-run the identical filter; `Resolve scope` coalesces the retry's verdicts
// first and refuses an empty one, so a persistent API failure fails the job
// instead of reading as an all-false scope that silently skips every lane.
const PATHS_FILTER_ACTION = 'dorny/paths-filter@ceb8a2b8f2d89434be7ff52d3de7ec3738c5cc9d';
const PATHS_FILTER_FIRST_ATTEMPT_STEP = 'Filter changed paths';
const PATHS_FILTER_RETRY_STEP = 'Retry changed-paths filter after a transient API failure';
const PATHS_FILTER_RETRY_CONDITION = "steps.filter.outcome == 'failure'";
const PATHS_FILTER_BACKOFF_STEP = 'Wait before retrying the changed-paths filter';
const PATHS_FILTER_BACKOFF_RUN = 'sleep 60';
// The split's two gate scripts must stay claimed by the decide scopes. The
// rust filter's claim of the server script dates from the combined gate; the
// split added the rust script beside it. A gate script no scope claims is
// invisible to the classifier — `unclassified` subtracts `scripts/**` — so a
// pull request touching only that script resolves rust=false and the changed
// crate gate first meets a real toolchain on the nightly, after merge.
const SERVER_GATE_SCRIPT = 'scripts/health-gates-server.sh';
const RUST_GATE_SCRIPT = 'scripts/health-gates-rust.sh';
const GUARD_STORAGE_MACOS_JOB = 'guard-storage-macos';
const GUARD_STORAGE_MACOS_JOB_NAME = 'Guard storage census (macOS)';
const GUARD_STORAGE_MACOS_CONDITION = "(needs.decide.outputs.guard == 'true')";
const GUARD_STORAGE_MACOS_RUNNER = 'macos-latest';
const GUARD_STORAGE_MACOS_TIMEOUT_MINUTES = 20;
const GUARD_STORAGE_MACOS_STEP = 'Run guard storage census specs';
const GUARD_STORAGE_MACOS_SPEC = 'scripts/__tests__/resourceGuardStorage.spec.ts';
const GUARD_STORAGE_MACOS_RUN = `pnpm test:run ${GUARD_STORAGE_MACOS_SPEC}`;
// vite.config.ts stays directly listed in guard:; its unused plugin, WASM and
// sharding imports are excluded here because guard-storage-macos neither builds
// nor sets PR_UNIT_COVERAGE_SHARD_ENV, and static/tooling-unit/build load it.
const GUARD_STORAGE_MACOS_CLOSURE_SEEDS = [
    GUARD_STORAGE_MACOS_SPEC,
    'scripts/runVitestZeroTestGuard.ts',
    'scripts/vitestProgressReporter.ts',
    'scripts/vitestProgressSetup.ts',
    'src/setupTests.ts',
] as const;
const PATHS_FILTER_VERDICT_ENV: ReadonlyArray<readonly [string, string]> = [
    ['RUST', 'rust'],
    ['SERVER', 'server'],
    ['E2E', 'e2e'],
    ['WEB', 'web'],
    ['GUARD', 'guard'],
    ['UNCLASSIFIED', 'unclassified'],
];
const FERMENTER_CAPTURE = 'Capture the Fermenter build receipt';
const FERMENTER_PROOF = 'Prove Fermenter in the packaged app';
const FERMENTER_UPLOAD = 'Upload the Fermenter proof record';
const PREMIUM_EDITOR_PROOF = 'Prove premium editor mounts in the packaged app';
const PREMIUM_EDITOR_UPLOAD = 'Upload the premium editor proof record';
const EDITOR_WORKSPACE_PROOF = 'Prove premium editor workspace in the packaged app';
const EDITOR_WORKSPACE_UPLOAD = 'Upload the premium editor workspace proof record';
const GRAND_BOULE_COMPARISON = 'Compare the Grand Boule BlackHole capture buffer';
const GRAND_BOULE_COMPARISON_UPLOAD = 'Upload the Grand Boule buffer comparison record';
// The first filter attempt defers to the retry; Resolve scope fails when neither
// attempt produced verdicts, so the softened step does not hide a failure. The
// static job's closing process listing is a diagnostic that proves nothing.
type SoftenedStepPin = Readonly<{ workflow: string; job: string; step: string }>;
const CONTINUE_ON_ERROR_STEP_PINS: readonly SoftenedStepPin[] = [
    { workflow: 'validation.yml', job: 'decide', step: PATHS_FILTER_FIRST_ATTEMPT_STEP },
    { workflow: 'validation.yml', job: 'static', step: 'List surviving processes' },
    ...[
        FERMENTER_CAPTURE,
        FERMENTER_PROOF,
        FERMENTER_UPLOAD,
        PREMIUM_EDITOR_PROOF,
        PREMIUM_EDITOR_UPLOAD,
        EDITOR_WORKSPACE_PROOF,
        EDITOR_WORKSPACE_UPLOAD,
        'Observe Grand Boule output audition in the packaged app',
        'Upload the Grand Boule output audition record',
        GRAND_BOULE_COMPARISON,
        GRAND_BOULE_COMPARISON_UPLOAD,
        'Observe Crumbs Sampler in the packaged app',
        'Upload the Crumbs Sampler record',
        'Diagnose the Grand Boule reference across Core Audio',
        'Upload the Grand Boule reference witness record',
    ].map((step) => ({
        workflow: 'nightly.yml',
        job: 'desktop-measure',
        step,
    })),
];
// A setup-node cache step may soften because its failure only costs the
// cache; the cap keeps a refused restore inside the deliberate 5-minute step cap.
const CACHE_RESTORE_STEP_MAX_MINUTES = 5;
// A softened shard step reports a failing suite as a passing required check.
const SUITE_SHARD_STEP = 'Run shard';
// The census walks production sources once per train, outside the unit shards,
// so it never inherits their accumulated jsdom/module load debt. A softened
// census step reports green while the device-write-boundary proof decides nothing.
const DEVICE_WRITE_BOUNDARY_CENSUS_STEP = 'Device write boundary census';
const DEVICE_WRITE_BOUNDARY_CENSUS_RUN =
    'pnpm test:run src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const parsedPackageManifest: unknown = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'));
const packageManifest = asRecord(parsedPackageManifest, 'package manifest');
const lockfile = parsePnpmLock(readFileSync(join(repositoryRoot, 'pnpm-lock.yaml'), 'utf8')).application;
const browserAiWebGpuConfig = asRecord(browserAiWebGpuAdmissionConfig, 'Browser AI WebGPU config');
function loadWorkflow(fileName: string): { document: ReturnType<typeof parseDocument>; parsed: UnknownRecord } {
    const document = parseDocument(readFileSync(join(repositoryRoot, '.github/workflows', fileName), 'utf8'));
    if (document.errors.length > 0) {
        throw new Error(`${fileName} is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`);
    }
    return { document, parsed: asRecord(document.toJS(), fileName) };
}

function loadCompositeActions(rootDir: string): Record<string, UnknownRecord> {
    const actionsDir = join(rootDir, '.github/actions');
    const actions: Record<string, UnknownRecord> = {};
    const visit = (dir: string, prefix: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const fullPath = join(dir, entry.name);
            const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules') {
                    continue;
                }
                visit(fullPath, relPath);
                continue;
            }
            if (!entry.isFile() || (entry.name !== 'action.yml' && entry.name !== 'action.yaml')) {
                continue;
            }
            const label = `.github/actions/${relPath}`;
            const document = parseDocument(readFileSync(fullPath, 'utf8'));
            if (document.errors.length > 0) {
                throw new Error(
                    `${label} is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`
                );
            }
            actions[relPath] = asRecord(document.toJS(), label);
        }
    };
    visit(actionsDir, '');
    if (!Object.hasOwn(actions, 'setup-pnpm/action.yml')) {
        throw new Error('.github/actions/setup-pnpm/action.yml must exist');
    }
    return actions;
}

const compositeActions = loadCompositeActions(repositoryRoot);

const isolationScriptSource = readFileSync(join(repositoryRoot, DEPLOY_WEB_ISOLATION_SCRIPT), 'utf8');

const { document: workflowDocument, parsed: workflow } = loadWorkflow('health-gates.yml');
const { parsed: validationWorkflow } = loadWorkflow('validation.yml');
const { parsed: cargoDependencySeed } = loadWorkflow('cargo-dependency-seed.yml');
const { parsed: guestKernelCache } = loadWorkflow('guest-kernel-cache.yml');
const { document: nightlyDocument, parsed: nightly } = loadWorkflow('nightly.yml');
const { parsed: nightlyEvidenceReporter } = loadWorkflow('nightly-evidence-report.yml');
const { parsed: hostedQuantumMeasurement } = loadWorkflow('quantum-measurements.yml');
const { parsed: hostedWasm } = loadWorkflow('wasm-artifacts.yml');
const { parsed: desktopPackageSmoke } = loadWorkflow('desktop-package-smoke.yml');
const { parsed: ledgerMeasurement } = loadWorkflow('ledger-measurement.yml');
const parsedVercelConfig: unknown = JSON.parse(readFileSync(join(repositoryRoot, 'vercel.json'), 'utf8'));
const vercelConfig = asRecord(parsedVercelConfig, 'Vercel configuration');

function asRecord(value: unknown, label: string): UnknownRecord {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return value as UnknownRecord;
}

function recordAt(record: UnknownRecord, key: string): UnknownRecord {
    return asRecord(record[key], key);
}

function arrayAt(record: UnknownRecord, key: string): unknown[] {
    const value = record[key];
    if (!Array.isArray(value)) {
        throw new TypeError(`${key} must be an array`);
    }
    return value;
}

function stringAt(record: UnknownRecord, key: string): string {
    const value = record[key];
    if (typeof value !== 'string') {
        throw new TypeError(`${key} must be a string`);
    }
    return value;
}

function jobAt(candidate: UnknownRecord, name: string): UnknownRecord {
    return recordAt(recordAt(candidate, 'jobs'), name);
}

function stepNamed(owner: UnknownRecord, name: string): UnknownRecord {
    const step = arrayAt(owner, 'steps').find((candidate: unknown) => asRecord(candidate, 'step').name === name);
    if (step === undefined) {
        throw new Error(`missing workflow step: ${name}`);
    }
    return asRecord(step, name);
}

function assertConcurrencyContract(candidate: UnknownRecord): void {
    const concurrency = recordAt(candidate, 'concurrency');
    if (concurrency.group !== PULL_REQUEST_CONCURRENCY_GROUP) {
        throw new Error('workflow must group runs by pull request or ref');
    }
    if (concurrency['cancel-in-progress'] !== PULL_REQUEST_CONCURRENCY_CANCELLATION) {
        throw new Error('only a newer pull-request run may cancel in-progress work');
    }
}

function assertWorkflowPermissions(candidate: UnknownRecord): void {
    const permissions = recordAt(candidate, 'permissions');
    if (permissions.contents !== 'read' || permissions['pull-requests'] !== 'read') {
        throw new Error('workflow must grant only read access to contents and pull requests');
    }
    if (Object.keys(permissions).length !== 2) {
        throw new Error('workflow permissions must not exceed path-filter requirements');
    }
}

function assertRequiredScopePlan(candidate: UnknownRecord): void {
    const scope = jobAt(candidate, 'scope');
    const outputs = recordAt(scope, 'outputs');
    for (const name of ['profile', 'lint']) {
        if (outputs[name] !== `\${{ steps.plan.outputs.${name} }}`) {
            throw new Error(`required scope must export ${name} from its plan`);
        }
    }
    if (Object.keys(outputs).length !== 2) {
        throw new Error('required scope must export exactly the selected checks');
    }
    const checkout = recordAt(stepNamed(scope, 'Checkout'), 'with');
    if (checkout['fetch-depth'] !== 2 || checkout['persist-credentials'] !== false) {
        throw new Error('required scope must bootstrap depth-2 checkout without persisted credentials');
    }
    const fetchHistory = stepNamed(scope, 'Fetch planning history');
    const fetchHistoryRun = typeof fetchHistory.run === 'string' ? fetchHistory.run : '';
    const fetchHistoryEnv = recordAt(fetchHistory, 'env');
    if (
        fetchHistory.if !== undefined ||
        fetchHistory['continue-on-error'] !== undefined ||
        fetchHistory['timeout-minutes'] !== 4 ||
        fetchHistoryEnv.BASE_SHA !== '${{ github.event.pull_request.base.sha }}' ||
        fetchHistoryEnv.HEAD_SHA !== '${{ github.event.pull_request.head.sha }}' ||
        !fetchHistoryRun.includes('http.lowSpeedLimit=1000') ||
        !fetchHistoryRun.includes('http.lowSpeedTime=60') ||
        !fetchHistoryRun.includes('--no-tags') ||
        !fetchHistoryRun.includes('--no-recurse-submodules') ||
        !fetchHistoryRun.includes('merge-base')
    ) {
        throw new Error(
            'required scope must block on bounded planning-history fetch using immutable revisions and ancestry checks'
        );
    }
    if (stepNamed(scope, 'Enable Corepack').run !== 'corepack enable') {
        throw new Error('required scope must enable the pinned package manager');
    }
    const pnpm = stepNamed(scope, 'Set up pnpm');
    if (
        typeof pnpm.uses !== 'string' ||
        pnpm.uses !== './.github/actions/setup-pnpm' ||
        recordAt(pnpm, 'with').package_json_file !== 'package.json'
    ) {
        throw new Error('required scope must install the repository package manager');
    }
    const node = recordAt(stepNamed(scope, 'Set up Node'), 'with');
    if (node['node-version'] !== '26.13.1' || node.cache !== 'pnpm') {
        throw new Error('required scope must use the pinned Node version');
    }
    if (stepNamed(scope, 'Install dependencies').run !== 'pnpm install --frozen-lockfile --ignore-scripts') {
        throw new Error('required scope must install pinned parser dependencies before planning');
    }
    const steps = scope.steps;
    const setupOrder = [
        'Checkout',
        'Fetch planning history',
        'Enable Corepack',
        'Set up pnpm',
        'Set up Node',
        'Install dependencies',
        'Check changed files early',
        'Plan affected checks',
    ];
    if (!Array.isArray(steps)) {
        throw new TypeError('required scope steps are missing');
    }
    const indexes = setupOrder.map((name) =>
        steps.findIndex((step: unknown) => asRecord(step, 'scope step').name === name)
    );
    const [checkoutIndex, fetchHistoryIndex] = indexes;
    if (checkoutIndex === undefined || fetchHistoryIndex === undefined || fetchHistoryIndex !== checkoutIndex + 1) {
        throw new Error('required scope must fetch planning history immediately after Checkout');
    }
    let previous = -1;
    for (const index of indexes) {
        if (index <= previous) {
            throw new Error('required scope must install dependencies before planning');
        }
        previous = index;
    }
    const preflight = stepNamed(scope, 'Check changed files early');
    if (
        preflight.run !== 'node scripts/prChangedFilePreflight.ts' ||
        preflight.if !== undefined ||
        preflight['continue-on-error'] !== undefined ||
        recordAt(preflight, 'env').BASE_SHA !== '${{ github.event.pull_request.base.sha }}' ||
        recordAt(preflight, 'env').HEAD_SHA !== '${{ github.event.pull_request.head.sha }}'
    ) {
        throw new Error('required scope must block on changed-file preflight using immutable revisions');
    }
    const plan = stepNamed(scope, 'Plan affected checks');
    if (
        plan.id !== 'plan' ||
        plan.run !== 'node scripts/prValidationScope.ts plan' ||
        recordAt(plan, 'env').BASE_SHA !== '${{ github.event.pull_request.base.sha }}' ||
        recordAt(plan, 'env').HEAD_SHA !== '${{ github.event.pull_request.head.sha }}'
    ) {
        throw new Error('required scope must plan from immutable base and head revisions');
    }
    const upload = recordAt(stepNamed(scope, 'Upload scope manifest'), 'with');
    if (upload.path !== 'pr-validation-scope.json' || upload['if-no-files-found'] !== 'error') {
        throw new Error('required scope must publish its manifest or fail');
    }
}

function runScopeScript(
    script: string,
    eventName: string,
    filters: Readonly<Record<string, string>> = {}
): UnknownRecord {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-health-scope-'));
    const outputPath = join(directory, 'github-output');
    try {
        const result = spawnSync('bash', ['-c', script], {
            cwd: directory,
            encoding: 'utf8',
            env: {
                ...process.env,
                EVENT: eventName,
                PROFILE: 'broad',
                MODE: 'full',
                RUST: 'false',
                SERVER: 'false',
                E2E: 'false',
                WEB: 'false',
                GUARD: 'false',
                UNCLASSIFIED: 'false',
                ...filters,
                GITHUB_OUTPUT: outputPath,
            },
            shell: false,
        });
        if (result.status !== 0) {
            throw new Error(`Resolve scope failed for ${eventName}: ${result.stderr}`);
        }
        return Object.fromEntries(
            readFileSync(outputPath, 'utf8')
                .trim()
                .split('\n')
                .map((line) => {
                    const separator = line.indexOf('=');
                    return [line.slice(0, separator), line.slice(separator + 1)];
                })
        );
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

function selectedPrValidationJobs(outputs: UnknownRecord, candidate: UnknownRecord = validationWorkflow): string[] {
    const code = outputs.code === 'true';
    const web = outputs.web === 'true';
    const rust = outputs.rust === 'true';
    const server = outputs.server === 'true';
    const tooling = outputs.tooling === 'true';
    const guard = outputs.guard === 'true';
    const selected: Record<string, boolean> = {
        [CODE_CONDITION]: code,
        [BUILD_CONDITION]: web,
        "needs.decide.outputs.tooling == 'true'": tooling,
        [RUST_CONDITION]: rust || server,
        [NATIVE_MACOS_CONDITION]: rust,
        [GUARD_STORAGE_MACOS_CONDITION]: guard,
        [PULL_REQUEST_PAYLOAD_CONDITION]: true,
    };
    return Object.entries(recordAt(candidate, 'jobs'))
        .filter(([id, value]) => {
            if (id === 'validation-gate') {
                return false;
            }
            const condition = asRecord(value, `validation job ${id}`).if;
            if (condition === undefined) {
                return true;
            }
            if (typeof condition !== 'string' || !(condition in selected)) {
                throw new Error(`Unrecognized validation job condition: ${id}: ${JSON.stringify(condition)}`);
            }
            return selected[condition];
        })
        .map(([id]) => id);
}

function assertScopeContract(candidate: UnknownRecord): string {
    const callerInputs = recordAt(recordAt(recordAt(candidate, 'on'), 'workflow_call'), 'inputs');
    if (JSON.stringify(Object.keys(callerInputs).sort()) !== JSON.stringify(['lint', 'profile'])) {
        throw new Error('shared validation must expose lint and affected profile inputs');
    }
    const decide = jobAt(candidate, 'decide');
    if (decide.if !== undefined) {
        throw new Error('decide must run for every pull request');
    }
    const outputs = recordAt(decide, 'outputs');
    for (const [name, reference] of Object.entries(SCOPE_OUTPUT_REFERENCES)) {
        if (outputs[name] !== reference) {
            throw new Error(`decide ${name} output must expose steps.scope.outputs.${name}`);
        }
    }
    // The decide outputs reach callers only through the `workflow_call` export
    // list: deleting one leaves a reusable caller with an empty output while
    // every pin above stays green. Pin the exact export set and forwarding value.
    const callerOutputs = recordAt(recordAt(recordAt(candidate, 'on'), 'workflow_call'), 'outputs');
    const exportedNames = Object.keys(callerOutputs).sort();
    if (JSON.stringify(exportedNames) !== JSON.stringify(Object.keys(SCOPE_OUTPUT_REFERENCES).sort())) {
        throw new Error('validation.yml must export exactly the eight scope outputs to its callers');
    }
    for (const name of exportedNames) {
        if (recordAt(callerOutputs, name).value !== `\${{ jobs.decide.outputs.${name} }}`) {
            throw new Error(`the ${name} caller output must forward jobs.decide.outputs.${name}`);
        }
    }
    const scope = stepNamed(decide, 'Resolve scope');
    if (scope.id !== 'scope') {
        throw new Error('Resolve scope must retain the scope step id');
    }
    if (recordAt(scope, 'env').PROFILE !== '${{ inputs.profile }}') {
        throw new Error('shared validation must consume the affected profile input');
    }
    return stringAt(scope, 'run');
}

function assertRepositoryIndependentScope(
    candidate: UnknownRecord,
    workflows: Readonly<Record<string, UnknownRecord>>
): void {
    const callers: string[] = [];
    for (const [file, workflow] of Object.entries(workflows)) {
        for (const value of Object.values(recordAt(workflow, 'jobs'))) {
            const job = asRecord(value, 'job');
            if (job.uses !== './.github/workflows/validation.yml') {
                continue;
            }
            callers.push(file);
            if (JSON.stringify(Object.keys(recordAt(workflow, 'on'))) !== JSON.stringify(['pull_request'])) {
                throw new Error(`${file} must call validation only on pull_request`);
            }
            const permissions = asRecord(job.permissions ?? workflow.permissions, 'caller permissions');
            if (permissions['pull-requests'] !== 'read') {
                throw new Error(`${file} must grant the changed-files API read permission`);
            }
        }
    }
    if (JSON.stringify(callers.sort()) !== JSON.stringify(['health-gates.yml'])) {
        throw new Error('repository-independent scope must account for every validation caller');
    }
    const decide = jobAt(candidate, 'decide');
    const steps = arrayAt(decide, 'steps').map((step) => asRecord(step, 'scope step'));
    if (
        JSON.stringify(steps.map((step) => step.name)) !==
        JSON.stringify([
            PATHS_FILTER_FIRST_ATTEMPT_STEP,
            PATHS_FILTER_BACKOFF_STEP,
            PATHS_FILTER_RETRY_STEP,
            'Resolve scope',
        ])
    ) {
        throw new Error('API-only scope must not acquire a repository checkout or extra step');
    }
    for (const step of [
        stepNamed(decide, PATHS_FILTER_FIRST_ATTEMPT_STEP),
        stepNamed(decide, PATHS_FILTER_RETRY_STEP),
    ]) {
        const options = recordAt(step, 'with');
        if (
            step.uses !== PATHS_FILTER_ACTION ||
            JSON.stringify(Object.keys(options).sort()) !== JSON.stringify(['filters', 'predicate-quantifier']) ||
            !stringAt(options, 'filters').includes('\n')
        ) {
            throw new Error(
                'both scope filters must use the pinned PR API path with its default token and inline filters'
            );
        }
    }
}

function scopeFilterPatternsFromStep(candidate: UnknownRecord, stepName: string, scope: string): string[] {
    const filterStep = stepNamed(jobAt(candidate, 'decide'), stepName);
    const options = recordAt(filterStep, 'with');
    if (options['predicate-quantifier'] !== 'some-with-excludes') {
        throw new Error('path filters must subtract negated patterns instead of matching on any one of them');
    }
    const filters = asRecord(parseDocument(stringAt(options, 'filters')).toJS(), 'path filters');
    return arrayAt(filters, scope).map(String);
}

function scopeFilterPatterns(candidate: UnknownRecord, scope: string): string[] {
    return scopeFilterPatternsFromStep(candidate, 'Filter changed paths', scope);
}

function unclassifiedPatterns(candidate: UnknownRecord): string[] {
    return scopeFilterPatterns(candidate, 'unclassified');
}

// The pinned paths-filter action matches hidden files with any wildcard;
// `matchesGlob` has no such option, so both sides spell the leading dot out.
function withVisibleDots(value: string): string {
    return value.replaceAll(/(^|\/)\./gu, '$1dot-');
}

// Evaluates whether `path` is claimed by `patterns` under the
// `some-with-excludes` rule `scopeFilterPatterns` requires: a plain pattern
// matches it and no negated pattern does.
function isClaimedByPatterns(path: string, patterns: readonly string[]): boolean {
    const matches = (candidate: string, pattern: string) =>
        matchesGlob(withVisibleDots(candidate), withVisibleDots(pattern));
    return (
        patterns.some((pattern) => !pattern.startsWith('!') && matches(path, pattern)) &&
        !patterns.some((pattern) => pattern.startsWith('!') && matches(path, pattern.slice(1)))
    );
}

// The verdicts `Resolve scope` reads for a pull request changing `paths`, under
// the `some-with-excludes` rule `scopeFilterPatterns` requires.
function pathFilterVerdicts(paths: readonly string[]): Record<string, string> {
    return Object.fromEntries(
        PATHS_FILTER_VERDICT_ENV.map(([variable, scope]) => {
            const patterns = scopeFilterPatterns(validationWorkflow, scope);
            const claimed = paths.some((path) => isClaimedByPatterns(path, patterns));
            return [variable, String(claimed)];
        })
    );
}

// A gate script no decide scope claims is invisible to the classifier, so a
// pull request whose diff touches only the Rust gate resolves rust=false, the
// PR-side rust job skips, and the changed crate gate is first exercised by
// the nightly after merge. Both claims are exact literal paths, so the match
// needs no glob semantics to prove. The retry step duplicates the first
// attempt's filters verbatim (pinned in assertDecideFilterRetryContract), so
// one claim here covers both filter steps.
function assertGateScriptScopeClaims(candidate: UnknownRecord): void {
    const rustPatterns = scopeFilterPatterns(candidate, 'rust');
    if (!rustPatterns.includes(RUST_GATE_SCRIPT) || !rustPatterns.includes(SERVER_GATE_SCRIPT)) {
        throw new Error('the rust scope must claim the rust and collaboration server gate scripts');
    }
    if (!scopeFilterPatterns(candidate, 'server').includes(SERVER_GATE_SCRIPT)) {
        throw new Error('the server scope must claim the collaboration server gate script');
    }
}

type CrateExternalAsset = Readonly<{
    path: string;
    isDirectory: boolean;
    sources: readonly string[];
}>;

type ExtractedStringLiteral = Readonly<{
    value: string;
    line: number;
}>;

const CRATE_ASSET_SCAN_EXTENSIONS = new Set(['.rs', '.mjs', '.js', '.ts', '.mts', '.cts']);

function isAsciiIdentChar(ch: string | undefined): boolean {
    return ch !== undefined && /[A-Za-z0-9_]/u.test(ch);
}

// Extracts string literals while skipping `//` and `/* ... */` comments outside
// strings (preserving `//` inside string literals such as URLs) and without
// treating Rust lifetimes (`'a`, `'static`) as string delimiters.
function extractStringLiterals(source: string, isRust: boolean): ExtractedStringLiteral[] {
    const literals: ExtractedStringLiteral[] = [];
    let i = 0;
    let line = 1;

    while (i < source.length) {
        const ch = source[i];
        const next = source[i + 1];

        if (ch === '\n') {
            line += 1;
            i += 1;
            continue;
        }

        if (ch === '/' && next === '/') {
            i += 2;
            while (i < source.length && source[i] !== '\n') {
                i += 1;
            }
            continue;
        }

        if (ch === '/' && next === '*') {
            i += 2;
            let depth = 1;
            while (i < source.length && depth > 0) {
                if (source[i] === '\n') {
                    line += 1;
                    i += 1;
                } else if (isRust && source[i] === '/' && source[i + 1] === '*') {
                    depth += 1;
                    i += 2;
                } else if (source[i] === '*' && source[i + 1] === '/') {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            continue;
        }

        if (isRust) {
            if ((ch === 'r' || (ch === 'b' && next === 'r')) && !isAsciiIdentChar(source[i - 1])) {
                let cursor = ch === 'b' ? i + 2 : i + 1;
                let hashes = 0;
                while (source[cursor] === '#') {
                    hashes += 1;
                    cursor += 1;
                }
                if (source[cursor] === '"') {
                    const startLine = line;
                    cursor += 1;
                    const valueStart = cursor;
                    const closer = `"${'#'.repeat(hashes)}`;
                    while (cursor < source.length && !source.startsWith(closer, cursor)) {
                        if (source[cursor] === '\n') {
                            line += 1;
                        }
                        cursor += 1;
                    }
                    literals.push({ value: source.slice(valueStart, cursor), line: startLine });
                    i = cursor + (source.startsWith(closer, cursor) ? closer.length : 0);
                    continue;
                }
            }

            if (ch === '"') {
                const startLine = line;
                i += 1;
                const valueStart = i;
                while (i < source.length && source[i] !== '"') {
                    if (source[i] === '\\' && i + 1 < source.length) {
                        if (source[i + 1] === '\n') {
                            line += 1;
                        }
                        i += 2;
                        continue;
                    }
                    if (source[i] === '\n') {
                        line += 1;
                    }
                    i += 1;
                }
                literals.push({ value: source.slice(valueStart, i), line: startLine });
                if (source[i] === '"') {
                    i += 1;
                }
                continue;
            }

            if (ch === "'") {
                if (next === '\\') {
                    let cursor = i + 2;
                    while (cursor < source.length && source[cursor] !== "'" && source[cursor] !== '\n') {
                        if (source[cursor] === '\\' && cursor + 1 < source.length) {
                            cursor += 2;
                            continue;
                        }
                        cursor += 1;
                    }
                    i = source[cursor] === "'" ? cursor + 1 : i + 1;
                    continue;
                }
                if (i + 2 < source.length && source[i + 2] === "'") {
                    i += 3;
                    continue;
                }
                // Rust lifetime (e.g. 'a, 'static), not a char literal.
                i += 1;
                continue;
            }

            i += 1;
            continue;
        }

        if (ch === '"' || ch === "'" || ch === '`') {
            const quote = ch;
            const startLine = line;
            i += 1;
            const valueStart = i;
            while (i < source.length && source[i] !== quote) {
                if (source[i] === '\\' && i + 1 < source.length) {
                    if (source[i + 1] === '\n') {
                        line += 1;
                    }
                    i += 2;
                    continue;
                }
                if (source[i] === '\n') {
                    line += 1;
                }
                i += 1;
            }
            const value = source.slice(valueStart, i);
            if (quote !== '`' || !value.includes('${')) {
                literals.push({ value, line: startLine });
            }
            if (source[i] === quote) {
                i += 1;
            }
            continue;
        }

        i += 1;
    }

    return literals;
}

function walkCrateSourceFiles(directory: string, files: string[]): void {
    if (!existsSync(directory)) {
        return;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const entryPath = join(directory, entry.name);
        if (entry.isDirectory()) {
            // crates/*/benches/ is driven by quantum-measurements.yml, not cargo test.
            if (entry.name === 'target' || entry.name === 'benches') {
                continue;
            }
            walkCrateSourceFiles(entryPath, files);
            continue;
        }
        if (entry.isFile() && CRATE_ASSET_SCAN_EXTENSIONS.has(extname(entry.name))) {
            files.push(entryPath);
        }
    }
}

function collectCrateExternalAssets(rootDir: string): CrateExternalAsset[] {
    const files: string[] = [];
    walkCrateSourceFiles(join(rootDir, 'crates'), files);

    const discovered = new Map<string, { isDirectory: boolean; sources: Set<string> }>();

    for (const filePath of files) {
        const repoRelFile = relative(rootDir, filePath).split(sep).join('/');
        const segments = repoRelFile.split('/');
        const crateName = segments[1];
        if (crateName === undefined) {
            continue;
        }
        const crateRoot = join(rootDir, 'crates', crateName);
        const source = readFileSync(filePath, 'utf8');
        const literals = extractStringLiterals(source, extname(filePath) === '.rs');

        for (const literal of literals) {
            const raw = literal.value;
            if (raw.includes('\n') || raw.includes('${')) {
                continue;
            }
            if (!raw.includes('src/') && !raw.includes('public/')) {
                continue;
            }

            const trimmed = raw.replace(/^\/+/, '');
            const candidates: string[] = [];
            if (trimmed.includes('../')) {
                candidates.push(resolve(dirname(filePath), trimmed), resolve(crateRoot, trimmed));
            } else if (trimmed.startsWith('src/') || trimmed.startsWith('public/')) {
                candidates.push(resolve(rootDir, trimmed));
            }

            for (const candidate of candidates) {
                if (!existsSync(candidate)) {
                    continue;
                }
                const rel = relative(rootDir, candidate).split(sep).join('/');
                if (rel.startsWith('..') || !(rel.startsWith('src/') || rel.startsWith('public/'))) {
                    continue;
                }
                const existing = discovered.get(rel);
                const citation = `${repoRelFile}:${literal.line}`;
                if (existing !== undefined) {
                    existing.sources.add(citation);
                } else {
                    discovered.set(rel, {
                        isDirectory: statSync(candidate).isDirectory(),
                        sources: new Set([citation]),
                    });
                }
            }
        }
    }

    return [...discovered.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([path, entry]) => ({
            path,
            isDirectory: entry.isDirectory,
            sources: [...entry.sources].sort(),
        }));
}

function assertCrateExternalPathsClaimedByRustFilter(candidate: UnknownRecord, rootDir: string): void {
    const rustPatterns = scopeFilterPatterns(candidate, 'rust');
    const uncovered = collectCrateExternalAssets(rootDir).filter((asset) => {
        const probe = asset.isDirectory ? `${asset.path}/__probe__` : asset.path;
        return !isClaimedByPatterns(probe, rustPatterns);
    });
    if (uncovered.length > 0) {
        const details = uncovered.map((asset) => `- ${asset.path} (read by ${asset.sources.join(', ')})`).join('\n');
        throw new Error(`the rust scope must claim every src/ or public/ asset read by crates/:\n${details}`);
    }
}

function assertUnclassifiedFallback(candidate: UnknownRecord): void {
    const patterns = unclassifiedPatterns(candidate);
    if (!patterns.includes('**')) {
        throw new Error('the unclassified filter must start from every changed path');
    }
    const exempt = patterns.filter((pattern) => pattern.startsWith('!'));
    const prose = exempt.filter((pattern) => pattern === '!docs/**' || pattern === '!*.md');
    if (prose.length !== 2) {
        throw new Error('documentation must be exempt from the unclassified fallback');
    }
    const metadata = exempt.find((pattern) => pattern.includes('.github'));
    if (metadata !== undefined) {
        throw new Error(`repository metadata is machine-read and must not be exempt: ${metadata}`);
    }
}

// The decide filter runs twice by design: a transient changed-files API
// failure must not fail the job, yet a persistent one must. The first attempt
// may fail softly only because the retry re-runs the identical filter, and
// `Resolve scope` coalesces the retry's verdicts first and refuses one neither
// attempt produced — drop any of those legs and an API outage either blocks
// Gate again or reads as an all-false scope that silently skips every lane.
function assertDecideFilterRetryContract(candidate: UnknownRecord): void {
    const decide = jobAt(candidate, 'decide');
    const firstAttempt = stepNamed(decide, PATHS_FILTER_FIRST_ATTEMPT_STEP);
    if (firstAttempt.id !== 'filter') {
        throw new Error('the first paths-filter attempt must retain the filter step id its retry keys on');
    }
    if (firstAttempt['continue-on-error'] !== true) {
        throw new Error(
            'the first paths-filter attempt must continue on error so its retry can absorb a transient API failure'
        );
    }
    if (firstAttempt.uses !== PATHS_FILTER_ACTION) {
        throw new Error('the first paths-filter attempt must stay on its pinned action revision');
    }
    const backoff = stepNamed(decide, PATHS_FILTER_BACKOFF_STEP);
    if (backoff.if !== PATHS_FILTER_RETRY_CONDITION) {
        throw new Error('the retry backoff must wait exactly when the first paths-filter attempt failed');
    }
    if (backoff.uses !== undefined || backoff.run !== PATHS_FILTER_BACKOFF_RUN) {
        throw new Error('the retry backoff must only wait long enough to outlast a short API outage');
    }
    const retry = stepNamed(decide, PATHS_FILTER_RETRY_STEP);
    const steps = arrayAt(decide, 'steps');
    if (steps.indexOf(retry) !== steps.indexOf(backoff) + 1) {
        throw new Error('the retry must run directly after its backoff');
    }
    if (retry.id !== 'filter-retry') {
        throw new Error(
            'the retry paths-filter attempt must retain the filter-retry step id the scope coalescing reads'
        );
    }
    if (retry.if !== PATHS_FILTER_RETRY_CONDITION) {
        throw new Error('the retry must run exactly when the first paths-filter attempt failed');
    }
    if (retry.uses !== PATHS_FILTER_ACTION) {
        throw new Error('the retry must pin the same paths-filter action revision as the first attempt');
    }
    if (JSON.stringify(retry.with) !== JSON.stringify(firstAttempt.with)) {
        throw new Error("the retry must duplicate the first attempt's filter options verbatim");
    }
    const scopeEnv = recordAt(stepNamed(decide, 'Resolve scope'), 'env');
    for (const [name, output] of PATHS_FILTER_VERDICT_ENV) {
        if (scopeEnv[name] !== `\${{ steps.filter-retry.outputs.${output} || steps.filter.outputs.${output} }}`) {
            throw new Error(`the ${name} verdict must coalesce the retry attempt before the first attempt`);
        }
    }
}

function assertProseSkippingJobs(candidate: UnknownRecord): void {
    for (const jobName of ['lint', 'boundaries']) {
        if (jobAt(candidate, jobName).if !== CODE_CONDITION) {
            throw new Error(`${jobName} must skip a head that carries only prose`);
        }
    }
    if (jobAt(candidate, 'static').if !== undefined) {
        throw new Error(
            'wasm freshness and the script contracts answer to prose-classified changes, so static must stay unconditional'
        );
    }
}

function assertContainerBrowserRuntime(job: UnknownRecord, label: string, jobMinutes: number): void {
    const importer = recordAt(recordAt(lockfile, 'importers'), '.');
    const version = stringAt(recordAt(recordAt(importer, 'devDependencies'), 'playwright'), 'version');
    const image = `mcr.microsoft.com/playwright:v${version}-noble@${PLAYWRIGHT_IMAGE_DIGEST}`;
    if (JSON.stringify(job.container) !== JSON.stringify({ image, options: '--init --ipc=host' })) {
        throw new Error(`${label} must use the locked Playwright image and digest without extra container authority`);
    }
    if (JSON.stringify(job.defaults) !== JSON.stringify({ run: { shell: 'bash' } })) {
        throw new Error(`${label} must preserve bash in its container`);
    }
    if (job['timeout-minutes'] !== jobMinutes) {
        throw new Error(`${label} must keep its job limit at exactly ${jobMinutes} minutes`);
    }
    const proof = stepNamed(job, BROWSER_RUNTIME_STEP);
    if (proof.run !== `node scripts/verifyPlaywrightRuntime.ts ${version}` || proof['timeout-minutes'] !== 2) {
        throw new Error(`${label} must launch and check the resolved browser within two minutes`);
    }
    const steps = arrayAt(job, 'steps').map((step) => asRecord(step, `${label} step`));
    for (const step of steps) {
        if (
            typeof step.run === 'string' &&
            /\bapt(?:-get)?\b|playwright\s+install|aptWithoutMicrosoftFeed|hostedAptInstall/.test(step.run)
        ) {
            throw new Error(`${label} must not acquire browser packages or binaries at runtime`);
        }
        if (step.shell !== undefined && step.shell !== 'bash') {
            throw new Error(`${label} must preserve bash in its container`);
        }
    }
    const run = stepNamed(job, 'Run shard');
    if (
        steps.indexOf(proof) !== steps.findIndex((step) => step.name === 'Install dependencies') + 1 ||
        steps.indexOf(run) !== steps.indexOf(proof) + 1 ||
        run.if !== undefined ||
        run['continue-on-error'] !== undefined ||
        proof.if !== undefined ||
        proof['continue-on-error'] !== undefined
    ) {
        throw new Error(
            `${label} must prove the runtime before running its browser tests without conditional admission`
        );
    }
}

// A hung apt never exits, so a retry loop alone never retries (#5072): every
// attempt carries a root-side deadline, the step a limit that holds all
// attempts plus backoff below its job's limit, and the loop ends in the exit
// that fails the step.
function assertBoundedAlsaInstall(job: UnknownRecord, label: string): void {
    const step = stepNamed(job, 'Install ALSA development headers');
    const run = stringAt(step, 'run');
    if (!run.includes(FILTERED_ALSA_INSTALL)) {
        throw new Error(`${label} must run the ALSA header install through the Microsoft apt feed filter`);
    }
    if (run !== `set -euo pipefail\n${ALSA_INSTALL_COMMAND}\n`) {
        throw new Error(`${label} must run one bounded ALSA transaction and propagate its failure`);
    }
    const stepTimeoutMinutes = step['timeout-minutes'];
    if (typeof stepTimeoutMinutes !== 'number' || stepTimeoutMinutes * 60 <= ALSA_INSTALL_WORST_CASE_SECONDS) {
        throw new Error(`${label} must carry a step limit that holds one bounded ALSA transaction`);
    }
    const jobTimeoutMinutes = job['timeout-minutes'];
    if (typeof jobTimeoutMinutes !== 'number' || stepTimeoutMinutes >= jobTimeoutMinutes) {
        throw new Error(`${label} must keep the ALSA step limit below its job limit`);
    }
}

function assertVerifiedPnpmCallers(candidate: UnknownRecord, control: boolean): number {
    let callers = 0;
    const jobs = recordAt(candidate, 'jobs');
    for (const [jobName, value] of Object.entries(jobs)) {
        const job = asRecord(value, 'pnpm caller job');
        if (!Array.isArray(job.steps)) {
            continue;
        }
        const steps = job.steps.map((step) => asRecord(step, 'pnpm caller step'));
        for (const [index, setup] of steps.entries()) {
            if (typeof setup.uses === 'string' && setup.uses.startsWith('pnpm/action-setup@')) {
                throw new Error(`${jobName} must use verified pnpm acquisition`);
            }
            if (setup.name !== PNPM_SETUP_STEP) {
                continue;
            }
            callers += 1;
            if (setup.uses !== (control ? './control/.github/actions/setup-pnpm' : './.github/actions/setup-pnpm')) {
                throw new Error(`${jobName} must use verified pnpm acquisition`);
            }
            const manifest = setup.with === undefined ? undefined : recordAt(setup, 'with').package_json_file;
            if (control ? manifest !== 'source/package.json' : manifest !== undefined && manifest !== 'package.json') {
                throw new Error(`${jobName} must select the source pnpm manifest`);
            }
            const node = steps[index + 1];
            if (node?.name !== NODE_SETUP_STEP || node.if !== setup.if) {
                throw new Error(`${jobName} must retain the later Node caller and its admission`);
            }
            const nodeVersion = recordAt(node, 'with')['node-version'];
            const selectedVersion =
                nodeVersion === '${{ env.NODE_VERSION }}' ? recordAt(candidate, 'env').NODE_VERSION : nodeVersion;
            if (selectedVersion !== '26.13.1') {
                throw new Error(`${jobName} later Node must match the verified bootstrap runtime`);
            }
            const checkout = steps
                .slice(0, index)
                .find((step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@'));
            if (!checkout) {
                throw new Error(`${jobName} must acquire its local setup action before execution`);
            }
        }
    }
    return callers;
}

function assertLintTimeBudgets(candidate: UnknownRecord): void {
    const lint = jobAt(candidate, 'lint');
    if (stepNamed(lint, 'Checkout')['timeout-minutes'] !== 10) {
        throw new Error('lint checkout must have a ten-minute timeout');
    }
    // The pnpm store restore is capped well below the other setup steps because
    // a refused restore falls through to the install step.
    if (stepNamed(lint, 'Set up Node')['timeout-minutes'] !== 3) {
        throw new Error('lint step Set up Node must have a three-minute timeout');
    }
    const prep = ['Set up pnpm', 'Install dependencies'];
    for (const name of prep) {
        if (stepNamed(lint, name)['timeout-minutes'] !== 5) {
            throw new Error(`lint step ${name} must have a five-minute timeout`);
        }
    }
    if (stepNamed(lint, 'Lint')['timeout-minutes'] !== 20) {
        throw new Error('lint execution must have a twenty-minute timeout');
    }
    const jobTimeout = lint['timeout-minutes'];
    const stepTotal = 10 + 3 + prep.length * 5 + 20;
    if (typeof jobTimeout !== 'number' || jobTimeout < stepTotal + 5 || jobTimeout > 50) {
        throw new Error('lint job must include five minutes for cleanup after all step budgets');
    }
}

function assertJobStepTimeouts(workflowFile: string, jobId: string, job: UnknownRecord): number {
    let stepTotal = 0;
    for (const step of jobSteps(workflowFile, jobId, job)) {
        const timeout = step['timeout-minutes'];
        if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
            throw new Error(
                `${workflowFile} job ${jobId} step ${String(step.name)} must declare a positive integer timeout-minutes`
            );
        }
        stepTotal += timeout;
    }
    return stepTotal;
}

function stepTimeoutMinutes(job: UnknownRecord, stepName: string): number {
    const timeout = stepNamed(job, stepName)['timeout-minutes'];
    if (typeof timeout !== 'number' || !Number.isSafeInteger(timeout) || timeout <= 0) {
        throw new TypeError(`${stepName} timeout-minutes must be a positive integer`);
    }
    return timeout;
}

function assertScopeTimeBudgets(candidate: UnknownRecord): void {
    const scopeJob = jobAt(candidate, 'scope');
    const stepTotal = assertJobStepTimeouts('health-gates.yml', 'scope', scopeJob);
    const checkoutStep = stepNamed(scopeJob, 'Checkout');
    if (stepTimeoutMinutes(scopeJob, 'Checkout') < 5) {
        throw new Error('scope checkout must declare timeout-minutes >= 5');
    }
    if (stepTimeoutMinutes(scopeJob, 'Fetch planning history') > 4) {
        throw new Error('Fetch planning history timeout-minutes must be <= 4');
    }
    const env = recordAt(checkoutStep, 'env');
    if (env.GIT_HTTP_LOW_SPEED_LIMIT !== '1000' || env.GIT_HTTP_LOW_SPEED_TIME !== '60') {
        throw new Error('scope checkout must configure low-speed transport limits');
    }
    if (stepTimeoutMinutes(scopeJob, 'Check changed files early') > 2) {
        throw new Error('Check changed files early timeout-minutes must be <= 2');
    }
    const jobTimeout = scopeJob['timeout-minutes'];
    if (typeof jobTimeout !== 'number' || !Number.isSafeInteger(jobTimeout) || jobTimeout < stepTotal + 4) {
        throw new Error('scope job must include >= 4 minutes of runner/cleanup headroom above step budgets');
    }
}

function assertDecideTimeBudgets(candidate: UnknownRecord): void {
    const decideJob = jobAt(candidate, 'decide');
    const stepTotal = assertJobStepTimeouts('validation.yml', 'decide', decideJob);
    if (stepTimeoutMinutes(decideJob, 'Filter changed paths') > 2) {
        throw new Error('Filter changed paths timeout-minutes must be <= 2');
    }
    if (stepTimeoutMinutes(decideJob, 'Retry changed-paths filter after a transient API failure') > 2) {
        throw new Error('Retry changed-paths filter timeout-minutes must be <= 2');
    }
    const jobTimeout = decideJob['timeout-minutes'];
    if (typeof jobTimeout !== 'number' || !Number.isSafeInteger(jobTimeout) || jobTimeout < stepTotal + 3) {
        throw new Error('decide job must include >= 3 minutes of runner headroom above step budgets');
    }
}

function fixtureGit(directory: string, args: string[]): string {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-C', directory, ...args], {
        encoding: 'utf8',
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    if (result.error || result.status !== 0) {
        throw new Error(`Git fixture ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
    }
    return result.stdout.trim();
}

type PrSecretHistoryFixture = { root: string; source: string; remote: string; base: string; head: string };

/**
 * Building the fixture repository costs about forty-five git processes, so the
 * cases that only read it share one build per file run. Each acquisition clones
 * into its own directory under the fixture root and never writes to the source
 * or the remote.
 */
let sharedPrSecretHistory: PrSecretHistoryFixture | undefined;

afterAll(() => {
    if (sharedPrSecretHistory) {
        rmSync(sharedPrSecretHistory.root, { recursive: true, force: true });
    }
});

function withPrSecretHistory(run: (fixture: PrSecretHistoryFixture) => void): void {
    sharedPrSecretHistory ??= buildPrSecretHistory();
    run(sharedPrSecretHistory);
}

function buildPrSecretHistory(): PrSecretHistoryFixture {
    const root = mkdtempSync(join(tmpdir(), 'sourdaw-pr-secret-history-'));
    const source = join(root, 'source');
    mkdirSync(source);
    try {
        const git = (...args: string[]) => fixtureGit(source, args);
        const commit = (name: string) => {
            git('add', '.');
            git(
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@example.invalid',
                '-c',
                'commit.gpgsign=false',
                'commit',
                '-m',
                name
            );
            return git('rev-parse', 'HEAD');
        };
        const credential = ['AKIA', 'QAZ2WSX3', 'EDC4RFV5'].join('');
        git('init', '--initial-branch=main');
        writeFileSync(join(source, 'excluded-common.txt'), `aws_access_key_id = "${credential}"\n`);
        writeFileSync(join(source, 'conflict.txt'), 'common\n');
        commit('common ancestor excluded by base');
        git('checkout', '-b', 'pr');
        writeFileSync(join(source, 'intermediate.txt'), `aws_access_key_id = "${credential}"\n`);
        commit('intermediate credential');
        git('rm', 'intermediate.txt');
        commit('remove intermediate credential');
        git('checkout', '-b', 'side');
        writeFileSync(join(source, 'side.txt'), `aws_access_key_id = "${credential}"\n`);
        writeFileSync(join(source, 'conflict.txt'), 'side\n');
        commit('side parent credential');
        git('checkout', 'pr');
        writeFileSync(join(source, 'conflict.txt'), 'pr\n');
        commit('other merge parent');
        const merge = spawnSync(
            'git',
            [
                '-C',
                source,
                '-c',
                'user.name=Fixture',
                '-c',
                'user.email=fixture@example.invalid',
                'merge',
                '--no-ff',
                '--no-commit',
                'side',
            ],
            { encoding: 'utf8' }
        );
        expect(merge.status).toBe(1);
        writeFileSync(join(source, 'conflict.txt'), `aws_access_key_id = "${credential}"\n`);
        const head = commit('merge resolution credential');
        git('checkout', 'main');
        writeFileSync(join(source, 'base-only.txt'), 'newer divergent base\n');
        const base = commit('pinned newer base');
        writeFileSync(join(source, 'moved-base.txt'), 'not the pinned base\n');
        commit('base branch moved');
        git('checkout', 'pr');
        writeFileSync(join(source, 'moved-head.txt'), 'not the pinned head\n');
        commit('head branch moved');
        git('checkout', '-b', 'unrelated', 'main');
        writeFileSync(join(source, 'unrelated.txt'), 'outside both pinned histories\n');
        commit('unrelated branch');
        git('tag', 'unrelated-tag');
        const remote = join(root, 'remote.git');
        git('clone', '--bare', source, remote);
        return { root, source, remote, base, head };
    } catch (error) {
        rmSync(root, { recursive: true, force: true });
        throw error;
    }
}

type GitFetchShim = {
    env: Record<string, string>;
    readFetchCalls: () => string[];
    cleanup: () => void;
};

function createGitFetchShim(failMode: 'none' | 'first' | 'all' | 'unshallow-then-fail-first'): GitFetchShim {
    const resolved = spawnSync('which', ['git'], { encoding: 'utf8', env: process.env });
    const realGit = resolved.stdout.trim();
    if (resolved.error || resolved.status !== 0 || realGit.length === 0) {
        throw new Error(`Unable to resolve git binary for shim: ${resolved.error?.message ?? resolved.stderr}`);
    }
    const dir = mkdtempSync(join(tmpdir(), 'sourdaw-git-fetch-shim-'));
    const logPath = join(dir, 'fetch.log');
    const shimPath = join(dir, 'git');
    writeFileSync(
        shimPath,
        [
            '#!/bin/sh',
            'set -eu',
            'is_fetch=false',
            'skip_next=false',
            'for arg in "$@"; do',
            '    if [ "$skip_next" = true ]; then',
            '        skip_next=false',
            '        continue',
            '    fi',
            '    case "$arg" in',
            '        -c|-C|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env|--attr-source)',
            '            skip_next=true',
            '            ;;',
            '        -*)',
            '            ;;',
            '        fetch)',
            '            is_fetch=true',
            '            break',
            '            ;;',
            '        *)',
            '            break',
            '            ;;',
            '    esac',
            'done',
            'if [ "$is_fetch" = true ]; then',
            '    printf "%s\\n" "$*" >> "$FETCH_LOG"',
            '    count=$(wc -l < "$FETCH_LOG" | tr -d " ")',
            '    if [ "${SHIM_FAIL_FETCH:-none}" = "all" ]; then',
            '        printf "fatal: simulated persistent fetch failure\\n" >&2',
            '        exit 128',
            '    fi',
            '    if [ "${SHIM_FAIL_FETCH:-none}" = "first" ] && [ "$count" -eq 1 ]; then',
            '        printf "fatal: simulated transient fetch failure\\n" >&2',
            '        exit 128',
            '    fi',
            '    if [ "${SHIM_FAIL_FETCH:-none}" = "unshallow-then-fail-first" ] && [ "$count" -eq 1 ]; then',
            '        if "$REAL_GIT" "$@"; then',
            '            printf "fatal: simulated failure after unshallow\\n" >&2',
            '            exit 128',
            '        else',
            '            exit $?',
            '        fi',
            '    fi',
            'fi',
            'exec "$REAL_GIT" "$@"',
            '',
        ].join('\n'),
        'utf8'
    );
    chmodSync(shimPath, 0o755);
    return {
        env: {
            PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
            FETCH_LOG: logPath,
            REAL_GIT: realGit,
            SHIM_FAIL_FETCH: failMode,
        },
        readFetchCalls: () => {
            if (!existsSync(logPath)) {
                return [];
            }
            const content = readFileSync(logPath, 'utf8').trim();
            return content.length === 0 ? [] : content.split('\n');
        },
        cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
}

function acquirePrSecretHistory(
    fixture: { root: string; remote: string; base: string; head: string },
    candidate: UnknownRecord,
    overrides: {
        base?: string;
        head?: string;
        run?: string;
        depth?: number;
        remoteUrl?: string;
        initialRefs?: readonly string[];
        checkoutRef?: string;
        env?: Readonly<Record<string, string>>;
    } = {}
) {
    const directory = mkdtempSync(join(fixture.root, 'target-'));
    const checkout = recordAt(stepNamed(jobAt(candidate, 'pr-secrets'), 'Checkout scan target'), 'with');
    const depth = overrides.depth ?? checkout['fetch-depth'];
    fixtureGit(directory, ['init', '--initial-branch=main']);
    fixtureGit(directory, ['remote', 'add', 'origin', pathToFileURL(fixture.remote).href]);
    // Mirror the pinned checkout action's depth-dependent refspec, using real Git transport.
    const refs =
        overrides.initialRefs ??
        (depth === 0
            ? ['+refs/heads/*:refs/remotes/origin/*', '+refs/tags/*:refs/tags/*']
            : [`--depth=${String(depth)}`, fixture.head]);
    fixtureGit(directory, ['fetch', '--no-tags', 'origin', ...refs]);
    fixtureGit(directory, ['checkout', '--detach', overrides.checkoutRef ?? fixture.head]);
    if (overrides.remoteUrl !== undefined) {
        fixtureGit(directory, ['remote', 'set-url', 'origin', overrides.remoteUrl]);
    }
    const script =
        overrides.run ?? stringAt(stepNamed(jobAt(candidate, 'pr-secrets'), 'Fetch immutable base SHA'), 'run');
    const result = spawnSync('bash', ['-c', script], {
        cwd: directory,
        encoding: 'utf8',
        env: {
            ...process.env,
            ...overrides.env,
            BASE_SHA: overrides.base ?? fixture.base,
            HEAD_SHA: overrides.head ?? fixture.head,
        },
    });
    return { directory, result };
}

function assertPullRequestSecretScan(candidate: UnknownRecord): void {
    const prSecrets = jobAt(candidate, 'pr-secrets');
    if (prSecrets.needs !== 'decide' || prSecrets.if !== PULL_REQUEST_PAYLOAD_CONDITION) {
        throw new Error('the pull-request secret scan must run on every run carrying a pull request');
    }
    if (TOKEN_REFERENCE.test(JSON.stringify(prSecrets))) {
        throw new Error('pull-request secret scan must not reference GitHub tokens or repository secrets');
    }
    const trustedScanner = recordAt(stepNamed(prSecrets, 'Checkout trusted scanner'), 'with');
    if (
        trustedScanner.ref !== '${{ github.event.pull_request.base.sha }}' ||
        trustedScanner.path !== 'trusted-scanner' ||
        trustedScanner['persist-credentials'] !== false ||
        trustedScanner['sparse-checkout'] !== '/.gitleaks.toml\n/.gitleaksignore\n' ||
        trustedScanner['sparse-checkout-cone-mode'] !== false
    ) {
        throw new Error('pull-request scanner config must come from the trusted base and retain no credentials');
    }
    // This job always carries a pull request, so its scan target pins the head
    // SHA outright rather than the history job's event-SHA fallback.
    const scanTarget = recordAt(stepNamed(prSecrets, 'Checkout scan target'), 'with');
    if (
        scanTarget.ref !== '${{ github.event.pull_request.head.sha }}' ||
        scanTarget.path !== 'scan-target' ||
        scanTarget['fetch-depth'] !== 1 ||
        scanTarget['persist-credentials'] !== false
    ) {
        throw new Error('pull-request scan target must bootstrap only the pinned head without credentials');
    }
    const scan = stringAt(stepNamed(prSecrets, 'Scan pull request diff for secrets'), 'run');
    if (!scan.includes('--log-opts="$BASE_SHA..$HEAD_SHA -m"')) {
        throw new Error('pull-request secret scan must scan the commits this head adds to its base');
    }
    if (!scan.includes('--ignore-gitleaks-allow')) {
        throw new Error('pull-request secret scan must reject head-authored gitleaks:allow annotations');
    }
    // The control proves detection survives head-authored suppression, so it
    // has to refuse those annotations on its own invocation too.
    if (
        !stringAt(stepNamed(prSecrets, 'Validate PR merge diff secret scanner'), 'run').includes(
            '--ignore-gitleaks-allow'
        )
    ) {
        throw new Error('merge-diff positive control must reject head-authored gitleaks:allow annotations');
    }
}

function assertNightlyScopeContract(candidate: UnknownRecord): string {
    const decide = jobAt(candidate, 'decide');
    if (decide.if !== undefined) {
        throw new Error('nightly decide must run on every scheduled and dispatched run');
    }
    const outputs = recordAt(decide, 'outputs');
    for (const name of Object.keys(FORCED_SCOPE_OUTPUTS)) {
        const reference = `\${{ steps.scope.outputs.${name} }}`;
        if (outputs[name] !== reference) {
            throw new Error(`nightly decide ${name} output must expose steps.scope.outputs.${name}`);
        }
    }
    const scope = stepNamed(decide, 'Resolve scope');
    if (scope.id !== 'scope') {
        throw new Error('nightly Resolve scope must retain the scope step id');
    }
    return stringAt(scope, 'run');
}

function assertPullRequestWorkflowIsolation(candidate: UnknownRecord): void {
    const jobs = recordAt(candidate, 'jobs');
    for (const name of PULL_REQUEST_EXCLUDED_JOBS) {
        if (Object.hasOwn(jobs, name)) {
            throw new Error(`the pull-request workflow must not define ${name}`);
        }
    }
}

// The check-run name GitHub reports for a job: its declared `name`, or its job
// id when it declares none. Reading the id as the name is what keeps an
// unnamed `Gate`-keyed job from minting the required context undetected.
function jobCheckName(jobId: string, value: unknown): string {
    const job = asRecord(value, jobId);
    const name = job.name;
    if (typeof name === 'string') {
        return name;
    }
    return jobId;
}

function assertNightlyDoesNotMintGate(jobs: UnknownRecord): void {
    if (Object.hasOwn(jobs, 'gate')) {
        throw new Error('the nightly train must not mint Gate');
    }
    for (const [jobId, value] of Object.entries(jobs)) {
        if (jobCheckName(jobId, value) === REQUIRED_CHECK_NAME) {
            throw new Error('the nightly train must not mint Gate');
        }
    }
}

function assertNightlyWorkflowIsolation(candidate: UnknownRecord): void {
    const jobs = recordAt(candidate, 'jobs');
    assertNightlyDoesNotMintGate(jobs);
    for (const name of ['e2e', 'browser-ai-webgpu', 'codeql', 'secrets', 'deploy-web', 'nightly-report']) {
        if (!Object.hasOwn(jobs, name)) {
            throw new Error(`nightly must define ${name}`);
        }
    }
}

function assertNightlyPermissions(candidate: UnknownRecord): void {
    const permissions = recordAt(candidate, 'permissions');
    if (permissions.contents !== 'read' || Object.keys(permissions).length !== 1) {
        throw new Error('nightly must grant only read access to contents');
    }
}

function assertNightlyConcurrencyContract(candidate: UnknownRecord): void {
    const concurrency = recordAt(candidate, 'concurrency');
    if (concurrency.group !== NIGHTLY_CONCURRENCY_GROUP) {
        throw new Error('nightly must isolate each run on its own run id');
    }
    if (concurrency['cancel-in-progress'] !== false) {
        throw new Error('nightly must not cancel an in-progress train');
    }
}

// GitHub evaluates a job-level `concurrency` as its own group, independent of
// the workflow-level one: a constant group with `cancel-in-progress: true` on
// a matrix job would let queued shards cancel in-progress ones. The
// workflow-level group is the only serialization these files get. Nightly is
// swept with the rest; its deploy-web job is the single allowlisted exception,
// and that block stays pinned where it lives.
function assertNoJobLevelConcurrency(candidate: UnknownRecord, file: string, exemptJob?: string): void {
    for (const [id, job] of Object.entries(recordAt(candidate, 'jobs'))) {
        if (id === exemptJob) {
            continue;
        }
        if (asRecord(job, `${file} job ${id}`).concurrency !== undefined) {
            throw new Error(
                `${file} job ${id} must not carry job-level concurrency; the workflow-level group is the only serialization`
            );
        }
    }
}

function assertNightlySecurityGraph(candidate: UnknownRecord): void {
    if (
        jobAt(candidate, 'codeql').if !== NIGHTLY_HEAVY_CONDITION ||
        jobAt(candidate, 'secrets').if !== NIGHTLY_HEAVY_CONDITION
    ) {
        throw new Error('security scans must consume the heavy scope output');
    }
    if (jobAt(candidate, 'codeql').needs !== 'decide' || jobAt(candidate, 'secrets').needs !== 'decide') {
        throw new Error('security scans must depend directly on decide');
    }
    const e2e = jobAt(candidate, 'e2e');
    if (e2e.needs !== NIGHTLY_E2E_WIRING.needs || e2e.if !== NIGHTLY_E2E_WIRING.if) {
        throw new Error('e2e must retain its current decide dependency and scope condition');
    }
    if (e2e['continue-on-error'] !== undefined) {
        throw new Error('nightly e2e must not continue on error');
    }
    const unit = jobAt(candidate, 'unit');
    if (unit['continue-on-error'] !== undefined) {
        throw new Error('nightly unit must not continue on error');
    }
    if (stepNamed(unit, SUITE_SHARD_STEP)['continue-on-error'] !== undefined) {
        throw new Error('nightly unit Run shard must not continue on error');
    }
    if (stepNamed(e2e, SUITE_SHARD_STEP)['continue-on-error'] !== undefined) {
        throw new Error('nightly e2e Run shard must not continue on error');
    }
}

function stepUsesPnpmCache(step: UnknownRecord): boolean {
    const setupOptions = step.with;
    if (setupOptions === undefined) {
        return false;
    }
    return recordAt(step, 'with').cache === 'pnpm';
}

function assertPnpmBeforeNodeOrder(candidate: UnknownRecord): void {
    for (const [jobId, jobValue] of Object.entries(recordAt(candidate, 'jobs'))) {
        const job = asRecord(jobValue, `${jobId} job`);
        const steps = job.steps === undefined ? [] : arrayAt(job, 'steps');
        for (let index = 0; index < steps.length; index += 1) {
            const step = asRecord(steps[index], 'step');
            if (step.name !== NODE_SETUP_STEP || !stepUsesPnpmCache(step)) {
                continue;
            }
            if (index === 0) {
                throw new Error(
                    `${jobId} must run ${PNPM_SETUP_STEP} immediately before ${NODE_SETUP_STEP} when setup-node caches pnpm`
                );
            }
            const previous = asRecord(steps[index - 1], 'previous step');
            if (previous.name !== PNPM_SETUP_STEP) {
                throw new Error(
                    `${jobId} must run ${PNPM_SETUP_STEP} immediately before ${NODE_SETUP_STEP} when setup-node caches pnpm`
                );
            }
        }
    }
}

function removeStepNamed(job: UnknownRecord, name: string): void {
    const steps = arrayAt(job, 'steps');
    const index = steps.findIndex((candidate) => asRecord(candidate, 'step').name === name);
    if (index === -1) {
        throw new Error(`missing workflow step: ${name}`);
    }
    steps.splice(index, 1);
}

function swapStepsNamed(job: UnknownRecord, firstName: string, secondName: string): void {
    const steps = arrayAt(job, 'steps');
    const firstIndex = steps.findIndex((candidate) => asRecord(candidate, 'step').name === firstName);
    const secondIndex = steps.findIndex((candidate) => asRecord(candidate, 'step').name === secondName);
    if (firstIndex === -1 || secondIndex === -1) {
        throw new Error(`missing workflow step: ${firstIndex === -1 ? firstName : secondName}`);
    }
    [steps[firstIndex], steps[secondIndex]] = [steps[secondIndex], steps[firstIndex]];
}

/**
 * Runs the addon-presence step's own script in an empty tree, with and without
 * the artifact every parity spec probes for. Absence must end the job: a guard
 * that cannot fail leaves the specs skipping on every hosted run while this
 * file stays green, which is the whole failure mode the step exists to close.
 */
function runAddonPresenceGuard(script: string, artifactPresent: boolean): number | null {
    const directory = mkdtempSync(join(tmpdir(), 'sourdaw-health-addon-'));
    try {
        if (artifactPresent) {
            const artifact = join(directory, NATIVE_ADDON_ARTIFACT);
            mkdirSync(dirname(artifact), { recursive: true });
            writeFileSync(artifact, '');
        }
        return spawnSync('bash', ['-c', script], {
            cwd: directory,
            encoding: 'utf8',
            env: { ...process.env },
            shell: false,
        }).status;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

/**
 * Discovered once per run: the parity test reaches this through `assertNativeParityJob` several
 * times, and the tree it reads cannot change during a run.
 */
const addonLoadingSpecCache = new Map<string, readonly string[]>();

/**
 * Ceiling for the addon discovery. It reads every spec under `src` (about 60 MB), which took 6.5 s
 * on a cold cache at load 12, so the per-process SPAWN_CEILING_MS would fail a slow read rather
 * than a hang.
 */
const ADDON_DISCOVERY_CEILING_MS = 30_000;

/**
 * Every spec under `directory`, tracked or not (ignored files excepted), that names the addon.
 * `git grep` reads the files in parallel: 0.16 s warm against 1.1 s for a single-threaded walk,
 * which took 17.9 s cold on a loaded machine (#7695).
 */
function addonLoadingSpecs(directory: string): string[] {
    const cached = addonLoadingSpecCache.get(directory);
    if (cached !== undefined) {
        return [...cached];
    }
    const scope = relative(repositoryRoot, directory).split(sep).join('/');
    const result = spawnBoundedSync(
        'git',
        [
            '-C',
            repositoryRoot,
            'grep',
            '--untracked',
            '--files-with-matches',
            '--fixed-strings',
            NATIVE_ADDON_IMPORT,
            '--',
            `${scope}/*.spec.ts`,
            `${scope}/*.spec.tsx`,
        ],
        { encoding: 'utf8', env: environmentWithoutGitOverrides() },
        ADDON_DISCOVERY_CEILING_MS
    );
    // git grep exits 1 when nothing matches; the caller refuses an empty discovery.
    if (result.error || (result.status !== 0 && result.status !== 1)) {
        throw new Error(`addon spec discovery failed: ${result.error?.message ?? result.stderr}`);
    }
    const discovered = result.stdout.split('\n').filter((line) => line !== '');
    addonLoadingSpecCache.set(directory, discovered);
    return [...discovered];
}

/**
 * The process environment without the `GIT_*` variables a hook sets (`GIT_DIR`, `GIT_INDEX_FILE`),
 * which would point a nested git command at the hook's repository instead of `-C`.
 */
function environmentWithoutGitOverrides(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
}

function assertNativeParityJob(candidate: UnknownRecord): void {
    const job = jobAt(candidate, NATIVE_PARITY_JOB);
    if (job.name !== NATIVE_PARITY_JOB_NAME || job['runs-on'] !== NATIVE_PARITY_RUNNER) {
        throw new Error('native parity must retain its macOS runner');
    }
    if (job.needs !== 'decide' || job.if !== NATIVE_PARITY_CONDITION) {
        throw new Error('native parity must answer to both the Rust and the web scopes');
    }
    if (job['timeout-minutes'] !== 60) {
        throw new Error('native parity must keep its 60-minute timeout');
    }
    if (job['continue-on-error'] !== undefined) {
        throw new Error('native parity must not continue on error');
    }
    if (stringAt(stepNamed(job, NATIVE_PARITY_BUILD_STEP), 'run') !== NATIVE_ADDON_BUILD_COMMAND) {
        throw new Error('native parity must build the addon through the builder the desktop chain ships');
    }
    const presenceGuard = stringAt(stepNamed(job, NATIVE_PARITY_ADDON_STEP), 'run');
    if (runAddonPresenceGuard(presenceGuard, false) === 0) {
        throw new Error('native parity must fail a run whose addon the parity specs would not find');
    }
    if (runAddonPresenceGuard(presenceGuard, true) !== 0) {
        throw new Error('native parity must accept the addon its own builder produces');
    }
    const runStep = stepNamed(job, NATIVE_PARITY_RUN_STEP);
    if (runStep['continue-on-error'] !== undefined) {
        throw new Error('native parity must not continue on error');
    }
    const specs = addonLoadingSpecs(join(repositoryRoot, 'src'));
    // Without this the loop below is vacuous, and a discovery that stopped
    // finding anything would read as a leg with nothing left to prove.
    if (specs.length === 0) {
        throw new Error('no spec loads the native addon, so the parity leg proves nothing');
    }
    const command = stringAt(runStep, 'run');
    for (const spec of specs) {
        if (!command.includes(spec)) {
            throw new Error(`native parity must run ${spec}`);
        }
    }
}

/**
 * The macOS native parity proof belongs to Nightly's `native-parity` job. It
 * left the required pull-request Gate on purpose (#8938): it is hosted macOS
 * evidence, not a merge gate. The ordinary job-graph pins hold validation.yml
 * to VALIDATION_JOBS and the gate to its exact needs and key set; this names
 * the move itself so a job restored or re-wired into validation fails with a
 * message about parity rather than only "job list drifted".
 */
function assertNativeParityNightlyOnly(set: WorkflowSet): void {
    if (!Object.hasOwn(recordAt(set.nightly, 'jobs'), NATIVE_PARITY_JOB)) {
        throw new Error('nightly.yml must carry the native parity job');
    }
    if (Object.hasOwn(recordAt(set.validation, 'jobs'), NATIVE_PARITY_JOB)) {
        throw new Error('validation.yml must not carry the native parity job');
    }
    if (arrayAt(jobAt(set.validation, 'validation-gate'), 'needs').includes(NATIVE_PARITY_JOB)) {
        throw new Error('validation-gate must not need the native parity job');
    }
    const gateScript = stringAt(
        stepNamed(jobAt(set.validation, 'validation-gate'), 'Require selected validation jobs to succeed'),
        'run'
    );
    if (gateScript.includes(NATIVE_PARITY_JOB)) {
        throw new Error('the validation gate script must not expect a native parity result');
    }
}

type CargoIndexCacheStep = { job: string; key: string; restorePrefixes: string[] };

// Substitutes the per-job expression with the value each job evaluates it to,
// so two templates that differ only by embedding `${{ github.job }}` compare
// as the distinct runtime keys they are, while two jobs sharing the unscoped
// form compare equal — the collision.
function runtimeKeyShape(key: string, job: string): string {
    return key.split(JOB_SCOPE_EXPRESSION).join(job);
}

function cargoIndexCacheSteps(candidate: UnknownRecord): CargoIndexCacheStep[] {
    const found: CargoIndexCacheStep[] = [];
    for (const [jobId, jobValue] of Object.entries(recordAt(candidate, 'jobs'))) {
        const job = asRecord(jobValue, `${jobId} job`);
        const steps = job.steps === undefined ? [] : arrayAt(job, 'steps');
        for (const step of steps) {
            const stepRecord = asRecord(step, 'step');
            if (typeof stepRecord.uses !== 'string' || !stepRecord.uses.startsWith(CACHE_ACTION_USES_PREFIX)) {
                continue;
            }
            if (stepRecord.with === null || typeof stepRecord.with !== 'object' || Array.isArray(stepRecord.with)) {
                continue;
            }
            const stepWith = asRecord(stepRecord.with, 'with');
            const key = stepWith.key;
            if (typeof key !== 'string' || !key.startsWith(CARGO_INDEX_KEY_PREFIX)) {
                continue;
            }
            const restoreKeys = stepWith['restore-keys'];
            found.push({
                job: jobId,
                key,
                restorePrefixes:
                    typeof restoreKeys === 'string'
                        ? restoreKeys.split('\n').filter((line) => line.trim().length > 0)
                        : [],
            });
        }
    }
    return found;
}

/**
 * The recorded snapshot re-records in lockstep with the workflow it pins, so a
 * cargo-index key reverted from the per-job form would re-bless itself green.
 * This reads the parsed workflow directly: no two jobs may share a runtime key
 * or restore prefix — the poisoning race the per-job scoping exists to end —
 * and every key and restore line must carry the per-job expression that keeps
 * them distinct at runtime. The equality clauses run before the expression
 * checks so each can be observed failing on its own mutation.
 */
function assertCargoIndexCacheKeysJobScoped(candidate: UnknownRecord): void {
    const cargoIndexSteps = cargoIndexCacheSteps(candidate);
    if (cargoIndexSteps.length === 0) {
        throw new Error('the cargo registry index cache layer must keep a keyed actions/cache step');
    }
    for (const [index, entry] of cargoIndexSteps.entries()) {
        const entryShape = runtimeKeyShape(entry.key, entry.job);
        const entryPrefixes = entry.restorePrefixes.map((prefix) => runtimeKeyShape(prefix, entry.job));
        for (const other of cargoIndexSteps.slice(index + 1)) {
            if (other.job === entry.job) {
                continue;
            }
            const otherShape = runtimeKeyShape(other.key, other.job);
            const otherPrefixes = other.restorePrefixes.map((prefix) => runtimeKeyShape(prefix, other.job));
            if (otherShape === entryShape) {
                throw new Error(`the ${entry.job} and ${other.job} cargo-index cache keys must differ per job`);
            }
            for (const prefix of entryPrefixes) {
                if (otherPrefixes.includes(prefix)) {
                    throw new Error(`the ${entry.job} and ${other.job} cargo-index restore keys must differ per job`);
                }
            }
        }
    }
    for (const entry of cargoIndexSteps) {
        if (!entry.key.includes(JOB_SCOPE_EXPRESSION)) {
            throw new Error(`the ${entry.job} cargo-index cache key must embed ${JOB_SCOPE_EXPRESSION}`);
        }
        for (const prefix of entry.restorePrefixes) {
            if (!prefix.includes(JOB_SCOPE_EXPRESSION)) {
                throw new Error(`the ${entry.job} cargo-index restore keys must embed ${JOB_SCOPE_EXPRESSION}`);
            }
        }
    }
}

function assertNativeTransportMutationProof(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'native-macos');
    expect(job['runs-on']).toBe('macos-latest');
    expect(recordAt(stepNamed(job, 'Checkout'), 'with')).toEqual({
        'fetch-depth': 0,
        'persist-credentials': false,
    });
    expect(recordAt(stepNamed(job, 'Cache cargo build'), 'with')).toEqual({ 'save-if': 'false' });
    const setup = stepNamed(job, 'Set up Node for native mutation proof');
    expect(setup.uses).toBe('actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1');
    expect(recordAt(setup, 'with')).toEqual({ 'node-version': '26.13.1' });
    const probe = stepNamed(job, 'Verify native transport mutation sensitivity');
    expect(probe.run).toBe('node scripts/verifyNativeTransportMutations.ts');
    expect(probe.id).toBe('native-mutations');
    expect(probe['timeout-minutes']).toBe(20);
    expect(probe.if).toBeUndefined();
    expect(probe['continue-on-error']).toBeUndefined();
    expect(probe['working-directory']).toBeUndefined();
    expect(recordAt(probe, 'env')).toEqual({
        HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
        BASE_SHA: '${{ github.event.pull_request.base.sha }}',
    });
    const upload = stepNamed(job, 'Upload native transport mutation evidence');
    expect(upload.if).toBe('${{ always() }}');
    expect(upload['continue-on-error']).toBeUndefined();
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(recordAt(upload, 'with')).toEqual({
        name: 'native-transport-mutations-${{ github.event.pull_request.head.sha }}',
        path: '.agents/artifacts/native-transport-mutations/',
        'if-no-files-found': 'error',
        'retention-days': 7,
    });
    const names = arrayAt(job, 'steps').map((step) => asRecord(step, 'step').name);
    expect(names.indexOf('Test the native crate')).toBeLessThan(names.indexOf('Set up Node for native mutation proof'));
    expect(names.indexOf('Set up Node for native mutation proof')).toBeLessThan(names.indexOf(probe.name));
    expect(names.indexOf(probe.name)).toBeLessThan(names.indexOf(upload.name));
}

function assertNativeLinuxDependencySeed(seed: UnknownRecord, consumer: UnknownRecord): void {
    expect(consumer['runs-on']).toBe('ubuntu-latest');
    const stepNames = (job: UnknownRecord) => arrayAt(job, 'steps').map((step) => asRecord(step, 'step').name);
    const seedNames = stepNames(seed);
    expect(stepNames(consumer)).toEqual([...seedNames, ...NATIVE_LINUX_GUEST_STEPS]);
    for (const job of [seed, consumer]) {
        const cache = stepNamed(job, 'Cache Cargo dependencies');
        expect(cache.id).toBe('cargo-deps');
        expect(cache.uses).toBe('actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        expect(recordAt(cache, 'with')).toEqual({ path: CARGO_DEPENDENCY_PATH, key: NATIVE_CRATE_DEPENDENCY_KEY });
        expect(stepNamed(job, 'Restore pinned Rust toolchain').uses).toBe(
            'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'
        );
        expect(stepNamed(job, 'Lint the native crate').run).toBe(
            'cargo clippy --package sourdaw-native --all-targets --features napi-addon'
        );
        expect(stepNamed(job, 'Test the native crate').run).toBe(
            'cargo test --package sourdaw-native --features napi-addon -- --exact --skip commands::midi::tests::a_virtual_port_keeps_its_id_across_enumerations_and_instances --skip shutdown::tests::the_cascade_releases_the_open_midi_input'
        );
    }
    expect(stepNamed(seed, 'Install ALSA development headers').run).toBe(
        stepNamed(consumer, 'Install ALSA development headers').run
    );
    for (const name of ['Lint the native crate', 'Test the native crate', NATIVE_LINUX_GUEST_TEST_STEP]) {
        expect(recordAt(stepNamed(consumer, name), 'env')).toEqual({
            CARGO_HTTP_MULTIPLEXING: 'false',
            CARGO_NET_OFFLINE: CARGO_OFFLINE_EXACT,
        });
    }
    // Every test the host run skips must be required, by exact name, to have
    // passed under the guest kernel; a skip without that requirement is the
    // silent gap this leg exists to close.
    const skipped = Array.from(
        String(stepNamed(consumer, 'Test the native crate').run).matchAll(/--skip (\S+)/gu),
        (match) => match[1]
    );
    expect(skipped).toHaveLength(2);
    const guestRun = String(stepNamed(consumer, NATIVE_LINUX_GUEST_TEST_STEP).run);
    for (const name of skipped) {
        expect(guestRun).toContain(`grep -Fx 'test ${name} ... ok'`);
    }
}

function assertNativeWindowsCrateDependencySeed(seed: UnknownRecord, consumer: UnknownRecord): void {
    expect(consumer['runs-on']).toBe('windows-latest');
    const stepNames = (job: UnknownRecord) => arrayAt(job, 'steps').map((step) => asRecord(step, 'step').name);
    expect(stepNames(seed)).toEqual(stepNames(consumer));
    for (const job of [seed, consumer]) {
        const cache = stepNamed(job, 'Cache Cargo dependencies');
        expect(cache.id).toBe('cargo-deps');
        expect(cache.uses).toBe('actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        expect(recordAt(cache, 'with')).toEqual({ path: CARGO_DEPENDENCY_PATH, key: NATIVE_CRATE_DEPENDENCY_KEY });
        expect(stepNamed(job, 'Lint the native crate').run).toBe(
            'cargo clippy --package sourdaw-native --all-targets --features napi-addon'
        );
        expect(stepNamed(job, 'Test the native crate').run).toBe(
            'cargo test --package sourdaw-native --features napi-addon'
        );
    }
    for (const name of ['Lint the native crate', 'Test the native crate']) {
        expect(recordAt(stepNamed(consumer, name), 'env')).toEqual({
            CARGO_HTTP_MULTIPLEXING: 'false',
            CARGO_NET_OFFLINE: CARGO_OFFLINE_EXACT,
        });
    }
}

function assertCargoDependencySeed(seed: UnknownRecord, consumer: UnknownRecord): void {
    expect(Object.keys(recordAt(seed, 'on'))).toEqual(['push']);
    const push = recordAt(recordAt(seed, 'on'), 'push');
    expect(push.branches).toEqual(['main']);
    expect(push.paths).toEqual([
        '.github/workflows/cargo-dependency-seed.yml',
        '.github/workflows/validation.yml',
        'scripts/ensurePinnedRustToolchain.sh',
        'Cargo.lock',
        '**/Cargo.toml',
        '.cargo/config.toml',
        'rust-toolchain.toml',
    ]);
    expect(seed.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(recordAt(seed, 'jobs'))).toEqual([
        'rust',
        'native-macos',
        'native-linux',
        'native-windows-crate',
    ]);
    expect(JSON.stringify(seed)).not.toMatch(/secrets\.|"environment"|pnpm deliver|vercel/iu);

    const linuxSeed = jobAt(seed, 'rust');
    const linuxConsumer = jobAt(consumer, 'rust');
    const nativeSeed = jobAt(seed, 'native-macos');
    const nativeConsumer = jobAt(consumer, 'native-macos');
    const nativeLinuxSeed = jobAt(seed, 'native-linux');
    const nativeLinuxConsumer = jobAt(consumer, 'native-linux');
    const nativeWindowsCrateSeed = jobAt(seed, 'native-windows-crate');
    const nativeWindowsCrateConsumer = jobAt(consumer, 'native-windows-crate');
    for (const [job, runner] of [
        [linuxSeed, 'ubuntu-latest'],
        [nativeSeed, 'macos-latest'],
        [nativeLinuxSeed, 'ubuntu-latest'],
        [nativeWindowsCrateSeed, 'windows-latest'],
    ] as const) {
        expect(job['runs-on']).toBe(runner);
        expect(job.if).toBe("github.ref == 'refs/heads/main'");
        expect(job['timeout-minutes']).toBe(60);
        expect(stepNamed(job, 'Checkout').uses).toBe('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
        expect(stepNamed(job, 'Cache cargo build').uses).toBe(
            'Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0'
        );
    }
    const linuxSeedNames = arrayAt(linuxSeed, 'steps').map((step) => asRecord(step, 'step').name);
    expect(linuxSeedNames).toEqual([
        'Checkout',
        'Install ALSA development headers',
        'Restore pinned Rust toolchain',
        'Install the pinned Rust toolchain',
        'Cache cargo build',
        'Cache Cargo dependencies',
        'Rust workspace health gates',
    ]);
    const nativeSeedNames = arrayAt(nativeSeed, 'steps').map((step) => asRecord(step, 'step').name);
    expect(nativeSeedNames).toEqual([
        'Checkout',
        'Install the pinned Rust toolchain',
        'Cache cargo build',
        'Cache the cargo registry index',
        'Test the audio crates',
        'Lint the native crate',
        'Test the native crate',
    ]);
    expect(stepNamed(linuxSeed, 'Rust workspace health gates').run).toBe('sh scripts/health-gates-rust.sh');
    expect(stepNamed(nativeSeed, 'Test the audio crates').run).toBe(
        'cargo test --package daw-core --package daw-dsp --package daw-engine --all-features'
    );
    for (const job of [nativeSeed, nativeConsumer]) {
        expect(stepNamed(job, 'Lint the native crate').run).toBe(
            'cargo clippy --package sourdaw-native --all-targets --features napi-addon'
        );
    }
    expect(stepNamed(nativeSeed, 'Test the native crate').run).toBe(
        'cargo test --package sourdaw-native --features napi-addon'
    );

    for (const job of [linuxSeed, linuxConsumer]) {
        const cache = stepNamed(job, 'Cache Cargo dependencies');
        expect(cache.uses).toBe('actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        const options = recordAt(cache, 'with');
        expect(options.path).toBe(CARGO_DEPENDENCY_PATH);
        expect(options.key).toBe(CARGO_DEPENDENCY_KEY);
    }
    expect(stepNamed(linuxConsumer, 'Cache Cargo dependencies').id).toBe('cargo-deps');
    const linuxConsumerNames = arrayAt(linuxConsumer, 'steps').map((step) => asRecord(step, 'step').name);
    expect(linuxConsumerNames.indexOf('Cache cargo build')).toBeLessThan(
        linuxConsumerNames.indexOf('Cache Cargo dependencies')
    );
    expect(linuxConsumerNames.indexOf('Cache Cargo dependencies')).toBeLessThan(
        linuxConsumerNames.indexOf('Server and Rust workspace health gates')
    );
    const linuxHealth = stepNamed(linuxConsumer, 'Server and Rust workspace health gates');
    expect(linuxHealth.run).toBe('node --run health:server:full');
    expect(recordAt(linuxHealth, 'env')).toEqual({
        CARGO_HTTP_MULTIPLEXING: 'false',
        CARGO_NET_OFFLINE: CARGO_OFFLINE_EXACT,
    });

    for (const job of [nativeSeed, nativeConsumer]) {
        const cache = stepNamed(job, 'Cache the cargo registry index');
        expect(cache.id).toBe('cargo-index');
        expect(cache.uses).toBe('actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        expect(recordAt(cache, 'with')).toEqual({
            path: '~/.cargo/registry/index',
            key: CARGO_INDEX_KEY,
            'restore-keys': CARGO_INDEX_RESTORE,
        });
    }
    for (const name of ['Test the audio crates', 'Lint the native crate', 'Test the native crate']) {
        expect(recordAt(stepNamed(nativeConsumer, name), 'env').CARGO_NET_OFFLINE).toBe(NATIVE_OFFLINE_EXACT);
    }

    assertNativeLinuxDependencySeed(nativeLinuxSeed, nativeLinuxConsumer);
    assertNativeWindowsCrateDependencySeed(nativeWindowsCrateSeed, nativeWindowsCrateConsumer);

    const windowsConsumer = jobAt(consumer, 'native-windows');
    const windowsLint = stepNamed(windowsConsumer, 'Lint the Windows audio crates');
    expect(windowsLint.run).toBe(
        'cargo clippy --package daw-engine --package daw-plugin-host --package sourdaw-harness-fx --all-targets --all-features'
    );
    expect(recordAt(windowsLint, 'env').CARGO_NET_OFFLINE).toBe(NATIVE_OFFLINE_EXACT);
    const windowsPluginHost = stepNamed(windowsConsumer, 'Test the plugin host crate');
    expect(windowsPluginHost.run).toBe('cargo test --locked --package daw-plugin-host --all-features');
    expect(recordAt(windowsPluginHost, 'env').CARGO_NET_OFFLINE).toBe(NATIVE_OFFLINE_EXACT);
    const windowsNames = arrayAt(windowsConsumer, 'steps').map((step) => asRecord(step, 'step').name);
    expect(windowsNames.indexOf('Lint the Windows audio crates')).toBeLessThan(
        windowsNames.indexOf('Test the audio crates')
    );
}

type WorkflowSet = {
    health: UnknownRecord;
    validation: UnknownRecord;
    cargoDependencySeed: UnknownRecord;
    guestKernelCache: UnknownRecord;
    nightly: UnknownRecord;
    nightlyEvidenceReporter: UnknownRecord;
    hostedQuantumMeasurement: UnknownRecord;
    hostedWasm: UnknownRecord;
    desktopPackageSmoke: UnknownRecord;
    ledgerMeasurement: UnknownRecord;
    compositeActions: Record<string, UnknownRecord>;
};

function workflowSet(): WorkflowSet {
    return {
        health: workflow,
        validation: validationWorkflow,
        cargoDependencySeed,
        guestKernelCache,
        nightly,
        nightlyEvidenceReporter,
        hostedQuantumMeasurement,
        hostedWasm,
        desktopPackageSmoke,
        ledgerMeasurement,
        compositeActions,
    };
}

function cloneWorkflows(label: string): WorkflowSet {
    const clone = structuredClone(workflowSet());
    return {
        health: asRecord(clone.health, `${label} health`),
        validation: asRecord(clone.validation, `${label} validation`),
        cargoDependencySeed: asRecord(clone.cargoDependencySeed, `${label} cargo dependency seed`),
        guestKernelCache: asRecord(clone.guestKernelCache, `${label} guest kernel cache`),
        nightly: asRecord(clone.nightly, `${label} nightly`),
        nightlyEvidenceReporter: asRecord(clone.nightlyEvidenceReporter, `${label} nightly evidence reporter`),
        hostedQuantumMeasurement: asRecord(clone.hostedQuantumMeasurement, `${label} hosted quantum measurement`),
        hostedWasm: asRecord(clone.hostedWasm, `${label} hosted WASM`),
        desktopPackageSmoke: asRecord(clone.desktopPackageSmoke, `${label} desktop package smoke`),
        ledgerMeasurement: asRecord(clone.ledgerMeasurement, `${label} ledger measurement`),
        compositeActions: Object.fromEntries(
            Object.entries(clone.compositeActions).map(([name, action]) => [
                name,
                asRecord(action, `${label} composite action ${name}`),
            ])
        ),
    };
}

// The suite owes a scope condition that makes a skip legitimate and a run
// step that fails its job. Each reaches the required Gate through a caller.
function assertBlockingSuites(set: WorkflowSet): void {
    for (const [job, expectedWiring] of Object.entries(SUITE_JOB_WIRING)) {
        const suite = jobAt(set[expectedWiring.workflow], job);
        if (suite.needs !== expectedWiring.needs || suite.if !== expectedWiring.if) {
            throw new Error(`${job} must retain its current dependency and scope condition`);
        }
        if (stepNamed(suite, SUITE_SHARD_STEP)['continue-on-error'] !== undefined) {
            throw new Error(`${job} shards must fail their job rather than report a warning`);
        }
        if (suite['continue-on-error'] !== undefined) {
            throw new Error(`${job} must not use job-level continue-on-error`);
        }
    }
}

function workflowFiles(set: WorkflowSet): ReadonlyArray<readonly [string, UnknownRecord]> {
    return [
        ['health-gates.yml', set.health],
        ['validation.yml', set.validation],
        ['cargo-dependency-seed.yml', set.cargoDependencySeed],
        ['guest-kernel-cache.yml', set.guestKernelCache],
        ['nightly.yml', set.nightly],
        ['nightly-evidence-report.yml', set.nightlyEvidenceReporter],
        ['quantum-measurements.yml', set.hostedQuantumMeasurement],
        ['wasm-artifacts.yml', set.hostedWasm],
        ['desktop-package-smoke.yml', set.desktopPackageSmoke],
        ['ledger-measurement.yml', set.ledgerMeasurement],
    ];
}

function jobSteps(file: string, jobId: string, job: UnknownRecord): UnknownRecord[] {
    return job.steps === undefined
        ? []
        : arrayAt(job, 'steps').map((step) => asRecord(step, `${file} job ${jobId} step`));
}

// Commands that run apt on a hosted runner: apt itself, Playwright's system
// dependency install, and its Chrome channel install script.
const APT_COMMAND =
    /\bapt-get\b|\bapt\s+(?:update|install)\b|playwright install-deps|--with-deps|playwright install --force chrome/;

// A new or edited apt route that skips the filter fails on the next Microsoft
// feed 403 (#5359), so every apt-invoking command line must carry it.
function assertAptRoutesFiltered(set: WorkflowSet): void {
    for (const [file, parsed] of workflowFiles(set)) {
        for (const [jobId, job] of Object.entries(recordAt(parsed, 'jobs'))) {
            for (const step of jobSteps(file, jobId, asRecord(job, `${file} job ${jobId}`))) {
                if (typeof step.run !== 'string') {
                    continue;
                }
                for (const line of step.run.split('\n')) {
                    if (APT_COMMAND.test(line) && !line.includes(APT_FEED_FILTER)) {
                        throw new Error(
                            `${file} job ${jobId} step ${String(step.name)} must run apt through the Microsoft apt feed filter`
                        );
                    }
                }
            }
        }
    }
}

function stepLabel(file: string, jobId: string, step: UnknownRecord): string {
    const name = typeof step.name === 'string' ? step.name : '<unnamed>';
    return `${file} job ${jobId} step ${name}`;
}

// A `continue-on-error` on any job concludes it success whatever its steps
// proved, and one on any step reports that step green whatever it ran. The
// position-enumerated pins above each cover one named job or step; the sweep
// covers every job in every file, because a softened leg reports a failing
// proof as a passing summary wherever it lands. The paths-filter attempt
// hands the question to its retry and verdict guard. The packaged editor steps
// report their own verdict and do not decide the Nightly job result.
function assertNoContinueOnError(set: WorkflowSet): void {
    const pins = new Map(
        CONTINUE_ON_ERROR_STEP_PINS.map((entry) => [`${entry.workflow}${entry.job}${entry.step}`, entry] as const)
    );
    for (const [file, candidate] of workflowFiles(set)) {
        for (const [jobId, jobValue] of Object.entries(recordAt(candidate, 'jobs'))) {
            const job = asRecord(jobValue, `${file} job ${jobId}`);
            if (job['continue-on-error'] !== undefined) {
                throw new Error(`${file} job ${jobId} must not continue on error`);
            }
            for (const step of jobSteps(file, jobId, job)) {
                if (step['continue-on-error'] === undefined) {
                    continue;
                }
                const label = stepLabel(file, jobId, step);
                const pin = pins.get(`${file}${jobId}${typeof step.name === 'string' ? step.name : ''}`);
                if (isSetupNodeCacheStep(step) && step['continue-on-error'] === true) {
                    continue;
                }
                if (pin === undefined || step['continue-on-error'] !== true) {
                    throw new Error(`${label} must not continue on error`);
                }
            }
        }
    }
    const setupPnpmAction = set.compositeActions['setup-pnpm/action.yml'];
    if (setupPnpmAction === undefined) {
        throw new Error('.github/actions/setup-pnpm/action.yml must exist in compositeActions');
    }
    const setupPnpmRuns = asRecord(setupPnpmAction.runs, '.github/actions/setup-pnpm/action.yml runs');
    if (
        setupPnpmRuns.using !== 'composite' ||
        !Array.isArray(setupPnpmRuns.steps) ||
        setupPnpmRuns.steps.length === 0
    ) {
        throw new Error('.github/actions/setup-pnpm/action.yml must define a composite action with non-empty steps');
    }
    for (const [key, candidate] of Object.entries(set.compositeActions)) {
        const actionLabel = `.github/actions/${key}`;
        const runs = asRecord(candidate.runs, `${actionLabel} runs`);
        if (key !== 'setup-pnpm/action.yml' && runs.using !== 'composite' && runs.steps === undefined) {
            continue;
        }
        if (!Array.isArray(runs.steps)) {
            throw new TypeError(`${actionLabel} must define a steps array`);
        }
        for (const [index, stepValue] of runs.steps.entries()) {
            const step = asRecord(stepValue, `${actionLabel} step ${index}`);
            if (step['continue-on-error'] === undefined) {
                continue;
            }
            let stepName = '<unnamed>';
            if (typeof step.name === 'string') {
                stepName = step.name;
            } else if (typeof step.id === 'string') {
                stepName = step.id;
            } else if (typeof step.uses === 'string') {
                stepName = step.uses;
            }
            throw new Error(`${actionLabel} step ${index} (${stepName}) must not continue on error`);
        }
    }
}

// A setup-node package-manager cache restore is a speed-up, never a proof: the
// install step after it is correct uncached. When the Actions cache refuses or
// stalls the restore ("Failed to restore: Egress is over the account limit."),
// the step must fall through to that install instead of hanging in setup-node
// until the job dies (#5929). setup-node's restore takes no download timeout of
// its own, so the step cap is the bound. The step is the one place softening is
// allowed, and only after an earlier unsoftened step has installed Node, so the
// softening can cost the cache and never the runtime.
function isSetupNodeCacheStep(step: UnknownRecord): boolean {
    if (typeof step.uses !== 'string' || !step.uses.startsWith('actions/setup-node@')) {
        return false;
    }
    if (step.with === undefined) {
        return false;
    }
    const cache = recordAt(step, 'with').cache;
    return typeof cache === 'string' && cache.length > 0;
}

// The setup-pnpm composite installs the verified bootstrap runtime, which
// assertVerifiedPnpmCallers pins its following setup-node to; a plain install
// must name the very node-version the softened step asks for.
function installsNodeUnsoftened(step: UnknownRecord, nodeVersion: unknown): boolean {
    if (step['continue-on-error'] !== undefined) {
        return false;
    }
    if (step.uses === './.github/actions/setup-pnpm') {
        return true;
    }
    if (typeof step.uses !== 'string' || !step.uses.startsWith('actions/setup-node@') || step.with === undefined) {
        return false;
    }
    const options = recordAt(step, 'with');
    return options.cache === undefined && options['node-version'] === nodeVersion;
}

function assertCacheRestoreFallsThrough(set: WorkflowSet): void {
    let cacheSteps = 0;
    for (const [file, candidate] of workflowFiles(set)) {
        for (const [jobId, jobValue] of Object.entries(recordAt(candidate, 'jobs'))) {
            const steps = jobSteps(file, jobId, asRecord(jobValue, `${file} job ${jobId}`));
            for (const [index, step] of steps.entries()) {
                if (!isSetupNodeCacheStep(step)) {
                    continue;
                }
                cacheSteps += 1;
                const label = stepLabel(file, jobId, step);
                if (step['continue-on-error'] !== true) {
                    throw new Error(`${label} must continue on error so a refused cache restore falls through`);
                }
                const stepMinutes = step['timeout-minutes'];
                if (
                    typeof stepMinutes !== 'number' ||
                    stepMinutes < 1 ||
                    stepMinutes > CACHE_RESTORE_STEP_MAX_MINUTES
                ) {
                    throw new Error(
                        `${label} must cap the cache restore at ${CACHE_RESTORE_STEP_MAX_MINUTES} minutes or fewer`
                    );
                }
                const nodeVersion = recordAt(step, 'with')['node-version'];
                if (!steps.slice(0, index).some((earlier) => installsNodeUnsoftened(earlier, nodeVersion))) {
                    throw new Error(
                        `${label} must follow an unsoftened install of the same Node so softening costs only the cache`
                    );
                }
            }
        }
    }
    if (cacheSteps === 0) {
        throw new Error('no setup-node cache step found; the fall-through sweep would assert nothing');
    }
}

// A step-level `if` can skip, and a skipped step fails nothing: the job then
// succeeds having never run the proof. Only allowlisted steps may carry one,
// each pinned to its exact condition. The sweep also rejects allowlist entries
// that do not match a live step.
function assertUnconditionalSteps(set: WorkflowSet): void {
    const pinned = new Map<string, ConditionalStepPin>(
        CONDITIONAL_STEP_ALLOWLIST.map((entry) => [`${entry.workflow}${entry.job}${entry.step}`, entry] as const)
    );
    const seen = new Set<string>();
    for (const [file, candidate] of workflowFiles(set)) {
        for (const [jobId, jobValue] of Object.entries(recordAt(candidate, 'jobs'))) {
            const job = asRecord(jobValue, `${file} job ${jobId}`);
            for (const step of jobSteps(file, jobId, job)) {
                if (step.if === undefined) {
                    continue;
                }
                const label = stepLabel(file, jobId, step);
                const pin = pinned.get(`${file}${jobId}${typeof step.name === 'string' ? step.name : ''}`);
                if (pin === undefined) {
                    throw new Error(`${label} must stay unconditional`);
                }
                if (step.if !== pin.condition) {
                    throw new Error(`${label} must retain its pinned condition`);
                }
                seen.add(`${pin.workflow}${pin.job}${pin.step}`);
            }
        }
    }
    for (const entry of CONDITIONAL_STEP_ALLOWLIST) {
        if (!seen.has(`${entry.workflow}${entry.job}${entry.step}`)) {
            throw new Error(`${entry.workflow} job ${entry.job} step ${entry.step} must carry its pinned condition`);
        }
    }
}

function workflowByFile(set: WorkflowSet, file: string): UnknownRecord {
    const entry = workflowFiles(set).find(([name]) => name === file);
    if (entry === undefined) {
        throw new Error(`${file} missing from the workflow set`);
    }
    return entry[1];
}

// A shrunk shard list still reports green: every shard that ran passed, and
// the dropped shards never ran at all. Nightly's unit suite feeds its coverage
// gate and its e2e suite feeds the nightly report, so both pin their full inventory.
function assertShardMatrices(set: WorkflowSet): void {
    for (const [file, jobId, shards] of SHARD_MATRIX_JOBS) {
        const matrix = recordAt(recordAt(jobAt(workflowByFile(set, file), jobId), 'strategy'), 'matrix');
        const actual = arrayAt(matrix, 'shard');
        if (actual.length !== shards.length || actual.some((shard, index) => shard !== shards[index])) {
            throw new Error(`${file} job ${jobId} must shard across exactly ${shards.join(', ')}`);
        }
    }
}

// A job-level `permissions` block reshapes one leg's token away from the
// workflow-level pin: `contents: write` on a validation leg would hand every
// pull request a token that can push.
function assertNoJobLevelPermissions(set: WorkflowSet): void {
    assertJobLevelPermissions(Object.fromEntries(workflowFiles(set)));
}

// A deleted step fails nothing: the job goes green having never run the
// proof, and step presence was the one dimension the named pins never
// enumerated. The inventory pins every job to its exact ordered step names
// and refuses jobs the inventory does not know, in both directions.
function assertStepInventory(set: WorkflowSet): void {
    for (const [file, candidate] of workflowFiles(set)) {
        const inventory = STEP_INVENTORY[file];
        if (inventory === undefined) {
            throw new Error(`${file} has no pinned step inventory`);
        }
        const jobs = recordAt(candidate, 'jobs');
        for (const jobId of Object.keys(jobs)) {
            if (!(jobId in inventory)) {
                throw new Error(`${file} job ${jobId} is not in the pinned step inventory`);
            }
        }
        for (const [jobId, expectedSteps] of Object.entries(inventory)) {
            const jobValue = jobs[jobId];
            if (jobValue === undefined) {
                throw new Error(`${file} job ${jobId} must exist`);
            }
            const job = asRecord(jobValue, `${file} job ${jobId}`);
            if (expectedSteps === null) {
                if (job.steps !== undefined) {
                    throw new Error(`${file} job ${jobId} must not declare steps`);
                }
                continue;
            }
            const actualSteps = jobSteps(file, jobId, job).map((step) => step.name);
            if (
                actualSteps.length !== expectedSteps.length ||
                actualSteps.some((name, index) => name !== expectedSteps[index])
            ) {
                throw new Error(`${file} job ${jobId} steps drifted from the pinned inventory`);
            }
        }
    }
}

// Runs the file-inventory assertion against a throwaway repository root whose
// .github/workflows holds exactly `files`, so the mutation-kills below
// exercise the real directory read rather than a stubbed listing.
function withWorkflowFiles(files: readonly string[]): () => void {
    return () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-health-inventory-'));
        try {
            mkdirSync(join(directory, '.github/workflows'), { recursive: true });
            for (const file of files) {
                writeFileSync(join(directory, '.github/workflows', file), 'name: stub\n');
            }
            assertWorkflowFileInventory(readRecordedWorkflowSnapshot(repositoryRoot), directory);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    };
}

function assertNoHealthGateJobPermissions(candidate: UnknownRecord): void {
    for (const [jobId, value] of Object.entries(recordAt(candidate, 'jobs'))) {
        const permissions = asRecord(value, jobId).permissions;
        if (permissions !== undefined) {
            throw new Error(`the ${jobId} job must inherit read-only workflow permissions`);
        }
    }
}

function assertValidationScopeConditions(candidate: UnknownRecord): void {
    if (jobAt(candidate, 'build').if !== BUILD_CONDITION) {
        throw new Error('the production build must answer to the web scope alone');
    }
    if (jobAt(candidate, 'rust').if !== RUST_CONDITION) {
        throw new Error('the Rust workspace leg must answer to the Rust and server scopes');
    }
    if (jobAt(candidate, 'native-macos').if !== NATIVE_MACOS_CONDITION) {
        throw new Error('the native macOS leg must answer to the Rust scope alone');
    }
    if (jobAt(candidate, 'native-windows').if !== NATIVE_WINDOWS_CONDITION) {
        throw new Error('the native Windows leg must answer to the Rust scope alone');
    }
    if (jobAt(candidate, 'native-linux').if !== NATIVE_LINUX_CONDITION) {
        throw new Error('the native Linux leg must answer to the Rust scope alone');
    }
    if (jobAt(candidate, 'native-windows-crate').if !== NATIVE_WINDOWS_CRATE_CONDITION) {
        throw new Error('the native Windows crate leg must answer to the Rust scope alone');
    }
    if (jobAt(candidate, GUARD_STORAGE_MACOS_JOB).if !== GUARD_STORAGE_MACOS_CONDITION) {
        throw new Error('the macOS guard storage census leg must answer to the guard scope alone');
    }
}

function resolveLocalClosureFile(rootDir: string, fromRel: string, specifier: string): string | undefined {
    const base = resolve(rootDir, dirname(fromRel), specifier);
    for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.cjs`,
        `${base}.mjs`,
        `${base}.js`,
        join(base, 'index.ts'),
    ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            return relative(rootDir, candidate).replaceAll('\\', '/');
        }
    }
    return undefined;
}

function scriptKindForClosureFile(filePath: string): ts.ScriptKind {
    const extension = extname(filePath);
    if (extension === '.tsx') {
        return ts.ScriptKind.TSX;
    }
    if (extension === '.jsx') {
        return ts.ScriptKind.JSX;
    }
    if (extension === '.js' || extension === '.cjs' || extension === '.mjs') {
        return ts.ScriptKind.JS;
    }
    return ts.ScriptKind.TS;
}

function staticStringArgument(node: ts.Node | undefined): string | undefined {
    if (node === undefined) {
        return undefined;
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return node.text;
    }
    return undefined;
}

function closureCallName(expression: ts.Expression): string | undefined {
    if (ts.isIdentifier(expression)) {
        return expression.text;
    }
    if (ts.isPropertyAccessExpression(expression)) {
        return expression.name.text;
    }
    return undefined;
}

function collectGuardStorageClosure(
    rootDir: string,
    seeds: readonly string[] = GUARD_STORAGE_MACOS_CLOSURE_SEEDS
): string[] {
    const visited = new Set<string>();
    const queue: string[] = [...seeds];

    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined || visited.has(current)) {
            continue;
        }
        const currentPath = join(rootDir, current);
        if (!existsSync(currentPath) || !statSync(currentPath).isFile()) {
            continue;
        }
        visited.add(current);
        const source = readFileSync(currentPath, 'utf8');
        const sourceFile = ts.createSourceFile(
            current,
            source,
            ts.ScriptTarget.Latest,
            true,
            scriptKindForClosureFile(current)
        );

        const enqueueRelative = (specifier: string | undefined): void => {
            if (specifier === undefined || !specifier.startsWith('.')) {
                return;
            }
            const target = resolveLocalClosureFile(rootDir, current, specifier);
            if (target !== undefined && !visited.has(target)) {
                queue.push(target);
            }
        };

        const enqueueScriptPath = (candidate: string | undefined): void => {
            if (candidate === undefined) {
                return;
            }
            const normalized = candidate.replaceAll('\\', '/').replace(/^\.\//, '');
            if (!normalized.startsWith('scripts/') || !/\.(?:ts|tsx|cjs|mjs|js)$/.test(normalized)) {
                return;
            }
            const targetPath = join(rootDir, normalized);
            if (existsSync(targetPath) && statSync(targetPath).isFile() && !visited.has(normalized)) {
                queue.push(normalized);
            }
        };

        const visit = (node: ts.Node): void => {
            if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
                enqueueRelative(node.moduleSpecifier.text);
            } else if (
                ts.isExportDeclaration(node) &&
                node.moduleSpecifier !== undefined &&
                ts.isStringLiteral(node.moduleSpecifier)
            ) {
                enqueueRelative(node.moduleSpecifier.text);
            } else if (ts.isCallExpression(node)) {
                const name = closureCallName(node.expression);
                if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
                    enqueueRelative(staticStringArgument(node.arguments[0]));
                } else if (name === 'require' && node.arguments.length > 0) {
                    enqueueRelative(staticStringArgument(node.arguments[0]));
                } else if (
                    ts.isCallExpression(node.expression) &&
                    closureCallName(node.expression.expression) === 'createRequire' &&
                    node.arguments.length > 0
                ) {
                    enqueueRelative(staticStringArgument(node.arguments[0]));
                } else if ((name === 'resolve' || name === 'join') && node.arguments.length > 0) {
                    const parts = node.arguments.map(staticStringArgument);
                    for (const part of parts) {
                        if (part !== undefined && part.startsWith('scripts/')) {
                            enqueueScriptPath(part);
                        }
                    }
                    if (parts[0] === 'scripts') {
                        const leading: string[] = [];
                        for (const part of parts) {
                            if (part === undefined) {
                                break;
                            }
                            leading.push(part);
                        }
                        if (leading.length >= 2) {
                            enqueueScriptPath(leading.join('/'));
                        }
                    }
                }
            }
            ts.forEachChild(node, visit);
        };

        visit(sourceFile);
    }

    return [...visited].sort();
}

function assertGuardStorageMacosContract(set: WorkflowSet, rootDir: string): void {
    const validationJob = jobAt(set.validation, GUARD_STORAGE_MACOS_JOB);
    const nightlyJob = jobAt(set.nightly, GUARD_STORAGE_MACOS_JOB);

    if (validationJob.if !== GUARD_STORAGE_MACOS_CONDITION) {
        throw new Error('validation.yml guard-storage-macos must gate on the guard scope alone');
    }
    if (nightlyJob.if !== NIGHTLY_HEAVY_CONDITION) {
        throw new Error('nightly.yml guard-storage-macos must gate on needs.decide.outputs.heavy');
    }

    for (const [file, job] of [
        ['validation.yml', validationJob],
        ['nightly.yml', nightlyJob],
    ] as const) {
        const label = `${file} ${GUARD_STORAGE_MACOS_JOB}`;
        if (job.name !== GUARD_STORAGE_MACOS_JOB_NAME) {
            throw new Error(`${label} must keep its pinned job name`);
        }
        if (job.needs !== 'decide') {
            throw new Error(`${label} must depend only on decide`);
        }
        if (job['runs-on'] !== GUARD_STORAGE_MACOS_RUNNER) {
            throw new Error(`${label} must run on ${GUARD_STORAGE_MACOS_RUNNER}`);
        }
        if (job['timeout-minutes'] !== GUARD_STORAGE_MACOS_TIMEOUT_MINUTES) {
            throw new Error(`${label} must keep its ${GUARD_STORAGE_MACOS_TIMEOUT_MINUTES}-minute timeout`);
        }
        if (job['continue-on-error'] !== undefined) {
            throw new Error(`${label} must not continue on error`);
        }
        const steps = jobSteps(file, GUARD_STORAGE_MACOS_JOB, job);
        const setupPnpmIndex = steps.findIndex((step) => step.name === PNPM_SETUP_STEP);
        const setupNodeIndex = steps.findIndex((step) => step.name === NODE_SETUP_STEP);
        if (setupPnpmIndex < 0 || setupNodeIndex !== setupPnpmIndex + 1) {
            throw new Error(`${label} must run Set up pnpm immediately before Set up Node`);
        }
        if (recordAt(stepNamed(job, 'Checkout'), 'with')['persist-credentials'] !== false) {
            throw new Error(`${label} Checkout must set persist-credentials: false`);
        }
        const testStep = stepNamed(job, GUARD_STORAGE_MACOS_STEP);
        if (testStep['continue-on-error'] !== undefined) {
            throw new Error(`${label} test step must not continue on error`);
        }
        if (recordAt(testStep, 'env').VITEST_MAX_WORKERS !== 1) {
            throw new Error(`${label} test step must set VITEST_MAX_WORKERS: 1`);
        }
        if (testStep.run !== GUARD_STORAGE_MACOS_RUN) {
            throw new Error(`${label} test step must run the whole resourceGuardStorage.spec.ts`);
        }
    }

    const reportNeeds = arrayAt(jobAt(set.nightly, 'nightly-report'), 'needs');
    const windowsCrateIndex = reportNeeds.indexOf('native-windows-crate');
    if (windowsCrateIndex < 0 || reportNeeds[windowsCrateIndex + 1] !== GUARD_STORAGE_MACOS_JOB) {
        throw new Error('nightly-report must need guard-storage-macos directly after native-windows-crate');
    }
    if (arrayAt(jobAt(set.nightly, DEPLOY_WEB_JOB), 'needs').includes(GUARD_STORAGE_MACOS_JOB)) {
        throw new Error('deploy-web must not depend on guard-storage-macos');
    }

    const closure = collectGuardStorageClosure(rootDir);
    for (const stepName of [PATHS_FILTER_FIRST_ATTEMPT_STEP, PATHS_FILTER_RETRY_STEP]) {
        const patterns = scopeFilterPatternsFromStep(set.validation, stepName, 'guard');
        const uncovered = closure.filter((filePath) => !isClaimedByPatterns(filePath, patterns));
        if (uncovered.length > 0) {
            throw new Error(
                `${stepName} guard filter must claim every file in the resourceGuardStorage closure: ${uncovered.join(', ')}`
            );
        }
    }
}

// The single invariant the whole split exists to hold: `Gate` is the required
// context, GitHub counts a `skipped` conclusion as satisfying a required check,
// and it prefers the newest run of that name. So only a `pull_request` run of
// `health-gates.yml` may mint that name, `gate` must be unable to skip, and it
// must fail for a draft, a cancellation, or any failed selected check.
function assertRequiredCheckIsolation(set: WorkflowSet): void {
    assertPullRequestGateWorkflows(Object.fromEntries(workflowFiles(set)));
    if (JSON.stringify(Object.keys(recordAt(set.validation, 'on'))) !== JSON.stringify([...VALIDATION_TRIGGERS])) {
        throw new Error('validation.yml must be reusable-only');
    }
    if (JSON.stringify(Object.keys(recordAt(set.nightly, 'on')).sort()) !== JSON.stringify([...NIGHTLY_TRIGGERS])) {
        throw new Error('the nightly workflow must own exactly the schedule and dispatch events');
    }
    const schedule = arrayAt(recordAt(set.nightly, 'on'), 'schedule');
    if (asRecord(schedule[0], 'nightly cron').cron !== NIGHTLY_CRON) {
        throw new Error('the nightly cron must survive the move to nightly.yml');
    }
}

// Pull-request CI runs no Playwright test: the nightly owns every end-to-end and
// Browser AI hardware proof. Typechecking the end-to-end sources stays, because
// it executes no test.
const PULL_REQUEST_PLAYWRIGHT_EXECUTION =
    /playwright\s+test|test:e2e|playwright\/test|verifyPlaywrightRuntime|mcr\.microsoft\.com\/playwright/u;

function assertNoPullRequestEndToEnd(set: Pick<WorkflowSet, 'health' | 'validation'>): void {
    for (const [file, candidate] of [
        ['health-gates.yml', set.health],
        ['validation.yml', set.validation],
    ] as const) {
        for (const [jobId, value] of Object.entries(recordAt(candidate, 'jobs'))) {
            const job = asRecord(value, jobId);
            if (typeof job.uses === 'string' && job.uses !== VALIDATION_CALL) {
                throw new Error(`${file} job ${jobId} calls ${job.uses}: pull requests may call only validation.yml`);
            }
            if (job.container !== undefined && JSON.stringify(job.container).includes('playwright')) {
                throw new Error(
                    `${file} job ${jobId} runs in a Playwright image: pull requests run no end-to-end tests`
                );
            }
            for (const step of Array.isArray(job.steps) ? job.steps : []) {
                const run = asRecord(step, `${file} ${jobId} step`).run;
                if (
                    typeof run === 'string' &&
                    PULL_REQUEST_PLAYWRIGHT_EXECUTION.test(run) &&
                    run.trim() !== 'pnpm typecheck:e2e'
                ) {
                    throw new Error(`${file} job ${jobId} executes Playwright: pull requests run no end-to-end tests`);
                }
            }
        }
    }
}

function assertJobGraph(set: WorkflowSet): void {
    assertRequiredScopePlan(set.health);
    const dependencyReview = jobAt(set.validation, 'dependency-review');
    if (dependencyReview.needs !== 'decide' || dependencyReview.if !== PULL_REQUEST_PAYLOAD_CONDITION) {
        throw new Error('dependency review must gate on the pull request payload rather than the triggering event');
    }
    if (stepNamed(dependencyReview, 'Review dependency changes').uses !== DEPENDENCY_REVIEW_ACTION) {
        throw new Error('dependency review action must remain pinned');
    }
    const health = set.health;
    if (jobAt(health, 'validation').uses !== VALIDATION_CALL || jobAt(health, 'validation').needs !== 'scope') {
        throw new Error('required validation must consume the affected scope');
    }
    if (jobAt(health, 'validation').if !== undefined) {
        throw new Error('required validation must follow scope and carry no extra condition');
    }
    if (
        Object.keys(recordAt(jobAt(health, 'validation'), 'with'))
            .sort()
            .join() !== 'lint,profile' ||
        recordAt(jobAt(health, 'validation'), 'with').profile !== '${{ needs.scope.outputs.profile }}' ||
        recordAt(jobAt(health, 'validation'), 'with').mode !== undefined
    ) {
        throw new Error('required validation must consume the affected profile');
    }
    if (recordAt(jobAt(health, 'validation'), 'with').lint !== '${{ needs.scope.outputs.lint }}') {
        throw new Error('required lint must consume the affected scope');
    }
    const validationInputs = recordAt(recordAt(recordAt(set.validation, 'on'), 'workflow_call'), 'inputs');
    if (validationInputs.browser !== undefined) {
        throw new Error('shared validation must not take a browser decision: pull requests run no end-to-end tests');
    }
    if (validationInputs.mode !== undefined) {
        throw new Error('shared validation must not offer a mode that can skip required jobs');
    }
    assertNoPullRequestEndToEnd(set);
    if (Object.hasOwn(recordAt(health, 'jobs'), 'codeql')) {
        throw new Error('health-gates.yml must not run CodeQL; Nightly owns the only CodeQL analysis');
    }
    if (JSON.stringify(Object.keys(recordAt(set.validation, 'jobs'))) !== JSON.stringify([...VALIDATION_JOBS])) {
        throw new Error('validation.yml must hold exactly the pinned job list, in order');
    }
    const coverage = jobAt(set.nightly, 'unit-coverage');
    if (
        coverage.name !== 'Nightly unit coverage' ||
        JSON.stringify(arrayAt(coverage, 'needs')) !== JSON.stringify(['decide', 'unit']) ||
        coverage.if !== BUILD_CONDITION ||
        coverage['continue-on-error'] !== undefined ||
        coverage.permissions !== undefined ||
        stepNamed(coverage, 'Enforce Nightly coverage')['continue-on-error'] !== undefined
    ) {
        throw new Error('nightly unit coverage must require the unit matrix and block web validation on failure');
    }
    assertBlockingSuites(set);
    assertNightlySecurityGraph(set.nightly);
    assertNightlyReportCoverage(set);
    assertDeviceWriteBoundaryCensus(set);
    assertSummaryMembership(set);
    assertNativeParityNightlyOnly(set);
}

// Both trains run the census once, in their static contract job, and a
// `continue-on-error` on either step would report a failing census as a green
// step while the device-write-boundary proof stops deciding the merge. An
// `if` on either step retires the same proof more quietly: this spec is
// excluded from the sharded unit runs, so the static step is its only
// execution point, and a conditional census may never execute at all.
function assertDeviceWriteBoundaryCensus(set: WorkflowSet): void {
    const censusJobs: ReadonlyArray<readonly [string, UnknownRecord]> = [
        ['validation.yml static', jobAt(set.validation, 'static')],
        ['nightly.yml static', jobAt(set.nightly, 'static')],
    ];
    for (const [label, job] of censusJobs) {
        const step = stepNamed(job, DEVICE_WRITE_BOUNDARY_CENSUS_STEP);
        if (stringAt(step, 'run') !== DEVICE_WRITE_BOUNDARY_CENSUS_RUN) {
            throw new Error(`${label} must run the device write boundary census outside unit shards`);
        }
        if (step['continue-on-error'] !== undefined) {
            throw new Error(`${label} device write boundary census must not continue on error`);
        }
        const expectedCondition = label.startsWith('validation.yml')
            ? "needs.decide.outputs.tooling != 'true'"
            : undefined;
        if (step.if !== expectedCondition) {
            throw new Error(`${label} device write boundary census must retain its scope condition`);
        }
    }
}

// The nightly reporter is the only thing that observes what path filters
// skip, so a leg missing from its needs is a class of failure
// that reports nowhere a person looks.
function assertNightlyReportCoverage(set: WorkflowSet): void {
    const nightlyReport = jobAt(set.nightly, 'nightly-report');
    if (JSON.stringify(arrayAt(nightlyReport, 'needs')) !== JSON.stringify([...NIGHTLY_REPORT_NEEDS])) {
        throw new Error('the nightly reporter must depend on every leg a scheduled run performs');
    }
    if (nightlyReport.if !== "${{ failure() && github.event_name == 'schedule' }}") {
        throw new Error('the nightly reporter must file only for a failed scheduled run');
    }
}

// The nightly's split of the combined Rust job (#3516): each leg answers to
// exactly one scope and runs exactly its own gate script. The seam matters
// because the deploy waits on the crate leg and not the server leg — a job
// that straddles it, or a gate command that silently recombines the two, puts
// the old cross-coupled failure back behind green-looking pins.
function assertNightlyRustServerSplit(candidate: UnknownRecord): void {
    const rust = jobAt(candidate, NIGHTLY_RUST_JOB);
    if (rust.needs !== 'decide' || rust.if !== NIGHTLY_RUST_CONDITION) {
        throw new Error('the nightly Rust workspace leg must answer to the Rust scope alone');
    }
    if (stringAt(stepNamed(rust, NIGHTLY_RUST_GATE_STEP), 'run') !== NIGHTLY_RUST_GATE_COMMAND) {
        throw new Error('the nightly Rust workspace leg must run the split Rust gate script');
    }
    const collabServer = jobAt(candidate, COLLAB_SERVER_JOB);
    if (collabServer.name !== COLLAB_SERVER_JOB_NAME) {
        throw new Error('the collaboration server leg must retain its stable name');
    }
    if (collabServer.needs !== 'decide' || collabServer.if !== COLLAB_SERVER_CONDITION) {
        throw new Error('the collaboration server leg must answer to the server scope alone');
    }
    if (stringAt(stepNamed(collabServer, COLLAB_SERVER_GATE_STEP), 'run') !== COLLAB_SERVER_GATE_COMMAND) {
        throw new Error('the collaboration server leg must run the server gate script');
    }
}

function assertSummaryMembership(set: WorkflowSet): void {
    const gateNeeds = arrayAt(jobAt(set.health, 'gate'), 'needs');
    for (const job of GATE_MEMBERS) {
        if (!gateNeeds.includes(job)) {
            throw new Error(`gate must depend on ${job}`);
        }
    }
    if (gateNeeds.length !== GATE_MEMBERS.length) {
        throw new Error('gate must depend on exactly the pinned member list');
    }
}

function assertUnitProvenanceHistory(validation: UnknownRecord, nightlyCandidate: UnknownRecord): void {
    const staticCheckout = stepNamed(jobAt(validation, 'static'), 'Checkout');
    const staticOptions = recordAt(staticCheckout, 'with');
    if (staticOptions['fetch-depth'] !== 0) {
        throw new Error('static must retain complete history for release inventory provenance');
    }
    if (staticOptions.ref !== '${{ github.sha }}') {
        throw new Error('static release inventory must inspect the current workflow revision');
    }
    const unitCheckout = stepNamed(jobAt(nightlyCandidate, 'unit'), 'Checkout');
    if (recordAt(unitCheckout, 'with')['fetch-depth'] !== 0) {
        throw new Error('nightly unit must retain complete history for immutable measurement provenance');
    }
    for (const jobName of ['lint', 'boundaries']) {
        const checkout = stepNamed(jobAt(validation, jobName), 'Checkout');
        const checkoutOptions = checkout.with;
        if (
            checkoutOptions !== undefined &&
            asRecord(checkoutOptions, `${jobName} checkout options`)['fetch-depth'] === 0
        ) {
            throw new Error(`${jobName} must not fetch complete history`);
        }
    }
}

function assertReleaseInventoryCommand(job: UnknownRecord): void {
    if (stepNamed(job, 'Release inventory').run !== 'pnpm test:release-inventory') {
        throw new Error('release inventory must run its exact validation command');
    }
}

function assertCampaignFixtureCommand(job: UnknownRecord): void {
    if (
        stepNamed(job, 'Campaign fixture freshness').run !==
        "pnpm test:run scripts/__tests__/agentCampaignHarness.spec.ts -t 'records each fixture as the tree actually holds it' --maxWorkers=2"
    ) {
        throw new Error('campaign fixture freshness must run its exact validation case');
    }
}

function assertNightlyParityGaps(set: WorkflowSet): void {
    const nightlyJobs = recordAt(set.nightly, 'jobs');
    const validationJobs = recordAt(set.validation, 'jobs');
    for (const jobId of ['native-linux', 'native-windows-crate']) {
        if (nightlyJobs[jobId] === undefined) {
            throw new Error(`nightly.yml must define ${jobId}`);
        }
        if (JSON.stringify(nightlyJobs[jobId]) !== JSON.stringify(validationJobs[jobId])) {
            throw new Error(`nightly.yml job ${jobId} must equal validation.yml job ${jobId}`);
        }
    }
    const jobIds = Object.keys(nightlyJobs);
    if (!(
        jobIds.indexOf('native-windows') < jobIds.indexOf('native-linux') &&
        jobIds.indexOf('native-linux') < jobIds.indexOf('native-windows-crate') &&
        jobIds.indexOf('native-windows-crate') < jobIds.indexOf(GUARD_STORAGE_MACOS_JOB) &&
        jobIds.indexOf(GUARD_STORAGE_MACOS_JOB) < jobIds.indexOf('desktop-measure')
    )) {
        throw new Error(
            'nightly.yml must place the native-crate and guard-storage jobs after native-windows and before desktop-measure'
        );
    }

    const macos = jobAt(set.nightly, 'native-macos');
    const macosLint = stepNamed(macos, 'Lint the native crate');
    if (
        macosLint.run !== NATIVE_CRATE_LINT_RUN ||
        macosLint.run !== stepNamed(jobAt(set.validation, 'native-macos'), 'Lint the native crate').run
    ) {
        throw new Error('nightly native-macos must run the PR native-crate clippy command');
    }
    if (macosLint.env !== undefined || macosLint.if !== undefined || macosLint['continue-on-error'] !== undefined) {
        throw new Error('nightly native-macos clippy must stay unconditional without the PR cache env');
    }
    const macosSteps = arrayAt(macos, 'steps').map((step) => asRecord(step, 'step').name);
    if (!(
        macosSteps.indexOf('Test the audio crates') < macosSteps.indexOf('Lint the native crate') &&
        macosSteps.indexOf('Lint the native crate') < macosSteps.indexOf('Test the native crate')
    )) {
        throw new Error(
            'nightly native-macos must lint the native crate after testing the audio crates and before testing the native crate'
        );
    }

    const windows = jobAt(set.nightly, 'native-windows');
    const windowsValidation = jobAt(set.validation, 'native-windows');
    const windowsLint = stepNamed(windows, 'Lint the Windows audio crates');
    const pluginHostTest = stepNamed(windows, 'Test the plugin host crate');
    if (
        windowsLint.run !== WINDOWS_AUDIO_CRATE_LINT_RUN ||
        windowsLint.run !== stepNamed(windowsValidation, 'Lint the Windows audio crates').run
    ) {
        throw new Error('nightly native-windows must run the PR Windows audio-crate clippy command');
    }
    if (
        pluginHostTest.run !== WINDOWS_PLUGIN_HOST_TEST_RUN ||
        pluginHostTest.run !== stepNamed(windowsValidation, 'Test the plugin host crate').run
    ) {
        throw new Error('nightly native-windows must run the PR plugin-host test command');
    }
    for (const step of [windowsLint, pluginHostTest]) {
        if (step.env !== undefined || step.if !== undefined || step['continue-on-error'] !== undefined) {
            throw new Error(
                `nightly native-windows step ${String(step.name)} must stay unconditional without the PR cache env`
            );
        }
    }
    const windowsSteps = arrayAt(windows, 'steps').map((step) => asRecord(step, 'step').name);
    if (!(
        windowsSteps.indexOf('Cache cargo build') < windowsSteps.indexOf('Lint the Windows audio crates') &&
        windowsSteps.indexOf('Lint the Windows audio crates') < windowsSteps.indexOf('Test the audio crates') &&
        windowsSteps.indexOf('Test the audio crates') < windowsSteps.indexOf('Test the plugin host crate')
    )) {
        throw new Error(
            'nightly native-windows must lint after Cache cargo build and test the plugin host after the audio crates'
        );
    }
    if (
        JSON.stringify(windows).includes('cargo-index') ||
        JSON.stringify([windowsLint, pluginHostTest]).includes('steps.rust-cache') ||
        JSON.stringify([windowsLint, pluginHostTest]).includes('steps.cargo-index')
    ) {
        throw new Error(
            'nightly native-windows must not copy the PR-only cargo-index cache layer or its env expressions'
        );
    }

    const staticJob = jobAt(set.nightly, 'static');
    const staticSteps = jobSteps('nightly.yml', 'static', staticJob);
    const staticNames = staticSteps.map((step) => step.name);
    const artifact = staticNames.indexOf('Artifact freshness');
    if (
        artifact < 0 ||
        staticNames[artifact + 1] !== HOSTED_INSTALLER_SYSTEMD_STEP ||
        staticNames[artifact + 2] !== SIZE_BASELINE_BASE_STEP ||
        staticNames[artifact + 3] !== SIZE_BASELINE_STEP
    ) {
        throw new Error(
            'nightly static must run the hosted installer systemd proof, then resolve the size baseline base, then check the size baseline'
        );
    }
    const systemd = stepNamed(staticJob, HOSTED_INSTALLER_SYSTEMD_STEP);
    const validationSystemd = stepNamed(jobAt(set.validation, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP);
    if (systemd.run !== HOSTED_INSTALLER_SYSTEMD_RUN || systemd.run !== validationSystemd.run) {
        throw new Error('nightly static must run the PR hosted installer systemd proof command');
    }
    if (JSON.stringify(systemd.env) !== JSON.stringify(validationSystemd.env)) {
        throw new Error('nightly static must run the hosted installer systemd proof with the PR systemd env');
    }
    const baselineBase = stepNamed(staticJob, SIZE_BASELINE_BASE_STEP);
    const size = stepNamed(staticJob, SIZE_BASELINE_STEP);
    if (baselineBase.run !== SIZE_BASELINE_BASE_RUN || baselineBase.id !== SIZE_BASELINE_BASE_STEP_ID) {
        throw new Error(
            'nightly static must resolve the origin/main merge base or strict first-parent fallback and publish it from the pinned step id'
        );
    }
    if (
        size.run !== SIZE_BASELINE_RUN ||
        size.run !== stepNamed(jobAt(set.validation, 'static'), SIZE_BASELINE_STEP).run
    ) {
        throw new Error('nightly static must run the PR size baseline command');
    }
    if (JSON.stringify(size.env) !== JSON.stringify({ SOURDAW_SIZE_BASELINE_BASE: SIZE_BASELINE_BASE_REFERENCE })) {
        throw new Error('nightly size baseline must read the explicit base output into SOURDAW_SIZE_BASELINE_BASE');
    }
    for (const step of [systemd, baselineBase, size]) {
        if (step.if !== undefined || step['continue-on-error'] !== undefined) {
            throw new Error(`nightly static step ${String(step.name)} must stay unconditional and blocking`);
        }
    }
    if (recordAt(stepNamed(staticJob, 'Checkout'), 'with')['fetch-depth'] !== 0) {
        throw new Error(
            'nightly static Checkout must keep fetch-depth: 0 for the size baseline origin/main merge base and HEAD^1 fallback'
        );
    }

    const reportNeeds = arrayAt(jobAt(set.nightly, 'nightly-report'), 'needs');
    const nativeWindows = reportNeeds.indexOf('native-windows');
    if (
        reportNeeds[nativeWindows + 1] !== 'native-linux' ||
        reportNeeds[nativeWindows + 2] !== 'native-windows-crate' ||
        reportNeeds[nativeWindows + 3] !== GUARD_STORAGE_MACOS_JOB
    ) {
        throw new Error(
            'nightly-report must need native-linux, native-windows-crate and guard-storage-macos directly after native-windows'
        );
    }
    const deployNeeds = arrayAt(jobAt(set.nightly, 'deploy-web'), 'needs');
    if (
        deployNeeds.includes('native-linux') ||
        deployNeeds.includes('native-windows-crate') ||
        deployNeeds.includes(GUARD_STORAGE_MACOS_JOB)
    ) {
        throw new Error('deploy-web must not need the desktop native-crate legs or guard-storage-macos');
    }
}

function assertBrowserAiChromiumInstallBounded(job: UnknownRecord): void {
    if (stepNamed(job, 'Install Chromium')['timeout-minutes'] !== 5) {
        throw new Error('Browser AI WebGPU job must bound its Chromium install so a stalled download fails fast');
    }
}

// The nightly runs the same hardware proof off its own decide job; its
// membership in the deploy train and the nightly report is pinned through
// those needs lists, so no summary-gate check belongs here.
function assertNightlyBrowserAiWebGpuJob(candidate: UnknownRecord): void {
    const job = jobAt(candidate, BROWSER_AI_WEBGPU_JOB);
    if (job.name !== BROWSER_AI_WEBGPU_JOB_NAME) {
        throw new Error('Browser AI WebGPU job must retain its stable name');
    }
    if (job.needs !== 'decide' || job.if !== NIGHTLY_BROWSER_AI_WEBGPU_CONDITION) {
        throw new Error('Browser AI WebGPU job must retain its heavy E2E scope condition');
    }
    if (job['runs-on'] !== BROWSER_AI_WEBGPU_RUNNER) {
        throw new Error('Browser AI WebGPU job must use the standard macos-15 runner');
    }
    if (stringAt(stepNamed(job, 'Install Chromium'), 'run') !== 'pnpm exec playwright install chromium') {
        throw new Error('Browser AI WebGPU job must install Chromium directly');
    }
    assertBrowserAiChromiumInstallBounded(job);
    if (stringAt(stepNamed(job, 'Run Browser AI WebGPU admission'), 'run') !== BROWSER_AI_WEBGPU_COMMAND) {
        throw new Error('Browser AI WebGPU job must run the dedicated hardware command');
    }
}

function assertBrowserAiWebGpuProofChain(manifest: UnknownRecord, config: UnknownRecord): void {
    const scripts = recordAt(manifest, 'scripts');
    if (scripts[BROWSER_AI_WEBGPU_SCRIPT_NAME] !== BROWSER_AI_WEBGPU_PACKAGE_SCRIPT) {
        throw new Error('Browser AI WebGPU package script must run the dedicated Playwright config');
    }
    // A bare string is the single-spec form this pin replaced; normalising it
    // here keeps that regression reported by name rather than as a type error.
    const testMatch = Array.isArray(config.testMatch) ? config.testMatch : [config.testMatch];
    if (
        testMatch.length !== BROWSER_AI_WEBGPU_TEST_MATCH.length ||
        BROWSER_AI_WEBGPU_TEST_MATCH.some((spec, index) => testMatch[index] !== spec)
    ) {
        throw new Error(
            `Browser AI WebGPU config must match exactly these hardware-required specs, in order: ${BROWSER_AI_WEBGPU_TEST_MATCH.join(', ')}`
        );
    }
    const projects = arrayAt(config, 'projects');
    if (projects.length !== 1) {
        throw new Error('Browser AI WebGPU config must contain one dedicated project');
    }
    const project = asRecord(projects[0], 'Browser AI WebGPU project');
    if (getBrowserAiWebGpuHardwareRequirement(recordAt(project, 'metadata')) !== 'required') {
        throw new Error('Browser AI WebGPU project must require hardware');
    }
    const server = recordAt(config, 'webServer');
    if (
        server.command !== BROWSER_AI_WEBGPU_SERVER_COMMAND ||
        server.url !== BROWSER_AI_WEBGPU_ORIGIN ||
        server.reuseExistingServer !== false ||
        recordAt(config, 'use').baseURL !== BROWSER_AI_WEBGPU_ORIGIN
    ) {
        throw new Error('Browser AI WebGPU config must own a non-reused isolated server');
    }
    if (config.globalSetup !== BROWSER_AI_WEBGPU_GLOBAL_SETUP) {
        throw new Error('Browser AI WebGPU config must warm the cold first paint before its specs observe it');
    }
    if (config.globalTimeout !== BROWSER_AI_WEBGPU_GLOBAL_TIMEOUT_MS || config.retries !== 0 || config.workers !== 1) {
        throw new Error(
            'Browser AI WebGPU config must bound the whole dedicated proof without retries or parallel tests'
        );
    }
}

function needsResults(
    candidate: UnknownRecord,
    jobName: string,
    result: JobResult,
    overrides: Readonly<Record<string, JobResult>> = {}
): string {
    return JSON.stringify(
        Object.fromEntries(
            arrayAt(jobAt(candidate, jobName), 'needs').map((name) => {
                const dependency = String(name);
                return [dependency, { result: overrides[dependency] ?? result }];
            })
        )
    );
}

function assertGitDeploymentsDisabled(config: UnknownRecord): void {
    const deploymentEnabled = recordAt(recordAt(config, 'git'), 'deploymentEnabled');
    if (deploymentEnabled.main !== false) {
        throw new Error('the Git integration must not deploy main');
    }
    if (deploymentEnabled['**'] !== false) {
        throw new Error('the Git integration must not deploy any other branch');
    }
}

function assertCrossOriginIsolationHeaders(config: UnknownRecord): void {
    const headers = arrayAt(config, 'headers').flatMap((rule) =>
        arrayAt(asRecord(rule, 'header rule'), 'headers').map((header) => asRecord(header, 'header'))
    );
    const served = (key: string, value: string): boolean =>
        headers.some((header) => header.key === key && header.value === value);
    if (
        !served('Cross-Origin-Opener-Policy', 'same-origin') ||
        !served('Cross-Origin-Embedder-Policy', 'require-corp')
    ) {
        throw new Error('the deployed application must stay cross-origin isolated');
    }
}

function assertDailyDeployTrain(candidate: UnknownRecord): string {
    const job = jobAt(candidate, DEPLOY_WEB_JOB);
    if (job.name !== DEPLOY_WEB_JOB_NAME) {
        throw new Error('the daily deploy train must retain its stable name');
    }
    if (job.if !== DEPLOY_WEB_CONDITION) {
        throw new Error('the daily deploy train must run only on the schedule and a dispatch of main');
    }
    const concurrency = job.concurrency === undefined ? {} : recordAt(job, 'concurrency');
    if (concurrency.group !== DEPLOY_WEB_CONCURRENCY_GROUP) {
        throw new Error('the daily deploy train must serialise itself against every other production deploy');
    }
    if (concurrency['cancel-in-progress'] !== false) {
        throw new Error('the daily deploy train must queue behind a running deploy rather than cancel it');
    }
    const needs = arrayAt(job, 'needs').map(String);
    for (const leg of DEPLOY_WEB_NEEDS) {
        if (!needs.includes(leg)) {
            throw new Error(`the daily deploy train must depend on ${leg}`);
        }
    }
    if (needs.length !== DEPLOY_WEB_NEEDS.length) {
        throw new Error('the daily deploy train must depend on exactly the scheduled validation legs');
    }
    const environment = job.environment === undefined ? {} : recordAt(job, 'environment');
    if (environment.name !== DEPLOY_ENVIRONMENT.name || environment.url !== DEPLOY_ENVIRONMENT.url) {
        throw new Error('the daily deploy train must draw its credential from the Production environment');
    }
    const jobEnvironment = recordAt(job, 'env');
    if (jobEnvironment.DEPLOY_CREDENTIAL_PRESENT !== DEPLOY_CREDENTIAL_REFERENCE) {
        throw new Error('the daily deploy train must resolve credential presence without exposing the token');
    }
    if (!VERCEL_CLI_PIN.test(String(jobEnvironment.VERCEL_CLI))) {
        throw new Error('the daily deploy train must pin an exact Vercel CLI version');
    }
    for (const name of DEPLOY_CREDENTIAL_GATED_STEPS) {
        if (stepNamed(job, name).if !== DEPLOY_CREDENTIAL_CONDITION) {
            throw new Error(`${name} must not run without the deployment credential`);
        }
    }
    for (const name of DEPLOY_REVISION_GATED_STEPS) {
        if (stepNamed(job, name).if !== DEPLOY_CHANGED_REVISION_CONDITION) {
            throw new Error(`${name} must not run for a revision production already serves`);
        }
    }
    if (recordAt(stepNamed(job, 'Checkout the validated revision'), 'with').ref !== '${{ github.sha }}') {
        throw new Error('the daily deploy train must build the revision its validation legs reported on');
    }
    const deployment = stringAt(stepNamed(job, 'Deploy the prebuilt revision'), 'run');
    if (!deployment.includes('deploy --prebuilt --prod')) {
        throw new Error('the daily deploy train must deploy the artifact it built from the validated revision');
    }
    if (!deployment.includes('--meta githubCommitSha="$GITHUB_SHA"')) {
        throw new Error('the daily deploy train must record the deployed revision on the deployment');
    }
    const buildStep = stepNamed(job, 'Build the validated revision');
    assertDeployWebBuildRun(stringAt(buildStep, 'run'));
    assertDeployWebJobNoVercelPull(arrayAt(job, 'steps'));
    if (buildStep.env !== undefined) {
        const buildEnv = recordAt(buildStep, 'env');
        if (
            buildEnv.VERCEL_TOKEN !== undefined ||
            buildEnv.VERCEL_ORG_ID !== undefined ||
            buildEnv.VERCEL_PROJECT_ID !== undefined
        ) {
            throw new Error('Build the validated revision must not set Vercel CLI credentials');
        }
    }
    for (const name of VERCEL_CLI_STEPS) {
        const env = recordAt(stepNamed(job, name), 'env');
        if (env.VERCEL_TOKEN !== VERCEL_TOKEN_REFERENCE) {
            throw new Error(`${name} must authenticate from the environment rather than an echoed argument`);
        }
        if (env.VERCEL_ORG_ID !== undefined) {
            throw new Error(`${name} must not pass VERCEL_ORG_ID to the CLI`);
        }
        if (env.VERCEL_PROJECT_ID !== undefined) {
            throw new Error(`${name} must not pass VERCEL_PROJECT_ID to the CLI`);
        }
    }
    // The link step is the one place the org and project ids belong: `vercel link` reads them from
    // the environment, and a missing id links the deploy to whatever the token's default resolves to.
    const linkEnv = recordAt(stepNamed(job, VERCEL_LINK_STEP), 'env');
    for (const [key, reference] of [
        ['VERCEL_TOKEN', VERCEL_TOKEN_REFERENCE],
        ['VERCEL_ORG_ID', VERCEL_ORG_ID_REFERENCE],
        ['VERCEL_PROJECT_ID', VERCEL_PROJECT_ID_REFERENCE],
    ] as const) {
        if (linkEnv[key] !== reference) {
            throw new Error(`${VERCEL_LINK_STEP} must read ${key} from the environment`);
        }
    }
    const aliasStep = stepNamed(job, DEPLOY_WEB_ALIAS_STEP);
    if (aliasStep.id !== 'aliases') {
        throw new Error('the daily deploy train must publish the deployment aliases under a stable step id');
    }
    const aliasEnv = recordAt(aliasStep, 'env');
    if (aliasEnv.DEPLOYMENT_URL !== DEPLOYMENT_URL_REFERENCE) {
        throw new Error('the alias step must read the aliases off the deployment this run just created');
    }
    if (aliasEnv.VERCEL_TOKEN !== VERCEL_TOKEN_REFERENCE || aliasEnv.VERCEL_ORG_ID !== VERCEL_ORG_ID_REFERENCE) {
        throw new Error('the alias step must authenticate its Vercel query from the environment');
    }
    if (stringAt(aliasStep, 'run') !== 'node scripts/resolveVercelDeploymentAliases.ts') {
        throw new Error(
            'the daily deploy train must resolve its aliases through scripts/resolveVercelDeploymentAliases.ts'
        );
    }
    const isolationStep = stepNamed(job, DEPLOY_WEB_ISOLATION_STEP);
    if (recordAt(isolationStep, 'env').ALIASES !== DEPLOYMENT_ALIASES_REFERENCE) {
        throw new Error('the daily deploy train must read its headers back off the public aliases it just resolved');
    }
    if (stringAt(isolationStep, 'run') !== `sh ${DEPLOY_WEB_ISOLATION_SCRIPT}`) {
        throw new Error(`the daily deploy train must grade isolation through ${DEPLOY_WEB_ISOLATION_SCRIPT}`);
    }
    // The grading itself is executed against a fake curl by
    // `scripts/test-health-gate-scripts.sh`; what belongs here is that the
    // script the workflow reaches for still names both headers and still
    // refuses to follow the redirect a restricted deployment URL answers.
    if (
        !isolationScriptSource.includes('cross-origin-opener-policy') ||
        !isolationScriptSource.includes('same-origin') ||
        !isolationScriptSource.includes('cross-origin-embedder-policy') ||
        !isolationScriptSource.includes('require-corp')
    ) {
        throw new Error('the daily deploy train must read the isolation headers back off the deployment');
    }
    if (isolationScriptSource.includes('--location')) {
        throw new Error('the isolation assertion must not follow a redirect off the domain it is grading');
    }
    const serialised = JSON.stringify(job);
    for (const sideEffect of RELEASE_SIDE_EFFECTS) {
        if (sideEffect.test(serialised)) {
            throw new Error(`a daily web deployment must not carry a release side effect: ${sideEffect.source}`);
        }
    }
    const armingReport = stringAt(stepNamed(job, DEPLOY_WEB_CREDENTIAL_REPORT_STEP), 'run');
    for (const precondition of DEPLOY_ARMING_PRECONDITIONS) {
        if (!armingReport.includes(precondition)) {
            throw new Error(`the gated-off report must name every arming precondition, including ${precondition}`);
        }
    }
    const guardStep = stepNamed(job, DEPLOY_WEB_GUARD_STEP);
    if (recordAt(guardStep, 'env').TRAIN_REF !== '${{ github.ref }}') {
        throw new Error('the daily deploy train must read the ref it is about to deploy');
    }
    const resolveStep = stepNamed(job, DEPLOY_WEB_RESOLVE_STEP);
    if (resolveStep.id !== 'production') {
        throw new Error('the daily deploy train must publish its production-revision decision under a stable step id');
    }
    const resolveEnv = recordAt(resolveStep, 'env');
    if (resolveEnv.CANDIDATE_REVISION !== '${{ github.sha }}') {
        throw new Error('the production-revision step must read the revision this run is about to deploy');
    }
    if (resolveEnv.GITHUB_TOKEN !== '${{ github.token }}') {
        throw new Error('the production-revision step must authenticate its ancestry comparison with a GitHub token');
    }
    if (
        resolveEnv.VERCEL_TOKEN !== VERCEL_TOKEN_REFERENCE ||
        resolveEnv.VERCEL_ORG_ID !== VERCEL_ORG_ID_REFERENCE ||
        resolveEnv.VERCEL_PROJECT_ID !== VERCEL_PROJECT_ID_REFERENCE
    ) {
        throw new Error('the production-revision step must authenticate its Vercel query from the environment');
    }
    if (stringAt(resolveStep, 'run') !== 'node scripts/resolveVercelProductionDeployment.ts') {
        throw new Error('the daily deploy train must decide through scripts/resolveVercelProductionDeployment.ts');
    }
    const skipReportStep = stepNamed(job, DEPLOY_WEB_SKIP_REPORT_STEP);
    if (skipReportStep.if !== `${DEPLOY_CREDENTIAL_CONDITION} && steps.production.outputs.deploy != 'true'`) {
        throw new Error(
            'the daily deploy train must report why nothing was deployed only when credentialed but not deploying'
        );
    }
    const skipReportEnv = skipReportStep.env === undefined ? {} : recordAt(skipReportStep, 'env');
    if (skipReportEnv.REASON !== '${{ steps.production.outputs.reason }}') {
        throw new Error('the skip report must read the decision reason the production-revision step published');
    }
    return stringAt(guardStep, 'run');
}

// Promotion is not validation. It must not be able to fail the required Gate.
function assertDeployOutsideSummaries(set: WorkflowSet): void {
    if (arrayAt(jobAt(set.health, 'gate'), 'needs').includes(DEPLOY_WEB_JOB)) {
        throw new Error('the daily deploy train must stay outside the required Gate');
    }
}

function assertGateContract(candidate: UnknownRecord): string {
    const gate = jobAt(candidate, 'gate');
    if (gate.name !== 'Gate' || gate.if !== GATE_CONDITION) {
        throw new Error('the Gate job must retain its stable name and cancellation condition');
    }
    // Job-level `continue-on-error` concludes the required check success over
    // red needs: GitHub reports the job successful whatever the guard ran.
    if (gate['continue-on-error'] !== undefined) {
        throw new Error('the Gate job must not continue on error');
    }
    const step = stepNamed(gate, 'Require selected checks to succeed');
    if (step.if !== GATE_CONDITION) {
        throw new Error("the gate guard step must use its job's cancellation condition");
    }
    if (recordAt(step, 'env').RESULTS !== '${{ toJSON(needs) }}') {
        throw new Error('gate must receive all dependency results through its environment');
    }
    return stringAt(step, 'run');
}

function runResultsGuard(
    script: string,
    results: string,
    extraEnvironment: Readonly<Record<string, string>> = {}
): number | null {
    return spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: { ...process.env, RESULTS: results, ...extraEnvironment },
        shell: false,
    }).status;
}

function assertCredentiallessScanner(candidate: UnknownRecord): void {
    const secrets = jobAt(candidate, 'secrets');
    if (TOKEN_REFERENCE.test(JSON.stringify(secrets))) {
        throw new Error('secret scan job must not reference GitHub tokens or repository secrets');
    }
    const trustedScanner = recordAt(stepNamed(secrets, 'Checkout trusted scanner'), 'with');
    if (
        trustedScanner.ref !== TRUSTED_SCANNER_REF ||
        trustedScanner.path !== 'trusted-scanner' ||
        trustedScanner['persist-credentials'] !== false
    ) {
        throw new Error('secret scanner must come from the trusted base and retain no credentials');
    }
    const scanTarget = recordAt(stepNamed(secrets, 'Checkout scan target'), 'with');
    if (
        scanTarget.ref !== SCAN_TARGET_REF ||
        scanTarget.path !== 'scan-target' ||
        scanTarget['fetch-depth'] !== 0 ||
        scanTarget['persist-credentials'] !== false
    ) {
        throw new Error('secret scan target must retain the complete untrusted history without credentials');
    }
    const positiveControl = stepNamed(secrets, 'Validate secret scanner positive control');
    if (recordAt(positiveControl, 'env').GITLEAKS_EXPECTED_LEAK_EXIT_CODE !== 79) {
        throw new Error('secret scanner positive control must require Gitleaks leak exit code 79');
    }
    const trustedScript = 'sh "$GITHUB_WORKSPACE/trusted-scanner/scripts/run-gitleaks-history-scan.sh"';
    if (!stringAt(positiveControl, 'run').includes(trustedScript)) {
        throw new Error('positive control must execute the trusted scanner script');
    }
    const scan = stepNamed(secrets, 'Scan history for secrets');
    if (stringAt(scan, 'run') !== `${trustedScript} "$GITHUB_WORKSPACE/scan-target/.git"`) {
        throw new Error('secret scan must execute the trusted scanner against the scan target history');
    }
}

const FERMENTER_ADMISSION =
    "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && steps.build-packaged-app.outcome == 'success' }}";

function assertFermenterProof(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const build = stepNamed(job, 'Build the packaged desktop app');
    const capture = stepNamed(job, FERMENTER_CAPTURE);
    const proof = stepNamed(job, FERMENTER_PROOF);
    const upload = stepNamed(job, FERMENTER_UPLOAD);
    expect(build.id).toBe('build-packaged-app');
    expect(steps[steps.indexOf(build) + 1]).toBe(capture);
    expect(steps.indexOf(capture)).toBeLessThan(steps.indexOf(proof));
    expect(steps.indexOf(proof)).toBeLessThan(steps.indexOf(upload));
    expect(capture.if).toBe(FERMENTER_ADMISSION);
    expect(capture.id).toBe('capture-fermenter');
    expect(capture.run).toBe(
        'node scripts/proveDesktopFermenter.ts --capture --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"'
    );
    expect(proof.if).toBe(FERMENTER_ADMISSION);
    expect(proof.id).toBe('prove-fermenter');
    expect(recordAt(proof, 'env')).toEqual({ FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' });
    expect(
        stringAt(proof, 'run').split('\n', 3),
        'Fermenter must execute the proof and capture its exit status'
    ).toEqual([
        'status=0',
        'node scripts/proveDesktopFermenter.ts --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-fermenter-proof-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" || status=$?',
    ]);
    expect(upload.if).toBe(
        "${{ !cancelled() && (steps.prove-fermenter.outcome == 'success' || steps.prove-fermenter.outcome == 'failure') }}"
    );
    for (const step of [capture, proof, upload]) {
        expect(step['continue-on-error']).toBe(true);
    }
    expect(upload.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-fermenter-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-fermenter-proof-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}

function assertPackagedEditorFamilyProof(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const proof = stepNamed(job, PREMIUM_EDITOR_PROOF);
    const upload = stepNamed(job, PREMIUM_EDITOR_UPLOAD);
    expect(steps[steps.indexOf(stepNamed(job, FERMENTER_UPLOAD)) + 1]).toBe(proof);
    expect(steps[steps.indexOf(proof) + 1]).toBe(upload);
    expect(proof).toMatchObject({
        id: 'prove-premium-editors',
        if: FERMENTER_ADMISSION,
        'continue-on-error': true,
        'timeout-minutes': 15,
        env: { FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' },
    });
    expect(stringAt(proof, 'run').trimEnd().split('\n')).toEqual([
        'node scripts/proveDesktopFermenter.ts --family --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-premium-editors-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"',
    ]);
    expect(upload).toMatchObject({
        if: "${{ !cancelled() && (steps.prove-premium-editors.outcome == 'success' || steps.prove-premium-editors.outcome == 'failure') }}",
        'continue-on-error': true,
        uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    });
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-premium-editors-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-premium-editors-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}

function assertPackagedEditorWorkspaceProof(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const proof = stepNamed(job, EDITOR_WORKSPACE_PROOF);
    const upload = stepNamed(job, EDITOR_WORKSPACE_UPLOAD);
    expect(steps[steps.indexOf(stepNamed(job, PREMIUM_EDITOR_UPLOAD)) + 1]).toBe(proof);
    expect(steps[steps.indexOf(proof) + 1]).toBe(upload);
    expect(proof).toMatchObject({
        id: 'prove-editor-workspace',
        if: FERMENTER_ADMISSION,
        'continue-on-error': true,
        'timeout-minutes': 15,
        env: { FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' },
    });
    expect(stringAt(proof, 'run').trimEnd().split('\n')).toEqual([
        'node scripts/proveDesktopFermenter.ts --workspace --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-editor-workspace-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"',
    ]);
    expect(upload).toMatchObject({
        if: "${{ !cancelled() && (steps.prove-editor-workspace.outcome == 'success' || steps.prove-editor-workspace.outcome == 'failure') }}",
        'continue-on-error': true,
        uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    });
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-editor-workspace-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-editor-workspace-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}
function assertPackagedGrandBouleAudition(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const proof = stepNamed(job, 'Observe Grand Boule output audition in the packaged app');
    const upload = stepNamed(job, 'Upload the Grand Boule output audition record');
    expect(steps[steps.indexOf(stepNamed(job, EDITOR_WORKSPACE_UPLOAD)) + 1]).toBe(proof);
    expect(steps[steps.indexOf(proof) + 1]).toBe(upload);
    expect(proof).toMatchObject({
        id: 'prove-grand-boule-audition',
        if: FERMENTER_ADMISSION,
        'continue-on-error': true,
        'timeout-minutes': 15,
        env: { FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' },
    });
    expect(stringAt(proof, 'run').trimEnd().split('\n')).toEqual([
        'if [ "${RUNNER_ENVIRONMENT:-}" = "github-hosted" ]; then',
        '  if ! SwitchAudioSource -t input -s "BlackHole 2ch"; then',
        '    echo "::warning::Could not preselect BlackHole input; the packaged audition will verify the current input"',
        '  fi',
        'else',
        '  echo "::warning::BlackHole input preselection is limited to GitHub-hosted runners"',
        'fi',
        'node scripts/proveDesktopFermenter.ts --audition --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-grand-boule-audition-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"',
    ]);
    expect(upload).toMatchObject({
        if: "${{ !cancelled() && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}",
        'continue-on-error': true,
        uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    });
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-grand-boule-audition-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-grand-boule-audition-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}

function assertGrandBouleBufferComparison(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const comparison = stepNamed(job, GRAND_BOULE_COMPARISON);
    const upload = stepNamed(job, GRAND_BOULE_COMPARISON_UPLOAD);
    expect(steps[steps.indexOf(stepNamed(job, 'Upload the Grand Boule output audition record')) + 1]).toBe(comparison);
    expect(steps[steps.indexOf(comparison) + 1]).toBe(upload);
    expect(comparison).toMatchObject({
        id: 'compare-grand-boule-buffer',
        if: "${{ !cancelled() && github.event_name == 'schedule' && github.ref == 'refs/heads/main' && github.run_attempt == '1' && steps.build-packaged-app.outcome == 'success' && (steps.prove-grand-boule-audition.outcome == 'success' || steps.prove-grand-boule-audition.outcome == 'failure') }}",
        'continue-on-error': true,
        'timeout-minutes': 15,
        env: { FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' },
    });
    expect(stringAt(comparison, 'run').trimEnd().split('\n')).toEqual([
        'if [ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]; then',
        '  exit 2',
        'fi',
        'node scripts/compareDesktopGrandBouleBuffer.ts --baseline "$RUNNER_TEMP/sourdaw-grand-boule-audition-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-grand-boule-buffer-comparison-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"',
    ]);
    expect(upload).toMatchObject({
        if: "${{ !cancelled() && steps.compare-grand-boule-buffer.outcome == 'success' }}",
        'continue-on-error': true,
        uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    });
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-grand-boule-buffer-comparison-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-grand-boule-buffer-comparison-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}

function assertPackagedCrumbsSampler(candidate: UnknownRecord): void {
    const job = jobAt(candidate, 'desktop-measure');
    const steps = jobSteps('nightly.yml', 'desktop-measure', job);
    const proof = stepNamed(job, 'Observe Crumbs Sampler in the packaged app');
    const upload = stepNamed(job, 'Upload the Crumbs Sampler record');
    expect(steps[steps.indexOf(stepNamed(job, GRAND_BOULE_COMPARISON_UPLOAD)) + 1]).toBe(proof);
    expect(steps[steps.indexOf(proof) + 1]).toBe(upload);
    expect(proof).toMatchObject({
        id: 'prove-crumbs-sampler',
        if: FERMENTER_ADMISSION,
        'continue-on-error': true,
        'timeout-minutes': 15,
        env: { FERMENTER_CAPTURE_OUTCOME: '${{ steps.capture-fermenter.outcome }}' },
    });
    expect(stringAt(proof, 'run').trimEnd().split('\n')).toEqual([
        'node scripts/proveDesktopFermenter.ts --crumbs --receipt "$RUNNER_TEMP/sourdaw-fermenter-build-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json" \\',
        '  --json "$RUNNER_TEMP/sourdaw-crumbs-sampler-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT.json"',
    ]);
    expect(upload).toMatchObject({
        if: "${{ !cancelled() && (steps.prove-crumbs-sampler.outcome == 'success' || steps.prove-crumbs-sampler.outcome == 'failure') }}",
        'continue-on-error': true,
        uses: 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
    });
    expect(recordAt(upload, 'with')).toEqual({
        name: 'desktop-crumbs-sampler-${{ github.sha }}-${{ github.run_attempt }}',
        path: '${{ runner.temp }}/sourdaw-crumbs-sampler-${{ github.run_id }}-${{ github.run_attempt }}.json',
        'retention-days': 7,
        'if-no-files-found': 'error',
    });
}

describe('health gates workflow contract', () => {
    it('pins the one-off buffer diagnostic after the canonical audition upload', () => {
        assertGrandBouleBufferComparison(nightly);
        const candidate = cloneWorkflows('buffer comparison displaces canonical evidence').nightly;
        const job = jobAt(candidate, 'desktop-measure');
        const canonicalUpload = stepNamed(job, 'Upload the Grand Boule output audition record');
        const comparisonUpload = stepNamed(job, GRAND_BOULE_COMPARISON_UPLOAD);
        canonicalUpload.with = comparisonUpload.with;
        expect(() => assertPackagedGrandBouleAudition(candidate)).toThrow();

        const comparison = stepNamed(job, GRAND_BOULE_COMPARISON);
        comparison.run = stringAt(comparison, 'run').replace(
            '--json "$RUNNER_TEMP/sourdaw-grand-boule-buffer-comparison-',
            '--json "$RUNNER_TEMP/sourdaw-grand-boule-audition-'
        );
        expect(() => assertGrandBouleBufferComparison(candidate)).toThrow();
    });

    it('pins the Crumbs witness to scheduled main and its matching receipt', () => {
        assertPackagedCrumbsSampler(nightly);
        const name = 'Observe Crumbs Sampler in the packaged app';
        const proof = stepNamed(jobAt(nightly, 'desktop-measure'), name);
        for (const change of [
            { if: FERMENTER_ADMISSION.replace("github.event_name == 'schedule' && ", '') },
            { if: FERMENTER_ADMISSION.replace("github.ref == 'refs/heads/main' && ", '') },
            { run: stringAt(proof, 'run').replace('--crumbs ', '') },
            { run: stringAt(proof, 'run').replace('sourdaw-fermenter-build-', 'different-receipt-') },
        ]) {
            const candidate = cloneWorkflows('altered Crumbs proof').nightly;
            Object.assign(stepNamed(jobAt(candidate, 'desktop-measure'), name), change);
            expect(() => assertPackagedCrumbsSampler(candidate)).toThrow();
        }
    });
    it('pins the separate exact-receipt Grand Boule audition after workspace evidence', () => {
        assertPackagedGrandBouleAudition(nightly);
        const proofName = 'Observe Grand Boule output audition in the packaged app';
        const proof = stepNamed(jobAt(nightly, 'desktop-measure'), proofName);
        for (const change of [
            { if: FERMENTER_ADMISSION.replace("github.event_name == 'schedule' && ", '') },
            { if: FERMENTER_ADMISSION.replace('!cancelled()', 'always()') },
            {
                run: stringAt(proof, 'run').replace(
                    'if [ "${RUNNER_ENVIRONMENT:-}" = "github-hosted" ]; then',
                    'if true; then'
                ),
            },
            { run: stringAt(proof, 'run').replace('SwitchAudioSource -t input -s "BlackHole 2ch"', 'true') },
            { run: stringAt(proof, 'run').replace('--audition ', '') },
            { run: stringAt(proof, 'run').replace('sourdaw-fermenter-build-', 'different-receipt-') },
            { env: { FERMENTER_CAPTURE_OUTCOME: 'success' } },
            { 'continue-on-error': false },
        ]) {
            const candidate = cloneWorkflows('altered audition proof').nightly;
            Object.assign(stepNamed(jobAt(candidate, 'desktop-measure'), proofName), change);
            expect(() => assertPackagedGrandBouleAudition(candidate)).toThrow();
        }
    });

    it('runs the separate workspace observation after the family record with the exact scheduled receipt and narrow upload', () => {
        assertPackagedEditorWorkspaceProof(nightly);
    });

    it('rejects workspace admission, invocation, receipt, ordering and artifact drift', () => {
        const proof = stepNamed(jobAt(nightly, 'desktop-measure'), EDITOR_WORKSPACE_PROOF);
        for (const change of [
            { if: FERMENTER_ADMISSION.replace('!cancelled()', 'always()') },
            { if: FERMENTER_ADMISSION.replace("github.event_name == 'schedule' && ", '') },
            { if: FERMENTER_ADMISSION.replace("github.ref == 'refs/heads/main' && ", '') },
            { if: FERMENTER_ADMISSION.replace(" && steps.build-packaged-app.outcome == 'success'", '') },
            { env: { FERMENTER_CAPTURE_OUTCOME: 'success' } },
            { run: stringAt(proof, 'run').replace('--workspace ', '') },
            { run: stringAt(proof, 'run').replace('sourdaw-fermenter-build-', 'different-receipt-') },
            { 'continue-on-error': false },
            { 'timeout-minutes': 90 },
        ]) {
            const candidate = cloneWorkflows('altered workspace proof').nightly;
            Object.assign(stepNamed(jobAt(candidate, 'desktop-measure'), EDITOR_WORKSPACE_PROOF), change);
            expect(() => assertPackagedEditorWorkspaceProof(candidate)).toThrow();
        }
        for (const change of [
            { path: 'release/desktop/' },
            { name: 'same-artifact-as-family' },
            { 'retention-days': 90 },
        ]) {
            const candidate = cloneWorkflows('broad workspace artifact').nightly;
            Object.assign(
                recordAt(stepNamed(jobAt(candidate, 'desktop-measure'), EDITOR_WORKSPACE_UPLOAD), 'with'),
                change
            );
            expect(() => assertPackagedEditorWorkspaceProof(candidate)).toThrow();
        }
        const candidate = cloneWorkflows('misordered workspace proof').nightly;
        const job = jobAt(candidate, 'desktop-measure');
        const steps = jobSteps('nightly.yml', 'desktop-measure', job);
        const index = steps.indexOf(stepNamed(job, EDITOR_WORKSPACE_PROOF));
        const reordered = [...steps];
        const previous = reordered[index - 1];
        const current = reordered[index];
        if (!previous || !current) {
            throw new Error('missing fixture steps');
        }
        reordered[index - 1] = current;
        reordered[index] = previous;
        job.steps = reordered;
        expect(() => assertPackagedEditorWorkspaceProof(candidate)).toThrow();
    });

    it('runs the packaged family proof after Fermenter, using only its scheduled build receipt and a single JSON artifact', () => {
        assertPackagedEditorFamilyProof(nightly);
    });

    it('rejects altering the editor family proof eligibility, driver, receipt, or upload scope', () => {
        for (const change of [
            { if: FERMENTER_ADMISSION.replace("github.event_name == 'schedule' && ", '') },
            { if: FERMENTER_ADMISSION.replace("github.ref == 'refs/heads/main' && ", '') },
            { if: FERMENTER_ADMISSION.replace(" && steps.build-packaged-app.outcome == 'success'", '') },
            { env: { FERMENTER_CAPTURE_OUTCOME: 'success' } },
            {
                run: stringAt(stepNamed(jobAt(nightly, 'desktop-measure'), PREMIUM_EDITOR_PROOF), 'run').replace(
                    '--family ',
                    ''
                ),
            },
        ]) {
            const candidate = cloneWorkflows('altered packaged family proof').nightly;
            Object.assign(stepNamed(jobAt(candidate, 'desktop-measure'), PREMIUM_EDITOR_PROOF), change);
            expect(() => assertPackagedEditorFamilyProof(candidate)).toThrow();
        }
        const candidate = cloneWorkflows('broad packaged family artifact').nightly;
        recordAt(stepNamed(jobAt(candidate, 'desktop-measure'), PREMIUM_EDITOR_UPLOAD), 'with').path =
            'release/desktop/';
        expect(() => assertPackagedEditorFamilyProof(candidate)).toThrow();
    });

    it('runs the Fermenter proof only for an uncancelled scheduled main build and uploads only its finalized record', () => {
        assertFermenterProof(nightly);
        for (const broadened of [
            FERMENTER_ADMISSION.replace("github.event_name == 'schedule' && ", ''),
            FERMENTER_ADMISSION.replace("github.ref == 'refs/heads/main' && ", ''),
            FERMENTER_ADMISSION.replace(" && steps.build-packaged-app.outcome == 'success'", ''),
            FERMENTER_ADMISSION.replace('!cancelled()', 'always()'),
        ]) {
            const candidate = cloneWorkflows('broadened Fermenter admission').nightly;
            stepNamed(jobAt(candidate, 'desktop-measure'), FERMENTER_PROOF).if = broadened;
            expect(() => assertFermenterProof(candidate)).toThrow();
        }
        const candidate = cloneWorkflows('broad Fermenter artifact').nightly;
        recordAt(stepNamed(jobAt(candidate, 'desktop-measure'), FERMENTER_UPLOAD), 'with').path = '${{ runner.temp }}/';
        expect(() => assertFermenterProof(candidate)).toThrow();
    });

    it('rejects a Nightly shell step that only prints the Fermenter proof command', () => {
        const candidate = cloneWorkflows('printed Fermenter proof command').nightly;
        const proof = stepNamed(jobAt(candidate, 'desktop-measure'), FERMENTER_PROOF);
        proof.run = stringAt(proof, 'run').replace(/^node scripts\/proveDesktopFermenter\.ts /mu, 'echo $&');
        expect(() => assertFermenterProof(candidate)).toThrow(
            'Fermenter must execute the proof and capture its exit status'
        );
    });

    it('registers the hosted quantum producer contract in the global workflow set', () => {
        expect(() => assertHostedQuantumMeasurementWorkflow(hostedQuantumMeasurement)).not.toThrow();
    });

    describe('ledger measurement', () => {
        function measureSteps(set: WorkflowSet): UnknownRecord[] {
            return arrayAt(jobAt(set.ledgerMeasurement, 'measure'), 'steps').map((step) =>
                asRecord(step, 'ledger measurement step')
            );
        }

        function gateWorkflows(set: WorkflowSet): Record<string, unknown> {
            return { 'health-gates.yml': set.health, 'validation.yml': set.validation };
        }

        describe('ledger readers', () => {
            const CODE_EXTENSIONS = new Set(['.ts', '.mts', '.mjs', '.js', '.cjs', '.sh']);
            const LEDGER_FILES = new Set<string>(LINT_LEDGER_FILES);
            const LEDGER_NAMES = [
                ...LINT_LEDGER_FILES.map((file) => basename(file)),
                'LINT_LEDGER_FILES',
                'DEPENDENCY_BOUNDARY_BASELINE_FILES',
            ];
            const RELATIVE_IMPORT = /(?:from|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/gu;

            function codeFiles(directory: string, recurse: boolean): string[] {
                return readdirSync(join(repositoryRoot, directory), { withFileTypes: true }).flatMap((entry) => {
                    const path = directory === '' ? entry.name : `${directory}/${entry.name}`;
                    if (entry.isDirectory()) {
                        return recurse && entry.name !== 'node_modules' ? codeFiles(path, true) : [];
                    }
                    return CODE_EXTENSIONS.has(extname(entry.name)) && !LEDGER_FILES.has(path) ? [path] : [];
                });
            }

            /** The repository-root code files and every code file under `scripts/`, by path. */
            function repositorySources(): Map<string, string> {
                const files = [...codeFiles('', false), ...codeFiles('scripts', true)];
                return new Map(files.map((file) => [file, readFileSync(join(repositoryRoot, file), 'utf8')]));
            }

            function withoutExtension(path: string): string {
                return path.replace(/\.(?:[cm]?[jt]s)$/u, '');
            }

            function importedModules(file: string, source: string): string[] {
                return Array.from(source.matchAll(RELATIVE_IMPORT), (match) =>
                    withoutExtension(
                        relative(repositoryRoot, resolve(repositoryRoot, dirname(file), match[1] ?? ''))
                            .split(sep)
                            .join('/')
                    )
                );
            }

            function readsLive(reader: LedgerReader | undefined): boolean {
                return reader?.kind === 'step' || reader?.kind === 'partial' || reader?.kind === 'helper';
            }

            /**
             * Every file that names a ledger or the ledger constants, and every importer, transitively,
             * of a file the classification says reads a live ledger.
             */
            function derivedLedgerReaders(
                sources: ReadonlyMap<string, string>,
                readers: Readonly<Record<string, LedgerReader>>
            ): string[] {
                const derived = new Set<string>();
                for (const [file, source] of sources) {
                    if (LEDGER_NAMES.some((name) => source.includes(name))) {
                        derived.add(file);
                    }
                }
                let size = 0;
                while (derived.size !== size) {
                    size = derived.size;
                    const live = new Set<string>();
                    for (const file of derived) {
                        if (readsLive(readers[file])) {
                            live.add(withoutExtension(file));
                        }
                    }
                    for (const [file, source] of sources) {
                        if (importedModules(file, source).some((module) => live.has(module))) {
                            derived.add(file);
                        }
                    }
                }
                return [...derived].sort();
            }

            it('classifies exactly the files that name a lint ledger or import a live reader of one', () => {
                expect(derivedLedgerReaders(repositorySources(), LEDGER_READERS)).toEqual(
                    Object.keys(LEDGER_READERS).sort()
                );
            });

            it.each([
                ['names a ledger', `readFileSync('${basename(LINT_LEDGER_FILES[1])}', 'utf8');`],
                ['names the ledger constant', "import { LINT_LEDGER_FILES } from '../lintLedgerCrossing.ts';"],
                ['imports a live reader', "import { readQualityBudget } from '../lintQualityBudget.ts';"],
                ['imports a live test helper', "import { createLintWorkspace } from './helpers/lintMigratedRules.ts';"],
            ])('derives an unclassified spec that %s', (_label, source) => {
                const file = 'scripts/__tests__/unclassifiedLedgerReader.spec.ts';
                const sources = new Map([...repositorySources(), [file, source]]);

                expect(derivedLedgerReaders(sources, LEDGER_READERS)).toContain(file);
                expect(LEDGER_READERS[file]).toBeUndefined();
            });

            it('runs every classified spec in the consistency step and every classified script in its step', () => {
                const steps = measureSteps(workflowSet());
                const specStep = steps.find((step) => step.name === 'Ledger consistency specs');
                const specs = Object.entries(LEDGER_READERS)
                    .filter(([, reader]) => reader.kind === 'spec')
                    .map(([path]) => path);

                expect(specs.every((spec) => spec.endsWith('.spec.ts'))).toBe(true);
                expect(String(specStep?.run).split(' ')).toEqual(expect.arrayContaining(specs));
                expect([...LEDGER_CONSISTENCY_SPECS].sort()).toEqual(specs.sort());
                const readers = Object.values(LEDGER_READERS);
                const readerSteps = readers
                    .filter(
                        (reader): reader is Extract<LedgerReader, { kind: 'step' | 'partial' }> =>
                            reader.kind === 'step' || reader.kind === 'partial'
                    )
                    .map((reader) => reader.step);
                const reasons = readers
                    .filter(
                        (reader): reader is Extract<LedgerReader, { kind: 'excluded' }> => reader.kind === 'excluded'
                    )
                    .map((reader) => reader.reason.trim());
                expect(steps.map((step) => step.name)).toEqual(expect.arrayContaining(readerSteps));
                expect(reasons).not.toContain('');
            });
        });

        it('holds the dispatch-only, read-only, restore-only measurement shape', () => {
            expect(() => assertLedgerMeasurementWorkflow(ledgerMeasurement)).not.toThrow();
            expect(STEP_INVENTORY['ledger-measurement.yml']?.measure).toEqual(
                measureSteps(workflowSet()).map((step) => step.name)
            );
        });

        it.each([
            [
                'actions/cache, which saves after the job',
                {
                    name: 'Cache',
                    uses: 'actions/cache@0123456789abcdef0123456789abcdef01234567',
                    with: { path: 'x', key: 'k' },
                },
            ],
            [
                'actions/cache/save',
                {
                    name: 'Cache',
                    uses: 'actions/cache/save@0123456789abcdef0123456789abcdef01234567',
                    with: { path: 'x', key: 'k' },
                },
            ],
            [
                'setup-node with cache',
                {
                    name: 'Node',
                    uses: 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
                    with: { 'node-version': '26.13.1', cache: 'pnpm', 'package-manager-cache': false },
                },
            ],
            [
                'setup-node with its implicit package-manager cache',
                {
                    name: 'Node',
                    uses: 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
                    with: { 'node-version': '26.13.1' },
                },
            ],
            [
                'an action option that saves a cache',
                { name: 'Tool', uses: './.github/actions/setup-pnpm', with: { 'cache-save': true } },
            ],
        ])('refuses a cache write through %s', (_label, step) => {
            const mutated = cloneWorkflows('ledger measurement cache write');
            arrayAt(jobAt(mutated.ledgerMeasurement, 'measure'), 'steps').splice(4, 0, step);
            expect(() => assertLedgerMeasurementWorkflow(mutated.ledgerMeasurement)).toThrow('must not write a cache');
        });

        it('admits a restore-only cache step', () => {
            const mutated = cloneWorkflows('ledger measurement cache restore');
            arrayAt(jobAt(mutated.ledgerMeasurement, 'measure'), 'steps').splice(4, 0, {
                name: 'Restore',
                uses: 'actions/cache/restore@0123456789abcdef0123456789abcdef01234567',
                with: { path: 'x', key: 'k' },
            });
            expect(() => assertLedgerMeasurementWorkflow(mutated.ledgerMeasurement)).not.toThrow();
        });

        it('refuses a conditional or softened measurement step', () => {
            const conditional = cloneWorkflows('ledger measurement conditional');
            stepNamed(jobAt(conditional.ledgerMeasurement, 'measure'), 'Lint').if = 'false';
            expect(() => assertLedgerMeasurementWorkflow(conditional.ledgerMeasurement)).toThrow(
                'must run unconditionally'
            );
            const softened = cloneWorkflows('ledger measurement softened');
            stepNamed(jobAt(softened.ledgerMeasurement, 'measure'), 'Validate the dependency graph')[
                'continue-on-error'
            ] = true;
            expect(() => assertLedgerMeasurementWorkflow(softened.ledgerMeasurement)).toThrow(
                'must run unconditionally'
            );
        });

        it('refuses a trigger other than dispatch, a loosened run-name, or wider permissions', () => {
            const pushed = cloneWorkflows('ledger measurement push');
            recordAt(pushed.ledgerMeasurement, 'on').push = { branches: ['main'] };
            expect(() => assertLedgerMeasurementWorkflow(pushed.ledgerMeasurement)).toThrow('workflow_dispatch alone');
            const renamed = cloneWorkflows('ledger measurement run-name');
            renamed.ledgerMeasurement['run-name'] = 'Ledger ${{ inputs.head }}';
            expect(() => assertLedgerMeasurementWorkflow(renamed.ledgerMeasurement)).toThrow('run-name');
            const widened = cloneWorkflows('ledger measurement permissions');
            widened.ledgerMeasurement.permissions = { contents: 'write' };
            expect(() => assertLedgerMeasurementWorkflow(widened.ledgerMeasurement)).toThrow('contents: read');
        });

        function mutatedRun(label: string, step: string, mutate: (run: string) => string): UnknownRecord {
            const mutated = cloneWorkflows(label);
            const target = stepNamed(jobAt(mutated.ledgerMeasurement, 'measure'), step);
            const before = String(target.run);
            target.run = mutate(before);
            expect(target.run).not.toBe(before);
            return mutated.ledgerMeasurement;
        }

        const PAIR_STEP = 'Require the pair branch';
        const ANCESTRY_STEP = 'Require the measured commit on main';
        const MERGE_STEP = 'Merge the head into the measured main';
        const ANCESTRY_GUARD = 'if ! git merge-base --is-ancestor "$GITHUB_SHA" FETCH_HEAD; then';
        const HEAD_CHECK = `test "$(git rev-parse --verify --end-of-options 'FETCH_HEAD^{commit}')" = "$HEAD_INPUT"`;
        const MERGE_LINE = '  merge --no-ff --no-edit "$HEAD_INPUT"';

        function lines(run: string): string[] {
            return run.trimEnd().split('\n');
        }

        /** Wraps the lines from `from` through `through` (inclusive) of a body in `open` ... `close`. */
        function wrap(run: string, from: string, through: string, open: string, close: string): string {
            const body = lines(run);
            const start = body.findIndex((line) => line.trim() === from.trim());
            const end = body.findIndex((line, index) => index >= start && line.trim() === through.trim());
            expect(start).toBeGreaterThanOrEqual(0);
            expect(end).toBeGreaterThanOrEqual(start);
            return [...body.slice(0, start), open, ...body.slice(start, end + 1), close, ...body.slice(end + 1)].join(
                '\n'
            );
        }

        it.each<[string, string, (run: string) => string]>([
            [
                'a pair branch guard that admits refs/heads/main',
                PAIR_STEP,
                (run) =>
                    run.replace(
                        'expected="refs/heads/ledger-measurement/${HEAD_INPUT}/${GITHUB_SHA}"',
                        'expected="refs/heads/main"'
                    ),
            ],
            [
                'a pair branch guard that admits any main of the head',
                PAIR_STEP,
                (run) => run.replace('/${GITHUB_SHA}"', '/"*'),
            ],
            [
                'a pair branch refusal whose exit 1 became :',
                PAIR_STEP,
                (run) => {
                    const at = run.lastIndexOf('exit 1');
                    return `${run.slice(0, at)}:${run.slice(at + 'exit 1'.length)}`;
                },
            ],
            ['a head verification whose exit 1 became :', PAIR_STEP, (run) => run.replace('exit 1', ':')],
            [
                'a pair branch step without set -euo pipefail',
                PAIR_STEP,
                (run) => run.replace('set -euo pipefail\n', ''),
            ],
            [
                'a commented ancestor check',
                ANCESTRY_STEP,
                (run) =>
                    lines(run)
                        .map((line, index, all) =>
                            index >= all.findIndex((text) => text === ANCESTRY_GUARD) ? `# ${line}` : line
                        )
                        .join('\n'),
            ],
            [
                'an ancestor check nested in a branch that never runs',
                ANCESTRY_STEP,
                (run) => wrap(run, ANCESTRY_GUARD, 'fi', 'if false; then', 'fi'),
            ],
            [
                'a main fetch that swallows its failure',
                ANCESTRY_STEP,
                (run) =>
                    run.replace(
                        'git fetch --no-tags origin refs/heads/main',
                        'git fetch --no-tags origin refs/heads/main || :'
                    ),
            ],
            [
                'a merge that swallows its failure',
                MERGE_STEP,
                (run) => run.replace(MERGE_LINE, `${MERGE_LINE} || true`),
            ],
            [
                'a head fetch followed by ; true',
                MERGE_STEP,
                (run) =>
                    run.replace(
                        'git fetch --no-tags origin "$HEAD_INPUT"',
                        'git fetch --no-tags origin "$HEAD_INPUT"; true'
                    ),
            ],
            ['a commented rev-parse test', MERGE_STEP, (run) => run.replace(HEAD_CHECK, `# ${HEAD_CHECK}`)],
            ['a dropped head verification', MERGE_STEP, (run) => run.replace('FETCH_HEAD^{commit}', 'FETCH_HEAD')],
            [
                'a dropped origin/main pin',
                MERGE_STEP,
                (run) => run.replace('git update-ref refs/remotes/origin/main "$GITHUB_SHA"\n', ''),
            ],
            [
                'an early exit before the merge',
                MERGE_STEP,
                (run) =>
                    run.replace(
                        'git fetch --no-tags origin "$HEAD_INPUT"',
                        'exit 0\ngit fetch --no-tags origin "$HEAD_INPUT"'
                    ),
            ],
            [
                'a heredoc that swallows the head check through the merge',
                MERGE_STEP,
                (run) => wrap(run, HEAD_CHECK, MERGE_LINE, ": <<'DISABLED'", 'DISABLED'),
            ],
            [
                'a function wrapper that is defined but never called',
                MERGE_STEP,
                (run) => wrap(run, HEAD_CHECK, MERGE_LINE, 'f() {', '}'),
            ],
            [
                'an if false around the merge',
                MERGE_STEP,
                (run) =>
                    wrap(
                        run,
                        'git -c user.name=ledger-measurement -c user.email=ledger-measurement@users.noreply.github.com \\',
                        MERGE_LINE,
                        'if false; then',
                        'fi'
                    ),
            ],
            [
                'an eval of the merge',
                MERGE_STEP,
                (run) => run.replace(MERGE_LINE, `  eval true # ${MERGE_LINE.trim()}`),
            ],
            ['an enforcer that appends || true', 'Lint', (run) => `${run} || true`],
            [
                'an enforcer run through another command',
                'Validate the dependency graph',
                () => 'echo pnpm deps:validate',
            ],
            ['an install that drops --frozen-lockfile', 'Install dependencies', () => 'pnpm install'],
        ])('refuses %s by naming the step', (label, step, mutate) => {
            expect(() => assertLedgerMeasurementWorkflow(mutatedRun(label, step, mutate))).toThrow(
                `ledger-measurement.yml step ${step} must run exactly its pinned body`
            );
        });

        it('admits a body that differs only in trailing whitespace', () => {
            const padded = mutatedRun('ledger measurement trailing whitespace', MERGE_STEP, (run) =>
                lines(run)
                    .map((line) => `${line}  `)
                    .join('\n')
                    .concat('\n\n')
            );
            expect(() => assertLedgerMeasurementWorkflow(padded)).not.toThrow();
        });

        it.each<[string, (set: WorkflowSet) => void, string]>([
            [
                'a BASH_ENV on a pinned step',
                (set) => {
                    recordAt(stepNamed(jobAt(set.ledgerMeasurement, 'measure'), MERGE_STEP), 'env').BASH_ENV = './x';
                },
                `step ${MERGE_STEP} must keep its pinned env exactly`,
            ],
            [
                'a shell override on a pinned step',
                (set) => {
                    stepNamed(jobAt(set.ledgerMeasurement, 'measure'), ANCESTRY_STEP).shell = 'sh {0}';
                },
                `step ${ANCESTRY_STEP} must carry only name, run`,
            ],
            [
                'a job-level default shell',
                (set) => {
                    jobAt(set.ledgerMeasurement, 'measure').defaults = { run: { shell: 'sh {0}' } };
                },
                'job measure must carry no env or defaults',
            ],
            [
                'a workflow-level env',
                (set) => {
                    set.ledgerMeasurement.env = { BASH_ENV: './x' };
                },
                'must carry no workflow-level env or defaults',
            ],
        ])('refuses %s', (label, mutate, message) => {
            const mutated = cloneWorkflows(label);
            mutate(mutated);
            expect(() => assertLedgerMeasurementWorkflow(mutated.ledgerMeasurement)).toThrow(message);
        });

        it('refuses a measurement that drops or reorders its ancestor step', () => {
            const dropped = cloneWorkflows('ledger measurement drop ancestry');
            const list = arrayAt(jobAt(dropped.ledgerMeasurement, 'measure'), 'steps');
            list.splice(
                list.findIndex((step) => asRecord(step, 'step').name === ANCESTRY_STEP),
                1
            );
            expect(() => assertLedgerMeasurementWorkflow(dropped.ledgerMeasurement)).toThrow('in order');
        });

        describe('pair branch guard, executed', () => {
            const head = 'b'.repeat(40);
            const main = 'c'.repeat(40);

            function runGuard(githubRef: string, headInput = head): number | null {
                const run = String(stepNamed(jobAt(ledgerMeasurement, 'measure'), PAIR_STEP).run);
                return spawnSync('bash', ['--noprofile', '--norc', '-c', run], {
                    encoding: 'utf8',
                    env: {
                        PATH: process.env.PATH ?? '',
                        HEAD_INPUT: headInput,
                        GITHUB_REF: githubRef,
                        GITHUB_SHA: main,
                    },
                }).status;
            }

            it('admits exactly the pair branch of the head and the run commit', () => {
                expect(runGuard(`refs/heads/ledger-measurement/${head}/${main}`)).toBe(0);
            });

            it.each([
                ['refs/heads/main', 'refs/heads/main'],
                ['the pair branch of another head', `refs/heads/ledger-measurement/${main}/${main}`],
                ['the pair branch of another main', `refs/heads/ledger-measurement/${head}/${head}`],
                ['a nested name under the pair branch', `refs/heads/ledger-measurement/${head}/${main}/x`],
                ['a tag of the pair name', `refs/tags/ledger-measurement/${head}/${main}`],
                ['the branch without its refs/heads prefix', `ledger-measurement/${head}/${main}`],
            ])('refuses %s', (_label, githubRef) => {
                expect(runGuard(githubRef)).toBe(1);
            });

            it('refuses a head that is not a full lower-case commit id even on its own pair branch', () => {
                const upper = head.toUpperCase();
                expect(runGuard(`refs/heads/ledger-measurement/${upper}/${main}`, upper)).toBe(1);
            });
        });

        describe('main ancestry and head merge, executed against a fixture repository', () => {
            type Fixture = {
                root: string;
                remote: string;
                base: string;
                main: string;
                side: string;
                head: string;
                tag: string;
            };
            let fixture: Fixture | undefined;

            afterAll(() => {
                if (fixture !== undefined) {
                    rmSync(fixture.root, { recursive: true, force: true });
                }
            });

            function commit(directory: string, file: string): string {
                writeFileSync(join(directory, file), `${file}\n`);
                fixtureGit(directory, ['add', file]);
                fixtureGit(directory, [
                    '-c',
                    'user.name=f',
                    '-c',
                    'user.email=f@example.com',
                    'commit',
                    '-q',
                    '-m',
                    file,
                ]);
                return fixtureGit(directory, ['rev-parse', 'HEAD']);
            }

            /** main is base -> main; side forks from base; head builds on main; tag is an annotated tag of head. */
            function repository(): Fixture {
                if (fixture !== undefined) {
                    return fixture;
                }
                const root = mkdtempSync(join(tmpdir(), 'sourdaw-ledger-measurement-'));
                const source = join(root, 'source');
                const remote = join(root, 'remote.git');
                mkdirSync(source);
                fixtureGit(source, ['init', '-q', '-b', 'main']);
                const base = commit(source, 'base.txt');
                const main = commit(source, 'main.txt');
                fixtureGit(source, ['checkout', '-q', '-b', 'side', base]);
                const side = commit(source, 'side.txt');
                fixtureGit(source, ['checkout', '-q', '-b', 'head', main]);
                const head = commit(source, 'head.txt');
                fixtureGit(source, [
                    '-c',
                    'user.name=f',
                    '-c',
                    'user.email=f@example.com',
                    'tag',
                    '-a',
                    '-m',
                    't',
                    'measured',
                    head,
                ]);
                const tag = fixtureGit(source, ['rev-parse', 'refs/tags/measured']);
                fixtureGit(root, ['init', '-q', '--bare', '-b', 'main', remote]);
                fixtureGit(remote, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
                fixtureGit(source, ['push', '-q', remote, 'main', 'side', 'head', 'refs/tags/measured']);
                fixture = { root, remote, base, main, side, head, tag };
                return fixture;
            }

            /** Runs one step's live body in a fresh clone checked out at `checkout`. */
            function runStep(step: string, env: { GITHUB_SHA: string; HEAD_INPUT?: string }, checkout: string) {
                const { root, remote } = repository();
                const clone = mkdtempSync(join(root, 'run-'));
                fixtureGit(root, ['clone', '-q', remote, clone]);
                fixtureGit(clone, ['checkout', '-q', '--detach', checkout]);
                const run = String(stepNamed(jobAt(ledgerMeasurement, 'measure'), step).run);
                const result = spawnSync('bash', ['--noprofile', '--norc', '-c', run], {
                    cwd: clone,
                    encoding: 'utf8',
                    env: {
                        PATH: process.env.PATH ?? '',
                        HOME: root,
                        GIT_CONFIG_GLOBAL: '/dev/null',
                        GIT_CONFIG_NOSYSTEM: '1',
                        ...env,
                    },
                });
                return { status: result.status, clone };
            }

            it('admits a measured commit main contains', () => {
                const { main } = repository();
                expect(runStep(ANCESTRY_STEP, { GITHUB_SHA: main }, main).status).toBe(0);
            });

            it('refuses a measured commit main does not contain', () => {
                const { side } = repository();
                expect(runStep(ANCESTRY_STEP, { GITHUB_SHA: side }, side).status).toBe(1);
            });

            it('merges the exact head into the measured commit and pins origin/main to it', () => {
                const { main, head } = repository();
                const { status, clone } = runStep(MERGE_STEP, { GITHUB_SHA: main, HEAD_INPUT: head }, main);
                expect(status).toBe(0);
                expect(fixtureGit(clone, ['rev-parse', 'HEAD^1', 'HEAD^2']).split('\n')).toEqual([main, head]);
                expect(fixtureGit(clone, ['rev-parse', 'refs/remotes/origin/main'])).toBe(main);
            });

            it('refuses a head input that names a tag object, before merging', () => {
                const { main, tag } = repository();
                const { status, clone } = runStep(MERGE_STEP, { GITHUB_SHA: main, HEAD_INPUT: tag }, main);
                expect(status).not.toBe(0);
                expect(fixtureGit(clone, ['rev-parse', 'HEAD'])).toBe(main);
            });

            it('refuses a checkout that is not the measured commit, before fetching the head', () => {
                const { base, main, head } = repository();
                const { status, clone } = runStep(MERGE_STEP, { GITHUB_SHA: main, HEAD_INPUT: head }, base);
                expect(status).not.toBe(0);
                expect(fixtureGit(clone, ['rev-parse', 'HEAD'])).toBe(base);
            });
        });

        describe('setup-pnpm composite', () => {
            const action = asRecord(
                parseDocument(
                    readFileSync(join(repositoryRoot, '.github/actions/setup-pnpm/action.yml'), 'utf8')
                ).toJS(),
                'setup-pnpm action'
            );

            function compositeSteps(clone: UnknownRecord): UnknownRecord[] {
                return arrayAt(recordAt(clone, 'runs'), 'steps').map((step) => asRecord(step, 'setup-pnpm step'));
            }

            function setupNode(clone: UnknownRecord): UnknownRecord {
                const step = compositeSteps(clone).find(
                    (candidate) =>
                        typeof candidate.uses === 'string' && candidate.uses.startsWith('actions/setup-node@')
                );
                return recordAt(asRecord(step, 'setup-node step'), 'with');
            }

            it('sets Node up with the package-manager cache off and saves no cache', () => {
                expect(() => assertSetupPnpmActionCacheFree(action)).not.toThrow();
            });

            it('refuses a composite whose setup-node drops package-manager-cache: false', () => {
                const mutated = structuredClone(action);
                delete setupNode(mutated)['package-manager-cache'];
                expect(() => assertSetupPnpmActionCacheFree(mutated)).toThrow('package-manager-cache: false');
            });

            it('refuses a composite whose setup-node names a cache', () => {
                const mutated = structuredClone(action);
                setupNode(mutated).cache = 'pnpm';
                expect(() => assertSetupPnpmActionCacheFree(mutated)).toThrow('must not write a cache');
            });

            it('refuses a composite step that saves a cache', () => {
                const mutated = structuredClone(action);
                arrayAt(recordAt(mutated, 'runs'), 'steps').push({
                    uses: 'actions/cache@0123456789abcdef0123456789abcdef01234567',
                    with: { path: 'x', key: 'k' },
                });
                expect(() => assertSetupPnpmActionCacheFree(mutated)).toThrow('must not write a cache');
            });
        });

        it('keeps the measurement off the required Gate', () => {
            expect(() => assertLedgerMeasurementOutsideGate(gateWorkflows(workflowSet()))).not.toThrow();
            const called = cloneWorkflows('gate calls ledger measurement');
            recordAt(called.health, 'jobs').ledger = { uses: './.github/workflows/ledger-measurement.yml' };
            expect(() => assertLedgerMeasurementOutsideGate(gateWorkflows(called))).toThrow(
                'health-gates.yml must not call, wait on or read ledger-measurement.yml'
            );
            const read = cloneWorkflows('gate reads ledger measurement');
            const gateStep = stepNamed(jobAt(read.health, 'gate'), 'Require selected checks to succeed');
            gateStep.run = `${String(gateStep.run)}\n# ${LEDGER_MEASUREMENT_JOB_NAME}`;
            expect(() => assertLedgerMeasurementOutsideGate(gateWorkflows(read))).toThrow(
                'health-gates.yml must not call'
            );
            const validation = cloneWorkflows('validation waits on ledger measurement');
            recordAt(validation.validation, 'jobs').ledger = { uses: './.github/workflows/ledger-measurement.yml' };
            expect(() => assertLedgerMeasurementOutsideGate(gateWorkflows(validation))).toThrow(
                'validation.yml must not call'
            );
        });

        it('refuses a job named Gate in the measurement', () => {
            const minted = cloneWorkflows('ledger measurement Gate');
            jobAt(minted.ledgerMeasurement, 'measure').name = 'Gate';
            expect(() => assertLedgerMeasurementWorkflow(minted.ledgerMeasurement)).toThrow(
                `must stay ${LEDGER_MEASUREMENT_JOB_NAME}`
            );
        });
    });

    it('resolves the hosted WASM output directory only after a runner is assigned', () => {
        const job = jobAt(hostedWasm, 'build-artifacts');
        expect(recordAt(job, 'env').BUILD_OUTPUT_DIRECTORY).toBeUndefined();
        expect(recordAt(stepNamed(job, 'Build and qualify complete artifact'), 'env')).toEqual({
            BUILD_OUTPUT_DIRECTORY: '${{ runner.temp }}/qualified-wasm-artifacts',
        });

        const invalidJobEnvironment = structuredClone(hostedWasm);
        recordAt(jobAt(invalidJobEnvironment, 'build-artifacts'), 'env').BUILD_OUTPUT_DIRECTORY =
            '${{ runner.temp }}/qualified-wasm-artifacts';
        expect(() => assertHostedWasmWorkflow(invalidJobEnvironment)).toThrow('no job-level output directory');
    });

    it('keeps hosted WASM generation unprivileged, head-bound and complete', () => {
        expect(() => assertHostedWasmWorkflow(hostedWasm)).not.toThrow();
        const gate = structuredClone(hostedWasm);
        jobAt(gate, 'build-artifacts').name = 'Gate';
        expect(() => assertHostedWasmWorkflow(gate)).toThrow('distinct check name');
        jobAt(gate, 'build-artifacts').name = 'HeavyGate';
        expect(() => assertHostedWasmWorkflow(gate)).toThrow('distinct check name');
        const permissions = structuredClone(hostedWasm);
        recordAt(permissions, 'permissions').contents = 'write';
        expect(() => assertHostedWasmWorkflow(permissions)).toThrow('read-only');
        const wrongHead = structuredClone(hostedWasm);
        recordAt(stepNamed(jobAt(wrongHead, 'build-artifacts'), 'Checkout source head'), 'with').ref =
            '${{ github.sha }}';
        expect(() => assertHostedWasmWorkflow(wrongHead)).toThrow('exact head');
        const wrongControl = structuredClone(hostedWasm);
        recordAt(stepNamed(jobAt(wrongControl, 'build-artifacts'), 'Checkout workflow control'), 'with').ref =
            '${{ github.sha }}';
        expect(() => assertHostedWasmWorkflow(wrongControl)).toThrow('workflow control');
        const sourceBootstrap = structuredClone(hostedWasm);
        stepNamed(jobAt(sourceBootstrap, 'build-artifacts'), 'Set up pnpm').uses =
            './source/.github/actions/setup-pnpm';
        expect(() => assertHostedWasmWorkflow(sourceBootstrap)).toThrow('pnpm setup from workflow control');
        const controlTarget = structuredClone(hostedWasm);
        recordAt(stepNamed(jobAt(controlTarget, 'build-artifacts'), 'Set up pnpm'), 'with').package_json_file =
            'control/package.json';
        expect(() => assertHostedWasmWorkflow(controlTarget)).toThrow('pnpm target from the source manifest');
        const privileged = structuredClone(hostedWasm);
        privileged.on = { pull_request_target: {} };
        expect(() => assertHostedWasmWorkflow(privileged)).toThrow('unprivileged PR trigger');
        // The paths filter must stay exactly the plan's selection inputs: a
        // dropped crate would stop a stale package from ever being rebuilt.
        const narrowed = structuredClone(hostedWasm);
        const narrowedTrigger = recordAt(recordAt(narrowed, 'on'), 'pull_request');
        narrowedTrigger.paths = arrayAt(narrowedTrigger, 'paths').filter((path) => path !== 'crates/daw-io/**');
        expect(() => assertHostedWasmWorkflow(narrowed)).toThrow('filtered to the selection inputs');
        const unfiltered = structuredClone(hostedWasm);
        delete recordAt(recordAt(unfiltered, 'on'), 'pull_request').paths;
        expect(() => assertHostedWasmWorkflow(unfiltered)).toThrow('filtered to the selection inputs');
        const omitted = structuredClone(hostedWasm);
        removeStepNamed(jobAt(omitted, 'build-artifacts'), 'Build and qualify complete artifact');
        expect(() => assertHostedWasmWorkflow(omitted)).toThrow('complete ordered build steps');
        const unqualified = structuredClone(hostedWasm);
        recordAt(stepNamed(jobAt(unqualified, 'build-artifacts'), 'Upload qualified artifact'), 'with').path = '.';
        expect(() => assertHostedWasmWorkflow(unqualified)).toThrow('only qualified output');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    // On PR #3116 a comment-only review ran this workflow, every job skipped,
    // and GitHub read the skipped `Gate` as satisfying the required check.
    // A draft must not recreate that: Gate runs and fails, and no other event
    // mints the name.
    it('lets only a pull-request run mint the required Gate', () => {
        expect(workflowDocument.errors).toEqual([]);
        expect(nightlyDocument.errors).toEqual([]);
        expect(Object.keys(recordAt(workflow, 'on'))).toEqual([...HEALTH_GATES_TRIGGERS]);
        expect(Object.keys(recordAt(validationWorkflow, 'on'))).toEqual([...VALIDATION_TRIGGERS]);
        expect(Object.keys(recordAt(nightly, 'on')).sort()).toEqual([...NIGHTLY_TRIGGERS]);
        expect(nightly.name).toBe('Nightly');
        expect(() => assertRequiredCheckIsolation(workflowSet())).not.toThrow();
        expect(() => assertPullRequestWorkflowIsolation(workflow)).not.toThrow();
        expect(() => assertNightlyWorkflowIsolation(nightly)).not.toThrow();
        expect(() => assertNightlyPermissions(nightly)).not.toThrow();
        expect(() => assertNightlyConcurrencyContract(nightly)).not.toThrow();

        const triggerRefusal =
            'health-gates.yml must answer to pull_request open, push, reopen, and draft-state events alone';
        const reviewTriggered = cloneWorkflows('review-triggered');
        recordAt(reviewTriggered.health, 'on').pull_request_review = { types: ['submitted'] };
        expect(() => assertRequiredCheckIsolation(reviewTriggered)).toThrow(triggerRefusal);

        for (const events of [
            { pull_request: { types: ['labeled', 'synchronize'] } },
            { pull_request: { types: ['opened'] }, workflow_run: { workflows: ['Health gates'] } },
            { pull_request_target: { types: ['opened'] } },
        ]) {
            const widenedTrigger = cloneWorkflows('widened trigger');
            widenedTrigger.health.on = events;
            expect(() => assertRequiredCheckIsolation(widenedTrigger)).toThrow(triggerRefusal);
        }

        const skippableGate = cloneWorkflows('skippable gate');
        jobAt(skippableGate.health, 'gate').if = '${{ !cancelled() }}';
        expect(() => assertRequiredCheckIsolation(skippableGate)).toThrow('Gate must run after cancellation');

        // Gating Gate on the draft flag skips it for every draft, and a skipped Gate passes.
        const draftSkippedGate = cloneWorkflows('draft-skipped gate');
        jobAt(draftSkippedGate.health, 'gate').if = 'github.event.pull_request.draft == false';
        expect(() => assertRequiredCheckIsolation(draftSkippedGate)).toThrow('Gate must run after cancellation');

        const skippableGateStep = cloneWorkflows('skippable gate step');
        stepNamed(jobAt(skippableGateStep.health, 'gate'), 'Require selected checks to succeed').if =
            'github.event.pull_request.draft == false';
        expect(() => assertRequiredCheckIsolation(skippableGateStep)).toThrow('Gate must run after cancellation');

        const silentDraft = cloneWorkflows('silent draft');
        const gateStep = stepNamed(jobAt(silentDraft.health, 'gate'), 'Require selected checks to succeed');
        gateStep.run = stringAt(gateStep, 'run').replace('pull request is a draft', 'draft ignored');
        expect(() => assertRequiredCheckIsolation(silentDraft)).toThrow(
            'Gate must fail when the pull request is a draft'
        );

        const ungatedCheckRun = cloneWorkflows('ungated check run');
        delete jobAt(ungatedCheckRun.health, 'scope').if;
        expect(() => assertRequiredCheckIsolation(ungatedCheckRun)).toThrow(
            'the selected checks must run only for a non-draft pull request'
        );

        const strandedCron = cloneWorkflows('stranded cron');
        arrayAt(recordAt(strandedCron.nightly, 'on'), 'schedule')[0] = { cron: '0 4 * * *' };
        expect(() => assertRequiredCheckIsolation(strandedCron)).toThrow(
            'the nightly cron must survive the move to nightly.yml'
        );

        const shadowedNightlyGate = cloneWorkflows('shadowed nightly gate');
        jobAt(shadowedNightlyGate.nightly, 'secrets').name = REQUIRED_CHECK_NAME;
        expect(() => assertRequiredCheckIsolation(shadowedNightlyGate)).toThrow('nightly.yml must not name a job Gate');

        const leakingDeploy = asRecord(structuredClone(workflow), 'leaking deploy workflow');
        recordAt(leakingDeploy, 'jobs')[DEPLOY_WEB_JOB] = jobAt(nightly, DEPLOY_WEB_JOB);
        expect(() => assertPullRequestWorkflowIsolation(leakingDeploy)).toThrow(
            'the pull-request workflow must not define deploy-web'
        );

        const mintingGate = asRecord(structuredClone(nightly), 'minting-gate nightly');
        recordAt(mintingGate, 'jobs').gate = jobAt(workflow, 'gate');
        expect(() => assertNightlyWorkflowIsolation(mintingGate)).toThrow('the nightly train must not mint Gate');

        const impostorGate = asRecord(structuredClone(nightly), 'impostor-gate nightly');
        recordAt(impostorGate, 'jobs')['fake-gate'] = { name: 'Gate', needs: ['decide'] };
        expect(() => assertNightlyWorkflowIsolation(impostorGate)).toThrow('the nightly train must not mint Gate');

        const namelessGateId = asRecord(structuredClone(nightly), 'nameless-gate-id nightly');
        recordAt(namelessGateId, 'jobs').Gate = { needs: ['decide'] };
        expect(() => assertNightlyWorkflowIsolation(namelessGateId)).toThrow('the nightly train must not mint Gate');

        // GitHub names an unnamed job's check run after its job id, so an
        // unnamed `Gate`-keyed job mints the required context exactly as a
        // `name: Gate` declaration would. The isolation sweep must read the id
        // as the name in every file, not only in nightly.yml.
        const namelessGateIdInValidation = cloneWorkflows('nameless-gate-id validation');
        recordAt(namelessGateIdInValidation.validation, 'jobs').Gate = { needs: ['decide'] };
        expect(() => assertRequiredCheckIsolation(namelessGateIdInValidation)).toThrow(
            'validation.yml must not name a job Gate'
        );

        const droppedNightlyLeg = asRecord(structuredClone(nightly), 'dropped-leg nightly');
        delete recordAt(droppedNightlyLeg, 'jobs')['nightly-report'];
        expect(() => assertNightlyWorkflowIsolation(droppedNightlyLeg)).toThrow('nightly must define nightly-report');

        // The `reviewTriggered` probe above already routes an extra health-gates
        // trigger through the same on-keys equality this block asserted inline,
        // so a second unrouted `pull_request_target` mutant would pin nothing.
        // The nightly trigger set has no such routed probe: this one exercises
        // the production pin rather than restating it inline.
        const extraPullRequestOnNightly = cloneWorkflows('extra pull_request nightly');
        recordAt(extraPullRequestOnNightly.nightly, 'on').pull_request = {};
        expect(() => assertRequiredCheckIsolation(extraPullRequestOnNightly)).toThrow(
            'the nightly workflow must own exactly the schedule and dispatch events'
        );

        expect(() => assertWorkflowPermissions(workflow)).not.toThrow();
        expect(() => assertWorkflowPermissions(validationWorkflow)).not.toThrow();
        expect(() => assertConcurrencyContract(workflow)).not.toThrow();
        expect(() => assertNoJobLevelConcurrency(workflow, 'health-gates.yml')).not.toThrow();
        expect(() => assertNoJobLevelConcurrency(validationWorkflow, 'validation.yml')).not.toThrow();
        expect(() => assertNoJobLevelConcurrency(nightly, 'nightly.yml', DEPLOY_WEB_JOB)).not.toThrow();

        const missingPullRequestAccess = asRecord(structuredClone(workflow), 'missing pull-request permission');
        delete recordAt(missingPullRequestAccess, 'permissions')['pull-requests'];
        expect(() => assertWorkflowPermissions(missingPullRequestAccess)).toThrow(
            'workflow must grant only read access to contents and pull requests'
        );

        const widenedPullRequestAccess = asRecord(structuredClone(workflow), 'widened pull-request permission');
        recordAt(widenedPullRequestAccess, 'permissions')['pull-requests'] = 'write';
        expect(() => assertWorkflowPermissions(widenedPullRequestAccess)).toThrow(
            'workflow must grant only read access to contents and pull requests'
        );
    });

    it('runs no end-to-end test in any pull-request workflow', () => {
        expect(() => assertNoPullRequestEndToEnd(workflowSet())).not.toThrow();
        // The end-to-end sources are still typechecked: that executes no test.
        expect(stringAt(stepNamed(jobAt(validationWorkflow, 'static'), 'End-to-end types'), 'run')).toBe(
            'pnpm typecheck:e2e'
        );

        const smoke = cloneWorkflows('smoke job in validation');
        recordAt(smoke.validation, 'jobs').smoke = {
            'runs-on': 'ubuntu-latest',
            steps: [{ name: 'Run offline smoke set', run: 'pnpm test:e2e tests/e2e/smoke.spec.ts --retries=0' }],
        };
        expect(() => assertNoPullRequestEndToEnd(smoke)).toThrow('executes Playwright');

        const playwrightImage = cloneWorkflows('playwright container in the gate workflow');
        recordAt(playwrightImage.health, 'jobs').shard = {
            container: { image: 'mcr.microsoft.com/playwright:v1.65.1-noble' },
            steps: [],
        };
        expect(() => assertNoPullRequestEndToEnd(playwrightImage)).toThrow('runs in a Playwright image');

        const reusableE2e = cloneWorkflows('reusable end-to-end caller');
        recordAt(reusableE2e.health, 'jobs').affected = { needs: 'scope', uses: './.github/workflows/heavy-gates.yml' };
        expect(() => assertNoPullRequestEndToEnd(reusableE2e)).toThrow('pull requests may call only validation.yml');

        const directRun = cloneWorkflows('direct playwright run in the gate workflow');
        recordAt(directRun.health, 'jobs').shard = { steps: [{ name: 'Run', run: 'pnpm exec playwright test' }] };
        expect(() => assertNoPullRequestEndToEnd(directRun)).toThrow('executes Playwright');
    });

    it('uses HTTP/1.1 for the Rust and server health gate step', () => {
        const rustHealthStep = stepNamed(jobAt(validationWorkflow, 'rust'), 'Server and Rust workspace health gates');
        expect(stringAt(rustHealthStep, 'run')).toBe('node --run health:server:full');
        expect(recordAt(rustHealthStep, 'env').CARGO_HTTP_MULTIPLEXING).toBe('false');
    });

    it('keeps the pull-request grouping key and forbids cancelling matrix shards', () => {
        const cancellingReview = asRecord(structuredClone(workflow), 'cancelling review workflow');
        recordAt(cancellingReview, 'concurrency')['cancel-in-progress'] =
            "${{ github.event_name == 'pull_request' || (github.event_name == 'pull_request_review' && github.event.review.state == 'approved') }}";
        expect(() => assertConcurrencyContract(cancellingReview)).toThrow(
            'only a newer pull-request run may cancel in-progress work'
        );
        const splitPullRequest = asRecord(structuredClone(workflow), 'split pull-request workflow');
        recordAt(splitPullRequest, 'concurrency').group = 'health-gates-${{ github.run_id }}';
        expect(() => assertConcurrencyContract(splitPullRequest)).toThrow(
            'workflow must group runs by pull request or ref'
        );
        const pausingPullRequest = asRecord(structuredClone(workflow), 'pausing pull-request workflow');
        recordAt(pausingPullRequest, 'concurrency')['cancel-in-progress'] = false;
        expect(() => assertConcurrencyContract(pausingPullRequest)).toThrow(
            'only a newer pull-request run may cancel in-progress work'
        );
        const cancellingNightly = asRecord(structuredClone(nightly), 'cancelling nightly workflow');
        recordAt(cancellingNightly, 'concurrency')['cancel-in-progress'] = true;
        expect(() => assertNightlyConcurrencyContract(cancellingNightly)).toThrow(
            'nightly must not cancel an in-progress train'
        );
        // A constant job-level group with cancellation on the nightly e2e matrix
        // would let queued shards cancel the in-progress ones: GitHub evaluates a
        // job-level `concurrency` as its own group, independent of the
        // workflow-level one this lane serializes on.
        // Only deploy-web is allowlisted, so a job-level group anywhere else
        // in nightly must trip the sweep.
        const shardCancellingNightly = asRecord(structuredClone(nightly), 'shard-cancelling nightly');
        jobAt(shardCancellingNightly, 'e2e').concurrency = { group: 'e2e-shards', 'cancel-in-progress': true };
        expect(() => assertNoJobLevelConcurrency(shardCancellingNightly, 'nightly.yml', DEPLOY_WEB_JOB)).toThrow(
            'nightly.yml job e2e must not carry job-level concurrency'
        );
    });

    it('resolves PR scope without a repository checkout for every validation caller', () => {
        const workflows = Object.fromEntries(
            readdirSync(join(repositoryRoot, '.github/workflows'))
                .filter((file) => /\.ya?ml$/.test(file))
                .map((file) => [file, loadWorkflow(file).parsed])
        );
        expect(() => assertRepositoryIndependentScope(validationWorkflow, workflows)).not.toThrow();
        const checkout = structuredClone(validationWorkflow);
        arrayAt(jobAt(checkout, 'decide'), 'steps').unshift({ name: 'Checkout', uses: 'actions/checkout@pinned' });
        expect(() => assertRepositoryIndependentScope(checkout, workflows)).toThrow(
            'API-only scope must not acquire a repository checkout or extra step'
        );
        for (const name of [PATHS_FILTER_FIRST_ATTEMPT_STEP, PATHS_FILTER_RETRY_STEP]) {
            const noToken = structuredClone(validationWorkflow);
            recordAt(stepNamed(jobAt(noToken, 'decide'), name), 'with').token = '';
            expect(() => assertRepositoryIndependentScope(noToken, workflows)).toThrow('pinned PR API path');
            const localFilters = structuredClone(validationWorkflow);
            recordAt(stepNamed(jobAt(localFilters, 'decide'), name), 'with').filters = 'filters.yml';
            expect(() => assertRepositoryIndependentScope(localFilters, workflows)).toThrow('inline filters');
        }
        const nonPrCaller = structuredClone(workflows);
        recordAt(nonPrCaller['health-gates.yml']!, 'on').workflow_dispatch = {};
        expect(() => assertRepositoryIndependentScope(validationWorkflow, nonPrCaller)).toThrow(
            'health-gates.yml must call validation only on pull_request'
        );
        const unreadable = structuredClone(workflows);
        recordAt(unreadable['health-gates.yml']!, 'permissions')['pull-requests'] = 'none';
        expect(() => assertRepositoryIndependentScope(validationWorkflow, unreadable)).toThrow(
            'changed-files API read permission'
        );
        const healthGates = workflows['health-gates.yml'];
        if (healthGates === undefined) {
            throw new Error('health-gates.yml missing from the workflow directory');
        }
        const newCaller = { ...workflows, 'another.yml': structuredClone(healthGates) };
        expect(() => assertRepositoryIndependentScope(validationWorkflow, newCaller)).toThrow(
            'account for every validation caller'
        );
        // runScopeScript executes the real inline shell in a fresh empty directory.
        expect(runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', { WEB: 'true' })).toMatchObject({
            web: 'true',
            code: 'true',
        });
    });

    it('requires an unconditional blocking preflight before planning', () => {
        assertRequiredScopePlan(workflow);
        for (const change of ['if', 'continue-on-error'] as const) {
            const candidate = asRecord(structuredClone(workflow), 'softened preflight');
            stepNamed(jobAt(candidate, 'scope'), 'Check changed files early')[change] =
                change === 'if' ? 'false' : true;
            expect(() => assertRequiredScopePlan(candidate)).toThrow(
                'required scope must block on changed-file preflight'
            );
        }
        const missing = asRecord(structuredClone(workflow), 'missing preflight');
        const steps = arrayAt(jobAt(missing, 'scope'), 'steps');
        steps.splice(
            steps.findIndex((step) => asRecord(step, 'step').name === 'Check changed files early'),
            1
        );
        expect(() => assertRequiredScopePlan(missing)).toThrow();

        for (const depth of [0, 1]) {
            const badDepth = asRecord(structuredClone(workflow), 'bad depth');
            recordAt(stepNamed(jobAt(badDepth, 'scope'), 'Checkout'), 'with')['fetch-depth'] = depth;
            expect(() => assertRequiredScopePlan(badDepth)).toThrow(
                'required scope must bootstrap depth-2 checkout without persisted credentials'
            );
        }
        const softenedFetch = asRecord(structuredClone(workflow), 'softened fetch');
        stepNamed(jobAt(softenedFetch, 'scope'), 'Fetch planning history')['continue-on-error'] = true;
        expect(() => assertRequiredScopePlan(softenedFetch)).toThrow(
            'required scope must block on bounded planning-history fetch'
        );
        const missingFetch = asRecord(structuredClone(workflow), 'missing fetch');
        const fetchSteps = arrayAt(jobAt(missingFetch, 'scope'), 'steps');
        fetchSteps.splice(
            fetchSteps.findIndex((step) => asRecord(step, 'step').name === 'Fetch planning history'),
            1
        );
        expect(() => assertRequiredScopePlan(missingFetch)).toThrow();
    });

    it('keeps the required scope and full nightly train separate', () => {
        const scopeScript = assertScopeContract(validationWorkflow);
        // A broad profile no path filter claims (a non-Markdown file under docs/) is still code, so
        // lint and boundaries run; only the documentation profile answers no.
        expect(runScopeScript(scopeScript, 'pull_request')).toEqual({
            heavy: 'false',
            rust: 'false',
            server: 'false',
            e2e: 'false',
            web: 'false',
            code: 'true',
            tooling: 'false',
            guard: 'false',
        });
        expect(runScopeScript(scopeScript, 'pull_request', { PROFILE: 'docs' })).toMatchObject({ code: 'false' });
        const nightlyScope = assertNightlyScopeContract(nightly);
        expect(runScopeScript(nightlyScope, 'schedule')).toEqual(FORCED_SCOPE_OUTPUTS);
        expect(runScopeScript(nightlyScope, 'workflow_dispatch')).toEqual(FORCED_SCOPE_OUTPUTS);
        const gatedNightly = asRecord(structuredClone(nightly), 'gated nightly decide');
        jobAt(gatedNightly, 'decide').if = "github.event_name == 'schedule'";
        expect(() => assertNightlyScopeContract(gatedNightly)).toThrow(
            'nightly decide must run on every scheduled and dispatched run'
        );
        const skippableDecide = asRecord(structuredClone(validationWorkflow), 'skippable decide');
        jobAt(skippableDecide, 'decide').if = 'false';
        expect(() => assertScopeContract(skippableDecide)).toThrow('decide must run for every pull request');
        const undisclosedWebScope = asRecord(
            structuredClone(validationWorkflow),
            'undisclosed web scope validationWorkflow'
        );
        recordAt(jobAt(undisclosedWebScope, 'decide'), 'outputs').web = HEAVY_OUTPUT_REFERENCE;
        expect(() => assertScopeContract(undisclosedWebScope)).toThrow(
            'decide web output must expose steps.scope.outputs.web'
        );
        // Caller outputs are pinned even when the heavy flag is false on PRs.
        const unexportedHeavy = asRecord(structuredClone(validationWorkflow), 'unexported heavy validationWorkflow');
        delete recordAt(recordAt(recordAt(unexportedHeavy, 'on'), 'workflow_call'), 'outputs').heavy;
        expect(() => assertScopeContract(unexportedHeavy)).toThrow(
            'validation.yml must export exactly the eight scope outputs to its callers'
        );
    });

    it('treats an unclassified path as code-bearing and prose as nothing to check', () => {
        const scopeScript = assertScopeContract(validationWorkflow);
        expect(() => assertUnclassifiedFallback(validationWorkflow)).not.toThrow();
        expect(() => assertProseSkippingJobs(validationWorkflow)).not.toThrow();
        expect(() => assertGateScriptScopeClaims(validationWorkflow)).not.toThrow();

        expect(runScopeScript(scopeScript, 'pull_request', { UNCLASSIFIED: 'true' })).toEqual({
            heavy: 'false',
            rust: 'true',
            server: 'true',
            e2e: 'true',
            web: 'true',
            code: 'true',
            tooling: 'false',
            guard: 'true',
        });
        expect(runScopeScript(scopeScript, 'pull_request', { WEB: 'true' })).toMatchObject({
            rust: 'false',
            code: 'true',
            guard: 'false',
        });
        // The e2e verdict means only "the head touches the browser surface": it
        // selects lint and boundaries, never an end-to-end test run. A head that
        // changes only browser sources therefore still carries code.
        expect(runScopeScript(scopeScript, 'pull_request', { E2E: 'true' })).toEqual({
            heavy: 'false',
            rust: 'false',
            server: 'false',
            e2e: 'true',
            web: 'false',
            code: 'true',
            tooling: 'false',
            guard: 'false',
        });
        expect(selectedPrValidationJobs(runScopeScript(scopeScript, 'pull_request', { E2E: 'true' }))).toEqual(
            expect.arrayContaining(['lint', 'boundaries'])
        );
        expect(selectedPrValidationJobs(runScopeScript(scopeScript, 'pull_request', { E2E: 'true' }))).not.toContain(
            'smoke'
        );

        const exemptMetadata = asRecord(structuredClone(validationWorkflow), 'metadata-exempt validationWorkflow');
        const filterOptions = recordAt(stepNamed(jobAt(exemptMetadata, 'decide'), 'Filter changed paths'), 'with');
        filterOptions.filters = stringAt(filterOptions, 'filters').replace(
            "- '!docs/**'",
            "- '!docs/**'\n  - '!.github/ISSUE_TEMPLATE/**'"
        );
        expect(() => assertUnclassifiedFallback(exemptMetadata)).toThrow(
            'repository metadata is machine-read and must not be exempt'
        );

        const anyPatternWins = asRecord(structuredClone(validationWorkflow), 'any-pattern validationWorkflow');
        recordAt(stepNamed(jobAt(anyPatternWins, 'decide'), 'Filter changed paths'), 'with')['predicate-quantifier'] =
            'some';
        expect(() => assertUnclassifiedFallback(anyPatternWins)).toThrow(
            'path filters must subtract negated patterns instead of matching on any one of them'
        );

        const conditionalInventory = asRecord(
            structuredClone(validationWorkflow),
            'conditional inventory validationWorkflow'
        );
        jobAt(conditionalInventory, 'static').if = CODE_CONDITION;
        expect(() => assertProseSkippingJobs(conditionalInventory)).toThrow(
            'wasm freshness and the script contracts answer to prose-classified changes, so static must stay unconditional'
        );

        const alwaysLinting = asRecord(structuredClone(validationWorkflow), 'unconditional lint validationWorkflow');
        delete jobAt(alwaysLinting, 'lint').if;
        expect(() => assertProseSkippingJobs(alwaysLinting)).toThrow('lint must skip a head that carries only prose');

        // Mutation-kill: the split's rust gate script dropping out of the rust
        // scope re-opens the unclaimed-script hole — a pull request touching
        // only that script resolves rust=false, because `unclassified`
        // subtracts `scripts/**`, and skips every cargo leg.
        const unclaimedRustGate = asRecord(structuredClone(validationWorkflow), 'unclaimed rust gate script');
        const unclaimedFilterStep = stepNamed(jobAt(unclaimedRustGate, 'decide'), PATHS_FILTER_FIRST_ATTEMPT_STEP);
        recordAt(unclaimedFilterStep, 'with').filters = stringAt(
            recordAt(unclaimedFilterStep, 'with'),
            'filters'
        ).replace(`  - '${RUST_GATE_SCRIPT}'\n`, '');
        expect(() => assertGateScriptScopeClaims(unclaimedRustGate)).toThrow(
            'the rust scope must claim the rust and collaboration server gate scripts'
        );
    });

    // Lint and boundaries police the TypeScript debt ledgers; no Rust, server or
    // native job reads one. Timeout: 6 spawns x SPAWN_CEILING_MS.
    it('selects the web scope and no Rust or native job for a lint or boundary ledger change', () => {
        const scopeScript = assertScopeContract(validationWorkflow);
        for (const ledger of [
            'eslint-suppressions.json',
            'oxlint-quality-baseline.json',
            '.dependency-cruiser-known-violations-contract-reexports.json',
        ]) {
            for (const [paths, e2e] of [
                [[ledger], 'false'],
                [[ledger, 'src/app/bootstrap.ts'], 'true'],
            ] as const) {
                const scope = runScopeScript(scopeScript, 'pull_request', pathFilterVerdicts(paths));
                expect(scope, paths.join(' + ')).toEqual({
                    heavy: 'false',
                    rust: 'false',
                    server: 'false',
                    e2e,
                    web: 'true',
                    code: 'true',
                    tooling: 'false',
                    guard: 'false',
                });
                expect(selectedPrValidationJobs(scope), paths.join(' + ')).toEqual([
                    'decide',
                    'static',
                    'lint',
                    'boundaries',
                    'build',
                    'dependency-review',
                    'pr-secrets',
                ]);
            }
        }
    }, 60_000);

    // Timeout: 9 spawns x SPAWN_CEILING_MS (6 discovered assets + 2 negative controls + 1 fixture).
    it('selects the Rust and native jobs for every Rust-read asset under src/ or public/', () => {
        const expectedAssets = [
            'public/wasm/daw-dsp/daw_dsp_bg.wasm',
            'src/modules/Arrangement/models/DeviceLegalParameterValues.json',
            'src/modules/AudioEngine/services/grinderAudioParamContract.json',
            'src/modules/AudioEngine/services/proofAppliedParameterContract.json',
            'src/modules/AudioEngine/wasm/daw_dsp.js',
            'src/modules/Project/services/__tests__/fixtures/scalaParity.json',
        ];
        const discovered = collectCrateExternalAssets(repositoryRoot);
        expect(discovered.map((asset) => asset.path)).toEqual(expectedAssets);
        expect(() => assertCrateExternalPathsClaimedByRustFilter(validationWorkflow, repositoryRoot)).not.toThrow();

        const scopeScript = assertScopeContract(validationWorkflow);
        for (const asset of discovered) {
            const scope = runScopeScript(scopeScript, 'pull_request', pathFilterVerdicts([asset.path]));
            expect(scope, asset.path).toEqual({
                heavy: 'false',
                rust: 'true',
                server: 'false',
                e2e: 'true',
                web: 'true',
                code: 'true',
                tooling: 'false',
                guard: 'false',
            });
            const jobs = selectedPrValidationJobs(scope);
            expect(jobs, asset.path).toEqual(
                expect.arrayContaining([
                    'rust',
                    'native-macos',
                    'native-windows',
                    'native-linux',
                    'native-windows-crate',
                    'static',
                    'lint',
                    'boundaries',
                    'build',
                    'dependency-review',
                    'pr-secrets',
                ])
            );
            expect(jobs, asset.path).not.toContain('tooling-unit');
        }

        // Negative controls: rust: must not widen to src/** or public/**.
        for (const unrelated of ['src/app/bootstrap.ts', 'public/wasm/scoring/scoring_bg.wasm']) {
            expect(runScopeScript(scopeScript, 'pull_request', pathFilterVerdicts([unrelated])), unrelated).toEqual({
                heavy: 'false',
                rust: 'false',
                server: 'false',
                e2e: 'true',
                web: 'true',
                code: 'true',
                tooling: 'false',
                guard: 'false',
            });
        }

        // Unclassified fixture directory read by crates/daw-collab/src/persistence.rs still runs Rust.
        expect(
            runScopeScript(scopeScript, 'pull_request', pathFilterVerdicts(['tests/fixtures/sdaw/probe.sdaw']))
        ).toMatchObject({ rust: 'true' });

        // Mutation-kill: dropping any one of the six entries from validation.yml fails the guard naming that path.
        for (const assetPath of expectedAssets) {
            const mutated = asRecord(structuredClone(validationWorkflow), `missing ${assetPath}`);
            const filterOptions = recordAt(
                stepNamed(jobAt(mutated, 'decide'), PATHS_FILTER_FIRST_ATTEMPT_STEP),
                'with'
            );
            const originalFilters = stringAt(filterOptions, 'filters');
            const updatedFilters = originalFilters.replace(`  - '${assetPath}'\n`, '');
            expect(updatedFilters, assetPath).not.toBe(originalFilters);
            filterOptions.filters = updatedFilters;
            expect(() => assertCrateExternalPathsClaimedByRustFilter(mutated, repositoryRoot), assetPath).toThrow(
                assetPath
            );
        }

        // Scanner mutation-kill fixtures in isolated temp repos.
        const makeWorkflowWithRustFilters = (patterns: readonly string[]): UnknownRecord => {
            const cloned = asRecord(structuredClone(validationWorkflow), 'temp workflow');
            const filterOptions = recordAt(stepNamed(jobAt(cloned, 'decide'), PATHS_FILTER_FIRST_ATTEMPT_STEP), 'with');
            filterOptions.filters =
                patterns.length === 0
                    ? 'rust: []\n'
                    : `rust:\n${patterns.map((pattern) => `  - '${pattern}'`).join('\n')}\n`;
            return cloned;
        };

        const positiveRoot = mkdtempSync(join(tmpdir(), 'sourdaw-rust-asset-pos-'));
        const negativeRoot = mkdtempSync(join(tmpdir(), 'sourdaw-rust-asset-neg-'));
        try {
            const writeFixture = (root: string, relPath: string, content = '{}') => {
                const fullPath = join(root, relPath);
                mkdirSync(dirname(fullPath), { recursive: true });
                writeFileSync(fullPath, content);
            };

            writeFixture(positiveRoot, 'src/modules/Example/contract.json');
            writeFixture(positiveRoot, 'src/modules/Example/manifest.json');
            writeFixture(positiveRoot, 'src/modules/Example/raw.json');
            writeFixture(positiveRoot, 'src/modules/Example/afterLifetime.json');
            writeFixture(positiveRoot, 'src/modules/Example/glue.js', 'export {};\n');
            writeFixture(positiveRoot, 'public/example.wasm', '');
            writeFixture(positiveRoot, 'src/modules/Example/fixtures/sample.json');

            writeFixture(
                positiveRoot,
                'crates/fake-crate/tests/probe.rs',
                [
                    'pub const A: &str = include_str!("../../../src/modules/Example/contract.json");',
                    'pub const B: &str = include_str!(r#"../../../src/modules/Example/raw.json"#);',
                ].join('\n')
            );
            writeFixture(
                positiveRoot,
                'crates/fake-crate/src/lib.rs',
                [
                    "pub fn borrow<'a>(x: &'a str) -> &'a str { x }",
                    'pub const URL: &str = "https://example.invalid/src/modules/Ignored/not-a-comment.json";',
                    'pub const M: &str = include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/modules/Example/manifest.json"));',
                    'pub const L: &str = include_str!("../../../src/modules/Example/afterLifetime.json");',
                    'pub const D: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../../src/modules/Example/fixtures");',
                ].join('\n')
            );
            writeFixture(
                positiveRoot,
                'crates/fake-crate/tests/helper.mjs',
                [
                    "import '../../../src/modules/Example/glue.js';",
                    "const wasmPath = '../../../public/example.wasm';",
                    'export { wasmPath };',
                ].join('\n')
            );

            const positivePaths = collectCrateExternalAssets(positiveRoot).map((asset) => asset.path);
            expect(positivePaths).toEqual([
                'public/example.wasm',
                'src/modules/Example/afterLifetime.json',
                'src/modules/Example/contract.json',
                'src/modules/Example/fixtures',
                'src/modules/Example/glue.js',
                'src/modules/Example/manifest.json',
                'src/modules/Example/raw.json',
            ]);

            // Directory entry is not satisfied by a bare non-glob path, and is satisfied by `/**`.
            const nonDirPaths = positivePaths.filter((path) => path !== 'src/modules/Example/fixtures');
            expect(() =>
                assertCrateExternalPathsClaimedByRustFilter(
                    makeWorkflowWithRustFilters([...nonDirPaths, 'src/modules/Example/fixtures']),
                    positiveRoot
                )
            ).toThrow('src/modules/Example/fixtures');
            expect(() =>
                assertCrateExternalPathsClaimedByRustFilter(
                    makeWorkflowWithRustFilters([...nonDirPaths, 'src/modules/Example/fixtures/**']),
                    positiveRoot
                )
            ).not.toThrow();

            // Negative fixture: all referenced files exist on disk, so only filtering suppresses them.
            writeFixture(negativeRoot, 'src/modules/Ignored/line.json');
            writeFixture(negativeRoot, 'src/modules/Ignored/block.json');
            writeFixture(negativeRoot, 'src/modules/Ignored/bench.json');
            writeFixture(negativeRoot, 'src/modules/Ignored/url.json');
            writeFixture(
                negativeRoot,
                'crates/fake-crate/src/lib.rs',
                [
                    "pub fn f<'a>(x: &'a str) -> &'a str { x }",
                    '// include_str!("../../../src/modules/Ignored/line.json")',
                    '/* include_str!("../../../src/modules/Ignored/block.json") */',
                    'pub const URL: &str = "https://example.invalid/src/modules/Ignored/url.json";',
                ].join('\n')
            );
            writeFixture(
                negativeRoot,
                'crates/fake-crate/benches/bench.mjs',
                "import '../../../src/modules/Ignored/bench.json';\n"
            );
            expect(collectCrateExternalAssets(negativeRoot)).toEqual([]);
            expect(() =>
                assertCrateExternalPathsClaimedByRustFilter(makeWorkflowWithRustFilters([]), negativeRoot)
            ).not.toThrow();
        } finally {
            rmSync(positiveRoot, { recursive: true, force: true });
            rmSync(negativeRoot, { recursive: true, force: true });
        }
    }, 90_000);

    // Timeout: 4 spawns x SPAWN_CEILING_MS.
    it('forces every scope for a root file no filter names, alone or beside a ledger', () => {
        const scopeScript = assertScopeContract(validationWorkflow);
        for (const paths of [
            ['unclaimed-baseline.json'],
            ['.unclaimed-rc'],
            ['eslint-suppressions.json', 'unclaimed-baseline.json'],
            ['config/eslint-suppressions.json'],
        ]) {
            expect(
                runScopeScript(scopeScript, 'pull_request', pathFilterVerdicts(paths)),
                paths.join(' + ')
            ).toMatchObject({ rust: 'true', server: 'true', e2e: 'true', web: 'true', code: 'true' });
        }
    }, 40_000);

    it('uses the affected profile to skip app jobs for known tooling and agent documentation', () => {
        const scopeScript = assertScopeContract(validationWorkflow);
        const tooling = runScopeScript(scopeScript, 'pull_request', {
            PROFILE: 'tooling',
            WEB: 'true',
            UNCLASSIFIED: 'true',
        });
        expect(tooling).toEqual({
            heavy: 'false',
            rust: 'false',
            server: 'false',
            e2e: 'false',
            web: 'false',
            code: 'true',
            tooling: 'true',
            guard: 'false',
        });
        expect(selectedPrValidationJobs(tooling)).toEqual([
            'decide',
            'static',
            'lint',
            'boundaries',
            'tooling-unit',
            'dependency-review',
            'pr-secrets',
        ]);
        const docs = runScopeScript(scopeScript, 'pull_request', {
            PROFILE: 'docs',
            UNCLASSIFIED: 'true',
        });
        expect(docs).toEqual({
            heavy: 'false',
            rust: 'false',
            server: 'false',
            e2e: 'false',
            web: 'false',
            code: 'false',
            tooling: 'false',
            guard: 'false',
        });
        expect(selectedPrValidationJobs(docs)).toEqual(['decide', 'static', 'dependency-review', 'pr-secrets']);
        // A narrow profile still forces every product scope off, browser surface included.
        expect(
            runScopeScript(scopeScript, 'pull_request', { PROFILE: 'tooling', WEB: 'true', E2E: 'true' })
        ).toMatchObject({ e2e: 'false', web: 'false', code: 'true', tooling: 'true' });
        const review = runScopeScript(scopeScript, 'pull_request_review', {
            PROFILE: 'tooling',
            WEB: 'true',
            UNCLASSIFIED: 'true',
        });
        expect(review).toMatchObject({
            heavy: 'true',
            rust: 'true',
            server: 'true',
            e2e: 'true',
            web: 'true',
            code: 'true',
            tooling: 'false',
            guard: 'true',
        });
        expect(selectedPrValidationJobs(review)).toContain('build');
        const staticSteps = jobSteps('validation.yml', 'static', jobAt(validationWorkflow, 'static'));
        for (const name of [
            'Script types',
            'Format',
            'Release proof',
            'Agent delivery scripts',
            'Health gate infrastructure',
        ]) {
            expect(stepNamed(jobAt(validationWorkflow, 'static'), name).if).toBeUndefined();
        }
        for (const name of [
            'App types',
            'Test types',
            'End-to-end types',
            'Desktop shell types',
            'Command argument schemas',
            'Test collection scope',
            'Barrel mock coverage',
            'Device write boundary census',
        ]) {
            expect(stepNamed(jobAt(validationWorkflow, 'static'), name).if).toBe(
                "needs.decide.outputs.tooling != 'true'"
            );
        }
        expect(staticSteps).toHaveLength(STEP_INVENTORY['validation.yml']!.static!.length);
        expect(jobAt(validationWorkflow, 'tooling-unit').if).toBe("needs.decide.outputs.tooling == 'true'");
        // The runner account holds uninspectable same-UID processes, so the guard
        // storage specs run only in the isolated unit account.
        expect(stringAt(stepNamed(jobAt(validationWorkflow, 'tooling-unit'), 'Run script suite'), 'run')).toBe(
            "pnpm test:run scripts --exclude='**/releaseProof.spec.ts' --exclude='**/agentDeliveryScripts.spec.ts'" +
                " --exclude='**/resourceGuardStorage.spec.ts' --exclude='**/resourceGuard.spec.ts'" +
                " --exclude='**/resourceGuardShowOutput.spec.ts'"
        );
    });

    // Timeout: 7 spawns x SPAWN_CEILING_MS.
    it('retries a transient changed-paths API failure and refuses to resolve an empty verdict', () => {
        expect(() => assertDecideFilterRetryContract(validationWorkflow)).not.toThrow();

        // A real verdict resolves the scope whatever produced it; an empty
        // verdict — both attempts failed or never ran — must fail the script
        // rather than read as false and skip every lane under a green job.
        const scopeScript = assertScopeContract(validationWorkflow);
        expect(runScopeScript(scopeScript, 'pull_request')).toEqual({
            heavy: 'false',
            rust: 'false',
            server: 'false',
            e2e: 'false',
            web: 'false',
            code: 'true',
            tooling: 'false',
            guard: 'false',
        });
        for (const [name] of PATHS_FILTER_VERDICT_ENV) {
            expect(() => runScopeScript(scopeScript, 'pull_request', { [name]: '' })).toThrow('No scope verdict');
        }

        // Mutation-kill: a first attempt that fails the job on a transient 500
        // blocks Gate again, and a retry carrying its own softening would
        // report green whatever it ran.
        const hardenedFirstAttempt = asRecord(structuredClone(validationWorkflow), 'hardened first filter attempt');
        delete stepNamed(jobAt(hardenedFirstAttempt, 'decide'), PATHS_FILTER_FIRST_ATTEMPT_STEP)['continue-on-error'];
        expect(() => assertDecideFilterRetryContract(hardenedFirstAttempt)).toThrow(
            'the first paths-filter attempt must continue on error so its retry can absorb a transient API failure'
        );
        const softenedRetry = cloneWorkflows('softened retry filter attempt');
        stepNamed(jobAt(softenedRetry.validation, 'decide'), PATHS_FILTER_RETRY_STEP)['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softenedRetry)).toThrow(
            `validation.yml job decide step ${PATHS_FILTER_RETRY_STEP} must not continue on error`
        );

        // Mutation-kill: a retry gated on anything but the first attempt's
        // failure either never runs or runs on every outcome.
        const widenedRetry = asRecord(structuredClone(validationWorkflow), 'widened retry condition');
        stepNamed(jobAt(widenedRetry, 'decide'), PATHS_FILTER_RETRY_STEP).if = '${{ !cancelled() }}';
        expect(() => assertDecideFilterRetryContract(widenedRetry)).toThrow(
            'the retry must run exactly when the first paths-filter attempt failed'
        );

        // Mutation-kill: a retry fired at once lands inside the same upstream
        // outage as the first attempt and fails with it (#8045).
        const removedBackoff = asRecord(structuredClone(validationWorkflow), 'removed retry backoff');
        const removedBackoffSteps = arrayAt(jobAt(removedBackoff, 'decide'), 'steps');
        const removedStep = stepNamed(jobAt(removedBackoff, 'decide'), PATHS_FILTER_BACKOFF_STEP);
        removedBackoffSteps.splice(removedBackoffSteps.indexOf(removedStep), 1);
        expect(() => assertDecideFilterRetryContract(removedBackoff)).toThrow(
            `missing workflow step: ${PATHS_FILTER_BACKOFF_STEP}`
        );
        const instantBackoff = asRecord(structuredClone(validationWorkflow), 'instant retry backoff');
        stepNamed(jobAt(instantBackoff, 'decide'), PATHS_FILTER_BACKOFF_STEP).run = 'sleep 0';
        expect(() => assertDecideFilterRetryContract(instantBackoff)).toThrow(
            'the retry backoff must only wait long enough to outlast a short API outage'
        );
        const ungatedBackoff = asRecord(structuredClone(validationWorkflow), 'ungated retry backoff');
        stepNamed(jobAt(ungatedBackoff, 'decide'), PATHS_FILTER_BACKOFF_STEP).if = '${{ !cancelled() }}';
        expect(() => assertDecideFilterRetryContract(ungatedBackoff)).toThrow(
            'the retry backoff must wait exactly when the first paths-filter attempt failed'
        );
        const reorderedBackoff = asRecord(structuredClone(validationWorkflow), 'reordered retry backoff');
        const reorderedSteps = arrayAt(jobAt(reorderedBackoff, 'decide'), 'steps');
        const movedStep = stepNamed(jobAt(reorderedBackoff, 'decide'), PATHS_FILTER_BACKOFF_STEP);
        reorderedSteps.splice(reorderedSteps.indexOf(movedStep), 1);
        reorderedSteps.push(movedStep);
        expect(() => assertDecideFilterRetryContract(reorderedBackoff)).toThrow(
            'the retry must run directly after its backoff'
        );

        // Mutation-kill: a retry from a different action revision is an
        // unpinned action in the required lane.
        const driftingRetry = asRecord(structuredClone(validationWorkflow), 'drifting retry action');
        stepNamed(jobAt(driftingRetry, 'decide'), PATHS_FILTER_RETRY_STEP).uses = 'dorny/paths-filter@main';
        expect(() => assertDecideFilterRetryContract(driftingRetry)).toThrow(
            'the retry must pin the same paths-filter action revision as the first attempt'
        );

        // Mutation-kill: a retry that filters differently resolves the scope
        // from rules no pin reads.
        const divergingRetry = asRecord(structuredClone(validationWorkflow), 'diverging retry filters');
        recordAt(stepNamed(jobAt(divergingRetry, 'decide'), PATHS_FILTER_RETRY_STEP), 'with')['predicate-quantifier'] =
            'some';
        expect(() => assertDecideFilterRetryContract(divergingRetry)).toThrow(
            "the retry must duplicate the first attempt's filter options verbatim"
        );

        // Mutation-kill: reading the first attempt alone reverts to failing
        // the job on the transient API failure this retry exists to absorb.
        const firstAttemptOnlyEnv = asRecord(structuredClone(validationWorkflow), 'first-attempt-only verdict env');
        recordAt(stepNamed(jobAt(firstAttemptOnlyEnv, 'decide'), 'Resolve scope'), 'env').RUST =
            '${{ steps.filter.outputs.rust }}';
        expect(() => assertDecideFilterRetryContract(firstAttemptOnlyEnv)).toThrow(
            'the RUST verdict must coalesce the retry attempt before the first attempt'
        );
    }, 70_000);

    it('uses the locked preinstalled runtime and rejects browser acquisition in every Linux browser job', () => {
        {
            const label = 'the nightly end-to-end job';
            const workflow = nightly;
            const job = 'e2e';
            const minutes = E2E_JOB_MINUTES;
            const check = (candidate: UnknownRecord) =>
                assertContainerBrowserRuntime(jobAt(candidate, job), label, minutes);
            expect(() => check(workflow)).not.toThrow();
            for (const image of [
                `mcr.microsoft.com/playwright:v1.62.0-noble@${PLAYWRIGHT_IMAGE_DIGEST}`,
                'mcr.microsoft.com/playwright:v1.64.1-noble',
                `mcr.microsoft.com/playwright:v1.64.1-noble@sha256:${'0'.repeat(64)}`,
            ]) {
                const mismatch = structuredClone(workflow);
                recordAt(jobAt(mismatch, job), 'container').image = image;
                expect(() => check(mismatch)).toThrow('must use the locked Playwright image and digest');
            }
            for (const command of [
                'sudo env "PATH=$PATH" bash scripts/aptWithoutMicrosoftFeed.sh --deadline 8m -- node_modules/.bin/playwright install-deps chromium',
                'pnpm exec playwright install chromium',
                'apt-get install -y libnss3',
            ]) {
                const acquisition = structuredClone(workflow);
                const install = stepNamed(jobAt(acquisition, job), 'Install dependencies');
                install.run = `${stringAt(install, 'run')}\n${command}`;
                expect(() => check(acquisition)).toThrow('must not acquire browser packages or binaries at runtime');
            }
            const privileged = structuredClone(workflow);
            const container = recordAt(jobAt(privileged, job), 'container');
            container.options = `${stringAt(container, 'options')} --privileged`;
            expect(() => check(privileged)).toThrow('without extra container authority');
            const wrongShell = structuredClone(workflow);
            jobAt(wrongShell, job).defaults = { run: { shell: 'sh' } };
            expect(() => check(wrongShell)).toThrow('must preserve bash');
            const noLaunch = structuredClone(workflow);
            stepNamed(jobAt(noLaunch, job), BROWSER_RUNTIME_STEP).run = 'pnpm exec playwright --version';
            expect(() => check(noLaunch)).toThrow('must launch and check the resolved browser');
            const conditional = structuredClone(workflow);
            stepNamed(jobAt(conditional, job), BROWSER_RUNTIME_STEP).if = 'false';
            expect(() => check(conditional)).toThrow('without conditional admission');
        }
    });

    it('runs one bounded ALSA transaction with fatal failure in each Rust route', () => {
        for (const [label, workflow] of [
            ['the validation Rust job', validationWorkflow],
            ['the nightly Rust job', nightly],
        ] as const) {
            const check = (candidate: UnknownRecord) => assertBoundedAlsaInstall(jobAt(candidate, 'rust'), label);
            expect(() => check(workflow)).not.toThrow();
            const duplicate = asRecord(structuredClone(workflow), `duplicate ${label}`);
            const step = stepNamed(jobAt(duplicate, 'rust'), 'Install ALSA development headers');
            step.run = `${stringAt(step, 'run')}${ALSA_INSTALL_COMMAND}\n`;
            expect(() => check(duplicate)).toThrow('must run one bounded ALSA transaction and propagate its failure');
            const missingDeadline = asRecord(structuredClone(workflow), `missing deadline ${label}`);
            const missingStep = stepNamed(jobAt(missingDeadline, 'rust'), 'Install ALSA development headers');
            missingStep.run = stringAt(missingStep, 'run').replace('--deadline 8m --', '--');
            expect(() => check(missingDeadline)).toThrow(
                'must run the ALSA header install through the Microsoft apt feed filter'
            );
        }
    });

    it('runs every hosted apt route through the Microsoft apt feed filter', () => {
        expect(() => assertAptRoutesFiltered(workflowSet())).not.toThrow();

        const routes: ReadonlyArray<readonly [keyof WorkflowSet, string, string, string]> = [
            ['validation', 'validation.yml', 'rust', 'Install ALSA development headers'],
            ['nightly', 'nightly.yml', 'rust', 'Install ALSA development headers'],
            ['cargoDependencySeed', 'cargo-dependency-seed.yml', 'rust', 'Install ALSA development headers'],
            ['hostedQuantumMeasurement', 'quantum-measurements.yml', 'measure', 'Install Google Chrome'],
        ];
        for (const [key, file, jobId, stepName] of routes) {
            const unfiltered = cloneWorkflows(`unfiltered ${file} ${jobId}`);
            const step = stepNamed(jobAt(unfiltered[key], jobId), stepName);
            const run = stringAt(step, 'run');
            expect(run).toContain(APT_FEED_FILTER);
            step.run = run.replace(`${APT_FEED_FILTER} `, '');
            expect(() => assertAptRoutesFiltered(unfiltered)).toThrow(
                `${file} job ${jobId} step ${stepName} must run apt through the Microsoft apt feed filter`
            );
        }

        const addedRoute = cloneWorkflows('added unfiltered apt route');
        arrayAt(jobAt(addedRoute.validation, 'lint'), 'steps').push({
            name: 'Install a package',
            run: 'sudo apt-get install -y jq',
        });
        expect(() => assertAptRoutesFiltered(addedRoute)).toThrow(
            'validation.yml job lint step Install a package must run apt through the Microsoft apt feed filter'
        );
    });

    it('acquires only trusted scanner files and starts from the pinned target instead of every ref', () => {
        const job = jobAt(validationWorkflow, 'pr-secrets');
        const trusted = recordAt(stepNamed(job, 'Checkout trusted scanner'), 'with');
        expect(trusted['sparse-checkout']).toBe('/.gitleaks.toml\n/.gitleaksignore\n');
        expect(trusted['sparse-checkout-cone-mode']).toBe(false);
        expect(recordAt(stepNamed(job, 'Checkout scan target'), 'with')['fetch-depth']).toBe(1);
        expect(stepNamed(job, 'Fetch immutable base SHA')['timeout-minutes']).toBe(4);
        expect(job['timeout-minutes']).toBe(10);
    });

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('skips fetching when both pinned commits are already present in a complete local history', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('all');
            try {
                const { directory, result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                    depth: 0,
                    remoteUrl: 'file:///nonexistent-sourdaw-pr-secret/remote.git',
                    env: shim.env,
                });
                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                expect(shim.readFetchCalls()).toEqual([]);
                expect(fixtureGit(directory, ['rev-parse', '--is-shallow-repository'])).toBe('false');
                expect(fixtureGit(directory, ['merge-base', fixture.base, fixture.head])).toBeTruthy();
                const range = `${fixture.base}..${fixture.head}`;
                const args = ['log', '--format=%H:%P', '-p', '-U0', range, '-m'];
                expect(fixtureGit(directory, args)).toBe(fixtureGit(fixture.source, args));
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('acquires the exact complete pinned commit and merge-parent patch set despite moved and unrelated refs', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('none');
            try {
                const { directory, result } = acquirePrSecretHistory(fixture, validationWorkflow, { env: shim.env });
                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                expect(shim.readFetchCalls()).toEqual([
                    `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow origin ${fixture.base} ${fixture.head}`,
                ]);
                expect(fixtureGit(directory, ['rev-parse', '--is-shallow-repository'])).toBe('false');
                const range = `${fixture.base}..${fixture.head}`;
                const args = ['log', '--format=%H:%P', '-p', '-U0', range, '-m'];
                const expected = fixtureGit(fixture.source, args);
                expect(expected).toContain('intermediate.txt');
                expect(expected).toContain('side.txt');
                expect(expected).toContain('+aws_access_key_id');
                expect(expected).not.toContain('excluded-common.txt');
                expect(expected).not.toContain('moved-head.txt');
                expect(fixtureGit(directory, args)).toBe(expected);
                expect(fixtureGit(directory, ['for-each-ref', '--format=%(refname)'])).toBe('');
                expect(fixtureGit(directory, ['rev-parse', 'HEAD'])).toBe(fixture.head);
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it.each([
        { missing: 'base', initialRef: 'head' },
        { missing: 'head', initialRef: 'base' },
    ] as const)(
        'fetches without --unshallow when a complete local history is missing pinned $missing',
        ({ initialRef }) => {
            withPrSecretHistory((fixture) => {
                const shim = createGitFetchShim('none');
                try {
                    const localCommit = fixture[initialRef];
                    const { directory, result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                        initialRefs: [localCommit],
                        checkoutRef: localCommit,
                        env: shim.env,
                    });
                    expect(result.error).toBeUndefined();
                    expect(result.status, result.stderr).toBe(0);
                    expect(shim.readFetchCalls()).toEqual([
                        `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules origin ${fixture.base} ${fixture.head}`,
                    ]);
                    expect(fixtureGit(directory, ['rev-parse', '--is-shallow-repository'])).toBe('false');
                    expect(fixtureGit(directory, ['merge-base', fixture.base, fixture.head])).toBeTruthy();
                } finally {
                    shim.cleanup();
                }
            });
        },
        510_000
    );

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('retries once and succeeds after a transient fetch failure', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('first');
            try {
                const { directory, result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                    depth: 1,
                    env: shim.env,
                });
                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                const expectedCall = `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow origin ${fixture.base} ${fixture.head}`;
                expect(shim.readFetchCalls()).toEqual([expectedCall, expectedCall]);
                expect(fixtureGit(directory, ['rev-parse', '--is-shallow-repository'])).toBe('false');
                expect(fixtureGit(directory, ['for-each-ref', '--format=%(refname)'])).toBe('');
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('fails closed after two failed fetch attempts', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('all');
            try {
                const { result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                    depth: 1,
                    env: shim.env,
                });
                expect(result.error).toBeUndefined();
                expect(result.status).not.toBe(0);
                expect(result.stderr).toContain('PR secret scan failed to fetch pinned histories after 2 attempts');
                const expectedCall = `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow origin ${fixture.base} ${fixture.head}`;
                expect(shim.readFetchCalls()).toEqual([expectedCall, expectedCall]);
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('refuses unrelated local histories without fetching', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-pr-secret-orphan-'));
        const shim = createGitFetchShim('all');
        try {
            fixtureGit(directory, ['init', '--initial-branch=main']);
            const commit = (name: string) => {
                fixtureGit(directory, ['add', '.']);
                fixtureGit(directory, [
                    '-c',
                    'user.name=Fixture',
                    '-c',
                    'user.email=fixture@example.invalid',
                    '-c',
                    'commit.gpgsign=false',
                    'commit',
                    '-m',
                    name,
                ]);
                return fixtureGit(directory, ['rev-parse', 'HEAD']);
            };
            writeFileSync(join(directory, 'base.txt'), 'base\n');
            const base = commit('orphan base');
            fixtureGit(directory, ['checkout', '--orphan', 'other']);
            fixtureGit(directory, ['rm', '-rf', '.']);
            writeFileSync(join(directory, 'head.txt'), 'head\n');
            const head = commit('orphan head');
            fixtureGit(directory, ['remote', 'add', 'origin', 'file:///nonexistent-sourdaw-pr-secret/remote.git']);
            const script = stringAt(
                stepNamed(jobAt(validationWorkflow, 'pr-secrets'), 'Fetch immutable base SHA'),
                'run'
            );
            const result = spawnSync('bash', ['-c', script], {
                cwd: directory,
                encoding: 'utf8',
                env: { ...process.env, ...shim.env, BASE_SHA: base, HEAD_SHA: head },
            });
            expect(result.error).toBeUndefined();
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain('common ancestor');
            expect(shim.readFetchCalls()).toEqual([]);
        } finally {
            shim.cleanup();
            rmSync(directory, { recursive: true, force: true });
        }
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('recomputes shallow state on retry after an earlier attempt unshallowed before failing', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('unshallow-then-fail-first');
            try {
                const { directory, result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                    depth: 1,
                    env: shim.env,
                });
                expect(result.error).toBeUndefined();
                expect(result.status, result.stderr).toBe(0);
                expect(shim.readFetchCalls()).toEqual([
                    `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules --unshallow origin ${fixture.base} ${fixture.head}`,
                    `-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch --no-tags --no-recurse-submodules origin ${fixture.base} ${fixture.head}`,
                ]);
                expect(fixtureGit(directory, ['rev-parse', '--is-shallow-repository'])).toBe('false');
                expect(fixtureGit(directory, ['for-each-ref', '--format=%(refname)'])).toBe('');
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it.each(['base', 'head'] as const)(
        'refuses a missing pinned %s before the scan',
        (endpoint) => {
            withPrSecretHistory((fixture) => {
                const { result } = acquirePrSecretHistory(fixture, validationWorkflow, { [endpoint]: 'f'.repeat(40) });
                expect(result.error).toBeUndefined();
                expect(result.status).not.toBe(0);
                expect(result.stderr).toContain('PR secret scan failed to fetch pinned histories after 2 attempts');
            });
        },
        510_000
    );

    // Timeout: 51 spawns x SPAWN_CEILING_MS.
    it('refuses a remaining shallow boundary if history acquisition is omitted', () => {
        withPrSecretHistory((fixture) => {
            const shim = createGitFetchShim('all');
            try {
                const script = stringAt(
                    stepNamed(jobAt(validationWorkflow, 'pr-secrets'), 'Fetch immutable base SHA'),
                    'run'
                );
                const { result } = acquirePrSecretHistory(fixture, validationWorkflow, {
                    depth: 1,
                    run: script.replaceAll(/git -c [^\n;]+fetch[^\n;]+/g, ':'),
                    env: shim.env,
                });
                expect(result.error).toBeUndefined();
                expect(result.status).not.toBe(0);
                expect(result.stderr).toContain('PR secret scan requires complete pinned histories');
                expect(shim.readFetchCalls()).toEqual([]);
            } finally {
                shim.cleanup();
            }
        });
    }, 510_000);

    it('gives every pull request a diff secret scan', () => {
        expect(() => assertPullRequestSecretScan(validationWorkflow)).not.toThrow();

        const eventGatedDiffScan = asRecord(
            structuredClone(validationWorkflow),
            'event-gated diff scan validationWorkflow'
        );
        jobAt(eventGatedDiffScan, 'pr-secrets').if = "github.event_name == 'pull_request'";
        expect(() => assertPullRequestSecretScan(eventGatedDiffScan)).toThrow(
            'the pull-request secret scan must run on every run carrying a pull request'
        );

        const historyScanningDiff = asRecord(
            structuredClone(validationWorkflow),
            'history-scanning diff validationWorkflow'
        );
        const diffScan = stepNamed(jobAt(historyScanningDiff, 'pr-secrets'), 'Scan pull request diff for secrets');
        diffScan.run = stringAt(diffScan, 'run').replace('--log-opts="$BASE_SHA..$HEAD_SHA -m"', '--log-opts=--all');
        expect(() => assertPullRequestSecretScan(historyScanningDiff)).toThrow(
            'pull-request secret scan must scan the commits this head adds to its base'
        );

        const headControlledScanner = asRecord(
            structuredClone(validationWorkflow),
            'head-controlled scanner validationWorkflow'
        );
        recordAt(stepNamed(jobAt(headControlledScanner, 'pr-secrets'), 'Checkout trusted scanner'), 'with').ref =
            '${{ github.event.pull_request.head.sha }}';
        expect(() => assertPullRequestSecretScan(headControlledScanner)).toThrow(
            'pull-request scanner config must come from the trusted base and retain no credentials'
        );
    });

    it('shares the verified Kokoro fixtures directory between restore, prefetch, and the nightly shard', () => {
        const e2e = jobAt(nightly, 'e2e');
        const fixtureDirectory = '${{ runner.temp }}/kokoro-fixtures';
        const restore = stepNamed(e2e, 'Restore Kokoro fixtures');
        expect(restore.uses).toMatch(/^actions\/cache@[a-f0-9]{40}$/);
        expect(restore.with).toEqual({
            path: fixtureDirectory,
            key: "kokoro-fixtures-v1-${{ hashFiles('tests/e2e/kokoroFixtureArtifacts.ts') }}",
        });
        const prefetch = stepNamed(e2e, 'Prefetch Kokoro fixtures');
        expect(prefetch.run).toBe('node scripts/prefetchKokoroFixtures.ts');
        expect(prefetch['timeout-minutes']).toBe(15);
        expect(recordAt(prefetch, 'env').SOURDAW_KOKORO_FIXTURE_DIR).toBe(fixtureDirectory);
        expect(recordAt(stepNamed(e2e, 'Run shard'), 'env').SOURDAW_KOKORO_FIXTURE_DIR).toBe(fixtureDirectory);
    });

    it('keeps the nightly end-to-end matrix from stopping at the first failed shard', () => {
        expect(recordAt(jobAt(nightly, 'e2e'), 'strategy')['fail-fast']).toBe(false);
        expect(jobAt(nightly, 'e2e')['continue-on-error']).toBeUndefined();
    });

    it('makes selected validation decisive for the required Gate and keeps CodeQL in the nightly lane', () => {
        expect(() => assertJobGraph(workflowSet())).not.toThrow();

        const eventGatedDependencyReview = cloneWorkflows('event-gated dependency review');
        jobAt(eventGatedDependencyReview.validation, 'dependency-review').if = "github.event_name == 'pull_request'";
        expect(() => assertJobGraph(eventGatedDependencyReview)).toThrow(
            'dependency review must gate on the pull request payload rather than the triggering event'
        );

        const blindNightly = cloneWorkflows('blind nightly');
        const nightlyNeeds = arrayAt(jobAt(blindNightly.nightly, 'nightly-report'), 'needs');
        nightlyNeeds.splice(nightlyNeeds.indexOf('unit'), 1);
        expect(() => assertJobGraph(blindNightly)).toThrow(
            'the nightly reporter must depend on every leg a scheduled run performs'
        );

        const disconnectedNightly = cloneWorkflows('disconnected nightly security');
        jobAt(disconnectedNightly.nightly, 'secrets').needs = 'build';
        expect(() => assertJobGraph(disconnectedNightly)).toThrow('security scans must depend directly on decide');

        const ungatedNightlyE2eScope = cloneWorkflows('ungated nightly e2e scope');
        jobAt(ungatedNightlyE2eScope.nightly, 'e2e').if = "needs.decide.outputs.e2e == 'true'";
        expect(() => assertJobGraph(ungatedNightlyE2eScope)).toThrow(
            'e2e must retain its current decide dependency and scope condition'
        );

        const permissiveNightlyUnit = cloneWorkflows('permissive nightly unit');
        stepNamed(jobAt(permissiveNightlyUnit.nightly, 'unit'), SUITE_SHARD_STEP)['continue-on-error'] = true;
        expect(() => assertJobGraph(permissiveNightlyUnit)).toThrow(
            'unit shards must fail their job rather than report a warning'
        );

        // Mutation-kill: a census that may fail softly still reports a green
        // step while the device-write-boundary proof decides nothing.
        const softenedCensus = cloneWorkflows('softened device census');
        stepNamed(jobAt(softenedCensus.validation, 'static'), DEVICE_WRITE_BOUNDARY_CENSUS_STEP)['continue-on-error'] =
            true;
        expect(() => assertJobGraph(softenedCensus)).toThrow(
            'validation.yml static device write boundary census must not continue on error'
        );

        // Mutation-kill: a census behind a condition can be retired by
        // flipping that condition, while every other pin here stays green.
        const conditionalCensus = cloneWorkflows('conditional device census');
        stepNamed(jobAt(conditionalCensus.validation, 'static'), DEVICE_WRITE_BOUNDARY_CENSUS_STEP).if = false;
        expect(() => assertJobGraph(conditionalCensus)).toThrow(
            'validation.yml static device write boundary census must retain its scope condition'
        );

        const widenedSummary = cloneWorkflows('widened summary');
        arrayAt(jobAt(widenedSummary.health, 'gate'), 'needs').push('nightly-report');
        expect(() => assertJobGraph(widenedSummary)).toThrow('gate must depend on exactly the pinned member list');

        const ungatedValidation = cloneWorkflows('ungated validation');
        const ungatedNeeds = arrayAt(jobAt(ungatedValidation.health, 'gate'), 'needs');
        ungatedNeeds.splice(ungatedNeeds.indexOf('validation'), 1);
        expect(() => assertJobGraph(ungatedValidation)).toThrow('gate must depend on validation');

        const reintroducedCodeql = cloneWorkflows('reintroduced CodeQL');
        recordAt(reintroducedCodeql.health, 'jobs').codeql = {
            name: 'CodeQL',
            needs: 'scope',
            'runs-on': 'ubuntu-latest',
            steps: [],
        };
        expect(() => assertJobGraph(reintroducedCodeql)).toThrow(
            'health-gates.yml must not run CodeQL; Nightly owns the only CodeQL analysis'
        );

        const codeqlOutput = cloneWorkflows('scope CodeQL output');
        recordAt(jobAt(codeqlOutput.health, 'scope'), 'outputs').codeql = '${{ steps.plan.outputs.codeql }}';
        expect(() => assertJobGraph(codeqlOutput)).toThrow('required scope must export exactly the selected checks');

        const widenedGateNeeds = cloneWorkflows('widened Gate needs with CodeQL');
        arrayAt(jobAt(widenedGateNeeds.health, 'gate'), 'needs').push('codeql');
        expect(() => assertJobGraph(widenedGateNeeds)).toThrow('gate must depend on exactly the pinned member list');

        const gatedPushLane = cloneWorkflows('gated push lane');
        jobAt(gatedPushLane.health, 'validation').if = 'false';
        expect(() => assertJobGraph(gatedPushLane)).toThrow(
            'required validation must follow scope and carry no extra condition'
        );

        // A leg dropped out of the shared lane leaves the required Gate without
        // failing anything: the summary still passes, on less evidence.
        const strippedLane = cloneWorkflows('stripped validation lane');
        delete recordAt(strippedLane.validation, 'jobs').build;
        expect(() => assertJobGraph(strippedLane)).toThrow('validation.yml must hold exactly the pinned job list');

        // The removed PR application unit matrix and coverage job must not
        // return to validation; the Nightly train is their only owner.
        for (const removed of ['unit', 'unit-coverage']) {
            const reinstated = cloneWorkflows(`reinstated PR ${removed}`);
            recordAt(reinstated.validation, 'jobs')[removed] = structuredClone(jobAt(nightly, removed));
            expect(() => assertJobGraph(reinstated)).toThrow('validation.yml must hold exactly the pinned job list');
        }

        const inlinedLane = cloneWorkflows('inlined lane');
        delete jobAt(inlinedLane.health, 'validation').uses;
        expect(() => assertJobGraph(inlinedLane)).toThrow('required validation must consume the affected scope');

        const browserInput = cloneWorkflows('validation browser decision');
        recordAt(recordAt(recordAt(browserInput.validation, 'on'), 'workflow_call'), 'inputs').browser = {
            required: true,
            type: 'boolean',
        };
        expect(() => assertJobGraph(browserInput)).toThrow('shared validation must not take a browser decision');

        const wrongBrowserScope = cloneWorkflows('browser forwarded to validation');
        recordAt(jobAt(wrongBrowserScope.health, 'validation'), 'with').browser = false;
        expect(() => assertJobGraph(wrongBrowserScope)).toThrow(
            'required validation must consume the affected profile'
        );

        const disconnectedUnit = cloneWorkflows('disconnected unit');
        jobAt(disconnectedUnit.nightly, 'unit').needs = 'static';
        expect(() => assertJobGraph(disconnectedUnit)).toThrow(
            'unit must retain its current dependency and scope condition'
        );

        // Softening a shard step reports a failing suite as a passing summary —
        // the hole this change closed, in the other direction.
        for (const suite of Object.keys(SUITE_JOB_WIRING)) {
            const softenedStep = cloneWorkflows(`softened ${suite} step`);
            stepNamed(jobAt(softenedStep.nightly, suite), SUITE_SHARD_STEP)['continue-on-error'] =
                "${{ github.event_name == 'pull_request' }}";
            expect(() => assertJobGraph(softenedStep)).toThrow(
                `${suite} shards must fail their job rather than report a warning`
            );

            const softenedJob = cloneWorkflows(`softened ${suite} job`);
            jobAt(softenedJob.nightly, suite)['continue-on-error'] = true;
            expect(() => assertJobGraph(softenedJob)).toThrow(`${suite} must not use job-level continue-on-error`);
        }
    });

    it('requires the real hosted installer systemd proof for tooling changes', () => {
        const staticJob = jobAt(validationWorkflow, 'static');
        const proof = stepNamed(staticJob, 'Hosted installer systemd proof');
        expect(proof.run).toBe('pnpm test:run scripts/__tests__/hostedAptInstall.spec.ts --maxWorkers=2');
        expect(recordAt(proof, 'env')).toEqual({ SOURDAW_SYSTEMD_TESTS: '1' });
        expect(staticJob['runs-on']).toBe('ubuntu-latest');
        const steps = jobSteps('validation.yml', 'static', staticJob);
        expect(steps.findIndex((step) => step.name === 'Install dependencies')).toBeLessThan(
            steps.findIndex((step) => step.name === 'Hosted installer systemd proof')
        );
        const scope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            PROFILE: 'tooling',
            WEB: 'true',
        });
        expect(scope.tooling).toBe('true');
        expect(selectedPrValidationJobs(scope)).toContain('static');
        expect(arrayAt(jobAt(validationWorkflow, 'validation-gate'), 'needs')).toContain('static');

        const missing = cloneWorkflows('missing hosted installer proof');
        removeStepNamed(jobAt(missing.validation, 'static'), 'Hosted installer systemd proof');
        expect(() => assertStepInventory(missing)).toThrow('validation.yml job static steps drifted');
        const conditional = cloneWorkflows('conditional hosted installer proof');
        stepNamed(jobAt(conditional.validation, 'static'), 'Hosted installer systemd proof').if = 'false';
        expect(() => assertUnconditionalSteps(conditional)).toThrow();
        const softened = cloneWorkflows('softened hosted installer proof');
        stepNamed(jobAt(softened.validation, 'static'), 'Hosted installer systemd proof')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softened)).toThrow();
    });

    it('closes the non-diff-specific Nightly parity gaps against PR validation', () => {
        expect(() => assertNightlyParityGaps(workflowSet())).not.toThrow();
    });

    it.each([
        [
            'missing native-linux job',
            (candidate: WorkflowSet) => {
                delete recordAt(candidate.nightly, 'jobs')['native-linux'];
            },
        ],
        [
            'renamed native-linux checkpoint step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-linux'), 'Checkout').name = 'Checkout the crate';
            },
        ],
        [
            'unconditioned native-linux job',
            (candidate: WorkflowSet) => {
                delete jobAt(candidate.nightly, 'native-linux').if;
            },
        ],
        [
            'replaced native-linux clippy command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-linux'), 'Lint the native crate').run = 'cargo check';
            },
        ],
        [
            'missing native macOS clippy step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'native-macos'), 'Lint the native crate');
            },
        ],
        [
            'replaced native macOS clippy command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-macos'), 'Lint the native crate').run = 'cargo check';
            },
        ],
        [
            'conditioned native macOS clippy step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-macos'), 'Lint the native crate').if = 'false';
            },
        ],
        [
            'cache-bound native macOS clippy env',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-macos'), 'Lint the native crate').env = {
                    CARGO_NET_OFFLINE: "${{ steps.rust-cache.outputs.cache-hit == 'true' && 'true' || 'false' }}",
                };
            },
        ],
        [
            'missing Windows audio clippy step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'native-windows'), 'Lint the Windows audio crates');
            },
        ],
        [
            'replaced Windows audio clippy command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-windows'), 'Lint the Windows audio crates').run =
                    'cargo check';
            },
        ],
        [
            'missing Windows plugin-host test step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'native-windows'), 'Test the plugin host crate');
            },
        ],
        [
            'replaced Windows plugin-host test command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-windows'), 'Test the plugin host crate').run = 'cargo test';
            },
        ],
        [
            'conditioned Windows plugin-host test step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'native-windows'), 'Test the plugin host crate').if = 'false';
            },
        ],
        [
            'copied PR-only cargo-index cache into native-windows',
            (candidate: WorkflowSet) => {
                arrayAt(jobAt(candidate.nightly, 'native-windows'), 'steps').splice(3, 0, {
                    name: 'Cache the cargo registry index',
                    id: 'cargo-index',
                    uses: 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9',
                    with: {},
                });
            },
        ],
        [
            'missing hosted installer systemd step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP);
            },
        ],
        [
            'replaced hosted installer systemd command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP).run = 'true';
            },
        ],
        [
            'missing hosted installer systemd env',
            (candidate: WorkflowSet) => {
                delete stepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP).env;
            },
        ],
        [
            'wrong hosted installer systemd env',
            (candidate: WorkflowSet) => {
                recordAt(
                    stepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP),
                    'env'
                ).SOURDAW_SYSTEMD_TESTS = '0';
            },
        ],
        [
            'conditioned hosted installer systemd step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP).if = 'false';
            },
        ],
        [
            'softened hosted installer systemd step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), HOSTED_INSTALLER_SYSTEMD_STEP)['continue-on-error'] =
                    true;
            },
        ],
        [
            'missing Nightly size baseline base step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP);
            },
        ],
        [
            'replaced Nightly size baseline base resolution',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP).run =
                    'git fetch origin refs/heads/main:refs/remotes/origin/main';
            },
        ],
        [
            'first-parent-only Nightly size baseline base',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP).run = [
                    'set -euo pipefail',
                    "base=$(git rev-parse --verify --quiet 'HEAD^1^{commit}')",
                    'test -n "$base"',
                    'test "$base" != "$(git rev-parse --verify HEAD^{commit})"',
                    'git merge-base --is-ancestor "$base" HEAD',
                    'printf \'base=%s\\n\' "$base" >> "$GITHUB_OUTPUT"',
                    '',
                ].join('\n');
            },
        ],
        [
            'dropped origin/main fetch from Nightly size baseline base',
            (candidate: WorkflowSet) => {
                const step = stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP);
                step.run = String(step.run).replace(
                    'git fetch --no-tags --no-recurse-submodules origin +refs/heads/main:refs/remotes/origin/main\n',
                    ''
                );
            },
        ],
        [
            'conditioned Nightly size baseline base step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP).if = 'false';
            },
        ],
        [
            'softened Nightly size baseline base step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP)['continue-on-error'] = true;
            },
        ],
        [
            'dropped Nightly size baseline base step id',
            (candidate: WorkflowSet) => {
                delete stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_BASE_STEP).id;
            },
        ],
        [
            'dropped size baseline explicit base env',
            (candidate: WorkflowSet) => {
                delete stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_STEP).env;
            },
        ],
        [
            'wrong size baseline explicit base output',
            (candidate: WorkflowSet) => {
                recordAt(
                    stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_STEP),
                    'env'
                ).SOURDAW_SIZE_BASELINE_BASE = '${{ steps.other.outputs.base }}';
            },
        ],
        [
            'missing size baseline step',
            (candidate: WorkflowSet) => {
                removeStepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_STEP);
            },
        ],
        [
            'replaced size baseline command',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_STEP).run = 'true';
            },
        ],
        [
            'conditioned size baseline step',
            (candidate: WorkflowSet) => {
                stepNamed(jobAt(candidate.nightly, 'static'), SIZE_BASELINE_STEP).if = 'false';
            },
        ],
        [
            'swapped size baseline base and size baseline',
            (candidate: WorkflowSet) => {
                const steps = arrayAt(jobAt(candidate.nightly, 'static'), 'steps');
                const index = steps.findIndex((step) => asRecord(step, 'step').name === SIZE_BASELINE_BASE_STEP);
                const [baselineBase] = steps.splice(index, 1);
                steps.splice(index + 1, 0, baselineBase);
            },
        ],
        [
            'shrunk static checkout history',
            (candidate: WorkflowSet) => {
                recordAt(stepNamed(jobAt(candidate.nightly, 'static'), 'Checkout'), 'with')['fetch-depth'] = 1;
            },
        ],
        [
            'dropped nightly-report native-linux need',
            (candidate: WorkflowSet) => {
                const needs = arrayAt(jobAt(candidate.nightly, 'nightly-report'), 'needs');
                needs.splice(needs.indexOf('native-linux'), 1);
            },
        ],
        [
            'dropped nightly-report native-windows-crate need',
            (candidate: WorkflowSet) => {
                const needs = arrayAt(jobAt(candidate.nightly, 'nightly-report'), 'needs');
                needs.splice(needs.indexOf('native-windows-crate'), 1);
            },
        ],
        [
            'added native-linux to deploy-web needs',
            (candidate: WorkflowSet) => {
                arrayAt(jobAt(candidate.nightly, 'deploy-web'), 'needs').push('native-linux');
            },
        ],
        [
            'added native-windows-crate to deploy-web needs',
            (candidate: WorkflowSet) => {
                arrayAt(jobAt(candidate.nightly, 'deploy-web'), 'needs').push('native-windows-crate');
            },
        ],
    ])('refuses a Nightly parity gap: %s', (_label, mutate) => {
        const candidate = cloneWorkflows('nightly parity mutation');
        mutate(candidate);
        expect(() => assertNightlyParityGaps(candidate)).toThrow();
    });

    it('runs the macOS guard storage census in validation and nightly with a closed guard filter', () => {
        expect(() => assertGuardStorageMacosContract(workflowSet(), repositoryRoot)).not.toThrow();

        const guardPatterns = scopeFilterPatterns(validationWorkflow, 'guard');
        for (const closureFile of collectGuardStorageClosure(repositoryRoot)) {
            expect(selectValidationPlan([closureFile]).profile, closureFile).toBe('broad');
        }
        for (const positivePath of [
            'scripts/resourceGuardStorage.ts',
            'scripts/resourceGuardDarwinFileProof.ts',
            'scripts/__tests__/resourceGuardStorage.spec.ts',
            'scripts/runVitestZeroTestGuard.ts',
            'scripts/vitestChildStop.ts',
            'scripts/vitestProgressSetup.ts',
            'scripts/vitestProgressReporter.ts',
            'src/setupTests.ts',
            'package.json',
            'pnpm-lock.yaml',
            'tsconfig.json',
            'vite.config.ts',
            '.github/workflows/validation.yml',
            '.github/workflows/nightly.yml',
            '.github/workflows/health-gates.yml',
        ]) {
            expect(isClaimedByPatterns(positivePath, guardPatterns), positivePath).toBe(true);
        }

        const fixtureRoot = mkdtempSync(join(tmpdir(), 'sourdaw-guard-closure-'));
        try {
            mkdirSync(join(fixtureRoot, 'scripts'), { recursive: true });
            writeFileSync(
                join(fixtureRoot, 'scripts/entry.ts'),
                [
                    'import { createRequire } from "node:module";',
                    'import { join } from "node:path";',
                    'import {',
                    "    // don't drop this import",
                    '    value,',
                    "} from './multiline';",
                    "const marker = createRequire(import.meta.url)('./helper.cjs');",
                    "const target = join('scripts', 'helper.ts');",
                    'export { marker, target, value };',
                ].join('\n')
            );
            writeFileSync(join(fixtureRoot, 'scripts/multiline.ts'), 'export const value = 1;\n');
            writeFileSync(join(fixtureRoot, 'scripts/helper.cjs'), 'module.exports = true;\n');
            writeFileSync(join(fixtureRoot, 'scripts/helper.ts'), 'export const helper = true;\n');
            expect(collectGuardStorageClosure(fixtureRoot, ['scripts/entry.ts'])).toEqual([
                'scripts/entry.ts',
                'scripts/helper.cjs',
                'scripts/helper.ts',
                'scripts/multiline.ts',
            ]);
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true });
        }

        const scopeScript = assertScopeContract(validationWorkflow);
        for (const negativePath of ['src/app/bootstrap.ts', 'scripts/reviewToolingScope.ts', 'scripts/otherTool.ts']) {
            const verdicts = pathFilterVerdicts([negativePath]);
            expect(verdicts.GUARD, negativePath).toBe('false');
            expect(runScopeScript(scopeScript, 'pull_request', verdicts), negativePath).toMatchObject({
                guard: 'false',
            });
        }

        const positiveVerdicts = pathFilterVerdicts(['scripts/resourceGuardDarwinFileProof.ts']);
        expect(positiveVerdicts.GUARD).toBe('true');
        const guardScope = runScopeScript(scopeScript, 'pull_request', positiveVerdicts);
        expect(guardScope).toMatchObject({ guard: 'true', code: 'true' });
        expect(selectedPrValidationJobs(guardScope)).toContain(GUARD_STORAGE_MACOS_JOB);

        const mutations: ReadonlyArray<readonly [string, (candidate: WorkflowSet) => void]> = [
            [
                'removed from validation.yml',
                (candidate) => {
                    delete recordAt(candidate.validation, 'jobs')[GUARD_STORAGE_MACOS_JOB];
                },
            ],
            [
                'removed from nightly.yml',
                (candidate) => {
                    delete recordAt(candidate.nightly, 'jobs')[GUARD_STORAGE_MACOS_JOB];
                },
            ],
            [
                'softened validation job',
                (candidate) => {
                    jobAt(candidate.validation, GUARD_STORAGE_MACOS_JOB)['continue-on-error'] = true;
                },
            ],
            [
                'softened nightly test step',
                (candidate) => {
                    stepNamed(jobAt(candidate.nightly, GUARD_STORAGE_MACOS_JOB), GUARD_STORAGE_MACOS_STEP)[
                        'continue-on-error'
                    ] = true;
                },
            ],
            [
                'widened VITEST_MAX_WORKERS',
                (candidate) => {
                    recordAt(
                        stepNamed(jobAt(candidate.validation, GUARD_STORAGE_MACOS_JOB), GUARD_STORAGE_MACOS_STEP),
                        'env'
                    ).VITEST_MAX_WORKERS = 2;
                },
            ],
            [
                'switched runner off macos-latest',
                (candidate) => {
                    jobAt(candidate.validation, GUARD_STORAGE_MACOS_JOB)['runs-on'] = 'ubuntu-latest';
                },
            ],
            [
                'dropped closure path from guard filter',
                (candidate) => {
                    const filterOptions = recordAt(
                        stepNamed(jobAt(candidate.validation, 'decide'), PATHS_FILTER_FIRST_ATTEMPT_STEP),
                        'with'
                    );
                    filterOptions.filters = stringAt(filterOptions, 'filters').replace(
                        "  - 'scripts/guardFailureReceipt.ts'\n",
                        ''
                    );
                },
            ],
            [
                'dropped closure path from retry guard filter',
                (candidate) => {
                    const filterOptions = recordAt(
                        stepNamed(jobAt(candidate.validation, 'decide'), PATHS_FILTER_RETRY_STEP),
                        'with'
                    );
                    filterOptions.filters = stringAt(filterOptions, 'filters').replace(
                        "  - 'scripts/guardFailureReceipt.ts'\n",
                        ''
                    );
                },
            ],
            [
                'added to deploy-web needs',
                (candidate) => {
                    arrayAt(jobAt(candidate.nightly, DEPLOY_WEB_JOB), 'needs').push(GUARD_STORAGE_MACOS_JOB);
                },
            ],
            [
                'removed from nightly-report needs',
                (candidate) => {
                    const needs = arrayAt(jobAt(candidate.nightly, 'nightly-report'), 'needs');
                    needs.splice(needs.indexOf(GUARD_STORAGE_MACOS_JOB), 1);
                },
            ],
        ];
        for (const [label, mutate] of mutations) {
            const candidate = cloneWorkflows(`guard-storage mutation: ${label}`);
            mutate(candidate);
            expect(() => assertGuardStorageMacosContract(candidate, repositoryRoot), label).toThrow();
        }
    }, 60_000);

    // Timeout: 52 spawns x SPAWN_CEILING_MS (44 git, 7 bash, 1 sh).
    it('keeps the origin/main merge base for dispatched branches and falls back to HEAD^1 only when it equals HEAD', () => {
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-nightly-size-base-'));
        try {
            expect(recordAt(stepNamed(jobAt(nightly, 'static'), SIZE_BASELINE_STEP), 'env')).toEqual({
                SOURDAW_SIZE_BASELINE_BASE: SIZE_BASELINE_BASE_REFERENCE,
            });
            const baseRun = stringAt(stepNamed(jobAt(nightly, 'static'), SIZE_BASELINE_BASE_STEP), 'run');
            const gitEnv = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
            const commit = (cwd: string, message: string) =>
                fixtureGit(cwd, [
                    '-c',
                    'user.name=Fixture',
                    '-c',
                    'user.email=fixture@example.invalid',
                    '-c',
                    'commit.gpgsign=false',
                    'commit',
                    '--allow-empty',
                    '-m',
                    message,
                ]);
            const outputPath = join(directory, 'github-output');
            const resolveBase = (cwd: string, extraEnv: NodeJS.ProcessEnv = {}) => {
                writeFileSync(outputPath, '');
                const result = spawnSync('bash', ['-c', baseRun], {
                    cwd,
                    encoding: 'utf8',
                    env: { ...process.env, ...gitEnv, ...extraEnv, GITHUB_OUTPUT: outputPath },
                });
                return { status: result.status, stderr: result.stderr, output: readFileSync(outputPath, 'utf8') };
            };
            const makeOrigin = (cwd: string, origin: string) => {
                mkdirSync(origin);
                fixtureGit(origin, ['init', '--bare']);
                fixtureGit(cwd, ['remote', 'add', 'origin', origin]);
            };

            const history = join(directory, 'history');
            mkdirSync(history);
            fixtureGit(history, ['init', '--initial-branch=main']);
            commit(history, 'first main revision');
            commit(history, 'second main revision');
            const priorMain = fixtureGit(history, ['rev-parse', 'HEAD']);
            commit(history, 'scheduled main revision');
            makeOrigin(history, join(directory, 'history-origin.git'));
            fixtureGit(history, ['push', '-q', 'origin', 'main']);
            const scheduled = resolveBase(history);
            expect(scheduled.status, scheduled.stderr).toBe(0);
            expect(scheduled.output).toBe(`base=${priorMain}\n`);

            const branch = join(directory, 'branch');
            mkdirSync(branch);
            fixtureGit(branch, ['init', '--initial-branch=main']);
            commit(branch, 'dispatch merge base');
            const dispatchMergeBase = fixtureGit(branch, ['rev-parse', 'HEAD']);
            fixtureGit(branch, ['switch', '-q', '-c', 'feature']);
            commit(branch, 'feature first commit');
            const featureParent = fixtureGit(branch, ['rev-parse', 'HEAD']);
            commit(branch, 'feature tip');
            fixtureGit(branch, ['switch', '-q', 'main']);
            commit(branch, 'main advances');
            const mainTip = fixtureGit(branch, ['rev-parse', 'HEAD']);
            makeOrigin(branch, join(directory, 'branch-origin.git'));
            fixtureGit(branch, ['push', '-q', 'origin', 'main']);
            fixtureGit(branch, ['switch', '-q', 'feature']);
            fixtureGit(branch, ['update-ref', 'refs/remotes/origin/main', featureParent]);
            expect(fixtureGit(branch, ['merge-base', 'HEAD', 'refs/remotes/origin/main'])).toBe(featureParent);
            expect(fixtureGit(branch, ['merge-base', 'HEAD', mainTip])).toBe(dispatchMergeBase);
            expect(featureParent).not.toBe(dispatchMergeBase);
            const dispatched = resolveBase(branch);
            expect(dispatched.status, dispatched.stderr).toBe(0);
            expect(dispatched.output).toBe(`base=${dispatchMergeBase}\n`);
            expect(fixtureGit(branch, ['rev-parse', 'refs/remotes/origin/main'])).toBe(mainTip);

            const unrelatedOrigin = join(directory, 'unrelated-origin');
            mkdirSync(unrelatedOrigin);
            fixtureGit(unrelatedOrigin, ['init', '--initial-branch=main']);
            commit(unrelatedOrigin, 'unrelated origin main');
            const unrelated = join(directory, 'unrelated-history');
            mkdirSync(unrelated);
            fixtureGit(unrelated, ['init', '--initial-branch=main']);
            commit(unrelated, 'unrelated candidate');
            fixtureGit(unrelated, ['remote', 'add', 'origin', unrelatedOrigin]);
            const noMergeBase = resolveBase(unrelated);
            expect(noMergeBase.status).not.toBe(0);
            expect(noMergeBase.output).toBe('');

            const missing = join(directory, 'missing-origin-main');
            mkdirSync(missing);
            fixtureGit(missing, ['init', '--initial-branch=main']);
            commit(missing, 'only revision');
            makeOrigin(missing, join(directory, 'missing-origin.git'));
            const missingOriginMain = resolveBase(missing);
            expect(missingOriginMain.status).not.toBe(0);
            expect(missingOriginMain.output).toBe('');

            const single = join(directory, 'single');
            mkdirSync(single);
            fixtureGit(single, ['init', '--initial-branch=main']);
            commit(single, 'only revision');
            makeOrigin(single, join(directory, 'single-origin.git'));
            fixtureGit(single, ['push', '-q', 'origin', 'main']);
            const noParent = resolveBase(single);
            expect(noParent.status).not.toBe(0);
            expect(noParent.output).toBe('');

            const bin = join(directory, 'bin');
            mkdirSync(bin);
            const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
            writeFileSync(
                join(bin, 'git'),
                ['#!/bin/sh', 'if [ "$1" = fetch ]; then exit 0; fi', `exec "${realGit}" "$@"`, ''].join('\n'),
                { mode: 0o755 }
            );
            const unresolved = join(directory, 'unresolved-origin-main');
            mkdirSync(unresolved);
            fixtureGit(unresolved, ['init', '--initial-branch=main']);
            commit(unresolved, 'only revision without origin/main');
            const missingRef = resolveBase(unresolved, { PATH: `${bin}:${process.env.PATH ?? ''}` });
            expect(missingRef.status).not.toBe(0);
            expect(missingRef.output).toBe('');

            const shallow = join(directory, 'shallow');
            fixtureGit(directory, ['clone', '--quiet', '--depth', '1', `file://${history}`, shallow]);
            expect(fixtureGit(shallow, ['rev-parse', '--is-shallow-repository'])).toBe('true');
            const truncated = resolveBase(shallow);
            expect(truncated.status).not.toBe(0);
            expect(truncated.output).toBe('');
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 520_000);

    // The listing names whatever outlives the static job's steps (#7656). It
    // runs last whatever the earlier steps concluded, prints command names
    // without arguments or environments, and cannot fail the job.
    it('closes the static job with a softened listing of surviving processes', () => {
        const steps = jobSteps('validation.yml', 'static', jobAt(validationWorkflow, 'static'));
        const listing = steps.at(-1);
        expect(listing).toEqual({
            name: 'List surviving processes',
            if: '${{ always() }}',
            'continue-on-error': true,
            'timeout-minutes': 1,
            run: 'ps -A -o pid,ppid,pgid,etimes,comm --sort=pgid,pid',
        });
    });

    it('requires campaign fixture freshness for Rust-only changes', () => {
        const staticJob = jobAt(validationWorkflow, 'static');
        expect(() => assertCampaignFixtureCommand(staticJob)).not.toThrow();
        const steps = jobSteps('validation.yml', 'static', staticJob);
        expect(steps.findIndex((step) => step.name === 'Install dependencies')).toBeLessThan(
            steps.findIndex((step) => step.name === 'Campaign fixture freshness')
        );
        const scope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            RUST: 'true',
        });
        expect(scope.web).toBe('false');
        expect(scope.e2e).toBe('false');
        expect(selectedPrValidationJobs(scope)).toContain('static');
        expect(arrayAt(jobAt(validationWorkflow, 'validation-gate'), 'needs')).toContain('static');

        const missing = cloneWorkflows('missing campaign fixture freshness');
        removeStepNamed(jobAt(missing.validation, 'static'), 'Campaign fixture freshness');
        expect(() => assertStepInventory(missing)).toThrow('validation.yml job static steps drifted');
        const conditional = cloneWorkflows('conditional campaign fixture freshness');
        stepNamed(jobAt(conditional.validation, 'static'), 'Campaign fixture freshness').if = 'false';
        expect(() => assertUnconditionalSteps(conditional)).toThrow();
        const softened = cloneWorkflows('softened campaign fixture freshness');
        stepNamed(jobAt(softened.validation, 'static'), 'Campaign fixture freshness')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softened)).toThrow();
        const wrong = cloneWorkflows('wrong campaign fixture case');
        stepNamed(jobAt(wrong.validation, 'static'), 'Campaign fixture freshness').run = 'pnpm test:run';
        expect(() => assertCampaignFixtureCommand(jobAt(wrong.validation, 'static'))).toThrow();
    });

    it('runs release inventory on every pull request and nightly with full provenance history', () => {
        const validationStatic = jobSteps('validation.yml', 'static', jobAt(validationWorkflow, 'static'));
        const nightlyStatic = jobSteps('nightly.yml', 'static', jobAt(nightly, 'static'));
        for (const [workflowName, staticJob] of [
            ['validation.yml', jobAt(validationWorkflow, 'static')],
            ['nightly.yml', jobAt(nightly, 'static')],
        ] as const) {
            expect(jobSteps(workflowName, 'static', staticJob).map((step) => step.name)).toContain('Release inventory');
            const inventory = stepNamed(staticJob, 'Release inventory');
            expect(() => assertReleaseInventoryCommand(staticJob)).not.toThrow();
            expect(inventory.if).toBeUndefined();
            expect(inventory['continue-on-error']).toBeUndefined();
        }
        expect(validationStatic.map((step) => step.name)).toContain('Release inventory');
        expect(nightlyStatic.map((step) => step.name)).toContain('Release inventory');
        expect(() => assertUnitProvenanceHistory(validationWorkflow, nightly)).not.toThrow();

        const droppedPr = cloneWorkflows('release inventory dropped from validation');
        removeStepNamed(jobAt(droppedPr.validation, 'static'), 'Release inventory');
        expect(() => assertStepInventory(droppedPr)).toThrow('validation.yml job static steps drifted');

        const conditionalPr = cloneWorkflows('release inventory conditional in validation');
        stepNamed(jobAt(conditionalPr.validation, 'static'), 'Release inventory').if = false;
        expect(() => assertUnconditionalSteps(conditionalPr)).toThrow();

        const wrongCommand = cloneWorkflows('release inventory command changed');
        stepNamed(jobAt(wrongCommand.validation, 'static'), 'Release inventory').run = 'pnpm test:collection-scope';
        expect(() => assertReleaseInventoryCommand(jobAt(wrongCommand.validation, 'static'))).toThrow(
            'release inventory must run its exact validation command'
        );

        const softenedPr = cloneWorkflows('release inventory softened in validation');
        stepNamed(jobAt(softenedPr.validation, 'static'), 'Release inventory')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softenedPr)).toThrow();

        const shallowPr = cloneWorkflows('release inventory shallow validation checkout');
        recordAt(stepNamed(jobAt(shallowPr.validation, 'static'), 'Checkout'), 'with')['fetch-depth'] = 1;
        expect(() => assertUnitProvenanceHistory(shallowPr.validation, nightly)).toThrow(
            'static must retain complete history for release inventory provenance'
        );

        const baseRevision = cloneWorkflows('release inventory on pull request base');
        recordAt(stepNamed(jobAt(baseRevision.validation, 'static'), 'Checkout'), 'with').ref =
            '${{ github.event.pull_request.base.sha }}';
        expect(() => assertUnitProvenanceHistory(baseRevision.validation, nightly)).toThrow(
            'static release inventory must inspect the current workflow revision'
        );

        const dropped = cloneWorkflows('release inventory dropped from nightly');
        removeStepNamed(jobAt(dropped.nightly, 'static'), 'Release inventory');
        expect(() => assertStepInventory(dropped)).toThrow('nightly.yml job static steps drifted');
    });

    it('admits the observed fetch plus full checkout while reserving lint and cleanup phases', () => {
        const lint = jobAt(validationWorkflow, 'lint');
        const checkout = stepNamed(lint, 'Checkout');
        const checkoutMinutes = checkout['timeout-minutes'];
        if (typeof checkoutMinutes !== 'number') {
            throw new TypeError('checkout must declare its phase budget');
        }
        // Run40743393214 fetched for 298.736s before its five-minute step expired in checkout.
        // Its parallel full checkout took 7.049s after fetching; neither phase may be omitted.
        const observedFetchMs = 298_736;
        const completedPeerCheckoutMs = 7_049;
        expect(checkoutMinutes * 60_000).toBeGreaterThanOrEqual(observedFetchMs + completedPeerCheckoutMs);
        expect(checkout.with).toBeUndefined();

        let reservedStepMinutes = 0;
        for (const name of ['Checkout', 'Set up pnpm', 'Set up Node', 'Install dependencies', 'Lint']) {
            const minutes = stepNamed(lint, name)['timeout-minutes'];
            if (typeof minutes !== 'number') {
                throw new TypeError(`lint phase ${name} must declare its budget`);
            }
            reservedStepMinutes += minutes;
        }
        const jobMinutes = lint['timeout-minutes'];
        if (typeof jobMinutes !== 'number') {
            throw new TypeError('lint must declare its outer budget');
        }
        expect(jobMinutes - reservedStepMinutes).toBeGreaterThanOrEqual(5);
        expect(stepNamed(lint, 'Lint')['timeout-minutes']).toBe(20);
        expect(stepNamed(lint, 'Lint').run).toBe('node scripts/prLintScope.ts');
    });

    it('reserves bounded setup, full lint, and cleanup time in the lint job', () => {
        expect(() => assertLintTimeBudgets(validationWorkflow)).not.toThrow();
        const oldCheckout = structuredClone(validationWorkflow);
        stepNamed(jobAt(oldCheckout, 'lint'), 'Checkout')['timeout-minutes'] = 5;
        expect(() => assertLintTimeBudgets(oldCheckout)).toThrow('ten-minute timeout');
        const oldJob = structuredClone(validationWorkflow);
        jobAt(oldJob, 'lint')['timeout-minutes'] = 45;
        expect(() => assertLintTimeBudgets(oldJob)).toThrow('five minutes for cleanup');
        for (const name of ['Checkout', 'Set up pnpm', 'Set up Node', 'Install dependencies', 'Lint']) {
            const missing = structuredClone(validationWorkflow);
            delete stepNamed(jobAt(missing, 'lint'), name)['timeout-minutes'];
            expect(() => assertLintTimeBudgets(missing), name).toThrow();
        }
        const overlong = structuredClone(validationWorkflow);
        jobAt(overlong, 'lint')['timeout-minutes'] = 51;
        expect(() => assertLintTimeBudgets(overlong)).toThrow('five minutes for cleanup');
        const lint = jobAt(validationWorkflow, 'lint');
        expect(lint.if).toBe("needs.decide.outputs.code == 'true'");
        expect(stepNamed(lint, 'Lint').run).toBe('node scripts/prLintScope.ts');
        expect(recordAt(stepNamed(lint, 'Lint'), 'env')).toEqual({
            SOURDAW_LINT_CONCURRENCY: 'off',
            SOURDAW_LINT_THREADS: '0',
            PR_LINT_PLAN: '${{ inputs.lint }}',
        });
    });

    it('runs every full-tree lint without ESLint worker threads so no worker duplicates the type-aware program', () => {
        const fullLintSteps: ReadonlyArray<readonly [string, UnknownRecord]> = [
            ['validation.yml', stepNamed(jobAt(validationWorkflow, 'lint'), 'Lint')],
            ['nightly.yml', stepNamed(jobAt(nightly, 'lint'), 'Lint')],
            ['ledger-measurement.yml', stepNamed(jobAt(ledgerMeasurement, 'measure'), 'Lint')],
        ];
        for (const [workflow, step] of fullLintSteps) {
            expect(recordAt(step, 'env'), workflow).toMatchObject({
                SOURDAW_LINT_CONCURRENCY: 'off',
                SOURDAW_LINT_THREADS: '0',
            });
        }
    });

    it('enforces robust time budgets and transport limits on scope and decide jobs', () => {
        const { health, validation } = workflowSet();
        expect(() => assertScopeTimeBudgets(health)).not.toThrow();
        expect(() => assertDecideTimeBudgets(validation)).not.toThrow();

        const missingStep = structuredClone(health);
        delete stepNamed(jobAt(missingStep, 'scope'), 'Plan affected checks')['timeout-minutes'];
        expect(() => assertScopeTimeBudgets(missingStep)).toThrow(
            'health-gates.yml job scope step Plan affected checks must declare a positive integer timeout-minutes'
        );

        const badCheckout = structuredClone(health);
        stepNamed(jobAt(badCheckout, 'scope'), 'Checkout')['timeout-minutes'] = 4;
        expect(() => assertScopeTimeBudgets(badCheckout)).toThrow('scope checkout must declare timeout-minutes >= 5');

        const missingLowSpeedLimit = structuredClone(health);
        delete recordAt(stepNamed(jobAt(missingLowSpeedLimit, 'scope'), 'Checkout'), 'env').GIT_HTTP_LOW_SPEED_LIMIT;
        expect(() => assertScopeTimeBudgets(missingLowSpeedLimit)).toThrow(
            'scope checkout must configure low-speed transport limits'
        );

        const missingLowSpeedTime = structuredClone(health);
        delete recordAt(stepNamed(jobAt(missingLowSpeedTime, 'scope'), 'Checkout'), 'env').GIT_HTTP_LOW_SPEED_TIME;
        expect(() => assertScopeTimeBudgets(missingLowSpeedTime)).toThrow(
            'scope checkout must configure low-speed transport limits'
        );

        const slowPreflight = structuredClone(health);
        stepNamed(jobAt(slowPreflight, 'scope'), 'Check changed files early')['timeout-minutes'] = 3;
        jobAt(slowPreflight, 'scope')['timeout-minutes'] = 33;
        expect(() => assertScopeTimeBudgets(slowPreflight)).toThrow(
            'Check changed files early timeout-minutes must be <= 2'
        );

        const slowFetchHistory = structuredClone(health);
        stepNamed(jobAt(slowFetchHistory, 'scope'), 'Fetch planning history')['timeout-minutes'] = 5;
        jobAt(slowFetchHistory, 'scope')['timeout-minutes'] = 37;
        expect(() => assertScopeTimeBudgets(slowFetchHistory)).toThrow(
            'Fetch planning history timeout-minutes must be <= 4'
        );

        const tightScopeJob = structuredClone(health);
        jobAt(tightScopeJob, 'scope')['timeout-minutes'] = 31;
        expect(() => assertScopeTimeBudgets(tightScopeJob)).toThrow(
            'scope job must include >= 4 minutes of runner/cleanup headroom above step budgets'
        );

        const slowFilter = structuredClone(validation);
        stepNamed(jobAt(slowFilter, 'decide'), 'Filter changed paths')['timeout-minutes'] = 3;
        jobAt(slowFilter, 'decide')['timeout-minutes'] = 11;
        expect(() => assertDecideTimeBudgets(slowFilter)).toThrow('Filter changed paths timeout-minutes must be <= 2');

        const slowRetryFilter = structuredClone(validation);
        stepNamed(jobAt(slowRetryFilter, 'decide'), 'Retry changed-paths filter after a transient API failure')[
            'timeout-minutes'
        ] = 3;
        jobAt(slowRetryFilter, 'decide')['timeout-minutes'] = 11;
        expect(() => assertDecideTimeBudgets(slowRetryFilter)).toThrow(
            'Retry changed-paths filter timeout-minutes must be <= 2'
        );

        const tightDecideJob = structuredClone(validation);
        jobAt(tightDecideJob, 'decide')['timeout-minutes'] = 9;
        expect(() => assertDecideTimeBudgets(tightDecideJob)).toThrow(
            'decide job must include >= 3 minutes of runner headroom above step budgets'
        );
    });

    it('bounds Module boundaries checkout fetches with a step cap and low-speed stall limits', () => {
        const boundaries = jobAt(validationWorkflow, 'boundaries');
        const checkout = stepNamed(boundaries, 'Checkout');
        expect(boundaries['timeout-minutes']).toBe(20);
        expect(checkout['timeout-minutes']).toBe(5);
        expect(checkout.uses).toBe('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
        expect(recordAt(checkout, 'env')).toEqual({
            GIT_HTTP_LOW_SPEED_LIMIT: '1000',
            GIT_HTTP_LOW_SPEED_TIME: '60',
        });
    });

    // Timeout: 11 spawns x SPAWN_CEILING_MS.
    it('runs focused lint only for a plan bound to the checkout and keeps lint failures visible', () => {
        const git = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
        expect(git.status, git.stderr).toBe(0);
        const checkout = git.stdout.trim();
        const directory = mkdtempSync(join(tmpdir(), 'sourdaw-lint-plan-'));
        const lint = stepNamed(jobAt(validationWorkflow, 'lint'), 'Lint');
        try {
            writeFileSync(join(directory, 'pnpm'), '#!/bin/sh\nprintf "%s\\n" "$@"\nexit "${LINT_EXIT:-0}"\n', {
                mode: 0o755,
            });
            const run = (plan: unknown, exitCode = '0') =>
                spawnSync('bash', ['-c', stringAt(lint, 'run')], {
                    env: {
                        ...process.env,
                        PATH: `${directory}${delimiter}${process.env.PATH}`,
                        GITHUB_SHA: checkout,
                        PR_LINT_PLAN: typeof plan === 'string' ? plan : JSON.stringify(plan),
                        LINT_EXIT: exitCode,
                    },
                    encoding: 'utf8',
                });
            const file = 'src/modules/Tuner/models/__tests__/A4Reference.spec.ts';
            const focused = run({ mode: 'files', checkout, files: [file] }, '7');
            expect(focused.stdout).toBe(`lint\n--\n${file}\n`);
            expect(focused.status).toBe(7);

            const native = run({ mode: 'rust-only', checkout });
            expect(native.status).toBe(0);
            expect(native.stdout).toContain('verified merge changes only Rust source');
            expect(native.stdout).not.toContain('lint:full');

            for (const plan of [
                '',
                'malformed',
                { mode: 'files', checkout, files: [] },
                { mode: 'files', checkout, files: ['--fix'] },
                { mode: 'files', checkout, files: ['src/__tests__/missing.spec.ts'] },
                { mode: 'rust-only', checkout: 'a'.repeat(40) },
                { mode: 'rust-only', checkout, files: [file] },
                { mode: 'surprise', checkout },
            ]) {
                const fallback = run(plan, '7');
                expect(fallback.stdout, JSON.stringify(plan)).toBe('lint:full\n');
                expect(fallback.status).toBe(7);
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }, 110_000);

    it('lets a refused or stalled setup-node cache restore fall through to an uncached install', () => {
        expect(() => assertCacheRestoreFallsThrough(workflowSet())).not.toThrow();
        expect(() => assertNoContinueOnError(workflowSet())).not.toThrow();

        const hardened = cloneWorkflows('hardened pnpm cache step');
        const hardenedStep = stepNamed(jobAt(hardened.validation, 'lint'), 'Set up Node');
        delete hardenedStep['continue-on-error'];
        expect(() => assertCacheRestoreFallsThrough(hardened)).toThrow(
            'validation.yml job lint step Set up Node must continue on error so a refused cache restore falls through'
        );

        const unbounded = cloneWorkflows('unbounded pnpm cache step');
        delete stepNamed(jobAt(unbounded.health, 'scope'), 'Set up Node')['timeout-minutes'];
        expect(() => assertCacheRestoreFallsThrough(unbounded)).toThrow(
            'health-gates.yml job scope step Set up Node must cap the cache restore at 5 minutes or fewer'
        );

        // The rule follows any package-manager cache, not only pnpm.
        const unboundedNpm = cloneWorkflows('unbounded npm cache step');
        delete stepNamed(jobAt(unboundedNpm.validation, 'rust'), 'Set up Node')['timeout-minutes'];
        expect(() => assertCacheRestoreFallsThrough(unboundedNpm)).toThrow(
            'validation.yml job rust step Set up Node must cap the cache restore at 5 minutes or fewer'
        );

        const softenedInstall = cloneWorkflows('cache step without an unsoftened Node install');
        const collabSteps = arrayAt(jobAt(softenedInstall.nightly, 'collab-server'), 'steps');
        collabSteps.splice(
            collabSteps.indexOf(stepNamed(jobAt(softenedInstall.nightly, 'collab-server'), 'Install Node')),
            1
        );
        expect(() => assertCacheRestoreFallsThrough(softenedInstall)).toThrow(
            'nightly.yml job collab-server step Set up Node must follow an unsoftened install of the same Node so softening costs only the cache'
        );

        // An install of another Node would leave that runtime in place when the cache step fails.
        const otherRuntime = cloneWorkflows('cache step after an install of another Node');
        recordAt(stepNamed(jobAt(otherRuntime.nightly, 'collab-server'), 'Install Node'), 'with')['node-version'] =
            '22';
        expect(() => assertCacheRestoreFallsThrough(otherRuntime)).toThrow(
            'nightly.yml job collab-server step Set up Node must follow an unsoftened install of the same Node so softening costs only the cache'
        );

        // Only setup-node itself may soften for a cache; another action naming a cache may not.
        const foreignCache = cloneWorkflows('non-setup-node cache step');
        stepNamed(jobAt(foreignCache.health, 'scope'), 'Set up Node').uses = 'example/actions/setup-node@v1';
        expect(() => assertNoContinueOnError(foreignCache)).toThrow(
            'health-gates.yml job scope step Set up Node must not continue on error'
        );
    });

    it('sweeps every job and step for softening, with only the pinned conditional steps', () => {
        expect(() => assertNoContinueOnError(workflowSet())).not.toThrow();
        expect(() => assertUnconditionalSteps(workflowSet())).not.toThrow();
        expect(() => assertValidationScopeConditions(validationWorkflow)).not.toThrow();
        expect(() => assertNoHealthGateJobPermissions(workflow)).not.toThrow();

        // Mutation-kill: a job-level softening anywhere reports that leg green
        // whatever it proved — the review-found hole, on the lint job.
        const softenedLint = cloneWorkflows('softened lint job');
        jobAt(softenedLint.validation, 'lint')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softenedLint)).toThrow(
            'validation.yml job lint must not continue on error'
        );

        // Mutation-kill: the same softening one level down, on a step the
        // position-enumerated pins never named.
        const softenedLintStep = cloneWorkflows('softened lint step');
        stepNamed(jobAt(softenedLintStep.validation, 'lint'), 'Lint')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softenedLintStep)).toThrow(
            'validation.yml job lint step Lint must not continue on error'
        );

        // Mutation-kill: a conditional Run shard step can skip, and a skipped
        // step fails nothing — the second review-found hole.
        const gatedShard = cloneWorkflows('gated unit shard step');
        stepNamed(jobAt(gatedShard.nightly, 'unit'), SUITE_SHARD_STEP).if = 'false';
        expect(() => assertUnconditionalSteps(gatedShard)).toThrow(
            'nightly.yml job unit step Run shard must stay unconditional'
        );

        // Mutation-kill: an added condition on a step that must always run.
        const gatedLintStep = cloneWorkflows('gated lint step');
        stepNamed(jobAt(gatedLintStep.validation, 'lint'), 'Lint').if = CODE_CONDITION;
        expect(() => assertUnconditionalSteps(gatedLintStep)).toThrow(
            'validation.yml job lint step Lint must stay unconditional'
        );

        // Mutation-kill: an allowlisted reporter whose condition drifts from
        // its pin is the same hole wearing an allowlisted name.
        const widenedShardReport = cloneWorkflows('widened shard report condition');
        stepNamed(jobAt(widenedShardReport.nightly, 'unit'), 'Report shard failure').if = E2E_BLOB_UPLOAD_CONDITION;
        expect(() => assertUnconditionalSteps(widenedShardReport)).toThrow(
            'nightly.yml job unit step Report shard failure must retain its pinned condition'
        );

        // Mutation-kill: an allowlist entry matching no live step leaves that
        // condition unpinned, so the sweep refuses the orphan rather than
        // letting the list rot beside the file.
        const orphanedPin = cloneWorkflows('orphaned shard report pin');
        removeStepNamed(jobAt(orphanedPin.nightly, 'unit'), 'Report shard failure');
        expect(() => assertUnconditionalSteps(orphanedPin)).toThrow(
            'nightly.yml job unit step Report shard failure must carry its pinned condition'
        );

        // Mutation-kill: the retry's condition drifting from its pin decides
        // when the filter re-runs while every other pin stays green.
        const widenedRetryCondition = cloneWorkflows('widened retry filter condition');
        stepNamed(jobAt(widenedRetryCondition.validation, 'decide'), PATHS_FILTER_RETRY_STEP).if = 'false';
        expect(() => assertUnconditionalSteps(widenedRetryCondition)).toThrow(
            `validation.yml job decide step ${PATHS_FILTER_RETRY_STEP} must retain its pinned condition`
        );

        // Mutation-kill: widening the build condition runs the production
        // build where it proves nothing — and dropping it retires the proof.
        const widenedBuild = cloneWorkflows('widened build condition');
        jobAt(widenedBuild.validation, 'build').if = CODE_CONDITION;
        expect(() => assertValidationScopeConditions(widenedBuild.validation)).toThrow(
            'the production build must answer to the web scope alone'
        );

        const droppedRustScope = cloneWorkflows('dropped rust scope condition');
        delete jobAt(droppedRustScope.validation, 'rust').if;
        expect(() => assertValidationScopeConditions(droppedRustScope.validation)).toThrow(
            'the Rust workspace leg must answer to the Rust and server scopes'
        );

        const droppedLinuxNativeScope = cloneWorkflows('dropped Linux native scope condition');
        delete jobAt(droppedLinuxNativeScope.validation, 'native-linux').if;
        expect(() => assertValidationScopeConditions(droppedLinuxNativeScope.validation)).toThrow(
            'the native Linux leg must answer to the Rust scope alone'
        );

        const droppedWindowsCrateScope = cloneWorkflows('dropped Windows native crate scope condition');
        delete jobAt(droppedWindowsCrateScope.validation, 'native-windows-crate').if;
        expect(() => assertValidationScopeConditions(droppedWindowsCrateScope.validation)).toThrow(
            'the native Windows crate leg must answer to the Rust scope alone'
        );

        const widenedScope = cloneWorkflows('widened scope permissions');
        jobAt(widenedScope.health, 'scope').permissions = { contents: 'write' };
        expect(() => assertNoHealthGateJobPermissions(widenedScope.health)).toThrow(
            'the scope job must inherit read-only workflow permissions'
        );
        const widenedValidation = cloneWorkflows('widened validation permissions');
        jobAt(widenedValidation.health, 'validation').permissions = { contents: 'read' };
        expect(() => assertNoHealthGateJobPermissions(widenedValidation.health)).toThrow(
            'the validation job must inherit read-only workflow permissions'
        );
    });

    it('sweeps every local composite action step for continue-on-error', () => {
        expect(() => assertNoContinueOnError(workflowSet())).not.toThrow();

        const setupPnpmStepAt = (set: WorkflowSet, index: number): UnknownRecord => {
            const action = recordAt(set.compositeActions, 'setup-pnpm/action.yml');
            const steps = arrayAt(asRecord(action.runs, 'setup-pnpm runs'), 'steps');
            return asRecord(steps[index], `setup-pnpm step ${index}`);
        };

        for (const [index, expectedName] of [
            [0, 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1'],
            [1, '<unnamed>'],
            [2, 'install'],
        ] as const) {
            const softened = cloneWorkflows(`softened setup-pnpm step ${index}`);
            setupPnpmStepAt(softened, index)['continue-on-error'] = true;
            expect(() => assertNoContinueOnError(softened)).toThrow(
                `.github/actions/setup-pnpm/action.yml step ${index} (${expectedName}) must not continue on error`
            );
        }

        const explicitFalse = cloneWorkflows('setup-pnpm step with continue-on-error: false');
        setupPnpmStepAt(explicitFalse, 2)['continue-on-error'] = false;
        expect(() => assertNoContinueOnError(explicitFalse)).toThrow(
            '.github/actions/setup-pnpm/action.yml step 2 (install) must not continue on error'
        );

        const cachedSetupNode = cloneWorkflows('setup-pnpm setup-node with cache and continue-on-error');
        const setupNodeStep = setupPnpmStepAt(cachedSetupNode, 0);
        recordAt(setupNodeStep, 'with').cache = 'pnpm';
        setupNodeStep['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(cachedSetupNode)).toThrow(
            '.github/actions/setup-pnpm/action.yml step 0 (actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1) must not continue on error'
        );

        const softenedGuestArchive = cloneWorkflows('softened guest-kernel-archives step');
        const guestAction = recordAt(softenedGuestArchive.compositeActions, 'guest-kernel-archives/action.yml');
        const guestSteps = arrayAt(asRecord(guestAction.runs, 'guest-kernel-archives runs'), 'steps');
        asRecord(guestSteps[0], 'guest-kernel-archives step 0')['continue-on-error'] = true;
        expect(() => assertNoContinueOnError(softenedGuestArchive)).toThrow(
            '.github/actions/guest-kernel-archives/action.yml step 0 (Resolve the guest archive identity) must not continue on error'
        );

        const missingSetupPnpm = cloneWorkflows('missing setup-pnpm composite action');
        delete missingSetupPnpm.compositeActions['setup-pnpm/action.yml'];
        expect(() => assertNoContinueOnError(missingSetupPnpm)).toThrow(
            '.github/actions/setup-pnpm/action.yml must exist in compositeActions'
        );

        const nonCompositeSetupPnpm = cloneWorkflows('non-composite setup-pnpm action');
        const nonCompositeAction = recordAt(nonCompositeSetupPnpm.compositeActions, 'setup-pnpm/action.yml');
        asRecord(nonCompositeAction.runs, 'setup-pnpm runs').using = 'node20';
        expect(() => assertNoContinueOnError(nonCompositeSetupPnpm)).toThrow(
            '.github/actions/setup-pnpm/action.yml must define a composite action with non-empty steps'
        );

        const tempRoot = mkdtempSync(join(tmpdir(), 'sourdaw-composite-actions-'));
        try {
            mkdirSync(join(tempRoot, '.github/actions/setup-pnpm'), { recursive: true });
            mkdirSync(join(tempRoot, '.github/actions/nested/sub'), { recursive: true });
            writeFileSync(
                join(tempRoot, '.github/actions/setup-pnpm/action.yml'),
                'runs:\n  using: composite\n  steps:\n    - run: echo ok\n'
            );
            writeFileSync(
                join(tempRoot, '.github/actions/nested/sub/action.yaml'),
                'runs:\n  using: composite\n  steps:\n    - name: Softened\n      continue-on-error: true\n      run: echo bad\n'
            );
            const loaded = loadCompositeActions(tempRoot);
            expect(Object.keys(loaded)).toEqual(['nested/sub/action.yaml', 'setup-pnpm/action.yml']);
            const withNested = cloneWorkflows('nested action.yaml');
            withNested.compositeActions = loaded;
            expect(() => assertNoContinueOnError(withNested)).toThrow(
                '.github/actions/nested/sub/action.yaml step 0 (Softened) must not continue on error'
            );
        } finally {
            rmSync(tempRoot, { recursive: true, force: true });
        }
    });

    it('requires exact-head native sensitivity after the warm baseline and preserves failed evidence', () => {
        expect(() => assertNativeTransportMutationProof(validationWorkflow)).not.toThrow();
    });

    it.each([
        ['missing probe', (job: UnknownRecord) => removeStepNamed(job, 'Verify native transport mutation sensitivity')],
        [
            'wrong head',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Verify native transport mutation sensitivity'), 'env').HEAD_SHA =
                    '${{ github.sha }}';
            },
        ],
        [
            'arbitrary input',
            (job: UnknownRecord) => {
                stepNamed(job, 'Verify native transport mutation sensitivity').run =
                    'node scripts/verifyNativeTransportMutations.ts "$MUTATION"';
            },
        ],
        [
            'softened failure',
            (job: UnknownRecord) => {
                stepNamed(job, 'Verify native transport mutation sensitivity')['continue-on-error'] = true;
            },
        ],
        [
            'conditional proof',
            (job: UnknownRecord) => {
                stepNamed(job, 'Verify native transport mutation sensitivity').if = 'false';
            },
        ],
        [
            'saved mutated target',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Cache cargo build'), 'with')['save-if'] = 'true';
            },
        ],
        [
            'missing failed logs',
            (job: UnknownRecord) => {
                delete stepNamed(job, 'Upload native transport mutation evidence').if;
            },
        ],
        [
            'wrong artifact head',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Upload native transport mutation evidence'), 'with').name =
                    'native-proof-latest';
            },
        ],
        [
            'unfetched head',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Checkout'), 'with')['fetch-depth'] = 1;
            },
        ],
        [
            'unfetched event base after main advances',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Checkout'), 'with')['fetch-depth'] = 2;
            },
        ],
        [
            'persistent credential',
            (job: UnknownRecord) => {
                recordAt(stepNamed(job, 'Checkout'), 'with')['persist-credentials'] = true;
            },
        ],
        [
            'probe before baseline',
            (job: UnknownRecord) => {
                const steps = arrayAt(job, 'steps');
                const index = steps.findIndex(
                    (step) => asRecord(step, 'step').name === 'Verify native transport mutation sensitivity'
                );
                const [probe] = steps.splice(index, 1);
                steps.unshift(probe);
            },
        ],
    ])('refuses disconnected native proof: %s', (_label, mutate) => {
        const candidate = structuredClone(validationWorkflow);
        mutate(jobAt(candidate, 'native-macos'));
        expect(() => assertNativeTransportMutationProof(candidate)).toThrow();
    });

    it('pins the recorded workflow snapshot, the shard matrices, job-level permissions, and every step inventory', () => {
        expect(() =>
            assertWorkflowSnapshotMatch(
                readRecordedWorkflowSnapshot(repositoryRoot),
                parseHealthGateWorkflows(repositoryRoot)
            )
        ).not.toThrow();
        expect(() => assertShardMatrices(workflowSet())).not.toThrow();
        expect(() => assertNoJobLevelPermissions(workflowSet())).not.toThrow();
        expect(() => assertStepInventory(workflowSet())).not.toThrow();

        // Mutation-kill: an edit to a key no named pin reads — here the gate
        // timeout — still fails the harness, because the snapshot pins the
        // whole parsed file rather than the keys someone enumerated.
        const driftedTimeout = parseHealthGateWorkflows(repositoryRoot);
        jobAt(asRecord(driftedTimeout['health-gates.yml'], 'drifted health-gates'), 'gate')['timeout-minutes'] = 10;
        expect(() => assertWorkflowSnapshotMatch(readRecordedWorkflowSnapshot(repositoryRoot), driftedTimeout)).toThrow(
            'health-gates.yml drifted from the recorded workflow snapshot'
        );

        // A shrunk unit matrix can report green without running the terminal shard.
        const shrunkMatrix = cloneWorkflows('shrunk unit shard matrix');
        recordAt(recordAt(jobAt(shrunkMatrix.nightly, 'unit'), 'strategy'), 'matrix').shard = [1, 2, 3, 4, 5, 6, 7];
        expect(() => assertShardMatrices(shrunkMatrix)).toThrow(
            'nightly.yml job unit must shard across exactly 1, 2, 3, 4, 5, 6, 7, 8'
        );

        // Mutation-kill: a job-level permissions block widens one leg's token
        // away from the workflow-level pin — the second review-found hole.
        const widenedUnit = cloneWorkflows('widened unit job permissions');
        jobAt(widenedUnit.nightly, 'unit').permissions = { contents: 'write' };
        expect(() => assertNoJobLevelPermissions(widenedUnit)).toThrow(
            'nightly.yml job unit must inherit the workflow-level permissions'
        );

        // Mutation-kill: deleting the health-gate self-check step leaves the
        // static leg green while this harness never runs — the third
        // review-found hole.
        const deletedStep = cloneWorkflows('deleted infrastructure step');
        removeStepNamed(jobAt(deletedStep.validation, 'static'), 'Health gate infrastructure');
        expect(() => assertStepInventory(deletedStep)).toThrow(
            'validation.yml job static steps drifted from the pinned inventory'
        );
    });

    it('pins every registered workflow security surface by name', () => {
        const surface = (set: WorkflowSet) => () =>
            assertWorkflowSecuritySurface(Object.fromEntries(workflowFiles(set)));
        expect(surface(workflowSet())).not.toThrow();

        // Each mutation below passed every other pin once the whole-file
        // snapshot was gone; each must fail here on its own.
        const widenedScope = cloneWorkflows('widened scope permissions');
        jobAt(widenedScope.health, 'scope').permissions = { contents: 'write' };
        expect(surface(widenedScope)).toThrow('health-gates.yml job scope must inherit the workflow-level permissions');

        const widenedReporter = cloneWorkflows('widened nightly reporter permissions');
        recordAt(jobAt(widenedReporter.nightly, 'nightly-report'), 'permissions').contents = 'write';
        expect(surface(widenedReporter)).toThrow(
            'nightly.yml job nightly-report must keep exactly its pinned permissions'
        );

        const leakedStepSecret = cloneWorkflows('step secret on the scope job');
        stepNamed(jobAt(leakedStepSecret.health, 'scope'), 'Plan affected checks').env = {
            ...recordAt(stepNamed(jobAt(leakedStepSecret.health, 'scope'), 'Plan affected checks'), 'env'),
            TOKEN: '${{ secrets.VERCEL_TOKEN }}',
        };
        expect(surface(leakedStepSecret)).toThrow(
            'health-gates.yml job scope must read exactly its pinned secrets: none'
        );

        const jobToken = cloneWorkflows('job token on static');
        jobAt(jobToken.validation, 'static').env = { GH_TOKEN: '${{ github.token }}' };
        expect(surface(jobToken)).toThrow('validation.yml job static must read exactly its pinned secrets: none');

        const spacedJobToken = cloneWorkflows('spaced job token on static');
        jobAt(spacedJobToken.validation, 'static').env = { GH_TOKEN: '${{ GitHub . Token }}' };
        expect(surface(spacedJobToken)).toThrow('validation.yml job static must read exactly its pinned secrets: none');

        for (const wholeGithub of ['${{ github }}', "${{ join(github.*, ',') }}", "${{ format('{0}', github) }}"]) {
            const wholeContext = cloneWorkflows(`whole github context ${wholeGithub}`);
            jobAt(wholeContext.validation, 'static').env = { CONTEXT: wholeGithub };
            expect(surface(wholeContext), wholeGithub).toThrow(
                'validation.yml job static must read exactly its pinned secrets: none'
            );
        }
        const fieldRead = cloneWorkflows('github field read on static');
        jobAt(fieldRead.validation, 'static').env = {
            HEAD: '${{ github.event.pull_request.head.sha }}',
            REPOSITORY: '${{ github.repository }}',
        };
        expect(surface(fieldRead)).not.toThrow();

        const upperCaseContext = cloneWorkflows('upper-case secrets context on static');
        jobAt(upperCaseContext.validation, 'static').env = { TOKEN: '${{ SECRETS.VERCEL_TOKEN }}' };
        expect(surface(upperCaseContext)).toThrow(
            'validation.yml job static must read exactly its pinned secrets: none'
        );

        const leakedWorkflowSecret = cloneWorkflows('workflow-level secret');
        leakedWorkflowSecret.validation.env = { TOKEN: '${{ secrets.VERCEL_TOKEN }}' };
        expect(surface(leakedWorkflowSecret)).toThrow('validation.yml must not read a secret outside a pinned job');

        const wholeContext = cloneWorkflows('whole secrets context');
        jobAt(wholeContext.health, 'gate').if = 'always() && toJSON(secrets) != null';
        expect(surface(wholeContext)).toThrow('health-gates.yml job gate must read exactly its pinned secrets: none');

        const extraDeploySecret = cloneWorkflows('extra deploy secret');
        jobAt(extraDeploySecret.nightly, 'deploy-web').env = { EXTRA: '${{ secrets.JEV_KEY }}' };
        expect(surface(extraDeploySecret)).toThrow('nightly.yml job deploy-web must read exactly its pinned secrets');

        const inheritedSecrets = cloneWorkflows('secrets inherited by validation');
        jobAt(inheritedSecrets.health, 'validation').secrets = 'inherit';
        expect(surface(inheritedSecrets)).toThrow(
            'health-gates.yml job validation must not pass secrets to a reusable workflow'
        );

        const environment = cloneWorkflows('environment on a validation leg');
        jobAt(environment.validation, 'build').environment = 'Production';
        expect(surface(environment)).toThrow('validation.yml job build must not name a deployment environment');

        const credentialedDeploy = cloneWorkflows('credentialed deploy checkout');
        delete recordAt(
            stepNamed(jobAt(credentialedDeploy.nightly, 'deploy-web'), 'Checkout the validated revision'),
            'with'
        )['persist-credentials'];
        expect(surface(credentialedDeploy)).toThrow(
            'nightly.yml job deploy-web step Checkout the validated revision must check out with persist-credentials: false'
        );

        const floatingAction = cloneWorkflows('floating action ref on lint');
        stepNamed(jobAt(floatingAction.validation, 'lint'), 'Set up pnpm').uses = 'some-org/action-setup@main';
        expect(surface(floatingAction)).toThrow(
            'validation.yml job lint must pin "some-org/action-setup@main" to a full commit SHA or a ./ path inside the repository'
        );

        const escapingLocalAction = cloneWorkflows('local action escaping the repository');
        stepNamed(jobAt(escapingLocalAction.validation, 'lint'), 'Set up pnpm').uses = './../../evil';
        expect(surface(escapingLocalAction)).toThrow(
            'validation.yml job lint must pin "./../../evil" to a full commit SHA or a ./ path inside the repository'
        );

        const computedGate = cloneWorkflows('computed Gate name on scope');
        jobAt(computedGate.health, 'scope').name = "${{ 'Ga' }}te";
        expect(surface(computedGate)).toThrow(
            'health-gates.yml job scope must not compute its check name from an expression'
        );

        const computedShardName = cloneWorkflows('matrix-driven name change');
        jobAt(computedShardName.nightly, 'unit').name = '${{ matrix.shard }}';
        expect(surface(computedShardName)).toThrow(
            'nightly.yml job unit must not compute its check name from an expression'
        );

        const emptyNamedGate = cloneWorkflows('empty-named Gate-keyed nightly job');
        recordAt(emptyNamedGate.nightly, 'jobs').Gate = {
            name: '',
            'runs-on': 'ubuntu-latest',
            steps: [{ name: 'Pass', run: 'true' }],
        };
        expect(surface(emptyNamedGate)).toThrow('nightly.yml job Gate must not be named Gate');

        const secondGate = cloneWorkflows('second Gate in health gates');
        jobAt(secondGate.health, 'scope').name = 'Gate';
        expect(surface(secondGate)).toThrow('health-gates.yml job scope must not be named Gate');
    });

    it('rejects quoted expression smuggling and escaping local action refs', () => {
        const repoRoot = mkdtempSync(join(tmpdir(), 'sourdaw-workflow-security-'));
        const outsideRoot = mkdtempSync(join(tmpdir(), 'sourdaw-workflow-outside-'));
        const prefixOutsideRoot = `${repoRoot}-evil`;
        try {
            const realActionDir = join(repoRoot, 'real-action');
            mkdirSync(realActionDir, { recursive: true });
            writeFileSync(join(realActionDir, 'action.yml'), 'name: Real\n');
            mkdirSync(join(outsideRoot, 'action'), { recursive: true });
            writeFileSync(join(outsideRoot, 'action', 'action.yml'), 'name: Outside\n');
            mkdirSync(prefixOutsideRoot, { recursive: true });
            writeFileSync(join(prefixOutsideRoot, 'action.yml'), 'name: PrefixOutside\n');
            mkdirSync(join(repoRoot, 'deep'), { recursive: true });

            symlinkSync(outsideRoot, join(repoRoot, 'outside-link'));
            symlinkSync(join(outsideRoot, 'action'), join(repoRoot, 'direct-outside-action'));
            symlinkSync(join(repoRoot, 'missing-target'), join(repoRoot, 'dangling-link'));
            symlinkSync(realActionDir, join(repoRoot, 'valid-link'));
            symlinkSync(repoRoot, join(repoRoot, 'deep', 'root-link'));
            symlinkSync(prefixOutsideRoot, join(repoRoot, 'prefix-outside'));

            const surface = (set: WorkflowSet) => () =>
                assertWorkflowSecuritySurface(Object.fromEntries(workflowFiles(set)), { repoRoot });

            const quotedToken = cloneWorkflows('quoted closing braces hiding github.token');
            jobAt(quotedToken.validation, 'static').env = {
                HIDDEN: "${{ format('}}{0}', github.token) }}",
            };
            expect(surface(quotedToken)).toThrow(
                'validation.yml job static must read exactly its pinned secrets: none'
            );

            const escapedQuoteSecret = cloneWorkflows('escaped single quote before closing braces hiding secret');
            jobAt(escapedQuoteSecret.validation, 'static').env = {
                HIDDEN: "${{ format('a''}}b{0}', secrets.VERCEL_TOKEN) }}",
            };
            expect(surface(escapedQuoteSecret)).toThrow(
                'validation.yml job static must read exactly its pinned secrets: none'
            );

            const unclosedExpression = cloneWorkflows('unclosed expression hiding github.token');
            jobAt(unclosedExpression.validation, 'static').env = {
                HIDDEN: "${{ format('}}', github.token",
            };
            expect(surface(unclosedExpression)).toThrow(
                'validation.yml job static must read exactly its pinned secrets: none'
            );

            const multiExpressionSecret = cloneWorkflows('second expression reading secret after quoted braces');
            jobAt(multiExpressionSecret.validation, 'static').env = {
                HIDDEN: "${{ format('}}', 'ok') }} ${{ secrets.VERCEL_TOKEN }}",
            };
            expect(surface(multiExpressionSecret)).toThrow(
                'validation.yml job static must read exactly its pinned secrets: none'
            );

            const quotedBracesNoSecret = cloneWorkflows('quoted closing braces without secret');
            jobAt(quotedBracesNoSecret.validation, 'static').env = {
                SAFE: "${{ format('}}', 'ok') }}",
            };
            expect(surface(quotedBracesNoSecret)).not.toThrow();

            const backslashEscape = cloneWorkflows('backslash local action escape');
            stepNamed(jobAt(backslashEscape.validation, 'lint'), 'Set up pnpm').uses = './foo\\..\\..\\evil';
            expect(surface(backslashEscape)).toThrow(
                'validation.yml job lint must pin "./foo\\\\..\\\\..\\\\evil" to a full commit SHA or a ./ path inside the repository'
            );

            for (const escapingRef of [
                './direct-outside-action',
                './outside-link/action',
                './dangling-link',
                './outside-link/../in-repo',
                './deep/root-link/../../outside',
                './dangling-link/../real-action',
                './nonexistent/../evil',
                './real-action\0',
                './prefix-outside',
            ]) {
                const escaped = cloneWorkflows(`escaping local action ${escapingRef}`);
                stepNamed(jobAt(escaped.validation, 'lint'), 'Set up pnpm').uses = escapingRef;
                expect(surface(escaped), escapingRef).toThrow(
                    `validation.yml job lint must pin ${JSON.stringify(escapingRef)} to a full commit SHA or a ./ path inside the repository`
                );
            }

            const validSymlink = cloneWorkflows('valid in-repo symlink local action');
            stepNamed(jobAt(validSymlink.validation, 'lint'), 'Set up pnpm').uses = './valid-link';
            expect(surface(validSymlink)).not.toThrow();

            const runtimeOnlyPath = cloneWorkflows('runtime-only nonexistent local action path');
            stepNamed(jobAt(runtimeOnlyPath.validation, 'lint'), 'Set up pnpm').uses =
                './control/.github/actions/setup-pnpm';
            expect(surface(runtimeOnlyPath)).not.toThrow();
        } finally {
            rmSync(repoRoot, { recursive: true, force: true });
            rmSync(outsideRoot, { recursive: true, force: true });
            rmSync(prefixOutsideRoot, { recursive: true, force: true });
        }
    });

    it('pins the trusted nightly evidence reporter before granting issue writes', () => {
        expect(HEALTH_GATE_WORKFLOW_FILES).toContain('nightly-evidence-report.yml');
        const surface = (set: WorkflowSet) => () =>
            assertWorkflowSecuritySurface(Object.fromEntries(workflowFiles(set)));
        expect(surface(workflowSet())).not.toThrow();

        for (const job of ['validate', 'publish']) {
            const widened = cloneWorkflows(`nightly evidence ${job} permissions`);
            recordAt(jobAt(widened.nightlyEvidenceReporter, job), 'permissions').contents = 'write';
            expect(surface(widened)).toThrow(
                `nightly-evidence-report.yml job ${job} must keep exactly its pinned permissions`
            );

            const extraSecret = cloneWorkflows(`nightly evidence ${job} secret`);
            jobAt(extraSecret.nightlyEvidenceReporter, job).env = { TOKEN: '${{ secrets.JEV_KEY }}' };
            expect(surface(extraSecret)).toThrow(
                `nightly-evidence-report.yml job ${job} must read exactly its pinned secrets: GITHUB_TOKEN`
            );
        }

        for (const [job, step] of [
            ['validate', 'Checkout trusted default-branch reporter'],
            ['publish', 'Checkout trusted default-branch repository context'],
        ] as const) {
            const persisted = cloneWorkflows(`nightly evidence ${job} persisted token`);
            delete recordAt(stepNamed(jobAt(persisted.nightlyEvidenceReporter, job), step), 'with')[
                'persist-credentials'
            ];
            expect(surface(persisted)).toThrow(
                `nightly-evidence-report.yml job ${job} step ${step} must check out with persist-credentials: false`
            );
        }

        const bypassedValidation = cloneWorkflows('nightly evidence validation removed');
        removeStepNamed(
            jobAt(bypassedValidation.nightlyEvidenceReporter, 'validate'),
            'Validate independent run, artifact, jobs and CodeQL analysis'
        );
        expect(() => assertStepInventory(bypassedValidation)).toThrow(
            'nightly-evidence-report.yml job validate steps drifted from the pinned inventory'
        );

        const counterfeitGate = cloneWorkflows('nightly evidence Gate name');
        jobAt(counterfeitGate.nightlyEvidenceReporter, 'publish').name = 'Gate';
        expect(surface(counterfeitGate)).toThrow('nightly-evidence-report.yml job publish must not be named Gate');
    });

    it('refuses a workflows directory that drifts from the recorded file inventory', () => {
        expect(() =>
            assertWorkflowFileInventory(readRecordedWorkflowSnapshot(repositoryRoot), repositoryRoot)
        ).not.toThrow();
        expect(withWorkflowFiles([...HEALTH_GATE_WORKFLOW_FILES])).not.toThrow();

        // Mutation-kill: an unregistered workflow the fixed-file parse never reads can
        // still mint a passing Gate over a red head — the review-found hole —
        // so the directory listing itself is pinned.
        expect(withWorkflowFiles([...HEALTH_GATE_WORKFLOW_FILES, 'shadow.yml'])).toThrow(
            'shadow.yml is not in the recorded workflow file inventory'
        );

        // Mutation-kill: deleting a pinned workflow leaves the record pointing
        // at a gate that no longer exists.
        expect(withWorkflowFiles(HEALTH_GATE_WORKFLOW_FILES.slice(1))).toThrow(
            'health-gates.yml is pinned in the recorded workflow file inventory but missing from .github/workflows'
        );
    });

    it('keeps every pnpm acquisition on the verified action and the same later Node runtime', () => {
        let callers = 0;
        for (const file of readdirSync(join(repositoryRoot, '.github/workflows')).filter((file) =>
            /\.ya?ml$/.test(file)
        )) {
            const candidate = loadWorkflow(file).parsed;
            callers += assertVerifiedPnpmCallers(
                candidate,
                file === 'wasm-artifacts.yml' || file === 'quantum-measurements.yml'
            );
        }
        expect(callers).toBe(25);

        const oldBootstrap = structuredClone(validationWorkflow);
        stepNamed(jobAt(oldBootstrap, 'lint'), PNPM_SETUP_STEP).uses =
            'pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86';
        expect(() => assertVerifiedPnpmCallers(oldBootstrap, false)).toThrow('verified pnpm acquisition');
        const mismatchedRuntime = structuredClone(nightly);
        recordAt(stepNamed(jobAt(mismatchedRuntime, 'build'), NODE_SETUP_STEP), 'with')['node-version'] = '22';
        expect(() => assertVerifiedPnpmCallers(mismatchedRuntime, false)).toThrow(
            'match the verified bootstrap runtime'
        );
        const unguardedDeploy = structuredClone(nightly);
        delete stepNamed(jobAt(unguardedDeploy, DEPLOY_WEB_JOB), PNPM_SETUP_STEP).if;
        expect(() => assertVerifiedPnpmCallers(unguardedDeploy, false)).toThrow('later Node caller and its admission');
        const sourceAction = structuredClone(hostedWasm);
        stepNamed(jobAt(sourceAction, 'build-artifacts'), PNPM_SETUP_STEP).uses = './source/.github/actions/setup-pnpm';
        expect(() => assertVerifiedPnpmCallers(sourceAction, true)).toThrow('verified pnpm acquisition');

        for (const uses of ['./.github/actions/setup-pnpm', './source/.github/actions/setup-pnpm']) {
            const mutatedMeasurement = structuredClone(hostedQuantumMeasurement);
            stepNamed(jobAt(mutatedMeasurement, 'measure'), PNPM_SETUP_STEP).uses = uses;
            expect(() => assertVerifiedPnpmCallers(mutatedMeasurement, true)).toThrow('verified pnpm acquisition');
        }
        const controlManifest = structuredClone(hostedQuantumMeasurement);
        recordAt(stepNamed(jobAt(controlManifest, 'measure'), PNPM_SETUP_STEP), 'with').package_json_file =
            'control/package.json';
        expect(() => assertVerifiedPnpmCallers(controlManifest, true)).toThrow('must select the source pnpm manifest');
    });

    it('requires Set up pnpm immediately before Set up Node on every pnpm-cached nightly job', () => {
        expect(() => assertPnpmBeforeNodeOrder(nightly)).not.toThrow();

        const missingPnpmSetup = asRecord(structuredClone(nightly), 'missing pnpm setup nightly');
        removeStepNamed(jobAt(missingPnpmSetup, 'build'), PNPM_SETUP_STEP);
        expect(() => assertPnpmBeforeNodeOrder(missingPnpmSetup)).toThrow(
            `build must run ${PNPM_SETUP_STEP} immediately before ${NODE_SETUP_STEP} when setup-node caches pnpm`
        );

        const reversedSetup = asRecord(structuredClone(nightly), 'reversed pnpm setup nightly');
        swapStepsNamed(jobAt(reversedSetup, 'build'), PNPM_SETUP_STEP, NODE_SETUP_STEP);
        expect(() => assertPnpmBeforeNodeOrder(reversedSetup)).toThrow(
            `build must run ${PNPM_SETUP_STEP} immediately before ${NODE_SETUP_STEP} when setup-node caches pnpm`
        );

        const reversedDeploySetup = asRecord(structuredClone(nightly), 'reversed deploy pnpm setup nightly');
        swapStepsNamed(jobAt(reversedDeploySetup, DEPLOY_WEB_JOB), PNPM_SETUP_STEP, NODE_SETUP_STEP);
        expect(() => assertPnpmBeforeNodeOrder(reversedDeploySetup)).toThrow(
            `${DEPLOY_WEB_JOB} must run ${PNPM_SETUP_STEP} immediately before ${NODE_SETUP_STEP} when setup-node caches pnpm`
        );
    });

    it('limits the native parity job to two Vitest workers', () => {
        const run = stepNamed(jobAt(nightly, NATIVE_PARITY_JOB), NATIVE_PARITY_RUN_STEP);
        expect(recordAt(run, 'env').VITEST_MAX_WORKERS).toBe(2);
    });

    // Timeout: ADDON_DISCOVERY_CEILING_MS plus 6 spawns x SPAWN_CEILING_MS (two
    // presence-guard runs for each of the three candidate assertions that reach them).
    it('builds the native addon and runs every spec that loads it, unsoftened', { timeout: 90_000 }, () => {
        expect(() => assertNativeParityJob(nightly)).not.toThrow();
        expect(addonLoadingSpecs(join(repositoryRoot, 'src'))).toContain(
            'src/modules/AudioEngine/useCases/livePlayback/__tests__/projectLiveGraphProgrammeParity.spec.ts'
        );

        const softenedJob = asRecord(structuredClone(nightly), 'softened native parity job');
        jobAt(softenedJob, NATIVE_PARITY_JOB)['continue-on-error'] = true;
        expect(() => assertNativeParityJob(softenedJob)).toThrow('native parity must not continue on error');

        const softenedRun = asRecord(structuredClone(nightly), 'softened native parity run');
        stepNamed(jobAt(softenedRun, NATIVE_PARITY_JOB), NATIVE_PARITY_RUN_STEP)['continue-on-error'] = true;
        expect(() => assertNativeParityJob(softenedRun)).toThrow('native parity must not continue on error');

        const forkedBuild = asRecord(structuredClone(nightly), 'forked native addon build');
        stepNamed(jobAt(forkedBuild, NATIVE_PARITY_JOB), NATIVE_PARITY_BUILD_STEP).run =
            'cargo build --release --package sourdaw-native --features napi-addon';
        expect(() => assertNativeParityJob(forkedBuild)).toThrow(
            'native parity must build the addon through the builder the desktop chain ships'
        );

        const shortenedTimeout = asRecord(structuredClone(nightly), 'shortened native parity timeout');
        jobAt(shortenedTimeout, NATIVE_PARITY_JOB)['timeout-minutes'] = 15;
        expect(() => assertNativeParityJob(shortenedTimeout)).toThrow('native parity must keep its 60-minute timeout');

        const narrowedScope = asRecord(structuredClone(nightly), 'narrowed native parity scope');
        jobAt(narrowedScope, NATIVE_PARITY_JOB).if = "needs.decide.outputs.rust == 'true'";
        expect(() => assertNativeParityJob(narrowedScope)).toThrow(
            'native parity must answer to both the Rust and the web scopes'
        );

        const droppedSpec = asRecord(structuredClone(nightly), 'dropped parity spec workflow');
        const runStep = stepNamed(jobAt(droppedSpec, NATIVE_PARITY_JOB), NATIVE_PARITY_RUN_STEP);
        const dropped = addonLoadingSpecs(join(repositoryRoot, 'src'))[0] ?? '';
        runStep.run = stringAt(runStep, 'run').replace(dropped, '');
        expect(() => assertNativeParityJob(droppedSpec)).toThrow(`native parity must run ${dropped}`);

        const missingGuard = asRecord(structuredClone(nightly), 'missing native parity addon guard');
        removeStepNamed(jobAt(missingGuard, NATIVE_PARITY_JOB), NATIVE_PARITY_ADDON_STEP);
        expect(() => assertNativeParityJob(missingGuard)).toThrow(`missing workflow step: ${NATIVE_PARITY_ADDON_STEP}`);
    });

    // Timeout: 3 spawns x SPAWN_CEILING_MS (both refusals come from the presence
    // guard, before the addon discovery).
    it('refuses an addon presence guard that cannot fail', { timeout: 30_000 }, () => {
        // Executed, not read: each of these bodies names the artifact exactly as
        // the real step does, and each would let the parity specs skip on every
        // hosted run while a substring pin reported the leg intact.
        const namingGuard = asRecord(structuredClone(nightly), 'path-naming native parity guard');
        stepNamed(jobAt(namingGuard, NATIVE_PARITY_JOB), NATIVE_PARITY_ADDON_STEP).run =
            `echo ${NATIVE_ADDON_ARTIFACT}; true`;
        expect(() => assertNativeParityJob(namingGuard)).toThrow(
            'native parity must fail a run whose addon the parity specs would not find'
        );

        const misdirectedGuard = asRecord(structuredClone(nightly), 'misdirected native parity guard');
        stepNamed(jobAt(misdirectedGuard, NATIVE_PARITY_JOB), NATIVE_PARITY_ADDON_STEP).run =
            `test -f ${NATIVE_ADDON_ARTIFACT}.built`;
        expect(() => assertNativeParityJob(misdirectedGuard)).toThrow(
            'native parity must accept the addon its own builder produces'
        );
    });

    it('keeps the macOS native parity proof in Nightly and out of the required pull-request Gate', () => {
        expect(() => assertNativeParityNightlyOnly(workflowSet())).not.toThrow();
        expect(jobAt(nightly, NATIVE_PARITY_JOB).name).toBe(NATIVE_PARITY_JOB_NAME);
        expect(Object.hasOwn(recordAt(validationWorkflow, 'jobs'), NATIVE_PARITY_JOB)).toBe(false);
        expect(arrayAt(jobAt(validationWorkflow, 'validation-gate'), 'needs')).not.toContain(NATIVE_PARITY_JOB);

        const broadScope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            RUST: 'true',
            SERVER: 'true',
            E2E: 'true',
            WEB: 'true',
        });
        expect(selectedPrValidationJobs(broadScope)).not.toContain(NATIVE_PARITY_JOB);

        const dropped = cloneWorkflows('native parity dropped from nightly');
        delete recordAt(dropped.nightly, 'jobs')[NATIVE_PARITY_JOB];
        expect(() => assertNativeParityNightlyOnly(dropped)).toThrow('nightly.yml must carry the native parity job');

        const restored = cloneWorkflows('native parity restored to validation');
        recordAt(restored.validation, 'jobs')[NATIVE_PARITY_JOB] = structuredClone(
            jobAt(restored.nightly, NATIVE_PARITY_JOB)
        );
        expect(() => assertNativeParityNightlyOnly(restored)).toThrow(
            'validation.yml must not carry the native parity job'
        );
        expect(() => assertJobGraph(restored)).toThrow(
            'validation.yml must hold exactly the pinned job list, in order'
        );

        const gated = cloneWorkflows('native parity added to validation gate needs');
        arrayAt(jobAt(gated.validation, 'validation-gate'), 'needs').push(NATIVE_PARITY_JOB);
        expect(() => assertNativeParityNightlyOnly(gated)).toThrow(
            'validation-gate must not need the native parity job'
        );

        const expected = cloneWorkflows('native parity added to validation gate expectations');
        const gateStep = stepNamed(
            jobAt(expected.validation, 'validation-gate'),
            'Require selected validation jobs to succeed'
        );
        gateStep.run = `${stringAt(gateStep, 'run')}\n# native-parity`;
        expect(() => assertNativeParityNightlyOnly(expected)).toThrow(
            'the validation gate script must not expect a native parity result'
        );
    });

    it('scopes every cargo registry index cache key and restore key to its own job', () => {
        expect(() => assertCargoIndexCacheKeysJobScoped(validationWorkflow)).not.toThrow();
        expect(() => assertCargoIndexCacheKeysJobScoped(nightly)).not.toThrow();

        // The pre-#5136 shared forms. The recorded escape: revert a native job
        // to these and re-record the snapshot — the snapshot leg greens in
        // lockstep, while this named pin reads the workflow and stays red.
        const sharedKey = "cargo-index-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('Cargo.lock') }}";
        const sharedRestoreKeys = 'cargo-index-${{ runner.os }}-${{ runner.arch }}-\n';

        const sharedKeyJob = asRecord(structuredClone(validationWorkflow), 'shared cargo-index key');
        const sharedKeyStep = stepNamed(jobAt(sharedKeyJob, 'native-macos'), 'Cache the cargo registry index');
        recordAt(sharedKeyStep, 'with').key = sharedKey;
        recordAt(sharedKeyStep, 'with')['restore-keys'] = sharedRestoreKeys;
        expect(() => assertCargoIndexCacheKeysJobScoped(sharedKeyJob)).toThrow(
            'the native-macos cargo-index cache key must embed ${{ github.job }}'
        );

        // A key that keeps its job scope but restores on the shared prefix
        // still hands the other macOS job's index over on a partial match.
        const sharedRestoreJob = asRecord(structuredClone(validationWorkflow), 'shared cargo-index restore keys');
        const sharedRestoreStep = stepNamed(jobAt(sharedRestoreJob, 'native-macos'), 'Cache the cargo registry index');
        recordAt(sharedRestoreStep, 'with')['restore-keys'] = sharedRestoreKeys;
        expect(() => assertCargoIndexCacheKeysJobScoped(sharedRestoreJob)).toThrow(
            'the native-macos cargo-index restore keys must embed ${{ github.job }}'
        );

        // Two jobs on the shared key in one workflow is the poisoning race
        // itself: the cross-job equality clauses refuse it before the
        // expression checks run. Validation keeps two such jobs after the move.
        const collidingJobs = asRecord(structuredClone(validationWorkflow), 'colliding cargo-index keys');
        for (const jobId of ['native-macos', 'native-windows'] as const) {
            const collidingStep = stepNamed(jobAt(collidingJobs, jobId), 'Cache the cargo registry index');
            recordAt(collidingStep, 'with').key = sharedKey;
            recordAt(collidingStep, 'with')['restore-keys'] = sharedRestoreKeys;
        }
        expect(() => assertCargoIndexCacheKeysJobScoped(collidingJobs)).toThrow(
            'the native-macos and native-windows cargo-index cache keys must differ per job'
        );

        // Nightly's moved job carries the same per-job key scope; reverting it
        // to an unscoped key must fail against the nightly workflow alone.
        const sharedNightlyKey = asRecord(structuredClone(nightly), 'nightly shared cargo-index key');
        const sharedNightlyStep = stepNamed(
            jobAt(sharedNightlyKey, NATIVE_PARITY_JOB),
            'Cache the cargo registry index'
        );
        recordAt(sharedNightlyStep, 'with').key = sharedKey;
        recordAt(sharedNightlyStep, 'with')['restore-keys'] = sharedRestoreKeys;
        expect(() => assertCargoIndexCacheKeysJobScoped(sharedNightlyKey)).toThrow(
            'the native-parity cargo-index cache key must embed ${{ github.job }}'
        );

        // A removed layer must vacate this pin loudly rather than guard nothing.
        const emptiedJobs = asRecord(structuredClone(validationWorkflow), 'emptied cargo-index layer');
        for (const jobId of ['native-macos', 'native-windows'] as const) {
            removeStepNamed(jobAt(emptiedJobs, jobId), 'Cache the cargo registry index');
        }
        expect(() => assertCargoIndexCacheKeysJobScoped(emptiedJobs)).toThrow(
            'the cargo registry index cache layer must keep a keyed actions/cache step'
        );
        const emptiedNightly = asRecord(structuredClone(nightly), 'emptied nightly cargo-index layer');
        removeStepNamed(jobAt(emptiedNightly, NATIVE_PARITY_JOB), 'Cache the cargo registry index');
        expect(() => assertCargoIndexCacheKeysJobScoped(emptiedNightly)).toThrow(
            'the cargo registry index cache layer must keep a keyed actions/cache step'
        );
    });

    it('seeds complete Cargo dependencies on main and consumes only exact Linux, macOS and Windows hits offline', () => {
        const seed = loadWorkflow('cargo-dependency-seed.yml').parsed;
        expect(() => assertCargoDependencySeed(seed, validationWorkflow)).not.toThrow();

        const missingRegistry = asRecord(structuredClone(seed), 'seed missing registry');
        recordAt(stepNamed(jobAt(missingRegistry, 'rust'), 'Cache Cargo dependencies'), 'with').path =
            '~/.cargo/registry';
        expect(() => assertCargoDependencySeed(missingRegistry, validationWorkflow)).toThrow();

        const mismatchedKey = asRecord(structuredClone(validationWorkflow), 'mismatched key');
        recordAt(stepNamed(jobAt(mismatchedKey, 'rust'), 'Cache Cargo dependencies'), 'with').key =
            CARGO_DEPENDENCY_KEY.replace(", 'rust-toolchain.toml'", '');
        expect(() => assertCargoDependencySeed(seed, mismatchedKey)).toThrow();

        const targetCoupled = asRecord(structuredClone(validationWorkflow), 'target coupled');
        recordAt(
            stepNamed(jobAt(targetCoupled, 'rust'), 'Server and Rust workspace health gates'),
            'env'
        ).CARGO_NET_OFFLINE =
            "${{ steps.rust-cache.outputs.cache-hit == 'true' && steps.cargo-deps.outputs.cache-hit == 'true' && 'true' || 'false' }}";
        expect(() => assertCargoDependencySeed(seed, targetCoupled)).toThrow();

        const prefixAdmitted = asRecord(structuredClone(validationWorkflow), 'prefix admitted');
        recordAt(
            stepNamed(jobAt(prefixAdmitted, 'rust'), 'Server and Rust workspace health gates'),
            'env'
        ).CARGO_NET_OFFLINE = "${{ steps.cargo-deps.outputs.cache-matched-key && 'true' || 'false' }}";
        expect(() => assertCargoDependencySeed(seed, prefixAdmitted)).toThrow();

        const missingNativeTest = asRecord(structuredClone(seed), 'missing native test');
        removeStepNamed(jobAt(missingNativeTest, 'native-macos'), 'Test the native crate');
        expect(() => assertCargoDependencySeed(missingNativeTest, validationWorkflow)).toThrow();

        const sharedLinuxNativeKey = asRecord(structuredClone(validationWorkflow), 'shared Linux native key');
        recordAt(stepNamed(jobAt(sharedLinuxNativeKey, 'native-linux'), 'Cache Cargo dependencies'), 'with').key =
            CARGO_DEPENDENCY_KEY;
        expect(() => assertCargoDependencySeed(seed, sharedLinuxNativeKey)).toThrow();

        const unseededLinuxNative = asRecord(structuredClone(seed), 'unseeded Linux native leg');
        delete recordAt(unseededLinuxNative, 'jobs')['native-linux'];
        expect(() => assertCargoDependencySeed(unseededLinuxNative, validationWorkflow)).toThrow();

        const missingLinuxNativeTest = asRecord(structuredClone(validationWorkflow), 'missing Linux native test');
        removeStepNamed(jobAt(missingLinuxNativeTest, 'native-linux'), 'Test the native crate');
        expect(() => assertCargoDependencySeed(seed, missingLinuxNativeTest)).toThrow();

        const onlineLinuxNative = asRecord(structuredClone(validationWorkflow), 'online Linux native lint');
        recordAt(
            stepNamed(jobAt(onlineLinuxNative, 'native-linux'), 'Lint the native crate'),
            'env'
        ).CARGO_NET_OFFLINE = 'false';
        expect(() => assertCargoDependencySeed(seed, onlineLinuxNative)).toThrow();

        const sharedWindowsCrateKey = asRecord(structuredClone(validationWorkflow), 'shared Windows native crate key');
        recordAt(
            stepNamed(jobAt(sharedWindowsCrateKey, 'native-windows-crate'), 'Cache Cargo dependencies'),
            'with'
        ).key = CARGO_DEPENDENCY_KEY;
        expect(() => assertCargoDependencySeed(seed, sharedWindowsCrateKey)).toThrow();

        const unseededWindowsCrate = asRecord(structuredClone(seed), 'unseeded Windows native crate leg');
        delete recordAt(unseededWindowsCrate, 'jobs')['native-windows-crate'];
        expect(() => assertCargoDependencySeed(unseededWindowsCrate, validationWorkflow)).toThrow();

        const missingWindowsCrateTest = asRecord(
            structuredClone(validationWorkflow),
            'missing Windows native crate test'
        );
        removeStepNamed(jobAt(missingWindowsCrateTest, 'native-windows-crate'), 'Test the native crate');
        expect(() => assertCargoDependencySeed(seed, missingWindowsCrateTest)).toThrow();

        const onlineWindowsCrate = asRecord(structuredClone(validationWorkflow), 'online Windows native crate lint');
        recordAt(
            stepNamed(jobAt(onlineWindowsCrate, 'native-windows-crate'), 'Lint the native crate'),
            'env'
        ).CARGO_NET_OFFLINE = 'false';
        expect(() => assertCargoDependencySeed(seed, onlineWindowsCrate)).toThrow();

        const unsafeTrigger = asRecord(structuredClone(seed), 'unsafe trigger');
        recordAt(unsafeTrigger, 'on').workflow_dispatch = {};
        expect(() => assertCargoDependencySeed(unsafeTrigger, validationWorkflow)).toThrow();

        const unsafePermissions = asRecord(structuredClone(seed), 'unsafe permissions');
        recordAt(unsafePermissions, 'permissions').contents = 'write';
        expect(() => assertCargoDependencySeed(unsafePermissions, validationWorkflow)).toThrow();

        const reorderedCache = asRecord(structuredClone(seed), 'reordered cache');
        arrayAt(jobAt(reorderedCache, 'rust'), 'steps').reverse();
        expect(() => assertCargoDependencySeed(reorderedCache, validationWorkflow)).toThrow();
    });

    it('restores only an exact installed Linux compiler before setup and health gates', () => {
        const seed = loadWorkflow('cargo-dependency-seed.yml').parsed;
        const expectedKey =
            "pinned-rust-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('rust-toolchain.toml') }}";
        const expectedRun =
            'bash scripts/ensurePinnedRustToolchain.sh "${{ steps.pinned-toolchain.outputs.cache-hit }}"';
        for (const [workflow, jobName, cacheAction] of [
            [validationWorkflow, 'rust', 'actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'],
            [seed, 'rust', 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9'],
        ] as const) {
            const job = jobAt(workflow, jobName);
            const steps = arrayAt(job, 'steps').map((step) => asRecord(step, 'step'));
            const cache = stepNamed(job, 'Restore pinned Rust toolchain');
            expect(cache.uses).toBe(cacheAction);
            expect(cache.id).toBe('pinned-toolchain');
            expect(recordAt(cache, 'with')).toEqual({ path: '~/.rustup/toolchains', key: expectedKey });
            expect(stepNamed(job, 'Install the pinned Rust toolchain').run).toBe(expectedRun);
            expect(steps.indexOf(cache)).toBeLessThan(
                steps.indexOf(stepNamed(job, 'Install the pinned Rust toolchain'))
            );
            expect(steps.indexOf(stepNamed(job, 'Install the pinned Rust toolchain'))).toBeLessThan(
                steps.indexOf(stepNamed(job, 'Cache cargo build'))
            );
        }
        expect(arrayAt(recordAt(recordAt(seed, 'on'), 'push'), 'paths')).toContain(
            'scripts/ensurePinnedRustToolchain.sh'
        );
        for (const path of [
            'scripts/ensurePinnedRustToolchain.sh',
            '.github/workflows/validation.yml',
            '.github/workflows/cargo-dependency-seed.yml',
        ]) {
            expect(scopeFilterPatterns(validationWorkflow, 'rust')).toContain(path);
        }
        expect(stepNamed(jobAt(validationWorkflow, 'rust'), 'Server and Rust workspace health gates').run).toBe(
            'node --run health:server:full'
        );
        expect(stepNamed(jobAt(seed, 'rust'), 'Rust workspace health gates').run).toBe(
            'sh scripts/health-gates-rust.sh'
        );
    });

    it('populates guest kernel archives on main and restores them before the required guest boot', () => {
        const actionPath = './.github/actions/guest-kernel-archives';
        const action = asRecord(
            parseDocument(readFileSync(join(actionPath, 'action.yml'), 'utf8')).toJSON(),
            actionPath
        );
        const steps = recordAt(action, 'runs');
        const resolveStep = stepNamed(steps, 'Resolve the guest archive identity');
        const restore = stepNamed(steps, 'Look up the exact guest archive cache');
        const acquire = stepNamed(steps, 'Verify or download the guest archives');
        const save = stepNamed(steps, 'Save the verified archives for other pull requests');
        // One action serves both sets; the kernel is the default and keeps its cache path.
        expect(recordAt(action, 'inputs').set).toMatchObject({ default: 'kernel' });
        for (const step of [resolveStep, acquire]) {
            expect(recordAt(step, 'env').ARCHIVE_SET).toBe('${{ inputs.set }}');
            expect(step.run).toContain('--set "$ARCHIVE_SET"');
        }
        expect(restore.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        expect(save.uses).toBe('actions/cache/save@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
        expect(restore.with).toEqual({
            ...asRecord(save.with, 'save options'),
            'lookup-only': '${{ inputs.seed-cache }}',
        });
        expect(save.with).toEqual({
            path: '${{ runner.temp }}/guest-${{ inputs.set }}-archives',
            key: '${{ steps.resolve.outputs.key }}',
        });
        expect(save.if).toBe(
            "inputs.seed-cache == 'true' && github.ref == 'refs/heads/main' && steps.archives.outputs.cache-hit != 'true'"
        );
        expect(acquire.if).toBe("inputs.seed-cache != 'true' || steps.archives.outputs.cache-hit != 'true'");
        expect(arrayAt(steps, 'steps')).toEqual([resolveStep, restore, acquire, save]);

        const seed = jobAt(guestKernelCache, 'seed');
        expect(guestKernelCache.permissions).toEqual({ contents: 'read' });
        expect(guestKernelCache.on).toMatchObject({
            push: { branches: ['main'] },
            schedule: [{ cron: expect.any(String) }],
        });
        expect(seed.if).toBe("github.ref == 'refs/heads/main'");
        expect(seed['runs-on']).toBe('ubuntu-latest');
        expect(stepNamed(seed, 'Seed the generic guest kernel archive cache')).toMatchObject({
            if: '${{ !cancelled() }}',
            uses: actionPath,
            with: { 'seed-cache': 'true' },
        });

        expect(stepNamed(seed, 'Seed the guest tools archive cache')).toMatchObject({
            uses: actionPath,
            with: { set: 'tools', 'seed-cache': 'true' },
        });

        // Two sets, each with a cold download's full time, and the small one
        // first so a slow kernel download cannot cost the tools their seed.
        expect(seed['timeout-minutes']).toBe(35);
        const seedSteps = arrayAt(seed, 'steps').map((step) => asRecord(step, 'seed step').name);
        expect(seedSteps.slice(-2)).toEqual([
            'Seed the guest tools archive cache',
            'Seed the generic guest kernel archive cache',
        ]);

        // The simulated tool list depends on what is already installed, so the
        // seed prepares its runner with the consumers' exact command or never hits.
        const preparation = stepNamed(seed, 'Install ALSA development headers').run;
        expect(preparation).toContain('apt-get install -y libasound2-dev python3-apt');
        for (const workflow of [validationWorkflow, nightly]) {
            const consumer = jobAt(workflow, 'native-linux');
            expect(stepNamed(consumer, 'Install ALSA development headers').run).toBe(preparation);

            const prepare = stepNamed(consumer, 'Prepare sequencer guest tools');
            expect(prepare).toMatchObject({ uses: actionPath, with: { set: 'tools' }, 'timeout-minutes': 15 });
            const install = stepNamed(consumer, 'Install sequencer guest tools');
            expect(install.env).toEqual({ GUEST_TOOLS: '${{ steps.guest-tools.outputs.directory }}' });
            expect(prepare.id).toBe('guest-tools');
            expect(install.run).toBe(
                'sudo env "PATH=$PATH" bash scripts/aptWithoutMicrosoftFeed.sh --deadline 8m -- /usr/bin/python3 scripts/guestKernelArchives.py install --directory "$GUEST_TOOLS"'
            );
            const fetch = stepNamed(consumer, 'Fetch a generic kernel with the ALSA sequencer');
            expect(fetch).toMatchObject({ uses: actionPath, 'timeout-minutes': 15 });
            expect(fetch.with).toBeUndefined();
            const unpack = stepNamed(consumer, 'Unpack the verified guest kernel');
            expect(unpack.env).toEqual({
                KERNEL_VERSION: '${{ steps.guest-kernel.outputs.kernel }}',
                KERNEL_ARCHIVES: '${{ steps.guest-kernel.outputs.directory }}',
            });
            expect(unpack.run).toContain('snd-seq.ko*');
        }

        for (const path of [join(actionPath.slice(2), 'action.yml'), 'scripts/guestKernelArchives.py']) {
            expect(scopeFilterPatterns(validationWorkflow, 'rust')).toContain(path);
            expect(recordAt(recordAt(guestKernelCache, 'on'), 'push').paths).toContain(path);
        }
    });

    it('accepts warm archives only after verification and preserves a failed cold download', () => {
        const result = spawnSync('python3', ['-B', '-m', 'unittest', 'scripts.__tests__.guestKernelArchives_test'], {
            encoding: 'utf8',
        });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stdout + result.stderr).toBe(0);
    });

    it('invalidates both macOS index identities for every Cargo graph input', () => {
        const seed = loadWorkflow('cargo-dependency-seed.yml').parsed;
        const graphInputs = ['Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml'];
        const expectedKey =
            "cargo-index-v2-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml') }}";
        const expectedRestore = 'cargo-index-v2-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-\n';
        const assertGraphIdentity = (producer: UnknownRecord, consumer: UnknownRecord): void => {
            for (const job of [jobAt(producer, 'native-macos'), jobAt(consumer, 'native-macos')]) {
                const options = recordAt(stepNamed(job, 'Cache the cargo registry index'), 'with');
                expect(options.key).toBe(expectedKey);
                expect(options['restore-keys']).toBe(expectedRestore);
            }
        };

        expect(() => assertGraphIdentity(seed, validationWorkflow)).not.toThrow();
        for (const input of graphInputs.slice(1)) {
            for (const side of ['producer', 'consumer'] as const) {
                const producer = asRecord(structuredClone(seed), `${side} producer`);
                const consumer = asRecord(structuredClone(validationWorkflow), `${side} consumer`);
                const job = side === 'producer' ? jobAt(producer, 'native-macos') : jobAt(consumer, 'native-macos');
                const options = recordAt(stepNamed(job, 'Cache the cargo registry index'), 'with');
                options.key = expectedKey.replace(`, '${input}'`, '');
                expect(() => assertGraphIdentity(producer, consumer)).toThrow();
            }
        }
    });

    // The guard storage specs require an account with no uninspectable same-UID
    // process; the hosted runner account has them, so the only hosted unit
    // shard route, Nightly's coverage shards, enters the fresh unprivileged account.
    it('runs the Nightly 8-shard coverage install and shards through a fresh unprivileged identity', () => {
        const unit = jobAt(nightly, 'unit');
        const prepare = stepNamed(unit, 'Prepare isolated unit account');
        const install = stepNamed(unit, 'Install dependencies');
        const shard = stepNamed(unit, 'Run shard');
        const steps = arrayAt(unit, 'steps');
        const tools = stepNamed(unit, 'Prepare unit tool directory');
        expect(tools.id).toBe('unit_tools');
        expect(steps.indexOf(tools)).toBeLessThan(steps.indexOf(stepNamed(unit, 'Set up pnpm')));
        expect(recordAt(stepNamed(unit, 'Set up pnpm'), 'with').dest).toBe('${{ steps.unit_tools.outputs.root }}');
        expect(recordAt(prepare, 'env').SOURDAW_UNIT_TOOL_ROOT).toBe('${{ steps.unit_tools.outputs.root }}');
        expect(prepare.id).toBe('unit_isolation');
        expect(stringAt(prepare, 'run')).toBe('node scripts/runIsolatedUnitShard.ts prepare');
        expect(steps.indexOf(prepare)).toBeLessThan(steps.indexOf(install));
        expect(stringAt(install, 'run')).toBe(
            'node scripts/runIsolatedUnitShard.ts install --context "${{ steps.unit_isolation.outputs.context }}"'
        );
        expect(stringAt(shard, 'run')).toBe(
            'node scripts/runIsolatedUnitShard.ts coverage-shard --context "${{ steps.unit_isolation.outputs.context }}" --shard=${{ matrix.shard }}/8'
        );
        const strategy = recordAt(unit, 'strategy');
        expect(recordAt(strategy, 'matrix').shard).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
        for (const step of [prepare, install, shard]) {
            expect(step.if).toBeUndefined();
            expect(step['continue-on-error']).toBeUndefined();
        }
        expect(recordAt(stepNamed(unit, 'Checkout'), 'with')).toMatchObject({
            'fetch-depth': 0,
            'persist-credentials': false,
        });
        expect(recordAt(shard, 'env').VITEST_MAX_WORKERS).toBe(2);
        // One shard's failure must not cancel the others' evidence.
        expect(recordAt(unit, 'strategy')['fail-fast']).toBe(false);
    });

    // Without the pinned build the real-render specs cold-start the image's full
    // Chrome under shard load, which outran a 120s warm-up (run 42099824047).
    it('installs the pinned Chromium into the Nightly unit account between install and the shard', () => {
        const unit = jobAt(nightly, 'unit');
        const steps = arrayAt(unit, 'steps');
        const browsers = stepNamed(unit, 'Install Chromium');
        expect(stringAt(browsers, 'run')).toBe(
            'node scripts/runIsolatedUnitShard.ts browsers --context "${{ steps.unit_isolation.outputs.context }}"'
        );
        expect(steps.indexOf(browsers)).toBe(steps.indexOf(stepNamed(unit, 'Install dependencies')) + 1);
        expect(steps.indexOf(browsers)).toBe(steps.indexOf(stepNamed(unit, 'Run shard')) - 1);
        expect(browsers['timeout-minutes']).toBe(10);
        expect(browsers.if).toBeUndefined();
        expect(browsers['continue-on-error']).toBeUndefined();
        expect(browsers.env).toBeUndefined();
    });

    it('fetches provenance history in static validation and the nightly coverage-shard unit matrix', () => {
        expect(() => assertUnitProvenanceHistory(validationWorkflow, nightly)).not.toThrow();

        const shallowUnit = asRecord(structuredClone(nightly), 'shallow nightly unit');
        delete recordAt(stepNamed(jobAt(shallowUnit, 'unit'), 'Checkout'), 'with')['fetch-depth'];
        expect(() => assertUnitProvenanceHistory(validationWorkflow, shallowUnit)).toThrow(
            'nightly unit must retain complete history for immutable measurement provenance'
        );

        for (const jobName of ['lint', 'boundaries']) {
            const broadened = asRecord(
                structuredClone(validationWorkflow),
                `${jobName} full-history validationWorkflow`
            );
            stepNamed(jobAt(broadened, jobName), 'Checkout').with = { 'fetch-depth': 0 };
            expect(() => assertUnitProvenanceHistory(broadened, nightly)).toThrow(
                `${jobName} must not fetch complete history`
            );
        }
    });

    // Timeout: 7 spawns x SPAWN_CEILING_MS.
    it('gates the dedicated Browser AI WebGPU and admitted-presentation proofs on a standard macOS runner', async () => {
        expect(() => assertNightlyBrowserAiWebGpuJob(nightly)).not.toThrow();
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, browserAiWebGpuConfig)).not.toThrow();
        // The whole-run limit must still fit the tests' own bounds after the
        // cold warmup has spent all of its allowance.
        expect(
            BROWSER_AI_WEBGPU_GLOBAL_TIMEOUT_MS - COLD_FIRST_PAINT_TIMEOUT_MS - BROWSER_AI_WEBGPU_TESTS_MS
        ).toBeGreaterThanOrEqual(BROWSER_AI_WEBGPU_RUN_OVERHEAD_MS);

        const unboundedNightlyInstall = asRecord(structuredClone(nightly), 'unbounded Browser AI nightly');
        delete stepNamed(jobAt(unboundedNightlyInstall, BROWSER_AI_WEBGPU_JOB), 'Install Chromium')['timeout-minutes'];
        expect(() => assertNightlyBrowserAiWebGpuJob(unboundedNightlyInstall)).toThrow(
            'Browser AI WebGPU job must bound its Chromium install so a stalled download fails fast'
        );

        const indirectPackageScript = asRecord(structuredClone(packageManifest), 'indirect package manifest');
        recordAt(indirectPackageScript, 'scripts')[BROWSER_AI_WEBGPU_SCRIPT_NAME] =
            'playwright test tests/e2e/browserAiWebGpuAdmission.spec.ts';
        expect(() => assertBrowserAiWebGpuProofChain(indirectPackageScript, browserAiWebGpuConfig)).toThrow(
            'Browser AI WebGPU package script must run the dedicated Playwright config'
        );

        const expectedTestMatch = `Browser AI WebGPU config must match exactly these hardware-required specs, in order: ${BROWSER_AI_WEBGPU_TEST_MATCH.join(', ')}`;

        const broadConfig = asRecord(structuredClone(browserAiWebGpuConfig), 'broad Browser AI config');
        broadConfig.testMatch = '*.spec.ts';
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, broadConfig)).toThrow(expectedTestMatch);

        // A hardware-only spec that nobody registers here never runs: the
        // general matrix has no adapter to reach its admitted assertions.
        const unregisteredSpec = asRecord(structuredClone(browserAiWebGpuConfig), 'unregistered Browser AI config');
        unregisteredSpec.testMatch = [...BROWSER_AI_WEBGPU_TEST_MATCH, 'browserAiSomethingElse.spec.ts'];
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, unregisteredSpec)).toThrow(expectedTestMatch);

        const droppedSpec = asRecord(structuredClone(browserAiWebGpuConfig), 'dropped-spec Browser AI config');
        droppedSpec.testMatch = BROWSER_AI_WEBGPU_TEST_MATCH.slice(0, 1);
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, droppedSpec)).toThrow(expectedTestMatch);

        const reorderedSpecs = asRecord(structuredClone(browserAiWebGpuConfig), 'reordered Browser AI config');
        reorderedSpecs.testMatch = [...BROWSER_AI_WEBGPU_TEST_MATCH].reverse();
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, reorderedSpecs)).toThrow(expectedTestMatch);

        const optionalHardware = asRecord(
            structuredClone(browserAiWebGpuConfig),
            'optional-hardware Browser AI config'
        );
        delete recordAt(asRecord(arrayAt(optionalHardware, 'projects')[0], 'Browser AI project'), 'metadata')
            .browserAiWebGpuHardware;
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, optionalHardware)).toThrow(
            'Browser AI WebGPU project must require hardware'
        );

        const sharedServer = asRecord(structuredClone(browserAiWebGpuConfig), 'shared-server Browser AI config');
        recordAt(sharedServer, 'webServer').reuseExistingServer = true;
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, sharedServer)).toThrow(
            'Browser AI WebGPU config must own a non-reused isolated server'
        );

        const sharedOrigin = asRecord(structuredClone(browserAiWebGpuConfig), 'shared-origin Browser AI config');
        recordAt(sharedOrigin, 'use').baseURL = 'http://localhost:5173';
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, sharedOrigin)).toThrow(
            'Browser AI WebGPU config must own a non-reused isolated server'
        );

        const coldFirstPaint = asRecord(structuredClone(browserAiWebGpuConfig), 'cold-first-paint Browser AI config');
        delete coldFirstPaint.globalSetup;
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, coldFirstPaint)).toThrow(
            'Browser AI WebGPU config must warm the cold first paint before its specs observe it'
        );

        const unboundedProof = asRecord(structuredClone(browserAiWebGpuConfig), 'unbounded Browser AI config');
        delete unboundedProof.globalTimeout;
        expect(() => assertBrowserAiWebGpuProofChain(packageManifest, unboundedProof)).toThrow(
            'Browser AI WebGPU config must bound the whole dedicated proof without retries or parallel tests'
        );

        const fallbackRequestAdapter = vi.fn().mockResolvedValue({
            info: { isFallbackAdapter: true },
            requestDevice: vi.fn(),
        });
        vi.stubGlobal('navigator', { gpu: { requestAdapter: fallbackRequestAdapter } });
        await expect(probeBrowserWebGpuHardwareInPage()).resolves.toEqual({
            status: 'unavailable',
            reason: 'fallback-adapter',
        });
        expect(fallbackRequestAdapter).toHaveBeenCalledWith({
            featureLevel: 'core',
            forceFallbackAdapter: false,
        });
        expect(() => requireBrowserWebGpuHardware({ status: 'unavailable', reason: 'fallback-adapter' })).toThrow(
            'This Browser AI proof requires hardware WebGPU (fallback-adapter)'
        );
    }, 70_000);

    it('reports a sole nightly E2E report failure on scheduled runs', () => {
        const report = jobAt(nightly, 'nightly-report');
        expect.soft(arrayAt(report, 'needs')).toContain('e2e-report');
        expect(report.if).toBe("${{ failure() && github.event_name == 'schedule' }}");

        const reporter = stepNamed(report, 'Open or update the nightly failure issue');
        expect(recordAt(reporter, 'env').RESULTS).toBe('${{ toJSON(needs) }}');

        const runReporter = (existingIssue: '' | '37') => {
            const directory = mkdtempSync(join(tmpdir(), 'sourdaw-nightly-report-'));
            try {
                const bin = join(directory, 'bin');
                mkdirSync(bin);
                writeFileSync(
                    join(bin, 'gh'),
                    [
                        '#!/usr/bin/env node',
                        "const fs = require('node:fs');",
                        'const args = process.argv.slice(2);',
                        "const fail = () => { process.stderr.write('unsupported gh invocation\\n'); process.exit(97); };",
                        'const append = () => fs.appendFileSync(process.env.GH_CAPTURE, `${JSON.stringify(args)}\\n`);',
                        "if (JSON.stringify(args) === JSON.stringify(['issue', 'list', '--repo', 'owner/repository', '--state', 'open', '--search', '\"ci(nightly): health gates red on main\" in:title', '--json', 'number', '--jq', '.[0].number // empty'])) {",
                        '  append();',
                        "  if (process.env.GH_LOOKUP_RESULT === '37') process.stdout.write('37\\n');",
                        "  else if (process.env.GH_LOOKUP_RESULT !== '') fail();",
                        '  process.exit(0);',
                        '}',
                        "if (args[0] === 'issue' && args[1] === 'create' && process.env.GH_LOOKUP_RESULT === '') {",
                        "  if (args.length !== 12 || args[2] !== '--repo' || args[3] !== 'owner/repository' || args[4] !== '--title' || args[5] !== 'ci(nightly): health gates red on main' || args[6] !== '--body' || args[8] !== '--label' || args[9] !== 'bug' || args[10] !== '--label' || args[11] !== 'priority:P1') fail();",
                        "  if (!args[7].includes('Failing jobs: e2e-report') || !args[7].includes('https://github.com/owner/repository/actions/runs/1')) fail();",
                        '  append();',
                        "  process.stdout.write('https://github.com/owner/repository/issues/88\\n');",
                        '  process.exit(0);',
                        '}',
                        "if (args[0] === 'api' && args[1] === '--method' && args[2] === 'PATCH' && args[3] === 'repos/owner/repository/issues/88' && args[4] === '-f' && args[5] === 'status=Todo') {",
                        '  append();',
                        '  process.exit(0);',
                        '}',
                        "if (args[0] === 'issue' && args[1] === 'comment' && process.env.GH_LOOKUP_RESULT === '37') {",
                        "  if (args.length !== 7 || args[2] !== '37' || args[3] !== '--repo' || args[4] !== 'owner/repository' || args[5] !== '--body' || !args[6].includes('Failing jobs: e2e-report') || !args[6].includes('https://github.com/owner/repository/actions/runs/1')) fail();",
                        '  append();',
                        '  process.exit(0);',
                        '}',
                        'fail();',
                    ].join('\n'),
                    { mode: 0o755 }
                );
                const result = spawnSync('bash', ['-c', stringAt(reporter, 'run')], {
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        GH_CAPTURE: join(directory, 'gh-calls.txt'),
                        GH_TOKEN: 'unit-test',
                        GITHUB_REPOSITORY: 'owner/repository',
                        GH_LOOKUP_RESULT: existingIssue,
                        PATH: `${bin}:${process.env.PATH ?? ''}`,
                        RESULTS: JSON.stringify({ 'e2e-report': { result: 'failure' } }),
                        RUN_URL: 'https://github.com/owner/repository/actions/runs/1',
                    },
                });
                expect(result.status, result.stderr).toBe(0);
                return readFileSync(join(directory, 'gh-calls.txt'), 'utf8')
                    .trim()
                    .split('\n')
                    .map((line) => JSON.parse(line) as string[]);
            } finally {
                rmSync(directory, { recursive: true, force: true });
            }
        };

        const createCalls = runReporter('');
        expect(createCalls).toHaveLength(3);
        expect(createCalls[0]).toEqual(expect.arrayContaining(['issue', 'list']));
        expect(createCalls[2]).toEqual([
            'api',
            '--method',
            'PATCH',
            'repos/owner/repository/issues/88',
            '-f',
            'status=Todo',
        ]);
        const createCall = createCalls[1];
        if (createCall === undefined) {
            throw new Error('nightly issue create call was not captured');
        }
        expect(createCall.slice(0, 2)).toEqual(['issue', 'create']);
        expect(createCall).not.toContain('status:ready');
        const createdBody = createCall[7];
        expect(createdBody).toContain('Failing jobs: e2e-report');
        expect(createdBody).toContain('https://github.com/owner/repository/actions/runs/1');

        const updateCalls = runReporter('37');
        expect(updateCalls).toHaveLength(2);
        expect(updateCalls[0]).toEqual(expect.arrayContaining(['issue', 'list']));
        const updateCall = updateCalls[1];
        if (updateCall === undefined) {
            throw new Error('nightly issue comment call was not captured');
        }
        expect(updateCall.slice(0, 3)).toEqual(['issue', 'comment', '37']);
        expect(updateCall[6]).toContain('Failing jobs: e2e-report');
        expect(updateCall[6]).toContain('https://github.com/owner/repository/actions/runs/1');
    });

    // Timeout: 20 spawns x SPAWN_CEILING_MS.
    it('requires selected PR checks to succeed, including after cancellation', () => {
        const gateScript = assertGateContract(workflow);
        const requiredResults = (overrides: Record<string, JobResult> = {}) =>
            JSON.stringify({
                scope: { result: overrides.scope ?? 'success' },
                validation: { result: overrides.validation ?? 'success' },
            });
        const gateStatus = (results: string, draft = 'false') => runResultsGuard(gateScript, results, { DRAFT: draft });
        expect(gateStatus(requiredResults())).toBe(0);
        for (const dependency of ['scope', 'validation']) {
            for (const result of ['failure', 'cancelled', 'skipped'] as const) {
                expect(gateStatus(requiredResults({ [dependency]: result })), `${dependency}: ${result}`).not.toBe(0);
            }
        }
        const failedPreflight = JSON.stringify({
            scope: { result: 'failure', outputs: {} },
            validation: { result: 'skipped' },
        });
        expect(runResultsGuard(gateScript, failedPreflight, { DRAFT: 'false' })).not.toBe(0);
        const draft = JSON.stringify({
            scope: { result: 'skipped', outputs: {} },
            validation: { result: 'skipped' },
        });
        expect(gateStatus(draft, 'true')).not.toBe(0);
        const passingDraft = spawnSync('bash', ['-c', gateScript], {
            encoding: 'utf8',
            env: {
                ...process.env,
                RESULTS: requiredResults(),
                DRAFT: 'true',
            },
        });
        expect(passingDraft.status).not.toBe(0);
        expect(passingDraft.stdout).toBe('::error title=Gate refused::pull request is a draft\n');
        expect(
            spawnSync('bash', ['-c', gateScript], {
                encoding: 'utf8',
                env: { ...process.env, RESULTS: draft, DRAFT: 'true' },
            }).stdout
        ).toMatch(/^::error title=Gate refused::pull request is a draft\n/u);
        // The Gate reads no scope outputs, so a planner shape without CodeQL passes.
        expect(
            gateStatus(
                JSON.stringify({
                    scope: { result: 'success', outputs: { profile: 'broad', lint: [] } },
                    validation: { result: 'success' },
                })
            )
        ).toBe(0);
        for (const results of [
            { scope: { result: 'success' } },
            { validation: { result: 'success' } },
            { scope: { result: 'success' }, validation: { result: 'success' }, codeql: { result: 'skipped' } },
            { scope: { result: 'success' }, validation: { result: 'success' }, affected: { result: 'success' } },
            {},
        ]) {
            expect(gateStatus(JSON.stringify(results)), JSON.stringify(results)).not.toBe(0);
        }
        // The cases bite: a Gate that dropped the exact key-set comparison would pass an extra need.
        const extraResult = JSON.stringify({
            scope: { result: 'success' },
            validation: { result: 'success' },
            codeql: { result: 'skipped' },
        });
        const permissiveKeys = gateScript.replace('(keys | sort) == ["scope", "validation"] and', '');
        expect(permissiveKeys).not.toBe(gateScript);
        expect(runResultsGuard(permissiveKeys, extraResult, { DRAFT: 'false' })).toBe(0);
        expect(gateScript).not.toMatch(/codeql/i);
        expect(gateStatus('{}')).not.toBe(0);
        const renamedGate = asRecord(structuredClone(workflow), 'renamed gate workflow');
        jobAt(renamedGate, 'gate').name = 'Health summary';
        expect(() => assertGateContract(renamedGate)).toThrow(
            'the Gate job must retain its stable name and cancellation condition'
        );

        // A job-level continue-on-error concludes the required check success
        // over red needs: GitHub reports the job successful whatever the
        // guard observed.
        const softenedGate = asRecord(structuredClone(workflow), 'softened gate workflow');
        jobAt(softenedGate, 'gate')['continue-on-error'] = true;
        expect(() => assertGateContract(softenedGate)).toThrow('the Gate job must not continue on error');

        // A conditional guard step can skip, and a skipped step fails
        // nothing: the job then succeeds unconditionally.
        const conditionalGateGuard = asRecord(structuredClone(workflow), 'conditional-guard gate workflow');
        stepNamed(jobAt(conditionalGateGuard, 'gate'), 'Require selected checks to succeed').if = 'false';
        expect(() => assertGateContract(conditionalGateGuard)).toThrow(
            "the gate guard step must use its job's cancellation condition"
        );
    }, 320_000);

    // Timeout: 37 spawns x SPAWN_CEILING_MS.
    it('makes the selected tooling unit job mandatory in the validation result', () => {
        const gate = jobAt(validationWorkflow, 'validation-gate');
        const assertCancellation = (candidate: UnknownRecord) => {
            const job = jobAt(candidate, 'validation-gate');
            expect(job.if).toBe(INTERMEDIATE_GATE_CONDITION);
            expect(stepNamed(job, 'Require selected validation jobs to succeed').if).toBe(INTERMEDIATE_GATE_CONDITION);
        };
        assertCancellation(validationWorkflow);
        const cancelledJob = asRecord(structuredClone(validationWorkflow), 'cancelled validation job');
        jobAt(cancelledJob, 'validation-gate').if = GATE_CONDITION;
        expect(() => assertCancellation(cancelledJob)).toThrow();
        const cancelledStep = asRecord(structuredClone(validationWorkflow), 'cancelled validation step');
        stepNamed(jobAt(cancelledStep, 'validation-gate'), 'Require selected validation jobs to succeed').if =
            GATE_CONDITION;
        expect(() => assertCancellation(cancelledStep)).toThrow();
        expect(arrayAt(gate, 'needs')).toEqual(VALIDATION_JOBS.filter((job) => job !== 'validation-gate'));
        expect(gate['continue-on-error']).toBeUndefined();
        const step = stepNamed(gate, 'Require selected validation jobs to succeed');
        expect(recordAt(step, 'env').RESULTS).toBe('${{ toJSON(needs) }}');
        expect(recordAt(step, 'env').MODE).toBeUndefined();
        const script = stringAt(step, 'run');
        const scope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            PROFILE: 'tooling',
            WEB: 'true',
            UNCLASSIFIED: 'true',
        });
        const selected = new Set(selectedPrValidationJobs(scope));
        const results: Record<string, { result: string; outputs?: UnknownRecord }> = Object.fromEntries(
            VALIDATION_JOBS.filter((job) => job !== 'validation-gate').map((job) => [
                job,
                { result: selected.has(job) ? 'success' : 'skipped' },
            ])
        );
        results.decide = { result: 'success', outputs: scope };
        const run = (value: unknown) => runResultsGuard(script, JSON.stringify(value), { PULL_REQUEST: 'true' });
        expect(run(results)).toBe(0);
        for (const outcome of ['failure', 'cancelled', 'skipped'] as const) {
            expect(run({ ...results, 'tooling-unit': { result: outcome } })).not.toBe(0);
        }
        const missing = { ...results };
        delete missing['tooling-unit'];
        expect(run(missing)).not.toBe(0);
        // The removed PR unit checks are unexpected keys, not selected jobs.
        expect(run({ ...results, unit: { result: 'success' } })).not.toBe(0);
        expect(run({ ...results, 'unit-coverage': { result: 'success' } })).not.toBe(0);
        const broadScope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            RUST: 'true',
            SERVER: 'true',
            WEB: 'true',
            GUARD: 'true',
        });
        const broadSelected = new Set(selectedPrValidationJobs(broadScope));
        const full: Record<string, { result: string; outputs?: UnknownRecord }> = Object.fromEntries(
            VALIDATION_JOBS.filter((job) => job !== 'validation-gate').map((job) => [
                job,
                { result: broadSelected.has(job) ? 'success' : 'skipped' },
            ])
        );
        full.decide = { result: 'success', outputs: broadScope };
        expect(run(full)).toBe(0);
        const broadJobs = [
            'build',
            'rust',
            'native-macos',
            'native-windows',
            'native-linux',
            'native-windows-crate',
            GUARD_STORAGE_MACOS_JOB,
        ];
        for (const job of broadJobs) {
            for (const outcome of ['failure', 'cancelled', 'skipped']) {
                expect(run({ ...full, [job]: { result: outcome } })).not.toBe(0);
            }
            const missingJob = { ...full };
            delete missingJob[job];
            expect(run(missingJob)).not.toBe(0);
        }
        // Lint, boundaries and static are selected on every code-bearing head, so the result must refuse a
        // failed, cancelled, skipped or missing run of each, in the tooling fixture and the broad one.
        for (const fixture of [results, full]) {
            for (const job of ['lint', 'boundaries', 'static']) {
                expect(fixture[job]?.result, `${job} must be selected in the fixture`).toBe('success');
                for (const outcome of ['failure', 'cancelled', 'skipped']) {
                    expect(run({ ...fixture, [job]: { result: outcome } }), `${job} ${outcome}`).not.toBe(0);
                }
                const withoutJob = Object.fromEntries(Object.entries(fixture).filter(([name]) => name !== job));
                expect(run(withoutJob), `${job} missing`).not.toBe(0);
            }
        }
        // A head that carries only prose selects neither lint nor boundaries; running them is refused.
        const docsScope = runScopeScript(assertScopeContract(validationWorkflow), 'pull_request', {
            PROFILE: 'docs',
        });
        expect(docsScope.code).toBe('false');
        const docsSelected = new Set(selectedPrValidationJobs(docsScope));
        const docs: Record<string, { result: string; outputs?: UnknownRecord }> = Object.fromEntries(
            VALIDATION_JOBS.filter((job) => job !== 'validation-gate').map((job) => [
                job,
                { result: docsSelected.has(job) ? 'success' : 'skipped' },
            ])
        );
        docs.decide = { result: 'success', outputs: docsScope };
        expect(run(docs)).toBe(0);
        for (const job of ['lint', 'boundaries', GUARD_STORAGE_MACOS_JOB]) {
            expect(run({ ...docs, [job]: { result: 'success' } }), `${job} ran on a docs head`).not.toBe(0);
        }
        const wrongRequiredMode = cloneWorkflows('preliminary required validation');
        recordAt(jobAt(wrongRequiredMode.health, 'validation'), 'with').mode = 'preliminary';
        expect(() => assertJobGraph(wrongRequiredMode)).toThrow(
            'required validation must consume the affected profile'
        );
    }, 370_000);

    it('requires the Nightly unit coverage aggregate from the unit matrix and both web gates', () => {
        const job = jobAt(nightly, 'unit-coverage');
        expect(job.name).toBe('Nightly unit coverage');
        expect(arrayAt(job, 'needs')).toEqual(['decide', 'unit']);
        expect(job.if).toBe("(needs.decide.outputs.web == 'true')");
        expect(job['runs-on']).toBe('ubuntu-latest');
        expect(job['timeout-minutes']).toBe(10);
        expect(jobAt(nightly, 'unit')['timeout-minutes']).toBe(55);
        expect(job.permissions).toBeUndefined();
        expect(job['continue-on-error']).toBeUndefined();
        expect(jobSteps('nightly.yml', 'unit-coverage', job).map((step) => step.name)).toEqual([
            'Checkout',
            'Set up pnpm',
            'Set up Node',
            'Install dependencies',
            'Download unit coverage shards',
            'Enforce Nightly coverage',
            'Upload unit coverage report',
        ]);
        expect(stepNamed(job, 'Checkout').with).toMatchObject({
            ref: '${{ github.sha }}',
            'fetch-depth': 0,
            'persist-credentials': false,
        });
        expect(stepNamed(job, 'Download unit coverage shards').with).toEqual({
            pattern: 'unit-coverage-shard-${{ github.run_attempt }}-*',
            'merge-multiple': true,
            path: '${{ runner.temp }}/unit-coverage-input/',
        });
        const enforce = stepNamed(job, 'Enforce Nightly coverage');
        expect(enforce.id).toBe('enforce');
        expect(enforce.env).toEqual({
            COVERAGE_MODE: 'main',
            COVERAGE_SHARDS: '${{ runner.temp }}/unit-coverage-input/',
            COVERAGE_REPORT: '${{ runner.temp }}/unit-coverage-report/',
        });
        expect(enforce.run).toBe('node scripts/unitCoverageGate.ts');
        expect(stepNamed(job, 'Upload unit coverage report').if).toBe(
            "${{ !cancelled() && steps.enforce.outcome != 'skipped' }}"
        );
        expect(stepNamed(job, 'Upload unit coverage report').with).toEqual({
            name: 'nightly-unit-coverage-${{ github.run_attempt }}',
            path: '${{ runner.temp }}/unit-coverage-report/',
            'if-no-files-found': 'error',
            'retention-days': 7,
        });

        // Every Nightly shard uploads exactly its own coverage packet, after
        // the shard-failure annotation the measured PR job placed before it.
        const unitSteps = jobSteps('nightly.yml', 'unit', jobAt(nightly, 'unit')).map((step) => step.name);
        expect(unitSteps.indexOf('Upload unit coverage shard')).toBe(unitSteps.indexOf('Report shard failure') + 1);
        expect(stepNamed(jobAt(nightly, 'unit'), 'Upload unit coverage shard').with).toEqual({
            name: 'unit-coverage-shard-${{ github.run_attempt }}-${{ matrix.shard }}',
            path: '${{ runner.temp }}/unit-coverage-shard/',
            'if-no-files-found': 'error',
            'retention-days': 7,
        });
        expect(recordAt(jobAt(nightly, 'unit'), 'strategy')['fail-fast']).toBe(false);
        expect(jobAt(nightly, 'unit')['continue-on-error']).toBeUndefined();

        // Both web gates directly require the aggregate after the unit matrix.
        for (const [gate, needs] of [
            ['deploy-web', DEPLOY_WEB_NEEDS],
            ['nightly-report', NIGHTLY_REPORT_NEEDS],
        ] as const) {
            expect(needs.indexOf('unit-coverage')).toBe(needs.indexOf('unit') + 1);
            expect(arrayAt(jobAt(nightly, gate), 'needs')).toEqual([...needs]);
        }

        // Pull requests no longer run application unit shards or coverage.
        expect(recordAt(validationWorkflow, 'jobs').unit).toBeUndefined();
        expect(recordAt(validationWorkflow, 'jobs')['unit-coverage']).toBeUndefined();
        expect(recordAt(validationWorkflow, 'jobs')['tooling-unit']).toBeDefined();
    });

    it('runs a trusted, credentialless scanner over the untrusted target history', () => {
        expect(() => assertCredentiallessScanner(nightly)).not.toThrow();
        const targetControlledScanner = asRecord(structuredClone(nightly), 'target-controlled scanner nightly');
        recordAt(stepNamed(jobAt(targetControlledScanner, 'secrets'), 'Checkout trusted scanner'), 'with').ref =
            SCAN_TARGET_REF;
        expect(() => assertCredentiallessScanner(targetControlledScanner)).toThrow(
            'secret scanner must come from the trusted base and retain no credentials'
        );
        const tokenBearingScanner = asRecord(structuredClone(nightly), 'token-bearing scanner nightly');
        jobAt(tokenBearingScanner, 'secrets').env = { GH_TOKEN: '${{ secrets.GITHUB_TOKEN }}' };
        expect(() => assertCredentiallessScanner(tokenBearingScanner)).toThrow(
            'secret scan job must not reference GitHub tokens or repository secrets'
        );
    });

    it('splits the nightly server gate from the crates the web deploy waits on', () => {
        expect(() => assertNightlyRustServerSplit(nightly)).not.toThrow();

        // The pre-split combined condition is the regression itself: it runs
        // the crate leg on a server-only change and reads the deploy-relevant
        // scope as covering the server. Each split leg answers to one scope.
        const combinedScopes = asRecord(structuredClone(nightly), 'combined-scope nightly rust');
        jobAt(combinedScopes, NIGHTLY_RUST_JOB).if = RUST_CONDITION;
        expect(() => assertNightlyRustServerSplit(combinedScopes)).toThrow(
            'the nightly Rust workspace leg must answer to the Rust scope alone'
        );

        // A server leg gated on nothing runs nowhere and proves nothing.
        const ungatedServerLeg = cloneWorkflows('ungated collaboration server leg');
        delete jobAt(ungatedServerLeg.nightly, COLLAB_SERVER_JOB).if;
        expect(() => assertNightlyRustServerSplit(ungatedServerLeg.nightly)).toThrow(
            'the collaboration server leg must answer to the server scope alone'
        );

        const renamedServerLeg = cloneWorkflows('renamed collaboration server leg');
        jobAt(renamedServerLeg.nightly, COLLAB_SERVER_JOB).name = 'Collaboration relay';
        expect(() => assertNightlyRustServerSplit(renamedServerLeg.nightly)).toThrow(
            'the collaboration server leg must retain its stable name'
        );

        // A gate command that recombines both concerns puts the coupled
        // failure back: the server leg would run the Rust workspace tests,
        // and either concern could fail the other's leg again.
        const recombinedServerGate = cloneWorkflows('recombined collaboration server gate');
        stepNamed(jobAt(recombinedServerGate.nightly, COLLAB_SERVER_JOB), COLLAB_SERVER_GATE_STEP).run =
            'pnpm health:server:full';
        expect(() => assertNightlyRustServerSplit(recombinedServerGate.nightly)).toThrow(
            'the collaboration server leg must run the server gate script'
        );

        const recombinedRustGate = cloneWorkflows('recombined nightly rust gate');
        stepNamed(jobAt(recombinedRustGate.nightly, NIGHTLY_RUST_JOB), NIGHTLY_RUST_GATE_STEP).run =
            'pnpm health:server:full';
        expect(() => assertNightlyRustServerSplit(recombinedRustGate.nightly)).toThrow(
            'the nightly Rust workspace leg must run the split Rust gate script'
        );

        // The freeze #3516 removes: a deploy train that waits on the server
        // leg holds production behind a relay failure the bundle never ships.
        // This is the server-side twin of the native-legs probe below.
        const collabServerReintroducedTrain = asRecord(
            structuredClone(nightly),
            'collab-server-reintroduced deploy train'
        );
        arrayAt(jobAt(collabServerReintroducedTrain, DEPLOY_WEB_JOB), 'needs').push(COLLAB_SERVER_JOB);
        expect(() => assertDailyDeployTrain(collabServerReintroducedTrain)).toThrow(
            'the daily deploy train must depend on exactly the scheduled validation legs'
        );

        // Not freezing the deploy must not mean failing invisibly: the
        // reporter observes every leg a scheduled run performs, server leg
        // included.
        const serverBlindReport = cloneWorkflows('server-blind nightly report');
        const reportNeeds = arrayAt(jobAt(serverBlindReport.nightly, 'nightly-report'), 'needs');
        reportNeeds.splice(reportNeeds.indexOf(COLLAB_SERVER_JOB), 1);
        expect(() => assertJobGraph(serverBlindReport)).toThrow(
            'the nightly reporter must depend on every leg a scheduled run performs'
        );
    });

    // Timeout: 7 spawns x SPAWN_CEILING_MS.
    it('promotes the validated revision daily, only with a credential and only when it changed', () => {
        expect(() => assertGitDeploymentsDisabled(vercelConfig)).not.toThrow();
        expect(() => assertCrossOriginIsolationHeaders(vercelConfig)).not.toThrow();
        const validationGuard = assertDailyDeployTrain(nightly);
        expect(() => assertDeployOutsideSummaries(workflowSet())).not.toThrow();

        const onMain = { TRAIN_REF: 'refs/heads/main' };
        expect(runResultsGuard(validationGuard, needsResults(nightly, DEPLOY_WEB_JOB, 'success'), onMain)).toBe(0);
        const degraded: JobResult[] = ['failure', 'cancelled', 'skipped'];
        for (const result of degraded) {
            expect(
                runResultsGuard(
                    validationGuard,
                    needsResults(nightly, DEPLOY_WEB_JOB, 'success', { e2e: result }),
                    onMain
                )
            ).not.toBe(0);
        }
        // The job condition already refuses a dispatch off main; this is the
        // half that still holds when somebody edits that condition.
        for (const ref of ['refs/heads/agent/2940/daily-train', 'refs/tags/v1.0.0', 'main']) {
            expect(
                runResultsGuard(validationGuard, needsResults(nightly, DEPLOY_WEB_JOB, 'success'), {
                    TRAIN_REF: ref,
                })
            ).not.toBe(0);
        }

        const gitDeployingMain = asRecord(structuredClone(vercelConfig), 'git-deploying Vercel configuration');
        recordAt(recordAt(gitDeployingMain, 'git'), 'deploymentEnabled').main = true;
        expect(() => assertGitDeploymentsDisabled(gitDeployingMain)).toThrow(
            'the Git integration must not deploy main'
        );

        const gitDeployingBranches = asRecord(structuredClone(vercelConfig), 'branch-deploying Vercel configuration');
        recordAt(recordAt(gitDeployingBranches, 'git'), 'deploymentEnabled')['**'] = true;
        expect(() => assertGitDeploymentsDisabled(gitDeployingBranches)).toThrow(
            'the Git integration must not deploy any other branch'
        );

        const unisolated = asRecord(structuredClone(vercelConfig), 'unisolated Vercel configuration');
        asRecord(arrayAt(unisolated, 'headers')[0], 'header rule').headers = [];
        expect(() => assertCrossOriginIsolationHeaders(unisolated)).toThrow(
            'the deployed application must stay cross-origin isolated'
        );

        const pullRequestTrain = asRecord(structuredClone(nightly), 'pull-request deploy train');
        jobAt(pullRequestTrain, DEPLOY_WEB_JOB).if = PULL_REQUEST_PAYLOAD_CONDITION;
        expect(() => assertDailyDeployTrain(pullRequestTrain)).toThrow(
            'the daily deploy train must run only on the schedule and a dispatch of main'
        );

        // A dispatch carries whichever ref was chosen, and every validation leg
        // would report honestly on it, so dropping this clause is what would
        // let an unmerged branch reach production.
        const anyBranchDispatch = asRecord(structuredClone(nightly), 'any-branch dispatch deploy train');
        jobAt(anyBranchDispatch, DEPLOY_WEB_JOB).if =
            "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'";
        expect(() => assertDailyDeployTrain(anyBranchDispatch)).toThrow(
            'the daily deploy train must run only on the schedule and a dispatch of main'
        );

        const unguardedRef = asRecord(structuredClone(nightly), 'unguarded-ref deploy train');
        delete recordAt(stepNamed(jobAt(unguardedRef, DEPLOY_WEB_JOB), DEPLOY_WEB_GUARD_STEP), 'env').TRAIN_REF;
        expect(() => assertDailyDeployTrain(unguardedRef)).toThrow(
            'the daily deploy train must read the ref it is about to deploy'
        );

        const racingTrain = asRecord(structuredClone(nightly), 'racing deploy train');
        delete jobAt(racingTrain, DEPLOY_WEB_JOB).concurrency;
        expect(() => assertDailyDeployTrain(racingTrain)).toThrow(
            'the daily deploy train must serialise itself against every other production deploy'
        );

        const cancellingTrain = asRecord(structuredClone(nightly), 'cancelling deploy train');
        recordAt(jobAt(cancellingTrain, DEPLOY_WEB_JOB), 'concurrency')['cancel-in-progress'] = true;
        expect(() => assertDailyDeployTrain(cancellingTrain)).toThrow(
            'the daily deploy train must queue behind a running deploy rather than cancel it'
        );

        const unauthenticatedDeploy = asRecord(structuredClone(nightly), 'unauthenticated deploy train');
        delete recordAt(stepNamed(jobAt(unauthenticatedDeploy, DEPLOY_WEB_JOB), 'Deploy the prebuilt revision'), 'env')
            .VERCEL_TOKEN;
        expect(() => assertDailyDeployTrain(unauthenticatedDeploy)).toThrow(
            'Deploy the prebuilt revision must authenticate from the environment rather than an echoed argument'
        );

        const envLinkedDeploy = asRecord(structuredClone(nightly), 'env-linked deploy train');
        recordAt(
            stepNamed(jobAt(envLinkedDeploy, DEPLOY_WEB_JOB), 'Deploy the prebuilt revision'),
            'env'
        ).VERCEL_ORG_ID = '${{ secrets.VERCEL_ORG_ID }}';
        expect(() => assertDailyDeployTrain(envLinkedDeploy)).toThrow(
            'Deploy the prebuilt revision must not pass VERCEL_ORG_ID to the CLI'
        );

        const vercelCliBuild = asRecord(structuredClone(nightly), 'vercel-cli build deploy train');
        const vercelCliBuildStep = stepNamed(jobAt(vercelCliBuild, DEPLOY_WEB_JOB), 'Build the validated revision');
        vercelCliBuildStep.run = `${stringAt(vercelCliBuildStep, 'run')}\npnpm dlx "$VERCEL_CLI" build`;
        expect(() => assertDailyDeployTrain(vercelCliBuild)).toThrow(
            'Build the validated revision must not invoke the Vercel CLI'
        );

        const vercelCliPull = asRecord(structuredClone(nightly), 'vercel-cli pull deploy train');
        arrayAt(jobAt(vercelCliPull, DEPLOY_WEB_JOB), 'steps').unshift({
            name: VERCEL_PULL_STEP,
            run: 'pnpm dlx "$VERCEL_CLI" pull --environment=production',
        });
        expect(() => assertDailyDeployTrain(vercelCliPull)).toThrow(
            'the daily deploy train must not pull the production environment through the Vercel CLI'
        );

        const echoOnlyBuild = asRecord(structuredClone(nightly), 'echo-only build deploy train');
        stepNamed(jobAt(echoOnlyBuild, DEPLOY_WEB_JOB), 'Build the validated revision').run =
            'set -euo pipefail\necho "pnpm build"\necho "node scripts/writeVercelPrebuiltOutput.ts"';
        expect(() => assertDailyDeployTrain(echoOnlyBuild)).toThrow(
            'Build the validated revision must execute pnpm build'
        );

        const pullOnLinkStep = asRecord(structuredClone(nightly), 'link-step pull deploy train');
        const linkStep = stepNamed(
            jobAt(pullOnLinkStep, DEPLOY_WEB_JOB),
            'Link the Vercel CLI to the production project'
        );
        linkStep.run = `${stringAt(linkStep, 'run')}\npnpm dlx "$VERCEL_CLI" pull --environment=production`;
        expect(() => assertDailyDeployTrain(pullOnLinkStep)).toThrow(
            'the daily deploy train must not pull the production environment through the Vercel CLI'
        );

        // A hardcoded alias grades a domain this deployment may never have
        // taken; the resolved list is what keeps the check on domains the
        // deployment record says it did.
        const reboundIsolation = asRecord(structuredClone(nightly), 'rebound-isolation deploy train');
        recordAt(stepNamed(jobAt(reboundIsolation, DEPLOY_WEB_JOB), DEPLOY_WEB_ISOLATION_STEP), 'env').ALIASES =
            'app.sourdaw.studio';
        expect(() => assertDailyDeployTrain(reboundIsolation)).toThrow(
            'the daily deploy train must read its headers back off the public aliases it just resolved'
        );

        // Mutation-kill: the generated deployment URL is exactly what run
        // 33850467688 graded, and Vercel Authentication restricts it, so
        // pointing the assertion back at it must fail this spec.
        const restrictedIsolation = asRecord(structuredClone(nightly), 'restricted-isolation deploy train');
        recordAt(stepNamed(jobAt(restrictedIsolation, DEPLOY_WEB_JOB), DEPLOY_WEB_ISOLATION_STEP), 'env').ALIASES =
            DEPLOYMENT_URL_REFERENCE;
        expect(() => assertDailyDeployTrain(restrictedIsolation)).toThrow(
            'the daily deploy train must read its headers back off the public aliases it just resolved'
        );

        const unidentifiedAliases = asRecord(structuredClone(nightly), 'unidentified-aliases deploy train');
        stepNamed(jobAt(unidentifiedAliases, DEPLOY_WEB_JOB), DEPLOY_WEB_ALIAS_STEP).id = 'domains';
        expect(() => assertDailyDeployTrain(unidentifiedAliases)).toThrow(
            'the daily deploy train must publish the deployment aliases under a stable step id'
        );

        const unboundAliases = asRecord(structuredClone(nightly), 'unbound-aliases deploy train');
        recordAt(stepNamed(jobAt(unboundAliases, DEPLOY_WEB_JOB), DEPLOY_WEB_ALIAS_STEP), 'env').DEPLOYMENT_URL =
            'https://sourdaw.vercel.app';
        expect(() => assertDailyDeployTrain(unboundAliases)).toThrow(
            'the alias step must read the aliases off the deployment this run just created'
        );

        const unauthenticatedAliases = asRecord(structuredClone(nightly), 'unauthenticated-aliases deploy train');
        delete recordAt(stepNamed(jobAt(unauthenticatedAliases, DEPLOY_WEB_JOB), DEPLOY_WEB_ALIAS_STEP), 'env')
            .VERCEL_ORG_ID;
        expect(() => assertDailyDeployTrain(unauthenticatedAliases)).toThrow(
            'the alias step must authenticate its Vercel query from the environment'
        );

        // Mutation-kill: an alias step that writes its own output inline,
        // bypassing the validation the script performs on every hostname it
        // publishes, must fail this spec rather than only at runtime.
        const inlinedAliases = asRecord(structuredClone(nightly), 'inlined-aliases deploy train');
        stepNamed(jobAt(inlinedAliases, DEPLOY_WEB_JOB), DEPLOY_WEB_ALIAS_STEP).run =
            'printf \'aliases=app.sourdaw.studio\\n\' >> "$GITHUB_OUTPUT"';
        expect(() => assertDailyDeployTrain(inlinedAliases)).toThrow(
            'the daily deploy train must resolve its aliases through scripts/resolveVercelDeploymentAliases.ts'
        );

        const unvalidatedTrain = asRecord(structuredClone(nightly), 'unvalidated deploy train');
        const trainNeeds = arrayAt(jobAt(unvalidatedTrain, DEPLOY_WEB_JOB), 'needs');
        trainNeeds.splice(trainNeeds.indexOf('codeql'), 1);
        expect(() => assertDailyDeployTrain(unvalidatedTrain)).toThrow('the daily deploy train must depend on codeql');

        const widenedTrain = asRecord(structuredClone(nightly), 'widened deploy train');
        arrayAt(jobAt(widenedTrain, DEPLOY_WEB_JOB), 'needs').push('collab-server');
        expect(() => assertDailyDeployTrain(widenedTrain)).toThrow(
            'the daily deploy train must depend on exactly the scheduled validation legs'
        );

        // The desktop shell ships nothing this deployment carries; adding its
        // native leg back must not freeze the web again behind a red native
        // build. (The Rust workspace leg belongs in `needs` — it is the only
        // test of the committed `public/wasm/*` packages this bundle ships —
        // so it stays in DEPLOY_WEB_NEEDS rather than being the mutation here.)
        const nativeWindowsReintroducedTrain = asRecord(
            structuredClone(nightly),
            'native-windows-reintroduced deploy train'
        );
        arrayAt(jobAt(nativeWindowsReintroducedTrain, DEPLOY_WEB_JOB), 'needs').push('native-windows');
        expect(() => assertDailyDeployTrain(nativeWindowsReintroducedTrain)).toThrow(
            'the daily deploy train must depend on exactly the scheduled validation legs'
        );

        const unscopedTrain = asRecord(structuredClone(nightly), 'unscoped deploy train');
        delete jobAt(unscopedTrain, DEPLOY_WEB_JOB).environment;
        expect(() => assertDailyDeployTrain(unscopedTrain)).toThrow(
            'the daily deploy train must draw its credential from the Production environment'
        );

        // The environment URL is what tells a real deployment apart from a
        // no-op on the GitHub deployments record; a fixed URL would report a
        // deployment even on a run that skipped every deploying step.
        const fixedUrlTrain = asRecord(structuredClone(nightly), 'fixed-url deploy train');
        recordAt(jobAt(fixedUrlTrain, DEPLOY_WEB_JOB), 'environment').url = 'https://sourdaw.vercel.app';
        expect(() => assertDailyDeployTrain(fixedUrlTrain)).toThrow(
            'the daily deploy train must draw its credential from the Production environment'
        );

        const ungatedTrain = asRecord(structuredClone(nightly), 'ungated deploy train');
        delete recordAt(jobAt(ungatedTrain, DEPLOY_WEB_JOB), 'env').DEPLOY_CREDENTIAL_PRESENT;
        expect(() => assertDailyDeployTrain(ungatedTrain)).toThrow(
            'the daily deploy train must resolve credential presence without exposing the token'
        );

        const credentiallessDeploy = asRecord(structuredClone(nightly), 'credentialless deploy train');
        stepNamed(jobAt(credentiallessDeploy, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP).if =
            "github.event_name == 'schedule'";
        expect(() => assertDailyDeployTrain(credentiallessDeploy)).toThrow(
            `${DEPLOY_WEB_RESOLVE_STEP} must not run without the deployment credential`
        );

        // Mutation-kill: dropping the token the ancestry comparison
        // authenticates with must fail this spec, not just leave the resolve
        // script unable to reach GitHub at runtime.
        const tokenlessResolver = asRecord(structuredClone(nightly), 'tokenless resolver deploy train');
        delete recordAt(stepNamed(jobAt(tokenlessResolver, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP), 'env')
            .GITHUB_TOKEN;
        expect(() => assertDailyDeployTrain(tokenlessResolver)).toThrow(
            'the production-revision step must authenticate its ancestry comparison with a GitHub token'
        );

        // Mutation-kill: a link step missing its org id must fail this spec,
        // not link the deploy to whatever project the token's default
        // resolves to at runtime.
        const orglessLink = asRecord(structuredClone(nightly), 'org-less link step deploy train');
        delete recordAt(stepNamed(jobAt(orglessLink, DEPLOY_WEB_JOB), VERCEL_LINK_STEP), 'env').VERCEL_ORG_ID;
        expect(() => assertDailyDeployTrain(orglessLink)).toThrow(
            `${VERCEL_LINK_STEP} must read VERCEL_ORG_ID from the environment`
        );

        const unidentifiedResolver = asRecord(structuredClone(nightly), 'unidentified resolver deploy train');
        stepNamed(jobAt(unidentifiedResolver, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP).id = 'resolve';
        expect(() => assertDailyDeployTrain(unidentifiedResolver)).toThrow(
            'the daily deploy train must publish its production-revision decision under a stable step id'
        );

        const uncandidatedResolver = asRecord(structuredClone(nightly), 'uncandidated resolver deploy train');
        delete recordAt(stepNamed(jobAt(uncandidatedResolver, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP), 'env')
            .CANDIDATE_REVISION;
        expect(() => assertDailyDeployTrain(uncandidatedResolver)).toThrow(
            'the production-revision step must read the revision this run is about to deploy'
        );

        const misauthenticatedResolver = asRecord(structuredClone(nightly), 'misauthenticated resolver deploy train');
        recordAt(
            stepNamed(jobAt(misauthenticatedResolver, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP),
            'env'
        ).VERCEL_ORG_ID = 'org_fixture';
        expect(() => assertDailyDeployTrain(misauthenticatedResolver)).toThrow(
            'the production-revision step must authenticate its Vercel query from the environment'
        );

        // Mutation-kill: a resolve step that writes its own outputs inline,
        // bypassing the ancestry decision the script makes, must fail this
        // spec rather than only being caught by reading the script's source.
        const inlinedResolver = asRecord(structuredClone(nightly), 'inlined resolver deploy train');
        stepNamed(jobAt(inlinedResolver, DEPLOY_WEB_JOB), DEPLOY_WEB_RESOLVE_STEP).run =
            'printf \'deploy=true\\nreason=deploy\\n\' >> "$GITHUB_OUTPUT"';
        expect(() => assertDailyDeployTrain(inlinedResolver)).toThrow(
            'the daily deploy train must decide through scripts/resolveVercelProductionDeployment.ts'
        );

        const unconditionalSkipReport = asRecord(structuredClone(nightly), 'unconditional skip-report deploy train');
        stepNamed(jobAt(unconditionalSkipReport, DEPLOY_WEB_JOB), DEPLOY_WEB_SKIP_REPORT_STEP).if =
            DEPLOY_CREDENTIAL_CONDITION;
        expect(() => assertDailyDeployTrain(unconditionalSkipReport)).toThrow(
            'the daily deploy train must report why nothing was deployed only when credentialed but not deploying'
        );

        const unreasonedSkipReport = asRecord(structuredClone(nightly), 'unreasoned skip-report deploy train');
        delete recordAt(stepNamed(jobAt(unreasonedSkipReport, DEPLOY_WEB_JOB), DEPLOY_WEB_SKIP_REPORT_STEP), 'env')
            .REASON;
        expect(() => assertDailyDeployTrain(unreasonedSkipReport)).toThrow(
            'the skip report must read the decision reason the production-revision step published'
        );

        const halfArmedReport = asRecord(structuredClone(nightly), 'half-armed deploy train');
        const reportStep = stepNamed(jobAt(halfArmedReport, DEPLOY_WEB_JOB), DEPLOY_WEB_CREDENTIAL_REPORT_STEP);
        reportStep.run = stringAt(reportStep, 'run').replace('deployment branch policy limited to `main`', 'nothing');
        expect(() => assertDailyDeployTrain(halfArmedReport)).toThrow(
            'the gated-off report must name every arming precondition, including deployment branch policy limited to `main`'
        );

        const floatingCli = asRecord(structuredClone(nightly), 'floating-CLI deploy train');
        recordAt(jobAt(floatingCli, DEPLOY_WEB_JOB), 'env').VERCEL_CLI = 'vercel@latest';
        expect(() => assertDailyDeployTrain(floatingCli)).toThrow(
            'the daily deploy train must pin an exact Vercel CLI version'
        );

        const movingTarget = asRecord(structuredClone(nightly), 'moving-target deploy train');
        recordAt(stepNamed(jobAt(movingTarget, DEPLOY_WEB_JOB), 'Checkout the validated revision'), 'with').ref =
            '${{ github.ref }}';
        expect(() => assertDailyDeployTrain(movingTarget)).toThrow(
            'the daily deploy train must build the revision its validation legs reported on'
        );

        const duplicatingTrain = asRecord(structuredClone(nightly), 'duplicating deploy train');
        stepNamed(jobAt(duplicatingTrain, DEPLOY_WEB_JOB), 'Deploy the prebuilt revision').if =
            DEPLOY_CREDENTIAL_CONDITION;
        expect(() => assertDailyDeployTrain(duplicatingTrain)).toThrow(
            'Deploy the prebuilt revision must not run for a revision production already serves'
        );

        const anonymousDeploy = asRecord(structuredClone(nightly), 'anonymous deploy train');
        const deployStep = stepNamed(jobAt(anonymousDeploy, DEPLOY_WEB_JOB), 'Deploy the prebuilt revision');
        deployStep.run = stringAt(deployStep, 'run').replace('--meta githubCommitSha="$GITHUB_SHA"', '');
        expect(() => assertDailyDeployTrain(anonymousDeploy)).toThrow(
            'the daily deploy train must record the deployed revision on the deployment'
        );

        // An inline curl is what this step used to be, and what nothing
        // executes: the grading has to stay in the script the shell witness
        // drives against a fake curl.
        const unassertedIsolation = asRecord(structuredClone(nightly), 'unasserted-isolation deploy train');
        stepNamed(jobAt(unassertedIsolation, DEPLOY_WEB_JOB), DEPLOY_WEB_ISOLATION_STEP).run =
            'curl --fail --silent --head "https://$ALIASES/"';
        expect(() => assertDailyDeployTrain(unassertedIsolation)).toThrow(
            `the daily deploy train must grade isolation through ${DEPLOY_WEB_ISOLATION_SCRIPT}`
        );

        const taggingTrain = asRecord(structuredClone(nightly), 'tagging deploy train');
        arrayAt(jobAt(taggingTrain, DEPLOY_WEB_JOB), 'steps').push({
            name: 'Tag the deployed revision',
            run: 'git tag "web-$GITHUB_SHA"',
        });
        expect(() => assertDailyDeployTrain(taggingTrain)).toThrow(
            'a daily web deployment must not carry a release side effect: git tag'
        );

        const gatingTrain = cloneWorkflows('gating deploy train');
        arrayAt(jobAt(gatingTrain.health, 'gate'), 'needs').push(DEPLOY_WEB_JOB);
        expect(() => assertDeployOutsideSummaries(gatingTrain)).toThrow(
            'the daily deploy train must stay outside the required Gate'
        );
    }, 70_000);
    describe('bounded child process trees', () => {
        const isAlive = (pid: number): boolean => {
            try {
                process.kill(pid, 0);
                return true;
            } catch {
                return false;
            }
        };
        const withPidFile = async (run: (pidFile: string) => Promise<void> | void): Promise<void> => {
            const directory = mkdtempSync(join(tmpdir(), 'sourdaw-bounded-tree-'));
            const pidFile = join(directory, 'grandchild.pid');
            try {
                await run(pidFile);
            } finally {
                const leftover = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
                if (leftover > 0 && isAlive(leftover)) {
                    process.kill(leftover, 'SIGKILL');
                }
                rmSync(directory, { recursive: true, force: true });
            }
        };

        it('fails within its bound, names the command and kills a grandchild that holds the output', async () => {
            await withPidFile(async (pidFile) => {
                const bound = 1500;
                const script = `sleep 600 & echo $! > "${pidFile}"; sleep 600`;
                const started = Date.now();
                expect(() => spawnBoundedSync('bash', ['-c', script], { encoding: 'utf8' }, bound)).toThrow(
                    `\`bash -c ${script}\` did not complete within ${String(bound)} ms`
                );
                expect(Date.now() - started).toBeLessThan(bound + 2500);
                const grandchild = Number(readFileSync(pidFile, 'utf8'));
                await vi.waitFor(() => expect(isAlive(grandchild)).toBe(false), { timeout: 3000 });
            });
        });

        it('kills a background process that outlives a child which exited normally', async () => {
            await withPidFile(async (pidFile) => {
                const script = `sleep 600 & echo $! > "${pidFile}"; echo done`;
                const result = spawnBoundedSync('bash', ['-c', script], { encoding: 'utf8' }, 5000);
                expect(result.status).toBe(0);
                expect(result.stdout).toBe('done\n');
                const grandchild = Number(readFileSync(pidFile, 'utf8'));
                await vi.waitFor(() => expect(isAlive(grandchild)).toBe(false), { timeout: 3000 });
            });
        });

        // Timeout: 3 spawns x SPAWN_CEILING_MS (the holder, the wait on ps, and killGroup's own ps).
        it('accepts a group whose only member has ended and is not yet reaped', async () => {
            await withPidFile(async (pidFile) => {
                // Job control gives the job its own group. It must end after bash has
                // become `sleep`, which never reaps it: bash would reap one that ended sooner.
                // Its pid stays out of `pidFile`, whose leftover is signalled on cleanup.
                const endedFile = `${pidFile}.ended`;
                const holder = spawn('bash', ['-c', 'set -m; sleep 1 & echo $! > "$ENDED_FILE"; exec sleep 30'], {
                    detached: true,
                    stdio: 'ignore',
                    env: { ...process.env, ENDED_FILE: endedFile },
                });
                try {
                    let ended = 0;
                    await vi.waitFor(
                        () => {
                            ended = Number(readFileSync(endedFile, 'utf8'));
                            expect(ended).toBeGreaterThan(1);
                            const row = spawnSync('ps', ['-o', 'pgid=,stat=', '-p', String(ended)], {
                                encoding: 'utf8',
                            });
                            expect(row.stdout.trim()).toMatch(new RegExp(`^${String(ended)}\\s+Z`));
                        },
                        { timeout: SPAWN_CEILING_MS }
                    );
                    expect(() => killGroup(ended)).not.toThrow();
                } finally {
                    holder.kill('SIGKILL');
                }
            });
        }, 30_000);

        it('counts only a member of that exact group which has not ended as live', () => {
            expect(hasLiveMember('  12 Z\n  12 Z+\n', 12)).toBe(false);
            for (const state of ['S', 'R', 'Ss+']) {
                expect(hasLiveMember(`  12 Z\n  12 ${state}\n`, 12), state).toBe(true);
            }
            expect(hasLiveMember('  12 Z\n  13 S\n', 12)).toBe(false);
            expect(hasLiveMember(' 123 S\n', 12)).toBe(false);
            expect(hasLiveMember('  12 S\n', 123)).toBe(false);
        });

        // Fakes only: no case below signals a real group.
        const refusedKill = (code: string, status: number | null = 0, stdout = '') => {
            const refusal = Object.assign(new Error(`kill ${code}`), { code });
            const listGroups = vi.fn(() => ({ status, stdout }));
            const signal = () => {
                throw refusal;
            };
            let thrown: unknown;
            try {
                killGroup(12, { signal, listGroups });
            } catch (error) {
                thrown = error;
            }
            return { refusal, thrown, listings: listGroups.mock.calls.length };
        };

        it('throws the refusal when the group has a live member', () => {
            const { refusal, thrown } = refusedKill('EPERM', 0, '  12 Z\n  12 S\n');
            expect(thrown).toBe(refusal);
        });

        it('throws the refusal when ps fails or runs out of time', () => {
            for (const status of [1, null]) {
                const { refusal, thrown } = refusedKill('EPERM', status, '  12 Z\n');
                expect(thrown, String(status)).toBe(refusal);
            }
        });

        it('throws the refusal when ps lists nothing', () => {
            const { refusal, thrown } = refusedKill('EPERM', 0, '');
            expect(thrown).toBe(refusal);
        });

        it('accepts the refusal when no listed member of the group is live', () => {
            for (const rows of ['  12 Z\n  13 S\n', '  13 S\n']) {
                expect(refusedKill('EPERM', 0, rows).thrown, rows).toBeUndefined();
            }
        });

        it('accepts a group that is already gone without listing', () => {
            expect(refusedKill('ESRCH')).toMatchObject({ thrown: undefined, listings: 0 });
        });

        it('throws any other refusal without listing', () => {
            const { refusal, thrown, listings } = refusedKill('EINVAL', 0, '  12 Z\n');
            expect(thrown).toBe(refusal);
            expect(listings).toBe(0);
        });
    });
});
