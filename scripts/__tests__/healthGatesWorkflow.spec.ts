import { spawn, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';
import { parseDocument } from 'yaml';

import { assertDeployWebBuildRun, assertDeployWebJobNoVercelPull } from '../deployWebWorkflowContract.ts';
import {
    assertRegisteredWorkflowInventory,
    HEALTH_GATE_WORKFLOW_FILES,
    parseHealthGateWorkflows,
    type WorkflowSnapshot,
} from '../healthGateWorkflowContract.ts';
import { assertHostedQuantumMeasurementWorkflow } from '../hostedQuantumMeasurementWorkflowContract.ts';
import { assertHostedWasmWorkflow } from '../hostedWasmWorkflowContract.ts';
import {
    assertLedgerMeasurementOutsideGate,
    assertLedgerMeasurementWorkflow,
    assertSetupPnpmActionCacheFree,
} from '../ledgerMeasurementWorkflowContract.ts';
import { assertPullRequestGateWorkflows } from '../pullRequestGateWorkflowContract.ts';
import {
    assertCredentiallessCheckouts,
    assertJobEnvironments,
    assertJobLevelPermissions,
    assertPinnedActions,
    assertRequiredCheckNameExclusive,
    assertSecretReferences,
    assertWorkflowSecuritySurface,
} from '../workflowSecuritySurfaceContract.ts';

import { hasLiveMember, killGroup, spawnBoundedSync } from './helpers/boundedProcessTree.ts';

const scriptDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(scriptDirectory, '../..');
const SPAWN_CEILING_MS = 10_000;
const PINNED_ACTION_REF = /^[^/\s]+\/[^@\s]+@[0-9a-f]{40}$/;

type JsonObject = Record<string, unknown>;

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

function cloneWorkflows(workflows: WorkflowSnapshot): WorkflowSnapshot {
    return toObject(structuredClone(workflows), 'cloned workflows');
}

function listLocalCompositeActions(root: string): Array<{ file: string; document: JsonObject }> {
    const actionsDir = join(root, '.github/actions');
    if (!existsSync(actionsDir)) {
        return [];
    }
    const entries: Array<{ file: string; document: JsonObject }> = [];
    for (const entry of readdirSync(actionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
            continue;
        }
        for (const candidate of ['action.yml', 'action.yaml']) {
            const actionPath = join(actionsDir, entry.name, candidate);
            if (!existsSync(actionPath)) {
                continue;
            }
            const parsed = parseDocument(readFileSync(actionPath, 'utf8'));
            if (parsed.errors.length > 0) {
                throw new Error(
                    `${entry.name}/${candidate} is invalid YAML: ${parsed.errors.map((error) => error.message).join('; ')}`
                );
            }
            entries.push({
                file: `.github/actions/${entry.name}/${candidate}`,
                document: toObject(parsed.toJS(), `${entry.name}/${candidate}`),
            });
        }
    }
    return entries.sort((left, right) => left.file.localeCompare(right.file));
}

function assertLocalCompositeActionsPinned(actions: ReadonlyArray<{ file: string; document: JsonObject }>): void {
    for (const { file, document } of actions) {
        const runs = toObject(document.runs, `${file} runs`);
        const steps = Array.isArray(runs.steps) ? runs.steps : [];
        for (const [index, rawStep] of steps.entries()) {
            const step = toObject(rawStep, `${file} step ${String(index)}`);
            const uses = step.uses;
            if (uses === undefined) {
                continue;
            }
            if (typeof uses !== 'string' || (!uses.startsWith('./') && !PINNED_ACTION_REF.test(uses))) {
                throw new Error(`${file} step ${String(index)} must pin ${JSON.stringify(uses)} to a full commit SHA`);
            }
        }
    }
}

function assertExplicitLeastPrivilegePermissions(workflows: WorkflowSnapshot): void {
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const workflow = toObject(workflows[file], file);
        const permissions = workflow.permissions;
        if (permissions === null || typeof permissions !== 'object' || Array.isArray(permissions)) {
            throw new Error(`${file} must define an explicit top-level permissions mapping`);
        }
        const entries = Object.entries(permissions);
        for (const [scope, level] of entries) {
            if (level !== 'read' && level !== 'none') {
                throw new Error(`${file} top-level permission ${scope} must be read or none, got ${String(level)}`);
            }
        }
    }
}

function assertNoContinueOnError(
    workflows: WorkflowSnapshot,
    actions: ReadonlyArray<{ file: string; document: JsonObject }>
): void {
    for (const file of HEALTH_GATE_WORKFLOW_FILES) {
        const workflow = toObject(workflows[file], file);
        const jobs = toObject(workflow.jobs, `${file} jobs`);
        for (const [jobId, rawJob] of Object.entries(jobs)) {
            const job = toObject(rawJob, `${file} job ${jobId}`);
            if (job['continue-on-error'] !== undefined && job['continue-on-error'] !== false) {
                throw new Error(`${file} job ${jobId} must not set continue-on-error`);
            }
            const isGateJob =
                (file === 'health-gates.yml' && jobId === 'gate') ||
                (file === 'validation.yml' && jobId === 'validation-gate');
            if (!isGateJob) {
                continue;
            }
            const steps = Array.isArray(job.steps) ? job.steps : [];
            for (const [index, rawStep] of steps.entries()) {
                const step = toObject(rawStep, `${file} job ${jobId} step ${String(index)}`);
                if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
                    const stepLabel = typeof step.name === 'string' ? step.name : `step ${String(index)}`;
                    throw new Error(`${file} job ${jobId} (${stepLabel}) must not set continue-on-error`);
                }
            }
        }
    }
    for (const { file, document } of actions) {
        const runs = toObject(document.runs, `${file} runs`);
        const steps = Array.isArray(runs.steps) ? runs.steps : [];
        for (const [index, rawStep] of steps.entries()) {
            const step = toObject(rawStep, `${file} step ${String(index)}`);
            if (step['continue-on-error'] !== undefined && step['continue-on-error'] !== false) {
                throw new Error(`${file} step ${String(index)} must not set continue-on-error`);
            }
        }
    }
}

function assertValidationGateSummary(validationWorkflow: unknown): void {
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

describe('health-gate workflow contracts', () => {
    const workflows = parseHealthGateWorkflows(repositoryRoot);
    const localActions = listLocalCompositeActions(repositoryRoot);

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
            expect(() => assertLocalCompositeActionsPinned(localActions)).not.toThrow();
        });

        it('rejects unpinned action refs, expression smuggling, and escaping local refs', () => {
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
            } finally {
                rmSync(tempRepo, { recursive: true, force: true });
                rmSync(outsideDir, { recursive: true, force: true });
            }

            expect(() =>
                assertLocalCompositeActionsPinned([
                    {
                        file: '.github/actions/setup-pnpm/action.yml',
                        document: {
                            runs: { using: 'composite', steps: [{ uses: 'pnpm/action-setup@v4' }] },
                        },
                    },
                ])
            ).toThrow('full commit SHA');
        });

        it('rejects widened top-level or job-level permissions', () => {
            const writeAll = cloneWorkflows(workflows);
            const health = toObject(writeAll['health-gates.yml'], 'health-gates.yml');
            health.permissions = 'write-all';
            writeAll['health-gates.yml'] = health;
            expect(() => assertExplicitLeastPrivilegePermissions(writeAll)).toThrow('permissions mapping');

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

        it('rejects checkouts that omit persist-credentials: false or set it true', () => {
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
        });

        it('rejects unpinned secrets, github.token, whole-context secrets, and unpinned environments', () => {
            const unpinnedSecret = cloneWorkflows(workflows);
            const scopeJob = getJob(unpinnedSecret, 'health-gates.yml', 'scope');
            scopeJob.env = { LEAK: '${{ secrets.NPM_TOKEN }}' };
            setJob(unpinnedSecret, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertSecretReferences(unpinnedSecret)).toThrow('secret');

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

    describe('no continue-on-error on jobs or steps', () => {
        it('passes on all registered workflows and local composite actions', () => {
            expect(() => assertNoContinueOnError(workflows, localActions)).not.toThrow();
        });

        it('rejects continue-on-error on a job, workflow step, or composite action step', () => {
            const softJob = cloneWorkflows(workflows);
            const scopeJob = getJob(softJob, 'health-gates.yml', 'scope');
            scopeJob['continue-on-error'] = true;
            setJob(softJob, 'health-gates.yml', 'scope', scopeJob);
            expect(() => assertNoContinueOnError(softJob, localActions)).toThrow('continue-on-error');

            const softStep = cloneWorkflows(workflows);
            const gateJob = getJob(softStep, 'health-gates.yml', 'gate');
            const steps = toArray(gateJob.steps, 'gate steps').map((step) => toObject(step, 'step'));
            steps[0] = { ...steps[0], 'continue-on-error': '${{ true }}' };
            gateJob.steps = steps;
            setJob(softStep, 'health-gates.yml', 'gate', gateJob);
            expect(() => assertNoContinueOnError(softStep, localActions)).toThrow('continue-on-error');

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

    describe('required Gate and validation-gate summary jobs', () => {
        it('passes on health-gates.yml and validation.yml', () => {
            expect(() => assertPullRequestGateWorkflows(workflows)).not.toThrow();
            expect(() => assertValidationGateSummary(workflows['validation.yml'])).not.toThrow();
        });

        it('rejects dropping always(), adding continue-on-error, widening triggers, or duplicating Gate', () => {
            const noAlways = cloneWorkflows(workflows);
            const gateJob = getJob(noAlways, 'health-gates.yml', 'gate');
            delete gateJob.if;
            setJob(noAlways, 'health-gates.yml', 'gate', gateJob);
            expect(() => assertPullRequestGateWorkflows(noAlways)).toThrow('cancellation');

            const softGate = cloneWorkflows(workflows);
            const softGateJob = getJob(softGate, 'health-gates.yml', 'gate');
            softGateJob['continue-on-error'] = true;
            setJob(softGate, 'health-gates.yml', 'gate', softGateJob);
            expect(() => assertPullRequestGateWorkflows(softGate)).toThrow('cancellation');

            const extraTrigger = cloneWorkflows(workflows);
            const health = toObject(extraTrigger['health-gates.yml'], 'health-gates.yml');
            health.on = {
                ...toObject(health.on, 'health-gates.yml on'),
                push: { branches: ['main'] },
            };
            extraTrigger['health-gates.yml'] = health;
            expect(() => assertPullRequestGateWorkflows(extraTrigger)).toThrow('pull_request');

            const secondGate = cloneWorkflows(workflows);
            const nightlyStatic = getJob(secondGate, 'nightly.yml', 'static');
            nightlyStatic.name = 'Gate';
            setJob(secondGate, 'nightly.yml', 'static', nightlyStatic);
            expect(() => assertPullRequestGateWorkflows(secondGate)).toThrow('Gate');

            const droppedValidationNeed = cloneWorkflows(workflows);
            const validationGate = getJob(droppedValidationNeed, 'validation.yml', 'validation-gate');
            validationGate.needs = toArray(validationGate.needs, 'validation-gate needs').filter(
                (entry) => entry !== 'lint'
            );
            setJob(droppedValidationNeed, 'validation.yml', 'validation-gate', validationGate);
            expect(() => assertValidationGateSummary(droppedValidationNeed['validation.yml'])).toThrow('lint');
        });
    });

    describe('specialized workflow contracts', () => {
        it('satisfies hosted WASM, quantum measurement, ledger measurement, and deploy-web contracts', () => {
            expect(() => assertHostedWasmWorkflow(workflows['wasm-artifacts.yml'])).not.toThrow();
            expect(() => assertHostedQuantumMeasurementWorkflow(workflows['quantum-measurements.yml'])).not.toThrow();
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
});
