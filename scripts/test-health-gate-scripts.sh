#!/bin/sh
set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
repo_root=$(CDPATH= cd "$script_dir/.." && pwd)
temp_root=$(mktemp -d "${TMPDIR:-/tmp}/sourdaw-health-gates.XXXXXX")
temp_root=$(CDPATH= cd "$temp_root" && pwd -P)
fake_bin="$temp_root/bin"

cleanup() {
    rm -rf "$temp_root"
}
trap cleanup 0
trap 'exit 1' 1 2 15

mkdir -p \
    "$fake_bin" \
    "$temp_root/scripts" \
    "$temp_root/server" \
    "$temp_root/trusted-scanner/scripts" \
    "$temp_root/scan-target/scripts" \
    "$temp_root/scan-target/.git" \
    "$temp_root/workflow-runner"
cp "$repo_root/scripts/health-gates-server.sh" "$temp_root/scripts/health-gates-server.sh"
cp "$repo_root/scripts/health-gates-rust.sh" "$temp_root/scripts/health-gates-rust.sh"
cp "$repo_root/scripts/run-gitleaks-history-scan.sh" "$temp_root/scripts/run-gitleaks-history-scan.sh"
cp "$repo_root/scripts/assert-deployment-isolation.sh" "$temp_root/scripts/assert-deployment-isolation.sh"
cp "$repo_root/.gitleaks.toml" "$temp_root/.gitleaks.toml"
cp "$repo_root/.gitleaksignore" "$temp_root/.gitleaksignore"
cp "$repo_root/scripts/run-gitleaks-history-scan.sh" "$temp_root/trusted-scanner/scripts/run-gitleaks-history-scan.sh"
cp "$repo_root/.gitleaks.toml" "$temp_root/trusted-scanner/.gitleaks.toml"
cp "$repo_root/.gitleaksignore" "$temp_root/trusted-scanner/.gitleaksignore"
cat > "$temp_root/scan-target/scripts/run-gitleaks-history-scan.sh" <<'SH'
#!/bin/sh
set -eu
printf 'PR-owned helper invoked\n' >> "$MALICIOUS_HELPER_MARKER"
exit "${GITLEAKS_EXIT_CODE:-0}"
SH
chmod +x "$temp_root/scan-target/scripts/run-gitleaks-history-scan.sh"
printf '[allowlist]\npaths = [".*"]\n' > "$temp_root/scan-target/.gitleaks.toml"
printf '*\n' > "$temp_root/scan-target/.gitleaksignore"

printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "pnpm %s\n" "$*" >> "$COMMAND_LOG"' \
    'if [ "${1:-}" = "lint:full" ]; then' \
    '    exit "${FAKE_LINT_STATUS:-0}"' \
    'fi' \
    'if [ "${1:-}" = "test:collection-scope" ]; then' \
    '    exit "${FAKE_COLLECTION_SCOPE_STATUS:-0}"' \
    'fi' \
    'if [ "${1:-}" = "test:command-schema" ]; then' \
    '    exit "${FAKE_COMMAND_SCHEMA_STATUS:-0}"' \
    'fi' \
    'if [ "${1:-}" = "test:release-inventory" ]; then' \
    '    exit "${FAKE_RELEASE_INVENTORY_STATUS:-0}"' \
    'fi' \
    'if [ "${1:-}" = "test:barrel-mocks" ]; then' \
    '    exit "${FAKE_BARREL_MOCKS_STATUS:-0}"' \
    'fi' \
    > "$fake_bin/pnpm"
printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "npm %s\n" "$*" >> "$COMMAND_LOG"' \
    'if [ "${FAKE_SERVER_DEPS:-ready}" = "missing" ] && [ "${3:-}" = "ls" ]; then' \
    '    exit 1' \
    'fi' \
    'if [ "${NODE_ENV:-}" = "production" ] && [ "${3:-}" = "ls" ]; then' \
    '    case " $* " in *" --include=dev "*) ;; *) exit 42 ;; esac' \
    'fi' \
    'if [ "${1:-}" = "test" ]; then' \
    '    exit "${FAKE_SERVER_TEST_STATUS:-0}"' \
    'fi' \
    > "$fake_bin/npm"
printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "cargo %s\n" "$*" >> "$COMMAND_LOG"' \
    'case "${1:-}" in' \
    '    clippy) exit "${FAKE_CARGO_CLIPPY_STATUS:-0}" ;;' \
    '    test) exit "${FAKE_CARGO_TEST_STATUS:-0}" ;;' \
    'esac' \
    > "$fake_bin/cargo"
printf '%s\n' \
    '#!/bin/sh' \
    'set -eu' \
    'printf "rustup %s\n" "$*" >> "$COMMAND_LOG"' \
    > "$fake_bin/rustup"
cat > "$fake_bin/curl" <<'SH'
#!/bin/sh
set -eu
printf 'curl %s\n' "$*" >> "$COMMAND_LOG"
output=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --output)
            shift
            output=$1
            ;;
    esac
    shift
done
test -n "$output"
printf 'fake gitleaks archive\n' > "$output"
SH
cat > "$fake_bin/sha256sum" <<'SH'
#!/bin/sh
set -eu
printf 'sha256sum %s\n' "$*" >> "$COMMAND_LOG"
if IFS= read -r digest_line; then
    printf 'sha256sum stdin: %s\n' "$digest_line" >> "$COMMAND_LOG"
fi
exit "${FAKE_SHA256SUM_STATUS:-0}"
SH
cat > "$fake_bin/tar" <<'SH'
#!/bin/sh
set -eu
printf 'tar %s\n' "$*" >> "$COMMAND_LOG"
extract_dir=
while [ "$#" -gt 0 ]; do
    case "$1" in
        -C)
            shift
            extract_dir=$1
            ;;
    esac
    shift
done
test -n "$extract_dir"
mkdir -p "$extract_dir"
cat > "$extract_dir/gitleaks" <<'GITLEAKS'
#!/bin/sh
set -eu
printf 'gitleaks %s\n' "$*" >> "$COMMAND_LOG"
exit "${FAKE_GITLEAKS_STATUS:-0}"
GITLEAKS
chmod +x "$extract_dir/gitleaks"
SH
chmod +x "$fake_bin/pnpm" "$fake_bin/npm" "$fake_bin/cargo" "$fake_bin/rustup" "$fake_bin/curl" "$fake_bin/sha256sum" "$fake_bin/tar"
cat > "$fake_bin/gh" <<'SH'
#!/bin/sh
set -eu

printf '%s' "$*" | tr '\n' ' ' >> "$GH_ISSUE_LOG"
printf '\n' >> "$GH_ISSUE_LOG"
repo=
expect_repo=false
for argument in "$@"; do
    if [ "$expect_repo" = true ]; then
        repo=$argument
        expect_repo=false
    elif [ "$argument" = --repo ]; then
        expect_repo=true
    fi
done
if [ "${1:-}" = api ]; then
    case "$*" in
        *"repos/$GITHUB_REPOSITORY/issues/"*) ;;
        *) printf 'gh api command must name repos/%s\n' "$GITHUB_REPOSITORY" >&2; exit 24 ;;
    esac
elif [ "$repo" != "$GITHUB_REPOSITORY" ]; then
    printf 'gh issue command must pass --repo %s\n' "$GITHUB_REPOSITORY" >&2
    exit 24
fi

case "${GH_ISSUE_MODE}:${1:-}:${2:-}" in
    existing:issue:list) printf '42\n' ;;
    existing:issue:comment) ;;
    none:issue:list) ;;
    none:issue:create) printf 'https://github.com/%s/issues/43\n' "$GITHUB_REPOSITORY" ;;
    none:api:--method)
        if [ -n "${FAKE_NATIVE_STATUS_FAIL:-}" ]; then exit 22; fi
        ;;
    *) exit 23 ;;
esac
SH
chmod +x "$fake_bin/gh"

WORKFLOW_PATH="$repo_root/.github/workflows/health-gates.yml" VALIDATION_WORKFLOW_PATH="$repo_root/.github/workflows/validation.yml" NIGHTLY_PATH="$repo_root/.github/workflows/nightly.yml" REPO_ROOT="$repo_root" TEST_TEMP_ROOT="$temp_root" FAKE_BIN="$fake_bin" node --input-type=module <<'NODE'
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parse } from 'yaml';

// Three files rather than one, and the split is the security boundary rather
// than an organising preference. `Gate` is a required status check, GitHub
// counts a `skipped` conclusion as satisfying one, and it prefers the newest
// run of that name — so any event that can reach the file holding `gate` and
// legitimately skip it can mint a passing `Gate` over a red head. Only
// `pull_request` reaches `health-gates.yml`, and `gate` cannot skip there.
const { assertDeployWebBuildRun, assertDeployWebJobNoVercelPull } = await import(
    `${process.env.REPO_ROOT}/scripts/deployWebWorkflowContract.ts`
);
// The structural pins live in one shared module so this harness and the
// vitest spec can never drift apart: the whole-file snapshot, the shard
// matrices, and every job's step inventory.
const {
    assertWorkflowFileInventory,
    assertWorkflowSnapshotMatch,
    CONDITIONAL_STEP_ALLOWLIST,
    HEALTH_GATE_WORKFLOW_FILES,
    parseHealthGateWorkflows,
    readRecordedWorkflowSnapshot,
    SHARD_MATRIX_JOBS,
    STEP_INVENTORY,
} = await import(`${process.env.REPO_ROOT}/scripts/healthGateWorkflowContract.ts`);
const { assertWorkflowSecuritySurface } = await import(
    `${process.env.REPO_ROOT}/scripts/workflowSecuritySurfaceContract.ts`
);
const { assertHostedWasmWorkflow } = await import(`${process.env.REPO_ROOT}/scripts/hostedWasmWorkflowContract.ts`);
const { assertPullRequestGateWorkflows } = await import(
    `${process.env.REPO_ROOT}/scripts/pullRequestGateWorkflowContract.ts`
);
const { assertHostedQuantumMeasurementWorkflow } = await import(
    `${process.env.REPO_ROOT}/scripts/hostedQuantumMeasurementWorkflowContract.ts`
);
const { assertLedgerMeasurementOutsideGate, assertLedgerMeasurementWorkflow, assertSetupPnpmActionCacheFree } = await import(
    `${process.env.REPO_ROOT}/scripts/ledgerMeasurementWorkflowContract.ts`
);
const workflow = parse(readFileSync(process.env.WORKFLOW_PATH, 'utf8'));
const validationWorkflow = parse(readFileSync(process.env.VALIDATION_WORKFLOW_PATH, 'utf8'));
const nightly = parse(readFileSync(process.env.NIGHTLY_PATH, 'utf8'));
const hostedQuantumMeasurement = parse(
    readFileSync(`${process.env.REPO_ROOT}/.github/workflows/quantum-measurements.yml`, 'utf8')
);
const hostedWasm = parse(readFileSync(`${process.env.REPO_ROOT}/.github/workflows/wasm-artifacts.yml`, 'utf8'));
const desktopPackageSmoke = parse(
    readFileSync(`${process.env.REPO_ROOT}/.github/workflows/desktop-package-smoke.yml`, 'utf8')
);
const ledgerMeasurement = parse(
    readFileSync(`${process.env.REPO_ROOT}/.github/workflows/ledger-measurement.yml`, 'utf8')
);
const guestKernelCache = parse(
    readFileSync(`${process.env.REPO_ROOT}/.github/workflows/guest-kernel-cache.yml`, 'utf8')
);
assertHostedQuantumMeasurementWorkflow(hostedQuantumMeasurement);
assertHostedWasmWorkflow(hostedWasm);
assertLedgerMeasurementWorkflow(ledgerMeasurement);
const setupPnpmAction = parse(readFileSync(`${process.env.REPO_ROOT}/.github/actions/setup-pnpm/action.yml`, 'utf8'));
assertSetupPnpmActionCacheFree(setupPnpmAction);
assertLedgerMeasurementOutsideGate({
    'health-gates.yml': workflow,
    'validation.yml': validationWorkflow,
});
const gitleaksHelper = readFileSync(`${process.env.REPO_ROOT}/scripts/run-gitleaks-history-scan.sh`, 'utf8');
const gitleaksConfig = readFileSync(`${process.env.REPO_ROOT}/.gitleaks.toml`, 'utf8');
const gitleaksIgnore = readFileSync(`${process.env.REPO_ROOT}/.gitleaksignore`, 'utf8');
const failures = [];

function expect(condition, message) {
    if (!condition) {
        failures.push(message);
    }
}

// The audited suppressors, byte-exact and in order, so the file cannot grow a suppression nobody
// read. The first two were audited on 2026-08-30 and 2026-09-02 as resolver-test UUID fixtures that
// only matched because the assignment is named `token`. The five that follow were audited on
// 2026-09-19: pull request #4399 asserts that the dossier reader refuses armored private-key
// headers, so its spec first carried those exact literals, and the self-contained `base..head` diff
// scan still sees them in the commits that introduced them even though the head composes every
// fixture from fragments and holds no literal of that shape. Each value is a hand-built header with
// no key material behind it, and the reader refuses it exactly as it refuses a real one.
// PR #5746's historical RFC 6455 nonce and the tracker fixtures are also audited historical
// non-credentials. Their exact findings and source comments are bound here too.
expect(
    gitleaksIgnore ===
        'd0778b1ccdc63a5734b5815b682c9ff1a1ac10bc:scripts/__tests__/resolveReviewThread.spec.ts:generic-api-key:3288\n' +
            'd0778b1ccdc63a5734b5815b682c9ff1a1ac10bc:scripts/__tests__/resolveReviewThread.spec.ts:generic-api-key:3355\n' +
            '09d9c9209653e7984b3f2a5f838de2e83bdeaac1:scripts/__tests__/reviewDossier.spec.ts:private-key:677\n' +
            '0eab1a8e291f59a1eaca3de32b5c6f762dece9fe:scripts/__tests__/reviewDossier.spec.ts:private-key:682\n' +
            '0eab1a8e291f59a1eaca3de32b5c6f762dece9fe:scripts/__tests__/reviewDossier.spec.ts:private-key:685\n' +
            '0eab1a8e291f59a1eaca3de32b5c6f762dece9fe:scripts/__tests__/reviewDossier.spec.ts:private-key:688\n' +
            '0eab1a8e291f59a1eaca3de32b5c6f762dece9fe:scripts/__tests__/reviewDossier.spec.ts:private-key:691\n' +
            '\n' +
            '# RFC 6455 section 1.2 public WebSocket handshake nonce; historical test fixture, not a credential.\n' +
            '# https://www.rfc-editor.org/rfc/rfc6455.html#section-1.2\n' +
            'cc52a482abc4b62519a79e1984e683893c31cbc0:scripts/__tests__/viteUpgradeReset.spec.ts:generic-api-key:54\n' +
            '\n' +
            '# Synthetic tracker mutation lease nonce in a historical recovery test; never an issued credential.\n' +
            'e07bd6ab2e0842f15b463b96e6ade5de66664d44:scripts/__tests__/reconcileTrackerIssue.spec.ts:generic-api-key:325\n' +
            '# Legacy GitHub User node ID beside TOKEN_STALE in fake claim timelines; a public identifier, not a credential.\n' +
            '853bf6ea254697dbfcdeb043b773181ba4b017fa:scripts/__tests__/claimTrackerIssue.spec.ts:generic-api-key:504\n' +
            '16b51d5e90ed73304eb4fd02597f9c754e4a4401:scripts/__tests__/claimTrackerIssue.spec.ts:generic-api-key:569\n',
    '.gitleaksignore must contain exactly the audited fixture fingerprints and provenance'
);

function expectNightlyDoesNotMintGate(jobs) {
    expect(jobs?.gate === undefined, 'nightly must not mint Gate');
    for (const [jobId, job] of Object.entries(jobs ?? {})) {
        const checkName = typeof job?.name === 'string' ? job.name : jobId;
        if (checkName === 'Gate') {
            expect(false, `nightly job ${jobId} must not mint Gate`);
        }
    }
}


function stepNamed(job, name) {
    return job?.steps?.find((step) => step.name === name);
}

function assertNightlyPnpmBeforeNodeOrder(jobs) {
    for (const [jobId, job] of Object.entries(jobs ?? {})) {
        const steps = job?.steps ?? [];
        for (let index = 0; index < steps.length; index += 1) {
            const step = steps[index];
            if (step?.name !== 'Set up Node' || step?.with?.cache !== 'pnpm') {
                continue;
            }
            expect(
                steps[index - 1]?.name === 'Set up pnpm',
                `${jobId} must run Set up pnpm immediately before Set up Node when setup-node caches pnpm`
            );
        }
    }
}

function runResolveScope(event, scopes) {
    const outputPath = `${process.env.TEST_TEMP_ROOT}/resolve-scope-${event}.output`;
    writeFileSync(outputPath, '');
    const result = spawnSync('bash', ['-c', resolveScopeRun], {
        encoding: 'utf8',
        env: {
            ...process.env,
            EVENT: event,
            PROFILE: scopes.profile ?? 'broad',
            MODE: 'full',
            RUST: scopes.rust,
            SERVER: scopes.server,
            E2E: scopes.e2e,
            WEB: scopes.web,
            GUARD: scopes.guard ?? 'false',
            UNCLASSIFIED: scopes.unclassified ?? 'false',
            GITHUB_OUTPUT: outputPath,
        },
    });
    expect(result.status === 0, `Resolve scope must execute for ${event}: ${result.stderr.trim()}`);
    return readFileSync(outputPath, 'utf8');
}

function runWorkflowShell(label, body, env) {
    const result = spawnSync('bash', ['-c', body], {
        cwd: process.env.TEST_TEMP_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ...env },
    });
    expect(result.status === 0, `${label} must execute outside the scan target: ${result.stderr.trim()}`);
    return result;
}

function workflowShellStatus(body, env) {
    return spawnSync('bash', ['-c', body], {
        cwd: process.env.TEST_TEMP_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ...env },
    }).status;
}

function expectShardFailureWarning(step, slug, suite, shard, matrixReference) {
    const summaryPath = `${process.env.TEST_TEMP_ROOT}/${slug}-shard-summary.md`;
    writeFileSync(summaryPath, '');
    expect(step?.env?.SHARD === matrixReference, `${suite} warning must receive the matrix shard`);
    const result = runWorkflowShell(`${suite} warning`, step?.run ?? '', {
        GITHUB_STEP_SUMMARY: summaryPath,
        SHARD: shard,
    });
    expect(
        result.stdout === `::warning title=${suite} shard failed::Shard ${shard} failed; inspect the Run shard log.\n`,
        `${suite} warning must emit the exact shard annotation`
    );
    expect(
        readFileSync(summaryPath, 'utf8') ===
            `### ${suite} shard ${shard} failed\n\nInspect the \`Run shard\` step log for raw failure output.\n`,
        `${suite} warning must write the exact shard summary`
    );
}

const events = workflow.on;
const validationEvents = validationWorkflow.on;
const concurrency = workflow.concurrency;
// The validation lane is one definition called from both workflows, so its jobs
// are read from that file rather than from either caller.
const decide = validationWorkflow.jobs?.decide;
const staticJob = validationWorkflow.jobs?.static;
const lint = validationWorkflow.jobs?.lint;
const lintPhaseMinutes = [
    ['Checkout', 10],
    ['Set up pnpm', 5],
    ['Set up Node', 3],
    ['Install dependencies', 5],
    ['Lint', 20],
];
for (const [name, minutes] of lintPhaseMinutes) {
    expect(stepNamed(lint, name)?.['timeout-minutes'] === minutes, `lint phase ${name} must retain its bounded allowance`);
}
expect(
    lint?.['timeout-minutes'] === 50 &&
        lint['timeout-minutes'] - lintPhaseMinutes.reduce((total, [, minutes]) => total + minutes, 0) >= 5,
    'lint job must retain five minutes for cleanup after all setup and execution caps'
);
expect(stepNamed(lint, 'Checkout')?.with === undefined, 'lint checkout must preserve the full input tree');
const boundaries = validationWorkflow.jobs?.boundaries;
const boundariesCheckout = stepNamed(boundaries, 'Checkout');
expect(
    boundariesCheckout?.['timeout-minutes'] === 5 &&
        boundariesCheckout?.env?.GIT_HTTP_LOW_SPEED_LIMIT === '1000' &&
        boundariesCheckout?.env?.GIT_HTTP_LOW_SPEED_TIME === '60',
    'boundaries checkout must cap step time and configure low-speed HTTP stall limits'
);
const prSecrets = validationWorkflow.jobs?.['pr-secrets'];
const prSecretsTrustedCheckout = stepNamed(prSecrets, 'Checkout trusted scanner');
const prSecretsTargetCheckout = stepNamed(prSecrets, 'Checkout scan target');
const prSecretsFetchStep = stepNamed(prSecrets, 'Fetch immutable base SHA');
const prSecretsFetchRun = prSecretsFetchStep?.run ?? '';
const prSecretsScanRun = stepNamed(prSecrets, 'Scan pull request diff for secrets')?.run ?? '';
const prMergeControl = stepNamed(prSecrets, 'Validate PR merge diff secret scanner');
const prMergeControlRun = prMergeControl?.run ?? '';
const TOKEN_PATTERN = /GITHUB_TOKEN|GH_TOKEN|github\.token|\$\{\{\s*secrets\./iu;
const secrets = nightly.jobs?.secrets;
const nightlyUnit = nightly.jobs?.unit;
const nightlyE2e = nightly.jobs?.e2e;
const nightlySecrets = nightly.jobs?.secrets;
const gate = workflow.jobs?.gate;
const dependencyReview = validationWorkflow.jobs?.['dependency-review'];
const dependencyReviewWith = stepNamed(dependencyReview, 'Review dependency changes')?.with ?? {};
const nightlyReport = nightly.jobs?.['nightly-report'];
const resolveScopeRun = stepNamed(decide, 'Resolve scope')?.run ?? '';
const nightlyResolveScopeRun = stepNamed(nightly.jobs?.decide, 'Resolve scope')?.run ?? '';
const nightlyStaticCheckoutUses = stepNamed(nightly.jobs?.static, 'Checkout')?.uses ?? '';
const trustedCheckout = stepNamed(secrets, 'Checkout trusted scanner');
const targetCheckout = stepNamed(secrets, 'Checkout scan target');
const positiveControl = stepNamed(secrets, 'Validate secret scanner positive control');
const positiveControlRun = positiveControl?.run ?? '';
const secretScan = stepNamed(secrets, 'Scan history for secrets');
const secretScanRun = secretScan?.run ?? '';
const secretScanUses = secretScan?.uses ?? '';
const secretsEnv = secrets?.env ?? {};
const secretScanEnvJson = JSON.stringify([secretsEnv, positiveControl?.env ?? {}, secretScan?.env ?? {}]);
const unitRunStep = stepNamed(nightlyUnit, 'Run shard');
const unitFailureWarning = stepNamed(nightlyUnit, 'Report shard failure');
const e2eFailureWarning = stepNamed(nightlyE2e, 'Report shard failure');
const nightlyUnitRun = 'node scripts/runIsolatedUnitShard.ts coverage-shard --context "${{ steps.unit_isolation.outputs.context }}" --shard=${{ matrix.shard }}/8';
const nightlyReportCheckout = stepNamed(nightlyReport, 'Checkout');
const nightlyReportStep = stepNamed(nightlyReport, 'Open or update the nightly failure issue');
const nightlyReportRun = nightlyReportStep?.run ?? '';
const gateStep = stepNamed(gate, 'Require selected checks to succeed');
const gateRun = gateStep?.run ?? '';
const gateNeeds = gate?.needs ?? [];
// One entry, because the validation lane is one reusable workflow now. A
// The reusable validation lane includes its own explicit selected-result
// summary, so the outer Gate can require one result for that whole lane.
const expectedGateNeeds = ['scope', 'validation'];
const expectedValidationJobs = [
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
];
const scope = workflow.jobs?.scope;
const scopePlan = stepNamed(scope, 'Plan affected checks');
const scopeCheckout = stepNamed(scope, 'Checkout');
const scopeFetchHistory = stepNamed(scope, 'Fetch planning history');
const scopeFetchHistoryRun = scopeFetchHistory?.run ?? '';
expect(scopeCheckout?.with?.['fetch-depth'] === 2 && scopeCheckout?.with?.['persist-credentials'] === false,
    'required scope must bootstrap depth-2 checkout without persisting credentials');
expect(
    scopeFetchHistory?.if === undefined &&
        scopeFetchHistory?.['continue-on-error'] === undefined &&
        scopeFetchHistory?.['timeout-minutes'] === 4 &&
        scopeFetchHistory?.env?.BASE_SHA === '${{ github.event.pull_request.base.sha }}' &&
        scopeFetchHistory?.env?.HEAD_SHA === '${{ github.event.pull_request.head.sha }}' &&
        scopeFetchHistoryRun.includes('http.lowSpeedLimit=1000') &&
        scopeFetchHistoryRun.includes('http.lowSpeedTime=60') &&
        scopeFetchHistoryRun.includes('--no-tags') &&
        scopeFetchHistoryRun.includes('--no-recurse-submodules') &&
        scopeFetchHistoryRun.includes('merge-base'),
    'required scope must fetch bounded planning history with immutable SHAs and ancestry checks'
);
expect(stepNamed(scope, 'Set up Node')?.with?.['node-version'] === '26.13.1',
    'required scope must use pinned Node');
expect(scopePlan?.id === 'plan' && scopePlan?.run === 'node scripts/prValidationScope.ts plan' &&
    scopePlan?.env?.BASE_SHA === '${{ github.event.pull_request.base.sha }}' &&
    scopePlan?.env?.HEAD_SHA === '${{ github.event.pull_request.head.sha }}',
    'required scope must plan against immutable base and head SHAs');
for (const name of ['profile', 'lint']) {
    expect(scope?.outputs?.[name] === `\${{ steps.plan.outputs.${name} }}`,
        `required scope must export ${name} from its plan`);
}
expect(Object.keys(scope?.outputs ?? {}).length === 2, 'required scope must export exactly selected-check outputs');
expect(stepNamed(scope, 'Upload scope manifest')?.with?.path === 'pr-validation-scope.json' &&
    stepNamed(scope, 'Upload scope manifest')?.with?.['if-no-files-found'] === 'error',
    'required scope must publish its manifest or fail');

expect(workflow.name === 'Health gates', 'workflow name must stay Health gates');
// GitHub counts a skipped required check as passing and prefers the newest
// run of that name. Gate therefore runs on every pull_request event this file
// answers, including drafts, and fails closed when the pull request is a draft.
expect(
    JSON.stringify(Object.keys(events ?? {})) === JSON.stringify(['pull_request']),
    'health-gates.yml must answer to pull_request alone, because any other event can skip Gate and a skipped Gate satisfies the required check'
);
let gateBoundaryError;
try {
    assertPullRequestGateWorkflows({
        'health-gates.yml': workflow,
        'validation.yml': validationWorkflow,
        'nightly.yml': nightly,
        'quantum-measurements.yml': hostedQuantumMeasurement,
        'wasm-artifacts.yml': hostedWasm,
        'desktop-package-smoke.yml': desktopPackageSmoke,
        'ledger-measurement.yml': ledgerMeasurement,
    });
} catch (error) {
    gateBoundaryError = error;
}
expect(gateBoundaryError === undefined, `the required Gate boundary must hold: ${gateBoundaryError?.message ?? ''}`);
expect(gate?.if === '${{ always() }}', 'Gate must evaluate cancelled upstream jobs rather than become a skipped required check');
expect(gateStep?.if === '${{ always() }}', 'Gate assertion must run even after cancellation');
expect(
    nightly.on?.schedule?.[0]?.cron === '23 3 * * *',
    'the nightly cron must survive the move of the schedule event to nightly.yml'
);
// `Gate` is the required context. Only health-gates.yml may mint it, so no job
// anywhere else may carry that name — a same-named check run from another
// workflow competes for the required context.
function gateNameViolations(file, jobs) {
    const violations = [];
    for (const [id, job] of Object.entries(jobs ?? {})) {
        if ((typeof job?.name === 'string' && job.name !== '' ? job.name : id) === 'Gate') {
            violations.push(
                `${file} job ${id} must not be named Gate; only a pull_request run of health-gates.yml may mint that check`
            );
        }
    }
    return violations;
}
for (const [file, parsed] of [
    ['validation.yml', validationWorkflow],
    ['nightly.yml', nightly],
    ['quantum-measurements.yml', hostedQuantumMeasurement],
    ['wasm-artifacts.yml', hostedWasm],
    ['desktop-package-smoke.yml', desktopPackageSmoke],
    ['ledger-measurement.yml', ledgerMeasurement],
]) {
    for (const violation of gateNameViolations(file, parsed.jobs ?? {})) {
        expect(false, violation);
    }
}
// GitHub names an unnamed job's check run after its job id, so an unnamed
// Gate-keyed job mints the required context too. The guard must read the id
// as the name, and this mutant proves it does.
expect(
    gateNameViolations('mutant.yml', { Gate: { needs: ['decide'] } }).length === 1,
    'the Gate-name guard must catch an unnamed Gate-keyed job'
);
expect(
    gateNameViolations('mutant.yml', { Gate: { name: '', needs: ['decide'] } }).length === 1,
    'the Gate-name guard must catch an empty-named Gate-keyed job'
);
// The shared lane is a reusable workflow and nothing else: a second trigger
// would let it mint its own check runs beside the callers'.
expect(validationWorkflow.name === 'Validation', 'validation workflow name must stay Validation');
expect(
    JSON.stringify(Object.keys(validationEvents ?? {})) === JSON.stringify(['workflow_call']),
    'validation.yml must be reusable-only, so it runs exactly once per caller run and never on its own'
);
expect(
    JSON.stringify(Object.keys(validationWorkflow.jobs ?? {})) === JSON.stringify(expectedValidationJobs),
    `validation.yml must hold exactly these jobs, in order: ${expectedValidationJobs.join(', ')}`
);
expect(
    nightly.jobs?.['native-parity']?.name === 'Native parity (macOS)' &&
        validationWorkflow.jobs?.['native-parity'] === undefined &&
        !(validationWorkflow.jobs?.['validation-gate']?.needs ?? []).includes('native-parity'),
    'the macOS native parity proof must live in Nightly native-parity, outside the required validation lane'
);
// The decide outputs reach callers only through this export list: deleting one
// leaves the reusable caller with an empty output while the decide pins stay green.
expect(
    JSON.stringify(Object.keys(validationEvents?.workflow_call?.outputs ?? {}).sort()) ===
        JSON.stringify(['code', 'e2e', 'guard', 'heavy', 'rust', 'server', 'tooling', 'web']),
    'validation.yml must export exactly the eight scope outputs to its callers'
);
for (const exportName of ['heavy', 'rust', 'server', 'e2e', 'web', 'code', 'tooling', 'guard']) {
    expect(
        validationEvents?.workflow_call?.outputs?.[exportName]?.value === `\${{ jobs.decide.outputs.${exportName} }}`,
        `the ${exportName} caller output must forward jobs.decide.outputs.${exportName}`
    );
}
expect(workflow.jobs?.validation?.uses === './.github/workflows/validation.yml', 'the PR workflow must call shared validation');
expect(workflow.jobs?.validation?.needs === 'scope', 'validation must wait for selected scope');
expect(workflow.jobs?.validation?.with?.browser === undefined && validationEvents?.workflow_call?.inputs?.browser === undefined,
    'pull requests run no end-to-end tests, so validation takes no browser decision');
expect(workflow.jobs?.validation?.with?.profile === '${{ needs.scope.outputs.profile }}', 'validation must use selected profile');
expect(workflow.jobs?.validation?.with?.lint === '${{ needs.scope.outputs.lint }}' &&
    validationEvents?.workflow_call?.inputs?.lint?.type === 'string' &&
    validationEvents?.workflow_call?.inputs?.lint?.required === false &&
    stepNamed(lint, 'Lint')?.env?.PR_LINT_PLAN === '${{ inputs.lint }}' &&
    stepNamed(lint, 'Lint')?.run === 'node scripts/prLintScope.ts',
    'required lint must consume the checkout-bound affected plan');
expect(workflow.jobs?.validation?.with?.mode === undefined, 'required validation must not select a mode that can skip jobs');
expect(
    workflow.jobs?.validation?.if === undefined,
    'the health validation lane must follow scope with no extra condition'
);
expect(
    concurrency?.group === 'health-gates-${{ github.event.pull_request.number }}',
    'pull-request validation must group by pull request'
);
// A job-level `concurrency` is its own group, independent of the
// workflow-level one: a constant group with cancellation on a matrix job
// would let queued shards cancel in-progress ones. Nightly is swept with the
// rest; its deploy-web job is the single allowlisted exception, and that
// block stays pinned below.
for (const [file, parsed, exempt] of [
    ['health-gates.yml', workflow],
    ['validation.yml', validationWorkflow],
    ['nightly.yml', nightly, 'deploy-web'],
]) {
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        if (id === exempt) {
            continue;
        }
        expect(
            job?.concurrency === undefined,
            `${file} job ${id} must not carry job-level concurrency; the workflow-level group is the only serialization`
        );
    }
}
expect(
    concurrency?.['cancel-in-progress'] === true,
    'a newer pull_request run must cancel in-progress validation of the same PR'
);
expect(decide?.if === undefined, 'validation scope must run on every pull request');
expect(nightly.name === 'Nightly', 'nightly workflow name must stay Nightly');
expect(
    Object.keys(nightly.on ?? {}).sort().join('\0') === 'schedule\0workflow_dispatch',
    'Nightly on must be exactly schedule and workflow_dispatch'
);
expectNightlyDoesNotMintGate(nightly.jobs);
assertNightlyPnpmBeforeNodeOrder(nightly.jobs);
expect(
    nightly.concurrency?.group === 'nightly-${{ github.run_id }}',
    'nightly must isolate each run on its own run id'
);
expect(nightly.concurrency?.['cancel-in-progress'] === false, 'nightly must not cancel an in-progress train');
expect(workflow.jobs?.['deploy-web'] === undefined, 'the pull-request workflow must not deploy');
expect(workflow.jobs?.e2e === undefined, 'the pull-request workflow must not run the end-to-end suite');
const allFalseScopes = { rust: 'false', server: 'false', e2e: 'false', web: 'false' };
const pullRequestScopes = { rust: 'true', server: 'false', e2e: 'true', web: 'false' };
const unclassifiedScopes = { ...allFalseScopes, unclassified: 'true' };
function runNightlyResolveScope(event) {
    const outputPath = `${process.env.TEST_TEMP_ROOT}/resolve-scope-nightly-${event}.output`;
    writeFileSync(outputPath, '');
    const result = spawnSync('bash', ['-c', nightlyResolveScopeRun], {
        encoding: 'utf8',
        env: { ...process.env, EVENT: event, GITHUB_OUTPUT: outputPath },
    });
    expect(result.status === 0, `Nightly resolve scope must execute for ${event}: ${result.stderr.trim()}`);
    return readFileSync(outputPath, 'utf8');
}
// The schedule and dispatch events belong to the nightly alone, so the
// all-scopes probes run its script; validation.yml answers workflow_call only.
for (const eventName of ['schedule', 'workflow_dispatch']) {
    expect(
        runNightlyResolveScope(eventName) === 'heavy=true\nrust=true\nserver=true\ne2e=true\nweb=true\ncode=true\n',
        `nightly must enable the heavy path and every scope on ${eventName}`
    );
}
expect(
    runResolveScope('pull_request', pullRequestScopes) === 'heavy=false\nrust=true\nserver=false\ne2e=true\nweb=false\ncode=true\ntooling=false\nguard=false\n',
    'pull_request must preserve the path-filter outputs, including the browser-surface verdict'
);
expect(
    runResolveScope('pull_request', { ...allFalseScopes, profile: 'docs' }) === 'heavy=false\nrust=false\nserver=false\ne2e=false\nweb=false\ncode=false\ntooling=false\nguard=false\n',
    'a documentation head that claims no scope must report no code-bearing change'
);
// A broad profile whose paths no filter claims (docs/manual/coverage-exceptions.json) is still code:
// without this, lint and boundaries skip a head the planner judged broad.
expect(
    runResolveScope('pull_request', { ...allFalseScopes, profile: 'broad' }) === 'heavy=false\nrust=false\nserver=false\ne2e=false\nweb=false\ncode=true\ntooling=false\nguard=false\n',
    'a broad pull-request head with every path verdict false must still be code-bearing'
);
expect(
    runResolveScope('pull_request', unclassifiedScopes) === 'heavy=false\nrust=true\nserver=true\ne2e=true\nweb=true\ncode=true\ntooling=false\nguard=true\n',
    'an unclassified path must force every fast scope rather than skipping the checks that would observe it'
);
expect(
    runResolveScope('pull_request', { ...unclassifiedScopes, web: 'true', profile: 'tooling' }) ===
        'heavy=false\nrust=false\nserver=false\ne2e=false\nweb=false\ncode=true\ntooling=true\nguard=false\n',
    'known review tooling must retain script checks without product work'
);
// A head touching only tests/e2e or playwright.config.ts matches the browser-surface filter alone. It
// still carries code, so lint and boundaries run, and no smoke or browser job exists to select.
expect(
    runResolveScope('pull_request', { rust: 'false', server: 'false', e2e: 'true', web: 'false' }) ===
        'heavy=false\nrust=false\nserver=false\ne2e=true\nweb=false\ncode=true\ntooling=false\nguard=false\n',
    'a head that touches only the browser surface must still be code-bearing'
);
expect(
    runResolveScope('pull_request', { ...unclassifiedScopes, profile: 'docs' }) ===
        'heavy=false\nrust=false\nserver=false\ne2e=false\nweb=false\ncode=false\ntooling=false\nguard=false\n',
    'agent documentation must not promote unclassified product work'
);
expect(
    lint?.if === "needs.decide.outputs.code == 'true'" && boundaries?.if === "needs.decide.outputs.code == 'true'",
    'lint and boundaries must skip a head that carries only prose'
);
expect(staticJob?.if === undefined, 'static must stay unconditional so wasm freshness and script contracts observe prose-classified changes too');
// The four scope conditions no other pin reads. Each is the whole definition
// of when its job may legitimately skip: widening one runs the leg where it
// proves nothing, and narrowing or dropping one retires the proof while every
// other pin stays green.
expect(
    validationWorkflow.jobs?.build?.if === "(needs.decide.outputs.web == 'true')",
    'the production build must answer to the web scope alone'
);
expect(
    validationWorkflow.jobs?.rust?.if === "(needs.decide.outputs.rust == 'true' || needs.decide.outputs.server == 'true')",
    'the Rust workspace leg must answer to the Rust and server scopes'
);
expect(
    validationWorkflow.jobs?.['native-macos']?.if === "(needs.decide.outputs.rust == 'true')",
    'the native macOS leg must answer to the Rust scope alone'
);
expect(
    validationWorkflow.jobs?.['native-windows']?.if === "(needs.decide.outputs.rust == 'true')",
    'the native Windows leg must answer to the Rust scope alone'
);
expect(
    validationWorkflow.jobs?.['native-linux']?.if === "(needs.decide.outputs.rust == 'true')",
    'the native Linux leg must answer to the Rust scope alone'
);
expect(
    validationWorkflow.jobs?.['native-windows-crate']?.if === "(needs.decide.outputs.rust == 'true')",
    'the native Windows crate leg must answer to the Rust scope alone'
);
const validationGuardStorage = validationWorkflow.jobs?.['guard-storage-macos'];
const nightlyGuardStorage = nightly.jobs?.['guard-storage-macos'];
expect(
    validationGuardStorage?.if === "(needs.decide.outputs.guard == 'true')",
    'the macOS guard storage census leg must answer to the guard scope alone'
);
expect(
    nightlyGuardStorage?.if === "needs.decide.outputs.heavy == 'true'",
    'the nightly macOS guard storage census leg must run on the heavy path'
);
for (const [label, job] of [
    ['validation.yml guard-storage-macos', validationGuardStorage],
    ['nightly.yml guard-storage-macos', nightlyGuardStorage],
]) {
    const testStep = stepNamed(job, 'Run guard storage census specs');
    expect(
        job?.['runs-on'] === 'macos-latest' &&
            job?.['timeout-minutes'] === 20 &&
            job?.['continue-on-error'] === undefined &&
            stepNamed(job, 'Checkout')?.with?.['persist-credentials'] === false &&
            testStep?.['continue-on-error'] === undefined &&
            testStep?.env?.VITEST_MAX_WORKERS === 1 &&
            testStep?.run === 'pnpm test:run scripts/__tests__/resourceGuardStorage.spec.ts',
        `${label} must run the whole guard storage census spec on macos-latest with one worker and no softening`
    );
}
const deviceWriteBoundaryCensusRun =
    'pnpm test:run src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts';
expect(
    stepNamed(staticJob, 'Device write boundary census')?.run === deviceWriteBoundaryCensusRun,
    'static must run the device write boundary census outside unit shards'
);
expect(
    stepNamed(staticJob, 'Device write boundary census')?.['continue-on-error'] === undefined,
    'static device write boundary census must not continue on error'
);
expect(
    stepNamed(staticJob, 'Device write boundary census')?.if === "needs.decide.outputs.tooling != 'true'",
    'static device write boundary census must run for product scope'
);
expect(
    stepNamed(nightly.jobs?.static, 'Device write boundary census')?.run === deviceWriteBoundaryCensusRun,
    'nightly static must run the device write boundary census outside unit shards'
);
expect(
    stepNamed(nightly.jobs?.static, 'Device write boundary census')?.['continue-on-error'] === undefined,
    'nightly static device write boundary census must not continue on error'
);
expect(
    stepNamed(nightly.jobs?.static, 'Device write boundary census')?.if === undefined,
    'nightly static device write boundary census must stay unconditional'
);
const releaseProofRun = 'pnpm test:run scripts/__tests__/releaseProof.spec.ts';
expect(
    stepNamed(staticJob, 'Release proof')?.run === releaseProofRun,
    'static must run the release proof spec outside unit shards'
);
expect(
    stepNamed(staticJob, 'Release proof')?.['continue-on-error'] === undefined,
    'static Release proof must stay blocking'
);
expect(
    stepNamed(nightly.jobs?.static, 'Release proof')?.run === releaseProofRun,
    'nightly static must run the release proof spec outside unit shards'
);
expect(
    stepNamed(nightly.jobs?.static, 'Release proof')?.['continue-on-error'] === undefined,
    'nightly static Release proof must stay blocking'
);
expect(
    prSecrets?.if === 'github.event.pull_request != null',
    'the diff secret scan must run on every run carrying a pull request, including the review run an approval leaves reporting'
);
expect(
    !TOKEN_PATTERN.test(JSON.stringify(prSecrets)),
    'diff secret scan must not reference GitHub tokens or repository secrets'
);
expect(
    prSecretsTrustedCheckout?.with?.ref === '${{ github.event.pull_request.base.sha }}' &&
        prSecretsTrustedCheckout?.with?.['sparse-checkout'] === '/.gitleaks.toml\n/.gitleaksignore\n' &&
        prSecretsTrustedCheckout?.with?.['sparse-checkout-cone-mode'] === false &&
        prSecretsTrustedCheckout?.with?.['persist-credentials'] === false,
    'diff secret scan must read its config from the trusted base revision without persisting credentials'
);
// This job only ever runs on a head carrying a pull request, so its scan
// target pins the head SHA outright rather than the history job's fallback.
expect(
    prSecretsTargetCheckout?.with?.ref === '${{ github.event.pull_request.head.sha }}' &&
        prSecretsTargetCheckout?.with?.path === 'scan-target' &&
        prSecretsTargetCheckout?.with?.['fetch-depth'] === 1 &&
        prSecretsTargetCheckout?.with?.['persist-credentials'] === false,
    'diff secret scan target must bootstrap only the pinned head without persisting credentials'
);
const prSecretsRetryStart = prSecretsFetchRun.indexOf('for attempt in 1 2; do');
const prSecretsRetryEnd = prSecretsRetryStart === -1 ? -1 : prSecretsFetchRun.indexOf('\n  done', prSecretsRetryStart);
const prSecretsRetryBody =
    prSecretsRetryStart !== -1 && prSecretsRetryEnd !== -1
        ? prSecretsFetchRun.slice(prSecretsRetryStart, prSecretsRetryEnd)
        : '';
expect(
    prSecretsFetchStep?.['timeout-minutes'] === 4 &&
        prSecretsFetchRun.includes('is_shallow=$(git rev-parse --is-shallow-repository)') &&
        prSecretsFetchRun.includes(
            'if [ "$is_shallow" != false ] || ! git cat-file -e "$BASE_SHA^{commit}" 2>/dev/null || ! git cat-file -e "$HEAD_SHA^{commit}" 2>/dev/null; then'
        ) &&
        prSecretsRetryBody.includes('is_shallow=$(git rev-parse --is-shallow-repository)') &&
        prSecretsRetryBody.includes('sleep 5') &&
        prSecretsFetchRun.includes('for attempt in 1 2; do') &&
        prSecretsFetchRun.includes('fetch_args=(--no-tags --no-recurse-submodules)') &&
        prSecretsFetchRun.includes('if [ "$is_shallow" = true ]; then') &&
        prSecretsFetchRun.includes('fetch_args+=(--unshallow)') &&
        prSecretsFetchRun.includes('git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch "${fetch_args[@]}"') &&
        prSecretsFetchRun.includes('if [ "$(git rev-parse --is-shallow-repository)" != false ]; then') &&
        prSecretsFetchRun.includes('git cat-file -e "$BASE_SHA^{commit}"') &&
        prSecretsFetchRun.includes('git cat-file -e "$HEAD_SHA^{commit}"') &&
        prSecretsFetchRun.includes('git merge-base "$BASE_SHA" "$HEAD_SHA"'),
    'diff secret scan must verify local completeness, bound retries, and refuse shallow, missing, or unrelated endpoints'
);
expect(
    prSecretsScanRun.includes('--log-opts="$BASE_SHA..$HEAD_SHA -m"'),
    'diff secret scan must scan the commits this head adds to its base, including merge resolutions'
);
expect(
    prSecretsScanRun.includes('--ignore-gitleaks-allow') && prSecretsScanRun.includes('--redact=100'),
    'diff secret scan must reject head-authored allow annotations and redact what it prints'
);
// The merge-diff control proves the scanner still detects, and still refuses
// head-authored suppression, on the path the diff scan actually takes. Each
// half is pinned separately so deleting one is a named failure rather than a
// control that silently stops controlling.
expect(
    prMergeControl?.env?.GITLEAKS_EXPECTED_LEAK_EXIT_CODE === 79,
    'merge-diff positive control must use a distinct expected leak exit code'
);
expect(
    prMergeControlRun.includes('mktemp -d "$RUNNER_TEMP/gitleaks-pr-merge-control.XXXXXX"'),
    'merge-diff positive control must use a temporary runner path'
);
expect(
    prMergeControlRun.includes("synthetic_access_key=$(printf '%s%s%s' 'AKIA' 'QAZ2WSX3' 'EDC4RFV5')"),
    'merge-diff positive control secret must be assembled at runtime'
);
expect(
    prMergeControlRun.includes('mkdir -p "$positive_control_repo/public/wasm"') &&
        prMergeControlRun.includes('aws_access_key_id = "%s" // gitleaks:allow') &&
        prMergeControlRun.includes('> "$positive_control_repo/public/wasm/fixture.js"'),
    'merge-diff positive control must place an annotated secret under a formerly excluded path'
);
expect(
    prMergeControlRun.includes('cat > "$positive_control_repo/.gitleaks.toml"') &&
        prMergeControlRun.includes('regexes = [\'\'\'.*\'\'\']') &&
        prMergeControlRun.includes('git -C "$positive_control_repo" add public/wasm/fixture.js .gitleaks.toml'),
    'merge-diff positive control must commit a target-root config that would suppress the synthetic secret if loaded'
);
expect(
    prMergeControlRun.includes('--config "$GITHUB_WORKSPACE/trusted-scanner/.gitleaks.toml"') &&
        prMergeControlRun.includes('--exit-code="$GITLEAKS_EXPECTED_LEAK_EXIT_CODE"') &&
        prMergeControlRun.includes('--log-opts="$base_sha..$head_sha -m"'),
    'merge-diff positive control must scan the merge diff with the trusted config and the distinct leak exit code'
);
expect(
    prMergeControlRun.includes('--ignore-gitleaks-allow'),
    'merge-diff positive control must reject head-authored allow annotations, which is the suppression it exists to defeat'
);
expect(
    prMergeControlRun.includes('positive_control_status') &&
        prMergeControlRun.includes('-ne "$GITLEAKS_EXPECTED_LEAK_EXIT_CODE"'),
    'merge-diff positive control must require the exact leak exit code'
);
expect(
    prMergeControl?.['working-directory'] === '${{ github.workspace }}',
    'merge-diff positive control must run outside the untrusted checkout'
);
// The pull-request workflow mints only read-scoped jobs: every job inherits the
// workflow-level read-only grant. Nightly keeps the separate SARIF upload grant.
for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    expect(job?.permissions === undefined, `required ${jobId} must inherit read-only workflow permissions`);
}
expect(nightlySecrets?.if === "needs.decide.outputs.heavy == 'true'", 'nightly secrets job must remain on the heavy path');
expect(/^actions\/checkout@[0-9a-f]{40}$/u.test(trustedCheckout?.uses ?? ''), 'trusted scanner checkout action must be pinned to a full commit SHA');
expect(/^actions\/checkout@[0-9a-f]{40}$/u.test(targetCheckout?.uses ?? ''), 'scan target checkout action must be pinned to a full commit SHA');
expect(
    trustedCheckout?.with?.ref === '${{ github.event.pull_request.base.sha || github.sha }}',
    'trusted scanner must use the immutable pull request base SHA with the current event SHA fallback'
);
expect(trustedCheckout?.with?.path === 'trusted-scanner', 'trusted scanner must use its own checkout path');
expect(trustedCheckout?.with?.['persist-credentials'] === false, 'trusted scanner checkout must not persist credentials');
expect(
    targetCheckout?.with?.ref === '${{ github.event.pull_request.head.sha || github.sha }}',
    'scan target must use the immutable pull request head SHA with the current event SHA fallback'
);
expect(targetCheckout?.with?.path === 'scan-target', 'scan target must use its own checkout path');
expect(targetCheckout?.with?.['fetch-depth'] === 0, 'scan target checkout must fetch full history');
expect(targetCheckout?.with?.['persist-credentials'] === false, 'scan target checkout must not persist credentials');
expect(trustedCheckout?.with?.path !== targetCheckout?.with?.path, 'trusted scanner and scan target checkout paths must remain separate');
expect(secretScanUses === '', 'nightly secret scan must use the pinned credentialless script');
expect(secretsEnv.GITLEAKS_VERSION === '8.30.1', 'secret scan must pin the Gitleaks binary version');
expect(
    secretsEnv.GITLEAKS_SHA256 === '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    'secret scan must pin the Gitleaks binary SHA-256 digest'
);
expect(
    gitleaksHelper.includes(
        'https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_linux_x64.tar.gz'
    ),
    'secret scan must download the pinned Gitleaks Linux x64 release binary'
);
expect(gitleaksHelper.includes('sha256sum --check --status'), 'secret scan must verify the downloaded Gitleaks binary digest');
expect(/"\$gitleaks_dir\/gitleaks" git/u.test(gitleaksHelper), 'secret scan must invoke the event-agnostic Gitleaks git scanner');
expect(
    gitleaksHelper.includes('gitleaks_config="$trusted_root/.gitleaks.toml"') &&
        gitleaksHelper.includes('--config "$gitleaks_config"'),
    'secret scan must force the trusted checkout config instead of loading target-controlled configuration'
);
expect(
    gitleaksHelper.includes('gitleaks_ignore="$trusted_root/.gitleaksignore"') &&
        gitleaksHelper.includes('--gitleaks-ignore-path "$gitleaks_ignore"'),
    'secret scan must force the trusted checkout ignore file instead of loading cwd-controlled ignore rules'
);
expect(gitleaksHelper.includes('--ignore-gitleaks-allow'), 'secret scan must reject PR-authored gitleaks:allow annotations');
expect(!/^\s*paths\s*=/mu.test(gitleaksConfig), 'trusted Gitleaks config must not contain path-wide allowlists');
const rfc4122ExampleUuid = ['123e4567', 'e89b', '12d3', 'a456', '426614174000'].join('-');
const rfc4122ExampleUuidSuccessor = ['123e4567', 'e89b', '12d3', 'a456', '426614174001'].join('-');
const reviewPublicationRecoveryUuid = ['2cd01237', 'cf63', '4579', '9e58', '85893794529d'].join('-');
const deliveryLockRecoveryUuid = ['f515a71d', 'c25a', '4714', 'b725', 'ef6e9b141005'].join('-');
const deliveryLockSecondRecoveryUuid = ['8cd2556c', 'c162', '45d7', 'bc73', '17a019c581b1'].join('-');
function trustedAllowlistRegexes(config) {
    const allowlist = /^\[allowlist\]\s*$([\s\S]*)/mu.exec(config)?.[1];
    const array = allowlist === undefined ? undefined : /^\s*regexes\s*=\s*\[([\s\S]*?)^\s*\]/mu.exec(allowlist)?.[1];
    if (array === undefined) {
        return undefined;
    }
    const entries = array
        .replace(/#.*$/gmu, '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => entry !== '');
    const values = entries.map((entry) => /^'''([^']*)'''$/u.exec(entry));
    return values.every((value) => value !== null) ? values.map((value) => value[1]) : undefined;
}

const configuredAllowlistRegexes = trustedAllowlistRegexes(gitleaksConfig);
const exactAllowlistRegexes = [
    '64c64660ceed813476b314f52136d9698e075622',
    '0354489231f6a874331aer4927569297c7fea4d5',
    'idempotency-1',
    '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    rfc4122ExampleUuid,
    rfc4122ExampleUuidSuccessor,
    reviewPublicationRecoveryUuid,
    deliveryLockRecoveryUuid,
    deliveryLockSecondRecoveryUuid,
];
expect(
    gitleaksConfig.includes(`'''${rfc4122ExampleUuid}'''`) &&
        gitleaksConfig.includes(`'''${rfc4122ExampleUuidSuccessor}'''`),
    'trusted Gitleaks config must allowlist RFC 4122 example UUID token fixtures'
);
expect(
    configuredAllowlistRegexes?.includes(reviewPublicationRecoveryUuid) === true,
    'trusted Gitleaks config must allowlist the exact PR #3342 review-publication recovery UUID'
);
expect(
    JSON.stringify(configuredAllowlistRegexes) === JSON.stringify(exactAllowlistRegexes),
    'trusted Gitleaks config must preserve the exact audited literal allowlist without wildcard or alternation broadening'
);
expect(
    JSON.stringify(trustedAllowlistRegexes(gitleaksConfig.replace(`'''${reviewPublicationRecoveryUuid}'''`, `'''${reviewPublicationRecoveryUuid}|.*'''`))) !==
        JSON.stringify(exactAllowlistRegexes),
    'trusted Gitleaks config must reject the triple-quoted review-publication UUID-or-dot-star mutation'
);
expect(
    trustedAllowlistRegexes(gitleaksConfig.replace(`'''${reviewPublicationRecoveryUuid}'''`, `"${reviewPublicationRecoveryUuid}|.*"`)) ===
        undefined,
    'trusted Gitleaks config must reject a basic-quoted review-publication UUID-or-dot-star mutation'
);
expect(gitleaksHelper.includes('--log-opts=--all'), 'secret scan must scan the full fetched git history, not only a PR diff');
expect(gitleaksHelper.includes('--redact=100'), 'secret scan must redact secrets from logs and stdout');
expect(
    secretScanRun ===
        'sh "$GITHUB_WORKSPACE/trusted-scanner/scripts/run-gitleaks-history-scan.sh" "$GITHUB_WORKSPACE/scan-target/.git"',
    'secret scan must execute only the trusted helper against the target Git database, outside target-controlled config files'
);
expect(secretScan?.['working-directory'] === '${{ github.workspace }}', 'secret scan must run outside the untrusted checkout');
expect(positiveControl?.env?.GITLEAKS_EXPECTED_LEAK_EXIT_CODE === 79, 'positive control must use a distinct expected leak exit code');
expect(
    positiveControlRun.includes('mktemp -d "$RUNNER_TEMP/gitleaks-positive-control.XXXXXX"'),
    'positive control must use a temporary runner path'
);
expect(
    positiveControlRun.includes("synthetic_access_key=$(printf '%s%s%s' 'AKIA' 'QAZ2WSX3' 'EDC4RFV5')"),
    'positive control secret must be assembled at runtime'
);
expect(
    positiveControlRun.includes('mkdir -p "$positive_control_repo/public/wasm"') &&
        positiveControlRun.includes('aws_access_key_id = "%s" // gitleaks:allow') &&
        positiveControlRun.includes('> "$positive_control_repo/public/wasm/fixture.js"'),
    'positive control must place an annotated secret under a formerly excluded path'
);
expect(
    positiveControlRun.includes('cat > "$positive_control_repo/.gitleaks.toml"') &&
        positiveControlRun.includes('regexes = [\'\'\'.*\'\'\']') &&
        positiveControlRun.includes('git -C "$positive_control_repo" add public/wasm/fixture.js .gitleaks.toml'),
    'positive control must commit a target-root config that would suppress the synthetic secret if loaded'
);
expect(
    positiveControlRun.includes('GITLEAKS_EXIT_CODE="$GITLEAKS_EXPECTED_LEAK_EXIT_CODE"'),
    'positive control must run the helper with the distinct leak exit code'
);
expect(
    positiveControlRun.includes(
        'sh "$GITHUB_WORKSPACE/trusted-scanner/scripts/run-gitleaks-history-scan.sh" "$positive_control_repo/.git"'
    ),
    'positive control must scan the temporary repository Git database with the trusted helper'
);
expect(positiveControl?.['working-directory'] === '${{ github.workspace }}', 'positive control must run outside the untrusted checkout');
expect(
    positiveControlRun.includes('positive_control_status') && positiveControlRun.includes('-ne "$GITLEAKS_EXPECTED_LEAK_EXIT_CODE"'),
    'positive control must require the exact leak exit code'
);
expect(
    !gitleaksHelper.includes('GITHUB_EVENT_NAME') &&
        !gitleaksHelper.includes('github.event') &&
        !secretScanRun.includes('GITHUB_EVENT_NAME') &&
        !secretScanRun.includes('github.event') &&
        !positiveControlRun.includes('GITHUB_EVENT_NAME') &&
        !positiveControlRun.includes('github.event'),
    'secret scan invocation must not branch on the triggering event'
);
expect(!secretScanEnvJson.includes('GITHUB_TOKEN') && !secretScanEnvJson.includes('GITLEAKS_LICENSE'), 'secret scan must not require token or license secrets');
expect(
    unitRunStep?.run === nightlyUnitRun,
    'nightly unit shard must delegate its exact matrix shard through the isolated account context'
);
// Exercise the producer rather than searching source: helper metadata must never
// reach the zero-test wrapper, and pnpm must receive the explicit run subcommand.
const { runUnitPhase } = await import(`${process.env.REPO_ROOT}/scripts/runIsolatedUnitShard.ts`);
const shardContext = {
    workspace: process.env.REPO_ROOT, sourceWorkspace: process.env.REPO_ROOT, sourceHead: 'a'.repeat(40),
    uid: 20000, gid: 20000, runnerUid: 1001,
    account: 'sdaw-unit-20000', home: '/unit-shard-contract/home',
    store: '/unit-shard-contract/store', temp: '/unit-shard-contract/tmp',
    node: '/tools/node', pnpm: '/tools/pnpm',
};
const shardEnvironment = {
    HOME: shardContext.home, PATH: '/tools:/tools:/usr/local/bin:/usr/bin:/bin',
    PNPM_CONFIG_STORE_DIR: shardContext.store,
    CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: shardContext.workspace,
    VITEST_MAX_WORKERS: '2', TMPDIR: shardContext.temp, TMP: shardContext.temp, TEMP: shardContext.temp,
};
const shardStatus = [
    'Uid:\t20000\t20000\t20000\t20000', 'Gid:\t20000\t20000\t20000\t20000',
    'Groups:\t', 'CapInh:\t0', 'CapPrm:\t0', 'CapEff:\t0', 'CapBnd:\t0', 'CapAmb:\t0', 'NoNewPrivs:\t1', '',
].join('\n');
const wholeGuardSpecs = [
    'scripts/__tests__/resourceGuardStorage.spec.ts',
    'scripts/__tests__/resourceGuard.spec.ts',
    'scripts/__tests__/resourceGuardShowOutput.spec.ts',
];
const coverageArgs = [
    '--coverage',
    '--coverage.provider=istanbul',
    '--coverage.reporter=json',
    `--coverage.reportsDirectory=${shardContext.temp}/unit-coverage-shard`,
];
const shardCoverageEnvironment = {
    ...shardEnvironment,
    SOURDAW_PR_UNIT_COVERAGE_SHARD: '1',
    SOURDAW_PR_UNIT_COVERAGE_SOURCE_HEAD: shardContext.sourceHead,
};
for (const shard of ['1/8', '2/8', '3/8', '4/8', '5/8', '6/8', '7/8', '8/8']) {
    const commands = [];
    const commandOptions = [];
    const result = runUnitPhase(shardContext, 'coverage-shard', shard, {
        env: shardEnvironment, platform: 'linux', uid: 20000,
        read: () => shardStatus, canonical: (path) => path,
        metadata: () => ({ directory: true, uid: 20000, gid: 20000, mode: 0o700 }),
        executable: () => {},
        run: (file, args, options) => {
            commands.push([file, args]); commandOptions.push(options);
            return { status: commands.length <= wholeGuardSpecs.length ? 0 : 7 };
        },
    });
    expect(
        JSON.stringify(commands) === JSON.stringify([
            ...wholeGuardSpecs.map((spec) => [shardContext.pnpm, ['run', 'test:run', spec]]),
            [shardContext.pnpm, [
                'run', 'test:run', `--shard=${shard}`,
                ...wholeGuardSpecs.map((spec) => `--exclude=${spec}`),
                ...coverageArgs,
            ]],
        ]),
        `isolated unit shard ${shard} must run all three whole guard specs sequentially before the precise excluded shard through explicit pnpm run`
    );
    expect(JSON.stringify(commandOptions) === JSON.stringify([
        ...wholeGuardSpecs.map(() => ({
            cwd: shardContext.workspace, env: { ...shardEnvironment, VITEST_MAX_WORKERS: '1' }, inheritOutput: true,
        })),
        { cwd: shardContext.workspace, env: shardCoverageEnvironment, inheritOutput: true },
    ]), `isolated unit shard ${shard} must preserve its private store and account with one worker for all three guard commands then two workers`);
    expect(result === 7, `isolated unit shard ${shard} must propagate pnpm failure`);
    for (const [index, spec] of wholeGuardSpecs.entries()) {
        for (const guardStatus of [7, null]) {
            const aborted = [];
            const failure = runUnitPhase(shardContext, 'coverage-shard', shard, {
                env: shardEnvironment, platform: 'linux', uid: 20000,
                read: () => shardStatus, canonical: (path) => path,
                metadata: () => ({ directory: true, uid: 20000, gid: 20000, mode: 0o700 }),
                executable: () => {},
                run: (file, args) => {
                    aborted.push([file, args]);
                    return { status: aborted.length <= index ? 0 : guardStatus };
                },
            });
            expect(JSON.stringify(aborted) === JSON.stringify(
                wholeGuardSpecs.slice(0, index + 1).map((reached) => [shardContext.pnpm, ['run', 'test:run', reached]])
            ), `isolated unit shard ${shard} must not start remaining proof or its shard after ${spec} returns ${guardStatus}`);
            expect(failure === (guardStatus ?? 1), `isolated unit shard ${shard} must propagate ${spec} status ${guardStatus}`);
        }
    }
}
expect(
    stepNamed(nightlyUnit, 'Run shard')?.run === nightlyUnitRun,
    'nightly unit shard must delegate its exact matrix shard through the isolated account'
);
expect(
    stepNamed(nightlyE2e, 'Run shard')?.run === 'pnpm test:e2e --shard=${{ matrix.shard }}/12 --reporter=blob',
    'nightly end-to-end shard must keep its twelve-way split and blob reporter so the merged report observes every shard'
);
const shardFailureCondition = "${{ !cancelled() && steps.run_shard.outcome == 'failure' }}";
expect(unitRunStep?.id === 'run_shard', 'unit Run shard step must keep its stable id');
// The nightly unit shards gate the web deploy and nightly report, so their
// steps must stay blocking.
expect(nightlyUnit?.['continue-on-error'] === undefined,
    'nightly unit suite must not use job-level continue-on-error');
expect(
    stepNamed(nightlyUnit, 'Run shard')?.['continue-on-error'] === undefined,
    'nightly unit Run shard must stay blocking'
);
expect(
    stepNamed(nightlyE2e, 'Run shard')?.['continue-on-error'] === undefined,
    'nightly end-to-end Run shard must stay blocking'
);
// A `continue-on-error` on any job concludes it success whatever its steps
// proved, and one on any step reports that step green whatever it ran. The
// pins above each cover one named job or step; this sweep covers every job in
// every file, because a softened leg reports a failing proof as a passing
// summary wherever it lands. The first changed-paths filter attempt hands
// the question to its retry step and
// to the Resolve scope verdict guard, which fail the job when neither attempt
// produced verdicts. The other exception class is the package-manager cache
// restore: a setup-node step with a `cache` only speeds the install up, so a
// refused or stalled restore must fall through to the uncached install instead
// of hanging the job (#5929). The healthGatesWorkflow spec pins its step cap and
// the unsoftened Node install before it. The scheduled packaged editor observations
// report their own verdict and do not decide the Nightly job result.
expect(
    stepNamed(decide, 'Filter changed paths')?.['continue-on-error'] === true,
    'the first changed-paths filter attempt must continue on error so its retry can absorb a transient API failure'
);
const continueOnErrorStepPins = new Set([
    'validation.ymldecideFilter changed paths',
    'validation.ymlstaticList surviving processes',
    'nightly.ymldesktop-measureCapture the Fermenter build receipt',
    'nightly.ymldesktop-measureProve Fermenter in the packaged app',
    'nightly.ymldesktop-measureUpload the Fermenter proof record',
    'nightly.ymldesktop-measureProve premium editor mounts in the packaged app',
    'nightly.ymldesktop-measureUpload the premium editor proof record',
    'nightly.ymldesktop-measureProve premium editor workspace in the packaged app',
    'nightly.ymldesktop-measureUpload the premium editor workspace proof record',
    'nightly.ymldesktop-measureObserve Grand Boule output audition in the packaged app',
    'nightly.ymldesktop-measureUpload the Grand Boule output audition record',
    'nightly.ymldesktop-measureCompare the Grand Boule BlackHole capture buffer',
    'nightly.ymldesktop-measureUpload the Grand Boule buffer comparison record',
    'nightly.ymldesktop-measureObserve Crumbs Sampler in the packaged app',
    'nightly.ymldesktop-measureUpload the Crumbs Sampler record',
    'nightly.ymldesktop-measureDiagnose the Grand Boule reference across Core Audio',
    'nightly.ymldesktop-measureUpload the Grand Boule reference witness record',
]);
const isSetupNodeCacheStep = (step) =>
    typeof step?.uses === 'string' &&
    step.uses.startsWith('actions/setup-node@') &&
    typeof step.with?.cache === 'string' &&
    step.with.cache.length > 0;
for (const [file, parsed] of [
    ['health-gates.yml', workflow],
    ['validation.yml', validationWorkflow],
    ['nightly.yml', nightly],
    ['quantum-measurements.yml', hostedQuantumMeasurement],
    ['wasm-artifacts.yml', hostedWasm],
    ['desktop-package-smoke.yml', desktopPackageSmoke],
    ['ledger-measurement.yml', ledgerMeasurement],
]) {
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        expect(
            job?.['continue-on-error'] === undefined,
            `${file} job ${id} must not continue on error, which would conclude the leg success whatever it proved`
        );
        for (const step of job?.steps ?? []) {
            if (step?.['continue-on-error'] === undefined) {
                continue;
            }
            expect(
                step?.['continue-on-error'] === true &&
                    (continueOnErrorStepPins.has(`${file}${id}${step?.name}`) || isSetupNodeCacheStep(step)),
                `${file} job ${id} step ${step?.name ?? '<unnamed>'} must not continue on error, which would report the step green whatever it ran`
            );
        }
    }
}
const compositeActionsDir = `${process.env.REPO_ROOT}/.github/actions`;
const compositeActions = new Map();
const visitCompositeActions = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const fullPath = `${dir}/${entry.name}`;
        const relPath = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules') {
                continue;
            }
            visitCompositeActions(fullPath, relPath);
            continue;
        }
        if (!entry.isFile() || (entry.name !== 'action.yml' && entry.name !== 'action.yaml')) {
            continue;
        }
        const parsedAction = relPath === 'setup-pnpm/action.yml' ? setupPnpmAction : parse(readFileSync(fullPath, 'utf8'));
        compositeActions.set(relPath, parsedAction);
    }
};
visitCompositeActions(compositeActionsDir, '');
const loadedSetupPnpmAction = compositeActions.get('setup-pnpm/action.yml');
expect(
    loadedSetupPnpmAction?.runs?.using === 'composite' &&
        Array.isArray(loadedSetupPnpmAction?.runs?.steps) &&
        loadedSetupPnpmAction.runs.steps.length > 0,
    '.github/actions/setup-pnpm/action.yml must define a composite action with non-empty steps'
);
for (const [key, action] of compositeActions) {
    const actionLabel = `.github/actions/${key}`;
    if (action === null || typeof action !== 'object' || Array.isArray(action)) {
        expect(false, `${actionLabel} must be a mapping`);
        continue;
    }
    if (action.runs === null || typeof action.runs !== 'object' || Array.isArray(action.runs)) {
        expect(false, `${actionLabel} runs must be a mapping`);
        continue;
    }
    if (key !== 'setup-pnpm/action.yml' && action?.runs?.using !== 'composite' && action?.runs?.steps === undefined) {
        continue;
    }
    if (!Array.isArray(action?.runs?.steps)) {
        expect(false, `${actionLabel} must define a steps array`);
        continue;
    }
    for (const [index, step] of action.runs.steps.entries()) {
        if (step === null || typeof step !== 'object' || Array.isArray(step)) {
            expect(false, `${actionLabel} step ${index} must be a mapping`);
            continue;
        }
        const stepLabel = step.name ?? step.id ?? step.uses ?? '<unnamed>';
        expect(
            step['continue-on-error'] === undefined,
            `${actionLabel} step ${index} (${stepLabel}) must not continue on error, which would report the step green whatever it ran`
        );
    }
}
// The whole-file snapshot closes the class the named pins kept missing one
// dimension of: any edit to any key — pinned or never yet named — fails here
// until the record is regenerated and the diff reviewed.
let snapshotError;
try {
    assertWorkflowSnapshotMatch(
        readRecordedWorkflowSnapshot(process.env.REPO_ROOT),
        parseHealthGateWorkflows(process.env.REPO_ROOT)
    );
} catch (error) {
    snapshotError = error;
}
expect(
    snapshotError === undefined,
    `the registered workflows must match the recorded snapshot: ${snapshotError?.message ?? ''}`
);

// The snapshot pins every registered file's contents; the directory SET is pinned
// beside them, because a fifth workflow the parse never reads can mint a
// passing Gate over a red head.
let inventoryError;
try {
    assertWorkflowFileInventory(readRecordedWorkflowSnapshot(process.env.REPO_ROOT), process.env.REPO_ROOT);
} catch (error) {
    inventoryError = error;
}
expect(
    inventoryError === undefined,
    `the workflows directory must match the recorded file inventory: ${inventoryError?.message ?? ''}`
);

const workflowsByFile = {
    'nightly-evidence-report.yml': parse(readFileSync(`${process.env.REPO_ROOT}/.github/workflows/nightly-evidence-report.yml`, 'utf8')),
    'health-gates.yml': workflow,
    'validation.yml': validationWorkflow,
    'nightly.yml': nightly,
    'quantum-measurements.yml': hostedQuantumMeasurement,
    'wasm-artifacts.yml': hostedWasm,
    'desktop-package-smoke.yml': desktopPackageSmoke,
    'ledger-measurement.yml': ledgerMeasurement,
};
// A shrunk shard list still reports green: every shard that ran passed, and
// the dropped shards never ran at all.
for (const [file, jobId, shards] of SHARD_MATRIX_JOBS) {
    const actual = workflowsByFile[file]?.jobs?.[jobId]?.strategy?.matrix?.shard;
    expect(
        Array.isArray(actual) &&
            actual.length === shards.length &&
            actual.every((shard, index) => shard === shards[index]),
        `${file} job ${jobId} must shard across exactly ${shards.join(', ')}`
    );
}
// Job-level permissions, secret reads, deployment environments, credentialless
// checkouts, and the one job that may be named Gate, over every registered file.
let securitySurfaceError;
try {
    assertWorkflowSecuritySurface(
        Object.fromEntries(
            HEALTH_GATE_WORKFLOW_FILES.map((file) => [
                file,
                parse(readFileSync(`${process.env.REPO_ROOT}/.github/workflows/${file}`, 'utf8')),
            ])
        )
    );
} catch (error) {
    securitySurfaceError = error;
}
expect(
    securitySurfaceError === undefined,
    `the registered workflows must keep their pinned security surface: ${securitySurfaceError?.message ?? ''}`
);
// A deleted proof step leaves its job green while the proof never runs, and
// an added one runs unpinned; the inventory refuses both directions.
for (const [file, parsed] of Object.entries(workflowsByFile)) {
    const inventory = STEP_INVENTORY[file];
    expect(inventory !== undefined, `${file} must have a pinned step inventory`);
    const jobs = parsed.jobs ?? {};
    for (const jobId of Object.keys(jobs)) {
        expect(jobId in (inventory ?? {}), `${file} job ${jobId} must be in the pinned step inventory`);
    }
    for (const [jobId, expectedSteps] of Object.entries(inventory ?? {})) {
        const job = jobs[jobId];
        expect(job !== undefined, `${file} job ${jobId} must exist`);
        if (expectedSteps === null) {
            expect(job?.steps === undefined, `${file} job ${jobId} must not declare steps`);
            continue;
        }
        const actualSteps = (job?.steps ?? []).map((step) => step?.name);
        expect(
            actualSteps.length === expectedSteps.length &&
                actualSteps.every((name, index) => name === expectedSteps[index]),
            `${file} job ${jobId} steps must match the pinned inventory in order`
        );
    }
}
expect(
    stepNamed(nightlyUnit, 'Run shard')?.run === nightlyUnitRun,
    'nightly unit Run shard must reach the test:run wrapper that applies the census exclusion through the isolated account'
);
expect(
    unitFailureWarning?.if === shardFailureCondition,
    'unit shard failure warning must observe the failed Run shard outcome'
);
expect(
    e2eFailureWarning?.if === shardFailureCondition,
    'end-to-end shard failure warning must observe the failed Run shard outcome'
);
expectShardFailureWarning(unitFailureWarning, 'unit', 'Unit suite', '2', '${{ matrix.shard }}');
expectShardFailureWarning(e2eFailureWarning, 'e2e', 'End-to-end', '11', '${{ matrix.shard }}');
expect(nightlyE2e?.strategy?.['fail-fast'] === false,
    'the nightly browser matrix must run every shard to completion so one failure never hides another');
expect(
    dependencyReview?.if === 'github.event.pull_request != null',
    'dependency review must gate on the pull request payload, not on the pull_request event, so an approval run can validate the head after any in-flight push run finishes'
);
expect(
    dependencyReviewWith['base-ref'] === '${{ github.event.pull_request.base.sha }}',
    'dependency review must pass the explicit pull request base SHA, which the action cannot infer on a pull_request_review run'
);
expect(
    dependencyReviewWith['head-ref'] === '${{ github.event.pull_request.head.sha }}',
    'dependency review must pass the explicit pull request head SHA, which the action cannot infer on a pull_request_review run'
);
expect(gate?.name === 'Gate', 'required Gate job name must stay exact');
expect(gate?.if === '${{ always() }}', 'Gate must evaluate cancelled selected checks');
// Job-level continue-on-error concludes the required check success over red
// needs, and a conditional guard step can skip the only refusal the summary
// has — either softening still reports a green Gate.
expect(
    gate?.['continue-on-error'] === undefined,
    'the Gate job must not continue on error, which would conclude success over failed needs'
);
expect(
    gateStep?.if === '${{ always() }}',
    'the Gate guard step must run after cancellation'
);
expect(
    Array.isArray(gateNeeds) &&
        gateNeeds.length === expectedGateNeeds.length &&
        gateNeeds.every((need, index) => need === expectedGateNeeds[index]),
    `Gate needs must stay exactly: ${expectedGateNeeds.join(', ')}`
);
// Pull requests no longer run the application unit matrix or its coverage job;
// Nightly owns both. The validation Gate's exact key-set comparison refuses
// either name if they return.
expect(!Object.hasOwn(validationWorkflow.jobs ?? {}, 'unit'),
    'validation.yml must not run the removed application unit matrix');
expect(!Object.hasOwn(validationWorkflow.jobs ?? {}, 'unit-coverage'),
    'validation.yml must not run the removed PR unit coverage job');
expect(!expectedValidationJobs.includes('unit') && !expectedValidationJobs.includes('unit-coverage'),
    'the required validation list must not contain the removed PR unit jobs');
expect(!gateNeeds.some((need) => /e2e|affected|browser/u.test(need)), 'no end-to-end job may decide Gate');
expect(
    gateRun.includes('.scope.result == "success"') &&
        gateRun.includes('.validation.result == "success"') &&
        !gateRun.toLowerCase().includes('codeql') &&
        !/e2e|affected|MATRIX/u.test(gateRun),
    'Gate must require successful scope and validation, with no CodeQL or end-to-end input'
);
const requiredResults = (overrides = {}) => JSON.stringify({
    scope: { result: overrides.scope ?? 'success' },
    validation: { result: overrides.validation ?? 'success' },
});
const gateStatus = (results) => workflowShellStatus(gateRun, { RESULTS: results, DRAFT: 'false' });
expect(gateStatus(requiredResults()) === 0, 'successful scope and validation must pass Gate');
for (const job of expectedGateNeeds) {
    for (const outcome of ['failure', 'cancelled', 'skipped']) {
        expect(gateStatus(requiredResults({ [job]: outcome })) !== 0,
            `${job} ${outcome} must fail Gate`);
    }
}
expect(gateStatus(JSON.stringify({
    ...JSON.parse(requiredResults()),
    codeql: { result: 'skipped' },
})) !== 0, 'an unexpected CodeQL result must fail Gate');
const missingValidation = JSON.parse(requiredResults());
delete missingValidation.validation;
expect(gateStatus(JSON.stringify(missingValidation)) !== 0, 'a missing validation result must fail Gate');
const missingScope = JSON.parse(requiredResults());
delete missingScope.scope;
expect(gateStatus(JSON.stringify(missingScope)) !== 0, 'a missing scope result must fail Gate');
const extraNeed = { ...JSON.parse(requiredResults()), affected: { result: 'success' } };
expect(gateStatus(JSON.stringify(extraNeed)) !== 0, 'an unexpected extra need must fail Gate');
for (const removed of ['unit', 'unit-coverage']) {
    expect(gateStatus(JSON.stringify({ ...JSON.parse(requiredResults()), [removed]: { result: 'success' } })) !== 0,
        `an unexpected validation ${removed} result must fail Gate`);
}
// Pull-request CI runs no Playwright test; only the nightly does.
for (const [file, candidate] of [['health-gates.yml', workflow], ['validation.yml', validationWorkflow]]) {
    for (const [jobId, job] of Object.entries(candidate.jobs ?? {})) {
        expect(job.uses === undefined || job.uses === './.github/workflows/validation.yml',
            `${file} job ${jobId} must not call a workflow other than validation.yml`);
        for (const step of job.steps ?? []) {
            const run = step.run ?? '';
            expect(!/playwright\s+test|test:e2e|verifyPlaywrightRuntime|mcr\.microsoft\.com\/playwright/u.test(run) || run.trim() === 'pnpm typecheck:e2e',
                `${file} job ${jobId} must not execute Playwright on a pull request`);
        }
    }
}
const draftGate = spawnSync('bash', ['-c', gateRun], {
    cwd: process.env.TEST_TEMP_ROOT,
    encoding: 'utf8',
    env: {
        ...process.env,
        DRAFT: 'true',
        RESULTS: JSON.stringify({
            scope: { result: 'skipped', outputs: {} },
            validation: { result: 'skipped' },
        }),
    },
});
expect(draftGate.status !== 0 && draftGate.stdout === '::error title=Gate refused::pull request is a draft\n',
    'a draft must fail Gate rather than pass on skipped checks');
const passingDraft = spawnSync('bash', ['-c', gateRun], {
    cwd: process.env.TEST_TEMP_ROOT,
    encoding: 'utf8',
    env: {
        ...process.env,
        DRAFT: 'true',
        RESULTS: requiredResults(),
    },
});
expect(
    passingDraft.status !== 0 &&
        passingDraft.stdout === '::error title=Gate refused::pull request is a draft\n',
    'a draft must fail Gate even when every selected job would pass'
);
// The daily web train. It is the only route to production now that the Vercel
// Git integration is off, so what it refuses to deploy from matters as much as
// what it deploys.
const deployWeb = nightly.jobs?.['deploy-web'];
const deployWebNeeds = deployWeb?.needs ?? [];
// Every leg that validates the web artifact. The Rust workspace leg is one
// of them: it is the only test of daw-dsp, daw-wasm-decoder, proof-chamber
// and scoring, which ship in the web bundle as the committed
// `public/wasm/*` packages. The desktop shell ships nothing this deployment
// carries, so its native legs (native-macos, native-windows) must not
// freeze it.
const expectedDeployWebNeeds = [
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
];
const deployWebGuardStep = stepNamed(deployWeb, 'Require a validated revision of main');
const deployWebGuardRun = deployWebGuardStep?.run ?? '';
const deployWebResolveStep = stepNamed(deployWeb, 'Resolve the current production revision');
const deployWebSkipReportStep = stepNamed(deployWeb, 'Report why nothing was deployed');
const deployWebDeployRun = stepNamed(deployWeb, 'Deploy the prebuilt revision')?.run ?? '';
const deployWebAliasStep = stepNamed(deployWeb, 'Resolve the aliases of the deployment');
const deployWebIsolationStep = stepNamed(deployWeb, 'Assert cross-origin isolation on the deployment');
const deployWebArmingReport = stepNamed(deployWeb, 'Report the missing deployment credential')?.run ?? '';
const vercelConfig = JSON.parse(readFileSync(`${process.env.REPO_ROOT}/vercel.json`, 'utf8'));

expect(
    vercelConfig?.git?.deploymentEnabled?.main === false,
    'the Vercel Git integration must not deploy main, which is what leaves the schedule as the only route to production'
);
expect(
    vercelConfig?.git?.deploymentEnabled?.['**'] === false,
    'the Vercel Git integration must not deploy any other branch'
);
expect(
    deployWeb?.if ===
        "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main')",
    'the daily web deploy must run only on the version-controlled schedule and a dispatch of main, since a dispatch otherwise carries whichever ref fired it; the Production environment branch policy is the environment-side half, pinned with the arming preconditions below'
);
expect(
    deployWebGuardStep?.env?.TRAIN_REF === '${{ github.ref }}',
    'the daily web deploy must read the ref it is about to deploy, so the branch constraint does not rest on the job condition alone'
);
expect(
    deployWeb?.concurrency?.group === 'deploy-web-production',
    'the daily web deploy must serialise itself: nothing else keeps two runs off the production alias at once'
);
expect(
    deployWeb?.concurrency?.['cancel-in-progress'] === false,
    'the daily web deploy must queue behind a running deploy rather than cancel one mid-alias'
);
expect(
    deployWebAliasStep?.id === 'aliases',
    'the daily web deploy must publish the aliases of the deployment under a stable step id'
);
expect(
    deployWebAliasStep?.env?.DEPLOYMENT_URL === '${{ steps.deployment.outputs.url }}',
    'the alias step must read the aliases off the deployment this run just created, which is what proves the deployment took the domains being graded so no domain it never reached is graded'
);
expect(
    deployWebAliasStep?.env?.VERCEL_TOKEN === '${{ secrets.VERCEL_TOKEN }}' &&
        deployWebAliasStep?.env?.VERCEL_ORG_ID === '${{ secrets.VERCEL_ORG_ID }}',
    'the alias step must authenticate its Vercel query from the environment'
);
expect(
    deployWebAliasStep?.run === 'node scripts/resolveVercelDeploymentAliases.ts',
    'the daily web deploy must resolve its aliases through scripts/resolveVercelDeploymentAliases.ts, which is what validates every hostname before it reaches GITHUB_OUTPUT'
);
expect(
    deployWebIsolationStep?.env?.ALIASES === '${{ steps.aliases.outputs.aliases }}',
    'the daily web deploy must assert isolation against the public aliases of the deployment it just created; Standard Protection restricts the generated deployment URL behind Vercel Authentication, so grading that URL grades the vercel.com login page'
);
expect(
    deployWebIsolationStep?.run === 'sh scripts/assert-deployment-isolation.sh',
    'the daily web deploy must grade isolation through scripts/assert-deployment-isolation.sh, which is the only form of that check anything executes'
);
const isolationScript = readFileSync(`${process.env.REPO_ROOT}/scripts/assert-deployment-isolation.sh`, 'utf8');
expect(
    isolationScript.includes('cross-origin-opener-policy') &&
        isolationScript.includes('same-origin') &&
        isolationScript.includes('cross-origin-embedder-policy') &&
        isolationScript.includes('require-corp'),
    'the isolation script must name both headers cross-origin isolation needs'
);
expect(
    !isolationScript.includes('--location'),
    'the isolation script must not follow a redirect off the domain it is grading, since a restricted deployment URL redirects to vercel.com and those headers are not this deployment headers'
);
for (const stepName of ['Deploy the prebuilt revision']) {
    expect(
        stepNamed(deployWeb, stepName)?.env?.VERCEL_TOKEN === '${{ secrets.VERCEL_TOKEN }}',
        `${stepName} must authenticate the Vercel CLI from the environment`
    );
}
// The link step is the one place the org and project ids belong: `vercel link`
// reads them from the environment, and a missing id links the deploy to
// whatever the token's default resolves to.
const deployWebLinkStep = stepNamed(deployWeb, 'Link the Vercel CLI to the production project');
for (const [key, reference] of [
    ['VERCEL_TOKEN', '${{ secrets.VERCEL_TOKEN }}'],
    ['VERCEL_ORG_ID', '${{ secrets.VERCEL_ORG_ID }}'],
    ['VERCEL_PROJECT_ID', '${{ secrets.VERCEL_PROJECT_ID }}'],
]) {
    expect(
        deployWebLinkStep?.env?.[key] === reference,
        `Link the Vercel CLI to the production project must read ${key} from the environment`
    );
}
const deployWebBuildRun = stepNamed(deployWeb, 'Build the validated revision')?.run ?? '';
try {
    assertDeployWebBuildRun(deployWebBuildRun);
} catch (error) {
    expect(false, error instanceof Error ? error.message : String(error));
}
try {
    assertDeployWebJobNoVercelPull(deployWeb?.steps ?? []);
} catch (error) {
    expect(false, error instanceof Error ? error.message : String(error));
}
expect(
    deployWeb?.environment?.name === 'Production' &&
        deployWeb?.environment?.url === '${{ steps.deployment.outputs.url }}',
    'the daily web deploy must draw its credential from the Production environment and publish its URL only from a real deployment'
);
expect(
    deployWeb?.env?.DEPLOY_CREDENTIAL_PRESENT === "${{ secrets.VERCEL_TOKEN != '' }}",
    'the daily web deploy must gate its deploying steps on credential presence rather than on the token value'
);
expect(
    /^vercel@\d+\.\d+\.\d+$/u.test(deployWeb?.env?.VERCEL_CLI ?? ''),
    'the daily web deploy must pin an exact Vercel CLI version'
);
expect(
    Array.isArray(deployWebNeeds) &&
        deployWebNeeds.length === expectedDeployWebNeeds.length &&
        deployWebNeeds.every((need, index) => need === expectedDeployWebNeeds[index]),
    `the daily web deploy must depend on exactly: ${expectedDeployWebNeeds.join(', ')}`
);
expectNightlyDoesNotMintGate(nightly.jobs);
expect(
    deployWebDeployRun.includes('deploy --prebuilt --prod') &&
        deployWebDeployRun.includes('--meta githubCommitSha="$GITHUB_SHA"'),
    'the daily web deploy must ship the prebuilt artifact and record the revision it was built from'
);
const deployWebResults = (result, overrides = {}) =>
    JSON.stringify(
        Object.fromEntries(deployWebNeeds.map((need) => [need, { result: overrides[need] ?? result }]))
    );
expect(
    workflowShellStatus(deployWebGuardRun, {
        RESULTS: deployWebResults('success'),
        TRAIN_REF: 'refs/heads/main',
    }) === 0,
    'the daily web deploy must proceed when every validation leg succeeded on main'
);
// `unit-coverage` is a fast leg and `e2e` the slow half of the nightly train. Probing
// one of each proves the guard reads its whole needs map rather than a
// favoured entry.
for (const result of ['failure', 'cancelled', 'skipped']) {
    expect(
        workflowShellStatus(deployWebGuardRun, {
            RESULTS: deployWebResults('success', { 'unit-coverage': result }),
            TRAIN_REF: 'refs/heads/main',
        }) !== 0,
        `the daily web deploy must refuse to promote a revision whose unit-coverage leg was ${result}`
    );
}
for (const result of ['failure', 'cancelled', 'skipped']) {
    expect(
        workflowShellStatus(deployWebGuardRun, {
            RESULTS: deployWebResults('success', { e2e: result }),
            TRAIN_REF: 'refs/heads/main',
        }) !== 0,
        `the daily web deploy must refuse to promote a revision whose e2e leg was ${result}`
    );
}
for (const ref of ['refs/heads/agent/2940/daily-train', 'refs/tags/v1.0.0', 'main']) {
    expect(
        workflowShellStatus(deployWebGuardRun, { RESULTS: deployWebResults('success'), TRAIN_REF: ref }) !== 0,
        `the daily web deploy must refuse to promote ${ref}, which is not main`
    );
}

// Entry to the deploy queue is ordered by when each run's validation legs
// finished, and a re-run replays its original run's SHA, so the candidate can
// be a revision main has already moved past in the queue while still
// descending from what production serves. The production-revision step below
// decides on ancestry, not tip equality, and runs inside the same queue.
expect(
    deployWebResolveStep?.id === 'production',
    'the daily web deploy must publish its production-revision decision under a stable step id'
);
expect(
    deployWebResolveStep?.env?.CANDIDATE_REVISION === '${{ github.sha }}',
    'the production-revision step must read the revision this run is about to deploy'
);
expect(
    deployWebResolveStep?.env?.GITHUB_TOKEN === '${{ github.token }}',
    'the production-revision step must authenticate its ancestry comparison with a GitHub token'
);
expect(
    deployWebResolveStep?.env?.VERCEL_TOKEN === '${{ secrets.VERCEL_TOKEN }}' &&
        deployWebResolveStep?.env?.VERCEL_ORG_ID === '${{ secrets.VERCEL_ORG_ID }}' &&
        deployWebResolveStep?.env?.VERCEL_PROJECT_ID === '${{ secrets.VERCEL_PROJECT_ID }}',
    'the production-revision step must authenticate its Vercel query from the environment'
);
expect(
    deployWebResolveStep?.run === 'node scripts/resolveVercelProductionDeployment.ts',
    'the daily deploy train must decide through scripts/resolveVercelProductionDeployment.ts'
);
const credentialCondition = "env.DEPLOY_CREDENTIAL_PRESENT == 'true'";
for (const stepName of [
    'Checkout the validated revision',
    'Enable Corepack',
    'Set up pnpm',
    'Set up Node',
    'Resolve the current production revision',
]) {
    expect(
        stepNamed(deployWeb, stepName)?.if === credentialCondition,
        `${stepName} must not run without the deployment credential`
    );
}
for (const stepName of [
    'Install dependencies',
    'Link the Vercel CLI to the production project',
    'Build the validated revision',
    'Deploy the prebuilt revision',
    'Resolve the aliases of the deployment',
    'Assert cross-origin isolation on the deployment',
]) {
    expect(
        stepNamed(deployWeb, stepName)?.if === `${credentialCondition} && steps.production.outputs.deploy == 'true'`,
        `${stepName} must run only for a candidate production does not already serve`
    );
}
expect(
    deployWebSkipReportStep?.if === `${credentialCondition} && steps.production.outputs.deploy != 'true'`,
    'the daily web deploy must report why nothing was deployed only when credentialed but not deploying'
);
expect(
    deployWebSkipReportStep?.env?.REASON === "${{ steps.production.outputs.reason }}",
    'the skip report must read the decision reason the production-revision step published'
);
// A step-level `if` can skip, and a skipped step fails nothing: the job then
// succeeds having never run the proof. Every step condition in the swept
// workflows must be one of these exact, individually pinned exceptions — the
// shard-failure reporters and blob uploads above, and the deploy legs pinned
// beside their job. An `if` anywhere else retires a proof by flipping the
// condition while every other pin stays green.
const seenAllowedSteps = new Set();
for (const [file, parsed] of [
    ['health-gates.yml', workflow],
    ['validation.yml', validationWorkflow],
    ['nightly.yml', nightly],
    ['quantum-measurements.yml', hostedQuantumMeasurement],
    ['wasm-artifacts.yml', hostedWasm],
    ['desktop-package-smoke.yml', desktopPackageSmoke],
    ['ledger-measurement.yml', ledgerMeasurement],
    ['guest-kernel-cache.yml', guestKernelCache],
]) {
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
        for (const step of job?.steps ?? []) {
            if (step?.if === undefined) {
                continue;
            }
            const label = `${file} job ${id} step ${step?.name ?? '<unnamed>'}`;
            const pin = CONDITIONAL_STEP_ALLOWLIST.find(
                (entry) => entry.workflow === file && entry.job === id && entry.step === step?.name
            );
            expect(pin !== undefined, `${label} must stay unconditional`);
            if (pin !== undefined) {
                expect(step?.if === pin.condition, `${label} must retain its pinned condition`);
                seenAllowedSteps.add(`${file}${id}${step?.name}`);
            }
        }
    }
}
// An allowlist entry that matches no live step is a condition nobody pins any
// more, so the sweep refuses the orphan rather than letting the list rot.
for (const entry of CONDITIONAL_STEP_ALLOWLIST) {
    expect(
        seenAllowedSteps.has(`${entry.workflow}${entry.job}${entry.step}`),
        `${entry.workflow} job ${entry.job} step ${entry.step} must carry its pinned condition`
    );
}
for (const precondition of [
    'VERCEL_TOKEN',
    'VERCEL_ORG_ID',
    'VERCEL_PROJECT_ID',
    'deployment branch policy limited to `main`',
]) {
    expect(
        deployWebArmingReport.includes(precondition),
        `the gated-off report must name every arming precondition, including ${precondition}; the branch policy is what binds a dispatched copy of this workflow, which no in-file condition can`
    );
}

expect(nightlyReport?.name === 'Nightly failure report', 'nightly report job must remain present');
expect(
    nightlyReportCheckout !== undefined,
    'nightly reporter must run inside a real git repository, since a gh build can consult local git for repo resolution even when every invocation already passes --repo'
);
expect(
    nightlyReportCheckout?.uses === nightlyStaticCheckoutUses && nightlyStaticCheckoutUses !== '',
    'nightly reporter checkout must use the same pinned actions/checkout ref as the rest of the nightly workflow'
);
expect(
    nightlyReportCheckout?.with?.['persist-credentials'] === false,
    'nightly reporter checkout must not persist a credential this job never pushes with'
);
expect(
    nightlyReportCheckout?.with?.['sparse-checkout'] === '.github',
    'nightly reporter checkout must stay sparse so it does not pull the ~971 MiB public/samples payload for a job that only needs to file an issue'
);
expect(
    nightlyReportRun.includes('gh issue list --repo "$GITHUB_REPOSITORY"') &&
        nightlyReportRun.includes('gh issue comment "$existing" --repo "$GITHUB_REPOSITORY"') &&
        nightlyReportRun.includes('gh issue create --repo "$GITHUB_REPOSITORY"'),
    'every nightly reporter issue operation must target $GITHUB_REPOSITORY'
);
// The six non-diff-specific proofs Nightly now carries from PR validation,
// pinned against the same commands and shape the validation lane runs.
for (const jobId of ['native-linux', 'native-windows-crate']) {
    expect(
        JSON.stringify(nightly.jobs?.[jobId]) === JSON.stringify(validationWorkflow.jobs?.[jobId]),
        `nightly ${jobId} must copy the complete validation ${jobId} job`
    );
}
const nightlyJobIds = Object.keys(nightly.jobs ?? {});
expect(
    nightlyJobIds.indexOf('native-windows') < nightlyJobIds.indexOf('native-linux') &&
        nightlyJobIds.indexOf('native-linux') < nightlyJobIds.indexOf('native-windows-crate') &&
        nightlyJobIds.indexOf('native-windows-crate') < nightlyJobIds.indexOf('guard-storage-macos') &&
        nightlyJobIds.indexOf('guard-storage-macos') < nightlyJobIds.indexOf('desktop-measure'),
    'nightly native-crate and guard-storage jobs must sit after native-windows and before desktop-measure'
);
const nightlyMacosLint = stepNamed(nightly.jobs?.['native-macos'], 'Lint the native crate');
expect(
    nightlyMacosLint?.run === 'cargo clippy --package sourdaw-native --all-targets --features napi-addon' &&
        nightlyMacosLint?.run ===
            stepNamed(validationWorkflow.jobs?.['native-macos'], 'Lint the native crate')?.run &&
        nightlyMacosLint?.env === undefined &&
        nightlyMacosLint?.if === undefined &&
        nightlyMacosLint?.['continue-on-error'] === undefined,
    'nightly native-macos must run the PR native-crate clippy command without absent cache env or softening'
);
const nightlyWindowsAudioLint = stepNamed(nightly.jobs?.['native-windows'], 'Lint the Windows audio crates');
const nightlyWindowsPluginHostTest = stepNamed(nightly.jobs?.['native-windows'], 'Test the plugin host crate');
expect(
    nightlyWindowsAudioLint?.run ===
        'cargo clippy --package daw-engine --package daw-plugin-host --package sourdaw-harness-fx --all-targets --all-features' &&
        nightlyWindowsAudioLint?.run ===
            stepNamed(validationWorkflow.jobs?.['native-windows'], 'Lint the Windows audio crates')?.run &&
        nightlyWindowsPluginHostTest?.run === 'cargo test --locked --package daw-plugin-host --all-features' &&
        nightlyWindowsPluginHostTest?.run ===
            stepNamed(validationWorkflow.jobs?.['native-windows'], 'Test the plugin host crate')?.run &&
        nightlyWindowsAudioLint?.env === undefined &&
        nightlyWindowsPluginHostTest?.env === undefined &&
        nightlyWindowsAudioLint?.if === undefined &&
        nightlyWindowsPluginHostTest?.if === undefined &&
        nightlyWindowsAudioLint?.['continue-on-error'] === undefined &&
        nightlyWindowsPluginHostTest?.['continue-on-error'] === undefined &&
        !JSON.stringify(nightly.jobs?.['native-windows'] ?? {}).includes('cargo-index'),
    'nightly native-windows must run the PR Windows clippy and plugin-host test commands without absent cache env or softening'
);
const nightlyStatic = nightly.jobs?.static;
const nightlyStaticStepNames = (nightlyStatic?.steps ?? []).map((step) => step?.name);
const artifactFreshnessIndex = nightlyStaticStepNames.indexOf('Artifact freshness');
expect(
    artifactFreshnessIndex >= 0 &&
        nightlyStaticStepNames[artifactFreshnessIndex + 1] === 'Hosted installer systemd proof' &&
        nightlyStaticStepNames[artifactFreshnessIndex + 2] === 'Resolve the Nightly size baseline base' &&
        nightlyStaticStepNames[artifactFreshnessIndex + 3] === 'Size baseline only shrinks',
    'nightly static must run the systemd proof then the size baseline base preflight then the size baseline'
);
const nightlySystemdProof = stepNamed(nightlyStatic, 'Hosted installer systemd proof');
expect(
    nightlySystemdProof?.run === 'pnpm test:run scripts/__tests__/hostedAptInstall.spec.ts --maxWorkers=2' &&
        nightlySystemdProof?.env?.SOURDAW_SYSTEMD_TESTS === '1' &&
        Object.keys(nightlySystemdProof?.env ?? {}).length === 1 &&
        nightlySystemdProof?.if === undefined &&
        nightlySystemdProof?.['continue-on-error'] === undefined,
    'nightly static must run the hosted installer systemd proof with the PR env and command'
);
const nightlySizeBaselineBase = stepNamed(nightlyStatic, 'Resolve the Nightly size baseline base');
const nightlySizeBaselineBaseRun = [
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
    "printf 'base=%s\\n' \"$base\" >> \"$GITHUB_OUTPUT\"",
    '',
].join('\n');
expect(
    nightlySizeBaselineBase?.id === 'size-baseline-base' &&
        nightlySizeBaselineBase?.run === nightlySizeBaselineBaseRun &&
        nightlySizeBaselineBase?.if === undefined &&
        nightlySizeBaselineBase?.['continue-on-error'] === undefined,
    'nightly static must resolve the size baseline base with the exact pinned preflight run'
);
const nightlySizeBaseline = stepNamed(nightlyStatic, 'Size baseline only shrinks');
expect(
    nightlySizeBaseline?.run === 'node scripts/checkSizeBaselineShrinks.ts' &&
        nightlySizeBaseline?.run === stepNamed(staticJob, 'Size baseline only shrinks')?.run &&
        nightlySizeBaseline?.env?.SOURDAW_SIZE_BASELINE_BASE ===
            '${{ steps.size-baseline-base.outputs.base }}' &&
        Object.keys(nightlySizeBaseline?.env ?? {}).length === 1 &&
        nightlySizeBaseline?.if === undefined &&
        nightlySizeBaseline?.['continue-on-error'] === undefined &&
        stepNamed(nightlyStatic, 'Checkout')?.with?.['fetch-depth'] === 0,
    'nightly static must run the PR size baseline command after a full-history checkout'
);
const nightlyReportNeeds = nightlyReport?.needs ?? [];
const reportNativeWindowsIndex = nightlyReportNeeds.indexOf('native-windows');
expect(
    nightlyReportNeeds[reportNativeWindowsIndex + 1] === 'native-linux' &&
        nightlyReportNeeds[reportNativeWindowsIndex + 2] === 'native-windows-crate' &&
        nightlyReportNeeds[reportNativeWindowsIndex + 3] === 'guard-storage-macos',
    'nightly-report must need both native-crate jobs and guard-storage-macos directly after native-windows'
);
expect(
    !deployWebNeeds.includes('native-linux') &&
        !deployWebNeeds.includes('native-windows-crate') &&
        !deployWebNeeds.includes('guard-storage-macos'),
    'deploy-web must not wait on the desktop native-crate legs or guard-storage-macos'
);

const maliciousHelperMarker = `${process.env.TEST_TEMP_ROOT}/pr-owned-helper-invoked.log`;
const workflowCommandLog = `${process.env.TEST_TEMP_ROOT}/workflow-secret-scan.log`;
writeFileSync(workflowCommandLog, '');
const nightlyIssueLog = `${process.env.TEST_TEMP_ROOT}/nightly-issue.log`;
const fixtureRepository = `fixture-owner-${process.pid}/fixture-repository`;
const nightlyReportEnv = {
    GITHUB_REPOSITORY: fixtureRepository,
    GH_ISSUE_LOG: nightlyIssueLog,
    PATH: `${process.env.FAKE_BIN}:${process.env.PATH}`,
    RESULTS: '{"static":{"result":"failure"},"lint":{"result":"success"}}',
    RUN_URL: 'nightly-run-123',
};
writeFileSync(nightlyIssueLog, '');
runWorkflowShell('nightly report existing issue', nightlyReportRun, { ...nightlyReportEnv, GH_ISSUE_MODE: 'existing' });
const existingIssueCommands = readFileSync(nightlyIssueLog, 'utf8').trim().split('\n');
expect(existingIssueCommands.some((command) => command.startsWith('issue list ') && command.includes(`--repo ${fixtureRepository}`)), 'existing path must list issues in the repository');
expect(existingIssueCommands.some((command) => command.startsWith('issue comment 42 ') && command.includes(`--repo ${fixtureRepository}`)), 'existing path must comment on the existing issue in the repository');
expect(!existingIssueCommands.some((command) => command.startsWith('issue create ')), 'existing path must not create an issue');
writeFileSync(nightlyIssueLog, '');
runWorkflowShell('nightly report missing issue', nightlyReportRun, { ...nightlyReportEnv, GH_ISSUE_MODE: 'none' });
const missingIssueCommands = readFileSync(nightlyIssueLog, 'utf8').trim().split('\n');
expect(missingIssueCommands.some((command) => command.startsWith('issue list ') && command.includes(`--repo ${fixtureRepository}`)), 'missing path must list issues in the repository');
expect(missingIssueCommands.some((command) => command.startsWith('issue create ') && command.includes(`--repo ${fixtureRepository}`)), 'missing path must create an issue in the repository');
expect(!missingIssueCommands.some((command) => command.includes('status:ready')), 'nightly reporter must not use the retired status:ready label');
expect(
    missingIssueCommands.some((command) => command === `api --method PATCH repos/${fixtureRepository}/issues/43 -f status=Todo`),
    'missing path must set the new issue native status to Todo'
);
expect(!missingIssueCommands.some((command) => command.startsWith('issue comment ')), 'missing path must not comment on an issue');
const failedNativeStatus = workflowShellStatus(nightlyReportRun, {
    ...nightlyReportEnv,
    GH_ISSUE_MODE: 'none',
    FAKE_NATIVE_STATUS_FAIL: '1',
});
expect(failedNativeStatus !== 0, 'nightly reporter must fail when the native status write fails');
const workflowShellEnv = {
    GITHUB_WORKSPACE: process.env.TEST_TEMP_ROOT,
    RUNNER_TEMP: `${process.env.TEST_TEMP_ROOT}/workflow-runner`,
    PATH: `${process.env.FAKE_BIN}:${process.env.PATH}`,
    COMMAND_LOG: workflowCommandLog,
    GITLEAKS_VERSION: '8.30.1',
    GITLEAKS_SHA256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb',
    MALICIOUS_HELPER_MARKER: maliciousHelperMarker,
};
runWorkflowShell('positive control', positiveControlRun, {
    ...workflowShellEnv,
    GITLEAKS_EXPECTED_LEAK_EXIT_CODE: '79',
    FAKE_GITLEAKS_STATUS: '79',
});
runWorkflowShell('secret scan', secretScanRun, { ...workflowShellEnv, FAKE_GITLEAKS_STATUS: '0' });
expect(!existsSync(maliciousHelperMarker), 'PR-owned target helper must not influence either scanner invocation');
const workflowGitleaksCommands = readFileSync(workflowCommandLog, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('gitleaks git '));
const trustedGitleaksPrefix = `gitleaks git --config ${process.env.TEST_TEMP_ROOT}/trusted-scanner/.gitleaks.toml --gitleaks-ignore-path ${process.env.TEST_TEMP_ROOT}/trusted-scanner/.gitleaksignore --ignore-gitleaks-allow --no-banner --no-color --redact=100 --verbose`;
expect(
    workflowGitleaksCommands.some(
        (command) =>
            command.startsWith(`${trustedGitleaksPrefix} --exit-code=79 --log-opts=--all `) &&
            command.includes('/gitleaks-positive-control.') &&
            command.endsWith('/.git')
    ),
    'positive control must use trusted config and ignore inputs while scanning the fixture Git database'
);
expect(
    workflowGitleaksCommands.includes(
        `${trustedGitleaksPrefix} --exit-code=1 --log-opts=--all ${process.env.TEST_TEMP_ROOT}/scan-target/.git`
    ),
    'actual scan must use trusted config and exclude target-controlled config files from the scanner source path'
);

if (failures.length > 0) {
    for (const failure of failures) {
        console.error(`workflow secret scan contract failed: ${failure}`);
    }
    process.exit(1);
}

console.log('workflow secret scan contract: PASS');
NODE

gitleaks_version=8.30.1
gitleaks_sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
gitleaks_url="https://github.com/gitleaks/gitleaks/releases/download/v${gitleaks_version}/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_target="$temp_root/gitleaks-target"
mkdir -p "$gitleaks_target"

gitleaks_runner_temp="$temp_root/gitleaks-runner"
mkdir -p "$gitleaks_runner_temp"
gitleaks_archive="$gitleaks_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_dir="$gitleaks_runner_temp/gitleaks-${gitleaks_version}"
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-success.log" \
    RUNNER_TEMP="$gitleaks_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $gitleaks_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $gitleaks_archive" \
    "tar -xzf $gitleaks_archive -C $gitleaks_dir gitleaks" \
    "gitleaks git --config $temp_root/.gitleaks.toml --gitleaks-ignore-path $temp_root/.gitleaksignore --ignore-gitleaks-allow --no-banner --no-color --redact=100 --verbose --exit-code=1 --log-opts=--all $gitleaks_target" \
    > "$temp_root/expected-gitleaks-success.log"
diff -u "$temp_root/expected-gitleaks-success.log" "$temp_root/gitleaks-success.log"

gitleaks_override_runner_temp="$temp_root/gitleaks-override-runner"
mkdir -p "$gitleaks_override_runner_temp"
gitleaks_override_archive="$gitleaks_override_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
gitleaks_override_dir="$gitleaks_override_runner_temp/gitleaks-${gitleaks_version}"
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-override.log" \
    RUNNER_TEMP="$gitleaks_override_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    GITLEAKS_EXIT_CODE=79 \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $gitleaks_override_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $gitleaks_override_archive" \
    "tar -xzf $gitleaks_override_archive -C $gitleaks_override_dir gitleaks" \
    "gitleaks git --config $temp_root/.gitleaks.toml --gitleaks-ignore-path $temp_root/.gitleaksignore --ignore-gitleaks-allow --no-banner --no-color --redact=100 --verbose --exit-code=79 --log-opts=--all $gitleaks_target" \
    > "$temp_root/expected-gitleaks-override.log"
diff -u "$temp_root/expected-gitleaks-override.log" "$temp_root/gitleaks-override.log"

bad_checksum_runner_temp="$temp_root/gitleaks-bad-checksum-runner"
mkdir -p "$bad_checksum_runner_temp"
bad_checksum_archive="$bad_checksum_runner_temp/gitleaks_${gitleaks_version}_linux_x64.tar.gz"
set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/gitleaks-bad-checksum.log" \
    RUNNER_TEMP="$bad_checksum_runner_temp" \
    GITLEAKS_VERSION="$gitleaks_version" \
    GITLEAKS_SHA256="$gitleaks_sha256" \
    FAKE_SHA256SUM_STATUS=44 \
    sh "$temp_root/scripts/run-gitleaks-history-scan.sh" "$gitleaks_target" >/dev/null 2>&1
bad_checksum_status=$?
set -e
test "$bad_checksum_status" -eq 44
printf '%s\n' \
    "curl --fail --location --proto =https --tlsv1.2 --silent --show-error --retry 3 --retry-max-time 120 --connect-timeout 10 --max-time 60 --output $bad_checksum_archive $gitleaks_url" \
    'sha256sum --check --status' \
    "sha256sum stdin: $gitleaks_sha256  $bad_checksum_archive" \
    > "$temp_root/expected-gitleaks-bad-checksum.log"
diff -u "$temp_root/expected-gitleaks-bad-checksum.log" "$temp_root/gitleaks-bad-checksum.log"

# The isolation grader the daily web train runs after it deploys. The whole
# point of the check is which response it grades and which it refuses, so it is
# executed here against a fake curl answering fixture responses per hostname —
# real `curl --head` framing, CRLF line endings and all — rather than read for
# substrings.
isolation_bin="$temp_root/bin-isolation"
isolation_responses="$temp_root/isolation-responses"
mkdir -p "$isolation_bin" "$isolation_responses"
cat > "$isolation_bin/curl" <<'SH'
#!/bin/sh
set -eu
url=
for argument in "$@"; do
    case "$argument" in
        https://*)
            url=$argument
            ;;
    esac
done
host=${url#https://}
host=${host%/}
if [ ! -f "$ISOLATION_RESPONSES/$host" ]; then
    printf 'no fixture response for %s\n' "$host" >&2
    exit 6
fi
cat "$ISOLATION_RESPONSES/$host"
SH
chmod +x "$isolation_bin/curl"

write_isolation_response() {
    response_host=$1
    shift
    : > "$isolation_responses/$response_host"
    for response_line in "$@"; do
        printf '%s\r\n' "$response_line" >> "$isolation_responses/$response_host"
    done
    printf '\r\n' >> "$isolation_responses/$response_host"
}

write_isolation_response 'restricted.vercel.app' \
    'HTTP/2 302 ' \
    'location: https://vercel.com/sso-api?url=https%3A%2F%2Frestricted.vercel.app%2F' \
    'content-length: 0'
write_isolation_response 'also-restricted.vercel.app' \
    'HTTP/2 302 ' \
    'location: https://vercel.com/sso-api?url=https%3A%2F%2Falso-restricted.vercel.app%2F' \
    'content-length: 0'
write_isolation_response 'app.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin' \
    'cross-origin-embedder-policy: require-corp'
write_isolation_response 'no-coep.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin'
# `same-origin-allow-popups` contains `same-origin` and is not cross-origin
# isolated: the whole reason both header matches are anchored to the line.
write_isolation_response 'popups.sourdaw.studio' \
    'HTTP/2 200 ' \
    'content-type: text/html; charset=utf-8' \
    'cross-origin-opener-policy: same-origin-allow-popups' \
    'cross-origin-embedder-policy: require-corp'
# A redirect that is not the Vercel Authentication one is not a reason to skip
# a domain: it is a domain that did not answer, and the run fails on it. The
# location is on vercel.com but is not `/sso-api`, so a skip condition widened
# to the host alone would wrongly pass this domain over.
write_isolation_response 'moved.sourdaw.studio' \
    'HTTP/2 301 ' \
    'location: https://vercel.com/login' \
    'content-length: 0'

run_isolation_case() {
    isolation_case=$1
    isolation_aliases=$2
    set +e
    PATH="$isolation_bin:$PATH" \
        ISOLATION_RESPONSES="$isolation_responses" \
        RUNNER_TEMP="$temp_root/isolation-runner-$isolation_case" \
        ALIASES="$isolation_aliases" \
        sh "$temp_root/scripts/assert-deployment-isolation.sh" \
        > "$temp_root/isolation-$isolation_case.out" 2>&1
    isolation_status=$?
    set -e
}

run_isolation_case skipped-then-graded 'restricted.vercel.app app.sourdaw.studio'
isolation_skipped_then_graded_status=$isolation_status
test "$isolation_skipped_then_graded_status" -eq 0
grep -qF 'https://restricted.vercel.app/ is behind Vercel Authentication; not a public production domain' \
    "$temp_root/isolation-skipped-then-graded.out"
grep -qF 'https://app.sourdaw.studio/ is cross-origin isolated' "$temp_root/isolation-skipped-then-graded.out"

run_isolation_case all-restricted 'restricted.vercel.app also-restricted.vercel.app'
isolation_all_restricted_status=$isolation_status
test "$isolation_all_restricted_status" -eq 1
grep -qF 'no public production domain answered for this deployment' "$temp_root/isolation-all-restricted.out"
if grep -qF 'is cross-origin isolated' "$temp_root/isolation-all-restricted.out"; then
    printf 'a run in which every alias was restricted must grade no domain\n' >&2
    exit 1
fi

run_isolation_case missing-coep 'no-coep.sourdaw.studio'
isolation_missing_coep_status=$isolation_status
test "$isolation_missing_coep_status" -eq 1
grep -qF 'https://no-coep.sourdaw.studio/ is missing cross-origin-embedder-policy: require-corp' \
    "$temp_root/isolation-missing-coep.out"

run_isolation_case allow-popups 'popups.sourdaw.studio'
isolation_allow_popups_status=$isolation_status
test "$isolation_allow_popups_status" -eq 1
grep -qF 'https://popups.sourdaw.studio/ is missing cross-origin-opener-policy: same-origin' \
    "$temp_root/isolation-allow-popups.out"

run_isolation_case foreign-redirect 'moved.sourdaw.studio'
isolation_foreign_redirect_status=$isolation_status
test "$isolation_foreign_redirect_status" -eq 1
grep -qF 'https://moved.sourdaw.studio/ answered 301' "$temp_root/isolation-foreign-redirect.out"

set +e
PATH="$isolation_bin:$PATH" \
    ISOLATION_RESPONSES="$isolation_responses" \
    RUNNER_TEMP="$temp_root/isolation-runner-unset" \
    sh "$temp_root/scripts/assert-deployment-isolation.sh" > "$temp_root/isolation-unset.out" 2>&1
isolation_unset_status=$?
set -e
test "$isolation_unset_status" -ne 0
grep -qF 'ALIASES must be set to the public production aliases to grade' "$temp_root/isolation-unset.out"

# A PATH that has no cargo at all, used to prove the Rust gate's missing
# toolchain precondition. `sh` and `dirname` are the only external commands
# needed to reach the precondition, so they are the only ones linked in.
no_cargo_bin="$temp_root/bin-no-cargo"
mkdir -p "$no_cargo_bin"
ln -s "$(command -v sh)" "$no_cargo_bin/sh"
ln -s "$(command -v dirname)" "$no_cargo_bin/dirname"

# The collaboration server gate, swept since #3516 split it out of the shared
# script: the dependency precondition fires before any build, the success path
# runs exactly the server test and build, and a server test failure propagates
# npm's own exit code.
set +e
server_output=$(PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-missing.log" \
    FAKE_SERVER_DEPS=missing \
    sh "$temp_root/scripts/health-gates-server.sh" 2>&1)
server_status=$?
set -e
test "$server_status" -eq 1
case "$server_output" in
    *'run: npm --prefix server ci'*) ;;
    *) exit 1 ;;
esac
printf '%s\n' 'npm --prefix server ls --depth=0 --silent --include=dev' > "$temp_root/expected-server-missing.log"
diff -u "$temp_root/expected-server-missing.log" "$temp_root/server-missing.log"

PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-success.log" \
    NODE_ENV=production \
    npm_config_omit=dev \
    sh "$temp_root/scripts/health-gates-server.sh" >/dev/null
printf '%s\n' \
    'npm --prefix server ls --depth=0 --silent --include=dev' \
    'npm test' \
    'npm run build' \
    > "$temp_root/expected-server-success.log"
diff -u "$temp_root/expected-server-success.log" "$temp_root/server-success.log"

set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/server-test-failure.log" \
    FAKE_SERVER_TEST_STATUS=23 \
    sh "$temp_root/scripts/health-gates-server.sh" >/dev/null 2>&1
server_test_status=$?
set -e
test "$server_test_status" -eq 23
printf '%s\n' \
    'npm --prefix server ls --depth=0 --silent --include=dev' \
    'npm test' \
    > "$temp_root/expected-server-test-failure.log"
diff -u "$temp_root/expected-server-test-failure.log" "$temp_root/server-test-failure.log"

# The Rust workspace gate carries the toolchain precondition the split moved
# out of the server script. The no-cargo PATH proves it fails in seconds, and
# the still-empty command log proves no build command ran before it.
: > "$temp_root/no-cargo.log"
set +e
no_cargo_output=$(PATH="$no_cargo_bin" \
    COMMAND_LOG="$temp_root/no-cargo.log" \
    sh "$temp_root/scripts/health-gates-rust.sh" 2>&1)
no_cargo_status=$?
set -e
test "$no_cargo_status" -eq 1
case "$no_cargo_output" in
    *'error: cargo is not on PATH'*) ;;
    *) exit 1 ;;
esac
: > "$temp_root/expected-no-cargo.log"
diff -u "$temp_root/expected-no-cargo.log" "$temp_root/no-cargo.log"

PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-success.log" \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    'rustup target add wasm32-unknown-unknown' \
    'cargo clippy --target wasm32-unknown-unknown --package daw-dsp --package proof-chamber --package scoring --package daw-wasm-decoder --all-features' \
    'cargo test --workspace --exclude sourdaw-native --all-features' \
    > "$temp_root/expected-rust-success.log"
diff -u "$temp_root/expected-rust-success.log" "$temp_root/rust-success.log"

# A failing Rust workspace must fail the gate with cargo's own exit code, and
# must stop before the remaining legs run.
set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-clippy-failure.log" \
    FAKE_CARGO_CLIPPY_STATUS=101 \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null 2>&1
rust_clippy_status=$?
set -e
test "$rust_clippy_status" -eq 101
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    > "$temp_root/expected-rust-clippy-failure.log"
diff -u "$temp_root/expected-rust-clippy-failure.log" "$temp_root/rust-clippy-failure.log"

set +e
PATH="$fake_bin:$PATH" \
    COMMAND_LOG="$temp_root/rust-test-failure.log" \
    FAKE_CARGO_TEST_STATUS=134 \
    sh "$temp_root/scripts/health-gates-rust.sh" >/dev/null 2>&1
rust_test_status=$?
set -e
test "$rust_test_status" -eq 134
printf '%s\n' \
    'cargo fmt --all --check' \
    'cargo clippy --workspace --exclude sourdaw-native --all-targets --all-features' \
    'rustup target add wasm32-unknown-unknown' \
    'cargo clippy --target wasm32-unknown-unknown --package daw-dsp --package proof-chamber --package scoring --package daw-wasm-decoder --all-features' \
    'cargo test --workspace --exclude sourdaw-native --all-features' \
    > "$temp_root/expected-rust-test-failure.log"
diff -u "$temp_root/expected-rust-test-failure.log" "$temp_root/rust-test-failure.log"

printf '%s\n' \
    "missing server dependencies exit: $server_status" \
    'collaboration server dependency check and build sequence: PASS' \
    "server test failure exit: $server_test_status" \
    "missing cargo exit: $no_cargo_status" \
    'rust workspace fmt, clippy and test sequence: PASS' \
    "cargo clippy failure exit: $rust_clippy_status" \
    "cargo test failure exit (SIGABRT): $rust_test_status" \
    'gitleaks helper scan argv: PASS' \
    "gitleaks helper bad checksum exit: $bad_checksum_status" \
    'gitleaks helper bad checksum stops before extract/scan: PASS' \
    "isolation grader skipped-then-graded exit: $isolation_skipped_then_graded_status" \
    "isolation grader all-restricted exit: $isolation_all_restricted_status" \
    "isolation grader missing-COEP exit: $isolation_missing_coep_status" \
    "isolation grader same-origin-allow-popups exit: $isolation_allow_popups_status" \
    "isolation grader foreign-redirect exit: $isolation_foreign_redirect_status" \
    "isolation grader unset ALIASES exit: $isolation_unset_status" \
    'rust workspace gate failure propagation: PASS'
