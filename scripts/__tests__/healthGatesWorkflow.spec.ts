import { spawn, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';

import { assertDeployWebBuildRun, assertDeployWebJobNoVercelPull } from '../deployWebWorkflowContract.ts';
import {
    assertRegisteredWorkflowInventory,
    HEALTH_GATE_WORKFLOW_FILES,
    parseHealthGateWorkflows,
    type WorkflowSnapshot,
} from '../healthGateWorkflowContract.ts';
import {
    assertLedgerMeasurementOutsideGate,
    assertLedgerMeasurementWorkflow,
    assertSetupPnpmActionCacheFree,
} from '../ledgerMeasurementWorkflowContract.ts';
import { AFFECTED_UNIT_RUNNER_TIMEOUT_MS } from '../prAffectedUnitExecute.ts';
import { assertPullRequestGateWorkflows } from '../pullRequestGateWorkflowContract.ts';
import { UNIT_SHARD_EXCLUDED_SPECS } from '../vitestUnitShardExclusions.ts';
import { wasmFreshnessTriggerPaths } from '../wasmFreshness.ts';
import {
    assertCredentiallessCheckouts,
    assertJobEnvironments,
    assertJobLevelPermissions,
    assertPinnedActions,
    assertRequiredCheckNameExclusive,
    assertSecretReferences,
    assertWorkflowSecuritySurface,
    CREDENTIALLESS_CHECKOUTS,
    isRepositoryLocalRef,
    JOB_ENVIRONMENT_PINS,
    JOB_NAME_EXPRESSION_PINS,
    JOB_PERMISSION_PINS,
    SECRET_REFERENCE_PINS,
} from '../workflowSecuritySurfaceContract.ts';

import { hasLiveMember, killGroup, spawnBoundedSync } from './helpers/boundedProcessTree.ts';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDirectory, '../..');
const SPAWN_CEILING_MS = 10_000;
// The trusted delivery guard's restricted PATH omits standard system tool directories.
const runnerEnvironment = {
    ...process.env,
    PATH: [process.env.PATH, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':'),
};
const PINNED_ACTION_REF = /^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/;

const WORKFLOW_PERMISSION_PINS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    'health-gates.yml': { contents: 'read', 'pull-requests': 'read' },
    'validation.yml': { contents: 'read', 'pull-requests': 'read' },
    'nightly.yml': { contents: 'read' },
    'nightly-evidence-report.yml': {},
    'cargo-dependency-seed.yml': { contents: 'read' },
    'guest-kernel-cache.yml': { contents: 'read' },
    'ledger-measurement.yml': { contents: 'read' },
    'soak.yml': { contents: 'read' },
};

const CONTINUE_ON_ERROR_STEP_ALLOWLIST = new Set<string>([
    'health-gates.yml:preflight:Checkout',
    'health-gates.yml:scope:Checkout',
    'validation.yml:decide:Filter changed paths',
    'validation.yml:static:Checkout',
    'validation.yml:wasm-freshness:Checkout',
    'validation.yml:static:List surviving processes',
    'validation.yml:lint:Checkout',
    'validation.yml:lint:Start checkout observation',
    'validation.yml:lint:Report checkout observation',
    'validation.yml:boundaries:Checkout',
    'validation.yml:affected-unit-plan:Checkout',
    'validation.yml:affected-unit:Checkout',
    'validation.yml:rust:Checkout',
    'validation.yml:native-linux:Checkout',
    'validation.yml:pr-secrets:Checkout trusted scanner',
    'validation.yml:pr-secrets:Checkout scan target',
    'validation.yml:pr-secrets:Fetch immutable base SHA',
    'nightly.yml:desktop-measure:Capture the Fermenter build receipt',
    'nightly.yml:desktop-measure:Prove Fermenter in the packaged app',
    'nightly.yml:desktop-measure:Upload the Fermenter proof record',
    'nightly.yml:desktop-measure:Prove premium editor mounts in the packaged app',
    'nightly.yml:desktop-measure:Upload the premium editor proof record',
    'nightly.yml:desktop-measure:Prove premium editor workspace in the packaged app',
    'nightly.yml:desktop-measure:Upload the premium editor workspace proof record',
    'nightly.yml:desktop-measure:Observe Grand Boule output audition in the packaged app',
    'nightly.yml:desktop-measure:Upload the Grand Boule output audition record',
    'nightly.yml:desktop-measure:Compare the Grand Boule BlackHole capture buffer',
    'nightly.yml:desktop-measure:Upload the Grand Boule buffer comparison record',
    'nightly.yml:desktop-measure:Observe Crumbs Sampler in the packaged app',
    'nightly.yml:desktop-measure:Upload the Crumbs Sampler record',
    'nightly.yml:desktop-measure:Diagnose the Grand Boule reference across Core Audio',
    'nightly.yml:desktop-measure:Upload the Grand Boule reference witness record',
]);

type JsonObject = Record<string, unknown>;
type LocalActionEntry = { file: string; document: JsonObject };

function toObject(value: unknown, label: string): JsonObject {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a mapping`);
    }
    return Object.fromEntries(Object.entries(value));
}

function toArray(value: unknown, label: string): unknown[] {
    if (!Array.isArray(value)) {
        throw new TypeError(`${label} must be an array`);
    }
    return value;
}

function assertLowSpeedGitEnv(envValue: unknown, label: string): void {
    const env = toObject(envValue, `${label} env`);
    if (env.GIT_CONFIG_COUNT !== '2') {
        throw new Error(`${label} must set GIT_CONFIG_COUNT to "2"`);
    }
    const gitConfig = new Map<string, string>();
    for (const index of ['0', '1']) {
        const key = env[`GIT_CONFIG_KEY_${index}`];
        const value = env[`GIT_CONFIG_VALUE_${index}`];
        if (typeof key !== 'string' || typeof value !== 'string') {
            throw new TypeError(`${label} GIT_CONFIG entry ${index} must be strings`);
        }
        gitConfig.set(key, value);
    }
    if (gitConfig.get('http.lowSpeedLimit') !== '1000' || gitConfig.get('http.lowSpeedTime') !== '60') {
        throw new Error(`${label} must abort low-speed fetches (1000 bytes/s for 60s)`);
    }
}

function exerciseCheckoutFixture(directory: string, report: () => void, exercise: () => void): void {
    const observer = join(directory, 'lint-checkout-observation');
    const failures: unknown[] = [];
    try {
        exercise();
    } catch (error) {
        failures.push(error);
    } finally {
        try {
            if (existsSync(observer)) {
                writeFileSync(join(observer, 'stop'), '');
                report();
                if (!existsSync(join(observer, 'done'))) {
                    failures.push(new Error('observer did not stop; fixture retained'));
                } else {
                    rmSync(directory, { recursive: true, force: true });
                }
            } else {
                rmSync(directory, { recursive: true, force: true });
            }
        } catch (error) {
            failures.push(error);
        }
    }
    if (failures.length === 1) {
        throw failures[0];
    }
    if (failures.length > 1) {
        throw new AggregateError(failures, 'observer fixture and cleanup failed');
    }
}

function cloneWorkflows(workflows: WorkflowSnapshot): WorkflowSnapshot {
    return toObject(structuredClone(workflows), 'cloned workflows');
}

function listLocalCompositeActions(root: string): LocalActionEntry[] {
    const actionsDir = join(root, '.github/actions');
    if (!existsSync(actionsDir)) {
        return [];
    }
    const entries: LocalActionEntry[] = [];
    const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (entry.name === 'node_modules') {
                    continue;
                }
                walk(join(directory, entry.name));
                continue;
            }
            if (entry.name !== 'action.yml' && entry.name !== 'action.yaml') {
                continue;
            }
            const actionPath = join(directory, entry.name);
            const relPath = relative(root, actionPath).split('\\').join('/');
            const parsed = parseDocument(readFileSync(actionPath, 'utf8'));
            if (parsed.errors.length > 0) {
                throw new Error(
                    `${relPath} is invalid YAML: ${parsed.errors.map((error) => error.message).join('; ')}`
                );
            }
            entries.push({
                file: relPath,
                document: toObject(parsed.toJS(), relPath),
            });
        }
    };
    walk(actionsDir);
    return entries.sort((left, right) => left.file.localeCompare(right.file));
}

function compositeActionSteps(file: string, document: JsonObject): unknown[] {
    const runs = toObject(document.runs, `${file} runs`);
    if (runs.using === 'composite') {
        return toArray(runs.steps, `${file} runs.steps`);
    }
    return Array.isArray(runs.steps) ? runs.steps : [];
}

function assertLocalCompositeActionsPinned(actions: readonly LocalActionEntry[], repoRoot: string): void {
    const canonicalRepoRoot = realpathSync(repoRoot);
    for (const { file, document } of actions) {
        const steps = compositeActionSteps(file, document);
        for (const [index, rawStep] of steps.entries()) {
            const step = toObject(rawStep, `${file} step ${String(index)}`);
            const uses = step.uses;
            if (uses === undefined) {
                continue;
            }
            const valid =
                typeof uses === 'string' &&
                (isRepositoryLocalRef(uses, canonicalRepoRoot) || PINNED_ACTION_REF.test(uses));
            if (!valid) {
                throw new Error(
                    `${file} step ${String(index)} must pin ${JSON.stringify(uses)} to a full commit SHA or in-repo ./ path`
                );
            }
        }
    }
}

function assertExplicitLeastPrivilegePermissions(workflows: WorkflowSnapshot): void {
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const workflow = toObject(workflows[file], file);
        const expected = WORKFLOW_PERMISSION_PINS[file];
        if (JSON.stringify(workflow.permissions) !== JSON.stringify(expected)) {
            throw new Error(
                `${file} top-level permissions must equal ${JSON.stringify(expected)}, got ${JSON.stringify(workflow.permissions)}`
            );
        }
    }
}

function isAllowedContinueOnErrorStep(file: string, jobId: string, step: JsonObject): boolean {
    if (step.name === 'Set up Node') {
        return true;
    }
    if (typeof step.name !== 'string') {
        return false;
    }
    return CONTINUE_ON_ERROR_STEP_ALLOWLIST.has(`${file}:${jobId}:${step.name}`);
}

function assertNoContinueOnError(workflows: WorkflowSnapshot, actions: readonly LocalActionEntry[]): void {
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const workflow = toObject(workflows[file], file);
        const jobs = toObject(workflow.jobs, `${file} jobs`);
        for (const [jobId, rawJob] of Object.entries(jobs)) {
            const job = toObject(rawJob, `${file} job ${jobId}`);
            if (job['continue-on-error'] !== undefined && job['continue-on-error'] !== false) {
                throw new Error(`${file} job ${jobId} must not set continue-on-error`);
            }
            const steps = Array.isArray(job.steps) ? job.steps : [];
            for (const [index, rawStep] of steps.entries()) {
                const step = toObject(rawStep, `${file} job ${jobId} step ${String(index)}`);
                if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
                    if (isAllowedContinueOnErrorStep(file, jobId, step)) {
                        continue;
                    }
                    const stepLabel = typeof step.name === 'string' ? step.name : `step ${String(index)}`;
                    throw new Error(`${file} job ${jobId} (${stepLabel}) must not set continue-on-error`);
                }
            }
        }
    }
    for (const { file, document } of actions) {
        const steps = compositeActionSteps(file, document);
        for (const [index, rawStep] of steps.entries()) {
            const step = toObject(rawStep, `${file} step ${String(index)}`);
            if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
                throw new Error(`${file} step ${String(index)} must not set continue-on-error`);
            }
        }
    }
}

function assertValidationGateSummary(validationWorkflow: unknown): string {
    const workflow = toObject(validationWorkflow, 'validation.yml');
    const jobs = toObject(workflow.jobs, 'validation.yml jobs');
    const gate = toObject(jobs['validation-gate'], 'validation.yml validation-gate');
    if (gate.if !== '${{ !cancelled() }}') {
        throw new Error('validation.yml validation-gate must run with if: ${{ !cancelled() }}');
    }
    const needs = toArray(gate.needs, 'validation.yml validation-gate needs');
    for (const jobId of Object.keys(jobs)) {
        if (jobId === 'validation-gate') {
            continue;
        }
        if (!needs.includes(jobId)) {
            throw new Error(`validation.yml validation-gate must require ${jobId}`);
        }
    }
    const steps = toArray(gate.steps, 'validation.yml validation-gate steps').map((step) =>
        toObject(step, 'validation-gate step')
    );
    const gateStep = steps.find((step) => step.name === 'Require selected validation jobs to succeed');
    if (!gateStep) {
        throw new Error('validation.yml validation-gate must define Require selected validation jobs to succeed');
    }
    if (gateStep.if !== '${{ !cancelled() }}' || gateStep['continue-on-error'] !== undefined) {
        throw new Error('validation.yml validation-gate step must be blocking and run unless cancelled');
    }
    const env = toObject(gateStep.env, 'validation-gate step env');
    if (env.RESULTS !== '${{ toJSON(needs) }}' || env.PULL_REQUEST !== '${{ github.event.pull_request != null }}') {
        throw new Error('validation.yml validation-gate step must bind RESULTS and PULL_REQUEST');
    }
    if (typeof gateStep.run !== 'string' || gateStep.run.trim() === '') {
        throw new Error('validation.yml validation-gate step must define a run script');
    }
    return gateStep.run;
}

function assertHealthGatesWiring(healthWorkflow: unknown): string {
    const workflow = toObject(healthWorkflow, 'health-gates.yml');
    const jobs = toObject(workflow.jobs, 'health-gates.yml jobs');
    const preflight = toObject(jobs.preflight, 'health-gates.yml preflight');
    if (preflight.if !== 'github.event.pull_request.draft == false') {
        throw new Error('health-gates.yml preflight job must guard draft pull requests');
    }
    if (preflight.needs !== undefined) {
        throw new Error('health-gates.yml preflight job must not declare needs');
    }
    const preflightSteps = toArray(preflight.steps, 'health-gates.yml preflight steps').map((step) =>
        toObject(step, 'preflight step')
    );
    const preflightStep = preflightSteps.find((step) => step.name === 'Check changed files early');
    if (!preflightStep || preflightStep.run !== 'node scripts/prChangedFilePreflight.ts') {
        throw new Error('health-gates.yml preflight job must run node scripts/prChangedFilePreflight.ts');
    }
    const scope = toObject(jobs.scope, 'health-gates.yml scope');
    const scopeSteps = toArray(scope.steps, 'health-gates.yml scope steps').map((step) => toObject(step, 'scope step'));
    if (
        scopeSteps.some(
            (step) =>
                step.name === 'Check changed files early' ||
                (typeof step.run === 'string' && step.run.includes('prChangedFilePreflight.ts'))
        )
    ) {
        throw new Error('health-gates.yml scope job must not run prChangedFilePreflight.ts');
    }
    const validation = toObject(jobs.validation, 'health-gates.yml validation');
    if (validation.uses !== './.github/workflows/validation.yml') {
        throw new Error('health-gates.yml validation job must call ./.github/workflows/validation.yml');
    }
    if (validation.needs !== 'scope') {
        throw new Error('health-gates.yml validation job must depend only on scope');
    }
    const gate = toObject(jobs.gate, 'health-gates.yml gate');
    const needs = toArray(gate.needs, 'health-gates.yml gate needs');
    if (JSON.stringify(needs) !== JSON.stringify(['preflight', 'scope', 'validation'])) {
        throw new Error('health-gates.yml gate.needs must be exactly ["preflight", "scope", "validation"]');
    }
    const steps = toArray(gate.steps, 'health-gates.yml gate steps').map((step) => toObject(step, 'gate step'));
    const gateStep = steps.find((step) => step.name === 'Require selected checks to succeed');
    if (!gateStep) {
        throw new Error('health-gates.yml gate must define Require selected checks to succeed');
    }
    const env = toObject(gateStep.env, 'gate step env');
    if (env.RESULTS !== '${{ toJSON(needs) }}') {
        throw new Error('health-gates.yml gate step must bind RESULTS to ${{ toJSON(needs) }}');
    }
    if (typeof gateStep.run !== 'string' || gateStep.run.trim() === '') {
        throw new Error('health-gates.yml gate step must define a run script');
    }
    return gateStep.run;
}

function getJob(workflows: WorkflowSnapshot, file: string, jobId: string): JsonObject {
    const workflow = toObject(workflows[file], file);
    const jobs = toObject(workflow.jobs, `${file} jobs`);
    return toObject(jobs[jobId], `${file} job ${jobId}`);
}

function setJob(workflows: WorkflowSnapshot, file: string, jobId: string, job: JsonObject): void {
    const workflow = toObject(workflows[file], file);
    const jobs = toObject(workflow.jobs, `${file} jobs`);
    jobs[jobId] = job;
    workflow.jobs = jobs;
    workflows[file] = workflow;
}

type ValidationFilterCopy = { label: string; source: string; quantifier: unknown };
type ValidationFilterStepId = (typeof VALIDATION_FILTER_STEPS)[number]['id'];

const VALIDATION_FILTER_STEPS = [
    { id: 'filter', label: 'Filter changed paths' },
    { id: 'filter-retry', label: 'Retry changed-paths filter after a transient API failure' },
] as const;

const VALIDATION_NEIGHBOR_CHANGED_PATHS = ['scripts/prValidationScope.ts', 'src/app/bootstrap.ts'] as const;

const OXLINT_AND_AGENT_EVIDENCE_CHANGED_PATHS = [
    '.oxlintrc.json',
    '.oxlint-plugins.json',
    '.oxlint-quality.json',
    '.oxlint-preflight-native.json',
    '.oxlint-preflight-quality.json',
    '.oxlint-preflight-custom.json',
    'evidence/agent-campaign/corpora/held-out.json',
    'evidence/agent-campaign/manifest.json',
] as const;

const DOTFILE_PLACEHOLDER = '\uE000';

function protectLeadingDots(value: string): string {
    return value
        .split('/')
        .map((segment) => (segment.startsWith('.') ? `${DOTFILE_PLACEHOLDER}${segment.slice(1)}` : segment))
        .join('/');
}

function matchesValidationGlob(path: string, pattern: string): boolean {
    // dorny/paths-filter passes dot:true to picomatch; node:path.matchesGlob hides
    // dotfiles from wildcards, so swap leading dots for a literal in both operands.
    return matchesGlob(protectLeadingDots(path), protectLeadingDots(pattern));
}

function scopeMatchesChangedPath(patterns: readonly string[], path: string): boolean {
    let positiveMatch = false;
    for (const pattern of patterns) {
        if (pattern.startsWith('!')) {
            if (matchesValidationGlob(path, pattern.slice(1))) {
                return false;
            }
            continue;
        }
        if (matchesValidationGlob(path, pattern)) {
            positiveMatch = true;
        }
    }
    return positiveMatch;
}

function classifyChangedPaths(
    scopes: Readonly<Record<string, readonly string[]>>,
    changedPaths: readonly string[]
): Record<string, boolean> {
    return Object.fromEntries(
        Object.entries(scopes).map(([scope, patterns]) => [
            scope,
            changedPaths.some((path) => scopeMatchesChangedPath(patterns, path)),
        ])
    );
}

function parseValidationFilterScopes(source: string, label: string): Record<string, readonly string[]> {
    const document = parseDocument(source);
    if (document.errors.length > 0) {
        throw new Error(
            `validation.yml ${label} with.filters is invalid YAML: ${document.errors.map((error) => error.message).join('; ')}`
        );
    }
    const parsed = toObject(document.toJS(), `validation.yml ${label} filters`);
    const scopes: Record<string, readonly string[]> = {};
    for (const [scope, rawPatterns] of Object.entries(parsed)) {
        const patterns = toArray(rawPatterns, `validation.yml ${label} ${scope} patterns`);
        scopes[scope] = patterns.map((pattern) => {
            if (typeof pattern !== 'string') {
                throw new TypeError(`validation.yml ${label} ${scope} patterns must be strings`);
            }
            return pattern;
        });
    }
    return scopes;
}

function validationFilterCopies(workflows: WorkflowSnapshot): ValidationFilterCopy[] {
    const decideJob = getJob(workflows, 'validation.yml', 'decide');
    const steps = toArray(decideJob.steps, 'validation.yml decide steps').map((step) =>
        toObject(step, 'validation.yml decide step')
    );
    return VALIDATION_FILTER_STEPS.map(({ id, label }) => {
        const step = steps.find((candidate) => candidate.id === id);
        if (step === undefined) {
            throw new Error(`validation.yml decide must define the ${label} step with id ${id}`);
        }
        const withBlock = toObject(step.with, `validation.yml ${label} with`);
        if (typeof withBlock.filters !== 'string') {
            throw new TypeError(`validation.yml ${label} with.filters must be a string`);
        }
        return { label, source: withBlock.filters, quantifier: withBlock['predicate-quantifier'] };
    });
}

function assertValidationFilterCopiesIdentical(workflows: WorkflowSnapshot): ValidationFilterCopy[] {
    const copies = validationFilterCopies(workflows);
    const [first, second] = copies;
    if (first === undefined || second === undefined) {
        throw new Error('validation.yml decide must define both changed-paths filter copies');
    }
    if (first.source !== second.source) {
        throw new Error(
            `validation.yml "${first.label}" and "${second.label}" with.filters must be byte-for-byte identical`
        );
    }
    for (const copy of [first, second]) {
        if (copy.quantifier !== 'some-with-excludes') {
            throw new Error(
                `validation.yml ${copy.label} with.predicate-quantifier must be some-with-excludes, got ${JSON.stringify(copy.quantifier)}`
            );
        }
    }
    return [first, second];
}

function assertValidationScopeExpectations(
    copyLabel: string,
    scopes: Readonly<Record<string, readonly string[]>>,
    changedPaths: readonly string[],
    expectations: Readonly<Record<string, boolean>>
): void {
    const verdicts = classifyChangedPaths(scopes, changedPaths);
    for (const [scope, expected] of Object.entries(expectations)) {
        if (verdicts[scope] !== expected) {
            throw new Error(
                `validation.yml ${copyLabel} classifies ${JSON.stringify(changedPaths)} as ${scope}=${String(verdicts[scope])}; expected ${String(expected)}`
            );
        }
    }
}

function assertValidationScopeClassification(workflows: WorkflowSnapshot): void {
    for (const copy of validationFilterCopies(workflows)) {
        const scopes = parseValidationFilterScopes(copy.source, copy.label);
        for (const changedPath of OXLINT_AND_AGENT_EVIDENCE_CHANGED_PATHS) {
            const changedPathSets: readonly (readonly string[])[] = [
                [changedPath],
                ...VALIDATION_NEIGHBOR_CHANGED_PATHS.map((neighbor) => [neighbor, changedPath]),
            ];
            for (const changedPaths of changedPathSets) {
                assertValidationScopeExpectations(copy.label, scopes, changedPaths, {
                    web: true,
                    unclassified: false,
                    rust: false,
                    native_linux: false,
                });
            }
        }

        assertValidationScopeExpectations(
            copy.label,
            scopes,
            [...VALIDATION_NEIGHBOR_CHANGED_PATHS, ...OXLINT_AND_AGENT_EVIDENCE_CHANGED_PATHS],
            { web: true, unclassified: false, rust: false, native_linux: false }
        );

        assertValidationScopeExpectations(copy.label, scopes, ['config/unclassified-example.json'], {
            web: false,
            native_linux: false,
            unclassified: true,
        });
    }
}

function assertValidationFilterScopeContract(workflows: WorkflowSnapshot): void {
    assertValidationFilterCopiesIdentical(workflows);
    assertValidationScopeClassification(workflows);
}

function removeValidationFilterListLine(
    workflows: WorkflowSnapshot,
    stepId: ValidationFilterStepId,
    line: string
): void {
    const decideJob = getJob(workflows, 'validation.yml', 'decide');
    const steps = toArray(decideJob.steps, 'validation.yml decide steps').map((step) =>
        toObject(step, 'validation.yml decide step')
    );
    const index = steps.findIndex((step) => step.id === stepId);
    const step = steps[index];
    if (step === undefined) {
        throw new Error(`validation.yml decide has no changed-paths filter step with id ${stepId}`);
    }
    const withBlock = toObject(step.with, `validation.yml ${stepId} with`);
    if (typeof withBlock.filters !== 'string') {
        throw new TypeError(`validation.yml ${stepId} with.filters must be a string`);
    }
    const lines = withBlock.filters.split('\n');
    const matchingLines = lines.filter((candidate) => candidate === line);
    if (matchingLines.length !== 1) {
        throw new Error(
            `validation.yml ${stepId} with.filters must contain exactly one line ${JSON.stringify(line)}, found ${String(matchingLines.length)}`
        );
    }
    withBlock.filters = lines.filter((candidate) => candidate !== line).join('\n');
    step.with = withBlock;
    steps[index] = step;
    decideJob.steps = steps;
    setJob(workflows, 'validation.yml', 'decide', decideJob);
}

function makeValidationResults(overrides: Record<string, { result: string; outputs?: Record<string, string> }> = {}) {
    const base: Record<string, { result: string; outputs?: Record<string, string> }> = {
        decide: {
            result: 'success',
            outputs: {
                rust: 'false',
                native_linux: 'false',
                e2e: 'false',
                web: 'true',
                code: 'true',
                tooling: 'false',
                wasm: 'false',
                boundaries: 'true',
            },
        },
        static: { result: 'success' },
        lint: { result: 'success' },
        boundaries: { result: 'success' },
        'affected-unit-plan': {
            result: 'success',
            outputs: { outcome: 'affected', shardCount: '1', shards: '[1]' },
        },
        'affected-unit': { result: 'success' },
        rust: { result: 'skipped' },
        'native-linux': { result: 'skipped' },
        'wasm-freshness': { result: 'skipped' },
        'dependency-review': { result: 'success' },
        'pr-secrets': { result: 'success' },
    };
    return JSON.stringify({ ...base, ...overrides });
}

describe('health-gate workflow contracts', () => {
    const workflows = parseHealthGateWorkflows(repositoryRoot);
    const localActions = listLocalCompositeActions(repositoryRoot);

    it('allows pnpm setup acquisition retries while keeping failure blocking', () => {
        const steps = toArray(getJob(workflows, 'validation.yml', 'lint').steps, 'lint steps').map((step) =>
            toObject(step, 'step')
        );
        const setupSteps = steps.filter((step) => step.uses === './.github/actions/setup-pnpm');

        expect(setupSteps).toHaveLength(1);
        const setupStep = setupSteps[0];
        if (setupStep === undefined) {
            throw new Error('Missing pnpm setup step in validation.yml:lint');
        }

        expect(setupStep['timeout-minutes']).toBe(10);
        expect(setupStep['continue-on-error']).toBeUndefined();
        expect(setupStep.if).toBeUndefined();
    });

    describe('registered workflow inventory', () => {
        it('matches the live .github/workflows directory', () => {
            expect(() => assertRegisteredWorkflowInventory(repositoryRoot)).not.toThrow();
        });

        it('rejects an unregistered workflow file and a missing registered workflow', () => {
            const tempRoot = mkdtempSync(join(tmpdir(), 'sourdaw-workflow-inventory-'));
            try {
                const workflowsDir = join(tempRoot, '.github/workflows');
                mkdirSync(workflowsDir, { recursive: true });
                for (const file of HEALTH_GATE_WORKFLOW_FILES) {
                    writeFileSync(join(workflowsDir, file), 'on: workflow_dispatch\n');
                }
                expect(() => assertRegisteredWorkflowInventory(tempRoot)).not.toThrow();

                writeFileSync(join(workflowsDir, 'shadow.yml'), 'on: pull_request\n');
                expect(() => assertRegisteredWorkflowInventory(tempRoot)).toThrow('shadow.yml');

                rmSync(join(workflowsDir, 'shadow.yml'));
                rmSync(join(workflowsDir, 'health-gates.yml'));
                expect(() => assertRegisteredWorkflowInventory(tempRoot)).toThrow('health-gates.yml');
            } finally {
                rmSync(tempRoot, { recursive: true, force: true });
            }
        });
    });

    describe('workflow security surface', () => {
        it('passes on all registered workflows and local composite actions', () => {
            expect(() => assertWorkflowSecuritySurface(workflows, { repoRoot: repositoryRoot })).not.toThrow();
            expect(() => assertExplicitLeastPrivilegePermissions(workflows)).not.toThrow();
            expect(() => assertLocalCompositeActionsPinned(localActions, repositoryRoot)).not.toThrow();
        });

        it('pins only registered workflows and their jobs', () => {
            const assertPinKeysExist = (
                label: string,
                pins: Readonly<Record<string, Readonly<Record<string, unknown>>>>
            ): void => {
                for (const [file, jobs] of Object.entries(pins)) {
                    expect(HEALTH_GATE_WORKFLOW_FILES, `${label} file`).toContain(file);
                    const workflowJobs = toObject(toObject(workflows[file], file).jobs, `${file} jobs`);
                    for (const jobId of Object.keys(jobs)) {
                        expect(workflowJobs, `${label} job ${file}:${jobId}`).toHaveProperty(jobId);
                    }
                }
            };

            assertPinKeysExist('CREDENTIALLESS_CHECKOUTS', CREDENTIALLESS_CHECKOUTS);
            assertPinKeysExist('JOB_ENVIRONMENT_PINS', JOB_ENVIRONMENT_PINS);
            assertPinKeysExist('JOB_NAME_EXPRESSION_PINS', JOB_NAME_EXPRESSION_PINS);
            assertPinKeysExist('JOB_PERMISSION_PINS', JOB_PERMISSION_PINS);
            assertPinKeysExist('SECRET_REFERENCE_PINS', SECRET_REFERENCE_PINS);
        });

        it('rejects unpinned action refs and escaping local refs in workflows and composite actions', () => {
            const mutableTag = cloneWorkflows(workflows);
            const scopeJob = getJob(mutableTag, 'health-gates.yml', 'scope');
            const steps = toArray(scopeJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
            steps[0] = { ...steps[0], uses: 'actions/checkout@v4' };
            scopeJob.steps = steps;
            setJob(mutableTag, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertPinnedActions(mutableTag, { repoRoot: repositoryRoot })).toThrow('full commit SHA');

            const escapingRef = cloneWorkflows(workflows);
            const escapingJob = getJob(escapingRef, 'health-gates.yml', 'scope');
            const escapingSteps = toArray(escapingJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
            escapingSteps[0] = { ...escapingSteps[0], uses: './../outside-action' };
            escapingJob.steps = escapingSteps;
            setJob(escapingRef, 'health-gates.yml', 'scope', escapingJob);
            expect(() => assertPinnedActions(escapingRef, { repoRoot: repositoryRoot })).toThrow('full commit SHA');

            const tempRepo = mkdtempSync(join(tmpdir(), 'sourdaw-symlink-action-'));
            const outsideDir = mkdtempSync(join(tmpdir(), 'sourdaw-outside-action-'));
            try {
                mkdirSync(join(tempRepo, '.github/actions'), { recursive: true });
                symlinkSync(outsideDir, join(tempRepo, '.github/actions/escaped'));
                const symlinkRef = cloneWorkflows(workflows);
                const symlinkJob = getJob(symlinkRef, 'health-gates.yml', 'scope');
                const symlinkSteps = toArray(symlinkJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
                symlinkSteps[0] = { ...symlinkSteps[0], uses: './.github/actions/escaped' };
                symlinkJob.steps = symlinkSteps;
                setJob(symlinkRef, 'health-gates.yml', 'scope', symlinkJob);
                expect(() => assertPinnedActions(symlinkRef, { repoRoot: tempRepo })).toThrow('full commit SHA');

                expect(() =>
                    assertLocalCompositeActionsPinned(
                        [
                            {
                                file: '.github/actions/setup-pnpm/action.yml',
                                document: {
                                    runs: {
                                        using: 'composite',
                                        steps: [{ uses: './.github/actions/escaped' }],
                                    },
                                },
                            },
                        ],
                        tempRepo
                    )
                ).toThrow('full commit SHA');
            } finally {
                rmSync(tempRepo, { recursive: true, force: true });
                rmSync(outsideDir, { recursive: true, force: true });
            }

            expect(() =>
                assertLocalCompositeActionsPinned(
                    [
                        {
                            file: '.github/actions/setup-pnpm/action.yml',
                            document: {
                                runs: { using: 'composite', steps: [{ uses: 'pnpm/action-setup@v4' }] },
                            },
                        },
                    ],
                    repositoryRoot
                )
            ).toThrow('full commit SHA');

            expect(() =>
                assertLocalCompositeActionsPinned(
                    [
                        {
                            file: '.github/actions/setup-pnpm/action.yml',
                            document: { runs: { using: 'composite' } },
                        },
                    ],
                    repositoryRoot
                )
            ).toThrow('must be an array');
        });

        it('rejects widened top-level or job-level permissions', () => {
            const writeAll = cloneWorkflows(workflows);
            const health = toObject(writeAll['health-gates.yml'], 'health-gates.yml');
            health.permissions = 'write-all';
            writeAll['health-gates.yml'] = health;
            expect(() => assertExplicitLeastPrivilegePermissions(writeAll)).toThrow('top-level permissions');

            const widenedEmpty = cloneWorkflows(workflows);
            const evidence = toObject(widenedEmpty['nightly-evidence-report.yml'], 'nightly-evidence-report.yml');
            evidence.permissions = { contents: 'read', actions: 'read' };
            widenedEmpty['nightly-evidence-report.yml'] = evidence;
            expect(() => assertExplicitLeastPrivilegePermissions(widenedEmpty)).toThrow('top-level permissions');

            const unpinnedJobPerm = cloneWorkflows(workflows);
            const scopeJob = getJob(unpinnedJobPerm, 'health-gates.yml', 'scope');
            scopeJob.permissions = { contents: 'write' };
            setJob(unpinnedJobPerm, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertJobLevelPermissions(unpinnedJobPerm)).toThrow('permissions');

            const widenedPinnedJob = cloneWorkflows(workflows);
            const codeqlJob = getJob(widenedPinnedJob, 'nightly.yml', 'codeql');
            codeqlJob.permissions = { contents: 'write', 'security-events': 'write', actions: 'read' };
            setJob(widenedPinnedJob, 'nightly.yml', 'codeql', codeqlJob);
            expect(() => assertJobLevelPermissions(widenedPinnedJob)).toThrow('permissions');
        });

        it('rejects checkouts that omit persist-credentials: false, set it true, or append an extra checkout', () => {
            const omitted = cloneWorkflows(workflows);
            const scopeJob = getJob(omitted, 'health-gates.yml', 'scope');
            const steps = toArray(scopeJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
            const checkout = toObject(steps[0], 'checkout');
            const checkoutWith = toObject(checkout.with, 'checkout with');
            delete checkoutWith['persist-credentials'];
            checkout.with = checkoutWith;
            steps[0] = checkout;
            scopeJob.steps = steps;
            setJob(omitted, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertCredentiallessCheckouts(omitted)).toThrow('persist-credentials: false');

            const persisted = cloneWorkflows(workflows);
            const persistedJob = getJob(persisted, 'health-gates.yml', 'scope');
            const persistedSteps = toArray(persistedJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
            const persistedCheckout = toObject(persistedSteps[0], 'checkout');
            persistedCheckout.with = {
                ...toObject(persistedCheckout.with, 'checkout with'),
                'persist-credentials': true,
            };
            persistedSteps[0] = persistedCheckout;
            persistedJob.steps = persistedSteps;
            setJob(persisted, 'health-gates.yml', 'scope', persistedJob);
            expect(() => assertCredentiallessCheckouts(persisted)).toThrow('persist-credentials: false');

            const affectedUnit = cloneWorkflows(workflows);
            const affectedUnitJob = getJob(affectedUnit, 'validation.yml', 'affected-unit');
            const affectedUnitSteps = toArray(affectedUnitJob.steps, 'affected-unit steps').map((step) =>
                toObject(step, 'affected-unit step')
            );
            const pinnedCheckout = affectedUnitSteps.find((step) => step.name === 'Checkout');
            if (pinnedCheckout === undefined) {
                throw new Error('Missing affected-unit Checkout');
            }
            pinnedCheckout.with = {
                ...toObject(pinnedCheckout.with, 'affected-unit checkout with'),
                'persist-credentials': true,
            };
            affectedUnitJob.steps = affectedUnitSteps;
            setJob(affectedUnit, 'validation.yml', 'affected-unit', affectedUnitJob);
            expect(() => assertCredentiallessCheckouts(affectedUnit)).toThrow('persist-credentials: false');

            const extraCheckout = cloneWorkflows(workflows);
            const extraJob = getJob(extraCheckout, 'health-gates.yml', 'scope');
            const extraSteps = toArray(extraJob.steps, 'scope steps').map((step) => toObject(step, 'step'));
            extraSteps.push({
                name: 'Second checkout',
                uses: 'actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd',
            });
            extraJob.steps = extraSteps;
            setJob(extraCheckout, 'health-gates.yml', 'scope', extraJob);
            expect(() => assertCredentiallessCheckouts(extraCheckout)).toThrow('persist-credentials: false');
        });

        it('rejects unpinned secrets, expression smuggling, secrets: inherit, and unpinned environments', () => {
            const unpinnedSecret = cloneWorkflows(workflows);
            const scopeJob = getJob(unpinnedSecret, 'health-gates.yml', 'scope');
            scopeJob.env = { LEAK: '${{ secrets.NPM_TOKEN }}' };
            setJob(unpinnedSecret, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertSecretReferences(unpinnedSecret)).toThrow('secret');

            const smuggledSecret = cloneWorkflows(workflows);
            const smuggledJob = getJob(smuggledSecret, 'health-gates.yml', 'scope');
            smuggledJob.env = { LEAK: "${{ '}}' && secrets.LEAK }}" };
            setJob(smuggledSecret, 'health-gates.yml', 'scope', smuggledJob);
            expect(() => assertSecretReferences(smuggledSecret)).toThrow('secret');

            const inheritSecrets = cloneWorkflows(workflows);
            const validationJob = getJob(inheritSecrets, 'health-gates.yml', 'validation');
            validationJob.secrets = 'inherit';
            setJob(inheritSecrets, 'health-gates.yml', 'validation', validationJob);
            expect(() => assertSecretReferences(inheritSecrets)).toThrow('secret');

            const githubToken = cloneWorkflows(workflows);
            const tokenJob = getJob(githubToken, 'health-gates.yml', 'scope');
            tokenJob.env = { TOKEN: '${{ github.token }}' };
            setJob(githubToken, 'health-gates.yml', 'scope', tokenJob);
            expect(() => assertSecretReferences(githubToken)).toThrow('secret');

            const wholeContext = cloneWorkflows(workflows);
            const contextJob = getJob(wholeContext, 'health-gates.yml', 'scope');
            contextJob.env = { ALL: '${{ toJSON(secrets) }}' };
            setJob(wholeContext, 'health-gates.yml', 'scope', contextJob);
            expect(() => assertSecretReferences(wholeContext)).toThrow('secret');

            const unpinnedEnv = cloneWorkflows(workflows);
            const envJob = getJob(unpinnedEnv, 'health-gates.yml', 'scope');
            envJob.environment = 'Production';
            setJob(unpinnedEnv, 'health-gates.yml', 'scope', envJob);
            expect(() => assertJobEnvironments(unpinnedEnv)).toThrow('environment');

            const objectEnv = cloneWorkflows(workflows);
            const objEnvJob = getJob(objectEnv, 'health-gates.yml', 'scope');
            objEnvJob.environment = { name: 'Production' };
            setJob(objectEnv, 'health-gates.yml', 'scope', objEnvJob);
            expect(() => assertJobEnvironments(objectEnv)).toThrow('environment');
        });

        it('keeps the required Gate check name exclusive and free of unpinned expressions', () => {
            const duplicateGate = cloneWorkflows(workflows);
            const nightlyStatic = getJob(duplicateGate, 'nightly.yml', 'static');
            nightlyStatic.name = 'Gate';
            setJob(duplicateGate, 'nightly.yml', 'static', nightlyStatic);
            expect(() => assertRequiredCheckNameExclusive(duplicateGate)).toThrow('Gate');

            const expressionName = cloneWorkflows(workflows);
            const smuggled = getJob(expressionName, 'nightly.yml', 'static');
            smuggled.name = "${{ 'Ga' }}te";
            setJob(expressionName, 'nightly.yml', 'static', smuggled);
            expect(() => assertRequiredCheckNameExclusive(expressionName)).toThrow('expression');
        });
    });

    it('orders the Lint observer around the soft checkout and blocking retry', () => {
        const job = getJob(workflows, 'validation.yml', 'lint');
        const steps = toArray(job.steps, 'lint steps').map((step) => toObject(step, 'step'));
        const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
        expect(checkoutIndex).toBeGreaterThan(0);
        const before = steps[checkoutIndex - 1];
        const checkout = steps[checkoutIndex];
        const retry = steps[checkoutIndex + 1];
        const after = steps[checkoutIndex + 2];
        expect(before).toMatchObject({
            name: 'Start checkout observation',
            if: "${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}",
            'continue-on-error': true,
            'timeout-minutes': 1,
        });
        expect(checkout).toMatchObject({
            name: 'Checkout',
            id: 'lint-checkout',
            'continue-on-error': true,
            'timeout-minutes': 10,
        });
        expect(checkout?.uses).toMatch(/^actions\/checkout@[0-9a-f]{40}$/);
        expect(checkout?.if).toBeUndefined();
        expect(retry).toMatchObject({
            name: 'Retry stalled checkout',
            if: "steps.lint-checkout.outcome == 'failure'",
            'timeout-minutes': 10,
        });
        expect(retry?.uses).toBe(checkout?.uses);
        expect(retry?.['continue-on-error']).toBeUndefined();
        expect(after).toMatchObject({
            name: 'Report checkout observation',
            if: "${{ !cancelled() && github.event_name == 'pull_request' && github.run_attempt == 1 }}",
            'continue-on-error': true,
            'timeout-minutes': 1,
        });
        expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
    });

    it('observes only attributed checkout counters and stops cleanly before the first sample', () => {
        const job = getJob(workflows, 'validation.yml', 'lint');
        const steps = toArray(job.steps, 'lint steps').map((step) => toObject(step, 'step'));
        const start = steps.find((step) => step.name === 'Start checkout observation');
        const report = steps.find((step) => step.name === 'Report checkout observation');
        expect(typeof start?.run).toBe('string');
        expect(typeof report?.run).toBe('string');
        const startRun = String(start?.run);
        const reportRun = String(report?.run);
        const directory = mkdtempSync(join(tmpdir(), 'checkout-observer-'));
        const observer = join(directory, 'lint-checkout-observation');
        const environment = { ...runnerEnvironment, RUNNER_TEMP: directory, GITHUB_WORKSPACE: directory };
        exerciseCheckoutFixture(
            directory,
            () => {
                spawnSync('bash', ['-c', reportRun], { encoding: 'utf8', env: environment, timeout: SPAWN_CEILING_MS });
            },
            () => {
                const harness = String.raw`
import json, os, pathlib, sys
source = sys.stdin.read().split("<<'PYOBSERVER'\n", 1)[1].split("\nPYOBSERVER", 1)[0]
source = source.split('if os.fork():', 1)[0]
os.environ['OBSERVER_DIR'] = sys.argv[1]
namespace = {}
exec(source, namespace)
root = pathlib.Path(sys.argv[1])
proc = root / 'proc-fixture'
workspace = (root / 'workspace').resolve()
pack = workspace / '.git' / 'objects' / 'pack'
pack.mkdir(parents=True)
(pack / 'tmp_pack_one').write_bytes(b'12345')
process = proc / '123'
(process / 'fd').mkdir(parents=True)
(process / 'comm').write_text('git-remote-http\n')
(process / 'stat').write_text('123 (git-remote-http) ' + ' '.join(['S'] + ['0'] * 18 + ['42']))
(process / 'cwd').symlink_to(workspace, target_is_directory=True)
(process / 'fd' / '4').symlink_to('socket:[99]')
(proc / 'net').mkdir()
(proc / 'net' / 'tcp').write_text('header\n0: ignored ignored 01 00000003:00000004 ignored ignored ignored ignored 99\n')
(proc / 'net' / 'tcp6').write_text('header\n')
namespace['proc'] = proc
namespace['workspace'] = workspace
row = namespace['sample'](90)
assert row == {'elapsed_seconds': 90, 'roles': {'git': 0, 'remote': 1, 'index': 0}, 'sockets': [{'state': 'established', 'send_queue_bytes': 3, 'receive_queue_bytes': 4}], 'pack_bytes': 5}, row
original_read = pathlib.Path.read_text
for failing_read in (1, 2):
    reads = [0]
    def vanish(path, *args, **kwargs):
        if path == process / 'stat':
            reads[0] += 1
            if reads[0] == failing_read:
                raise FileNotFoundError()
        return original_read(path, *args, **kwargs)
    pathlib.Path.read_text = vanish
    row = namespace['sample'](90)
    assert row['roles'] == 'unavailable' and row['sockets'] == 'unavailable' and row['pack_bytes'] == 5, row
    pathlib.Path.read_text = original_read
irrelevant = proc / '124'
irrelevant.mkdir()
row = namespace['sample'](90)
assert row['roles']['remote'] == 1 and row['sockets'][0]['state'] == 'established', row
irrelevant.rmdir()
original_inodes = namespace['socket_inodes']
calls = 0
def changed_inodes(entry):
    global calls
    calls += 1
    return original_inodes(entry) if calls == 1 else set()
namespace['socket_inodes'] = changed_inodes
row = namespace['sample'](180)
assert row['sockets'] == 'unavailable' and row['roles']['remote'] == 1 and row['pack_bytes'] == 5, row
namespace['socket_inodes'] = original_inodes
(proc / 'net' / 'tcp6').unlink()
row = namespace['sample'](360)
assert row['sockets'] == 'unavailable' and row['roles']['remote'] == 1 and row['pack_bytes'] == 5, row
print('fixture passed')
`;
                const fixture = spawnSync('python3', ['-c', harness, directory], {
                    input: startRun,
                    encoding: 'utf8',
                    env: environment,
                    timeout: SPAWN_CEILING_MS,
                });
                expect(fixture.status, fixture.stderr).toBe(0);
                expect(fixture.stdout).toContain('fixture passed');
                const started = spawnSync('bash', ['-c', startRun], {
                    encoding: 'utf8',
                    env: environment,
                    timeout: SPAWN_CEILING_MS,
                });
                expect(started.status, started.stderr).toBe(0);
                const stopped = spawnSync('bash', ['-c', reportRun], {
                    encoding: 'utf8',
                    env: environment,
                    timeout: SPAWN_CEILING_MS,
                });
                expect(stopped.status, stopped.stderr).toBe(0);
                expect(stopped.stdout.trim()).toBe('checkout observation stopped before first sample');
                const row = {
                    elapsed_seconds: 90,
                    roles: { git: 1, remote: 1, index: 0 },
                    sockets: [{ state: 'established', send_queue_bytes: 3, receive_queue_bytes: 4 }],
                    pack_bytes: 5,
                };
                const samples = join(observer, 'samples.jsonl');
                writeFileSync(samples, `${JSON.stringify(row)}\n`);
                const valid = spawnSync('bash', ['-c', reportRun], {
                    encoding: 'utf8',
                    env: environment,
                    timeout: SPAWN_CEILING_MS,
                });
                expect(valid.status, valid.stderr).toBe(0);
                expect(JSON.parse(valid.stdout)).toEqual(row);
                writeFileSync(samples, `${JSON.stringify({ ...row, forbidden: 'private fixture' })}\n`);
                const invalid = spawnSync('bash', ['-c', reportRun], {
                    encoding: 'utf8',
                    env: environment,
                    timeout: SPAWN_CEILING_MS,
                });
                expect(invalid.status, invalid.stderr).toBe(0);
                expect(invalid.stdout.trim()).toBe('checkout observation unavailable');
            }
        );
    });

    it('retains scratch and both errors when the observer does not stop', () => {
        const directory = mkdtempSync(join(tmpdir(), 'checkout-observer-negative-'));
        const observer = join(directory, 'lint-checkout-observation');
        mkdirSync(observer);
        const original = new Error('sentinel fixture failure');
        let caught: unknown;
        try {
            exerciseCheckoutFixture(
                directory,
                () => {},
                () => {
                    throw original;
                }
            );
        } catch (error) {
            caught = error;
        }
        try {
            expect(existsSync(join(observer, 'stop'))).toBe(true);
            expect(existsSync(directory)).toBe(true);
            if (!(caught instanceof AggregateError)) {
                throw new TypeError('expected aggregate failure');
            }
            expect(caught.errors[0]).toBe(original);
            expect(caught.errors[1]).toEqual(new Error('observer did not stop; fixture retained'));
            expect(caught.errors).toHaveLength(2);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    describe('no continue-on-error on jobs or steps', () => {
        it('passes on all registered workflows and local composite actions', () => {
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects job-level continue-on-error on a non-shadow validation job', () => {
            const softValidationJob = cloneWorkflows(workflows);
            const lintJob = getJob(softValidationJob, 'validation.yml', 'lint');
            lintJob['continue-on-error'] = true;
            setJob(softValidationJob, 'validation.yml', 'lint', lintJob);
            expect(() => assertNoContinueOnError(softValidationJob, localActions)).toThrow(
                'validation.yml job lint must not set continue-on-error'
            );
        });

        it('rejects continue-on-error on a job, non-allowlisted workflow step, or composite action step', () => {
            const softJob = cloneWorkflows(workflows);
            const scopeJob = getJob(softJob, 'health-gates.yml', 'scope');
            scopeJob['continue-on-error'] = true;
            setJob(softJob, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertNoContinueOnError(softJob, localActions)).toThrow('continue-on-error');

            const softLint = cloneWorkflows(workflows);
            const lintJob = getJob(softLint, 'validation.yml', 'lint');
            const lintSteps = toArray(lintJob.steps, 'lint steps').map((step) => toObject(step, 'step'));
            const lintIndex = lintSteps.findIndex((step) => step.name === 'Lint');
            expect(lintIndex).toBeGreaterThanOrEqual(0);
            lintSteps[lintIndex] = { ...lintSteps[lintIndex], 'continue-on-error': true };
            lintJob.steps = lintSteps;
            setJob(softLint, 'validation.yml', 'lint', lintJob);
            expect(() => assertNoContinueOnError(softLint, localActions)).toThrow('continue-on-error');

            expect(() =>
                assertNoContinueOnError(workflows, [
                    {
                        file: '.github/actions/setup-pnpm/action.yml',
                        document: {
                            runs: { using: 'composite', steps: [{ run: 'echo hi', 'continue-on-error': true }] },
                        },
                    },
                ])
            ).toThrow('continue-on-error');
        });
    });

    describe('scope checkout stall retry', () => {
        const CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const RETRY_STEP_NAME = 'Retry stalled scope checkout';
        const RETRY_CONDITION = "steps.scope-checkout.outcome == 'failure'";

        const assertScopeCheckoutRetry = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'health-gates.yml', 'scope');
            const steps = toArray(job.steps, 'health-gates.yml scope steps').map((step) =>
                toObject(step, 'health-gates.yml scope step')
            );
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            if (checkoutIndex < 0) {
                throw new Error('health-gates.yml scope must define Checkout');
            }
            const checkout = toObject(steps[checkoutIndex], 'health-gates.yml scope Checkout');
            if (checkout.id !== 'scope-checkout') {
                throw new Error('health-gates.yml scope Checkout must have id: scope-checkout');
            }
            if (checkout.if !== undefined) {
                throw new Error('health-gates.yml scope Checkout must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('health-gates.yml scope Checkout must set continue-on-error: true');
            }
            if (checkout['timeout-minutes'] !== 5) {
                throw new Error('health-gates.yml scope Checkout must keep timeout-minutes: 5');
            }
            if (checkout.uses !== CHECKOUT_USES) {
                throw new Error('health-gates.yml scope Checkout must keep the pinned actions/checkout ref');
            }
            if (
                !isDeepStrictEqual(toObject(checkout.with, 'health-gates.yml scope Checkout with'), {
                    'fetch-depth': 2,
                    'persist-credentials': false,
                })
            ) {
                throw new Error(
                    'health-gates.yml scope Checkout must keep fetch-depth: 2 and persist-credentials: false'
                );
            }
            if (
                !isDeepStrictEqual(toObject(checkout.env, 'health-gates.yml scope Checkout env'), {
                    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
                    GIT_HTTP_LOW_SPEED_TIME: '60',
                })
            ) {
                throw new Error('health-gates.yml scope Checkout must keep the low-speed abort env');
            }

            const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
            if (retryIndex < 0) {
                throw new Error(`health-gates.yml scope must define ${RETRY_STEP_NAME}`);
            }
            const fetchHistoryIndex = steps.findIndex((step) => step.name === 'Fetch planning history');
            if (fetchHistoryIndex < 0) {
                throw new Error('health-gates.yml scope must define Fetch planning history');
            }
            if (!(checkoutIndex < retryIndex && retryIndex < fetchHistoryIndex)) {
                throw new Error(
                    `health-gates.yml scope Checkout and ${RETRY_STEP_NAME} must precede Fetch planning history`
                );
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} must run immediately after Checkout`);
            }
            const retry = toObject(steps[retryIndex], `health-gates.yml scope ${RETRY_STEP_NAME}`);
            if (retry.if !== RETRY_CONDITION) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} must run only when ${RETRY_CONDITION}`);
            }
            const retryTimeout = retry['timeout-minutes'];
            if (
                typeof retryTimeout !== 'number' ||
                !Number.isInteger(retryTimeout) ||
                retryTimeout < 1 ||
                retryTimeout > 4
            ) {
                throw new Error(
                    `health-gates.yml scope ${RETRY_STEP_NAME} timeout-minutes must be an integer between 1 and 4`
                );
            }
            if (retryTimeout !== 4) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} timeout-minutes must be 4`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} must use the same action as Checkout`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`health-gates.yml scope ${RETRY_STEP_NAME} must not set continue-on-error`);
            }

            const softSteps = steps.filter((step) => step['continue-on-error'] === true);
            const softStepNames = softSteps.map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (!isDeepStrictEqual(softStepNames, ['Checkout', 'Set up Node'])) {
                throw new Error(
                    'health-gates.yml scope may soft-fail only Checkout (allowlisted for the retry) and the pre-existing Set up Node step'
                );
            }
            for (const step of steps.slice(retryIndex + 1)) {
                if (step.if !== undefined) {
                    const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                    throw new Error(
                        `health-gates.yml scope ${label} must keep the default success() condition after the retry`
                    );
                }
            }

            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0) {
                throw new Error('health-gates.yml scope job must declare an integer timeout-minutes');
            }
            if (jobTimeout !== 36) {
                throw new Error('health-gates.yml scope job must keep timeout-minutes: 36');
            }
            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `health-gates.yml scope step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }
        };

        const mutateScopeSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'health-gates.yml', 'scope');
            const steps = toArray(job.steps, 'scope steps').map((step) => toObject(step, 'scope step'));
            mutate(steps);
            job.steps = steps;
            setJob(cloned, 'health-gates.yml', 'scope', job);
            return cloned;
        };

        const scopeStepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        const mutateRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateScopeSteps((steps) => {
                mutate(scopeStepNamed(steps, RETRY_STEP_NAME));
            });

        it('accepts the real workflows with Checkout as the only allowlisted soft scope step', () => {
            expect(() => assertScopeCheckoutRetry(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects a second soft scope step or a softened retry through assertNoContinueOnError', () => {
            const secondSoftStep = mutateScopeSteps((steps) => {
                scopeStepNamed(steps, 'Install dependencies')['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(secondSoftStep, localActions)).toThrow('continue-on-error');
            expect(() => assertScopeCheckoutRetry(secondSoftStep)).toThrow('soft-fail only');

            const softenedRetry = mutateRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertScopeCheckoutRetry(softenedRetry)).toThrow('must not set continue-on-error');
        });

        it('rejects a missing retry or a retry that is not conditioned on the first failure', () => {
            const missingRetry = mutateScopeSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                steps.splice(retryIndex, 1);
            });
            expect(() => assertScopeCheckoutRetry(missingRetry)).toThrow(RETRY_STEP_NAME);

            const removedIf = mutateRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertScopeCheckoutRetry(removedIf)).toThrow(RETRY_CONDITION);

            const unconditional = mutateRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertScopeCheckoutRetry(unconditional)).toThrow(RETRY_CONDITION);

            const differentCondition = mutateRetry((retry) => {
                retry.if = "${{ steps.scope-checkout.outcome == 'success' }}";
            });
            expect(() => assertScopeCheckoutRetry(differentCondition)).toThrow(RETRY_CONDITION);
        });

        it('rejects a missing, non-integer, or widened retry timeout', () => {
            const missingTimeout = mutateRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertScopeCheckoutRetry(missingTimeout)).toThrow('timeout-minutes');

            const widenedTimeout = mutateRetry((retry) => {
                retry['timeout-minutes'] = 5;
            });
            expect(() => assertScopeCheckoutRetry(widenedTimeout)).toThrow('timeout-minutes');

            const fractionalTimeout = mutateRetry((retry) => {
                retry['timeout-minutes'] = 1.5;
            });
            expect(() => assertScopeCheckoutRetry(fractionalTimeout)).toThrow('timeout-minutes');
        });

        it('rejects a retry that changes the action, with, or env of the first attempt', () => {
            const changedUses = mutateRetry((retry) => {
                retry.uses = 'actions/checkout@v4';
            });
            expect(() => assertScopeCheckoutRetry(changedUses)).toThrow('same action');

            const changedFetchDepth = mutateRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), 'fetch-depth': 1 };
            });
            expect(() => assertScopeCheckoutRetry(changedFetchDepth)).toThrow('deep-equal Checkout with');

            const changedEnv = mutateRetry((retry) => {
                retry.env = { ...toObject(retry.env, 'retry env'), GIT_HTTP_LOW_SPEED_TIME: '30' };
            });
            expect(() => assertScopeCheckoutRetry(changedEnv)).toThrow('deep-equal Checkout env');
        });

        it('rejects a first attempt missing its id or soft failure allowance', () => {
            const missingId = mutateScopeSteps((steps) => {
                delete scopeStepNamed(steps, 'Checkout').id;
            });
            expect(() => assertScopeCheckoutRetry(missingId)).toThrow('id: scope-checkout');

            const missingSoftFailure = mutateScopeSteps((steps) => {
                delete scopeStepNamed(steps, 'Checkout')['continue-on-error'];
            });
            expect(() => assertScopeCheckoutRetry(missingSoftFailure)).toThrow('continue-on-error');
        });

        it('rejects a first attempt that changes timeout, action, credentials, or low-speed env', () => {
            const shortenedTimeout = mutateScopeSteps((steps) => {
                scopeStepNamed(steps, 'Checkout')['timeout-minutes'] = 4;
            });
            expect(() => assertScopeCheckoutRetry(shortenedTimeout)).toThrow('timeout-minutes: 5');

            const changedUses = mutateScopeSteps((steps) => {
                scopeStepNamed(steps, 'Checkout').uses = 'actions/checkout@v4';
            });
            expect(() => assertScopeCheckoutRetry(changedUses)).toThrow('pinned actions/checkout');

            const persistedCredentials = mutateScopeSteps((steps) => {
                const checkout = scopeStepNamed(steps, 'Checkout');
                checkout.with = { ...toObject(checkout.with, 'checkout with'), 'persist-credentials': true };
            });
            expect(() => assertScopeCheckoutRetry(persistedCredentials)).toThrow('persist-credentials: false');

            const changedEnv = mutateScopeSteps((steps) => {
                const checkout = scopeStepNamed(steps, 'Checkout');
                checkout.env = { ...toObject(checkout.env, 'checkout env'), GIT_HTTP_LOW_SPEED_LIMIT: '0' };
            });
            expect(() => assertScopeCheckoutRetry(changedEnv)).toThrow('low-speed abort env');
        });

        it('rejects a retry moved after Fetch planning history', () => {
            const movedRetry = mutateScopeSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
                const retry = steps.splice(retryIndex, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing retry step');
                }
                const fetchHistoryIndex = steps.findIndex((step) => step.name === 'Fetch planning history');
                if (fetchHistoryIndex < 0) {
                    throw new Error('missing Fetch planning history');
                }
                steps.splice(fetchHistoryIndex + 1, 0, retry);
            });
            expect(() => assertScopeCheckoutRetry(movedRetry)).toThrow('precede Fetch planning history');
        });

        it('rejects downstream scope steps that could run after a failed retry', () => {
            for (const condition of ['always()', 'failure()']) {
                const conditional = mutateScopeSteps((steps) => {
                    scopeStepNamed(steps, 'Fetch planning history').if = condition;
                });
                expect(() => assertScopeCheckoutRetry(conditional), condition).toThrow('Fetch planning history');

                const conditionalInsertedStep = mutateScopeSteps((steps) => {
                    const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
                    steps.splice(retryIndex + 1, 0, {
                        name: 'Inserted after retry',
                        if: condition,
                        run: 'true',
                    });
                });
                expect(() => assertScopeCheckoutRetry(conditionalInsertedStep), condition).toThrow(
                    'Inserted after retry'
                );
            }
        });

        it('rejects a conditional first Checkout', () => {
            const conditionalCheckout = mutateScopeSteps((steps) => {
                scopeStepNamed(steps, 'Checkout').if = 'failure()';
            });
            expect(() => assertScopeCheckoutRetry(conditionalCheckout)).toThrow('Checkout must be unconditional');
        });

        it('rejects declared step timeouts that exceed the job budget', () => {
            const oversized = mutateScopeSteps((steps) => {
                scopeStepNamed(steps, 'Fetch planning history')['timeout-minutes'] = 20;
            });
            expect(() => assertScopeCheckoutRetry(oversized)).toThrow('exceeds the job timeout');
        });
    });

    describe('preflight checkout stall retry', () => {
        const CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const RETRY_STEP_NAME = 'Retry stalled preflight checkout';
        const RETRY_CONDITION = "steps.preflight-checkout.outcome == 'failure'";

        const assertPreflightCheckoutRetry = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'health-gates.yml', 'preflight');
            const steps = toArray(job.steps, 'health-gates.yml preflight steps').map((step) =>
                toObject(step, 'health-gates.yml preflight step')
            );
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            if (checkoutIndex < 0) {
                throw new Error('health-gates.yml preflight must define Checkout');
            }
            const checkout = toObject(steps[checkoutIndex], 'health-gates.yml preflight Checkout');
            if (checkout.id !== 'preflight-checkout') {
                throw new Error('health-gates.yml preflight Checkout must have id: preflight-checkout');
            }
            if (checkout.if !== undefined) {
                throw new Error('health-gates.yml preflight Checkout must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('health-gates.yml preflight Checkout must set continue-on-error: true');
            }
            if (checkout['timeout-minutes'] !== 5) {
                throw new Error('health-gates.yml preflight Checkout must keep timeout-minutes: 5');
            }
            if (checkout.uses !== CHECKOUT_USES) {
                throw new Error('health-gates.yml preflight Checkout must keep the pinned actions/checkout ref');
            }
            if (
                !isDeepStrictEqual(toObject(checkout.with, 'health-gates.yml preflight Checkout with'), {
                    'fetch-depth': 2,
                    'persist-credentials': false,
                })
            ) {
                throw new Error(
                    'health-gates.yml preflight Checkout must keep fetch-depth: 2 and persist-credentials: false'
                );
            }
            if (
                !isDeepStrictEqual(toObject(checkout.env, 'health-gates.yml preflight Checkout env'), {
                    GIT_HTTP_LOW_SPEED_LIMIT: '1000',
                    GIT_HTTP_LOW_SPEED_TIME: '60',
                })
            ) {
                throw new Error('health-gates.yml preflight Checkout must keep the low-speed abort env');
            }

            const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
            if (retryIndex < 0) {
                throw new Error(`health-gates.yml preflight must define ${RETRY_STEP_NAME}`);
            }
            const fetchHistoryIndex = steps.findIndex((step) => step.name === 'Fetch preflight history');
            if (fetchHistoryIndex < 0) {
                throw new Error('health-gates.yml preflight must define Fetch preflight history');
            }
            if (!(checkoutIndex < retryIndex && retryIndex < fetchHistoryIndex)) {
                throw new Error(
                    `health-gates.yml preflight Checkout and ${RETRY_STEP_NAME} must precede Fetch preflight history`
                );
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} must run immediately after Checkout`);
            }
            const retry = toObject(steps[retryIndex], `health-gates.yml preflight ${RETRY_STEP_NAME}`);
            if (retry.if !== RETRY_CONDITION) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} must run only when ${RETRY_CONDITION}`);
            }
            if (retry['timeout-minutes'] !== 4) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} timeout-minutes must be 4`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} must use the same action as Checkout`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`health-gates.yml preflight ${RETRY_STEP_NAME} must not set continue-on-error`);
            }

            const softSteps = steps.filter((step) => step['continue-on-error'] === true);
            const softStepNames = softSteps.map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (!isDeepStrictEqual(softStepNames, ['Checkout', 'Set up Node'])) {
                throw new Error(
                    'health-gates.yml preflight may soft-fail only Checkout (allowlisted for the retry) and Set up Node'
                );
            }
            for (const step of steps.slice(retryIndex + 1)) {
                if (step.if !== undefined) {
                    const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                    throw new Error(
                        `health-gates.yml preflight ${label} must keep the default success() condition after the retry`
                    );
                }
            }

            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout !== 30) {
                throw new Error('health-gates.yml preflight job must keep timeout-minutes: 30');
            }
            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `health-gates.yml preflight step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }
        };

        it('enforces credentialless checkout and bounded retry on preflight', () => {
            expect(() => assertPreflightCheckoutRetry(workflows)).not.toThrow();

            const persisted = cloneWorkflows(workflows);
            const job = getJob(persisted, 'health-gates.yml', 'preflight');
            const steps = toArray(job.steps, 'preflight steps').map((step) => toObject(step, 'step'));
            const retry = steps.find((step) => step.name === RETRY_STEP_NAME);
            if (retry === undefined) {
                throw new Error(`missing ${RETRY_STEP_NAME}`);
            }
            retry.with = { ...toObject(retry.with, 'retry with'), 'persist-credentials': true };
            job.steps = steps;
            setJob(persisted, 'health-gates.yml', 'preflight', job);
            expect(() => assertCredentiallessCheckouts(persisted)).toThrow('persist-credentials: false');
            expect(() => assertPreflightCheckoutRetry(persisted)).toThrow('deep-equal Checkout with');
        });
    });

    describe('required Gate and validation-gate summary jobs', () => {
        it('enforces Gate and validation-gate contracts and executes their verdict scripts', () => {
            expect(() => assertPullRequestGateWorkflows(workflows)).not.toThrow();
            const gateRun = assertHealthGatesWiring(workflows['health-gates.yml']);
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);

            const gatePass = spawnSync('bash', ['-c', gateRun], {
                env: {
                    ...runnerEnvironment,
                    DRAFT: 'false',
                    RESULTS: JSON.stringify({
                        preflight: { result: 'success' },
                        scope: { result: 'success' },
                        validation: { result: 'success' },
                    }),
                },
                encoding: 'utf8',
            });
            expect(gatePass.status).toBe(0);

            const gateDraft = spawnSync('bash', ['-c', gateRun], {
                env: {
                    ...runnerEnvironment,
                    DRAFT: 'true',
                    RESULTS: JSON.stringify({
                        preflight: { result: 'success' },
                        scope: { result: 'success' },
                        validation: { result: 'success' },
                    }),
                },
                encoding: 'utf8',
            });
            expect(gateDraft.status).not.toBe(0);

            const gateFailedValidation = spawnSync('bash', ['-c', gateRun], {
                env: {
                    ...runnerEnvironment,
                    DRAFT: 'false',
                    RESULTS: JSON.stringify({
                        preflight: { result: 'success' },
                        scope: { result: 'success' },
                        validation: { result: 'failure' },
                    }),
                },
                encoding: 'utf8',
            });
            expect(gateFailedValidation.status).not.toBe(0);

            const gateCancelledScope = spawnSync('bash', ['-c', gateRun], {
                env: {
                    ...runnerEnvironment,
                    DRAFT: 'false',
                    RESULTS: JSON.stringify({
                        preflight: { result: 'success' },
                        scope: { result: 'cancelled' },
                        validation: { result: 'skipped' },
                    }),
                },
                encoding: 'utf8',
            });
            expect(gateCancelledScope.status).not.toBe(0);

            for (const badResult of ['failure', 'skipped', 'cancelled'] as const) {
                const gateBadPreflight = spawnSync('bash', ['-c', gateRun], {
                    env: {
                        ...runnerEnvironment,
                        DRAFT: 'false',
                        RESULTS: JSON.stringify({
                            preflight: { result: badResult },
                            scope: { result: 'success' },
                            validation: { result: 'success' },
                        }),
                    },
                    encoding: 'utf8',
                });
                expect(gateBadPreflight.status, `preflight=${badResult}`).not.toBe(0);
            }

            const gateMissingPreflight = spawnSync('bash', ['-c', gateRun], {
                env: {
                    ...runnerEnvironment,
                    DRAFT: 'false',
                    RESULTS: JSON.stringify({
                        scope: { result: 'success' },
                        validation: { result: 'success' },
                    }),
                },
                encoding: 'utf8',
            });
            expect(gateMissingPreflight.status).not.toBe(0);

            const validationPass = spawnSync('bash', ['-c', validationGateRun], {
                env: { ...runnerEnvironment, PULL_REQUEST: 'true', RESULTS: makeValidationResults() },
                encoding: 'utf8',
            });
            expect(validationPass.status).toBe(0);

            const validationFail = spawnSync('bash', ['-c', validationGateRun], {
                env: {
                    ...runnerEnvironment,
                    PULL_REQUEST: 'true',
                    RESULTS: makeValidationResults({ lint: { result: 'failure' } }),
                },
                encoding: 'utf8',
            });
            expect(validationFail.status).not.toBe(0);

            const validationCancelled = spawnSync('bash', ['-c', validationGateRun], {
                env: {
                    ...runnerEnvironment,
                    PULL_REQUEST: 'true',
                    RESULTS: makeValidationResults({ static: { result: 'cancelled' } }),
                },
                encoding: 'utf8',
            });
            expect(validationCancelled.status).not.toBe(0);
        });

        it('selects and requires the WASM rebuild freshness job, and refuses skipped results when it should run', () => {
            expect(wasmFreshnessTriggerPaths()).toContain('scripts/wasmFreshness.ts');
            expect(wasmFreshnessTriggerPaths()).toContain('scripts/buildWasmPackage.ts');

            const decide = getJob(workflows, 'validation.yml', 'decide');
            const outputs = toObject(decide.outputs, 'decide outputs');
            expect(outputs.wasm).toBe('${{ steps.scope.outputs.wasm }}');
            const workflowCall = toObject(
                toObject(workflows['validation.yml'], 'validation.yml').on,
                'validation.yml on'
            );
            expect(
                toObject(toObject(workflowCall.workflow_call, 'workflow_call').outputs, 'workflow_call outputs').wasm
            ).toEqual({
                description: 'Whether the head touches WASM generation inputs.',
                value: '${{ jobs.decide.outputs.wasm }}',
            });

            const decideSteps = toArray(decide.steps, 'decide steps').map((step) => toObject(step, 'decide step'));
            const filterSteps = decideSteps.filter(
                (step) =>
                    step.name === 'Filter changed paths' ||
                    step.name === 'Retry changed-paths filter after a transient API failure'
            );
            expect(filterSteps.map((step) => step.name)).toEqual([
                'Filter changed paths',
                'Retry changed-paths filter after a transient API failure',
            ]);
            for (const filterStep of filterSteps) {
                const filterText = toObject(filterStep.with, 'filter with').filters;
                expect(typeof filterText).toBe('string');
                const filters = toObject(parseDocument(String(filterText)).toJS(), 'filters');
                expect(toArray(filters.wasm, 'wasm filter').map(String).sort()).toEqual(
                    wasmFreshnessTriggerPaths().sort()
                );
            }

            const job = getJob(workflows, 'validation.yml', 'wasm-freshness');
            expect(job.name).toBe('WASM artifact freshness');
            expect(job.needs).toEqual('decide');
            expect(job.if).toBe("(needs.decide.outputs.wasm == 'true')");
            const steps = toArray(job.steps, 'wasm freshness steps').map((step) =>
                toObject(step, 'wasm freshness step')
            );
            const checkout = steps.find((step) => step.name === 'Checkout');
            expect(checkout?.id).toBe('wasm-freshness-checkout');
            expect(checkout?.['timeout-minutes']).toBe(4);
            expect(checkout?.['continue-on-error']).toBe(true);
            expect(toObject(checkout?.with, 'wasm checkout with')).toEqual({
                ref: '${{ github.event.pull_request.head.sha }}',
                'fetch-depth': 0,
                'persist-credentials': false,
            });
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            const retry = steps[checkoutIndex + 1];
            expect(retry).toMatchObject({
                name: 'Retry stalled checkout',
                if: "steps.wasm-freshness-checkout.outcome == 'failure'",
                'timeout-minutes': 4,
            });
            expect(retry?.['continue-on-error']).toBeUndefined();
            const pins = steps.find((step) => step.name === 'Resolve pinned WASM toolchain');
            expect(pins?.id).toBe('wasm-pins');
            expect(pins?.run).toBe('node scripts/wasmFreshness.ts pins');
            const check = steps.find((step) => step.name === 'Verify WASM artifact freshness');
            expect(check?.run).toBe('node scripts/wasmFreshness.ts check');
            expect(check?.id).toBe('wasm-freshness-check');
            expect(toObject(check?.env, 'wasm check env')).toEqual({
                BASE_SHA: '${{ github.event.pull_request.base.sha }}',
                HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
            });
            const upload = steps.find((step) => step.name === 'Upload rebuilt WASM on freshness failure');
            expect(upload?.if).toBe("${{ failure() && steps.wasm-freshness-check.outcome == 'failure' }}");
            expect(upload?.uses).toBe('actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9');
            expect(toObject(upload?.with, 'wasm freshness failure upload with')).toEqual({
                name: 'wasm-freshness-rebuild-${{ github.event.pull_request.head.sha }}-${{ github.run_id }}-${{ github.run_attempt }}',
                path: 'public/wasm',
                'if-no-files-found': 'ignore',
                'retention-days': 1,
            });
            expect(steps.find((step) => step.name === 'Add the WASM compilation target')?.run).toBe(
                'rustup target add wasm32-unknown-unknown --toolchain "$RUST_TOOLCHAIN"'
            );
            expect(steps.find((step) => step.name === 'Install pinned wasm-pack')?.run).toBe(
                'cargo install wasm-pack --version "$WASM_PACK_VERSION" --locked'
            );
            expect(steps.find((step) => step.name === 'Install the pinned Rust toolchain')?.run).toBe(
                'bash scripts/ensurePinnedRustToolchain.sh "${{ steps.pinned-toolchain.outputs.cache-hit }}"'
            );

            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            expect(toArray(gate.needs, 'validation-gate needs')).toContain('wasm-freshness');
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            expect(validationGateRun).toContain('.["wasm-freshness"].result == selected(.decide.outputs.wasm)');

            const runGate = (results: string): number | null =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: { ...runnerEnvironment, PULL_REQUEST: 'true', RESULTS: results },
                    encoding: 'utf8',
                }).status;
            const base = toObject(JSON.parse(makeValidationResults()), 'validation results');
            expect(runGate(JSON.stringify(base))).toBe(0);
            const required = structuredClone(base);
            const requiredDecide = toObject(required.decide, 'required decide result');
            const requiredOutputs = toObject(requiredDecide.outputs, 'required decide outputs');
            requiredOutputs.wasm = 'true';
            requiredDecide.outputs = requiredOutputs;
            required.decide = requiredDecide;
            required['wasm-freshness'] = { result: 'success' };
            expect(runGate(JSON.stringify(required))).toBe(0);
            const skippedRequired = structuredClone(required);
            skippedRequired['wasm-freshness'] = {
                ...toObject(skippedRequired['wasm-freshness'], 'required wasm result'),
                result: 'skipped',
            };
            expect(runGate(JSON.stringify(skippedRequired))).not.toBe(0);
            const unselectedSuccess = structuredClone(base);
            unselectedSuccess['wasm-freshness'] = {
                ...toObject(unselectedSuccess['wasm-freshness'], 'baseline wasm result'),
                result: 'success',
            };
            expect(runGate(JSON.stringify(unselectedSuccess))).not.toBe(0);

            const resolveScope = toArray(decide.steps, 'decide steps')
                .map((step) => toObject(step, 'decide step'))
                .find((step) => step.name === 'Resolve scope');
            const run = resolveScope?.run;
            expect(typeof run).toBe('string');
            const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-wasm-scope-'));
            try {
                const output = join(temporary, 'outputs');
                writeFileSync(output, '');
                const scopeRun = spawnSync('bash', ['-c', String(run)], {
                    env: {
                        ...runnerEnvironment,
                        EVENT: 'pull_request',
                        PROFILE: 'broad',
                        RUST: 'false',
                        NATIVE_LINUX: 'false',
                        E2E: 'false',
                        WEB: 'false',
                        WASM: 'true',
                        BOUNDARIES: 'false',
                        UNCLASSIFIED: 'false',
                        GITHUB_OUTPUT: output,
                    },
                    encoding: 'utf8',
                });
                expect(scopeRun.status, scopeRun.stderr).toBe(0);
                const scopeOutput = readFileSync(output, 'utf8');
                expect(scopeOutput).toContain('wasm=true\n');
                expect(scopeOutput).toContain('code=true\n');
                writeFileSync(output, '');
                const docsRun = spawnSync('bash', ['-c', String(run)], {
                    env: {
                        ...runnerEnvironment,
                        EVENT: 'pull_request',
                        PROFILE: 'docs',
                        RUST: 'false',
                        NATIVE_LINUX: 'false',
                        E2E: 'false',
                        WEB: 'false',
                        WASM: 'true',
                        BOUNDARIES: 'false',
                        UNCLASSIFIED: 'false',
                        GITHUB_OUTPUT: output,
                    },
                    encoding: 'utf8',
                });
                expect(docsRun.status, docsRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('wasm=false\n');
            } finally {
                rmSync(temporary, { recursive: true, force: true });
            }
        });

        it('selects and requires the Linux native crate job, and refuses failed or skipped results when it should run', () => {
            const decide = getJob(workflows, 'validation.yml', 'decide');
            const outputs = toObject(decide.outputs, 'decide outputs');
            expect(outputs.native_linux).toBe('${{ steps.scope.outputs.native_linux }}');
            const workflowCall = toObject(
                toObject(workflows['validation.yml'], 'validation.yml').on,
                'validation.yml on'
            );
            expect(
                toObject(toObject(workflowCall.workflow_call, 'workflow_call').outputs, 'workflow_call outputs')
                    .native_linux
            ).toEqual({
                description:
                    'Whether the head touches sourdaw-native, its crate dependencies, workspace manifests, or the Rust toolchain.',
                value: '${{ jobs.decide.outputs.native_linux }}',
            });

            const nativeLinuxTriggerPaths = [
                'crates/sourdaw-native/src/lib.rs',
                'crates/daw-core/src/lib.rs',
                'crates/daw-collab/src/lib.rs',
                'crates/daw-engine/src/lib.rs',
                'crates/daw-plugin-host/src/lib.rs',
                'crates/daw-dsp/src/lib.rs',
                'crates/daw-io/src/lib.rs',
                'crates/proof-chamber/src/lib.rs',
                'crates/scoring/src/lib.rs',
                'crates/sourdaw-harness-fx/src/lib.rs',
                'Cargo.toml',
                'Cargo.lock',
                '.cargo/config.toml',
                'rust-toolchain.toml',
                'scripts/ensurePinnedRustToolchain.sh',
                'scripts/aptWithoutMicrosoftFeed.sh',
                '.github/workflows/validation.yml',
                '.github/workflows/cargo-dependency-seed.yml',
                'src/modules/Project/services/__tests__/fixtures/scalaParity.json',
            ] as const;
            const nativeLinuxNonTriggerPaths = [
                'crates/daw-wasm-decoder/src/lib.rs',
                'crates/sourdaw-harness-tone/src/lib.rs',
                'src/app/bootstrap.ts',
            ] as const;

            const decideSteps = toArray(decide.steps, 'decide steps').map((step) => toObject(step, 'decide step'));
            const filterSteps = decideSteps.filter(
                (step) =>
                    step.name === 'Filter changed paths' ||
                    step.name === 'Retry changed-paths filter after a transient API failure'
            );
            expect(filterSteps.map((step) => step.name)).toEqual([
                'Filter changed paths',
                'Retry changed-paths filter after a transient API failure',
            ]);
            for (const filterStep of filterSteps) {
                const label = String(filterStep.name);
                const scopes = parseValidationFilterScopes(
                    String(toObject(filterStep.with, 'filter with').filters),
                    label
                );
                for (const triggerPath of nativeLinuxTriggerPaths) {
                    assertValidationScopeExpectations(label, scopes, [triggerPath], { native_linux: true });
                }
                for (const nonTriggerPath of nativeLinuxNonTriggerPaths) {
                    assertValidationScopeExpectations(label, scopes, [nonTriggerPath], { native_linux: false });
                }
            }

            const job = getJob(workflows, 'validation.yml', 'native-linux');
            expect(job.name).toBe('Native crate (Linux)');
            expect(job.needs).toBe('decide');
            expect(job.if).toBe("needs.decide.outputs.native_linux == 'true'");
            expect(job['runs-on']).toBe('ubuntu-latest');
            expect(job['timeout-minutes']).toBe(60);
            expect(job['continue-on-error']).toBeUndefined();

            const steps = toArray(job.steps, 'native-linux steps').map((step) => toObject(step, 'native-linux step'));
            const checkout = steps.find((step) => step.name === 'Checkout');
            expect(checkout?.uses).toBe('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
            expect(toObject(checkout?.with, 'native-linux checkout with')).toEqual({ 'persist-credentials': false });

            const alsa = steps.find((step) => step.name === 'Install ALSA development headers');
            expect(alsa?.shell).toBe('bash');
            expect(alsa?.['timeout-minutes']).toBe(30);
            expect(String(alsa?.run)).toContain(
                "scripts/aptWithoutMicrosoftFeed.sh --deadline 8m -- bash -c 'apt-get update && apt-get install -y libasound2-dev'"
            );

            const toolchainRestore = steps.find((step) => step.name === 'Restore pinned Rust toolchain');
            expect(toolchainRestore?.id).toBe('pinned-toolchain');
            expect(toolchainRestore?.uses).toBe('actions/cache/restore@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
            expect(toObject(toolchainRestore?.with, 'native-linux toolchain restore with')).toEqual({
                path: '~/.rustup/toolchains',
                key: "pinned-rust-v1-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('rust-toolchain.toml') }}",
            });

            const toolchainInstall = steps.find((step) => step.name === 'Install the pinned Rust toolchain');
            expect(toolchainInstall?.run).toBe(
                'bash scripts/ensurePinnedRustToolchain.sh "${{ steps.pinned-toolchain.outputs.cache-hit }}"'
            );

            const rustCache = steps.find((step) => step.name === 'Cache cargo build');
            expect(rustCache?.uses).toBe('Swatinem/rust-cache@d1527c8f67ef9af357290475d4af4b0fab8f12e0');

            const cargoDeps = steps.find((step) => step.name === 'Cache Cargo dependencies');
            expect(cargoDeps?.id).toBe('cargo-deps');
            expect(cargoDeps?.uses).toBe('actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9');
            const cargoDepsWith = toObject(cargoDeps?.with, 'native-linux cargo-deps with');
            expect(String(cargoDepsWith.path).trim()).toBe('~/.cargo/registry\n~/.cargo/git');
            expect(cargoDepsWith.key).toBe(
                "cargo-deps-v1-${{ runner.os }}-${{ runner.arch }}-${{ github.job }}-${{ hashFiles('Cargo.lock', '**/Cargo.toml', '.cargo/config.toml', 'rust-toolchain.toml') }}"
            );

            const expectedCargoEnv = {
                CARGO_HTTP_MULTIPLEXING: 'false',
                CARGO_NET_OFFLINE: "${{ steps.cargo-deps.outputs.cache-hit == 'true' && 'true' || 'false' }}",
            };
            const lintStep = steps.find((step) => step.name === 'Lint the native crate');
            expect(toObject(lintStep?.env, 'native-linux lint env')).toEqual(expectedCargoEnv);
            expect(lintStep?.run).toBe('cargo clippy --package sourdaw-native --all-targets --features napi-addon');

            const testStep = steps.find((step) => step.name === 'Test the native crate');
            expect(toObject(testStep?.env, 'native-linux test env')).toEqual(expectedCargoEnv);
            expect(testStep?.run).toBe(
                'cargo test --package sourdaw-native --features napi-addon -- --exact --skip commands::midi::tests::ports::a_virtual_port_keeps_its_id_across_enumerations_and_instances --skip shutdown::tests::the_cascade_releases_the_open_midi_input'
            );

            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            expect(toArray(gate.needs, 'validation-gate needs')).toContain('native-linux');
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            expect(validationGateRun).toContain('.["native-linux"].result == selected(.decide.outputs.native_linux)');

            const runGate = (results: string): number | null =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: { ...runnerEnvironment, PULL_REQUEST: 'true', RESULTS: results },
                    encoding: 'utf8',
                }).status;
            const base = toObject(JSON.parse(makeValidationResults()), 'validation results');
            expect(runGate(JSON.stringify(base))).toBe(0);

            const required = structuredClone(base);
            const requiredDecide = toObject(required.decide, 'required decide result');
            const requiredOutputs = toObject(requiredDecide.outputs, 'required decide outputs');
            requiredOutputs.native_linux = 'true';
            requiredDecide.outputs = requiredOutputs;
            required.decide = requiredDecide;
            required['native-linux'] = { result: 'success' };
            expect(runGate(JSON.stringify(required))).toBe(0);

            for (const badResult of ['failure', 'cancelled', 'skipped'] as const) {
                const rejected = structuredClone(required);
                rejected['native-linux'] = { result: badResult };
                expect(runGate(JSON.stringify(rejected)), `native_linux=true with ${badResult}`).not.toBe(0);
            }

            const unselectedSuccess = structuredClone(base);
            unselectedSuccess['native-linux'] = { result: 'success' };
            expect(runGate(JSON.stringify(unselectedSuccess))).not.toBe(0);

            const resolveScope = decideSteps.find((step) => step.name === 'Resolve scope');
            const run = resolveScope?.run;
            expect(typeof run).toBe('string');
            const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-native-linux-scope-'));
            try {
                const output = join(temporary, 'outputs');
                const runScope = (extraEnv: Record<string, string>) => {
                    writeFileSync(output, '');
                    return spawnSync('bash', ['-c', String(run)], {
                        env: {
                            ...runnerEnvironment,
                            EVENT: 'pull_request',
                            PROFILE: 'broad',
                            RUST: 'false',
                            NATIVE_LINUX: 'false',
                            E2E: 'false',
                            WEB: 'false',
                            WASM: 'false',
                            BOUNDARIES: 'false',
                            UNCLASSIFIED: 'false',
                            GITHUB_OUTPUT: output,
                            ...extraEnv,
                        },
                        encoding: 'utf8',
                    });
                };

                const broadNative = runScope({ PROFILE: 'broad', NATIVE_LINUX: 'true' });
                expect(broadNative.status, broadNative.stderr).toBe(0);
                const broadNativeOutput = readFileSync(output, 'utf8');
                expect(broadNativeOutput).toContain('native_linux=true\n');
                expect(broadNativeOutput).toContain('code=true\n');

                for (const profile of ['docs', 'tooling'] as const) {
                    const narrowRun = runScope({ PROFILE: profile, NATIVE_LINUX: 'true' });
                    expect(narrowRun.status, narrowRun.stderr).toBe(0);
                    expect(readFileSync(output, 'utf8'), profile).toContain('native_linux=false\n');
                }

                const unclassifiedRun = runScope({ UNCLASSIFIED: 'true', NATIVE_LINUX: 'false' });
                expect(unclassifiedRun.status, unclassifiedRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('native_linux=true\n');

                const emptyVerdict = runScope({ NATIVE_LINUX: '' });
                expect(emptyVerdict.status).not.toBe(0);
            } finally {
                rmSync(temporary, { recursive: true, force: true });
            }
        });

        it('selects and requires the module boundaries job, and refuses failed or skipped results when it should run', () => {
            const decide = getJob(workflows, 'validation.yml', 'decide');
            const outputs = toObject(decide.outputs, 'decide outputs');
            expect(outputs.boundaries).toBe('${{ steps.scope.outputs.boundaries }}');
            const workflowCall = toObject(
                toObject(workflows['validation.yml'], 'validation.yml').on,
                'validation.yml on'
            );
            expect(
                toObject(toObject(workflowCall.workflow_call, 'workflow_call').outputs, 'workflow_call outputs')
                    .boundaries
            ).toEqual({
                description: 'Whether the head touches module-boundary inputs.',
                value: '${{ jobs.decide.outputs.boundaries }}',
            });

            const boundaryTriggerPaths = [
                'src/app/bootstrap.ts',
                'tests/unit/example.spec.ts',
                'scripts/__tests__/healthGatesWorkflow.spec.ts',
                'scripts/prValidationScope.ts',
                'scripts/check-dependency-boundaries.mjs',
                'scripts/boundaries/dependency-cruiser.types.cjs',
                'electron/channels.ts',
                'public/wasm/daw-dsp/daw_dsp.js',
                'public/wasm/daw-dsp/package.json',
                'crates/daw-dsp/benches/wasm/server.mjs',
                'crates/daw-dsp/benches/wasm/server.d.mts',
                'crates/proof-chamber/tests/fixtures/infinite_space_patch.json',
                '.agents/ui-scripts/utils.ts',
                '.dependency-cruiser.cjs',
                '.dependency-cruiser-known-violations-contract-reexports.json',
                '.dependency-cruiser-warning-census.json',
                'tsconfig.json',
                'tsconfig.test.json',
                'vite.config.ts',
                'vite-env.d.ts',
                'playwright.config.ts',
                'eslint.config.mjs',
                'package.json',
                'pnpm-lock.yaml',
                '.github/workflows/validation.yml',
                '.github/workflows/health-gates.yml',
            ] as const;
            const boundaryNonTriggerPaths = [
                'docs/architecture.md',
                'README.md',
                'crates/daw-dsp/src/lib.rs',
                'release/open-source-inventory.json',
            ] as const;

            const decideSteps = toArray(decide.steps, 'decide steps').map((step) => toObject(step, 'decide step'));
            const filterSteps = decideSteps.filter(
                (step) =>
                    step.name === 'Filter changed paths' ||
                    step.name === 'Retry changed-paths filter after a transient API failure'
            );
            expect(filterSteps.map((step) => step.name)).toEqual([
                'Filter changed paths',
                'Retry changed-paths filter after a transient API failure',
            ]);
            for (const filterStep of filterSteps) {
                const label = String(filterStep.name);
                const scopes = parseValidationFilterScopes(
                    String(toObject(filterStep.with, 'filter with').filters),
                    label
                );
                for (const triggerPath of boundaryTriggerPaths) {
                    assertValidationScopeExpectations(label, scopes, [triggerPath], { boundaries: true });
                }
                for (const nonTriggerPath of boundaryNonTriggerPaths) {
                    assertValidationScopeExpectations(label, scopes, [nonTriggerPath], { boundaries: false });
                }
            }

            const job = getJob(workflows, 'validation.yml', 'boundaries');
            expect(job.name).toBe('Module boundaries');
            expect(job.needs).toBe('decide');
            expect(job.if).toBe("needs.decide.outputs.boundaries == 'true'");
            expect(job['runs-on']).toBe('ubuntu-latest');
            expect(job['timeout-minutes']).toBe(20);
            expect(job['continue-on-error']).toBeUndefined();

            const steps = toArray(job.steps, 'boundaries steps').map((step) => toObject(step, 'boundaries step'));
            const checkout = steps.find((step) => step.name === 'Checkout');
            expect(checkout?.uses).toBe('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
            expect(toObject(checkout?.with, 'boundaries checkout with')).toEqual({ 'persist-credentials': false });

            const setupPnpm = steps.find((step) => step.name === 'Set up pnpm');
            expect(setupPnpm?.uses).toBe('./.github/actions/setup-pnpm');
            expect(toObject(setupPnpm?.with, 'boundaries setup-pnpm with')).toEqual({
                package_json_file: 'package.json',
            });

            const setupNode = steps.find((step) => step.name === 'Set up Node');
            expect(setupNode?.uses).toBe('actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1');
            expect(setupNode?.['timeout-minutes']).toBe(3);
            expect(setupNode?.['continue-on-error']).toBe(true);
            expect(toObject(setupNode?.with, 'boundaries setup-node with')).toEqual({
                'node-version': '${{ env.NODE_VERSION }}',
                cache: 'pnpm',
            });

            const installStep = steps.find((step) => step.name === 'Install dependencies');
            expect(installStep?.if).toBeUndefined();
            expect(installStep?.run).toBe('pnpm install --frozen-lockfile');

            const validateStep = steps.find((step) => step.name === 'Validate the dependency graph');
            expect(validateStep?.if).toBeUndefined();
            expect(validateStep?.run).toBe('pnpm deps:validate');

            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            expect(toArray(gate.needs, 'validation-gate needs')).toContain('boundaries');
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            expect(validationGateRun).toContain('.boundaries.result == selected(.decide.outputs.boundaries)');

            const runGate = (results: string): number | null =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: { ...runnerEnvironment, PULL_REQUEST: 'true', RESULTS: results },
                    encoding: 'utf8',
                }).status;
            const unselected = toObject(JSON.parse(makeValidationResults()), 'validation results');
            const unselectedDecide = toObject(unselected.decide, 'unselected decide result');
            const unselectedOutputs = toObject(unselectedDecide.outputs, 'unselected decide outputs');
            unselectedOutputs.boundaries = 'false';
            unselectedDecide.outputs = unselectedOutputs;
            unselected.decide = unselectedDecide;
            unselected.boundaries = { result: 'skipped' };
            expect(runGate(JSON.stringify(unselected))).toBe(0);

            const unselectedSuccess = structuredClone(unselected);
            unselectedSuccess.boundaries = { result: 'success' };
            expect(runGate(JSON.stringify(unselectedSuccess))).not.toBe(0);

            const required = toObject(JSON.parse(makeValidationResults()), 'required validation results');
            expect(runGate(JSON.stringify(required))).toBe(0);

            for (const badResult of ['failure', 'cancelled', 'skipped'] as const) {
                const rejected = structuredClone(required);
                rejected.boundaries = { result: badResult };
                expect(runGate(JSON.stringify(rejected)), `boundaries=true with ${badResult}`).not.toBe(0);
            }

            const resolveScope = decideSteps.find((step) => step.name === 'Resolve scope');
            const run = resolveScope?.run;
            expect(typeof run).toBe('string');
            const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-boundaries-scope-'));
            try {
                const output = join(temporary, 'outputs');
                const runScope = (extraEnv: Record<string, string>) => {
                    writeFileSync(output, '');
                    return spawnSync('bash', ['-c', String(run)], {
                        env: {
                            ...runnerEnvironment,
                            EVENT: 'pull_request',
                            PROFILE: 'broad',
                            RUST: 'false',
                            NATIVE_LINUX: 'false',
                            E2E: 'false',
                            WEB: 'false',
                            WASM: 'false',
                            BOUNDARIES: 'false',
                            UNCLASSIFIED: 'false',
                            GITHUB_OUTPUT: output,
                            ...extraEnv,
                        },
                        encoding: 'utf8',
                    });
                };

                const broadBoundaries = runScope({ PROFILE: 'broad', BOUNDARIES: 'true' });
                expect(broadBoundaries.status, broadBoundaries.stderr).toBe(0);
                const broadBoundariesOutput = readFileSync(output, 'utf8');
                expect(broadBoundariesOutput).toContain('boundaries=true\n');
                expect(broadBoundariesOutput).toContain('code=true\n');

                const docsRun = runScope({ PROFILE: 'docs', BOUNDARIES: 'true' });
                expect(docsRun.status, docsRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('boundaries=false\n');

                const toolingSelectedRun = runScope({ PROFILE: 'tooling', BOUNDARIES: 'true' });
                expect(toolingSelectedRun.status, toolingSelectedRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('boundaries=true\n');

                const toolingUnselectedRun = runScope({
                    PROFILE: 'tooling',
                    BOUNDARIES: 'false',
                    UNCLASSIFIED: 'true',
                });
                expect(toolingUnselectedRun.status, toolingUnselectedRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('boundaries=false\n');

                const unclassifiedRun = runScope({ UNCLASSIFIED: 'true', BOUNDARIES: 'false' });
                expect(unclassifiedRun.status, unclassifiedRun.stderr).toBe(0);
                expect(readFileSync(output, 'utf8')).toContain('boundaries=true\n');

                const emptyVerdict = runScope({ BOUNDARIES: '' });
                expect(emptyVerdict.status).not.toBe(0);
            } finally {
                rmSync(temporary, { recursive: true, force: true });
            }
        });

        it('requires dependency-review and pr-secrets to match the pull-request selection in validation-gate', () => {
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);

            const baseResults = (): JsonObject => toObject(JSON.parse(makeValidationResults()), 'validation results');
            const runValidationGate = (pullRequest: 'true' | 'false', results: JsonObject) =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: { ...runnerEnvironment, PULL_REQUEST: pullRequest, RESULTS: JSON.stringify(results) },
                    encoding: 'utf8',
                });
            const expectRejected = (result: ReturnType<typeof runValidationGate>, label: string): void => {
                expect(result.status, label).toBe(1);
                expect(result.stdout.trim(), label).toBe('false');
                expect(result.stderr, label).toBe('');
            };
            const expectAccepted = (result: ReturnType<typeof runValidationGate>, label: string): void => {
                expect(result.status, `${label}: ${result.stderr}`).toBe(0);
                expect(result.stderr, label).toBe('');
            };

            const nonPrBase = baseResults();
            nonPrBase['dependency-review'] = { result: 'skipped' };
            nonPrBase['pr-secrets'] = { result: 'skipped' };
            expectAccepted(runValidationGate('false', nonPrBase), 'non-PR baseline');

            for (const job of ['dependency-review', 'pr-secrets'] as const) {
                for (const badResult of ['failure', 'cancelled', 'skipped'] as const) {
                    const prResults = baseResults();
                    prResults[job] = { result: badResult };
                    expectRejected(runValidationGate('true', prResults), `PR ${job}=${badResult}`);
                }

                const prMissing = baseResults();
                delete prMissing[job];
                expectRejected(runValidationGate('true', prMissing), `PR ${job} missing`);

                const nonPrResults = baseResults();
                nonPrResults['dependency-review'] = { result: 'skipped' };
                nonPrResults['pr-secrets'] = { result: 'skipped' };

                for (const badResult of ['success', 'failure', 'cancelled'] as const) {
                    expectRejected(
                        runValidationGate('false', { ...nonPrResults, [job]: { result: badResult } }),
                        `non-PR ${job}=${badResult}`
                    );
                }

                delete nonPrResults[job];
                expectRejected(runValidationGate('false', nonPrResults), `non-PR ${job} missing`);
            }
        });

        it('rejects weakening Gate, repointing validation, or dropping validation-gate steps or needs', () => {
            const noAlways = cloneWorkflows(workflows);
            const gateJob = getJob(noAlways, 'health-gates.yml', 'gate');
            delete gateJob.if;
            setJob(noAlways, 'health-gates.yml', 'gate', gateJob);
            expect(() => assertPullRequestGateWorkflows(noAlways)).toThrow('cancellation');

            const unguardedPreflight = cloneWorkflows(workflows);
            const preflightJob = getJob(unguardedPreflight, 'health-gates.yml', 'preflight');
            delete preflightJob.if;
            setJob(unguardedPreflight, 'health-gates.yml', 'preflight', preflightJob);
            expect(() => assertPullRequestGateWorkflows(unguardedPreflight)).toThrow('non-draft pull request');

            const repointedValidation = cloneWorkflows(workflows);
            const validationJob = getJob(repointedValidation, 'health-gates.yml', 'validation');
            validationJob.uses = './.github/workflows/nightly.yml';
            setJob(repointedValidation, 'health-gates.yml', 'validation', validationJob);
            expect(() => assertHealthGatesWiring(repointedValidation['health-gates.yml'])).toThrow('validation.yml');

            const extraNeed = cloneWorkflows(workflows);
            const extraNeedGate = getJob(extraNeed, 'health-gates.yml', 'gate');
            extraNeedGate.needs = ['preflight', 'scope', 'validation', 'extra'];
            setJob(extraNeed, 'health-gates.yml', 'gate', extraNeedGate);
            expect(() => assertHealthGatesWiring(extraNeed['health-gates.yml'])).toThrow('gate.needs');

            const emptyValidationGate = cloneWorkflows(workflows);
            const emptyGate = getJob(emptyValidationGate, 'validation.yml', 'validation-gate');
            emptyGate.steps = [];
            setJob(emptyValidationGate, 'validation.yml', 'validation-gate', emptyGate);
            expect(() => assertValidationGateSummary(emptyValidationGate['validation.yml'])).toThrow(
                'Require selected validation jobs to succeed'
            );

            const droppedValidationNeed = cloneWorkflows(workflows);
            const validationGate = getJob(droppedValidationNeed, 'validation.yml', 'validation-gate');
            validationGate.needs = toArray(validationGate.needs, 'validation-gate needs').filter(
                (entry) => entry !== 'lint'
            );
            setJob(droppedValidationNeed, 'validation.yml', 'validation-gate', validationGate);
            expect(() => assertValidationGateSummary(droppedValidationNeed['validation.yml'])).toThrow('lint');
        });

        it('requires the promoted affected-unit plan and matrix execution and rejects failed or skipped runs', () => {
            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            const gateNeeds = toArray(gate.needs, 'validation-gate needs');
            expect(gateNeeds).toContain('affected-unit-plan');
            expect(gateNeeds).toContain('affected-unit');
            const planJob = getJob(workflows, 'validation.yml', 'affected-unit-plan');
            expect(planJob.name).toBe('Plan affected unit tests');
            expect(planJob['continue-on-error']).toBeUndefined();
            const job = getJob(workflows, 'validation.yml', 'affected-unit');
            expect(job.name).toBe(
                'Affected unit tests ${{ matrix.shard }}/${{ needs.affected-unit-plan.outputs.shardCount }}'
            );
            expect(job['continue-on-error']).toBeUndefined();

            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            expect(validationGateRun).toContain('.["affected-unit-plan"].result == selected($affected_unit)');
            expect(validationGateRun).toContain('.decide.outputs.tooling == "true"');
            expect(validationGateRun).toContain('.decide.outputs.e2e == "true"');
            expect(validationGateRun).toContain('.["affected-unit-plan"].outputs.outcome');
            const runGate = (results: string): number | null =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: { ...runnerEnvironment, PULL_REQUEST: 'true', RESULTS: results },
                    encoding: 'utf8',
                }).status;
            const base = toObject(JSON.parse(makeValidationResults()), 'validation results');
            expect(runGate(JSON.stringify(base))).toBe(0);

            const failed = structuredClone(base);
            failed['affected-unit'] = { result: 'failure' };
            expect(runGate(JSON.stringify(failed))).not.toBe(0);

            const skipped = structuredClone(base);
            skipped['affected-unit'] = { result: 'skipped' };
            expect(runGate(JSON.stringify(skipped))).not.toBe(0);

            const planFailed = structuredClone(base);
            planFailed['affected-unit-plan'] = { result: 'failure' };
            expect(runGate(JSON.stringify(planFailed))).not.toBe(0);

            const unregistered = cloneWorkflows(workflows);
            setJob(unregistered, 'validation.yml', 'another-job', {
                name: 'Another job',
                needs: 'decide',
                'runs-on': 'ubuntu-latest',
                steps: [],
            });
            expect(() => assertValidationGateSummary(unregistered['validation.yml'])).toThrow(
                'must require another-job'
            );
        });

        it('enforces fail-closed affected-unit-plan/matrix gate outcomes and records full honestly', () => {
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            const runGate = (results: string, summary = '') => {
                const result = spawnSync('bash', ['-c', validationGateRun], {
                    env: {
                        ...runnerEnvironment,
                        PULL_REQUEST: 'true',
                        RESULTS: results,
                        GITHUB_STEP_SUMMARY: summary,
                    },
                    encoding: 'utf8',
                });
                if (result.error !== undefined) {
                    throw result.error;
                }
                return result;
            };
            const base = toObject(JSON.parse(makeValidationResults()), 'validation results');
            const withOutcome = (outcome: string, shardCount?: string, matrixResult?: string): string => {
                const mutated = structuredClone(base);
                const runsMatrix = outcome === 'affected' || outcome === 'partial';
                mutated['affected-unit-plan'] = {
                    result: 'success',
                    outputs: {
                        outcome,
                        shardCount: shardCount ?? (runsMatrix ? '2' : '0'),
                        shards: runsMatrix ? '[1,2]' : '[]',
                        isolatedShards: '[]',
                    },
                };
                mutated['affected-unit'] = { result: matrixResult ?? (runsMatrix ? 'success' : 'skipped') };
                return JSON.stringify(mutated);
            };

            for (const outcome of ['affected', 'partial', 'full', 'not-applicable']) {
                expect(runGate(withOutcome(outcome)).status, outcome).toBe(0);
            }
            for (const outcome of ['error', 'unknown']) {
                expect(runGate(withOutcome(outcome)).status, outcome).not.toBe(0);
            }

            expect(runGate(withOutcome('affected', '2', 'skipped')).status).not.toBe(0);
            expect(runGate(withOutcome('partial', '2', 'failure')).status).not.toBe(0);
            for (const badShardCount of ['0', '9', '', 'abc']) {
                expect(runGate(withOutcome('affected', badShardCount, 'success')).status, badShardCount).not.toBe(0);
            }
            expect(runGate(withOutcome('full', '0', 'success')).status).not.toBe(0);
            expect(runGate(withOutcome('not-applicable', '0', 'success')).status).not.toBe(0);
            expect(runGate(withOutcome('full', '1', 'skipped')).status).not.toBe(0);
            expect(runGate(withOutcome('not-applicable', '1', 'skipped')).status).not.toBe(0);

            const missing = structuredClone(base);
            missing['affected-unit-plan'] = { result: 'success' };
            expect(runGate(JSON.stringify(missing)).status).not.toBe(0);

            const failedPlanWithOutcome = structuredClone(base);
            failedPlanWithOutcome['affected-unit-plan'] = {
                result: 'failure',
                outputs: { outcome: 'affected', shardCount: '1', shards: '[1]' },
            };
            expect(runGate(JSON.stringify(failedPlanWithOutcome)).status).not.toBe(0);

            const skippedPlanWithOutcome = structuredClone(base);
            skippedPlanWithOutcome['affected-unit-plan'] = {
                result: 'skipped',
                outputs: { outcome: 'partial', shardCount: '1', shards: '[1]' },
            };
            expect(runGate(JSON.stringify(skippedPlanWithOutcome)).status).not.toBe(0);

            const webFalse = structuredClone(base);
            const webFalseDecide = toObject(webFalse.decide, 'web false decide result');
            const webFalseOutputs = toObject(webFalseDecide.outputs, 'web false decide outputs');
            webFalseOutputs.web = 'false';
            webFalseDecide.outputs = webFalseOutputs;
            webFalse.decide = webFalseDecide;
            webFalse['affected-unit-plan'] = {
                result: 'skipped',
                outputs: { outcome: 'full', shardCount: '0', shards: '[]' },
            };
            webFalse['affected-unit'] = { result: 'skipped' };
            expect(runGate(JSON.stringify(webFalse)).status).not.toBe(0);

            for (const activeFlag of ['tooling', 'e2e'] as const) {
                const active = structuredClone(base);
                const activeDecide = toObject(active.decide, `${activeFlag} decide`);
                const activeOutputs = toObject(activeDecide.outputs, `${activeFlag} outputs`);
                activeOutputs.web = 'false';
                activeOutputs[activeFlag] = 'true';
                activeDecide.outputs = activeOutputs;
                active.decide = activeDecide;
                expect(runGate(JSON.stringify(active)).status, activeFlag).toBe(0);

                const skippedPlan = structuredClone(active);
                skippedPlan['affected-unit-plan'] = { result: 'skipped' };
                skippedPlan['affected-unit'] = { result: 'skipped' };
                expect(runGate(JSON.stringify(skippedPlan)).status, `${activeFlag} skipped`).not.toBe(0);
            }

            const folder = mkdtempSync(join(tmpdir(), 'sourdaw-affected-unit-outcome-'));
            try {
                const fullSummary = join(folder, 'full.md');
                const fullRun = runGate(withOutcome('full'), fullSummary);
                expect(fullRun.status).toBe(0);
                expect(fullRun.stdout).toContain('Nightly owns the complete unit suite');
                expect(fullRun.stdout.toLowerCase()).not.toContain('passed');
                expect(fullRun.stdout.toLowerCase()).not.toContain('success');
                const fullText = readFileSync(fullSummary, 'utf8');
                expect(fullText).toContain('Nightly owns the complete unit suite');
                expect(fullText.toLowerCase()).not.toContain('passed');
                expect(fullText.toLowerCase()).not.toContain('success');

                const notApplicableSummary = join(folder, 'not-applicable.md');
                const notApplicableRun = runGate(withOutcome('not-applicable'), notApplicableSummary);
                expect(notApplicableRun.status).toBe(0);
                expect(notApplicableRun.stdout).toContain('not applicable');
                expect(notApplicableRun.stdout.toLowerCase()).not.toContain('passed');
                expect(notApplicableRun.stdout.toLowerCase()).not.toContain('success');
                const notApplicableText = readFileSync(notApplicableSummary, 'utf8');
                expect(notApplicableText).toContain('Not applicable');
                expect(notApplicableText.toLowerCase()).not.toContain('passed');
                expect(notApplicableText.toLowerCase()).not.toContain('success');
            } finally {
                rmSync(folder, { recursive: true, force: true });
            }
        });

        it('pins affected-unit-plan and affected-unit matrix wiring, identity, artifacts, and timeouts', () => {
            const validationWorkflow = toObject(workflows['validation.yml'], 'validation workflow');
            const workflowEnvironment =
                validationWorkflow.env === undefined ? {} : toObject(validationWorkflow.env, 'validation workflow env');
            expect(workflowEnvironment).not.toHaveProperty('GITHUB_SHA');
            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            const gateNeeds = toArray(gate.needs, 'validation-gate needs');
            expect(gateNeeds).toContain('affected-unit-plan');
            expect(gateNeeds).toContain('affected-unit');

            const planJob = getJob(workflows, 'validation.yml', 'affected-unit-plan');
            expect(planJob.name).toBe('Plan affected unit tests');
            expect(planJob.needs).toBe('decide');
            expect(planJob.if).toBe(
                "needs.decide.outputs.web == 'true' || needs.decide.outputs.tooling == 'true' || needs.decide.outputs.e2e == 'true'"
            );
            expect(planJob['continue-on-error']).toBeUndefined();
            expect(toObject(planJob.outputs, 'affected-unit-plan outputs')).toEqual({
                outcome: '${{ steps.plan.outputs.outcome }}',
                shardCount: '${{ steps.plan.outputs.shardCount }}',
                shards: '${{ steps.plan.outputs.shards }}',
                isolatedShards: '${{ steps.plan.outputs.isolatedShards }}',
            });
            const planJobEnv = planJob.env === undefined ? {} : toObject(planJob.env, 'affected-unit-plan job env');
            expect(planJobEnv).not.toHaveProperty('GITHUB_SHA');

            const planSteps = toArray(planJob.steps, 'affected-unit-plan steps').map((step) =>
                toObject(step, 'affected-unit-plan step')
            );
            const planCheckout = planSteps.find(
                (step) => typeof step.uses === 'string' && step.uses.startsWith('actions/checkout@')
            );
            if (planCheckout === undefined) {
                throw new Error('missing affected-unit-plan Checkout step');
            }
            const planCheckoutInput =
                planCheckout.with === undefined ? {} : toObject(planCheckout.with, 'affected-unit-plan checkout input');
            expect(planCheckoutInput.ref === undefined || planCheckoutInput.ref === '${{ github.sha }}').toBe(true);

            const planIndex = planSteps.findIndex((step) => step.name === 'Plan affected unit selection');
            const uploadIndex = planSteps.findIndex((step) => {
                if (typeof step.uses !== 'string' || !step.uses.startsWith('actions/upload-artifact@')) {
                    return false;
                }
                return toObject(step.with, 'affected-unit-plan upload input').name === 'pr-affected-unit-scope';
            });
            expect(planIndex).toBeGreaterThanOrEqual(0);
            expect(uploadIndex).toBeGreaterThan(planIndex);

            const planStep = planSteps[planIndex];
            if (planStep === undefined) {
                throw new Error('missing affected-unit-plan plan step');
            }
            expect(planStep.id).toBe('plan');
            expect(planStep.run).toBe('node scripts/prAffectedUnitPlan.ts plan');
            expect(planStep['continue-on-error']).toBeUndefined();
            const planEnvironment = toObject(planStep.env, 'affected-unit-plan plan env');
            expect(planEnvironment).toMatchObject({
                BASE_SHA: '${{ github.event.pull_request.base.sha }}',
                HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
            });
            expect(planEnvironment).not.toHaveProperty('GITHUB_SHA');

            const uploadStep = planSteps[uploadIndex];
            if (uploadStep === undefined) {
                throw new Error('missing affected-unit-plan upload step');
            }
            expect(uploadStep.if).toBe('${{ always() }}');
            expect(uploadStep['continue-on-error']).toBeUndefined();
            expect(toObject(uploadStep.with, 'affected-unit-plan upload input')).toMatchObject({
                name: 'pr-affected-unit-scope',
                path: 'pr-affected-unit-scope.json',
                'if-no-files-found': 'error',
                'retention-days': 7,
            });

            const job = getJob(workflows, 'validation.yml', 'affected-unit');
            expect(job.name).toBe(
                'Affected unit tests ${{ matrix.shard }}/${{ needs.affected-unit-plan.outputs.shardCount }}'
            );
            expect(toArray(job.needs, 'affected-unit needs')).toEqual(['decide', 'affected-unit-plan']);
            expect(job.if).toBe(
                "(needs.decide.outputs.web == 'true' || needs.decide.outputs.tooling == 'true' || needs.decide.outputs.e2e == 'true') && (needs.affected-unit-plan.outputs.outcome == 'affected' || needs.affected-unit-plan.outputs.outcome == 'partial')"
            );
            expect(job['continue-on-error']).toBeUndefined();
            expect(toObject(job.strategy, 'affected-unit strategy')).toEqual({
                'fail-fast': false,
                matrix: { shard: '${{ fromJSON(needs.affected-unit-plan.outputs.shards) }}' },
            });
            const jobEnvironment = job.env === undefined ? {} : toObject(job.env, 'affected-unit job env');
            expect(jobEnvironment).not.toHaveProperty('GITHUB_SHA');

            const steps = toArray(job.steps, 'affected-unit steps').map((step) => toObject(step, 'affected-unit step'));
            const fastCondition =
                '${{ !contains(fromJSON(needs.affected-unit-plan.outputs.isolatedShards), matrix.shard) }}';
            const isolatedCondition =
                '${{ contains(fromJSON(needs.affected-unit-plan.outputs.isolatedShards), matrix.shard) }}';
            for (const fastStepName of ['Set up pnpm', 'Set up Node', 'Install dependencies']) {
                const fastStep = steps.find((step) => step.name === fastStepName);
                expect(fastStep?.if, fastStepName).toBe(fastCondition);
            }
            for (const isolatedStepName of [
                'Prepare unit tool directory',
                'Set up isolated pnpm',
                'Set up isolated Node',
                'Prepare isolated unit account',
                'Install isolated dependencies',
            ]) {
                const isolatedStep = steps.find((step) => step.name === isolatedStepName);
                expect(isolatedStep, isolatedStepName).toBeDefined();
                expect(isolatedStep?.if, isolatedStepName).toBe(isolatedCondition);
            }
            const downloadIndex = steps.findIndex((step) => {
                if (typeof step.uses !== 'string' || !step.uses.startsWith('actions/download-artifact@')) {
                    return false;
                }
                return toObject(step.with, 'affected-unit download input').name === 'pr-affected-unit-scope';
            });
            const executeIndex = steps.findIndex((step) => step.run === 'node scripts/prAffectedUnitExecute.ts');
            expect(downloadIndex).toBeGreaterThanOrEqual(0);
            expect(executeIndex).toBeGreaterThan(downloadIndex);

            const executeStep = steps[executeIndex];
            if (executeStep === undefined) {
                throw new Error('missing affected-unit execute step');
            }
            expect(executeStep.name).toBe('Run selected affected unit specs');
            expect(executeStep.if).toBeUndefined();
            expect(executeStep['continue-on-error']).toBeUndefined();
            const executeEnvironment = toObject(executeStep.env, 'affected-unit execute env');
            expect(executeEnvironment).toMatchObject({
                BASE_SHA: '${{ github.event.pull_request.base.sha }}',
                HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
                AFFECTED_UNIT_SHARD: '${{ matrix.shard }}',
                AFFECTED_UNIT_ISOLATED_CONTEXT: '${{ steps.unit_isolation.outputs.context }}',
            });
            expect(executeEnvironment).not.toHaveProperty('GITHUB_SHA');
            const executeTimeout = executeStep['timeout-minutes'];
            if (typeof executeTimeout !== 'number') {
                throw new TypeError('affected-unit execute step must declare a numeric timeout-minutes');
            }
            expect(executeTimeout).toBe(28);
            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number') {
                throw new TypeError('affected-unit job must declare a numeric timeout-minutes');
            }
            expect(jobTimeout).toBe(40);
            const executeTimeoutMs = executeTimeout * 60_000;
            const jobTimeoutMs = jobTimeout * 60_000;
            expect(executeTimeoutMs).toBeGreaterThan(AFFECTED_UNIT_RUNNER_TIMEOUT_MS);
            expect(jobTimeoutMs).toBeGreaterThan(executeTimeoutMs);
            const minimumTimeoutHeadroomMs = 60_000;
            expect(executeTimeoutMs - AFFECTED_UNIT_RUNNER_TIMEOUT_MS).toBeGreaterThanOrEqual(minimumTimeoutHeadroomMs);
            expect(jobTimeoutMs - executeTimeoutMs).toBeGreaterThanOrEqual(minimumTimeoutHeadroomMs);
        });

        it('keeps removed exhaustive checks in Nightly and off pull-request validation', () => {
            const validation = toObject(workflows['validation.yml'], 'validation.yml');
            const validationJobs = toObject(validation.jobs, 'validation.yml jobs');
            const removedJobIds = [
                'native-macos',
                'native-windows',
                'native-windows-crate',
                'guard-storage-macos',
            ] as const;
            for (const jobId of removedJobIds) {
                expect(validationJobs).not.toHaveProperty(jobId);
            }

            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            const gateNeeds = toArray(gate.needs, 'validation-gate needs');
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            for (const jobId of removedJobIds) {
                expect(gateNeeds).not.toContain(jobId);
                expect(validationGateRun).not.toContain(jobId);
            }

            const decide = getJob(workflows, 'validation.yml', 'decide');
            expect(toObject(decide.outputs, 'decide outputs')).not.toHaveProperty('guard');
            const validationOn = toObject(validation.on, 'validation.yml on');
            const workflowCall = toObject(validationOn.workflow_call, 'workflow_call');
            expect(toObject(workflowCall.outputs, 'workflow_call outputs')).not.toHaveProperty('guard');
            for (const copy of validationFilterCopies(workflows)) {
                const scopes = parseValidationFilterScopes(copy.source, copy.label);
                expect(scopes).not.toHaveProperty('guard');
            }
            const decideSteps = toArray(decide.steps, 'decide steps').map((step) => toObject(step, 'decide step'));
            const resolveScope = decideSteps.find((step) => step.name === 'Resolve scope');
            expect(resolveScope).toBeDefined();
            expect(toObject(resolveScope?.env, 'Resolve scope env')).not.toHaveProperty('GUARD');

            const staticJob = getJob(workflows, 'validation.yml', 'static');
            const staticStepNames = toArray(staticJob.steps, 'static steps').map((step) => {
                const named = toObject(step, 'static step');
                return typeof named.name === 'string' ? named.name : '';
            });
            expect(staticStepNames).toEqual([
                'Checkout',
                'Retry stalled checkout',
                'Set up pnpm',
                'Set up Node',
                'Install dependencies',
                'App types',
                'Test types',
                'Script types',
                'End-to-end types',
                'Desktop shell types',
                'Health gate infrastructure',
                'Trusted command closure parity',
                'Size baseline only shrinks',
                'List surviving processes',
            ]);

            const nightlyStepRuns = (jobId: string): string[] =>
                toArray(getJob(workflows, 'nightly.yml', jobId).steps, `nightly.yml ${jobId} steps`)
                    .map((step) => toObject(step, `nightly.yml ${jobId} step`))
                    .flatMap((step) => (typeof step.run === 'string' ? [step.run] : []));
            const nightlyCommands: Record<string, readonly string[]> = {
                boundaries: ['pnpm deps:validate'],
                'native-macos': [
                    'cargo test --package daw-core --package daw-dsp --package daw-engine --all-features',
                    'cargo clippy --package sourdaw-native --all-targets --features napi-addon',
                    'cargo test --package sourdaw-native --features napi-addon',
                ],
                'native-windows': [
                    'cargo clippy --package daw-engine --package daw-plugin-host --package sourdaw-harness-fx --all-targets --all-features',
                    'cargo test --package daw-core --package daw-dsp --package daw-engine --all-features',
                    'cargo test --locked --package daw-plugin-host --all-features',
                ],
                'native-linux': [
                    'cargo clippy --package sourdaw-native --all-targets --features napi-addon',
                    'cargo test --package sourdaw-native --features napi-addon -- --exact --skip commands::midi::tests::ports::a_virtual_port_keeps_its_id_across_enumerations_and_instances --skip shutdown::tests::the_cascade_releases_the_open_midi_input',
                ],
                'native-windows-crate': [
                    'cargo clippy --package sourdaw-native --all-targets --features napi-addon',
                    'cargo test --package sourdaw-native --features napi-addon',
                ],
                'guard-storage-macos': ['pnpm test:run scripts/__tests__/resourceGuardStorage.spec.ts'],
            };
            for (const [jobId, commands] of Object.entries(nightlyCommands)) {
                const runs = nightlyStepRuns(jobId);
                for (const command of commands) {
                    expect(runs, `${jobId}: ${command}`).toContain(command);
                }
            }

            const unitShardCommand =
                'node scripts/runIsolatedUnitShard.ts coverage-shard --context "${{ steps.unit_isolation.outputs.context }}" --shard=${{ matrix.shard }}/8';
            expect(nightlyStepRuns('unit')).toContain(unitShardCommand);
            expect(nightlyStepRuns('unit')).toContain(
                'node scripts/runIsolatedUnitShard.ts export-failures --context "${{ steps.unit_isolation.outputs.context }}" --shard=${{ matrix.shard }}/8'
            );
            expect(nightlyStepRuns('unit-failure-summary')).toContain('node scripts/nightlyUnitFailureSummary.ts');
            expect(nightlyStepRuns('nightly-report')).toContain('node scripts/nightlyFailureReport.ts');

            const nightlyStatic = getJob(workflows, 'nightly.yml', 'static');
            const hostedInstallerStep = toArray(nightlyStatic.steps, 'nightly.yml static steps')
                .map((step) => toObject(step, 'nightly.yml static step'))
                .find((step) => step.name === 'Hosted installer systemd proof');
            expect(hostedInstallerStep).toBeDefined();
            expect(hostedInstallerStep?.env).toEqual({ SOURDAW_SYSTEMD_TESTS: '1' });

            const nightlyStaticRuns = nightlyStepRuns('static');
            for (const command of [
                'pnpm wasm:verify',
                'pnpm test:run scripts/__tests__/hostedAptInstall.spec.ts --maxWorkers=2',
                'node scripts/checkSizeBaselineShrinks.ts',
                'pnpm exec prettier --check "src/**/*.{ts,tsx}" "scripts/**/*.ts" "electron/**/*.ts"',
                'pnpm test:command-schema',
                'pnpm test:release-inventory',
                'pnpm test:collection-scope',
                'pnpm test:barrel-mocks',
                'pnpm test:run src/modules/Arrangement/stores/__tests__/deviceWriteBoundaryClosure.spec.ts',
                'pnpm test:run scripts/__tests__/releaseProof.spec.ts',
                'pnpm test:run scripts/__tests__/agentDeliveryScripts.spec.ts',
                'pnpm test:run src/modules/AudioEngine/__tests__/versionedSdawRegression.integration.spec.ts',
            ]) {
                expect(nightlyStaticRuns, command).toContain(command);
            }

            for (const spec of [
                'scripts/__tests__/publishLane.spec.ts',
                'scripts/__tests__/adoptedLanePublication.spec.ts',
                'scripts/__tests__/removeLane.spec.ts',
                'scripts/__tests__/cleanupLanesCli.spec.ts',
            ]) {
                expect(UNIT_SHARD_EXCLUDED_SPECS).not.toContain(spec);
            }
        });
    });

    describe('pull-request static selection and Gate accuracy', () => {
        const CODE_ONLY_STATIC_STEPS = ['App types', 'Test types', 'End-to-end types', 'Desktop shell types'] as const;

        const STANDING_STATIC_STEPS = [
            'Script types',
            'Health gate infrastructure',
            'Trusted command closure parity',
            'Size baseline only shrinks',
        ] as const;

        const VALIDATION_RESULT_JOB_IDS = [
            'decide',
            'static',
            'lint',
            'boundaries',
            'affected-unit-plan',
            'affected-unit',
            'rust',
            'native-linux',
            'wasm-freshness',
            'dependency-review',
            'pr-secrets',
        ] as const;

        type ValidationResultJobId = (typeof VALIDATION_RESULT_JOB_IDS)[number];

        type StaticScopeScenario = {
            label: string;
            profile: 'docs' | 'tooling' | 'broad';
            filters: Readonly<Record<string, string>>;
            expectedOutputs: Readonly<Record<string, string>>;
            codeOnlyStaticSelected: boolean;
            selectedJobs: readonly ValidationResultJobId[];
        };

        const allFalseFilters: Readonly<Record<string, string>> = {
            RUST: 'false',
            NATIVE_LINUX: 'false',
            E2E: 'false',
            WEB: 'false',
            WASM: 'false',
            BOUNDARIES: 'false',
            UNCLASSIFIED: 'false',
        };

        const allScopeOutputs: Readonly<Record<string, string>> = {
            heavy: 'false',
            rust: 'false',
            native_linux: 'false',
            e2e: 'false',
            web: 'false',
            code: 'false',
            tooling: 'false',
            wasm: 'false',
            boundaries: 'false',
        };

        const scenarios: readonly StaticScopeScenario[] = [
            {
                label: 'documentation-only pull request',
                profile: 'docs',
                filters: allFalseFilters,
                expectedOutputs: allScopeOutputs,
                codeOnlyStaticSelected: false,
                selectedJobs: ['static', 'dependency-review', 'pr-secrets'],
            },
            {
                label: 'known review tooling pull request',
                profile: 'tooling',
                filters: allFalseFilters,
                expectedOutputs: {
                    ...allScopeOutputs,
                    code: 'true',
                    tooling: 'true',
                },
                codeOnlyStaticSelected: false,
                selectedJobs: [
                    'static',
                    'lint',
                    'affected-unit-plan',
                    'affected-unit',
                    'dependency-review',
                    'pr-secrets',
                ],
            },
            {
                label: 'broad e2e pull request',
                profile: 'broad',
                filters: { ...allFalseFilters, E2E: 'true' },
                expectedOutputs: {
                    ...allScopeOutputs,
                    e2e: 'true',
                    code: 'true',
                },
                codeOnlyStaticSelected: true,
                selectedJobs: [
                    'static',
                    'lint',
                    'affected-unit-plan',
                    'affected-unit',
                    'dependency-review',
                    'pr-secrets',
                ],
            },
            {
                label: 'broad web pull request',
                profile: 'broad',
                filters: { ...allFalseFilters, WEB: 'true' },
                expectedOutputs: {
                    ...allScopeOutputs,
                    web: 'true',
                    code: 'true',
                },
                codeOnlyStaticSelected: true,
                selectedJobs: [
                    'static',
                    'lint',
                    'affected-unit-plan',
                    'affected-unit',
                    'dependency-review',
                    'pr-secrets',
                ],
            },
            {
                label: 'broad boundary-input pull request',
                profile: 'broad',
                filters: { ...allFalseFilters, BOUNDARIES: 'true' },
                expectedOutputs: {
                    ...allScopeOutputs,
                    boundaries: 'true',
                    code: 'true',
                },
                codeOnlyStaticSelected: true,
                selectedJobs: ['static', 'lint', 'boundaries', 'dependency-review', 'pr-secrets'],
            },
            {
                label: 'broad non-web code pull request',
                profile: 'broad',
                filters: allFalseFilters,
                expectedOutputs: {
                    ...allScopeOutputs,
                    code: 'true',
                },
                codeOnlyStaticSelected: true,
                selectedJobs: ['static', 'lint', 'dependency-review', 'pr-secrets'],
            },
            {
                label: 'unknown or workflow path pull request',
                profile: 'broad',
                filters: { ...allFalseFilters, UNCLASSIFIED: 'true' },
                expectedOutputs: {
                    heavy: 'false',
                    rust: 'true',
                    native_linux: 'true',
                    e2e: 'true',
                    web: 'true',
                    code: 'true',
                    tooling: 'false',
                    wasm: 'true',
                    boundaries: 'true',
                },
                codeOnlyStaticSelected: true,
                selectedJobs: [
                    'static',
                    'lint',
                    'boundaries',
                    'affected-unit-plan',
                    'affected-unit',
                    'rust',
                    'native-linux',
                    'wasm-freshness',
                    'dependency-review',
                    'pr-secrets',
                ],
            },
        ];

        const resolveScopeRun = (() => {
            const decide = getJob(workflows, 'validation.yml', 'decide');
            const step = toArray(decide.steps, 'decide steps')
                .map((candidate) => toObject(candidate, 'decide step'))
                .find((candidate) => candidate.name === 'Resolve scope');
            if (step === undefined || typeof step.run !== 'string') {
                throw new Error('validation.yml decide must define the Resolve scope run script');
            }
            return step.run;
        })();

        const resolveScopeOutputs = (scenario: StaticScopeScenario): Record<string, string> => {
            const temporary = mkdtempSync(join(tmpdir(), 'sourdaw-static-scope-'));
            try {
                const output = join(temporary, 'outputs');
                writeFileSync(output, '');
                const result = spawnSync('bash', ['-c', resolveScopeRun], {
                    env: {
                        ...runnerEnvironment,
                        EVENT: 'pull_request',
                        PROFILE: scenario.profile,
                        ...scenario.filters,
                        GITHUB_OUTPUT: output,
                    },
                    encoding: 'utf8',
                });
                expect(result.status, result.stderr).toBe(0);
                const entries: [string, string][] = [];
                for (const line of readFileSync(output, 'utf8').split('\n')) {
                    if (line === '') {
                        continue;
                    }
                    const separator = line.indexOf('=');
                    if (separator < 0) {
                        throw new Error(`Malformed Resolve scope output line: ${line}`);
                    }
                    entries.push([line.slice(0, separator), line.slice(separator + 1)]);
                }
                return Object.fromEntries(entries);
            } finally {
                rmSync(temporary, { recursive: true, force: true });
            }
        };

        const evaluateStaticCondition = (
            condition: unknown,
            outputs: Readonly<Record<string, string>>,
            label: string
        ): boolean => {
            if (condition === undefined) {
                return true;
            }
            if (typeof condition !== 'string') {
                throw new TypeError(`${label} has a non-string if condition`);
            }
            for (const clause of condition.split(' && ')) {
                const match = /^needs\.decide\.outputs\.([A-Za-z0-9_-]+) (==|!=) '(true|false)'$/.exec(clause);
                if (match === null) {
                    throw new Error(`${label} has unsupported static condition ${JSON.stringify(condition)}`);
                }
                const flag = match[1];
                const operator = match[2];
                const expected = match[3];
                if (flag === undefined || operator === undefined || expected === undefined) {
                    throw new Error(`${label} has malformed static condition ${JSON.stringify(condition)}`);
                }
                const actual = outputs[flag];
                if (actual !== 'true' && actual !== 'false') {
                    throw new Error(`${label} condition reads a missing or non-boolean outputs.${flag}`);
                }
                const clauseSelected = operator === '==' ? actual === expected : actual !== expected;
                if (!clauseSelected) {
                    return false;
                }
            }
            return true;
        };

        it('removes the pull-request Production build job and Gate requirement while Nightly keeps its Production build', () => {
            const validationWorkflow = toObject(workflows['validation.yml'], 'validation.yml');
            const validationJobs = toObject(validationWorkflow.jobs, 'validation.yml jobs');
            expect(validationJobs).not.toHaveProperty('build');
            for (const [jobId, rawJob] of Object.entries(validationJobs)) {
                const job = toObject(rawJob, `validation.yml job ${jobId}`);
                expect(job.name, jobId).not.toBe('Production build');
            }

            const gate = getJob(workflows, 'validation.yml', 'validation-gate');
            expect(toArray(gate.needs, 'validation-gate needs')).not.toContain('build');
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            expect(validationGateRun).not.toContain('"build"');
            expect(validationGateRun).not.toContain('.build');

            const nightlyBuild = getJob(workflows, 'nightly.yml', 'build');
            expect(nightlyBuild.name).toBe('Production build');
            const buildStep = toArray(nightlyBuild.steps, 'nightly build steps')
                .map((step) => toObject(step, 'nightly build step'))
                .find((step) => step.name === 'Build');
            expect(buildStep?.run).toBe('pnpm build');
        });

        it('selects the code-only static steps only for code heads that are not tooling-only', () => {
            const staticJob = getJob(workflows, 'validation.yml', 'static');
            expect(staticJob.if).toBeUndefined();
            const staticSteps = toArray(staticJob.steps, 'static steps').map((step) => toObject(step, 'static step'));
            const stepNamed = (name: string): JsonObject => {
                const matching = staticSteps.filter((step) => step.name === name);
                const [step] = matching;
                if (matching.length !== 1 || step === undefined) {
                    throw new Error(`validation.yml static must define exactly one ${name} step`);
                }
                return step;
            };

            for (const stepName of CODE_ONLY_STATIC_STEPS) {
                expect(stepNamed(stepName).if, stepName).toBeDefined();
            }
            for (const stepName of STANDING_STATIC_STEPS) {
                expect(stepNamed(stepName).if, stepName).toBeUndefined();
            }

            for (const scenario of scenarios) {
                const outputs = resolveScopeOutputs(scenario);
                expect(outputs, scenario.label).toEqual(scenario.expectedOutputs);
                const selectedCodeOnlySteps = CODE_ONLY_STATIC_STEPS.filter((stepName) =>
                    evaluateStaticCondition(stepNamed(stepName).if, outputs, `static step ${stepName}`)
                );
                expect(selectedCodeOnlySteps, scenario.label).toEqual(
                    scenario.codeOnlyStaticSelected ? [...CODE_ONLY_STATIC_STEPS] : []
                );
            }
        });

        it('runs Trusted command closure parity as a standing fail-closed step in static', () => {
            const staticJob = getJob(workflows, 'validation.yml', 'static');
            const staticSteps = toArray(staticJob.steps, 'static steps').map((step) => toObject(step, 'static step'));
            const matching = staticSteps.filter((step) => step.name === 'Trusted command closure parity');
            expect(matching).toHaveLength(1);
            const [step] = matching;
            expect(step?.run).toBe('node scripts/checkTrustedSnapshotClosure.ts');
            expect(step?.if).toBeUndefined();
            expect(step?.['continue-on-error']).toBeUndefined();
        });

        it('keeps unknown configuration and unlisted workflow paths unclassified in both filter copies', () => {
            for (const copy of assertValidationFilterCopiesIdentical(workflows)) {
                const scopes = parseValidationFilterScopes(copy.source, copy.label);
                for (const changedPath of [
                    '.github/workflows/unlisted-pr-check.yml',
                    'config/unclassified-example.json',
                ]) {
                    expect(classifyChangedPaths(scopes, [changedPath]), `${copy.label} ${changedPath}`).toMatchObject({
                        rust: false,
                        native_linux: false,
                        e2e: false,
                        web: false,
                        wasm: false,
                        boundaries: false,
                        unclassified: true,
                    });
                }
            }
        });

        it('requires every selected validation job and rejects unselected jobs reported as success', () => {
            const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
            const runGate = (results: JsonObject) =>
                spawnSync('bash', ['-c', validationGateRun], {
                    env: {
                        ...runnerEnvironment,
                        PULL_REQUEST: 'true',
                        RESULTS: JSON.stringify(results),
                    },
                    encoding: 'utf8',
                });
            const expectAccepted = (result: ReturnType<typeof runGate>, label: string): void => {
                expect(result.status, `${label}: ${result.stderr}`).toBe(0);
            };
            const expectRejected = (result: ReturnType<typeof runGate>, label: string): void => {
                expect(result.status, `${label}: ${result.stderr}`).not.toBe(0);
            };

            for (const scenario of scenarios) {
                const outputs = resolveScopeOutputs(scenario);
                expect(outputs, scenario.label).toEqual(scenario.expectedOutputs);
                expect(scenario.selectedJobs, scenario.label).toEqual(
                    expect.arrayContaining(['static', 'dependency-review', 'pr-secrets'])
                );

                const baseResults: JsonObject = {
                    decide: { result: 'success', outputs },
                };
                for (const jobId of VALIDATION_RESULT_JOB_IDS) {
                    if (jobId === 'decide') {
                        continue;
                    }
                    const selected = scenario.selectedJobs.includes(jobId);
                    if (jobId === 'affected-unit-plan' && selected) {
                        baseResults[jobId] = {
                            result: 'success',
                            outputs: { outcome: 'affected', shardCount: '1', shards: '[1]' },
                        };
                    } else {
                        baseResults[jobId] = { result: selected ? 'success' : 'skipped' };
                    }
                }
                expectAccepted(runGate(baseResults), `${scenario.label} baseline`);

                for (const jobId of VALIDATION_RESULT_JOB_IDS) {
                    if (jobId === 'decide') {
                        continue;
                    }
                    const selected = scenario.selectedJobs.includes(jobId);
                    const mutated = structuredClone(baseResults);
                    mutated[jobId] = { result: selected ? 'skipped' : 'success' };
                    expectRejected(
                        runGate(mutated),
                        `${scenario.label} ${jobId} expected ${selected ? 'skipped' : 'success'}`
                    );
                }
            }
        });
    });

    describe('decide scope classification for oxlint configs and agent evidence', () => {
        it('classifies oxlint configs and agent evidence under web in both identical filter copies', () => {
            expect(() => assertValidationFilterScopeContract(workflows)).not.toThrow();
        });

        it('rejects a missing web classification, a missing unclassified exclusion, or drifted filter copies', () => {
            const missingWeb = cloneWorkflows(workflows);
            removeValidationFilterListLine(missingWeb, 'filter', "  - '.oxlintrc.json'");
            removeValidationFilterListLine(missingWeb, 'filter-retry', "  - '.oxlintrc.json'");
            expect(() => assertValidationFilterScopeContract(missingWeb)).toThrow('web=false');

            const missingExclusion = cloneWorkflows(workflows);
            removeValidationFilterListLine(missingExclusion, 'filter', "  - '!.oxlintrc.json'");
            removeValidationFilterListLine(missingExclusion, 'filter-retry', "  - '!.oxlintrc.json'");
            expect(() => assertValidationFilterScopeContract(missingExclusion)).toThrow('unclassified=true');

            const drifted = cloneWorkflows(workflows);
            removeValidationFilterListLine(drifted, 'filter-retry', "  - '.oxlintrc.json'");
            expect(() => assertValidationFilterScopeContract(drifted)).toThrow('byte-for-byte identical');
        });
    });

    describe('specialized workflow contracts', () => {
        it('satisfies ledger measurement, setup-pnpm, and deploy-web contracts', () => {
            expect(() => assertLedgerMeasurementWorkflow(workflows['ledger-measurement.yml'])).not.toThrow();
            expect(() => assertLedgerMeasurementOutsideGate(workflows)).not.toThrow();

            const setupPnpmAction = localActions.find(
                (entry) => entry.file === '.github/actions/setup-pnpm/action.yml'
            );
            expect(setupPnpmAction).toBeDefined();
            expect(() => assertSetupPnpmActionCacheFree(setupPnpmAction?.document)).not.toThrow();

            const deployWebJob = getJob(workflows, 'nightly.yml', 'deploy-web');
            const deployWebSteps = toArray(deployWebJob.steps, 'deploy-web steps');
            const buildStep = deployWebSteps
                .map((step) => toObject(step, 'deploy-web step'))
                .find((step) => step.name === 'Build the validated revision');
            expect(buildStep).toBeDefined();
            expect(typeof buildStep?.run).toBe('string');
            expect(() => assertDeployWebBuildRun(String(buildStep?.run))).not.toThrow();
            expect(() => assertDeployWebJobNoVercelPull(deployWebSteps)).not.toThrow();
        });

        it('bounds the Nightly E2E blob report upload to seven minutes', () => {
            const job = getJob(workflows, 'nightly.yml', 'e2e');
            const uploads = toArray(job.steps, 'e2e steps')
                .map((step) => toObject(step, 'e2e step'))
                .filter((step) => step.name === 'Upload blob report');
            expect(uploads).toHaveLength(1);
            expect(uploads[0]?.['timeout-minutes']).toBe(7);
        });

        it('keeps the Nightly E2E job bound and lets CI shard runs inherit config reporters', () => {
            const e2eJob = getJob(workflows, 'nightly.yml', 'e2e');
            expect(e2eJob['timeout-minutes']).toBe(75);

            const e2eSteps = toArray(e2eJob.steps, 'e2e steps').map((step) => toObject(step, 'e2e step'));
            const runShardStep = e2eSteps.find((step) => step.name === 'Run shard');
            expect(runShardStep).toBeDefined();
            expect(runShardStep?.run).toBe('pnpm test:e2e --shard=${{ matrix.shard }}/12');
            expect(String(runShardStep?.run)).not.toContain('--reporter');

            const uploadBlobStep = e2eSteps.find((step) => step.name === 'Upload blob report');
            expect(uploadBlobStep).toBeDefined();
            expect(toObject(uploadBlobStep?.with, 'Upload blob report with').path).toBe('blob-report/');

            const reportJob = getJob(workflows, 'nightly.yml', 'e2e-report');
            const mergeStep = toArray(reportJob.steps, 'e2e-report steps')
                .map((step) => toObject(step, 'e2e-report step'))
                .find((step) => step.name === 'Merge into one report');
            expect(mergeStep).toBeDefined();
            expect(mergeStep?.run).toBe('pnpm exec playwright merge-reports --reporter=html all-blob-reports');
        });
    });

    describe('scheduled soak workflow contract', () => {
        it('triggers only on schedule/workflow_dispatch, bounds timeout, and runs pnpm soak:run without Gate', () => {
            const soakWorkflow = toObject(workflows['soak.yml'], 'soak.yml');
            const triggers = toObject(soakWorkflow.on, 'soak.yml on');
            expect(Object.keys(triggers).sort()).toEqual(['schedule', 'workflow_dispatch']);
            expect(triggers.schedule).toBeDefined();
            expect(triggers.workflow_dispatch).toBeDefined();
            expect(triggers.pull_request).toBeUndefined();
            expect(triggers.pull_request_target).toBeUndefined();
            expect(triggers.push).toBeUndefined();

            const soakJob = getJob(workflows, 'soak.yml', 'soak');
            expect(typeof soakJob['timeout-minutes']).toBe('number');
            expect(Number(soakJob['timeout-minutes'])).toBeGreaterThan(0);
            expect(Number(soakJob['timeout-minutes'])).toBeLessThanOrEqual(360);
            expect(soakJob.name).not.toBe('Gate');

            const steps = toArray(soakJob.steps, 'soak steps').map((step) => toObject(step, 'soak step'));
            const runStep = steps.find((step) => typeof step.run === 'string' && step.run.includes('pnpm soak:run'));
            expect(runStep).toBeDefined();
        });
    });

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
    });

    describe('PR secret-scan target checkout bounds', () => {
        const assertSecretScanCheckoutBounds = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'validation.yml', 'pr-secrets');
            const steps = toArray(job.steps, 'pr-secrets steps').map((step) => toObject(step, 'step'));
            const checkout = steps.find((step) => step.name === 'Checkout scan target');
            if (!checkout) {
                throw new Error('validation.yml pr-secrets must define Checkout scan target');
            }
            const checkoutWith = toObject(checkout.with, 'Checkout scan target with');
            if (checkoutWith['persist-credentials'] !== false) {
                throw new Error('Checkout scan target must keep persist-credentials: false');
            }
            const timeout = checkout['timeout-minutes'];
            if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout <= 0 || timeout >= 5) {
                throw new Error('Checkout scan target timeout-minutes must be an integer between 1 and 4');
            }
            const env = toObject(checkout.env, 'Checkout scan target env');
            if (env.GIT_CONFIG_COUNT !== '2') {
                throw new Error('Checkout scan target must set GIT_CONFIG_COUNT to "2"');
            }
            const gitConfig = new Map<string, string>();
            for (const index of ['0', '1']) {
                const key = env[`GIT_CONFIG_KEY_${index}`];
                const value = env[`GIT_CONFIG_VALUE_${index}`];
                if (typeof key !== 'string' || typeof value !== 'string') {
                    throw new TypeError(`Checkout scan target GIT_CONFIG entry ${index} must be strings`);
                }
                gitConfig.set(key, value);
            }
            if (gitConfig.get('http.lowSpeedLimit') !== '1000' || gitConfig.get('http.lowSpeedTime') !== '60') {
                throw new Error('Checkout scan target must abort low-speed fetches (1000 bytes/s for 60s)');
            }
        };

        const mutateCheckout = (mutate: (step: JsonObject) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'pr-secrets');
            const steps = toArray(job.steps, 'pr-secrets steps').map((step) => toObject(step, 'step'));
            const index = steps.findIndex((step) => step.name === 'Checkout scan target');
            if (index < 0) {
                throw new Error('missing Checkout scan target');
            }
            const step = toObject(steps[index], 'Checkout scan target');
            mutate(step);
            steps[index] = step;
            job.steps = steps;
            setJob(cloned, 'validation.yml', 'pr-secrets', job);
            return cloned;
        };

        it('bounds Checkout scan target with a 4-minute timeout and low-speed abort config', () => {
            expect(() => assertSecretScanCheckoutBounds(workflows)).not.toThrow();
        });

        it('rejects missing or widened timeout-minutes and missing or altered low-speed config', () => {
            expect(() =>
                assertSecretScanCheckoutBounds(
                    mutateCheckout((step) => {
                        delete step['timeout-minutes'];
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertSecretScanCheckoutBounds(
                    mutateCheckout((step) => {
                        step['timeout-minutes'] = 5;
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertSecretScanCheckoutBounds(
                    mutateCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        env.GIT_CONFIG_COUNT = '1';
                        step.env = env;
                    })
                )
            ).toThrow('GIT_CONFIG_COUNT');

            expect(() =>
                assertSecretScanCheckoutBounds(
                    mutateCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        env.GIT_CONFIG_VALUE_0 = '0';
                        step.env = env;
                    })
                )
            ).toThrow('low-speed');

            expect(() =>
                assertSecretScanCheckoutBounds(
                    mutateCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        delete env.GIT_CONFIG_KEY_1;
                        step.env = env;
                    })
                )
            ).toThrow('GIT_CONFIG entry 1');
        });

        const SECRET_SCAN_CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME = 'Checkout trusted scanner';
        const SECRET_SCAN_TRUSTED_CHECKOUT_ID = 'trusted-scanner-checkout';
        const SECRET_SCAN_TRUSTED_RETRY_STEP_NAME = 'Retry stalled trusted scanner checkout';
        const SECRET_SCAN_TRUSTED_RETRY_CONDITION = `steps.${SECRET_SCAN_TRUSTED_CHECKOUT_ID}.outcome == 'failure'`;
        const SECRET_SCAN_TRUSTED_WITH = {
            ref: '${{ github.event.pull_request.base.sha }}',
            path: 'trusted-scanner',
            'persist-credentials': false,
            'sparse-checkout': '/.gitleaks.toml\n/.gitleaksignore\n',
            'sparse-checkout-cone-mode': false,
        };
        const SECRET_SCAN_CHECKOUT_ID = 'scan-target-checkout';
        const SECRET_SCAN_RETRY_STEP_NAME = 'Retry stalled scan target checkout';
        const SECRET_SCAN_RETRY_CONDITION = `steps.${SECRET_SCAN_CHECKOUT_ID}.outcome == 'failure'`;
        const SECRET_SCAN_FETCH_STEP_NAME = 'Fetch immutable base SHA';
        const SECRET_SCAN_FETCH_ID = 'fetch-immutable-base';
        const SECRET_SCAN_FETCH_RETRY_STEP_NAME = 'Retry stalled immutable base fetch';
        const SECRET_SCAN_FETCH_RETRY_CONDITION = `steps.${SECRET_SCAN_FETCH_ID}.outcome == 'failure'`;
        const SECRET_SCAN_INSTALL_STEP_NAME = 'Install trusted Gitleaks';
        const SECRET_SCAN_FETCH_TIMEOUT_MINUTES = 4;
        const SECRET_SCAN_FETCH_TIMEOUT_SECONDS = 220;
        const SECRET_SCAN_FETCH_KILL_AFTER_SECONDS = 10;
        const SECRET_SCAN_FETCH_LOCK_CLEANUP = "find .git -name '*.lock' -type f -delete";
        const SECRET_SCAN_FETCH_VERIFICATION_ERROR =
            'Fetch immutable base SHA run must keep complete-history, pinned-commit and common-ancestor verification';

        const assertSecretScanFetchScript = (script: string): void => {
            const lines = script
                .split('\n')
                .map((line) => line.trim())
                .filter((line) => line !== '' && !line.startsWith('#'));
            if (lines[0] !== 'set -euo pipefail') {
                throw new Error('Fetch immutable base SHA run must start with set -euo pipefail');
            }
            const fetchLines = lines.filter((line) => line.includes('fetch "${fetch_args[@]}"'));
            if (fetchLines.length !== 1) {
                throw new Error('Fetch immutable base SHA run must define exactly one pinned fetch');
            }
            const fetchLine = fetchLines[0];
            if (fetchLine === undefined) {
                throw new Error('Fetch immutable base SHA run must define exactly one pinned fetch');
            }
            const fetchIndex = lines.indexOf(fetchLine);
            if (!lines.slice(0, fetchIndex).includes(SECRET_SCAN_FETCH_LOCK_CLEANUP)) {
                throw new Error('Fetch immutable base SHA run must clear stale git lock files before fetching');
            }
            if (!fetchLine.includes('git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 fetch')) {
                throw new Error('Fetch immutable base SHA run must keep the low-speed fetch settings');
            }
            const timeoutMatch =
                /^if timeout --kill-after=(\d+)s (\d+)s git -c http\.lowSpeedLimit=1000 -c http\.lowSpeedTime=60 fetch "\$\{fetch_args\[@\]\}"; then$/.exec(
                    fetchLine
                );
            if (timeoutMatch === null) {
                throw new Error('Fetch immutable base SHA run must wrap each fetch in timeout');
            }
            const killAfterSeconds = Number(timeoutMatch[1]);
            const timeoutSeconds = Number(timeoutMatch[2]);
            if (timeoutSeconds + killAfterSeconds >= SECRET_SCAN_FETCH_TIMEOUT_MINUTES * 60) {
                throw new Error(
                    `Fetch immutable base SHA run fetch timeout (${String(timeoutSeconds)}s + ${String(killAfterSeconds)}s kill-after) must stay below the ${String(SECRET_SCAN_FETCH_TIMEOUT_MINUTES)}-minute step cap`
                );
            }
            if (
                timeoutSeconds !== SECRET_SCAN_FETCH_TIMEOUT_SECONDS ||
                killAfterSeconds !== SECRET_SCAN_FETCH_KILL_AFTER_SECONDS
            ) {
                throw new Error(
                    `Fetch immutable base SHA run must keep timeout --kill-after=${String(SECRET_SCAN_FETCH_KILL_AFTER_SECONDS)}s ${String(SECRET_SCAN_FETCH_TIMEOUT_SECONDS)}s`
                );
            }
            const afterFetch = lines.slice(fetchIndex + 1);
            const failureElse = afterFetch.indexOf('else');
            const capturedStatus = afterFetch.indexOf('status=$?');
            const failureCleanup = afterFetch.indexOf(SECRET_SCAN_FETCH_LOCK_CLEANUP);
            const propagatedStatus = afterFetch.indexOf('exit "$status"');
            const failureBranchOrdered =
                failureElse >= 0 &&
                capturedStatus > failureElse &&
                failureCleanup > capturedStatus &&
                propagatedStatus > failureCleanup;
            if (!failureBranchOrdered) {
                throw new Error(
                    'Fetch immutable base SHA run must clear stale git lock files and exit with the failed fetch status after a failed fetch'
                );
            }
            const findContiguousLines = (block: readonly string[], start: number): number => {
                for (let index = start; index + block.length <= lines.length; index += 1) {
                    if (block.every((line, offset) => lines[index + offset] === line)) {
                        return index;
                    }
                }
                return -1;
            };

            const linesBeforeFetch = lines.slice(0, fetchIndex);
            const shallowProbe = 'is_shallow=$(git rev-parse --is-shallow-repository)';
            const earlyFetchCondition =
                'if [ "$is_shallow" != false ] || ! git cat-file -e "$BASE_SHA^{commit}" 2>/dev/null || ! git cat-file -e "$HEAD_SHA^{commit}" 2>/dev/null; then';
            if (!linesBeforeFetch.includes(shallowProbe) || !linesBeforeFetch.includes(earlyFetchCondition)) {
                throw new Error(SECRET_SCAN_FETCH_VERIFICATION_ERROR);
            }
            let preFetchCursor = 0;
            for (const line of [
                'fetch_args=(--no-tags --no-recurse-submodules)',
                'if [ "$is_shallow" = true ]; then',
                'fetch_args+=(--unshallow)',
                'fi',
                'fetch_args+=(origin "$BASE_SHA" "$HEAD_SHA")',
            ]) {
                const lineIndex = linesBeforeFetch.indexOf(line, preFetchCursor);
                if (lineIndex < 0) {
                    throw new Error(SECRET_SCAN_FETCH_VERIFICATION_ERROR);
                }
                preFetchCursor = lineIndex + 1;
            }

            const verificationBlocks = [
                [
                    'if [ "$(git rev-parse --is-shallow-repository)" != false ]; then',
                    "printf 'PR secret scan requires complete pinned histories\\n' >&2",
                    'exit 1',
                    'fi',
                ],
                ['git cat-file -e "$BASE_SHA^{commit}"'],
                ['git cat-file -e "$HEAD_SHA^{commit}"'],
                [
                    'if ! git merge-base "$BASE_SHA" "$HEAD_SHA" >/dev/null; then',
                    'printf \'PR secret scan requires a common ancestor between %s and %s\\n\' "$BASE_SHA" "$HEAD_SHA" >&2',
                    'exit 1',
                    'fi',
                ],
            ];
            let afterFetchCursor = fetchIndex + 1;
            for (const block of verificationBlocks) {
                const blockIndex = findContiguousLines(block, afterFetchCursor);
                if (blockIndex < 0) {
                    throw new Error(SECRET_SCAN_FETCH_VERIFICATION_ERROR);
                }
                afterFetchCursor = blockIndex + block.length;
            }
        };

        const assertSecretScanCheckoutRetry = (targetWorkflows: WorkflowSnapshot): void => {
            assertSecretScanCheckoutBounds(targetWorkflows);
            const job = getJob(targetWorkflows, 'validation.yml', 'pr-secrets');
            const steps = toArray(job.steps, 'pr-secrets steps').map((step) => toObject(step, 'pr-secrets step'));
            const trustedCheckoutIndex = steps.findIndex(
                (step) => step.name === SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME
            );
            const trustedRetryIndex = steps.findIndex((step) => step.name === SECRET_SCAN_TRUSTED_RETRY_STEP_NAME);
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout scan target');
            const retryIndex = steps.findIndex((step) => step.name === SECRET_SCAN_RETRY_STEP_NAME);
            const fetchIndex = steps.findIndex((step) => step.name === SECRET_SCAN_FETCH_STEP_NAME);
            const fetchRetryIndex = steps.findIndex((step) => step.name === SECRET_SCAN_FETCH_RETRY_STEP_NAME);
            const installIndex = steps.findIndex((step) => step.name === SECRET_SCAN_INSTALL_STEP_NAME);
            if (trustedCheckoutIndex < 0) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME}`);
            }
            if (trustedRetryIndex < 0) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME}`);
            }
            if (checkoutIndex < 0 || fetchIndex < 0) {
                throw new Error(
                    'validation.yml pr-secrets must define Checkout scan target and Fetch immutable base SHA'
                );
            }
            if (installIndex < 0) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_INSTALL_STEP_NAME}`);
            }
            if (retryIndex < 0) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_RETRY_STEP_NAME}`);
            }
            if (fetchRetryIndex < 0) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_FETCH_RETRY_STEP_NAME}`);
            }
            if (!(trustedCheckoutIndex < trustedRetryIndex && trustedRetryIndex < checkoutIndex)) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must follow ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} and precede Checkout scan target`
                );
            }
            if (trustedRetryIndex !== trustedCheckoutIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must run immediately after ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME}`
                );
            }
            if (checkoutIndex !== trustedRetryIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets Checkout scan target must run immediately after ${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME}`
                );
            }
            if (!(checkoutIndex < retryIndex && retryIndex < fetchIndex)) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_RETRY_STEP_NAME} must follow Checkout scan target and precede Fetch immutable base SHA`
                );
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_RETRY_STEP_NAME} must run immediately after Checkout scan target`
                );
            }
            if (fetchIndex !== retryIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_FETCH_STEP_NAME} must run immediately after ${SECRET_SCAN_RETRY_STEP_NAME}`
                );
            }
            if (fetchRetryIndex !== fetchIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must run immediately after ${SECRET_SCAN_FETCH_STEP_NAME}`
                );
            }
            if (installIndex !== fetchRetryIndex + 1) {
                throw new Error(
                    `validation.yml pr-secrets ${SECRET_SCAN_INSTALL_STEP_NAME} must run immediately after ${SECRET_SCAN_FETCH_RETRY_STEP_NAME}`
                );
            }

            const trustedCheckout = steps[trustedCheckoutIndex];
            if (trustedCheckout === undefined) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME}`);
            }
            if (trustedCheckout.id !== SECRET_SCAN_TRUSTED_CHECKOUT_ID) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must set id: ${SECRET_SCAN_TRUSTED_CHECKOUT_ID}`
                );
            }
            if (trustedCheckout.if !== undefined) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must be unconditional without an if condition`
                );
            }
            if (trustedCheckout['continue-on-error'] !== true) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must set continue-on-error: true for the retry`
                );
            }
            if (trustedCheckout['timeout-minutes'] !== 1) {
                throw new Error(`${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must keep timeout-minutes: 1`);
            }
            if (trustedCheckout.uses !== SECRET_SCAN_CHECKOUT_USES) {
                throw new Error(`${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must keep the pinned actions/checkout ref`);
            }
            assertLowSpeedGitEnv(trustedCheckout.env, SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME);
            if (!isDeepStrictEqual(trustedCheckout.with, SECRET_SCAN_TRUSTED_WITH)) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} must keep its pinned sparse-checkout inputs`
                );
            }

            const trustedRetry = steps[trustedRetryIndex];
            if (trustedRetry === undefined) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME}`);
            }
            if (trustedRetry.if !== SECRET_SCAN_TRUSTED_RETRY_CONDITION) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must run only when ${SECRET_SCAN_TRUSTED_RETRY_CONDITION}`
                );
            }
            if (trustedRetry['timeout-minutes'] !== 1) {
                throw new Error(`${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must keep timeout-minutes: 1`);
            }
            if (trustedRetry.uses !== trustedCheckout.uses) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must use the same pinned action as ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME}`
                );
            }
            if (!isDeepStrictEqual(trustedRetry.with, trustedCheckout.with)) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} with must deep-equal ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} with`
                );
            }
            if (!isDeepStrictEqual(trustedRetry.env, trustedCheckout.env)) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} env must deep-equal ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} env`
                );
            }
            if (trustedRetry['continue-on-error'] !== undefined) {
                throw new Error(`${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must not set continue-on-error`);
            }
            if (trustedRetry.run !== undefined || trustedRetry['working-directory'] !== undefined) {
                throw new Error(
                    `${SECRET_SCAN_TRUSTED_RETRY_STEP_NAME} must be a checkout uses step without run or working-directory`
                );
            }

            const checkout = steps[checkoutIndex];
            if (checkout === undefined) {
                throw new Error('validation.yml pr-secrets must define Checkout scan target');
            }
            if (checkout.id !== SECRET_SCAN_CHECKOUT_ID) {
                throw new Error(`Checkout scan target must set id: ${SECRET_SCAN_CHECKOUT_ID}`);
            }
            if (checkout.if !== undefined) {
                throw new Error('Checkout scan target must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('Checkout scan target must set continue-on-error: true for the retry');
            }
            if (checkout['timeout-minutes'] !== 4) {
                throw new Error('Checkout scan target must keep timeout-minutes: 4');
            }
            if (checkout.uses !== SECRET_SCAN_CHECKOUT_USES) {
                throw new Error('Checkout scan target must keep the pinned actions/checkout ref');
            }

            const retry = steps[retryIndex];
            if (retry === undefined) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_RETRY_STEP_NAME}`);
            }
            if (retry.if !== SECRET_SCAN_RETRY_CONDITION) {
                throw new Error(`${SECRET_SCAN_RETRY_STEP_NAME} must run only when ${SECRET_SCAN_RETRY_CONDITION}`);
            }
            if (retry['timeout-minutes'] !== 4) {
                throw new Error(`${SECRET_SCAN_RETRY_STEP_NAME} must keep timeout-minutes: 4`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(
                    `${SECRET_SCAN_RETRY_STEP_NAME} must use the same pinned action as Checkout scan target`
                );
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`${SECRET_SCAN_RETRY_STEP_NAME} with must deep-equal Checkout scan target with`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`${SECRET_SCAN_RETRY_STEP_NAME} env must deep-equal Checkout scan target env`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`${SECRET_SCAN_RETRY_STEP_NAME} must not set continue-on-error`);
            }

            const fetch = steps[fetchIndex];
            if (fetch === undefined) {
                throw new Error('validation.yml pr-secrets must define Fetch immutable base SHA');
            }
            if (fetch.id !== SECRET_SCAN_FETCH_ID) {
                throw new Error(`Fetch immutable base SHA must set id: ${SECRET_SCAN_FETCH_ID}`);
            }
            if (fetch.if !== undefined) {
                throw new Error('Fetch immutable base SHA must be unconditional without an if condition');
            }
            if (fetch['continue-on-error'] !== true) {
                throw new Error('Fetch immutable base SHA must set continue-on-error: true for the retry');
            }
            if (fetch['timeout-minutes'] !== 4) {
                throw new Error('Fetch immutable base SHA must keep timeout-minutes: 4');
            }
            if (fetch['working-directory'] !== 'scan-target') {
                throw new Error('Fetch immutable base SHA must set working-directory: scan-target');
            }
            if (typeof fetch.run !== 'string' || fetch.run.trim() === '') {
                throw new Error('Fetch immutable base SHA must define a non-empty run script');
            }
            const fetchScript = fetch.run;

            const fetchRetry = steps[fetchRetryIndex];
            if (fetchRetry === undefined) {
                throw new Error(`validation.yml pr-secrets must define ${SECRET_SCAN_FETCH_RETRY_STEP_NAME}`);
            }
            if (fetchRetry.if !== SECRET_SCAN_FETCH_RETRY_CONDITION) {
                throw new Error(
                    `${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must run only when ${SECRET_SCAN_FETCH_RETRY_CONDITION}`
                );
            }
            if (fetchRetry['timeout-minutes'] !== 4) {
                throw new Error(`${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must keep timeout-minutes: 4`);
            }
            if (!isDeepStrictEqual(fetchRetry['working-directory'], fetch['working-directory'])) {
                throw new Error(
                    `${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must keep the same working-directory as Fetch immutable base SHA`
                );
            }
            if (!isDeepStrictEqual(fetchRetry.run, fetch.run)) {
                throw new Error(
                    `${SECRET_SCAN_FETCH_RETRY_STEP_NAME} run must deep-equal Fetch immutable base SHA run`
                );
            }
            if (fetchRetry['continue-on-error'] !== undefined) {
                throw new Error(`${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must not set continue-on-error`);
            }
            assertSecretScanFetchScript(fetchScript);

            const softStepNames = steps
                .filter((step) => step['continue-on-error'] === true)
                .map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (
                !isDeepStrictEqual(softStepNames, [
                    'Checkout scan target',
                    SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME,
                    SECRET_SCAN_FETCH_STEP_NAME,
                ])
            ) {
                throw new Error(
                    'validation.yml pr-secrets may soft-fail only Checkout trusted scanner, Checkout scan target, and Fetch immutable base SHA (allowlisted for their retries)'
                );
            }

            for (const step of steps.slice(fetchRetryIndex + 1)) {
                if (step.if !== undefined) {
                    const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                    throw new Error(
                        `validation.yml pr-secrets ${label} must keep the default success() condition after the retry`
                    );
                }
            }

            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0) {
                throw new Error('validation.yml pr-secrets job must declare an integer timeout-minutes');
            }
            if (jobTimeout !== 18) {
                throw new Error(
                    'validation.yml pr-secrets job must keep timeout-minutes: 18 covering trusted-scanner checkout, scan-target checkout, and base fetch attempts'
                );
            }
            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `validation.yml pr-secrets declared step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }
            if (declaredStepTimeouts !== 18) {
                throw new Error(
                    `validation.yml pr-secrets declared step timeout-minutes sum ${String(declaredStepTimeouts)} must be 1 + 1 + 4 + 4 + 4 + 4 = 18`
                );
            }
        };

        const mutateSecretScanSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'pr-secrets');
            const steps = toArray(job.steps, 'pr-secrets steps').map((step) => toObject(step, 'pr-secrets step'));
            mutate(steps);
            job.steps = steps;
            setJob(cloned, 'validation.yml', 'pr-secrets', job);
            return cloned;
        };

        const secretScanStepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        const mutateSecretScanRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateSecretScanSteps((steps) => {
                mutate(secretScanStepNamed(steps, SECRET_SCAN_RETRY_STEP_NAME));
            });

        const mutateSecretScanFetch = (mutate: (fetch: JsonObject) => void): WorkflowSnapshot =>
            mutateSecretScanSteps((steps) => {
                mutate(secretScanStepNamed(steps, SECRET_SCAN_FETCH_STEP_NAME));
            });

        const mutateSecretScanFetchRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateSecretScanSteps((steps) => {
                mutate(secretScanStepNamed(steps, SECRET_SCAN_FETCH_RETRY_STEP_NAME));
            });

        const mutateSecretScanFetchScripts = (mutate: (script: string) => string): WorkflowSnapshot =>
            mutateSecretScanSteps((steps) => {
                for (const name of [SECRET_SCAN_FETCH_STEP_NAME, SECRET_SCAN_FETCH_RETRY_STEP_NAME]) {
                    const step = secretScanStepNamed(steps, name);
                    if (typeof step.run !== 'string') {
                        throw new TypeError(`missing ${name} run`);
                    }
                    step.run = mutate(step.run);
                }
            });

        const removeSecretScanFetchCleanup = (script: string, occurrence: 'before' | 'after'): string => {
            const fetchIndex = script.indexOf('fetch "${fetch_args[@]}"');
            let cleanupIndex: number;
            if (occurrence === 'before') {
                cleanupIndex = script.lastIndexOf(SECRET_SCAN_FETCH_LOCK_CLEANUP, fetchIndex);
            } else {
                cleanupIndex = script.indexOf(SECRET_SCAN_FETCH_LOCK_CLEANUP, fetchIndex);
            }
            if (fetchIndex < 0 || cleanupIndex < 0) {
                throw new Error(`missing ${occurrence} fetch cleanup`);
            }
            return `${script.slice(0, cleanupIndex)}${script.slice(cleanupIndex + SECRET_SCAN_FETCH_LOCK_CLEANUP.length)}`;
        };

        const removeSecretScanShallowFailureExit = (script: string): string => {
            const lines = script.split('\n');
            const messageIndex = lines.findIndex(
                (line) => line.trim() === "printf 'PR secret scan requires complete pinned histories\\n' >&2"
            );
            if (messageIndex < 0) {
                throw new Error('missing shallow-history failure message');
            }
            const exitIndex = lines.findIndex((line, index) => index > messageIndex && line.trim() === 'exit 1');
            if (exitIndex < 0) {
                throw new Error('missing shallow-history failure exit');
            }
            lines.splice(exitIndex, 1);
            return lines.join('\n');
        };

        const weakenSecretScanPinnedCommitChecks = (script: string): string => {
            const standaloneChecks = ['git cat-file -e "$BASE_SHA^{commit}"', 'git cat-file -e "$HEAD_SHA^{commit}"'];
            let weakened = 0;
            const lines = script.split('\n').map((line) => {
                if (!standaloneChecks.includes(line.trim())) {
                    return line;
                }
                weakened += 1;
                return `${line} || true`;
            });
            if (weakened !== standaloneChecks.length) {
                throw new Error('missing standalone pinned-commit checks');
            }
            return lines.join('\n');
        };

        const mutateSecretScanJob = (mutate: (job: JsonObject) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'pr-secrets');
            mutate(job);
            setJob(cloned, 'validation.yml', 'pr-secrets', job);
            return cloned;
        };

        it('pins the soft checkout and base-fetch attempts to blocking fresh-step retries', () => {
            expect(() => assertSecretScanCheckoutRetry(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects a missing retry or a retry not conditioned on the first attempt failure', () => {
            const missingRetry = mutateSecretScanSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === SECRET_SCAN_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                steps.splice(retryIndex, 1);
            });
            expect(() => assertSecretScanCheckoutRetry(missingRetry)).toThrow(SECRET_SCAN_RETRY_STEP_NAME);

            const removedIf = mutateSecretScanRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertSecretScanCheckoutRetry(removedIf)).toThrow(SECRET_SCAN_RETRY_CONDITION);

            const unconditional = mutateSecretScanRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertSecretScanCheckoutRetry(unconditional)).toThrow(SECRET_SCAN_RETRY_CONDITION);

            const successCondition = mutateSecretScanRetry((retry) => {
                retry.if = "${{ steps.scan-target-checkout.outcome == 'success' }}";
            });
            expect(() => assertSecretScanCheckoutRetry(successCondition)).toThrow(SECRET_SCAN_RETRY_CONDITION);
        });

        it('rejects a missing, widened, or fractional retry timeout', () => {
            const missingTimeout = mutateSecretScanRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingTimeout)).toThrow('timeout-minutes');

            const widenedTimeout = mutateSecretScanRetry((retry) => {
                retry['timeout-minutes'] = 5;
            });
            expect(() => assertSecretScanCheckoutRetry(widenedTimeout)).toThrow('timeout-minutes');

            const fractionalTimeout = mutateSecretScanRetry((retry) => {
                retry['timeout-minutes'] = 1.5;
            });
            expect(() => assertSecretScanCheckoutRetry(fractionalTimeout)).toThrow('timeout-minutes');
        });

        it('rejects a retry that changes the action, inputs, or environment of the first attempt', () => {
            const changedUses = mutateSecretScanRetry((retry) => {
                retry.uses = 'actions/checkout@v4';
            });
            expect(() => assertSecretScanCheckoutRetry(changedUses)).toThrow('same pinned action');

            const changedFetchDepth = mutateSecretScanRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), 'fetch-depth': 2 };
            });
            expect(() => assertSecretScanCheckoutRetry(changedFetchDepth)).toThrow(
                'deep-equal Checkout scan target with'
            );

            const changedEnv = mutateSecretScanRetry((retry) => {
                retry.env = { ...toObject(retry.env, 'retry env'), GIT_CONFIG_VALUE_1: '30' };
            });
            expect(() => assertSecretScanCheckoutRetry(changedEnv)).toThrow('deep-equal Checkout scan target env');
        });

        it('rejects a first attempt missing its id, soft failure allowance, timeout, pin, or unconditional execution', () => {
            const missingId = mutateSecretScanSteps((steps) => {
                delete secretScanStepNamed(steps, 'Checkout scan target').id;
            });
            expect(() => assertSecretScanCheckoutRetry(missingId)).toThrow('id: scan-target-checkout');

            const missingSoftFailure = mutateSecretScanSteps((steps) => {
                delete secretScanStepNamed(steps, 'Checkout scan target')['continue-on-error'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingSoftFailure)).toThrow('continue-on-error');

            const shortenedTimeout = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Checkout scan target')['timeout-minutes'] = 3;
            });
            expect(() => assertSecretScanCheckoutRetry(shortenedTimeout)).toThrow('timeout-minutes: 4');

            const widenedTimeout = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Checkout scan target')['timeout-minutes'] = 5;
            });
            expect(() => assertSecretScanCheckoutRetry(widenedTimeout)).toThrow('timeout-minutes');

            const changedUses = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Checkout scan target').uses = 'actions/checkout@v4';
            });
            expect(() => assertSecretScanCheckoutRetry(changedUses)).toThrow('pinned actions/checkout ref');

            const conditionalCheckout = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Checkout scan target').if = 'failure()';
            });
            expect(() => assertSecretScanCheckoutRetry(conditionalCheckout)).toThrow('unconditional');
        });

        it('rejects a missing fetch retry or a fetch retry not immediately after the base fetch', () => {
            const missingRetry = mutateSecretScanSteps((steps) => {
                const index = steps.findIndex((step) => step.name === SECRET_SCAN_FETCH_RETRY_STEP_NAME);
                if (index < 0) {
                    throw new Error('missing fetch retry step');
                }
                steps.splice(index, 1);
            });
            expect(() => assertSecretScanCheckoutRetry(missingRetry)).toThrow(SECRET_SCAN_FETCH_RETRY_STEP_NAME);

            const movedRetry = mutateSecretScanSteps((steps) => {
                const index = steps.findIndex((step) => step.name === SECRET_SCAN_FETCH_RETRY_STEP_NAME);
                if (index < 0) {
                    throw new Error('missing fetch retry step');
                }
                const retry = steps.splice(index, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing fetch retry step');
                }
                const installIndex = steps.findIndex((step) => step.name === SECRET_SCAN_INSTALL_STEP_NAME);
                if (installIndex < 0) {
                    throw new Error('missing install step');
                }
                steps.splice(installIndex + 1, 0, retry);
            });
            expect(() => assertSecretScanCheckoutRetry(movedRetry)).toThrow(
                `${SECRET_SCAN_FETCH_RETRY_STEP_NAME} must run immediately after ${SECRET_SCAN_FETCH_STEP_NAME}`
            );
        });

        it('rejects a missing or wrong fetch-retry condition', () => {
            const removedIf = mutateSecretScanFetchRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertSecretScanCheckoutRetry(removedIf)).toThrow(SECRET_SCAN_FETCH_RETRY_CONDITION);

            const unconditional = mutateSecretScanFetchRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertSecretScanCheckoutRetry(unconditional)).toThrow(SECRET_SCAN_FETCH_RETRY_CONDITION);

            const successCondition = mutateSecretScanFetchRetry((retry) => {
                retry.if = "${{ steps.fetch-immutable-base.outcome == 'success' }}";
            });
            expect(() => assertSecretScanCheckoutRetry(successCondition)).toThrow(SECRET_SCAN_FETCH_RETRY_CONDITION);
        });

        it('rejects a missing, widened, or fractional fetch-retry timeout', () => {
            const missingTimeout = mutateSecretScanFetchRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingTimeout)).toThrow('timeout-minutes');

            const widenedTimeout = mutateSecretScanFetchRetry((retry) => {
                retry['timeout-minutes'] = 5;
            });
            expect(() => assertSecretScanCheckoutRetry(widenedTimeout)).toThrow('timeout-minutes');

            const fractionalTimeout = mutateSecretScanFetchRetry((retry) => {
                retry['timeout-minutes'] = 1.5;
            });
            expect(() => assertSecretScanCheckoutRetry(fractionalTimeout)).toThrow('timeout-minutes');
        });

        it('rejects a fetch retry that changes the fetch script or working directory', () => {
            const changedRun = mutateSecretScanFetchRetry((retry) => {
                retry.run = `${String(retry.run)}\nprintf 'changed\\n'`;
            });
            expect(() => assertSecretScanCheckoutRetry(changedRun)).toThrow('deep-equal Fetch immutable base SHA run');

            const changedWorkingDirectory = mutateSecretScanFetchRetry((retry) => {
                retry['working-directory'] = 'trusted-scanner';
            });
            expect(() => assertSecretScanCheckoutRetry(changedWorkingDirectory)).toThrow('same working-directory');
        });

        it('rejects a softened fetch retry', () => {
            const softenedRetry = mutateSecretScanFetchRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertSecretScanCheckoutRetry(softenedRetry)).toThrow('must not set continue-on-error');
        });

        it('rejects a fetch step missing its id, soft failure, timeout, working directory, script, or unconditional execution', () => {
            const missingId = mutateSecretScanFetch((fetch) => {
                delete fetch.id;
            });
            expect(() => assertSecretScanCheckoutRetry(missingId)).toThrow('id: fetch-immutable-base');

            const missingSoftFailure = mutateSecretScanFetch((fetch) => {
                delete fetch['continue-on-error'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingSoftFailure)).toThrow('continue-on-error');

            const missingTimeout = mutateSecretScanFetch((fetch) => {
                delete fetch['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingTimeout)).toThrow('timeout-minutes: 4');

            const widenedTimeout = mutateSecretScanFetch((fetch) => {
                fetch['timeout-minutes'] = 5;
            });
            expect(() => assertSecretScanCheckoutRetry(widenedTimeout)).toThrow('timeout-minutes: 4');

            const missingWorkingDirectory = mutateSecretScanFetch((fetch) => {
                delete fetch['working-directory'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingWorkingDirectory)).toThrow(
                'working-directory: scan-target'
            );

            const missingRun = mutateSecretScanFetch((fetch) => {
                delete fetch.run;
            });
            expect(() => assertSecretScanCheckoutRetry(missingRun)).toThrow('non-empty run');

            const conditionalFetch = mutateSecretScanFetch((fetch) => {
                fetch.if = 'always()';
            });
            expect(() => assertSecretScanCheckoutRetry(conditionalFetch)).toThrow('Fetch immutable base SHA');
        });

        it('rejects a second soft pr-secrets step or a softened retry through assertNoContinueOnError', () => {
            const secondSoftStep = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, SECRET_SCAN_INSTALL_STEP_NAME)['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(secondSoftStep, localActions)).toThrow('continue-on-error');
            expect(() => assertSecretScanCheckoutRetry(secondSoftStep)).toThrow('soft-fail only');

            const softenedRetry = mutateSecretScanRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertSecretScanCheckoutRetry(softenedRetry)).toThrow('must not set continue-on-error');
        });

        it('rejects conditional fetch or downstream pr-secrets steps that could run after a failed retry', () => {
            for (const condition of ['always()', 'failure()']) {
                const conditional = mutateSecretScanSteps((steps) => {
                    secretScanStepNamed(steps, SECRET_SCAN_FETCH_STEP_NAME).if = condition;
                });
                expect(() => assertSecretScanCheckoutRetry(conditional), condition).toThrow('Fetch immutable base SHA');

                const inserted = mutateSecretScanSteps((steps) => {
                    steps.push({ name: 'Inserted after retry', if: condition, run: 'true' });
                });
                expect(() => assertSecretScanCheckoutRetry(inserted), condition).toThrow('Inserted after retry');
            }
        });

        it('rejects a retry moved after the immutable base fetch', () => {
            const movedRetry = mutateSecretScanSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === SECRET_SCAN_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                const retry = steps.splice(retryIndex, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing retry step');
                }
                const fetchIndex = steps.findIndex((step) => step.name === 'Fetch immutable base SHA');
                steps.splice(fetchIndex + 1, 0, retry);
            });
            expect(() => assertSecretScanCheckoutRetry(movedRetry)).toThrow('precede Fetch immutable base SHA');
        });

        it('rejects a job budget that cannot cover both checkout attempts and both base fetch attempts', () => {
            const missingJobTimeout = mutateSecretScanJob((job) => {
                delete job['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingJobTimeout)).toThrow('integer timeout-minutes');

            for (const timeout of [10, 14, 16, 17, 20, 1.5]) {
                const altered = mutateSecretScanJob((job) => {
                    job['timeout-minutes'] = timeout;
                });
                expect(() => assertSecretScanCheckoutRetry(altered), String(timeout)).toThrow('timeout-minutes');
            }

            const shortenedFetch = mutateSecretScanSteps((steps) => {
                delete secretScanStepNamed(steps, 'Fetch immutable base SHA')['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(shortenedFetch)).toThrow('timeout-minutes: 4');

            const widenedFetch = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Fetch immutable base SHA')['timeout-minutes'] = 5;
            });
            expect(() => assertSecretScanCheckoutRetry(widenedFetch)).toThrow('timeout-minutes: 4');

            const addedStepTimeout = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, SECRET_SCAN_INSTALL_STEP_NAME)['timeout-minutes'] = 1;
            });
            expect(() => assertSecretScanCheckoutRetry(addedStepTimeout)).toThrow('exceeds the job timeout');

            const missingTrustedTimeout = mutateSecretScanSteps((steps) => {
                delete secretScanStepNamed(steps, SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME)['timeout-minutes'];
            });
            expect(() => assertSecretScanCheckoutRetry(missingTrustedTimeout)).toThrow('timeout-minutes: 1');

            const alteredTrustedRetryTimeout = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, SECRET_SCAN_TRUSTED_RETRY_STEP_NAME)['timeout-minutes'] = 2;
            });
            expect(() => assertSecretScanCheckoutRetry(alteredTrustedRetryTimeout)).toThrow('timeout-minutes: 1');

            const oversizedStep = mutateSecretScanSteps((steps) => {
                secretScanStepNamed(steps, 'Install trusted Gitleaks')['timeout-minutes'] = 4;
            });
            expect(() => assertSecretScanCheckoutRetry(oversizedStep)).toThrow('exceeds the job timeout');
        });

        it('rejects a missing, softened, misordered, or mutated Checkout trusted scanner or retry', () => {
            const missingTrustedRetry = mutateSecretScanSteps((steps) => {
                const index = steps.findIndex((step) => step.name === SECRET_SCAN_TRUSTED_RETRY_STEP_NAME);
                if (index < 0) {
                    throw new Error('missing trusted scanner retry step');
                }
                steps.splice(index, 1);
            });
            expect(() => assertSecretScanCheckoutRetry(missingTrustedRetry)).toThrow(
                SECRET_SCAN_TRUSTED_RETRY_STEP_NAME
            );

            const interleavedTrustedStep = mutateSecretScanSteps((steps) => {
                const index = steps.findIndex((step) => step.name === SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME);
                steps.splice(index + 1, 0, { name: 'Interleaved step', run: 'true' });
            });
            expect(() => assertSecretScanCheckoutRetry(interleavedTrustedStep)).toThrow(
                `immediately after ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME}`
            );

            const movedTrustedRetry = mutateSecretScanSteps((steps) => {
                const index = steps.findIndex((step) => step.name === SECRET_SCAN_TRUSTED_RETRY_STEP_NAME);
                const retry = steps.splice(index, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing trusted scanner retry step');
                }
                const scanTargetIndex = steps.findIndex((step) => step.name === 'Checkout scan target');
                steps.splice(scanTargetIndex + 1, 0, retry);
            });
            expect(() => assertSecretScanCheckoutRetry(movedTrustedRetry)).toThrow('precede Checkout scan target');

            const mutateTrustedCheckout = (mutate: (step: JsonObject) => void): WorkflowSnapshot =>
                mutateSecretScanSteps((steps) => {
                    mutate(secretScanStepNamed(steps, SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME));
                });

            const mutateTrustedRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
                mutateSecretScanSteps((steps) => {
                    mutate(secretScanStepNamed(steps, SECRET_SCAN_TRUSTED_RETRY_STEP_NAME));
                });

            for (const condition of [
                undefined,
                'always()',
                "${{ steps.trusted-scanner-checkout.outcome == 'success' }}",
                "steps.scan-target-checkout.outcome == 'failure'",
            ]) {
                const alteredCondition = mutateTrustedRetry((retry) => {
                    if (condition === undefined) {
                        delete retry.if;
                    } else {
                        retry.if = condition;
                    }
                });
                expect(() => assertSecretScanCheckoutRetry(alteredCondition), String(condition)).toThrow(
                    SECRET_SCAN_TRUSTED_RETRY_CONDITION
                );
            }

            const softenedTrustedRetry = mutateTrustedRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedTrustedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertSecretScanCheckoutRetry(softenedTrustedRetry)).toThrow('must not set continue-on-error');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedRetry((retry) => {
                        retry.uses = 'actions/checkout@v4';
                    })
                )
            ).toThrow('same pinned action');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedRetry((retry) => {
                        retry.with = { ...toObject(retry.with, 'retry with'), path: 'other-scanner' };
                    })
                )
            ).toThrow(`deep-equal ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} with`);

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedRetry((retry) => {
                        retry.env = { ...toObject(retry.env, 'retry env'), GIT_CONFIG_VALUE_1: '30' };
                    })
                )
            ).toThrow(`deep-equal ${SECRET_SCAN_TRUSTED_CHECKOUT_STEP_NAME} env`);

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedRetry((retry) => {
                        retry['timeout-minutes'] = 1.5;
                    })
                )
            ).toThrow('timeout-minutes: 1');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        delete step.id;
                    })
                )
            ).toThrow(`id: ${SECRET_SCAN_TRUSTED_CHECKOUT_ID}`);

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        delete step['continue-on-error'];
                    })
                )
            ).toThrow('continue-on-error');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        step.if = 'failure()';
                    })
                )
            ).toThrow('unconditional');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        step.uses = 'actions/checkout@v4';
                    })
                )
            ).toThrow('pinned actions/checkout ref');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        step['timeout-minutes'] = 2;
                    })
                )
            ).toThrow('timeout-minutes: 1');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        env.GIT_CONFIG_VALUE_0 = '0';
                        step.env = env;
                    })
                )
            ).toThrow('low-speed');

            expect(() =>
                assertSecretScanCheckoutRetry(
                    mutateTrustedCheckout((step) => {
                        step.with = { ...toObject(step.with, 'with'), 'persist-credentials': true };
                    })
                )
            ).toThrow('sparse-checkout inputs');
        });

        it('rejects a base fetch not internally bounded below its 4-minute step cap', () => {
            const unbounded = mutateSecretScanFetchScripts((script) =>
                script.replace('timeout --kill-after=10s 220s ', '')
            );
            expect(() => assertSecretScanCheckoutRetry(unbounded)).toThrow('wrap each fetch in timeout');

            const widened = mutateSecretScanFetchScripts((script) =>
                script.replace('timeout --kill-after=10s 220s ', 'timeout --kill-after=10s 300s ')
            );
            expect(() => assertSecretScanCheckoutRetry(widened)).toThrow('below the 4-minute step cap');

            const delayedKill = mutateSecretScanFetchScripts((script) =>
                script.replaceAll('--kill-after=10s', '--kill-after=30s')
            );
            expect(() => assertSecretScanCheckoutRetry(delayedKill)).toThrow('below the 4-minute step cap');

            const shortened = mutateSecretScanFetchScripts((script) =>
                script.replaceAll('--kill-after=10s 220s', '--kill-after=10s 219s')
            );
            expect(() => assertSecretScanCheckoutRetry(shortened)).toThrow('must keep timeout --kill-after=10s 220s');
        });

        it('rejects a base fetch that drops stale-lock cleanup or the low-speed settings', () => {
            const missingInitialCleanup = mutateSecretScanFetchScripts((script) =>
                removeSecretScanFetchCleanup(script, 'before')
            );
            expect(() => assertSecretScanCheckoutRetry(missingInitialCleanup)).toThrow(
                'clear stale git lock files before fetching'
            );

            const missingFailureCleanup = mutateSecretScanFetchScripts((script) =>
                removeSecretScanFetchCleanup(script, 'after')
            );
            expect(() => assertSecretScanCheckoutRetry(missingFailureCleanup)).toThrow('after a failed fetch');

            const changedLowSpeed = mutateSecretScanFetchScripts((script) =>
                script.replace('http.lowSpeedLimit=1000', 'http.lowSpeedLimit=0')
            );
            expect(() => assertSecretScanCheckoutRetry(changedLowSpeed)).toThrow('low-speed fetch settings');
        });

        it('rejects a base fetch that drops complete-history or pinned-commit verification', () => {
            const droppedUnshallow = mutateSecretScanFetchScripts((script) =>
                script.replace('fetch_args+=(--unshallow)', '')
            );
            expect(() => assertSecretScanCheckoutRetry(droppedUnshallow)).toThrow(
                'complete-history, pinned-commit and common-ancestor verification'
            );

            const droppedMergeBase = mutateSecretScanFetchScripts((script) =>
                script.replace('git merge-base "$BASE_SHA" "$HEAD_SHA"', 'git rev-parse "$BASE_SHA"')
            );
            expect(() => assertSecretScanCheckoutRetry(droppedMergeBase)).toThrow(
                'complete-history, pinned-commit and common-ancestor verification'
            );

            const removedShallowExit = mutateSecretScanFetchScripts(removeSecretScanShallowFailureExit);
            expect(() => assertSecretScanCheckoutRetry(removedShallowExit)).toThrow(
                SECRET_SCAN_FETCH_VERIFICATION_ERROR
            );

            const weakenedPinnedCommits = mutateSecretScanFetchScripts(weakenSecretScanPinnedCommitChecks);
            expect(() => assertSecretScanCheckoutRetry(weakenedPinnedCommits)).toThrow(
                SECRET_SCAN_FETCH_VERIFICATION_ERROR
            );
        });
    });

    describe('Static validation checkout bounds', () => {
        const STATIC_RETRY_STEP_NAME = 'Retry stalled checkout';
        const STATIC_RETRY_CONDITION = "steps.static-checkout.outcome == 'failure'";

        const assertStaticValidationCheckoutBounds = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'validation.yml', 'static');
            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0 || jobTimeout > 20) {
                throw new Error('Types and contracts job timeout-minutes must not exceed 20');
            }
            const steps = toArray(job.steps, 'static steps').map((step) => toObject(step, 'step'));
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            if (checkoutIndex < 0) {
                throw new Error('validation.yml static must define Checkout');
            }
            const checkout = steps[checkoutIndex];
            if (checkout === undefined) {
                throw new Error('validation.yml static must define Checkout');
            }
            if (typeof checkout.uses !== 'string' || !/^actions\/checkout@[0-9a-f]{40}$/.test(checkout.uses)) {
                throw new Error('Types and contracts Checkout must use a pinned actions/checkout SHA');
            }
            if (checkout.id !== 'static-checkout') {
                throw new Error('Types and contracts Checkout must set id: static-checkout');
            }
            if (checkout.if !== undefined) {
                throw new Error('Types and contracts Checkout must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('Types and contracts Checkout must set continue-on-error: true');
            }
            const timeout = checkout['timeout-minutes'];
            if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout <= 0 || timeout >= 5) {
                throw new Error('Types and contracts Checkout timeout-minutes must be an integer between 1 and 4');
            }
            const checkoutWith = toObject(checkout.with, 'Types and contracts Checkout with');
            if (checkoutWith['fetch-depth'] !== 0) {
                throw new Error('Types and contracts Checkout must keep fetch-depth: 0');
            }
            if (checkoutWith.ref !== '${{ github.sha }}') {
                throw new Error('Types and contracts Checkout must keep ref: ${{ github.sha }}');
            }
            const env = toObject(checkout.env, 'Types and contracts Checkout env');
            if (env.GIT_CONFIG_COUNT !== '2') {
                throw new Error('Types and contracts Checkout must set GIT_CONFIG_COUNT to "2"');
            }
            const gitConfig = new Map<string, string>();
            for (const index of ['0', '1']) {
                const key = env[`GIT_CONFIG_KEY_${index}`];
                const value = env[`GIT_CONFIG_VALUE_${index}`];
                if (typeof key !== 'string' || typeof value !== 'string') {
                    throw new TypeError(`Types and contracts Checkout GIT_CONFIG entry ${index} must be strings`);
                }
                gitConfig.set(key, value);
            }
            if (gitConfig.get('http.lowSpeedLimit') !== '1000' || gitConfig.get('http.lowSpeedTime') !== '60') {
                throw new Error('Types and contracts Checkout must abort low-speed fetches (1000 bytes/s for 60s)');
            }

            const retryIndex = steps.findIndex((step) => step.name === STATIC_RETRY_STEP_NAME);
            if (retryIndex < 0) {
                throw new Error(`validation.yml static must define ${STATIC_RETRY_STEP_NAME}`);
            }
            const setupPnpmIndex = steps.findIndex((step) => step.name === 'Set up pnpm');
            if (setupPnpmIndex < 0) {
                throw new Error('validation.yml static must define Set up pnpm');
            }
            if (!(checkoutIndex < retryIndex && retryIndex < setupPnpmIndex)) {
                throw new Error(
                    `validation.yml static ${STATIC_RETRY_STEP_NAME} must follow Checkout and precede Set up pnpm`
                );
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(`validation.yml static ${STATIC_RETRY_STEP_NAME} must run immediately after Checkout`);
            }
            const retry = steps[retryIndex];
            if (retry === undefined) {
                throw new Error(`validation.yml static must define ${STATIC_RETRY_STEP_NAME}`);
            }
            if (retry.if !== STATIC_RETRY_CONDITION) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} must run only when ${STATIC_RETRY_CONDITION}`);
            }
            if (retry['timeout-minutes'] !== 4) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} must keep timeout-minutes: 4`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} must not set continue-on-error`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} must use the same pinned action as Checkout`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`${STATIC_RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (retry.run !== undefined || retry['working-directory'] !== undefined) {
                throw new Error(
                    `${STATIC_RETRY_STEP_NAME} must be a checkout uses step without run or working-directory`
                );
            }

            const softStepNames = steps
                .filter((step) => step['continue-on-error'] === true)
                .map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (!isDeepStrictEqual(softStepNames, ['Checkout', 'List surviving processes', 'Set up Node'])) {
                throw new Error(
                    'validation.yml static may soft-fail only Checkout, List surviving processes, and Set up Node'
                );
            }
        };

        const mutateStaticSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'static');
            const steps = toArray(job.steps, 'static steps').map((step) => toObject(step, 'step'));
            mutate(steps);
            job.steps = steps;
            setJob(cloned, 'validation.yml', 'static', job);
            return cloned;
        };

        const staticStepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        const mutateStaticCheckout = (mutate: (step: JsonObject) => void): WorkflowSnapshot =>
            mutateStaticSteps((steps) => {
                mutate(staticStepNamed(steps, 'Checkout'));
            });

        const mutateStaticRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateStaticSteps((steps) => {
                mutate(staticStepNamed(steps, STATIC_RETRY_STEP_NAME));
            });

        const mutateStaticJob = (mutate: (job: JsonObject) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'static');
            mutate(job);
            setJob(cloned, 'validation.yml', 'static', job);
            return cloned;
        };

        it('bounds Types and contracts Checkout and retries a stalled checkout before setup', () => {
            expect(() => assertStaticValidationCheckoutBounds(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticJob((job) => {
                        job['timeout-minutes'] = 20;
                    })
                )
            ).not.toThrow();
        });

        it('rejects missing or widened timeout-minutes, unpinned action, and missing or altered low-speed config on Checkout', () => {
            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        delete step['timeout-minutes'];
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        step['timeout-minutes'] = 5;
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        step.uses = 'actions/checkout@v7';
                    })
                )
            ).toThrow('pinned actions/checkout SHA');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        env.GIT_CONFIG_COUNT = '1';
                        step.env = env;
                    })
                )
            ).toThrow('GIT_CONFIG_COUNT');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        env.GIT_CONFIG_VALUE_0 = '0';
                        step.env = env;
                    })
                )
            ).toThrow('low-speed');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        const env = toObject(step.env, 'env');
                        delete env.GIT_CONFIG_KEY_1;
                        step.env = env;
                    })
                )
            ).toThrow('GIT_CONFIG entry 1');
        });

        it('rejects a first Checkout with false or missing continue-on-error, wrong or missing id, or an if condition', () => {
            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        step['continue-on-error'] = false;
                    })
                )
            ).toThrow('continue-on-error');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        delete step['continue-on-error'];
                    })
                )
            ).toThrow('continue-on-error');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        delete step.id;
                    })
                )
            ).toThrow('id: static-checkout');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        step.id = 'wrong-checkout';
                    })
                )
            ).toThrow('id: static-checkout');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        step.if = 'failure()';
                    })
                )
            ).toThrow('unconditional');
        });

        it('rejects a missing retry or a retry that is not immediately before Set up pnpm', () => {
            const missingRetry = mutateStaticSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === STATIC_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                steps.splice(retryIndex, 1);
            });
            expect(() => assertStaticValidationCheckoutBounds(missingRetry)).toThrow(STATIC_RETRY_STEP_NAME);

            const movedRetry = mutateStaticSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === STATIC_RETRY_STEP_NAME);
                const retry = steps.splice(retryIndex, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing retry step');
                }
                const setupPnpmIndex = steps.findIndex((step) => step.name === 'Set up pnpm');
                if (setupPnpmIndex < 0) {
                    throw new Error('missing Set up pnpm step');
                }
                steps.splice(setupPnpmIndex + 1, 0, retry);
            });
            expect(() => assertStaticValidationCheckoutBounds(movedRetry)).toThrow('precede Set up pnpm');

            const separatedRetry = mutateStaticSteps((steps) => {
                const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
                steps.splice(checkoutIndex + 1, 0, { name: 'Interleaved step', run: 'true' });
            });
            expect(() => assertStaticValidationCheckoutBounds(separatedRetry)).toThrow('immediately after Checkout');
        });

        it('rejects a retry missing its failure condition or widened to another condition', () => {
            const removedIf = mutateStaticRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertStaticValidationCheckoutBounds(removedIf)).toThrow(STATIC_RETRY_CONDITION);

            const unconditional = mutateStaticRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertStaticValidationCheckoutBounds(unconditional)).toThrow(STATIC_RETRY_CONDITION);

            const wrongStepCondition = mutateStaticRetry((retry) => {
                retry.if = "steps.lint-checkout.outcome == 'failure'";
            });
            expect(() => assertStaticValidationCheckoutBounds(wrongStepCondition)).toThrow(STATIC_RETRY_CONDITION);

            const successCondition = mutateStaticRetry((retry) => {
                retry.if = "${{ steps.static-checkout.outcome == 'success' }}";
            });
            expect(() => assertStaticValidationCheckoutBounds(successCondition)).toThrow(STATIC_RETRY_CONDITION);
        });

        it('rejects a softened retry or a missing or widened retry timeout', () => {
            const softenedRetry = mutateStaticRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertStaticValidationCheckoutBounds(softenedRetry)).toThrow('must not set continue-on-error');

            const missingTimeout = mutateStaticRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertStaticValidationCheckoutBounds(missingTimeout)).toThrow('timeout-minutes');

            const widenedTimeout = mutateStaticRetry((retry) => {
                retry['timeout-minutes'] = 5;
            });
            expect(() => assertStaticValidationCheckoutBounds(widenedTimeout)).toThrow('timeout-minutes');
        });

        it('rejects a retry that changes action, inputs, or environment', () => {
            const unpinnedUses = mutateStaticRetry((retry) => {
                retry.uses = 'actions/checkout@v4';
            });
            expect(() => assertStaticValidationCheckoutBounds(unpinnedUses)).toThrow('same pinned action');

            const changedEnv = mutateStaticRetry((retry) => {
                retry.env = { ...toObject(retry.env, 'retry env'), GIT_CONFIG_VALUE_0: '0' };
            });
            expect(() => assertStaticValidationCheckoutBounds(changedEnv)).toThrow('deep-equal Checkout env');

            const changedFetchDepth = mutateStaticRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), 'fetch-depth': 1 };
            });
            expect(() => assertStaticValidationCheckoutBounds(changedFetchDepth)).toThrow('deep-equal Checkout with');

            const changedRef = mutateStaticRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), ref: 'refs/heads/main' };
            });
            expect(() => assertStaticValidationCheckoutBounds(changedRef)).toThrow('deep-equal Checkout with');
        });

        it('rejects a second soft Types and contracts step through assertNoContinueOnError and the retry contract', () => {
            const secondSoftStep = mutateStaticSteps((steps) => {
                staticStepNamed(steps, 'Install dependencies')['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(secondSoftStep, localActions)).toThrow('continue-on-error');
            expect(() => assertStaticValidationCheckoutBounds(secondSoftStep)).toThrow('soft-fail only');
        });

        it('rejects a missing or widened job timeout and altered first Checkout provenance inputs', () => {
            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticJob((job) => {
                        delete job['timeout-minutes'];
                    })
                )
            ).toThrow('job timeout-minutes');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticJob((job) => {
                        job['timeout-minutes'] = 25;
                    })
                )
            ).toThrow('job timeout-minutes');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        const checkoutWith = toObject(step.with, 'with');
                        checkoutWith['fetch-depth'] = 1;
                        step.with = checkoutWith;
                    })
                )
            ).toThrow('fetch-depth');

            expect(() =>
                assertStaticValidationCheckoutBounds(
                    mutateStaticCheckout((step) => {
                        const checkoutWith = toObject(step.with, 'with');
                        checkoutWith.ref = 'refs/heads/main';
                        step.with = checkoutWith;
                    })
                )
            ).toThrow('ref');
        });
    });

    describe('Lint checkout stall retry', () => {
        const LINT_CHECKOUT_ID = 'lint-checkout';
        const LINT_CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const LINT_RETRY_STEP_NAME = 'Retry stalled checkout';
        const LINT_RETRY_CONDITION = `steps.${LINT_CHECKOUT_ID}.outcome == 'failure'`;

        const assertLintValidationCheckoutBounds = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'validation.yml', 'lint');
            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0) {
                throw new Error('validation.yml lint job must declare an integer timeout-minutes');
            }
            if (jobTimeout !== 60) {
                throw new Error(
                    'validation.yml lint job must keep timeout-minutes: 60 covering both checkout attempts'
                );
            }

            const steps = toArray(job.steps, 'lint steps').map((step) => toObject(step, 'step'));
            const startIndex = steps.findIndex((step) => step.name === 'Start checkout observation');
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            const retryIndex = steps.findIndex((step) => step.name === LINT_RETRY_STEP_NAME);
            const reportIndex = steps.findIndex((step) => step.name === 'Report checkout observation');
            const setupPnpmIndex = steps.findIndex((step) => step.name === 'Set up pnpm');
            if (startIndex < 0) {
                throw new Error('validation.yml lint must define Start checkout observation');
            }
            if (checkoutIndex < 0) {
                throw new Error('validation.yml lint must define Checkout');
            }
            if (retryIndex < 0) {
                throw new Error(`validation.yml lint must define ${LINT_RETRY_STEP_NAME}`);
            }
            if (reportIndex < 0) {
                throw new Error('validation.yml lint must define Report checkout observation');
            }
            if (setupPnpmIndex < 0) {
                throw new Error('validation.yml lint must define Set up pnpm');
            }
            if (!(startIndex < checkoutIndex)) {
                throw new Error('Start checkout observation must precede Lint Checkout');
            }
            if (checkoutIndex !== startIndex + 1) {
                throw new Error('Start checkout observation must run immediately before Lint Checkout');
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(`validation.yml lint ${LINT_RETRY_STEP_NAME} must run immediately after Checkout`);
            }
            if (reportIndex !== retryIndex + 1) {
                throw new Error(`Report checkout observation must run immediately after ${LINT_RETRY_STEP_NAME}`);
            }
            if (setupPnpmIndex !== reportIndex + 1) {
                throw new Error('Set up pnpm must run immediately after Report checkout observation');
            }

            const checkout = steps[checkoutIndex];
            if (checkout === undefined) {
                throw new Error('validation.yml lint must define Checkout');
            }
            if (checkout.id !== LINT_CHECKOUT_ID) {
                throw new Error(`Lint Checkout must set id: ${LINT_CHECKOUT_ID}`);
            }
            if (checkout.if !== undefined) {
                throw new Error('Lint Checkout must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('Lint Checkout must set continue-on-error: true');
            }
            if (checkout['timeout-minutes'] !== 10) {
                throw new Error('Lint Checkout must keep timeout-minutes: 10');
            }
            if (checkout.uses !== LINT_CHECKOUT_USES) {
                throw new Error('Lint Checkout must keep the pinned actions/checkout ref');
            }
            const checkoutKeys = Object.keys(checkout).sort();
            if (!isDeepStrictEqual(checkoutKeys, ['continue-on-error', 'id', 'name', 'timeout-minutes', 'uses'])) {
                throw new Error(
                    'Lint Checkout must keep only its name, id, timeout-minutes, continue-on-error, and pinned action'
                );
            }

            const start = steps[startIndex];
            if (start === undefined) {
                throw new Error('validation.yml lint must define Start checkout observation');
            }
            if (start.if !== "${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}") {
                throw new Error('Start checkout observation must keep its first-attempt condition');
            }
            if (start['continue-on-error'] !== true || start['timeout-minutes'] !== 1) {
                throw new Error('Start checkout observation must keep its soft failure and 1-minute timeout');
            }

            const retry = steps[retryIndex];
            if (retry === undefined) {
                throw new Error(`validation.yml lint must define ${LINT_RETRY_STEP_NAME}`);
            }
            if (retry.if !== LINT_RETRY_CONDITION) {
                throw new Error(`${LINT_RETRY_STEP_NAME} must run only when ${LINT_RETRY_CONDITION}`);
            }
            if (retry['timeout-minutes'] !== 10) {
                throw new Error(`${LINT_RETRY_STEP_NAME} must keep timeout-minutes: 10`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`${LINT_RETRY_STEP_NAME} must not set continue-on-error`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(`${LINT_RETRY_STEP_NAME} must use the same pinned action as Checkout`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`${LINT_RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`${LINT_RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (retry.run !== undefined || retry['working-directory'] !== undefined) {
                throw new Error(
                    `${LINT_RETRY_STEP_NAME} must be a checkout uses step without run or working-directory`
                );
            }

            const report = steps[reportIndex];
            if (report === undefined) {
                throw new Error('validation.yml lint must define Report checkout observation');
            }
            if (report.if !== "${{ !cancelled() && github.event_name == 'pull_request' && github.run_attempt == 1 }}") {
                throw new Error('Report checkout observation must keep its diagnostic condition');
            }
            if (report['continue-on-error'] !== true || report['timeout-minutes'] !== 1) {
                throw new Error('Report checkout observation must keep its soft failure and 1-minute timeout');
            }

            const softStepNames = steps
                .filter((step) => step['continue-on-error'] === true)
                .map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (
                !isDeepStrictEqual(softStepNames, [
                    'Checkout',
                    'Report checkout observation',
                    'Set up Node',
                    'Start checkout observation',
                ])
            ) {
                throw new Error(
                    'validation.yml lint may soft-fail only Checkout (allowlisted for the retry), Start checkout observation, Report checkout observation, and Set up Node'
                );
            }

            const downstreamTimeouts = new Map<string, number>([
                ['Set up pnpm', 10],
                ['Set up Node', 3],
                ['Install dependencies', 5],
                ['Lint', 20],
            ]);
            for (const [name, expectedTimeout] of downstreamTimeouts) {
                const index = steps.findIndex((step) => step.name === name);
                if (index < 0) {
                    throw new Error(`validation.yml lint must define ${name}`);
                }
                if (index <= reportIndex) {
                    throw new Error(`validation.yml lint ${name} must run after Report checkout observation`);
                }
                const downstream = steps[index];
                if (downstream === undefined) {
                    throw new Error(`validation.yml lint must define ${name}`);
                }
                if (downstream.if !== undefined) {
                    throw new Error(
                        `validation.yml lint ${name} must keep the default success() condition after the retry`
                    );
                }
                if (downstream['timeout-minutes'] !== expectedTimeout) {
                    throw new Error(
                        `validation.yml lint ${name} must keep timeout-minutes: ${String(expectedTimeout)}`
                    );
                }
            }
            for (const step of steps.slice(reportIndex + 1)) {
                if (step.if !== undefined) {
                    const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                    throw new Error(
                        `validation.yml lint ${label} must keep the default success() condition after the retry`
                    );
                }
            }

            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `validation.yml lint declared step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }
            if (declaredStepTimeouts !== 60) {
                throw new Error(
                    `validation.yml lint declared step timeout-minutes sum ${String(declaredStepTimeouts)} must be 1 + 10 + 10 + 1 + 10 + 3 + 5 + 20 = 60`
                );
            }
        };

        const mutateLintSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'lint');
            const steps = toArray(job.steps, 'lint steps').map((step) => toObject(step, 'step'));
            mutate(steps);
            job.steps = steps;
            setJob(cloned, 'validation.yml', 'lint', job);
            return cloned;
        };

        const lintStepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        const mutateLintCheckout = (mutate: (step: JsonObject) => void): WorkflowSnapshot =>
            mutateLintSteps((steps) => {
                mutate(lintStepNamed(steps, 'Checkout'));
            });

        const mutateLintRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateLintSteps((steps) => {
                mutate(lintStepNamed(steps, LINT_RETRY_STEP_NAME));
            });

        const mutateLintJob = (mutate: (job: JsonObject) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'lint');
            mutate(job);
            setJob(cloned, 'validation.yml', 'lint', job);
            return cloned;
        };

        it('gives the Lint checkout a bounded blocking retry inside the 60-minute job budget', () => {
            expect(() => assertLintValidationCheckoutBounds(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects a first Checkout with missing or wrong id, missing or false continue-on-error, or an if condition', () => {
            const missingId = mutateLintCheckout((step) => {
                delete step.id;
            });
            expect(() => assertLintValidationCheckoutBounds(missingId)).toThrow(`id: ${LINT_CHECKOUT_ID}`);

            const wrongId = mutateLintCheckout((step) => {
                step.id = 'wrong-checkout';
            });
            expect(() => assertLintValidationCheckoutBounds(wrongId)).toThrow(`id: ${LINT_CHECKOUT_ID}`);

            const missingSoftFailure = mutateLintCheckout((step) => {
                delete step['continue-on-error'];
            });
            expect(() => assertLintValidationCheckoutBounds(missingSoftFailure)).toThrow('continue-on-error');

            const falseSoftFailure = mutateLintCheckout((step) => {
                step['continue-on-error'] = false;
            });
            expect(() => assertLintValidationCheckoutBounds(falseSoftFailure)).toThrow('continue-on-error');

            const conditionalCheckout = mutateLintCheckout((step) => {
                step.if = 'failure()';
            });
            expect(() => assertLintValidationCheckoutBounds(conditionalCheckout)).toThrow('unconditional');
        });

        it('rejects extra Lint Checkout settings such as env, with, or persisted credentials', () => {
            const addedEnv = mutateLintCheckout((step) => {
                step.env = { GIT_CONFIG_COUNT: '1' };
            });
            expect(() => assertLintValidationCheckoutBounds(addedEnv)).toThrow('must keep only');

            const addedWith = mutateLintCheckout((step) => {
                step.with = { 'persist-credentials': true };
            });
            expect(() => assertLintValidationCheckoutBounds(addedWith)).toThrow('must keep only');
        });

        it('rejects a Checkout with a missing or changed timeout or a changed action pin', () => {
            const missingTimeout = mutateLintCheckout((step) => {
                delete step['timeout-minutes'];
            });
            expect(() => assertLintValidationCheckoutBounds(missingTimeout)).toThrow('timeout-minutes: 10');

            for (const timeout of [9, 11]) {
                const changedTimeout = mutateLintCheckout((step) => {
                    step['timeout-minutes'] = timeout;
                });
                expect(() => assertLintValidationCheckoutBounds(changedTimeout), String(timeout)).toThrow(
                    'timeout-minutes: 10'
                );
            }

            const unpinned = mutateLintCheckout((step) => {
                step.uses = 'actions/checkout@v7';
            });
            expect(() => assertLintValidationCheckoutBounds(unpinned)).toThrow('pinned actions/checkout ref');

            const wrongPin = mutateLintCheckout((step) => {
                step.uses = 'actions/checkout@0000000000000000000000000000000000000000';
            });
            expect(() => assertLintValidationCheckoutBounds(wrongPin)).toThrow('pinned actions/checkout ref');
        });

        it('rejects a missing retry or a retry misplaced between Checkout and Report', () => {
            const missingRetry = mutateLintSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === LINT_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                steps.splice(retryIndex, 1);
            });
            expect(() => assertLintValidationCheckoutBounds(missingRetry)).toThrow(LINT_RETRY_STEP_NAME);

            const movedRetry = mutateLintSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === LINT_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                const retry = steps.splice(retryIndex, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing retry step');
                }
                const reportIndex = steps.findIndex((step) => step.name === 'Report checkout observation');
                if (reportIndex < 0) {
                    throw new Error('missing Report checkout observation step');
                }
                steps.splice(reportIndex + 1, 0, retry);
            });
            expect(() => assertLintValidationCheckoutBounds(movedRetry)).toThrow('immediately after Checkout');

            const separatedRetry = mutateLintSteps((steps) => {
                const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
                if (checkoutIndex < 0) {
                    throw new Error('missing Checkout step');
                }
                steps.splice(checkoutIndex + 1, 0, { name: 'Interleaved step', run: 'true' });
            });
            expect(() => assertLintValidationCheckoutBounds(separatedRetry)).toThrow('immediately after Checkout');
        });

        it('rejects a retry with a missing, widened, wrong-step, or success condition', () => {
            const removedIf = mutateLintRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertLintValidationCheckoutBounds(removedIf)).toThrow(LINT_RETRY_CONDITION);

            const unconditional = mutateLintRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertLintValidationCheckoutBounds(unconditional)).toThrow(LINT_RETRY_CONDITION);

            const wrongStepCondition = mutateLintRetry((retry) => {
                retry.if = "steps.static-checkout.outcome == 'failure'";
            });
            expect(() => assertLintValidationCheckoutBounds(wrongStepCondition)).toThrow(LINT_RETRY_CONDITION);

            const successCondition = mutateLintRetry((retry) => {
                retry.if = "${{ steps.lint-checkout.outcome == 'success' }}";
            });
            expect(() => assertLintValidationCheckoutBounds(successCondition)).toThrow(LINT_RETRY_CONDITION);
        });

        it('rejects a softened retry or a missing, narrowed, or widened retry timeout', () => {
            const softenedRetry = mutateLintRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertLintValidationCheckoutBounds(softenedRetry)).toThrow('must not set continue-on-error');

            const missingTimeout = mutateLintRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertLintValidationCheckoutBounds(missingTimeout)).toThrow('timeout-minutes: 10');

            for (const timeout of [9, 10.5, 11]) {
                const changedTimeout = mutateLintRetry((retry) => {
                    retry['timeout-minutes'] = timeout;
                });
                expect(() => assertLintValidationCheckoutBounds(changedTimeout), String(timeout)).toThrow(
                    'timeout-minutes: 10'
                );
            }
        });

        it('rejects a retry that changes action, env, or with, or adds run or working-directory', () => {
            const changedUses = mutateLintRetry((retry) => {
                retry.uses = 'actions/checkout@v7';
            });
            expect(() => assertLintValidationCheckoutBounds(changedUses)).toThrow('same pinned action');

            const changedEnv = mutateLintRetry((retry) => {
                retry.env = { GIT_CONFIG_COUNT: '1' };
            });
            expect(() => assertLintValidationCheckoutBounds(changedEnv)).toThrow('deep-equal Checkout env');

            const addedWith = mutateLintRetry((retry) => {
                retry.with = { 'fetch-depth': 1 };
            });
            expect(() => assertLintValidationCheckoutBounds(addedWith)).toThrow('deep-equal Checkout with');

            const addedRun = mutateLintRetry((retry) => {
                retry.run = 'true';
            });
            expect(() => assertLintValidationCheckoutBounds(addedRun)).toThrow('without run or working-directory');

            const addedWorkingDirectory = mutateLintRetry((retry) => {
                retry['working-directory'] = '.';
            });
            expect(() => assertLintValidationCheckoutBounds(addedWorkingDirectory)).toThrow(
                'without run or working-directory'
            );
        });

        it('rejects altered Start or Report observer conditions, soft-failure allowances, or timeouts', () => {
            const startCondition = mutateLintSteps((steps) => {
                lintStepNamed(steps, 'Start checkout observation').if = 'always()';
            });
            expect(() => assertLintValidationCheckoutBounds(startCondition)).toThrow('first-attempt condition');

            const reportCondition = mutateLintSteps((steps) => {
                lintStepNamed(steps, 'Report checkout observation').if = 'always()';
            });
            expect(() => assertLintValidationCheckoutBounds(reportCondition)).toThrow('diagnostic condition');

            const reportHardFailure = mutateLintSteps((steps) => {
                delete lintStepNamed(steps, 'Report checkout observation')['continue-on-error'];
            });
            expect(() => assertLintValidationCheckoutBounds(reportHardFailure)).toThrow(
                'soft failure and 1-minute timeout'
            );

            const reportWidenedTimeout = mutateLintSteps((steps) => {
                lintStepNamed(steps, 'Report checkout observation')['timeout-minutes'] = 2;
            });
            expect(() => assertLintValidationCheckoutBounds(reportWidenedTimeout)).toThrow(
                'soft failure and 1-minute timeout'
            );
        });

        it('rejects softening Install dependencies or Lint or adding another soft step', () => {
            for (const name of ['Install dependencies', 'Lint']) {
                const softened = mutateLintSteps((steps) => {
                    lintStepNamed(steps, name)['continue-on-error'] = true;
                });
                expect(() => assertNoContinueOnError(softened, localActions), name).toThrow('continue-on-error');
                expect(() => assertLintValidationCheckoutBounds(softened), name).toThrow('soft-fail only');
            }

            const extraSoft = mutateLintSteps((steps) => {
                steps.push({ name: 'Extra diagnostic', 'continue-on-error': true, run: 'true' });
            });
            expect(() => assertNoContinueOnError(extraSoft, localActions)).toThrow('continue-on-error');
            expect(() => assertLintValidationCheckoutBounds(extraSoft)).toThrow('soft-fail only');
        });

        it('rejects conditional steps after Report so a failed retry skips setup, install, and lint', () => {
            for (const condition of ['always()', 'failure()']) {
                for (const name of ['Set up pnpm', 'Set up Node', 'Install dependencies', 'Lint']) {
                    const conditional = mutateLintSteps((steps) => {
                        lintStepNamed(steps, name).if = condition;
                    });
                    expect(() => assertLintValidationCheckoutBounds(conditional), `${name} ${condition}`).toThrow(name);
                }

                const inserted = mutateLintSteps((steps) => {
                    steps.push({ name: 'Inserted after retry', if: condition, run: 'true' });
                });
                expect(() => assertLintValidationCheckoutBounds(inserted), condition).toThrow('Inserted after retry');
            }
        });

        it('rejects a missing or wrong job timeout or a changed declared step timeout sum', () => {
            const missingJobTimeout = mutateLintJob((job) => {
                delete job['timeout-minutes'];
            });
            expect(() => assertLintValidationCheckoutBounds(missingJobTimeout)).toThrow('integer timeout-minutes');

            for (const timeout of [50, 61]) {
                const altered = mutateLintJob((job) => {
                    job['timeout-minutes'] = timeout;
                });
                expect(() => assertLintValidationCheckoutBounds(altered), String(timeout)).toThrow(
                    'timeout-minutes: 60'
                );
            }

            const changedLintCap = mutateLintSteps((steps) => {
                lintStepNamed(steps, 'Lint')['timeout-minutes'] = 21;
            });
            expect(() => assertLintValidationCheckoutBounds(changedLintCap)).toThrow(
                'validation.yml lint Lint must keep timeout-minutes: 20'
            );

            const widenedLintCap = mutateLintSteps((steps) => {
                lintStepNamed(steps, 'Lint')['timeout-minutes'] = 30;
            });
            expect(() => assertLintValidationCheckoutBounds(widenedLintCap)).toThrow(
                'validation.yml lint Lint must keep timeout-minutes: 20'
            );

            const addedStepTimeout = mutateLintSteps((steps) => {
                steps.push({ name: 'Extra timed step', run: 'true', 'timeout-minutes': 1 });
            });
            expect(() => assertLintValidationCheckoutBounds(addedStepTimeout)).toThrow('exceeds the job timeout');

            const addedOversizedStepTimeout = mutateLintSteps((steps) => {
                steps.push({ name: 'Extra timed step', run: 'true', 'timeout-minutes': 10 });
            });
            expect(() => assertLintValidationCheckoutBounds(addedOversizedStepTimeout)).toThrow(
                'exceeds the job timeout'
            );
        });

        it('rejects a changed timeout cap on each downstream Lint budget step', () => {
            for (const [name, timeout] of new Map<string, number>([
                ['Set up pnpm', 10],
                ['Set up Node', 3],
                ['Install dependencies', 5],
                ['Lint', 20],
            ])) {
                const changed = mutateLintSteps((steps) => {
                    lintStepNamed(steps, name)['timeout-minutes'] = timeout - 1;
                });
                expect(() => assertLintValidationCheckoutBounds(changed), name).toThrow(
                    `validation.yml lint ${name} must keep timeout-minutes: ${String(timeout)}`
                );
            }
        });
    });

    describe('WASM freshness checkout bounds', () => {
        const WASM_FRESHNESS_CHECKOUT_ID = 'wasm-freshness-checkout';
        const WASM_FRESHNESS_CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const WASM_FRESHNESS_RETRY_STEP_NAME = 'Retry stalled checkout';
        const WASM_FRESHNESS_RETRY_CONDITION = `steps.${WASM_FRESHNESS_CHECKOUT_ID}.outcome == 'failure'`;
        const WASM_FRESHNESS_VERIFY_STEP_NAME = 'Verify WASM artifact freshness';
        const WASM_FRESHNESS_UPLOAD_STEP_NAME = 'Upload rebuilt WASM on freshness failure';

        const assertWasmFreshnessCheckoutBounds = (targetWorkflows: WorkflowSnapshot): void => {
            const job = getJob(targetWorkflows, 'validation.yml', 'wasm-freshness');
            const steps = toArray(job.steps, 'wasm freshness steps').map((step) =>
                toObject(step, 'wasm freshness step')
            );
            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            if (checkoutIndex < 0) {
                throw new Error('validation.yml wasm-freshness must define Checkout');
            }
            const checkout = steps[checkoutIndex];
            if (checkout === undefined) {
                throw new Error('validation.yml wasm-freshness must define Checkout');
            }
            if (checkout.uses !== WASM_FRESHNESS_CHECKOUT_USES) {
                throw new Error('WASM freshness Checkout must keep the pinned actions/checkout SHA');
            }
            if (checkout.id !== WASM_FRESHNESS_CHECKOUT_ID) {
                throw new Error(`WASM freshness Checkout must set id: ${WASM_FRESHNESS_CHECKOUT_ID}`);
            }
            if (checkout.if !== undefined) {
                throw new Error('WASM freshness Checkout must be unconditional without an if condition');
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error('WASM freshness Checkout must set continue-on-error: true');
            }
            const timeout = checkout['timeout-minutes'];
            if (timeout !== 4) {
                throw new Error('WASM freshness Checkout must keep timeout-minutes: 4');
            }
            const checkoutWith = toObject(checkout.with, 'WASM freshness Checkout with');
            if (checkoutWith.ref !== '${{ github.event.pull_request.head.sha }}') {
                throw new Error('WASM freshness Checkout must keep ref: ${{ github.event.pull_request.head.sha }}');
            }
            if (checkoutWith['fetch-depth'] !== 0) {
                throw new Error('WASM freshness Checkout must keep fetch-depth: 0');
            }
            if (checkoutWith['persist-credentials'] !== false) {
                throw new Error('WASM freshness Checkout must keep persist-credentials: false');
            }
            if (checkout.env !== undefined) {
                throw new Error('WASM freshness Checkout must keep its pre-existing env (none)');
            }

            const retryIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_RETRY_STEP_NAME);
            if (retryIndex < 0) {
                throw new Error(`validation.yml wasm-freshness must define ${WASM_FRESHNESS_RETRY_STEP_NAME}`);
            }
            const setupPnpmIndex = steps.findIndex((step) => step.name === 'Set up pnpm');
            if (setupPnpmIndex < 0) {
                throw new Error('validation.yml wasm-freshness must define Set up pnpm');
            }
            if (!(checkoutIndex < retryIndex && retryIndex < setupPnpmIndex)) {
                throw new Error(
                    `validation.yml wasm-freshness ${WASM_FRESHNESS_RETRY_STEP_NAME} must follow Checkout and precede Set up pnpm`
                );
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(
                    `validation.yml wasm-freshness ${WASM_FRESHNESS_RETRY_STEP_NAME} must run immediately after Checkout`
                );
            }
            const retry = steps[retryIndex];
            if (retry === undefined) {
                throw new Error(`validation.yml wasm-freshness must define ${WASM_FRESHNESS_RETRY_STEP_NAME}`);
            }
            if (retry.if !== WASM_FRESHNESS_RETRY_CONDITION) {
                throw new Error(
                    `${WASM_FRESHNESS_RETRY_STEP_NAME} must run only when ${WASM_FRESHNESS_RETRY_CONDITION}`
                );
            }
            if (retry['timeout-minutes'] !== 4) {
                throw new Error(`${WASM_FRESHNESS_RETRY_STEP_NAME} must keep timeout-minutes: 4`);
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`${WASM_FRESHNESS_RETRY_STEP_NAME} must not set continue-on-error`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(`${WASM_FRESHNESS_RETRY_STEP_NAME} must use the same pinned action as Checkout`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`${WASM_FRESHNESS_RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`${WASM_FRESHNESS_RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (retry.run !== undefined || retry['working-directory'] !== undefined) {
                throw new Error(
                    `${WASM_FRESHNESS_RETRY_STEP_NAME} must be a checkout uses step without run or working-directory`
                );
            }

            const softStepNames = steps
                .filter((step) => step['continue-on-error'] === true)
                .map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (!isDeepStrictEqual(softStepNames, ['Checkout', 'Set up Node'])) {
                throw new Error('validation.yml wasm-freshness may soft-fail only Checkout and Set up Node');
            }

            const verifyIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_VERIFY_STEP_NAME);
            if (verifyIndex < 0 || verifyIndex <= retryIndex) {
                throw new Error(
                    `validation.yml wasm-freshness ${WASM_FRESHNESS_VERIFY_STEP_NAME} must follow ${WASM_FRESHNESS_RETRY_STEP_NAME}`
                );
            }
            for (const step of steps.slice(retryIndex + 1)) {
                if (step.name === WASM_FRESHNESS_UPLOAD_STEP_NAME) {
                    continue;
                }
                if (step.if !== undefined) {
                    const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                    throw new Error(
                        `validation.yml wasm-freshness ${label} must keep the default success() condition after the retry`
                    );
                }
            }

            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0) {
                throw new Error('validation.yml wasm-freshness job must declare an integer timeout-minutes');
            }
            if (jobTimeout !== 45) {
                throw new Error(
                    'validation.yml wasm-freshness job must keep timeout-minutes: 45 covering both checkout attempts and the 3-minute Node setup'
                );
            }
            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `validation.yml wasm-freshness declared step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }
            if (declaredStepTimeouts !== 11) {
                throw new Error(
                    `validation.yml wasm-freshness declared step timeout-minutes sum ${String(declaredStepTimeouts)} must be 4 + 4 + 3 = 11`
                );
            }
            const nodeSetup = steps.find((step) => step.name === 'Set up Node');
            if (nodeSetup === undefined) {
                throw new Error('validation.yml wasm-freshness must define Set up Node');
            }
            if (nodeSetup['timeout-minutes'] !== 3) {
                throw new Error('validation.yml wasm-freshness Set up Node must keep timeout-minutes: 3');
            }
        };

        const mutateWasmFreshnessSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'wasm-freshness');
            const steps = toArray(job.steps, 'wasm freshness steps').map((step) =>
                toObject(step, 'wasm freshness step')
            );
            mutate(steps);
            job.steps = steps;
            setJob(cloned, 'validation.yml', 'wasm-freshness', job);
            return cloned;
        };

        const wasmFreshnessStepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        const mutateWasmFreshnessCheckout = (mutate: (step: JsonObject) => void): WorkflowSnapshot =>
            mutateWasmFreshnessSteps((steps) => {
                mutate(wasmFreshnessStepNamed(steps, 'Checkout'));
            });

        const mutateWasmFreshnessRetry = (mutate: (retry: JsonObject) => void): WorkflowSnapshot =>
            mutateWasmFreshnessSteps((steps) => {
                mutate(wasmFreshnessStepNamed(steps, WASM_FRESHNESS_RETRY_STEP_NAME));
            });

        const mutateWasmFreshnessJob = (mutate: (job: JsonObject) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', 'wasm-freshness');
            mutate(job);
            setJob(cloned, 'validation.yml', 'wasm-freshness', job);
            return cloned;
        };

        it('bounds WASM freshness Checkout and retries a stalled checkout before setup', () => {
            expect(() => assertWasmFreshnessCheckoutBounds(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects missing or widened timeout-minutes, a changed pinned action, or an added Checkout env', () => {
            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        delete step['timeout-minutes'];
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step['timeout-minutes'] = 5;
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step['timeout-minutes'] = 1.5;
                    })
                )
            ).toThrow('timeout-minutes');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.uses = 'actions/checkout@v7';
                    })
                )
            ).toThrow('pinned actions/checkout SHA');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.uses = 'actions/checkout@0000000000000000000000000000000000000000';
                    })
                )
            ).toThrow('pinned actions/checkout SHA');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.env = { GIT_CONFIG_COUNT: '2' };
                    })
                )
            ).toThrow('env');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.env = {};
                    })
                )
            ).toThrow('env');
        });

        it('rejects a first Checkout with false or missing continue-on-error, wrong or missing id, or an if condition', () => {
            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step['continue-on-error'] = false;
                    })
                )
            ).toThrow('continue-on-error');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        delete step['continue-on-error'];
                    })
                )
            ).toThrow('continue-on-error');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        delete step.id;
                    })
                )
            ).toThrow(`id: ${WASM_FRESHNESS_CHECKOUT_ID}`);

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.id = 'wrong-checkout';
                    })
                )
            ).toThrow(`id: ${WASM_FRESHNESS_CHECKOUT_ID}`);

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        step.if = 'failure()';
                    })
                )
            ).toThrow('unconditional');
        });

        it('rejects a missing retry or a retry that does not immediately follow Checkout before Set up pnpm', () => {
            const missingRetry = mutateWasmFreshnessSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_RETRY_STEP_NAME);
                if (retryIndex < 0) {
                    throw new Error('missing retry step');
                }
                steps.splice(retryIndex, 1);
            });
            expect(() => assertWasmFreshnessCheckoutBounds(missingRetry)).toThrow(WASM_FRESHNESS_RETRY_STEP_NAME);

            const movedRetry = mutateWasmFreshnessSteps((steps) => {
                const retryIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_RETRY_STEP_NAME);
                const retry = steps.splice(retryIndex, 1)[0];
                if (retry === undefined) {
                    throw new Error('missing retry step');
                }
                const setupPnpmIndex = steps.findIndex((step) => step.name === 'Set up pnpm');
                if (setupPnpmIndex < 0) {
                    throw new Error('missing Set up pnpm step');
                }
                steps.splice(setupPnpmIndex + 1, 0, retry);
            });
            expect(() => assertWasmFreshnessCheckoutBounds(movedRetry)).toThrow('precede Set up pnpm');

            const separatedRetry = mutateWasmFreshnessSteps((steps) => {
                const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
                steps.splice(checkoutIndex + 1, 0, { name: 'Interleaved step', run: 'true' });
            });
            expect(() => assertWasmFreshnessCheckoutBounds(separatedRetry)).toThrow('immediately after Checkout');
        });

        it('rejects a retry missing its failure condition or widened to another condition', () => {
            const removedIf = mutateWasmFreshnessRetry((retry) => {
                delete retry.if;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(removedIf)).toThrow(WASM_FRESHNESS_RETRY_CONDITION);

            const unconditional = mutateWasmFreshnessRetry((retry) => {
                retry.if = 'always()';
            });
            expect(() => assertWasmFreshnessCheckoutBounds(unconditional)).toThrow(WASM_FRESHNESS_RETRY_CONDITION);

            const wrongStepCondition = mutateWasmFreshnessRetry((retry) => {
                retry.if = "steps.static-checkout.outcome == 'failure'";
            });
            expect(() => assertWasmFreshnessCheckoutBounds(wrongStepCondition)).toThrow(WASM_FRESHNESS_RETRY_CONDITION);

            const successCondition = mutateWasmFreshnessRetry((retry) => {
                retry.if = "${{ steps.wasm-freshness-checkout.outcome == 'success' }}";
            });
            expect(() => assertWasmFreshnessCheckoutBounds(successCondition)).toThrow(WASM_FRESHNESS_RETRY_CONDITION);
        });

        it('rejects a softened retry or a missing or widened retry timeout', () => {
            const softenedRetry = mutateWasmFreshnessRetry((retry) => {
                retry['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
            expect(() => assertWasmFreshnessCheckoutBounds(softenedRetry)).toThrow('must not set continue-on-error');

            const missingTimeout = mutateWasmFreshnessRetry((retry) => {
                delete retry['timeout-minutes'];
            });
            expect(() => assertWasmFreshnessCheckoutBounds(missingTimeout)).toThrow('timeout-minutes');

            const widenedTimeout = mutateWasmFreshnessRetry((retry) => {
                retry['timeout-minutes'] = 5;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(widenedTimeout)).toThrow('timeout-minutes');

            const fractionalTimeout = mutateWasmFreshnessRetry((retry) => {
                retry['timeout-minutes'] = 1.5;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(fractionalTimeout)).toThrow('timeout-minutes');
        });

        it('rejects a retry that changes action, inputs, or environment or adds run or working-directory', () => {
            const changedUses = mutateWasmFreshnessRetry((retry) => {
                retry.uses = 'actions/checkout@v4';
            });
            expect(() => assertWasmFreshnessCheckoutBounds(changedUses)).toThrow('same pinned action');

            const changedEnv = mutateWasmFreshnessRetry((retry) => {
                retry.env = { GIT_CONFIG_COUNT: '2' };
            });
            expect(() => assertWasmFreshnessCheckoutBounds(changedEnv)).toThrow('deep-equal Checkout env');

            const changedFetchDepth = mutateWasmFreshnessRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), 'fetch-depth': 1 };
            });
            expect(() => assertWasmFreshnessCheckoutBounds(changedFetchDepth)).toThrow('deep-equal Checkout with');

            const changedRef = mutateWasmFreshnessRetry((retry) => {
                retry.with = { ...toObject(retry.with, 'retry with'), ref: 'refs/heads/main' };
            });
            expect(() => assertWasmFreshnessCheckoutBounds(changedRef)).toThrow('deep-equal Checkout with');

            const addedRun = mutateWasmFreshnessRetry((retry) => {
                retry.run = 'true';
            });
            expect(() => assertWasmFreshnessCheckoutBounds(addedRun)).toThrow('without run or working-directory');

            const addedWorkingDirectory = mutateWasmFreshnessRetry((retry) => {
                retry['working-directory'] = '.';
            });
            expect(() => assertWasmFreshnessCheckoutBounds(addedWorkingDirectory)).toThrow(
                'without run or working-directory'
            );
        });

        it('rejects a second soft WASM freshness step through assertNoContinueOnError and the retry contract', () => {
            const secondSoftStep = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Install dependencies')['continue-on-error'] = true;
            });
            expect(() => assertNoContinueOnError(secondSoftStep, localActions)).toThrow('continue-on-error');
            expect(() => assertWasmFreshnessCheckoutBounds(secondSoftStep)).toThrow('soft-fail only');
        });

        it('rejects a missing or changed job timeout and a declared step budget other than 4 + 4 + 3 = 11', () => {
            const missingJobTimeout = mutateWasmFreshnessJob((job) => {
                delete job['timeout-minutes'];
            });
            expect(() => assertWasmFreshnessCheckoutBounds(missingJobTimeout)).toThrow('integer timeout-minutes');

            for (const jobTimeout of [25, 44, 46, 1.5]) {
                const alteredJobTimeout = mutateWasmFreshnessJob((job) => {
                    job['timeout-minutes'] = jobTimeout;
                });
                expect(() => assertWasmFreshnessCheckoutBounds(alteredJobTimeout), String(jobTimeout)).toThrow(
                    'timeout-minutes'
                );
            }

            const shortenedNodeTimeout = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Set up Node')['timeout-minutes'] = 2;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(shortenedNodeTimeout)).toThrow('must be 4 + 4 + 3 = 11');

            const addedStepTimeout = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Install dependencies')['timeout-minutes'] = 1;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(addedStepTimeout)).toThrow('must be 4 + 4 + 3 = 11');

            const oversizedStepTimeout = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Set up Node')['timeout-minutes'] = 40;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(oversizedStepTimeout)).toThrow('exceeds the job timeout');
        });

        it('rejects a Verify WASM artifact freshness step that does not keep the default success() condition', () => {
            for (const condition of ['always()', 'failure()']) {
                const conditionedVerify = mutateWasmFreshnessSteps((steps) => {
                    wasmFreshnessStepNamed(steps, WASM_FRESHNESS_VERIFY_STEP_NAME).if = condition;
                });
                expect(() => assertWasmFreshnessCheckoutBounds(conditionedVerify), condition).toThrow(
                    `validation.yml wasm-freshness ${WASM_FRESHNESS_VERIFY_STEP_NAME} must keep the default success() condition after the retry`
                );
            }
        });

        it('rejects an inserted conditional step after the retry', () => {
            for (const condition of ['always()', 'failure()']) {
                const insertedStep = mutateWasmFreshnessSteps((steps) => {
                    const retryIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_RETRY_STEP_NAME);
                    steps.splice(retryIndex + 1, 0, {
                        name: 'Inserted conditional step',
                        if: condition,
                        run: 'true',
                    });
                });
                expect(() => assertWasmFreshnessCheckoutBounds(insertedStep), condition).toThrow(
                    'validation.yml wasm-freshness Inserted conditional step must keep the default success() condition after the retry'
                );
            }
        });

        it('rejects a Verify WASM artifact freshness step that does not follow the retry', () => {
            const movedVerify = mutateWasmFreshnessSteps((steps) => {
                const verifyIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_VERIFY_STEP_NAME);
                const verify = steps.splice(verifyIndex, 1)[0];
                if (verify === undefined) {
                    throw new Error('missing Verify step');
                }
                steps.splice(0, 0, verify);
            });
            expect(() => assertWasmFreshnessCheckoutBounds(movedVerify)).toThrow(
                `validation.yml wasm-freshness ${WASM_FRESHNESS_VERIFY_STEP_NAME} must follow ${WASM_FRESHNESS_RETRY_STEP_NAME}`
            );

            const missingVerify = mutateWasmFreshnessSteps((steps) => {
                const verifyIndex = steps.findIndex((step) => step.name === WASM_FRESHNESS_VERIFY_STEP_NAME);
                if (verifyIndex < 0) {
                    throw new Error('missing Verify step');
                }
                steps.splice(verifyIndex, 1);
            });
            expect(() => assertWasmFreshnessCheckoutBounds(missingVerify)).toThrow(
                `validation.yml wasm-freshness ${WASM_FRESHNESS_VERIFY_STEP_NAME} must follow ${WASM_FRESHNESS_RETRY_STEP_NAME}`
            );
        });

        it('rejects a shortened first Checkout cap that lowers the declared total', () => {
            const shortenedCheckout = mutateWasmFreshnessCheckout((step) => {
                step['timeout-minutes'] = 3;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(shortenedCheckout)).toThrow(
                'WASM freshness Checkout must keep timeout-minutes: 4'
            );
        });

        it('pins the Set up Node timeout and rejects a shortened or reallocated 4 + 4 + 3 = 11 budget', () => {
            const shortenedNodeTimeout = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Set up Node')['timeout-minutes'] = 2;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(shortenedNodeTimeout)).toThrow('must be 4 + 4 + 3 = 11');

            const reallocatedBudget = mutateWasmFreshnessSteps((steps) => {
                wasmFreshnessStepNamed(steps, 'Set up Node')['timeout-minutes'] = 2;
                wasmFreshnessStepNamed(steps, 'Install dependencies')['timeout-minutes'] = 1;
            });
            expect(() => assertWasmFreshnessCheckoutBounds(reallocatedBudget)).toThrow(
                'Set up Node must keep timeout-minutes: 3'
            );
        });

        it('rejects altered first Checkout provenance inputs', () => {
            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        const checkoutWith = toObject(step.with, 'with');
                        checkoutWith['fetch-depth'] = 1;
                        step.with = checkoutWith;
                    })
                )
            ).toThrow('fetch-depth');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        const checkoutWith = toObject(step.with, 'with');
                        checkoutWith.ref = 'refs/heads/main';
                        step.with = checkoutWith;
                    })
                )
            ).toThrow('ref');

            expect(() =>
                assertWasmFreshnessCheckoutBounds(
                    mutateWasmFreshnessCheckout((step) => {
                        const checkoutWith = toObject(step.with, 'with');
                        checkoutWith['persist-credentials'] = true;
                        step.with = checkoutWith;
                    })
                )
            ).toThrow('persist-credentials');
        });
    });

    describe('PR size baseline shrink gate', () => {
        const SIZE_BASELINE_STEP_NAME = 'Size baseline only shrinks';

        const assertPrSizeBaselineShrinkStep = (targetWorkflows: WorkflowSnapshot): string => {
            const staticJob = getJob(targetWorkflows, 'validation.yml', 'static');
            const steps = toArray(staticJob.steps, 'validation.yml static steps').map((step) =>
                toObject(step, 'validation.yml static step')
            );
            const matching = steps.filter((step) => step.name === SIZE_BASELINE_STEP_NAME);
            const [step] = matching;
            if (matching.length !== 1 || step === undefined) {
                throw new Error(`validation.yml static must define exactly one ${SIZE_BASELINE_STEP_NAME} step`);
            }

            const installIndex = steps.findIndex((candidate) => candidate.name === 'Install dependencies');
            const stepIndex = steps.findIndex((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
            const survivingIndex = steps.findIndex((candidate) => candidate.name === 'List surviving processes');
            if (installIndex < 0 || survivingIndex < 0 || !(installIndex < stepIndex && stepIndex < survivingIndex)) {
                throw new Error(
                    `validation.yml static ${SIZE_BASELINE_STEP_NAME} must run after Install dependencies and before List surviving processes`
                );
            }

            if (step.if !== undefined) {
                throw new Error(`validation.yml static ${SIZE_BASELINE_STEP_NAME} must be unconditional`);
            }
            if (step['continue-on-error'] !== undefined) {
                throw new Error(`validation.yml static ${SIZE_BASELINE_STEP_NAME} must be blocking`);
            }

            const env = toObject(step.env, `${SIZE_BASELINE_STEP_NAME} env`);
            if (env.BASE_SHA !== '${{ github.event.pull_request.base.sha }}') {
                throw new Error(
                    `validation.yml static ${SIZE_BASELINE_STEP_NAME} must bind BASE_SHA to \${{ github.event.pull_request.base.sha }}`
                );
            }
            if (env.HEAD_SHA !== '${{ github.event.pull_request.head.sha }}') {
                throw new Error(
                    `validation.yml static ${SIZE_BASELINE_STEP_NAME} must bind HEAD_SHA to \${{ github.event.pull_request.head.sha }}`
                );
            }

            if (
                typeof step.run !== 'string' ||
                !step.run.includes('SOURDAW_SIZE_BASELINE_BASE') ||
                !step.run.includes('node scripts/checkSizeBaselineShrinks.ts')
            ) {
                throw new Error(
                    `validation.yml static ${SIZE_BASELINE_STEP_NAME} must invoke node scripts/checkSizeBaselineShrinks.ts with SOURDAW_SIZE_BASELINE_BASE`
                );
            }
            return step.run;
        };

        const mutateStaticSteps = (mutate: (steps: JsonObject[]) => void): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const staticJob = getJob(cloned, 'validation.yml', 'static');
            const steps = toArray(staticJob.steps, 'static steps').map((step) => toObject(step, 'static step'));
            mutate(steps);
            staticJob.steps = steps;
            setJob(cloned, 'validation.yml', 'static', staticJob);
            return cloned;
        };

        it(
            'pins the unconditional blocking step on validation.yml static and fails closed through validation-gate and Gate',
            () => {
                expect(() => assertPrSizeBaselineShrinkStep(workflows)).not.toThrow();

                const removedStep = mutateStaticSteps((steps) => {
                    const index = steps.findIndex((step) => step.name === SIZE_BASELINE_STEP_NAME);
                    if (index < 0) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    steps.splice(index, 1);
                });
                expect(() => assertPrSizeBaselineShrinkStep(removedStep)).toThrow(SIZE_BASELINE_STEP_NAME);

                const softenedStep = mutateStaticSteps((steps) => {
                    const step = steps.find((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
                    if (step === undefined) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    step['continue-on-error'] = true;
                });
                expect(() => assertPrSizeBaselineShrinkStep(softenedStep)).toThrow('blocking');

                const conditionalStep = mutateStaticSteps((steps) => {
                    const step = steps.find((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
                    if (step === undefined) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    step.if = "needs.decide.outputs.code == 'true'";
                });
                expect(() => assertPrSizeBaselineShrinkStep(conditionalStep)).toThrow('unconditional');

                const droppedBaseSha = mutateStaticSteps((steps) => {
                    const step = steps.find((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
                    if (step === undefined) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    const env = toObject(step.env, 'env');
                    delete env.BASE_SHA;
                    step.env = env;
                });
                expect(() => assertPrSizeBaselineShrinkStep(droppedBaseSha)).toThrow('BASE_SHA');

                const droppedHeadSha = mutateStaticSteps((steps) => {
                    const step = steps.find((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
                    if (step === undefined) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    const env = toObject(step.env, 'env');
                    delete env.HEAD_SHA;
                    step.env = env;
                });
                expect(() => assertPrSizeBaselineShrinkStep(droppedHeadSha)).toThrow('HEAD_SHA');

                const removedCommand = mutateStaticSteps((steps) => {
                    const step = steps.find((candidate) => candidate.name === SIZE_BASELINE_STEP_NAME);
                    if (step === undefined) {
                        throw new Error(`missing ${SIZE_BASELINE_STEP_NAME}`);
                    }
                    step.run = 'SOURDAW_SIZE_BASELINE_BASE="$base" true';
                });
                expect(() => assertPrSizeBaselineShrinkStep(removedCommand)).toThrow(
                    'node scripts/checkSizeBaselineShrinks.ts'
                );

                const validationGateRun = assertValidationGateSummary(workflows['validation.yml']);
                const validationGateFailure = spawnSync('bash', ['-c', validationGateRun], {
                    env: {
                        ...runnerEnvironment,
                        PULL_REQUEST: 'true',
                        RESULTS: makeValidationResults({ static: { result: 'failure' } }),
                    },
                    encoding: 'utf8',
                    timeout: SPAWN_CEILING_MS,
                });
                expect(validationGateFailure.error).toBeUndefined();
                expect(validationGateFailure.status).not.toBe(0);

                const gateRun = assertHealthGatesWiring(workflows['health-gates.yml']);
                const healthGateFailure = spawnSync('bash', ['-c', gateRun], {
                    env: {
                        ...runnerEnvironment,
                        DRAFT: 'false',
                        RESULTS: JSON.stringify({
                            preflight: { result: 'success' },
                            scope: { result: 'success' },
                            validation: { result: 'failure' },
                        }),
                    },
                    encoding: 'utf8',
                    timeout: SPAWN_CEILING_MS,
                });
                expect(healthGateFailure.error).toBeUndefined();
                expect(healthGateFailure.status).not.toBe(0);
            },
            2 * SPAWN_CEILING_MS + 5_000
        );

        it(
            'resolves SOURDAW_SIZE_BASELINE_BASE for merge-commit and direct-head checkouts and propagates check failures',
            () => {
                const stepRun = assertPrSizeBaselineShrinkStep(workflows);
                const tempRepo = mkdtempSync(join(tmpdir(), 'sourdaw-size-baseline-gate-'));

                const cleanGitEnv: NodeJS.ProcessEnv = {
                    ...Object.fromEntries(
                        Object.entries(runnerEnvironment).filter(
                            ([key]) => !key.startsWith('GIT_') && key !== 'SOURDAW_SIZE_BASELINE_BASE'
                        )
                    ),
                    GIT_CONFIG_GLOBAL: '/dev/null',
                    GIT_CONFIG_SYSTEM: '/dev/null',
                    GIT_CONFIG_NOSYSTEM: '1',
                    GIT_AUTHOR_NAME: 'Test Author',
                    GIT_AUTHOR_EMAIL: 'test@example.com',
                    GIT_COMMITTER_NAME: 'Test Committer',
                    GIT_COMMITTER_EMAIL: 'test@example.com',
                };

                const runGit = (args: readonly string[]): string => {
                    const result = spawnSync('git', [...args], {
                        cwd: tempRepo,
                        env: cleanGitEnv,
                        encoding: 'utf8',
                        timeout: SPAWN_CEILING_MS,
                    });
                    if (result.error !== undefined) {
                        throw result.error;
                    }
                    if (result.status !== 0) {
                        throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
                    }
                    return result.stdout.trim();
                };

                try {
                    runGit(['init']);
                    runGit(['symbolic-ref', 'HEAD', 'refs/heads/main']);

                    mkdirSync(join(tempRepo, 'scripts'), { recursive: true });
                    writeFileSync(
                        join(tempRepo, 'scripts', 'checkSizeBaselineShrinks.ts'),
                        [
                            "process.stdout.write(`${process.env.SOURDAW_SIZE_BASELINE_BASE ?? ''}\\n`);",
                            "if (process.env.STUB_CHECK_FAIL === '1') {",
                            '    process.exit(1);',
                            '}',
                            '',
                        ].join('\n'),
                        'utf8'
                    );
                    runGit(['add', 'scripts/checkSizeBaselineShrinks.ts']);
                    runGit(['commit', '-m', 'base commit']);
                    const baseSha = runGit(['rev-parse', 'HEAD']);

                    runGit(['checkout', '-b', 'pr-head']);
                    writeFileSync(join(tempRepo, 'feature.txt'), 'pr change\n', 'utf8');
                    runGit(['add', 'feature.txt']);
                    runGit(['commit', '-m', 'pr commit']);
                    writeFileSync(join(tempRepo, 'feature2.txt'), 'pr change 2\n', 'utf8');
                    runGit(['add', 'feature2.txt']);
                    runGit(['commit', '-m', 'second pr commit']);
                    const headSha = runGit(['rev-parse', 'HEAD']);

                    runGit(['checkout', 'main']);
                    writeFileSync(join(tempRepo, 'main.txt'), 'main advance\n', 'utf8');
                    runGit(['add', 'main.txt']);
                    runGit(['commit', '-m', 'main advance']);
                    const mainAdvanceSha = runGit(['rev-parse', 'HEAD']);

                    runGit(['checkout', '--detach', 'main']);
                    runGit(['merge', '--no-ff', 'pr-head', '-m', 'merge pr']);
                    const mergeSha = runGit(['rev-parse', 'HEAD']);
                    expect(mergeSha).not.toBe(headSha);

                    const mergeCheckoutResult = spawnSync('bash', ['-c', stepRun], {
                        cwd: tempRepo,
                        env: {
                            ...cleanGitEnv,
                            BASE_SHA: mainAdvanceSha,
                            HEAD_SHA: headSha,
                        },
                        encoding: 'utf8',
                        timeout: SPAWN_CEILING_MS,
                    });
                    expect(mergeCheckoutResult.error).toBeUndefined();
                    expect(mergeCheckoutResult.status, mergeCheckoutResult.stderr).toBe(0);
                    expect(mergeCheckoutResult.stdout.trim()).toBe(mainAdvanceSha);

                    runGit(['checkout', '--detach', 'pr-head']);
                    const headCheckoutResult = spawnSync('bash', ['-c', stepRun], {
                        cwd: tempRepo,
                        env: {
                            ...cleanGitEnv,
                            BASE_SHA: mainAdvanceSha,
                            HEAD_SHA: headSha,
                        },
                        encoding: 'utf8',
                        timeout: SPAWN_CEILING_MS,
                    });
                    expect(headCheckoutResult.error).toBeUndefined();
                    expect(headCheckoutResult.status, headCheckoutResult.stderr).toBe(0);
                    expect(headCheckoutResult.stdout.trim()).toBe(baseSha);

                    const failureResult = spawnSync('bash', ['-c', stepRun], {
                        cwd: tempRepo,
                        env: {
                            ...cleanGitEnv,
                            BASE_SHA: mainAdvanceSha,
                            HEAD_SHA: headSha,
                            STUB_CHECK_FAIL: '1',
                        },
                        encoding: 'utf8',
                        timeout: SPAWN_CEILING_MS,
                    });
                    expect(failureResult.error).toBeUndefined();
                    expect(failureResult.status).toBe(1);
                } finally {
                    rmSync(tempRepo, { recursive: true, force: true });
                }
            },
            22 * SPAWN_CEILING_MS + 5_000
        );
    });

    describe('Remaining validation checkout bounds and retries', () => {
        const VALIDATION_CHECKOUT_USES = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
        const RETRY_STEP_NAME = 'Retry stalled checkout';

        type RemainingCheckoutSpec = {
            jobId: 'boundaries' | 'affected-unit-plan' | 'affected-unit' | 'rust' | 'native-linux';
            jobTimeout: number;
            checkoutId: string;
            stepTimeout: number;
            expectedWith: Readonly<Record<string, unknown>> | undefined;
            nextStepName: string;
            nonSoftStepName: string;
            softStepNames: readonly string[];
            allowedDownstreamIf: Readonly<Record<string, string>>;
        };

        const AFFECTED_UNIT_FAST_CONDITION =
            '${{ !contains(fromJSON(needs.affected-unit-plan.outputs.isolatedShards), matrix.shard) }}';
        const AFFECTED_UNIT_ISOLATED_CONDITION =
            '${{ contains(fromJSON(needs.affected-unit-plan.outputs.isolatedShards), matrix.shard) }}';

        const REMAINING_CHECKOUT_SPECS: readonly RemainingCheckoutSpec[] = [
            {
                jobId: 'boundaries',
                jobTimeout: 20,
                checkoutId: 'boundaries-checkout',
                stepTimeout: 4,
                expectedWith: { 'persist-credentials': false },
                nextStepName: 'Set up pnpm',
                nonSoftStepName: 'Set up pnpm',
                softStepNames: ['Checkout', 'Set up Node'],
                allowedDownstreamIf: {},
            },
            {
                jobId: 'affected-unit-plan',
                jobTimeout: 20,
                checkoutId: 'affected-unit-plan-checkout',
                stepTimeout: 4,
                expectedWith: { 'persist-credentials': false },
                nextStepName: 'Set up pnpm',
                nonSoftStepName: 'Set up pnpm',
                softStepNames: ['Checkout', 'Set up Node'],
                allowedDownstreamIf: {
                    'Upload affected unit plan manifest': '${{ always() }}',
                },
            },
            {
                jobId: 'affected-unit',
                jobTimeout: 40,
                checkoutId: 'affected-unit-checkout',
                stepTimeout: 4,
                expectedWith: { 'fetch-depth': 0, 'persist-credentials': false },
                nextStepName: 'Set up pnpm',
                nonSoftStepName: 'Set up pnpm',
                softStepNames: ['Checkout', 'Set up Node'],
                allowedDownstreamIf: {
                    'Set up pnpm': AFFECTED_UNIT_FAST_CONDITION,
                    'Set up Node': AFFECTED_UNIT_FAST_CONDITION,
                    'Install dependencies': AFFECTED_UNIT_FAST_CONDITION,
                    'Prepare unit tool directory': AFFECTED_UNIT_ISOLATED_CONDITION,
                    'Set up isolated pnpm': AFFECTED_UNIT_ISOLATED_CONDITION,
                    'Set up isolated Node': AFFECTED_UNIT_ISOLATED_CONDITION,
                    'Prepare isolated unit account': AFFECTED_UNIT_ISOLATED_CONDITION,
                    'Install isolated dependencies': AFFECTED_UNIT_ISOLATED_CONDITION,
                },
            },
            {
                jobId: 'rust',
                jobTimeout: 60,
                checkoutId: 'rust-checkout',
                stepTimeout: 4,
                expectedWith: undefined,
                nextStepName: 'Set up pnpm',
                nonSoftStepName: 'Set up pnpm',
                softStepNames: ['Checkout', 'Set up Node'],
                allowedDownstreamIf: {},
            },
            {
                jobId: 'native-linux',
                jobTimeout: 60,
                checkoutId: 'native-linux-checkout',
                stepTimeout: 4,
                expectedWith: { 'persist-credentials': false },
                nextStepName: 'Install ALSA development headers',
                nonSoftStepName: 'Install ALSA development headers',
                softStepNames: ['Checkout'],
                allowedDownstreamIf: {},
            },
        ];

        const assertRemainingCheckoutBounds = (
            targetWorkflows: WorkflowSnapshot,
            spec: RemainingCheckoutSpec
        ): void => {
            const job = getJob(targetWorkflows, 'validation.yml', spec.jobId);
            const jobTimeout = job['timeout-minutes'];
            if (typeof jobTimeout !== 'number' || !Number.isInteger(jobTimeout) || jobTimeout <= 0) {
                throw new Error(`validation.yml ${spec.jobId} job must declare an integer timeout-minutes`);
            }
            if (jobTimeout !== spec.jobTimeout) {
                throw new Error(
                    `validation.yml ${spec.jobId} job must keep timeout-minutes: ${String(spec.jobTimeout)}`
                );
            }

            const steps = toArray(job.steps, `${spec.jobId} steps`).map((step) => toObject(step, `${spec.jobId} step`));
            const declaredStepTimeouts = steps.reduce(
                (total, step) => total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                0
            );
            if (declaredStepTimeouts > jobTimeout) {
                throw new Error(
                    `validation.yml ${spec.jobId} declared step timeout-minutes sum ${String(declaredStepTimeouts)} exceeds the job timeout ${String(jobTimeout)}`
                );
            }

            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
            const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
            const nextStepIndex = steps.findIndex((step) => step.name === spec.nextStepName);
            if (checkoutIndex < 0) {
                throw new Error(`validation.yml ${spec.jobId} must define Checkout`);
            }
            if (retryIndex < 0) {
                throw new Error(`validation.yml ${spec.jobId} must define ${RETRY_STEP_NAME}`);
            }
            if (nextStepIndex < 0) {
                throw new Error(`validation.yml ${spec.jobId} must define ${spec.nextStepName}`);
            }
            if (retryIndex !== checkoutIndex + 1) {
                throw new Error(`validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must run immediately after Checkout`);
            }
            if (nextStepIndex !== retryIndex + 1) {
                throw new Error(
                    `validation.yml ${spec.jobId} ${spec.nextStepName} must run immediately after ${RETRY_STEP_NAME}`
                );
            }

            const checkout = steps[checkoutIndex];
            if (checkout === undefined) {
                throw new Error(`validation.yml ${spec.jobId} must define Checkout`);
            }
            if (checkout.uses !== VALIDATION_CHECKOUT_USES) {
                throw new Error(`validation.yml ${spec.jobId} Checkout must keep the pinned actions/checkout SHA`);
            }
            if (checkout.id !== spec.checkoutId) {
                throw new Error(`validation.yml ${spec.jobId} Checkout must set id: ${spec.checkoutId}`);
            }
            if (checkout.if !== undefined) {
                throw new Error(`validation.yml ${spec.jobId} Checkout must be unconditional without an if condition`);
            }
            if (checkout['continue-on-error'] !== true) {
                throw new Error(`validation.yml ${spec.jobId} Checkout must set continue-on-error: true`);
            }
            if (checkout['timeout-minutes'] !== spec.stepTimeout) {
                throw new Error(
                    `validation.yml ${spec.jobId} Checkout must keep timeout-minutes: ${String(spec.stepTimeout)}`
                );
            }
            assertLowSpeedGitEnv(checkout.env, `validation.yml ${spec.jobId} Checkout`);
            if (!isDeepStrictEqual(checkout.with, spec.expectedWith)) {
                throw new Error(`validation.yml ${spec.jobId} Checkout must keep its expected with inputs`);
            }

            const expectedRetryCondition = `steps.${spec.checkoutId}.outcome == 'failure'`;
            const retry = steps[retryIndex];
            if (retry === undefined) {
                throw new Error(`validation.yml ${spec.jobId} must define ${RETRY_STEP_NAME}`);
            }
            if (retry.if !== expectedRetryCondition) {
                throw new Error(
                    `validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must run only when ${expectedRetryCondition}`
                );
            }
            if (retry['timeout-minutes'] !== spec.stepTimeout) {
                throw new Error(
                    `validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must keep timeout-minutes: ${String(spec.stepTimeout)}`
                );
            }
            if (retry['continue-on-error'] !== undefined) {
                throw new Error(`validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must not set continue-on-error`);
            }
            if (retry.uses !== checkout.uses) {
                throw new Error(
                    `validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must use the same pinned action as Checkout`
                );
            }
            if (!isDeepStrictEqual(retry.env, checkout.env)) {
                throw new Error(`validation.yml ${spec.jobId} ${RETRY_STEP_NAME} env must deep-equal Checkout env`);
            }
            if (!isDeepStrictEqual(retry.with, checkout.with)) {
                throw new Error(`validation.yml ${spec.jobId} ${RETRY_STEP_NAME} with must deep-equal Checkout with`);
            }
            if (retry.run !== undefined || retry['working-directory'] !== undefined) {
                throw new Error(
                    `validation.yml ${spec.jobId} ${RETRY_STEP_NAME} must be a checkout uses step without run or working-directory`
                );
            }

            const softStepNames = steps
                .filter((step) => step['continue-on-error'] === true)
                .map((step) => (typeof step.name === 'string' ? step.name : ''));
            softStepNames.sort();
            if (!isDeepStrictEqual(softStepNames, [...spec.softStepNames].sort())) {
                throw new Error(`validation.yml ${spec.jobId} may soft-fail only ${spec.softStepNames.join(', ')}`);
            }

            for (const step of steps.slice(retryIndex + 1)) {
                const label = typeof step.name === 'string' ? step.name : 'unnamed step';
                const expectedIf = Object.hasOwn(spec.allowedDownstreamIf, label)
                    ? spec.allowedDownstreamIf[label]
                    : undefined;
                if (step.if !== expectedIf) {
                    throw new Error(
                        `validation.yml ${spec.jobId} ${label} must keep its fail-closed downstream condition after the retry`
                    );
                }
            }
        };

        const assertAllValidationCheckoutsRetried = (targetWorkflows: WorkflowSnapshot): void => {
            const validation = toObject(targetWorkflows['validation.yml'], 'validation.yml');
            const jobs = toObject(validation.jobs, 'validation.yml jobs');
            for (const [jobId, rawJob] of Object.entries(jobs)) {
                const job = toObject(rawJob, `validation.yml job ${jobId}`);
                let steps: JsonObject[] = [];
                if (Array.isArray(job.steps)) {
                    steps = job.steps.map((step) => toObject(step, `validation.yml ${jobId} step`));
                }
                const checkoutIndices: number[] = [];
                let index = 0;
                while (index < steps.length) {
                    const step = steps[index];
                    if (
                        step === undefined ||
                        typeof step.uses !== 'string' ||
                        !step.uses.startsWith('actions/checkout@')
                    ) {
                        index += 1;
                        continue;
                    }
                    checkoutIndices.push(index);
                    const stepLabel = typeof step.name === 'string' ? step.name : `step ${String(index)}`;
                    if (!/^actions\/checkout@[0-9a-f]{40}$/.test(step.uses)) {
                        throw new Error(`validation.yml ${jobId} ${stepLabel} must pin actions/checkout SHA`);
                    }
                    if (typeof step.id !== 'string' || step.id === '') {
                        throw new Error(`validation.yml ${jobId} ${stepLabel} must declare a step id`);
                    }
                    if (step.if !== undefined) {
                        throw new Error(`validation.yml ${jobId} ${stepLabel} must be unconditional`);
                    }
                    if (step['continue-on-error'] !== true) {
                        throw new Error(`validation.yml ${jobId} ${stepLabel} must set continue-on-error: true`);
                    }
                    const timeout = step['timeout-minutes'];
                    if (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout <= 0 || timeout > 10) {
                        throw new Error(`validation.yml ${jobId} ${stepLabel} must declare a bounded timeout-minutes`);
                    }
                    const retry = steps[index + 1];
                    if (
                        retry === undefined ||
                        typeof retry.uses !== 'string' ||
                        !retry.uses.startsWith('actions/checkout@')
                    ) {
                        throw new Error(
                            `validation.yml ${jobId} ${stepLabel} must be followed immediately by a checkout retry step`
                        );
                    }
                    const expectedIf = `steps.${step.id}.outcome == 'failure'`;
                    if (retry.if !== expectedIf) {
                        throw new Error(`validation.yml ${jobId} retry for ${stepLabel} must check ${expectedIf}`);
                    }
                    if (retry['continue-on-error'] !== undefined) {
                        throw new Error(`validation.yml ${jobId} retry for ${stepLabel} must be blocking`);
                    }
                    if (retry['timeout-minutes'] !== timeout) {
                        throw new Error(
                            `validation.yml ${jobId} retry for ${stepLabel} must match timeout-minutes: ${String(timeout)}`
                        );
                    }
                    if (
                        retry.uses !== step.uses ||
                        !isDeepStrictEqual(retry.with, step.with) ||
                        !isDeepStrictEqual(retry.env, step.env) ||
                        retry.run !== undefined ||
                        retry['working-directory'] !== undefined
                    ) {
                        throw new Error(
                            `validation.yml ${jobId} retry for ${stepLabel} must mirror action, env, and with`
                        );
                    }
                    index += 2;
                }
                if (checkoutIndices.length > 0) {
                    const jobTimeout = job['timeout-minutes'];
                    const declaredStepTimeouts = steps.reduce(
                        (total, step) =>
                            total + (typeof step['timeout-minutes'] === 'number' ? step['timeout-minutes'] : 0),
                        0
                    );
                    if (
                        typeof jobTimeout !== 'number' ||
                        !Number.isInteger(jobTimeout) ||
                        declaredStepTimeouts > jobTimeout
                    ) {
                        throw new Error(`validation.yml ${jobId} step timeouts must fit within job timeout-minutes`);
                    }
                }
            }
        };

        const mutateJob = (
            jobId: RemainingCheckoutSpec['jobId'],
            mutate: (job: JsonObject) => void
        ): WorkflowSnapshot => {
            const cloned = cloneWorkflows(workflows);
            const job = getJob(cloned, 'validation.yml', jobId);
            mutate(job);
            setJob(cloned, 'validation.yml', jobId, job);
            return cloned;
        };

        const mutateJobSteps = (
            jobId: RemainingCheckoutSpec['jobId'],
            mutate: (steps: JsonObject[]) => void
        ): WorkflowSnapshot =>
            mutateJob(jobId, (job) => {
                const steps = toArray(job.steps, `${jobId} steps`).map((step) => toObject(step, `${jobId} step`));
                mutate(steps);
                job.steps = steps;
            });

        const stepNamed = (steps: JsonObject[], name: string): JsonObject => {
            const step = steps.find((candidate) => candidate.name === name);
            if (step === undefined) {
                throw new Error(`missing ${name} step`);
            }
            return step;
        };

        it('bounds and retries every remaining validation.yml checkout and all workflow checkouts', () => {
            for (const spec of REMAINING_CHECKOUT_SPECS) {
                expect(() => assertRemainingCheckoutBounds(workflows, spec)).not.toThrow();
            }
            expect(() => assertAllValidationCheckoutsRetried(workflows)).not.toThrow();
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it.each(REMAINING_CHECKOUT_SPECS)(
            '$jobId rejects missing, widened, unpinned, softened, or misordered checkout retries and altered inputs/env',
            (spec) => {
                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJob(spec.jobId, (job) => {
                            job['timeout-minutes'] = spec.jobTimeout + 1;
                        }),
                        spec
                    )
                ).toThrow(`timeout-minutes: ${String(spec.jobTimeout)}`);

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            stepNamed(steps, spec.nextStepName)['timeout-minutes'] = spec.jobTimeout;
                        }),
                        spec
                    )
                ).toThrow('exceeds the job timeout');

                for (const targetStepName of ['Checkout', RETRY_STEP_NAME]) {
                    expect(() =>
                        assertRemainingCheckoutBounds(
                            mutateJobSteps(spec.jobId, (steps) => {
                                delete stepNamed(steps, targetStepName)['timeout-minutes'];
                            }),
                            spec
                        )
                    ).toThrow(`timeout-minutes: ${String(spec.stepTimeout)}`);

                    expect(() =>
                        assertRemainingCheckoutBounds(
                            mutateJobSteps(spec.jobId, (steps) => {
                                stepNamed(steps, targetStepName)['timeout-minutes'] = spec.stepTimeout + 1;
                            }),
                            spec
                        )
                    ).toThrow(`timeout-minutes: ${String(spec.stepTimeout)}`);

                    expect(() =>
                        assertRemainingCheckoutBounds(
                            mutateJobSteps(spec.jobId, (steps) => {
                                stepNamed(steps, targetStepName).uses = 'actions/checkout@v7';
                            }),
                            spec
                        )
                    ).toThrow('pinned');

                    expect(() =>
                        assertRemainingCheckoutBounds(
                            mutateJobSteps(spec.jobId, (steps) => {
                                const step = stepNamed(steps, targetStepName);
                                const env = toObject(step.env, 'env');
                                env.GIT_CONFIG_VALUE_0 = '0';
                                step.env = env;
                            }),
                            spec
                        )
                    ).toThrow(targetStepName === 'Checkout' ? 'low-speed' : 'deep-equal Checkout env');
                }

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            delete stepNamed(steps, 'Checkout').id;
                        }),
                        spec
                    )
                ).toThrow(`id: ${spec.checkoutId}`);

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            delete stepNamed(steps, 'Checkout')['continue-on-error'];
                        }),
                        spec
                    )
                ).toThrow('continue-on-error');

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            stepNamed(steps, 'Checkout').if = 'failure()';
                        }),
                        spec
                    )
                ).toThrow('unconditional');

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            const checkout = stepNamed(steps, 'Checkout');
                            if (spec.expectedWith === undefined) {
                                checkout.with = { 'persist-credentials': false };
                            } else {
                                checkout.with = { ...toObject(checkout.with, 'with'), 'persist-credentials': true };
                            }
                        }),
                        spec
                    )
                ).toThrow('expected with inputs');

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            const index = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
                            steps.splice(index, 1);
                        }),
                        spec
                    )
                ).toThrow(RETRY_STEP_NAME);

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            const checkoutIndex = steps.findIndex((step) => step.name === 'Checkout');
                            steps.splice(checkoutIndex + 1, 0, { name: 'Interleaved step', run: 'true' });
                        }),
                        spec
                    )
                ).toThrow('immediately after Checkout');

                for (const wrongIf of [undefined, 'always()', `steps.static-checkout.outcome == 'failure'`]) {
                    expect(() =>
                        assertRemainingCheckoutBounds(
                            mutateJobSteps(spec.jobId, (steps) => {
                                const retry = stepNamed(steps, RETRY_STEP_NAME);
                                if (wrongIf === undefined) {
                                    delete retry.if;
                                } else {
                                    retry.if = wrongIf;
                                }
                            }),
                            spec
                        )
                    ).toThrow(`steps.${spec.checkoutId}.outcome == 'failure'`);
                }

                const softenedRetry = mutateJobSteps(spec.jobId, (steps) => {
                    stepNamed(steps, RETRY_STEP_NAME)['continue-on-error'] = true;
                });
                expect(() => assertNoContinueOnError(softenedRetry, localActions)).toThrow('continue-on-error');
                expect(() => assertRemainingCheckoutBounds(softenedRetry, spec)).toThrow(
                    'must not set continue-on-error'
                );

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            const retry = stepNamed(steps, RETRY_STEP_NAME);
                            if (spec.expectedWith === undefined) {
                                retry.with = { 'persist-credentials': false };
                            } else {
                                retry.with = { ...toObject(retry.with, 'with'), 'fetch-depth': 1 };
                            }
                        }),
                        spec
                    )
                ).toThrow('deep-equal Checkout with');

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            stepNamed(steps, RETRY_STEP_NAME).run = 'true';
                        }),
                        spec
                    )
                ).toThrow('without run or working-directory');

                const secondSoftStep = mutateJobSteps(spec.jobId, (steps) => {
                    stepNamed(steps, spec.nonSoftStepName)['continue-on-error'] = true;
                });
                expect(() => assertNoContinueOnError(secondSoftStep, localActions)).toThrow('continue-on-error');
                expect(() => assertRemainingCheckoutBounds(secondSoftStep, spec)).toThrow('may soft-fail only');

                expect(() =>
                    assertRemainingCheckoutBounds(
                        mutateJobSteps(spec.jobId, (steps) => {
                            stepNamed(steps, spec.nextStepName).if = 'always()';
                        }),
                        spec
                    )
                ).toThrow('fail-closed downstream condition');
            }
        );

        it('rejects any unretried actions/checkout step added anywhere in validation.yml', () => {
            const addedUnretriedCheckout = cloneWorkflows(workflows);
            const depReviewJob = getJob(addedUnretriedCheckout, 'validation.yml', 'dependency-review');
            const depReviewSteps = toArray(depReviewJob.steps, 'dependency-review steps').map((step) =>
                toObject(step, 'step')
            );
            depReviewSteps.unshift({
                name: 'Unretried checkout',
                uses: VALIDATION_CHECKOUT_USES,
            });
            depReviewJob.steps = depReviewSteps;
            setJob(addedUnretriedCheckout, 'validation.yml', 'dependency-review', depReviewJob);
            expect(() => assertAllValidationCheckoutsRetried(addedUnretriedCheckout)).toThrow('declare a step id');

            const removedBoundariesRetry = mutateJobSteps('boundaries', (steps) => {
                const retryIndex = steps.findIndex((step) => step.name === RETRY_STEP_NAME);
                steps.splice(retryIndex, 1);
            });
            expect(() => assertAllValidationCheckoutsRetried(removedBoundariesRetry)).toThrow(
                'followed immediately by a checkout retry step'
            );

            const extraRustCheckout = mutateJobSteps('rust', (steps) => {
                steps.push({
                    name: 'Extra unretried checkout',
                    id: 'extra-checkout',
                    'timeout-minutes': 4,
                    'continue-on-error': true,
                    uses: VALIDATION_CHECKOUT_USES,
                });
            });
            expect(() => assertAllValidationCheckoutsRetried(extraRustCheckout)).toThrow(
                'followed immediately by a checkout retry step'
            );
        });
    });
});
